import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Evidence, MemoryCandidate } from "../src/core/contracts.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import {
  AgentMemoryWorker,
  miningFewShotExamples,
  miningPrompt,
  validateCandidates,
  validateCandidatesDetailed,
} from "../src/memory/agent-memory-worker.ts";
import { ConversationMemoryWorker, conversationPrompt } from "../src/memory/conversation-memory-worker.ts";
import { MemoryPipeline, type PendingMemoryJob } from "../src/memory/memory-pipeline.ts";

function baseJob(evidence: Array<Pick<Evidence, "id" | "summary">>): PendingMemoryJob {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const items: Evidence[] = evidence.map((item) => ({
    id: item.id,
    runId: "run-1",
    stepId: "conversation",
    producedBy: "owner",
    kind: "observation",
    summary: item.summary,
    createdAt,
  }));
  return {
    run: { id: "run-1", taskId: "task-1", status: "completed", createdAt, updatedAt: createdAt },
    task: { id: "task-1", triggerId: "trigger-1", title: "chat", objective: "Conversation with the owner", acceptanceCriteria: [], createdAt },
    evidence: items,
    relatedActiveMemories: [{ id: "mem-old", summary: "拿铁用普通牛奶、不加糖", type: "preference" }],
  };
}

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "preference",
    summary: "拿铁换燕麦奶，不加糖",
    confidence: "high",
    sourceEvidenceIds: ["ev-1"],
    ...overrides,
  };
}

async function setupJournal(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-mining-contract-"));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const job = baseJob([{ id: "ev-1", summary: "我的拿铁以后换燕麦奶，不加糖照旧，联系邮箱是 owner@example.com" }]);
  await journal.append({ type: "run.created", runId: job.run.id, taskId: job.task.id, payload: job.run });
  await journal.append({ type: "task.created", taskId: job.task.id, payload: job.task });
  for (const evidence of job.evidence) {
    await journal.append({ type: "evidence.recorded", runId: job.run.id, taskId: job.task.id, payload: evidence });
  }
  return { journal, job };
}

test("quote must be a verbatim substring of a cited evidence summary", () => {
  const job = baseJob([
    { id: "ev-1", summary: "以后回复先说结论，再补充细节" },
    { id: "ev-2", summary: "Case Sensitive Marker here" },
  ]);
  const detailed = validateCandidatesDetailed(JSON.stringify([
    item({ sourceEvidenceIds: ["ev-1"], quote: "先说结论" }),
    item({ sourceEvidenceIds: ["ev-1"], quote: "  先说结论  ", summary: "回复先说结论" }),
    item({ sourceEvidenceIds: ["ev-1", "ev-2"], quote: "Marker here" }),
    item({ quote: "" }),
    item({ quote: "   " }),
    item({ quote: "先说结论。" }),
    item({ sourceEvidenceIds: ["ev-2"], quote: "case sensitive marker" }),
    item({ quote: "长".repeat(301) }),
  ]), job, 20);

  assert.equal(detailed.rejected.length, 3);
  assert.ok(detailed.rejected.every((entry) => entry.reason === "quote_not_verbatim"));
  assert.equal(detailed.accepted.length, 5);
  assert.equal(detailed.accepted[0]?.quote, "先说结论");
  assert.equal(detailed.accepted[1]?.quote, "先说结论");
  assert.equal(detailed.accepted[2]?.quote, "Marker here");
  assert.equal(detailed.accepted[3]?.quote, undefined);
  assert.equal(detailed.accepted[4]?.quote, undefined);
  assert.ok(!("quote" in detailed.accepted[3]!));
  assert.deepEqual(validateCandidates(JSON.stringify([item({ quote: "编造的原话" })]), job, 3), []);
});

test("unresolved candidates drop supersedesMemoryId while decided candidates keep valid ones", () => {
  const job = baseJob([{ id: "ev-1", summary: "我的拿铁以后换燕麦奶" }]);
  const candidates = validateCandidates(JSON.stringify([
    item({ unresolved: true, supersedesMemoryId: "mem-old" }),
    item({ unresolved: false, supersedesMemoryId: "mem-old", summary: "已决定换燕麦奶" }),
    item({ unresolved: "yes", supersedesMemoryId: "mem-old", summary: "字符串未决不算未决" }),
    item({ supersedesMemoryId: "mem-hallucinated", summary: "幻觉取代目标被剥掉" }),
  ]), job, 10);

  assert.deepEqual(candidates[0], {
    ...candidates[0]!,
    unresolved: true,
  });
  assert.equal(candidates[0]?.supersedesMemoryId, undefined);
  assert.ok(!("supersedesMemoryId" in candidates[0]!));
  assert.equal(candidates[1]?.supersedesMemoryId, "mem-old");
  assert.ok(!("unresolved" in candidates[1]!));
  assert.equal(candidates[2]?.unresolved, undefined);
  assert.equal(candidates[2]?.supersedesMemoryId, "mem-old");
  assert.equal(candidates[3]?.supersedesMemoryId, undefined);
});

test("validFrom accepts YYYY-MM-DD or ISO dates and drops invalid values field-only", () => {
  const job = baseJob([{ id: "ev-1", summary: "下月生效的新安排" }]);
  const candidates = validateCandidates(JSON.stringify([
    item({ validFrom: "2027-01-01" }),
    item({ validFrom: "2027-01-01T08:30:00.000Z" }),
    item({ validFrom: "next Monday" }),
    item({ validFrom: "2027-02-30" }),
    item({ validFrom: "2027-01-01not-a-date" }),
    item({ validFrom: 20270101 }),
  ]), job, 10);

  assert.equal(candidates.length, 6);
  assert.equal(candidates[0]?.validFrom, "2027-01-01");
  assert.equal(candidates[1]?.validFrom, "2027-01-01T08:30:00.000Z");
  for (const candidate of candidates.slice(2)) {
    assert.equal(candidate.validFrom, undefined);
    assert.ok(!("validFrom" in candidate));
  }
});

test("validateCandidatesDetailed reports each rejection reason and keeps legacy wrappers clean", () => {
  const job = baseJob([{ id: "ev-1", summary: "以后周报用蓝色模板" }]);
  assert.deepEqual(validateCandidatesDetailed("not json at all", job, 5).rejected, [
    { reason: "invalid_json", summary: "not json at all" },
  ]);
  assert.deepEqual(validateCandidates("not json at all", job, 5), []);
  assert.equal(validateCandidatesDetailed('{"type":"fact"}', job, 5).rejected[0]?.reason, "invalid_json");

  const detailed = validateCandidatesDetailed(JSON.stringify([
    null,
    "plain string",
    item({ type: "gossip" }),
    item({ confidence: "certain" }),
    item({ summary: "ab" }),
    item({ summary: "。。。" }),
    item({ sourceEvidenceIds: ["ghost"] }),
    item({ summary: "以后周报用蓝色模板", quote: "绿色模板" }),
    item({ summary: "以后周报用蓝色模板", quote: "周报用蓝色" }),
  ]), job, 10);

  assert.deepEqual(detailed.rejected.map((entry) => entry.reason), [
    "invalid_shape",
    "invalid_shape",
    "invalid_type_or_confidence",
    "invalid_type_or_confidence",
    "summary_length",
    "non_durable_text",
    "missing_evidence",
    "quote_not_verbatim",
  ]);
  assert.equal(detailed.accepted.length, 1);
  assert.deepEqual(validateCandidates(JSON.stringify([null, item({ type: "bad" }), item()]), job, 5).length, 1);
});

test("few-shot examples are valid, disjoint-topic and obey the mining contract", () => {
  const examples = miningFewShotExamples();
  assert.equal(examples.length, 4);
  assert.equal(examples[0]!.active[0]!.summary, "拿铁用普通牛奶、不加糖");
  assert.match(examples[0]!.message, /拿铁|燕麦奶/);
  assert.equal(examples[2]!.output, "[]");

  for (const [index, example] of examples.entries()) {
    const parsed = JSON.parse(example.output) as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(parsed));
    if (parsed.length === 0) continue;
    const evidenceId = `ev-demo-${index + 1}`;
    const job = baseJob([{ id: evidenceId, summary: example.message }]);
    job.relatedActiveMemories = example.active.map((item, idx) => ({
      id: idx === 0 ? "mem-demo-coffee" : `mem-demo-${index + 1}`,
      summary: item.summary,
      type: item.type as MemoryCandidate["type"],
    }));
    const candidates = validateCandidates(example.output, job, 5);
    assert.equal(candidates.length, parsed.length, `few-shot ${index + 1} must pass validateCandidates`);
  }

  assert.match(examples[0]!.output, /燕麦奶/);
  assert.match(examples[0]!.output, /不加糖/);
  assert.match(examples[0]!.output, /supersedesMemoryId/);
  assert.match(examples[1]!.output, /"unresolved":true/);
  assert.doesNotMatch(examples[1]!.output, /supersedesMemoryId/);
  assert.match(examples[3]!.output, /"type":"commitment"/);
  assert.match(examples[3]!.output, /计划/);
  assert.match(examples[3]!.output, /quote/);
});

test("conversationPrompt is standalone, compact and carries context, examples and rules", () => {
  const job = baseJob([
    { id: "ev-0", summary: "前面聊的是川西徒步路线" },
    { id: "ev-1", summary: "这本先不读了" },
  ]);
  job.evidence = Array.from({ length: 7 }, (_, index) => ({
    ...job.evidence[1]!,
    id: `ev-${index}`,
    summary: `第${index + 1}条背景陈述`,
  }));
  const prompt = conversationPrompt(job);
  assert.match(prompt, /ordinary conversation/);
  assert.match(prompt, /Never invent/);
  assert.match(prompt, /supersedesMemoryId/);
  assert.match(prompt, /unresolved/);
  assert.match(prompt, /validFrom/);
  assert.match(prompt, /quote/);
  assert.match(prompt, /Earlier context \(context only, never cite ids\)/);
  const earlierSection = prompt.split("Earlier context (context only, never cite ids):")[1]!.split("Evidence:")[0]!;
  assert.doesNotMatch(earlierSection, /第1条背景陈述/);
  assert.match(earlierSection, /第3条背景陈述/);
  assert.match(prompt, /ev-6: \[observation\] 第7条背景陈述/);
  assert.match(prompt, /mem-old/);
  assert.match(prompt, /illustrative examples only — never cite these example evidence ids/);
  assert.doesNotMatch(prompt, /Parent task:/);
  assert.doesNotMatch(prompt, /out\/candidates\.json/);
  assert.doesNotMatch(prompt, /Never restate or paraphrase the task's work order/);

  const taskPrompt = miningPrompt({ ...job, outcome: "failed" });
  assert.match(taskPrompt, /Never restate or paraphrase the task's work order/);
  assert.match(taskPrompt, /quote/);
  assert.match(taskPrompt, /unresolved/);
  assert.match(taskPrompt, /validFrom/);
  assert.match(taskPrompt, /illustrative examples only/);
});

test("ConversationMemoryWorker renders Related memories once and validates against the shown list", async () => {
  let seenPrompt = "";
  const worker = new ConversationMemoryWorker({
    miner: {
      complete: async (prompt) => {
        seenPrompt = prompt;
        return JSON.stringify([
          item({ supersedesMemoryId: "mem-old", summary: "拿铁用燕麦奶不加糖", quote: "换燕麦奶" }),
          item({ summary: "第二条带原话", quote: "不在证据里的原话" }),
        ]);
      },
    },
  });
  const job = baseJob([{ id: "ev-1", summary: "我的拿铁换燕麦奶，不加糖照旧" }]);
  const result = await worker.extractDetailed(job);
  assert.equal(seenPrompt.match(/Related active memories:/g)?.length, 1);
  assert.equal(seenPrompt.match(/- mem-old \[preference\]:/g)?.length, 1);
  assert.doesNotMatch(seenPrompt, /Extra fields and rules for this call:/);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0]?.supersedesMemoryId, "mem-old");
  assert.equal(result.accepted[0]?.quote, "换燕麦奶");
  assert.deepEqual(result.rejected, [{ reason: "quote_not_verbatim", summary: "第二条带原话" }]);
});

test("MemoryPipeline journals PII-redacted validation rejections only when non-empty", async (t) => {
  const { journal, job } = await setupJournal(t);
  const worker = new AgentMemoryWorker({
    relatedActiveMemories: job.relatedActiveMemories,
    complete: async () => JSON.stringify([
      item({ summary: "拿铁换燕麦奶且不加糖", quote: "换燕麦奶", supersedesMemoryId: "mem-old" }),
      item({ summary: "联系人是 owner@example.com 并附带说明".repeat(3), quote: "编造的引用" }),
    ]),
  });
  const pipeline = new MemoryPipeline(journal, worker);
  await pipeline.request(job.run, job.task, job.evidence);
  const produced = await pipeline.processNext();
  assert.equal(produced.length, 1);
  assert.equal(produced[0]?.quote, "换燕麦奶");
  assert.equal(produced[0]?.supersedesMemoryId, "mem-old");

  const extracted = (await journal.list()).find((event) => event.type === "memory.candidate.extracted");
  const payload = extracted?.payload as {
    count: number;
    validationRejectedCount?: number;
    validationRejected?: Array<{ reason: string; summary: string }>;
  };
  assert.equal(payload.count, 1);
  assert.equal(payload.validationRejectedCount, 1);
  assert.equal(payload.validationRejected?.length, 1);
  assert.equal(payload.validationRejected?.[0]?.reason, "quote_not_verbatim");
  assert.doesNotMatch(payload.validationRejected?.[0]?.summary ?? "", /owner@example\.com/);
  assert.ok((payload.validationRejected?.[0]?.summary.length ?? 999) <= 200);

  const cleanWorker = new AgentMemoryWorker({ complete: async () => "[]" });
  const cleanPipeline = new MemoryPipeline(journal, cleanWorker);
  const job2 = { ...job, run: { ...job.run, id: "run-2" } };
  await journal.append({ type: "run.created", runId: job2.run.id, taskId: job2.task.id, payload: job2.run });
  await cleanPipeline.request(job2.run, job2.task, [{ ...job.evidence[0]!, id: "ev-2", runId: job2.run.id }]);
  assert.deepEqual(await cleanPipeline.processNext(), []);
  const secondExtracted = (await journal.list()).filter((event) => event.type === "memory.candidate.extracted").at(-1);
  assert.deepEqual(secondExtracted?.payload, { count: 0, outcome: "completed" });
});

test("invalid JSON still throws and re-enqueues the job for retry", async (t) => {
  const { journal, job } = await setupJournal(t);
  let call = 0;
  const worker = new AgentMemoryWorker({
    relatedActiveMemories: [],
    complete: async () => (++call === 1 ? "not json" : JSON.stringify([item()])),
  });
  await assert.rejects(worker.extractDetailed(job), /invalid JSON/i);

  let attempt = 0;
  const retryWorker = new AgentMemoryWorker({
    relatedActiveMemories: [],
    complete: async () => (++attempt === 1 ? "still not json" : JSON.stringify([item()])),
  });
  const pipeline = new MemoryPipeline(journal, retryWorker);
  await assert.rejects(pipeline.processJob(job), /invalid JSON/i);
  const retried = await pipeline.processNext();
  assert.equal(retried.length, 1);
  assert.equal(attempt, 2);

  const conversationWorker = new ConversationMemoryWorker({ miner: { complete: async () => "broken" } });
  await assert.rejects(conversationWorker.extract(job), /invalid JSON/i);
  await assert.rejects(conversationWorker.extractDetailed(job), /invalid JSON/i);
});
