import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Evidence, MemoryCandidate, Run, Task } from "../src/core/contracts.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { AgentMemoryWorker, miningPrompt } from "../src/memory/agent-memory-worker.ts";
import { MemoryPipeline, type MemoryWorker, type PendingMemoryJob } from "../src/memory/memory-pipeline.ts";
import { isRealTaskTrigger, outcomePromptLines, taskOutcomeFromEvents } from "../src/memory/task-outcome.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

const CREATED_AT = "2026-12-17T00:00:00.000Z";

function run(): Run {
  return { id: "run-1", taskId: "task-1", status: "completed", createdAt: CREATED_AT, updatedAt: CREATED_AT };
}

function task(): Task {
  return { id: "task-1", triggerId: "trigger-1", title: "修复目录摘要", objective: "修复目录摘要的构型编号", acceptanceCriteria: [], createdAt: CREATED_AT };
}

function evidence(): Evidence {
  return { id: "ev-1", runId: "run-1", stepId: "step-1", producedBy: "worker", kind: "artifact", summary: "services/airbus_amm_read.py 已修改", locator: "services/airbus_amm_read.py", createdAt: CREATED_AT };
}

function candidate(): MemoryCandidate {
  return { id: "candidate-1", runId: "run-1", sourceEvidenceIds: ["ev-1"], summary: "目录摘要需要恢复原厂构型编号", confidence: "high", status: "proposed", createdAt: CREATED_AT, type: "procedure" };
}

async function journalWith(t: TestContext, events: Parameters<SqliteJournalStore["append"]>[0][]): Promise<SqliteJournalStore> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-task-outcome-"));
  const store = new SqliteJournalStore(join(directory, "journal.sqlite3"));
  t.after(() => { store.close(); });
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  for (const event of events) await store.append(event);
  return store;
}

function baseEvents(source?: string): Parameters<SqliteJournalStore["append"]>[0][] {
  const events: Parameters<SqliteJournalStore["append"]>[0][] = [
    { type: "task.created", taskId: "task-1", payload: task() },
    { type: "run.created", runId: "run-1", taskId: "task-1", payload: run() },
    { type: "evidence.recorded", runId: "run-1", taskId: "task-1", payload: evidence() },
  ];
  if (source !== undefined) {
    events.push({
      type: "trigger.received",
      payload: { id: "trigger-1", kind: "query", occurredAt: CREATED_AT, summary: "修复目录摘要", payload: { source } },
    });
  }
  return events;
}

test("the outcome context carries the final answer, verification, failure and owner verdict", async (t) => {
  const store = await journalWith(t, [
    ...baseEvents("main-agent"),
    { type: "execution.completed", runId: "run-1", taskId: "task-1", payload: { stepId: "step-1", agentId: "writer", summary: "已恢复 CONF 编号并通过校验" } },
    { type: "verification.completed", runId: "run-1", taskId: "task-1", payload: { runId: "run-1", passed: true, summary: "目标文件已写入且测试通过", checkedEvidenceIds: ["ev-1"], createdAt: CREATED_AT } },
    { type: "audit.labeled", runId: "run-1", payload: { verdict: "pass", note: "改动符合预期" } },
  ]);

  const outcome = taskOutcomeFromEvents(await store.listForRun("run-1"));
  assert.equal(outcome.finalAnswer, "已恢复 CONF 编号并通过校验");
  assert.deepEqual(outcome.verification, { passed: true, summary: "目标文件已写入且测试通过" });
  assert.deepEqual(outcome.ownerLabel, { verdict: "pass", note: "改动符合预期" });

  const lines = outcomePromptLines(outcome);
  assert.match(lines.join("\n"), /Final answer: 已恢复 CONF 编号并通过校验/);
  assert.match(lines.join("\n"), /Verification: passed/);
  assert.match(lines.join("\n"), /Owner verdict: pass — 改动符合预期/);
});

test("a recorded failure keeps its reason and normalized category", async (t) => {
  const store = await journalWith(t, [
    ...baseEvents("desktop-client"),
    { type: "execution.failed", runId: "run-1", taskId: "task-1", payload: { stepId: "step-1", message: "README.md 不存在", report: { category: "missing_input" } } },
  ]);
  const outcome = taskOutcomeFromEvents(await store.listForRun("run-1"));
  assert.deepEqual(outcome.failure, { reason: "README.md 不存在", category: "missing_input" });
  assert.match(outcomePromptLines(outcome).join("\n"), /Recorded failure: category missing_input — README\.md 不存在/);
});

test("the last verification wins when a run is reviewed more than once", async (t) => {
  const store = await journalWith(t, [
    ...baseEvents("main-agent"),
    { type: "verification.completed", runId: "run-1", taskId: "task-1", payload: { runId: "run-1", passed: false, needsReview: true, summary: "需要所有者复核", checkedEvidenceIds: ["ev-1"], createdAt: CREATED_AT } },
    { type: "verification.completed", runId: "run-1", taskId: "task-1", payload: { runId: "run-1", passed: true, reviewedBy: "owner", summary: "所有者接受", checkedEvidenceIds: ["ev-1"], createdAt: CREATED_AT } },
  ]);
  const outcome = taskOutcomeFromEvents(await store.listForRun("run-1"));
  assert.equal(outcome.verification?.passed, true);
  assert.equal(outcome.verification?.summary, "所有者接受");
});

test("a probe trigger source is refused and everything else is real work", () => {
  const taskMarker = { type: "task.created", taskId: "task-1", payload: { id: "task-1", triggerId: "trigger-1" } } as never;
  const trigger = (source: string) => ({ type: "trigger.received", payload: { id: "trigger-1", payload: { source } } } as never);
  for (const source of ["desktop-client", "main-agent", "whatsapp", "schedule"]) {
    assert.equal(isRealTaskTrigger([taskMarker, trigger(source)]), true, source);
  }
  for (const source of ["repair-lane", "benchmark", "eval", "evaluation", "selfcheck", "nightly-rsi"]) {
    assert.equal(isRealTaskTrigger([taskMarker, trigger(source)]), false, source);
  }
  // A trigger without a source is the runtime's own accepted work, not a probe.
  // 没有来源的触发是 Runtime 自己接受的工作，不是探针。
  assert.equal(isRealTaskTrigger([taskMarker, { type: "trigger.received", payload: { id: "trigger-1", payload: {} } } as never]), true);
  assert.equal(isRealTaskTrigger([]), true);
  // A trigger for another task does not make this run real work.
  // 属于另一个 Task 的探针触发不能把这个 Run 判成探针。
  assert.equal(isRealTaskTrigger([taskMarker, { type: "trigger.received", payload: { id: "other", payload: { source: "repair-lane" } } } as never]), true);
});

test("a run whose trigger is not real work is never mined", async (t) => {
  const store = await journalWith(t, baseEvents("repair-lane"));
  let calls = 0;
  const worker: MemoryWorker = { async extract() { calls += 1; return [candidate()]; } };
  const pipeline = new MemoryPipeline(store, worker);
  await pipeline.request(run(), task(), [evidence()]);
  assert.deepEqual(await pipeline.processNext(), []);
  assert.equal(calls, 0);
  assert.equal((await store.list()).filter((event) => event.type === "memory.candidate.proposed").length, 0);
});

test("a real task run is mined and the worker receives its outcome context", async (t) => {
  const store = await journalWith(t, [
    ...baseEvents("main-agent"),
    { type: "execution.completed", runId: "run-1", taskId: "task-1", payload: { stepId: "step-1", agentId: "writer", summary: "已恢复 CONF 编号" } },
  ]);
  let seen: PendingMemoryJob | undefined;
  const worker: MemoryWorker = { async extract(job) { seen = job; return [candidate()]; } };
  const pipeline = new MemoryPipeline(store, worker);
  await pipeline.request(run(), task(), [evidence()]);
  assert.equal((await pipeline.processNext()).length, 1);
  assert.equal(seen?.realTask, true);
  assert.equal(seen?.outcomeContext?.finalAnswer, "已恢复 CONF 编号");
});

test("the mining prompt states the outcome as context, never as a citation", () => {
  const job: PendingMemoryJob = {
    run: run(),
    task: task(),
    evidence: [evidence()],
    outcome: "completed",
    outcomeContext: { finalAnswer: "已恢复 CONF 编号", verification: { passed: true, summary: "测试通过" } },
  };
  const prompt = miningPrompt(job);
  assert.match(prompt, /How the run ended \(context only; cite evidence ids below, never these lines\)/);
  assert.match(prompt, /Final answer: 已恢复 CONF 编号/);
  assert.match(prompt, /Verification: passed — 测试通过/);
  // The citation rule is unchanged: only evidence ids may be cited.
  // 引用规则不变：只能引用 Evidence id。
  assert.match(prompt, /sourceEvidenceIds must be ids from the list below/);
  assert.match(prompt, /ev-1: \[artifact\]/);
});

test("a job without outcome context keeps the prompt it had before", () => {
  const prompt = miningPrompt({ run: run(), task: task(), evidence: [evidence()] });
  assert.doesNotMatch(prompt, /How the run ended/);
  assert.match(prompt, /ev-1: \[artifact\]/);
});

test("the mining call sends the owner's configured reasoning effort", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-miner-effort-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  pinEnv(t, { CLONE_AI_NATIVE_MODEL: "test-model", CLONE_AI_NATIVE_BASE_URL: "http://127.0.0.1:12345", CLONE_AI_NATIVE_API_KEY: undefined });
  let body: Record<string, unknown> | undefined;
  const complete = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    body = JSON.parse(String(options.body)) as Record<string, unknown>;
    return Response.json({ choices: [{ message: { content: "[]" } }] });
  });
  const worker = new AgentMemoryWorker({ dataDirectory: directory, effort: "max" });
  assert.deepEqual(await worker.extract({ run: run(), task: task(), evidence: [evidence()] }), []);
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(body?.reasoning_effort, "max");
  assert.equal(body?.model, "test-model");
});

test("without a configured effort the mining call omits the field", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-miner-no-effort-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  pinEnv(t, { CLONE_AI_NATIVE_MODEL: "test-model", CLONE_AI_NATIVE_BASE_URL: "http://127.0.0.1:12345", CLONE_AI_NATIVE_API_KEY: undefined });
  let body: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    body = JSON.parse(String(options.body)) as Record<string, unknown>;
    return Response.json({ choices: [{ message: { content: "[]" } }] });
  });
  await new AgentMemoryWorker({ dataDirectory: directory }).extract({ run: run(), task: task(), evidence: [evidence()] });
  assert.equal("reasoning_effort" in (body ?? {}), false);
});
