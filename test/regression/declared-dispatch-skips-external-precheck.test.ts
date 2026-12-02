import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runQuery } from "../../src/application/run-query.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import { createScriptedAgentRegistry } from "../fixtures/scripted-adapter.ts";

/**
 * Regression for the trade-off entry of 2026-12-02, item 4: a dispatch that
 * declares its responsibility is no longer refused by a keyword guess.
 *
 * `runQuery` evaluated the deterministic-planner pre-check before the branch
 * for a declared responsibility, and that branch never read its result. The
 * pre-check throws "外部动作连接器尚未实现" when the objective or the brief
 * contains an external-action cue, so a declared read or write dispatch whose
 * objective merely contained "book" (inside "workbooks") or "pay" (inside
 * "payment") failed at planning with no model call. In pilot task 269 both
 * declared read dispatches were lost this way. The pre-check is now computed
 * only where it is used: the branch for a request that declares nothing. A
 * request that names a real external action is still refused there, exactly
 * as before, whether the cue is in the objective or only in the brief.
 *
 * 2026-12-02 取舍条目第 4 项的回归测试：声明了职责的派发不再被关键词猜测拒绝。
 *
 * `runQuery` 曾在处理已声明职责的分支之前就计算确定性规划器预检查，而那个分支从不读取
 * 其结果。当目标或简报含有外部动作线索时，预检查会抛出"外部动作连接器尚未实现"，于是
 * 目标里仅仅含有 "book"（在 "workbooks" 里）或 "pay"（在 "payment" 里）的声明式只读或
 * 写入派发在规划阶段失败，且没有调用模型。试点任务 269 的两个声明式只读派发都因此丢失。
 * 现在预检查只在使用它的地方计算：未声明职责的请求所在的分支。点名了真实外部动作的请求
 * 在那里仍被拒绝，与之前完全一致——无论线索在目标里，还是只在简报里。
 */

interface JournaledStep {
  id: string;
  risk: string;
  agentId?: string;
  workerBrief?: string;
  acceptanceCriteria: string[];
  subagents?: Array<{ id: string; agentId: string; risk: string; acceptanceCriteria: string[] }>;
}

interface JournaledEvent {
  type: string;
  runId?: string;
  payload?: Record<string, unknown>;
}

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-declared-dispatch-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function journalEvents(dataDirectory: string): Promise<JournaledEvent[]> {
  const journal = createJournalStore(dataDirectory);
  try {
    return await journal.list() as JournaledEvent[];
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

async function plannedSteps(dataDirectory: string, runId: string): Promise<JournaledStep[]> {
  const events = await journalEvents(dataDirectory);
  const plan = events.find((event) => event.type === "plan.created" && event.runId === runId);
  assert.ok(plan, "the responsibility plan must be journaled");
  return (plan.payload as { steps: JournaledStep[] }).steps;
}

async function dispatch(dataDirectory: string, objective: string, payload: Record<string, unknown>) {
  return runQuery(
    dataDirectory,
    objective,
    { kind: "query", payload: { source: "main-agent", ...payload } },
    undefined,
    { agents: createScriptedAgentRegistry(), workspacePath: dataDirectory },
  );
}

test("a declared read dispatch whose objective contains 'workbooks' completes with one read-only step that carries the criteria", async (t) => {
  const dataDirectory = await home(t);
  // "workbooks" contains the external-action term "book". Before the fix the
  // pre-check read that as a booking and refused the dispatch at planning.
  // "workbooks" 含有外部动作词 "book"。修复前预检查把它当成预订，在规划阶段拒绝派发。
  const criteria = ["每个工作簿的 sheet 名称都已列出", "没有创建或修改任何文件"];
  const result = await dispatch(dataDirectory, "Inventory the sales Excel workbooks and report sheet names", {
    responsibility: "read",
    acceptanceCriteria: criteria,
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.assignments?.map((assignment) => assignment.agentId), ["worker"]);

  const steps = await plannedSteps(dataDirectory, result.runId);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.id, "read-only-lookup");
  assert.equal(steps[0]!.risk, "read_only");
  assert.deepEqual(steps[0]!.acceptanceCriteria, criteria);
});

test("a declared read dispatch whose brief contains 邀请 is planned and the brief reaches its step", async (t) => {
  const dataDirectory = await home(t);
  // The objective alone carries no cue; only the brief does, so this case
  // exercises the brief argument of the pre-check.
  // 目标本身没有任何线索，只有简报有，因此这一用例检验的是预检查的简报参数。
  const workerBrief = "只读核对这份邀请函手册：列出每一页的标题并回答问题；不要修改任何文件。";
  const criteria = ["每一页的标题都已列出", "没有修改任何文件"];
  const result = await dispatch(dataDirectory, "Inventory the sales Excel files and report their sheet names", {
    responsibility: "read",
    acceptanceCriteria: criteria,
    workerBrief,
  });

  assert.equal(result.status, "completed");

  const steps = await plannedSteps(dataDirectory, result.runId);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.id, "read-only-lookup");
  assert.equal(steps[0]!.risk, "read_only");
  assert.deepEqual(steps[0]!.acceptanceCriteria, criteria);
  // The brief is attached to the step rather than used to refuse it.
  // 简报被附到步骤上，而不是被用来拒绝它。
  assert.equal(steps[0]!.workerBrief, workerBrief);
});

test("a declared write dispatch whose objective contains 'payment' is built as one reversible-write step", async (t) => {
  const dataDirectory = await home(t);
  // "payment" contains the external-action term "pay".
  // "payment" 含有外部动作词 "pay"。
  const criteria = ["十二月的付款统计已写进一个本地文件"];
  const result = await dispatch(dataDirectory, "Record the December payment statistics in a local summary file", {
    responsibility: "write",
    acceptanceCriteria: criteria,
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.assignments?.map((assignment) => assignment.agentId), ["worker"]);

  const steps = await plannedSteps(dataDirectory, result.runId);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.id, "local-delivery");
  assert.equal(steps[0]!.risk, "reversible_write");
  assert.deepEqual(steps[0]!.acceptanceCriteria, criteria);
  const order = steps[0]!.subagents?.[0];
  assert.equal(order?.id, "deliver");
  assert.equal(order?.agentId, "worker");
  assert.equal(order?.risk, "reversible_write");
  assert.deepEqual(order?.acceptanceCriteria, criteria);
});

test("a request that declares nothing and names a real external action is still refused at planning", async (t) => {
  const dataDirectory = await home(t);
  await assert.rejects(
    () => dispatch(dataDirectory, "把结论发给团队。", {}),
    /外部动作连接器尚未实现/,
  );

  // The Kernel closed the run with the same reason.
  // Kernel 以同样的原因关闭了该 Run。
  const events = await journalEvents(dataDirectory);
  const failed = events.find((event) => event.type === "run.status_changed" && event.payload?.status === "failed");
  assert.ok(failed, "the refused run must be closed as failed, never left in planning");
  assert.match(String(failed.payload?.reason), /^planning failed: 外部动作连接器尚未实现/);
});

test("a request that declares nothing is still refused when only its brief names the external action", async (t) => {
  const dataDirectory = await home(t);
  // The objective has no cue; the brief does. The undeclared branch still
  // consults both, as it did before the fix.
  // 目标没有线索，简报有。未声明职责的分支与修复前一样，仍然同时检查两者。
  await assert.rejects(
    () => dispatch(dataDirectory, "解释这个术语", { workerBrief: "把结论发给团队。" }),
    /外部动作连接器尚未实现/,
  );

  const events = await journalEvents(dataDirectory);
  const failed = events.find((event) => event.type === "run.status_changed" && event.payload?.status === "failed");
  assert.ok(failed, "the refused run must be closed as failed, never left in planning");
  assert.match(String(failed.payload?.reason), /^planning failed: 外部动作连接器尚未实现/);
});
