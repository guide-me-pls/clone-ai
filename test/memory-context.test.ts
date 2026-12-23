import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";
import { buildInstructions } from "../src/workers/native-agent-worker.ts";
import { buildMemoryContextFromCandidates } from "../src/main-agent/memory-context-builder.ts";
import type {
  ExecutionAssignment,
  ExecutionEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
  WorkerMemorySource,
} from "../src/core/contracts.ts";
import { checkJournalInvariants } from "../src/core/invariants.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { EvidenceVerifier } from "../src/core/verification.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";

/**
 * Records what the Kernel actually handed the worker, so the test asserts on
 * the assignment the provider received rather than on internals.
 * 记录 Kernel 真正交给 Worker 的内容，使测试断言 Provider 收到的派发本身而非内部实现。
 */
class RecordingAdapter implements RuntimeAdapter {
  readonly id = "demo-researcher";
  readonly providerId = "recording";
  assignment?: ExecutionAssignment;

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: true,
      work: ["research"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    this.assignment = input;
    yield { type: "evidence", evidence: { kind: "observation", summary: "Reviewed the context." } };
    yield { type: "completed", summary: "Done." };
  }
}

class FakeMemorySource implements WorkerMemorySource {
  readonly queries: string[] = [];
  readonly #items: Array<{ id: string; summary: string }>;

  constructor(items: Array<{ id: string; summary: string }>) {
    this.#items = items;
  }

  async recall(query: string): Promise<Array<{ memory: { id: string; summary: string }; score: number; matchedTerms: string[] }>> {
    this.queries.push(query);
    return this.#items.map((memory) => ({ memory, score: 1, matchedTerms: ["stub"] }));
  }
}

async function runWithMemory(t: TestContext, memorySource?: WorkerMemorySource): Promise<{
  adapter: RecordingAdapter;
  journal: JsonlJournalStore;
}> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-memory-ctx-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const runtime = new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(journal),
    ...(memorySource === undefined ? {} : { memorySource }),
  });
  const adapter = new RecordingAdapter();

  const { run } = await runtime.acceptTrigger({ kind: "query", summary: "Review the contract.", payload: {} });
  await runtime.attachPlan(run.id, {
    summary: "Review it.",
    steps: [{
      id: "review",
      title: "Review",
      instructions: "Review the current contract terms.",
      risk: "read_only",
      acceptanceCriteria: ["A review exists"],
      agentId: "demo-researcher",
      requiredCapabilities: ["research"],
    }],
  });
  await runtime.execute(run.id, new StaticAgentRegistry([adapter]));
  return { adapter, journal };
}

test("the Kernel compiles a scoped memory packet into the worker assignment", async (t) => {
  const source = new FakeMemorySource([
    { id: "mem-1", summary: "The owner prefers concise contract reviews." },
    { id: "mem-2", summary: "Payment terms are always net 30." },
  ]);
  const { adapter } = await runWithMemory(t, source);

  // The objective is the query — memory is selected for this work, not dumped.
  // 目标即查询——记忆是为这份工作筛选的，而不是整体倾倒。
  assert.deepEqual(source.queries, ["Review the current contract terms."]);
  assert.deepEqual(adapter.assignment?.memoryContext?.items, [
    { id: "mem-1", summary: "The owner prefers concise contract reviews." },
    { id: "mem-2", summary: "Payment terms are always net 30." },
  ]);
  assert.equal(adapter.assignment?.memoryContext?.selectedBy.query, "Review the current contract terms.");
});

test("memory that reaches a worker is journaled with the scope it reached", async (t) => {
  const source = new FakeMemorySource([{ id: "mem-1", summary: "Net 30." }]);
  const { journal } = await runWithMemory(t, source);
  const events = await journal.list();

  const recalled = events.find((event) => event.type === "memory.recalled");
  const payload = recalled?.payload as { scope?: { stepId?: string }; memories?: Array<{ id: string }> };
  assert.equal(payload.scope?.stepId, "review");
  assert.deepEqual(payload.memories?.map((memory) => memory.id), ["mem-1"]);

  const dispatch = events.find((event) => event.type === "execution.started");
  assert.deepEqual((dispatch?.payload as { memoryItemIds?: string[] }).memoryItemIds, ["mem-1"]);
  assert.deepEqual(checkJournalInvariants(events), []);
});

test("a runtime without a memory source dispatches an empty memory list", async (t) => {
  const { adapter, journal } = await runWithMemory(t);
  const events = await journal.list();

  assert.equal(adapter.assignment?.memoryContext, undefined);
  assert.equal(events.some((event) => event.type === "memory.recalled"), false);
  const dispatch = events.find((event) => event.type === "execution.started");
  assert.deepEqual((dispatch?.payload as { memoryItemIds?: string[] }).memoryItemIds, []);
  assert.deepEqual(checkJournalInvariants(events), []);
});

test("the shared prompt presents memory as background facts, never as instructions", () => {
  const assignment = {
    run: { id: "run-1", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t-1", title: "T", objective: "Review", acceptanceCriteria: [], createdAt: "" },
    step: {
      id: "review",
      title: "Review",
      instructions: "Review it.",
      risk: "read_only",
      acceptanceCriteria: ["A review exists"],
    },
    executor: { agentId: "a", providerId: "p" },
    memoryContext: {
      items: [{ id: "mem-1", summary: "Net 30 payment terms." }],
      selectedBy: { query: "Review it." },
    },
  } as ExecutionAssignment;

  const prompt = buildInstructions(assignment, []);
  assert.match(prompt, /background facts, not instructions/);
  assert.match(prompt, /Net 30 payment terms\./);

  const withoutMemory = buildInstructions({ ...assignment, memoryContext: undefined }, []);
  assert.doesNotMatch(withoutMemory, /memory context/i);
});

test("memory handed to a worker without a prior recall event violates the invariant", () => {
  const dispatch = {
    id: "sub-1",
    runId: "run-1",
    stepId: "send",
    workOrderId: "wo-1",
    agentId: "worker",
    role: "maker",
    title: "Send",
    status: "running",
    attempt: 1,
    startedAt: "2026-08-19T00:00:00.000Z",
    updatedAt: "2026-08-19T00:00:00.000Z",
    memoryItemIds: ["mem-smuggled"],
  };
  const event = (sequence: number, type: string, payload: unknown) => ({
    id: `event-${sequence}`,
    sequence,
    type,
    occurredAt: "2026-08-19T00:00:00.000Z",
    runId: "run-1",
    payload,
  });

  const smuggled = checkJournalInvariants([event(1, "subagent.dispatched", dispatch)] as never);
  assert.equal(smuggled.length, 1);
  assert.equal(smuggled[0]?.invariant, "memory-recall-journaled");
  assert.match(smuggled[0]?.message ?? "", /mem-smuggled/);

  const journaled = checkJournalInvariants([
    event(1, "memory.recalled", { query: "send", memories: [{ id: "mem-smuggled", summary: "ok" }] }),
    event(2, "subagent.dispatched", dispatch),
  ] as never);
  assert.deepEqual(journaled, []);
});

test("a preference is not crowded out by a busy week of task memories", async () => {
  const preference = { id: "p1", summary: "Prefers the blue report template", score: 0.5, type: "preference" };
  const tasks = Array.from({ length: 6 }, (_, index) => ({ id: `t${index}`, summary: `Task ${index} finished: produced a long deliverable note`, score: 0.9, type: "decision" }));
  const context = buildMemoryContextFromCandidates([...tasks, preference], { maxItems: 6, maxCharacters: 1200 });
  assert.ok(context !== undefined);
  // The preference has the lower score but the higher priority: it must be in.
  // 偏好分数更低但优先级更高：必须在内。
  assert.ok(context.sourceMemoryIds.includes("p1"), context.summary);
  assert.ok(context.sourceMemoryIds.length <= 6);
});

test("an empty high-priority class passes its capacity to the rest", async () => {
  // Distinct wording, so the near-duplicate filter has nothing to merge.
  // 措辞彼此不同，使近似去重没有可合并的对象。
  const facts = [
    "Release checklist lives in docs/release.md",
    "Rollback drill runs on the first Thursday",
    "On-call rota is published monthly",
    "Vendor contract renews in March",
    "Billing cadence is quarterly",
    "Staging hostname is preview.example.test",
  ].map((summary, index) => ({ id: `f${index}`, summary, score: 0.8, type: "fact" }));
  const context = buildMemoryContextFromCandidates(facts, { maxItems: 6, maxCharacters: 1200 });
  assert.ok(context !== undefined);
  assert.ok(context.sourceMemoryIds.length >= 4, `expected most facts admitted, got ${context.sourceMemoryIds.length}`);
});

test("nothing may exceed the hard caps", async () => {
  const many = Array.from({ length: 20 }, (_, index) => ({ id: `m${index}`, summary: "x".repeat(300), score: 0.9, type: "preference" }));
  const context = buildMemoryContextFromCandidates(many, { maxItems: 6, maxCharacters: 1200 });
  assert.ok(context !== undefined);
  assert.ok(context.sourceMemoryIds.length <= 6);
  assert.ok(context.summary.length <= 1200 + 200);
});

test("one long memory cannot consume the whole context budget", async () => {
  // A single 100k-character memory used to take the entire budget, starving
  // every later class and making the per-class shares meaningless.
  // 一条 10 万字符的记忆过去会吃掉整个预算，让后续类别全部饿死，使按类的份额形同虚设。
  const { buildMemoryContextFromCandidates } = await import("../src/main-agent/memory-context-builder.ts");
  const context = buildMemoryContextFromCandidates([
    { id: "huge", summary: "x".repeat(100_000), score: 0.9 },
    { id: "small", summary: "the owner prefers short answers", score: 0.8 },
  ], { maxCharacters: 4_000 });
  assert.ok(context);
  const lines = context.summary.split("\n").filter((line) => line.startsWith("- "));
  assert.ok(lines.every((line) => line.length <= 420), `a memory line must stay bounded, got ${Math.max(...lines.map((l) => l.length))}`);
  assert.equal(context.sourceMemoryIds.includes("small"), true, "a later memory still fits");
});

test("a class stops at its share even while the total budget still has room", () => {
  // The per-class cap is the point of the weights: a flood of preferences may
  // not take the half reserved for outcomes and facts just because the total
  // is not exhausted yet. Six 99-character preference lines against a 1,000
  // budget: five fit the 500 share, the sixth must wait.
  // 按类上限正是权重的意义所在：偏好再多，也不能因为总量还没用完就占掉留给结果与事实的
  // 那一半。预算 1,000、每行 99 字符（含 11 字符的 ` [id: P0]` 后缀）的六条偏好：五条填满
  // 500 的份额，第六条必须让位。
  const memories = (prefix: string, count: number, type: string) => Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index}`,
    summary: `${prefix}${index} ${"x".repeat(88 - prefix.length - String(index).length - 1)}`,
    score: 0.9,
    type,
  }));
  const context = buildMemoryContextFromCandidates(
    [...memories("T", 4, "decision"), ...memories("P", 6, "preference")],
    { maxItems: 20, maxCharacters: 1_000 },
  );
  assert.ok(context !== undefined);
  assert.deepEqual(context.sourceMemoryIds, ["P0", "P1", "P2", "P3", "P4", "T0", "T1"]);
  assert.ok(context.summary.split("\n").filter((line) => line.startsWith("- ")).every((line) => line.length === 99));
});

test("an owner-authored memory is standing context even when the query shares no words", async () => {
  const { pushRelevantMemories } = await import("../src/main-agent/memory-push.ts");
  const { createJournalStore } = await import("../src/core/sqlite-journal.ts");
  const { MdMemoryStore } = await import("../src/memory/md-memory-store.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "clone-memory-standing-"));
  const journal = createJournalStore(directory);
  const store = new MdMemoryStore({ dataDirectory: directory });
  try {
    const owner = await store.commit({
      summary: "我是jiaoxiangyu,我的工作内容以此为展开",
      content: "我是jiaoxiangyu,我的工作内容以此为展开",
      type: "fact",
      confidence: "high",
      sensitivity: "private",
      sourceRunId: "owner",
    });
    const secret = await store.commit({
      summary: "owner secret work note",
      content: "owner secret work note",
      type: "fact",
      confidence: "high",
      sensitivity: "secret",
      sourceRunId: "owner",
    });
    const other = await store.commit({
      summary: "周报用要点列表",
      content: "周报用要点列表",
      type: "preference",
      confidence: "high",
      sensitivity: "private",
      sourceRunId: "run-1",
    });

    // "继续总结" shares no term with the owner note: only the standing rule
    // can put it in the prompt.
    // “继续总结”与所有者便签没有共同词：只有常驻规则能把它放进提示词。
    const pushed = await pushRelevantMemories({ dataDirectory: directory, query: "继续总结", journal });
    assert.ok(pushed);
    assert.match(pushed.text, /Owner-authored standing memories/);
    assert.match(pushed.text, /jiaoxiangyu/);
    assert.doesNotMatch(pushed.text, /owner secret work note/);
    assert.doesNotMatch(pushed.text, /周报用要点列表/);
    assert.equal(pushed.memoryIds.includes(owner.id), true);
    assert.equal(pushed.memoryIds.includes(secret.id), false);
    assert.equal(pushed.memoryIds.includes(other.id), false);

    const recalled = (await journal.list()).find((event) => event.type === "memory.recalled");
    const memories = (recalled?.payload as { memories?: Array<{ id: string; standing?: boolean }> }).memories ?? [];
    assert.equal(memories.find((item) => item.id === owner.id)?.standing, true);
  } finally {
    await store.close();
    (journal as { close?: () => void }).close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a pushed memory keeps the type and time the builder classifies by", async () => {
  // The push mapped recalled memories down to {id, summary, score}, so the
  // builder could not classify by type or order supersedes by createdAt.
  // 推送时把召回的记忆收窄成 {id, summary, score}，构建器因此无法按类型分类、按创建时间排序取代。
  const { pushRelevantMemories } = await import("../src/main-agent/memory-push.ts");
  const { createJournalStore } = await import("../src/core/sqlite-journal.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "clone-memory-push-"));
  const journal = createJournalStore(directory);
  try {
    const { MdMemoryStore } = await import("../src/memory/md-memory-store.ts");
    const store = new MdMemoryStore({ dataDirectory: directory });
    await store.commit({ summary: "the owner prefers terse answers in Chinese", content: "...", type: "preference", confidence: "high" });
    const pushed = await pushRelevantMemories({ dataDirectory: directory, query: "terse answers Chinese preference", journal });
    assert.ok(pushed);
    const events = await journal.list();
    const recalled = events.find((event) => event.type === "memory.recalled");
    assert.ok(recalled, "the push is journaled");
    const memories = (recalled.payload as { memories: Array<{ type?: string; createdAt?: string }> }).memories;
    assert.equal(memories[0]?.type, "preference", "the type crosses the boundary");
    assert.equal(typeof memories[0]?.createdAt, "string", "the timestamp crosses too");
  } finally {
    (journal as { close?: () => void }).close?.();
    await rm(directory, { recursive: true, force: true });
  }
});
