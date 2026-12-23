/**
 * Readback continuity and subtask handoff tests: recall_memory exposes ids,
 * read_source_context reaches source quotes and neighbours without crossing
 * knownAt or secret boundaries, and dispatch_task passes priorRunId results.
 * 回读闭环与子任务交接测试：recall_memory 返回 id，read_source_context 能读到原话与相邻消息
 * 且不越过 knownAt 与 secret 边界，dispatch_task 能把 priorRunId 的结果交给后续派发。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createJournalStore } from "../src/core/sqlite-journal.ts";
import type { Evidence } from "../src/core/contracts.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import { buildMemoryContextFromCandidates } from "../src/main-agent/memory-context-builder.ts";
import { recallMemories, kernelToolDefinitions } from "../src/main-agent/tools/kernel-tools.ts";
import { createReadSourceContextTool, readSourceContext } from "../src/main-agent/tools/read-source-context.ts";
import { appendHandoffToBrief, dispatchTaskTool, validateDispatchTask } from "../src/main-agent/tools/dispatch-task.ts";
import { WORKER_BRIEF_MAX_CHARS } from "../src/planning/worker-brief.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-memory-readback-"));
  t.after(async () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

async function seedSessionEvidence(
  directory: string,
  specs: Array<{ id: string; summary: string; locator: string; createdAt: string }>,
  runId = "run-conv",
): Promise<string> {
  const journal = createJournalStore(directory);
  const store = new MdMemoryStore({ dataDirectory: directory });
  const governance = new MemoryGovernance({ journal, store });
  try {
    for (const spec of specs) {
      await journal.append({
        type: "evidence.recorded",
        runId,
        payload: {
          id: spec.id,
          runId,
          stepId: "s1",
          kind: "observation",
          summary: spec.summary,
          locator: spec.locator,
          createdAt: spec.createdAt,
        } satisfies Evidence,
      });
    }
    await journal.append({
      type: "memory.candidate.proposed",
      runId,
      payload: {
        id: "cand-beer",
        runId,
        sourceEvidenceIds: [specs.find((spec) => spec.id === "ev-1")?.id ?? specs[0]!.id],
        summary: "Owner likes McGee's pale ale",
        confidence: "high",
        status: "proposed",
        createdAt: specs[0]?.createdAt ?? new Date().toISOString(),
        type: "preference",
        sensitivity: "private",
      },
    });
    const promoted = await governance.promote((await governance.pendingCandidates())[0]!);
    return promoted.id;
  } finally {
    await governance.close();
    (journal as { close?: () => void }).close?.();
  }
}

test("recallMemories returns memory ids and undecided tags and registers read_source_context", async (t) => {
  const directory = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: directory });
  try {
    await store.commit({
      summary: "Weekly report uses blue template",
      content: "Weekly report uses blue template",
      type: "preference",
      confidence: "high",
      sensitivity: "private",
      sourceRunId: "owner",
    });
  } finally {
    await store.close();
  }
  const text = await recallMemories(directory, "weekly report blue template");
  assert.notEqual(text, "No matching memories.");
  assert.match(text, /\[[^\]]+\]\s*\[[^\]]+\]\s*\(preference\)/);
  assert.match(text, /read_source_context/);

  const tools = kernelToolDefinitions({ dataDirectory: directory });
  const tool = tools.find((item) => item.name === "read_source_context");
  assert.ok(tool, "read_source_context is registered in kernelToolDefinitions");
  assert.equal(tool.label, "Read Source Context");

  const standalone = createReadSourceContextTool({ dataDirectory: directory });
  const missingParams = await standalone.execute("c1", {});
  assert.equal((missingParams.details as { isError?: boolean }).isError, true);
});

test("read_source_context by memoryId returns source and neighbours within window, and neighbours: 0 returns source only", async (t) => {
  const directory = await tempDir(t);
  const memoryId = await seedSessionEvidence(directory, [
    { id: "ev-0", summary: "Opening question about light beer", locator: "sess-x#0", createdAt: "2026-10-01T10:00:00Z" },
    { id: "ev-1", summary: "McGee's pale ale is the favourite", locator: "sess-x#1", createdAt: "2026-10-01T10:01:00Z" },
    { id: "ev-2", summary: "Of course, there are also light beers", locator: "sess-x#2", createdAt: "2026-10-01T10:02:00Z" },
    { id: "ev-3", summary: "Unrelated fourth message", locator: "sess-x#3", createdAt: "2026-10-01T10:03:00Z" },
  ]);

  const one = await readSourceContext({ dataDirectory: directory, memoryId, neighbors: 1 });
  assert.equal(one.isError, undefined);
  for (const summary of ["Opening question about light beer", "McGee's pale ale is the favourite", "Of course, there are also light beers"]) {
    assert.ok(one.text.includes(summary), `expected text to include ${summary}`);
  }
  assert.ok(!one.text.includes("Unrelated fourth message"));
  assert.deepEqual([...one.evidenceIds].sort(), ["ev-0", "ev-1", "ev-2"]);

  const zero = await readSourceContext({ dataDirectory: directory, memoryId, neighbors: 0 });
  assert.deepEqual(zero.evidenceIds, ["ev-1"]);
  assert.ok(!zero.text.includes("Opening question about light beer"));
});

test("read_source_context enforces knownAt anti-spoiler boundary and never exposes future quotes", async (t) => {
  const directory = await tempDir(t);
  const journal = createJournalStore(directory);
  try {
    for (const spec of [
      { id: "ev-a", summary: "Old plan baseline is alpha", locator: "sess-t#0", createdAt: "2026-10-10T08:00:00Z" },
      { id: "ev-b", summary: "SECRET_NEW_PLAN_ZEBRA is the chosen design", locator: "sess-t#1", createdAt: "2026-10-12T08:00:00Z" },
      { id: "ev-c", summary: "LATER_NEIGHBOR_NEON detail", locator: "sess-t#2", createdAt: "2026-10-12T09:00:00Z" },
    ]) {
      await journal.append({
        type: "evidence.recorded",
        runId: "run-time",
        payload: { runId: "run-time", stepId: "s1", kind: "observation", ...spec },
      });
    }
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  const result = await readSourceContext({
    dataDirectory: directory,
    evidenceId: "ev-b",
    neighbors: 2,
    knownAt: "2026-10-10",
  });
  assert.equal(result.isError, undefined);
  assert.ok(result.withheldByTimeBoundary >= 1);
  assert.ok(!result.text.includes("SECRET_NEW_PLAN_ZEBRA"), "future source text must not leak");
  assert.ok(!result.text.includes("LATER_NEIGHBOR_NEON"), "future neighbour text must not leak");
  assert.match(result.text, /withheld/);
});

test("read_source_context caps text at 4,000 characters and withholds secret memory quotes", async (t) => {
  const directory = await tempDir(t);
  const memoryId = await seedSessionEvidence(directory, [
    { id: "ev-long", summary: "L".repeat(6_000), locator: "sess-long#1", createdAt: "2026-10-01T10:00:00Z" },
  ]);
  const longResult = await readSourceContext({ dataDirectory: directory, memoryId, neighbors: 3 });
  assert.ok(longResult.text.length <= 4_000, `got ${longResult.text.length}`);

  const journal = createJournalStore(directory);
  const store = new MdMemoryStore({ dataDirectory: directory });
  const governance = new MemoryGovernance({ journal, store });
  let secretId = "";
  try {
    await journal.append({
      type: "evidence.recorded",
      runId: "run-sec",
      payload: {
        id: "ev-secret",
        runId: "run-sec",
        stepId: "s",
        kind: "observation",
        summary: "OWNER_PRIVATE_SECRET_QUOTE_XYZ",
        locator: "sess-s#1",
        createdAt: new Date().toISOString(),
      } satisfies Evidence,
    });
    const secret = await store.commit({
      summary: "Secret reference note",
      content: "OWNER_PRIVATE_SECRET_QUOTE_XYZ",
      type: "fact",
      confidence: "high",
      sensitivity: "secret",
      sourceEvidenceIds: ["ev-secret"],
      sourceRunId: "run-sec",
    });
    secretId = secret.id;
  } finally {
    await governance.close();
    (journal as { close?: () => void }).close?.();
  }
  const withheld = await readSourceContext({ dataDirectory: directory, memoryId: secretId });
  assert.equal(withheld.isError, true);
  assert.ok(!withheld.text.includes("OWNER_PRIVATE_SECRET_QUOTE_XYZ"));
});

test("push and context builder lines include [id: ...] and undecided markers within character budgets", async (t) => {
  const directory = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: directory });
  try {
    await store.commit({
      summary: "Owner prefers short answers",
      type: "preference",
      confidence: "high",
      sensitivity: "private",
      sourceRunId: "owner",
    });
  } finally {
    await store.close();
  }
  const journal = createJournalStore(directory);
  try {
    const pushed = await pushRelevantMemories({ dataDirectory: directory, query: "unrelated words", journal });
    assert.ok(pushed !== undefined);
    assert.match(pushed.text, /- Owner prefers short answers \[id: mem-/);
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  const context = buildMemoryContextFromCandidates([
    { id: "mem-a", summary: "Owner prefers short answers", score: 0.9, type: "preference", unresolved: true },
    { id: "mem-b", summary: "Release checklist lives in docs/release.md", score: 0.8, type: "fact" },
  ]);
  assert.ok(context !== undefined);
  assert.match(context.summary, /- \[undecided, not yet settled\] Owner prefers short answers \[id: mem-a\]/);
  assert.match(context.summary, /- Release checklist lives in docs\/release\.md \[id: mem-b\]/);
});

test("priorRunId is validated, injected into dispatched workerBrief, and refuses unknown runs without dispatching", async (t) => {
  assert.equal(validateDispatchTask({ objective: "x", acceptanceCriteria: ["a"], responsibility: "read", priorRunId: "   " }).ok, true);
  assert.equal(validateDispatchTask({ objective: "x", acceptanceCriteria: ["a"], responsibility: "read", priorRunId: 42 }).ok, false);
  assert.equal(validateDispatchTask({ objective: "x", acceptanceCriteria: ["a"], responsibility: "read", priorRunId: "p".repeat(201) }).ok, false);

  const huge = appendHandoffToBrief("B".repeat(WORKER_BRIEF_MAX_CHARS - 100), "Handoff\n" + "H".repeat(5_000));
  assert.ok(huge.length <= WORKER_BRIEF_MAX_CHARS);
  assert.match(huge, /\[truncated\]/);

  const directory = await tempDir(t);
  const journal = createJournalStore(directory);
  try {
    await journal.append({ type: "run.created", taskId: "task-prior", runId: "run-prior-1", payload: { id: "run-prior-1", taskId: "task-prior", status: "queued", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" } });
    await journal.append({ type: "execution.completed", taskId: "task-prior", runId: "run-prior-1", payload: { stepId: "s1", summary: "Proposal 2: use the compact carousel layout with three cards" } });
    await journal.append({ type: "verification.completed", taskId: "task-prior", runId: "run-prior-1", payload: { passed: true, summary: "All criteria checked" } });
    await journal.append({ type: "run.status_changed", taskId: "task-prior", runId: "run-prior-1", payload: { status: "completed" } });
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  pinEnv(t, {
    CLONE_AI_NATIVE_MODEL: undefined,
    CLONE_AI_NATIVE_BASE_URL: undefined,
    CLONE_AI_NATIVE_API_KEY: undefined,
  });
  const workspacePath = await tempDir(t);
  const tool = dispatchTaskTool({ dataDirectory: directory, workspacePath });

  const missing = await tool.execute("call-missing-prior", {
    objective: "Apply proposal 2.",
    acceptanceCriteria: ["layout matches proposal 2"],
    responsibility: "write",
    priorRunId: "run-does-not-exist",
  });
  assert.equal((missing.details as { isError?: boolean }).isError, true);
  assert.match(String(missing.content[0]?.text), /priorRunId run-does-not-exist was not found/);

  await tool.execute("call-handoff", {
    objective: "Apply proposal 2.",
    acceptanceCriteria: ["layout matches proposal 2"],
    responsibility: "write",
    workerBrief: "Edit the landing layout.",
    priorRunId: "run-prior-1",
  });

  const checkJournal = createJournalStore(directory);
  try {
    const events = await checkJournal.list();
    const plans = events.filter((event) => event.type === "plan.created");
    assert.equal(plans.length, 1, "only the valid priorRunId dispatch created a plan");
    const steps = (plans[0]!.payload as { steps: Array<{ subagents?: Array<{ workerBrief?: string }>; workerBrief?: string }> }).steps;
    const briefs = steps.flatMap((step) => step.subagents !== undefined ? step.subagents.map((order) => order.workerBrief ?? "") : [step.workerBrief ?? ""]);
    const target = briefs.find((text) => text.includes("Prior handoff from run run-prior-1"));
    assert.ok(target !== undefined, `expected handoff block in a workerBrief, got ${JSON.stringify(briefs)}`);
    assert.match(target, /Edit the landing layout/);
    assert.match(target, /Proposal 2: use the compact carousel layout with three cards/);
    assert.match(target, /verification: passed/);
  } finally {
    (checkJournal as { close?: () => void }).close?.();
  }
});
