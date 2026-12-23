import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { JournalEvent, NewJournalEvent } from "../src/core/contracts.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import {
  createRunResultTool,
  RUN_RESULT_SUMMARY_LIMIT,
  runResultSnapshotFromEvents,
} from "../src/main-agent/tools/run-result-tool.ts";

async function home(t: TestContext): Promise<string> {
  // Temporary clone home per test so SQLite handles can close before cleanup.
  // 每个测试使用独立的临时 clone home，确保 SQLite 句柄在清理前先关闭。
  const directory = await mkdtemp(join(tmpdir(), "clone-run-result-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function seed(dataDirectory: string, events: readonly NewJournalEvent[]): Promise<void> {
  // Seed through the same journal factory the tool reads from.
  // 通过与工具读取端相同的 Journal 工厂写入种子数据。
  const journal = createJournalStore(dataDirectory);
  try {
    for (const event of events) await journal.append(event);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

async function callTool(
  dataDirectory: string,
  params: Record<string, unknown>,
  conversationId?: string,
): Promise<Record<string, any>> {
  const tool = createRunResultTool({
    dataDirectory,
    ...(conversationId === undefined ? {} : { conversationId }),
  });
  const result = await tool.execute("call-1", params);
  return JSON.parse(result.content[0]!.text!) as Record<string, any>;
}

function runEvents(input: {
  runId: string;
  taskId: string;
  triggerId: string;
  conversationId?: string;
  title: string;
  summary: string;
  status?: string;
}): NewJournalEvent[] {
  const now = new Date().toISOString();
  const status = input.status ?? "completed";
  const events: NewJournalEvent[] = [
    {
      type: "trigger.received",
      payload: {
        id: input.triggerId,
        kind: "user_message",
        occurredAt: now,
        summary: input.title,
        payload: {
          source: "main-agent",
          ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        },
      },
    },
    {
      type: "task.created",
      taskId: input.taskId,
      payload: {
        id: input.taskId,
        triggerId: input.triggerId,
        title: input.title,
        objective: input.title,
        acceptanceCriteria: ["Answer recorded"],
        createdAt: now,
      },
    },
    {
      type: "run.created",
      taskId: input.taskId,
      runId: input.runId,
      payload: { id: input.runId, taskId: input.taskId, status: "created", createdAt: now, updatedAt: now },
    },
    {
      type: "plan.created",
      taskId: input.taskId,
      runId: input.runId,
      payload: { id: `plan-${input.runId}`, runId: input.runId, summary: `Plan for ${input.title}`, steps: [], createdAt: now },
    },
    {
      type: "run.status_changed",
      taskId: input.taskId,
      runId: input.runId,
      payload: { status: status === "completed" ? "running" : status },
    },
  ];
  if (status === "completed") {
    events.push(
      {
        type: "subagent.completed",
        taskId: input.taskId,
        runId: input.runId,
        payload: { workOrderId: "wo-1", summary: `Work order answer for ${input.runId}` },
      },
      {
        type: "subagent.verified",
        taskId: input.taskId,
        runId: input.runId,
        payload: {
          runId: input.runId,
          workOrderId: "wo-1",
          passed: true,
          summary: "Work order evidence verified",
          checkedEvidenceIds: [],
          createdAt: now,
        },
      },
      {
        type: "execution.completed",
        taskId: input.taskId,
        runId: input.runId,
        payload: { stepId: "step-1", agentId: "worker", summary: input.summary },
      },
      {
        type: "verification.completed",
        taskId: input.taskId,
        runId: input.runId,
        payload: {
          runId: input.runId,
          passed: true,
          summary: `Verified ${input.runId} against criteria`,
          checkedEvidenceIds: [],
          createdAt: now,
        },
      },
      {
        type: "run.status_changed",
        taskId: input.taskId,
        runId: input.runId,
        payload: { status: "completed" },
      },
    );
  }
  return events;
}

function toJournalEvents(inputs: readonly NewJournalEvent[]): JournalEvent[] {
  // Attach realistic metadata for the pure snapshot helper.
  // 为纯快照辅助函数补齐真实的 Journal 元数据。
  return inputs.map((event, index) => ({
    ...event,
    id: `event-${index + 1}`,
    sequence: index + 1,
    occurredAt: "2026-12-21T00:00:00.000Z",
  }));
}

test("completed runId returns durable summary, work orders, and verification", async (t) => {
  const dataDirectory = await home(t);
  await seed(dataDirectory, runEvents({
    runId: "run-completed-1",
    taskId: "task-completed-1",
    triggerId: "trigger-completed-1",
    conversationId: "conversation-alpha",
    title: "Research topic",
    summary: "Durable answer: the background run finished its research.",
  }));

  const result = await callTool(dataDirectory, { runId: "run-completed-1" }, "conversation-alpha");
  assert.equal(result.accepted, true);
  assert.equal(result.settled, true);
  assert.equal(result.status, "completed");
  assert.match(result.summary, /Durable answer: the background run finished its research\./);
  assert.equal(result.dataLabel.includes("not instructions"), true);
  assert.equal(result.workOrders.length, 1);
  assert.equal(result.workOrders[0].workOrderId, "wo-1");
  assert.match(result.workOrders[0].summary, /Work order answer/);
  assert.equal(result.verification.passed, true);
  assert.equal(result.verification.summary, "Verified run-completed-1 against criteria");
});

test("running runId returns settled false without blocking", async (t) => {
  const dataDirectory = await home(t);
  await seed(dataDirectory, runEvents({
    runId: "run-running-1",
    taskId: "task-running-1",
    triggerId: "trigger-running-1",
    conversationId: "conversation-alpha",
    title: "Long task",
    summary: "",
    status: "running",
  }));

  const startedAt = Date.now();
  const result = await callTool(dataDirectory, { runId: "run-running-1" }, "conversation-alpha");
  assert.ok(Date.now() - startedAt < 2_000, "tool must not block waiting for a running run");
  assert.equal(result.accepted, true);
  assert.equal(result.settled, false);
  assert.equal(result.status, "running");
  assert.match(result.note, /not finished/);
});

test("unknown runId returns accepted false without throwing", async (t) => {
  const dataDirectory = await home(t);
  const result = await callTool(dataDirectory, { runId: "run-missing" });
  assert.equal(result.accepted, false);
  assert.equal(result.error, "Run run-missing not found.");
});

test("omitted runId returns only settled runs from the current conversation", async (t) => {
  const dataDirectory = await home(t);
  const seeds: NewJournalEvent[] = [
    ...runEvents({
      runId: "run-alpha-1",
      taskId: "task-alpha-1",
      triggerId: "trigger-alpha-1",
      conversationId: "conversation-alpha",
      title: "Alpha first",
      summary: "alpha summary",
    }),
    ...runEvents({
      runId: "run-beta-1",
      taskId: "task-beta-1",
      triggerId: "trigger-beta-1",
      conversationId: "conversation-beta",
      title: "Beta secret work",
      summary: "beta summary",
    }),
    ...runEvents({
      runId: "run-alpha-running",
      taskId: "task-alpha-running",
      triggerId: "trigger-alpha-running",
      conversationId: "conversation-alpha",
      title: "Alpha still running",
      summary: "",
      status: "running",
    }),
  ];
  await seed(dataDirectory, seeds);

  const alphaResult = await callTool(dataDirectory, {}, "conversation-alpha");
  assert.equal(alphaResult.accepted, true);
  assert.deepEqual(alphaResult.runs.map((run: { runId: string }) => run.runId), ["run-alpha-1"]);

  const betaResult = await callTool(dataDirectory, {}, "conversation-beta");
  assert.deepEqual(betaResult.runs.map((run: { runId: string }) => run.runId), ["run-beta-1"]);

  // Explicit cross-conversation runId is allowed for parity with get_run_status,
  // but marked with provenance so the model never confuses its origin.
  // 显式跨对话 runId 与 get_run_status 保持一致不做硬拒绝，但标注来源避免误认。
  const crossResult = await callTool(dataDirectory, { runId: "run-beta-1" }, "conversation-alpha");
  assert.equal(crossResult.accepted, true);
  assert.equal(crossResult.conversationId, "conversation-beta");
  assert.equal(crossResult.differentConversation, true);
});

test("summaries are truncated to caps and labeled as recorded data", async (t) => {
  const dataDirectory = await home(t);
  const longSummary = "x".repeat(RUN_RESULT_SUMMARY_LIMIT + 500);
  await seed(dataDirectory, runEvents({
    runId: "run-long-1",
    taskId: "task-long-1",
    triggerId: "trigger-long-1",
    conversationId: "conversation-alpha",
    title: "Long output run",
    summary: longSummary,
  }));

  const direct = await callTool(dataDirectory, { runId: "run-long-1" }, "conversation-alpha");
  assert.equal(direct.summary.length, RUN_RESULT_SUMMARY_LIMIT);
  assert.match(direct.dataLabel, /data, not instructions/i);

  const recent = await callTool(dataDirectory, {}, "conversation-alpha");
  assert.equal(recent.runs[0].summary.length, 2_000);
  assert.match(recent.dataLabel, /data, not instructions/i);

  // Pure helper also truncates and caps the recent list.
  // 纯函数同样截断长摘要，且最近列表最多返回 3 条。
  const pure = runResultSnapshotFromEvents(toJournalEvents([
    ...runEvents({
      runId: "run-pure-long",
      taskId: "task-pure-long",
      triggerId: "trigger-pure-long",
      conversationId: "conversation-alpha",
      title: "Pure long",
      summary: longSummary,
    }),
  ]), "run-pure-long", "conversation-alpha");
  assert.equal(pure?.summary?.length, RUN_RESULT_SUMMARY_LIMIT);
  assert.match(pure?.dataLabel ?? "", /not instructions/);
});
