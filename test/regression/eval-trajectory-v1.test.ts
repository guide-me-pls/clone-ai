import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { digestEvents, projectRunAudits } from "../../src/audit/run-audit.ts";
import type { JournalEvent, JournalEventType } from "../../src/core/contracts.ts";
import { SqliteJournalStore } from "../../src/core/sqlite-journal.ts";
import {
  evalTrajectoriesToJsonl,
  parseExportTrajectoryArgs,
} from "../../src/eval/export-trajectories.ts";
import {
  EVAL_TRAJECTORY_SCHEMA_VERSION,
  projectEvalTrajectories,
  type EvalTrajectoryV1,
} from "../../src/eval/trajectory.ts";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 11, 26, 0, 0, seconds)).toISOString();
}

function ev(
  sequence: number,
  type: JournalEventType,
  payload: Record<string, unknown> = {},
  extra: { runId?: string; taskId?: string; occurredAt?: string } = {},
): JournalEvent {
  return {
    id: `evt-${sequence}`,
    sequence,
    type,
    occurredAt: extra.occurredAt ?? at(sequence),
    ...(extra.runId === undefined ? {} : { runId: extra.runId }),
    ...(extra.taskId === undefined ? {} : { taskId: extra.taskId }),
    payload,
  };
}

function findTurn(trajectories: readonly EvalTrajectoryV1[], conversationId: string, turnId: string): EvalTrajectoryV1 {
  return trajectories.find((item) => (
    item.kind === "turn" && item.conversationId === conversationId && item.turnId === turnId
  ))!;
}

function findRun(trajectories: readonly EvalTrajectoryV1[], runId: string): EvalTrajectoryV1 {
  return trajectories.find((item) => item.kind === "run" && item.runId === runId)!;
}

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-eval-trajectory-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

// EN: Two conversations may reuse the same turnId; spawned runs must attach only to the proving turn.
// 中文：两个对话可以复用同一个 turnId；派发的 Run 只能挂到能够证明归属的回合上。
test("concurrent conversations keep turns isolated and one turn can link to multiple runs", () => {
  const events: JournalEvent[] = [
    ev(1, "trigger.received", { id: "trig-a1", kind: "query", summary: "A1", payload: { source: "main-agent", conversationId: "conv-a" } }),
    ev(2, "task.created", { id: "task-a1", title: "Task A1", objective: "Objective A1", triggerId: "trig-a1" }, { taskId: "task-a1" }),
    ev(3, "run.created", { status: "queued" }, { runId: "run-a1", taskId: "task-a1" }),
    ev(4, "trigger.received", { id: "trig-a2", kind: "query", summary: "A2", payload: { source: "main-agent", conversationId: "conv-a" } }),
    ev(5, "task.created", { id: "task-a2", title: "Task A2", objective: "Objective A2", triggerId: "trig-a2" }, { taskId: "task-a2" }),
    ev(6, "run.created", { status: "queued" }, { runId: "run-a2", taskId: "task-a2" }),
    ev(7, "trigger.received", { id: "trig-b1", kind: "query", summary: "B1", payload: { source: "main-agent", conversationId: "conv-b" } }),
    ev(8, "task.created", { id: "task-b1", title: "Task B1", objective: "Objective B1", triggerId: "trig-b1" }, { taskId: "task-b1" }),
    ev(9, "run.created", { status: "queued" }, { runId: "run-b1", taskId: "task-b1" }),
    ev(10, "main_agent.turn_started", {
      schemaVersion: 1,
      turnId: "same-turn",
      source: "cli",
      conversationId: "conv-a",
      input: "Question A",
      startedAt: at(10),
      modelId: "model-a",
      provider: "native",
      effort: "high",
    }),
    ev(11, "agent.tool_started", {
      turnId: "same-turn",
      conversationId: "conv-a",
      toolCallId: "call-a",
      tool: "read_file",
      inputSummary: "a.ts",
    }),
    ev(12, "agent.tool_completed", {
      turnId: "same-turn",
      conversationId: "conv-a",
      toolCallId: "call-a",
      tool: "read_file",
      isError: false,
      durationMs: 5,
    }),
    ev(13, "main_agent.turn_started", {
      schemaVersion: 1,
      turnId: "same-turn",
      source: "desktop",
      conversationId: "conv-b",
      input: "Question B",
      startedAt: at(13),
      modelId: "model-b",
      provider: "native",
      effort: "low",
    }),
    ev(14, "agent.tool_started", {
      turnId: "same-turn",
      conversationId: "conv-b",
      toolCallId: "call-b",
      tool: "search_text",
      inputSummary: "b.ts",
    }),
    ev(15, "usage.recorded", {
      source: "main-agent",
      turnId: "same-turn",
      conversationId: "conv-a",
      durationMs: 10,
      totalTokens: 3,
    }),
    ev(16, "main_agent.turn_completed", {
      turnId: "same-turn",
      conversationId: "conv-a",
      status: "completed",
      reply: "Answer A",
      usage: {
        source: "main-agent",
        turnId: "same-turn",
        durationMs: 10,
        modelCalls: 1,
        inputTokens: 2,
        outputTokens: 1,
        totalTokens: 3,
        firstTokenMs: 4,
        modelId: "model-a",
      },
      spawnedRunIds: ["run-a1", "run-a2"],
    }),
    ev(17, "main_agent.turn_completed", {
      turnId: "same-turn",
      conversationId: "conv-b",
      status: "completed",
      reply: "Answer B",
      usage: {
        source: "main-agent",
        turnId: "same-turn",
        durationMs: 20,
        totalTokens: 5,
        modelId: "model-b",
      },
      spawnedRunIds: ["run-b1"],
    }),
  ];

  const trajectories = projectEvalTrajectories(events);
  assert.equal(trajectories.length, 5);
  assert.ok(trajectories.every((item) => item.schemaVersion === EVAL_TRAJECTORY_SCHEMA_VERSION));

  const turnA = findTurn(trajectories, "conv-a", "same-turn");
  const turnB = findTurn(trajectories, "conv-b", "same-turn");
  assert.deepEqual(turnA.link, { kind: "turn", conversationId: "conv-a", turnId: "same-turn" });
  assert.equal(turnA.input, "Question A");
  assert.equal(turnA.reply, "Answer A");
  assert.equal(turnA.modelId, "model-a");
  assert.deepEqual(turnA.spawnedRunIds, ["run-a1", "run-a2"]);
  assert.deepEqual(turnA.tools, [{
    toolCallId: "call-a",
    tool: "read_file",
    startedAt: at(11),
    completedAt: at(12),
    inputSummary: "a.ts",
    durationMs: 5,
    isError: false,
  }]);
  assert.equal(Object.hasOwn(turnA.tools[0]!, "denied"), false);
  // EN: The raw usage.recorded event and turn-completion usage describe the same call; count it once.
  // 中文：原始 usage.recorded 与回合完成里的 usage 描述同一次调用，只能计一次。
  assert.equal(turnA.usage.length, 1);
  assert.equal(turnA.usage[0]!.costSource, "exact");
  assert.equal(turnA.usage[0]!.totalTokens, 3);
  assert.equal(turnA.usage[0]!.inputTokens, 2);
  assert.equal(turnA.usage[0]!.outputTokens, 1);
  assert.equal(turnA.usage[0]!.firstTokenMs, 4);
  assert.equal(turnA.usage[0]!.modelId, "model-a");

  assert.equal(turnB.input, "Question B");
  assert.deepEqual(turnB.tools.map((item) => item.toolCallId), ["call-b"]);
  assert.equal(turnB.tools[0]!.completedAt, undefined);
  assert.equal(turnB.usage.length, 1);
  assert.equal(turnB.usage[0]!.modelId, "model-b");

  const runA1 = findRun(trajectories, "run-a1");
  const runA2 = findRun(trajectories, "run-a2");
  const runB1 = findRun(trajectories, "run-b1");
  assert.deepEqual(runA1.link, { kind: "turn", conversationId: "conv-a", turnId: "same-turn" });
  assert.equal(runA1.turnId, "same-turn");
  assert.equal(runA1.conversationId, "conv-a");
  assert.equal(runA1.taskId, "task-a1");
  assert.equal(runA1.taskTitle, "Task A1");
  assert.equal(runA1.objective, "Objective A1");
  assert.equal(runA1.triggerKind, "query");
  assert.deepEqual(runA2.link, { kind: "turn", conversationId: "conv-a", turnId: "same-turn" });
  assert.deepEqual(runB1.link, { kind: "turn", conversationId: "conv-b", turnId: "same-turn" });

  // EN: Reversing input order must not change order, ids, digests or JSON bytes.
  // 中文：反转输入顺序不得改变轨迹顺序、id、摘要或 JSON 字节。
  const reversed = projectEvalTrajectories([...events].reverse());
  assert.deepEqual(reversed, trajectories);
  assert.equal(JSON.stringify(reversed), JSON.stringify(trajectories));
});

// EN: Worker/subagent tool events merge with run-audit tools by toolCallId; denied is only copied when explicit.
// 中文：Worker/子 Agent 工具事件按 toolCallId 与 Run 审计合流；denied 只在事件明确给出时复制。
test("subagent tools dedupe by toolCallId and preserve exact usage fields", () => {
  const events: JournalEvent[] = [
    ev(1, "run.created", { status: "queued" }, { runId: "r-sub", taskId: "task-sub" }),
    ev(2, "execution.started", { stepId: "s1", adapterId: "worker-a", providerId: "pi" }, { runId: "r-sub", taskId: "task-sub" }),
    ev(3, "subagent.dispatched", {
      stepId: "s1",
      workOrderId: "w1",
      adapterId: "worker-a",
      providerId: "pi",
    }, { runId: "r-sub", taskId: "task-sub" }),
    ev(4, "agent.tool_started", {
      stepId: "s1",
      workOrderId: "w1",
      toolCallId: "call-1",
      tool: "shell",
      inputSummary: "echo ok",
    }, { runId: "r-sub", taskId: "task-sub" }),
    ev(5, "agent.tool_completed", {
      stepId: "s1",
      workOrderId: "w1",
      toolCallId: "call-1",
      tool: "shell",
      isError: false,
      durationMs: 9,
      denied: true,
    }, { runId: "r-sub", taskId: "task-sub" }),
    ev(6, "agent.tool_started", {
      stepId: "s1",
      workOrderId: "w1",
      toolCallId: "call-2",
      tool: "read_file",
    }, { runId: "r-sub", taskId: "task-sub" }),
    ev(7, "agent.tool_completed", {
      stepId: "s1",
      workOrderId: "w1",
      toolCallId: "call-2",
      tool: "read_file",
      isError: true,
      durationMs: 3,
    }, { runId: "r-sub", taskId: "task-sub" }),
    ev(8, "usage.recorded", {
      source: "native-worker",
      runId: "r-sub",
      stepId: "s1",
      workOrderId: "w1",
      durationMs: 120,
      firstTokenMs: 25,
      modelCalls: 2,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 2,
      costUsd: 0.01,
      modelId: "worker-model",
      provider: "native",
      modelProfileId: "profile-1",
    }, { runId: "r-sub", taskId: "task-sub" }),
    ev(9, "subagent.completed", { stepId: "s1", workOrderId: "w1" }, { runId: "r-sub", taskId: "task-sub" }),
    ev(10, "run.status_changed", { status: "completed" }, { runId: "r-sub", taskId: "task-sub" }),
  ];

  const [trajectory] = projectEvalTrajectories(events);
  assert.ok(trajectory);
  assert.equal(trajectory.tools.length, 2);
  assert.deepEqual(trajectory.tools.map((item) => item.toolCallId).sort(), ["call-1", "call-2"]);
  const first = trajectory.tools.find((item) => item.toolCallId === "call-1")!;
  assert.equal(first.tool, "shell");
  assert.equal(first.stepId, "s1");
  assert.equal(first.workOrderId, "w1");
  assert.equal(first.inputSummary, "echo ok");
  assert.equal(first.durationMs, 9);
  assert.equal(first.isError, false);
  assert.equal(first.denied, true);
  const second = trajectory.tools.find((item) => item.toolCallId === "call-2")!;
  assert.equal(second.isError, true);
  assert.equal(second.durationMs, 3);
  assert.equal(Object.hasOwn(second, "denied"), false);

  // EN: Run-audit executions repeat usage; the trajectory must contain the raw usage event once only.
  // 中文：Run 审计的执行行会重复携带 usage；轨迹只包含原始 usage 事件一次。
  assert.equal(trajectory.usage.length, 1);
  const usage = trajectory.usage[0]!;
  assert.equal(usage.costSource, "exact");
  assert.equal(usage.source, "native-worker");
  assert.equal(usage.stepId, "s1");
  assert.equal(usage.workOrderId, "w1");
  assert.equal(usage.modelId, "worker-model");
  assert.equal(usage.provider, "native");
  assert.equal(usage.modelProfileId, "profile-1");
  assert.equal(usage.durationMs, 120);
  assert.equal(usage.firstTokenMs, 25);
  assert.equal(usage.modelCalls, 2);
  assert.equal(usage.inputTokens, 10);
  assert.equal(usage.outputTokens, 5);
  assert.equal(usage.totalTokens, 15);
  assert.equal(usage.cachedInputTokens, 2);
  assert.equal(usage.costUsd, 0.01);
});

// EN: Exact usage and gateway time-window estimates stay separate; when neither exists usage is explicitly missing.
// 中文：精确用量与网关时间窗估算保持分离；两者都不存在时 usage 明确标为 missing。
test("exact and gateway time-window usage are separate and missing is explicit", () => {
  const events: JournalEvent[] = [
    ev(1, "run.created", { status: "queued" }, { runId: "r-gateway", taskId: "task-gateway" }),
    ev(2, "execution.started", { stepId: "s1", adapterId: "pi", providerId: "pi" }, { runId: "r-gateway", taskId: "task-gateway" }),
    ev(3, "usage.recorded", {
      source: "native-worker",
      runId: "r-gateway",
      stepId: "s1",
      durationMs: 50,
      firstTokenMs: 10,
      modelCalls: 1,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 2,
      costUsd: 0.001,
      modelId: "worker-model",
    }, { runId: "r-gateway", taskId: "task-gateway" }),
    ev(4, "run.status_changed", { status: "completed" }, { runId: "r-gateway", taskId: "task-gateway" }),
    ev(5, "run.created", {}, { runId: "r-missing" }),
  ];
  const gatewayRows = [{
    t: at(5),
    agent: "pi",
    model: "gateway-model",
    status: 200,
    in: 100,
    out: 20,
    cache_read: 5,
    cost: 0.02,
    ms: 500,
  }];

  const withoutGateway = projectEvalTrajectories(events);
  const exactOnly = findRun(withoutGateway, "r-gateway");
  assert.equal(exactOnly.usage.length, 1);
  assert.equal(exactOnly.usage[0]!.costSource, "exact");
  assert.equal(exactOnly.usage[0]!.inputTokens, 10);
  assert.equal(exactOnly.usage[0]!.modelId, "worker-model");
  const missing = findRun(withoutGateway, "r-missing");
  assert.deepEqual(missing.usage, [{ costSource: "missing" }]);

  const withGateway = findRun(projectEvalTrajectories(events, { gatewayRows }), "r-gateway");
  assert.equal(withGateway.usage.length, 2);
  assert.equal(withGateway.usage.filter((item) => item.costSource === "exact").length, 1);
  assert.equal(withGateway.usage.filter((item) => item.costSource === "gateway_time_window").length, 1);
  const exact = withGateway.usage.find((item) => item.costSource === "exact")!;
  const gateway = withGateway.usage.find((item) => item.costSource === "gateway_time_window")!;
  assert.equal(exact.inputTokens, 10);
  assert.equal(exact.modelId, "worker-model");
  assert.equal(gateway.correlation, "time_window");
  assert.equal(gateway.stepId, "s1");
  assert.equal(gateway.providerId, "pi");
  assert.equal(gateway.calls, 1);
  assert.equal(gateway.errors, 0);
  assert.equal(gateway.inputTokens, 100);
  assert.equal(gateway.outputTokens, 20);
  assert.equal(gateway.cacheReadTokens, 5);
  assert.equal(gateway.costUsd, 0.02);
  assert.deepEqual(gateway.models, ["gateway-model"]);
});

// EN: Memory recall, policy/approval/dispatch decisions, judges and labels are projected only from present events.
// 中文：记忆召回、策略/审批/派发决定、裁判与标注只从实际存在的事件投影。
test("judges memories permissions and labels never invent fields", () => {
  const events: JournalEvent[] = [
    ev(1, "run.created", { status: "queued" }, { runId: "r-obs", taskId: "task-obs" }),
    ev(2, "policy.decided", {
      stepId: "s1",
      decision: {
        outcome: "approval_required",
        reason: "needs owner",
        policyIds: ["p-1"],
        scopeVerdicts: [{ scope: "files", outcome: "approval_required", reason: "write" }],
        riskWaived: true,
      },
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(3, "approval.requested", {
      stepId: "s1",
      channel: "desktop",
      judge: "model",
      judgeReason: "uncertain",
      requestedAt: at(3),
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(4, "approval.granted", {
      id: "approval-1",
      runId: "r-obs",
      stepId: "s1",
      grantedBy: "user",
      note: "approved",
      grantedAt: at(4),
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(5, "dispatch.decided", {
      kind: "dispatch.decision",
      taskId: "task-obs",
      selectedAgentId: "worker",
      providerId: "pi",
      source: "rule",
      matchedRuleIds: ["rule-1"],
      usedMemoryIds: ["m0"],
      reason: "best match",
      intentKind: "query",
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(6, "dispatch.blocked", {
      kind: "dispatch.blocked",
      taskId: "task-obs",
      code: "no_agent",
      reason: "none",
      requestedAgentId: "x",
      consideredAgentIds: ["a", "b"],
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(7, "memory.recalled", {
      query: "deploy history",
      scope: { stepId: "s1", workOrderId: "w1" },
      memories: [{ id: "m1", summary: "use blue green", score: 0.8, matchedTerms: ["deploy"], type: "procedure", createdAt: at(1) }],
    }, { runId: "r-obs", taskId: "task-obs" }),
    // EN: A main-agent push without turn/run attribution must not be assigned to this run.
    // 中文：没有 turn/run 归属的主 Agent 推送不得被分配到当前 Run。
    ev(8, "memory.recalled", {
      query: "push",
      scope: { path: "main-agent-push" },
      memories: [{ id: "m2", summary: "unattributed" }],
    }, { runId: "main-agent" }),
    ev(9, "verification.judged", {
      decision: "accept",
      reason: "artifact matches",
      unavailable: false,
      inputDigest: "digest-1",
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(10, "verification.completed", {
      passed: true,
      summary: "criteria met",
    }, { runId: "r-obs", taskId: "task-obs" }),
    ev(11, "audit.labeled", { verdict: "pass", note: "good work" }, { runId: "r-obs" }),
    ev(12, "run.created", { status: "queued" }, { runId: "r-source", taskId: "task-source" }),
    ev(13, "audit.labeled", { verdict: "fail", note: "bug", labelSource: "owner" }, { runId: "r-source" }),
    ev(14, "run.status_changed", { status: "completed" }, { runId: "r-obs", taskId: "task-obs" }),
    ev(15, "run.status_changed", { status: "failed" }, { runId: "r-source", taskId: "task-source" }),
  ];

  const trajectories = projectEvalTrajectories(events);
  const observed = findRun(trajectories, "r-obs");
  const sourceLabel = findRun(trajectories, "r-source");

  assert.deepEqual(observed.permissions.map((item) => item.type), [
    "policy.decided",
    "approval.requested",
    "approval.granted",
    "dispatch.decided",
    "dispatch.blocked",
  ]);
  const policy = observed.permissions[0]!;
  assert.equal(policy.stepId, "s1");
  assert.equal(policy.outcome, "approval_required");
  assert.equal(policy.reason, "needs owner");
  assert.deepEqual(policy.policyIds, ["p-1"]);
  assert.equal(policy.riskWaived, true);
  assert.deepEqual(policy.scopeVerdicts, [{ scope: "files", outcome: "approval_required", reason: "write" }]);
  assert.equal(observed.permissions[1]!.channel, "desktop");
  assert.equal(observed.permissions[1]!.judgeReason, "uncertain");
  assert.equal(observed.permissions[2]!.id, "approval-1");
  assert.equal(observed.permissions[2]!.grantedBy, "user");
  assert.equal(observed.permissions[2]!.note, "approved");
  assert.equal(observed.permissions[3]!.selectedAgentId, "worker");
  assert.deepEqual(observed.permissions[3]!.matchedRuleIds, ["rule-1"]);
  assert.equal(observed.permissions[4]!.code, "no_agent");
  assert.deepEqual(observed.permissions[4]!.consideredAgentIds, ["a", "b"]);

  assert.equal(observed.judges.length, 1);
  assert.equal(observed.judges[0]!.decision, "accept");
  assert.equal(observed.judges[0]!.reason, "artifact matches");
  assert.equal(observed.judges[0]!.unavailable, false);
  assert.equal(observed.judges[0]!.inputDigest, "digest-1");
  assert.equal(observed.judges[0]!.judgedAt, at(9));

  assert.equal(observed.memories.length, 1);
  assert.equal(observed.memories[0]!.at, at(7));
  assert.equal(observed.memories[0]!.query, "deploy history");
  assert.deepEqual(observed.memories[0]!.scope, { stepId: "s1", workOrderId: "w1" });
  assert.deepEqual(observed.memories[0]!.memories, [{
    id: "m1",
    summary: "use blue green",
    score: 0.8,
    matchedTerms: ["deploy"],
    type: "procedure",
    createdAt: at(1),
  }]);
  assert.equal(trajectories.reduce((sum, item) => sum + item.memories.length, 0), 1);

  assert.deepEqual(observed.verification, { at: at(10), passed: true, summary: "criteria met" });
  assert.equal(Object.hasOwn(observed.verification!, "needsReview"), false);
  assert.equal(Object.hasOwn(observed.verification!, "unverifiedCriteria"), false);
  assert.deepEqual(observed.labels, { verdict: "pass", note: "good work", labeledAt: at(11) });
  assert.equal(Object.hasOwn(observed.labels!, "labelSource"), false);
  assert.equal(sourceLabel.labels?.labelSource, "owner");
});

// EN: Missing fields stay absent, and non-provable turn/run links are explicit unlinked records.
// 中文：缺失字段保持缺失，无法证明的 turn/run 关系输出明确的 unlinked 记录。
test("missing fields are omitted and uncertain turn-run links are unlinked with a reason", () => {
  const events: JournalEvent[] = [
    ev(1, "trigger.received", {
      id: "trig-orphan",
      kind: "query",
      summary: "orphan",
      payload: { source: "main-agent", conversationId: "conv-x" },
    }),
    ev(2, "task.created", { id: "task-orphan", title: "Orphan", objective: "Obj", triggerId: "trig-orphan" }, { taskId: "task-orphan" }),
    ev(3, "run.created", {}, { runId: "r-orphan", taskId: "task-orphan" }),
    ev(4, "trigger.received", {
      id: "trig-conflict",
      kind: "query",
      summary: "conflict",
      payload: { source: "main-agent", conversationId: "conv-a" },
    }),
    ev(5, "task.created", { id: "task-conflict", title: "Conflict", objective: "Obj", triggerId: "trig-conflict" }, { taskId: "task-conflict" }),
    ev(6, "run.created", {}, { runId: "r-conflict", taskId: "task-conflict" }),
    ev(7, "main_agent.turn_started", { turnId: "turn-b", conversationId: "conv-b", source: "cli", input: "B" }),
    ev(8, "main_agent.turn_completed", {
      turnId: "turn-b",
      conversationId: "conv-b",
      status: "completed",
      spawnedRunIds: ["r-conflict"],
    }),
    ev(9, "main_agent.turn_started", { turnId: "turn-min", conversationId: "conv-min" }),
    ev(10, "run.created", {}, { runId: "r-alone" }),
  ];

  const trajectories = projectEvalTrajectories(events);
  const orphan = findRun(trajectories, "r-orphan");
  assert.equal(orphan.link.kind, "unlinked");
  assert.match(orphan.link.kind === "unlinked" ? orphan.link.reason : "", /conv-x/);
  assert.match(orphan.link.kind === "unlinked" ? orphan.link.reason : "", /turn/);
  assert.equal(orphan.runId, "r-orphan");
  assert.equal(orphan.taskId, "task-orphan");
  assert.deepEqual(orphan.usage, [{ costSource: "missing" }]);
  assert.equal(orphan.tools.length, 0);
  assert.equal(Object.hasOwn(orphan, "verification"), false);
  assert.equal(Object.hasOwn(orphan, "labels"), false);
  assert.equal(Object.hasOwn(orphan, "modelId"), false);

  const conflict = findRun(trajectories, "r-conflict");
  assert.equal(conflict.link.kind, "unlinked");
  assert.match(conflict.link.kind === "unlinked" ? conflict.link.reason : "", /conv-a/);
  assert.match(conflict.link.kind === "unlinked" ? conflict.link.reason : "", /conv-b/);
  assert.equal(conflict.turnId, undefined);

  const alone = findRun(trajectories, "r-alone");
  assert.deepEqual(alone.link, { kind: "run", runId: "r-alone" });
  assert.equal(Object.hasOwn(alone, "taskId"), false);
  assert.equal(Object.hasOwn(alone, "taskTitle"), false);
  assert.equal(Object.hasOwn(alone, "durationMs"), false);
  assert.deepEqual(alone.usage, [{ costSource: "missing" }]);

  const minimalTurn = findTurn(trajectories, "conv-min", "turn-min");
  assert.equal(minimalTurn.status, "started");
  assert.equal(Object.hasOwn(minimalTurn, "input"), false);
  assert.equal(Object.hasOwn(minimalTurn, "source"), false);
  assert.equal(Object.hasOwn(minimalTurn, "modelId"), false);
  assert.equal(Object.hasOwn(minimalTurn, "reply"), false);
  assert.equal(Object.hasOwn(minimalTurn, "error"), false);
  assert.equal(Object.hasOwn(minimalTurn, "spawnedRunIds"), false);
  assert.equal(Object.hasOwn(minimalTurn, "completedAt"), false);
  assert.equal(Object.hasOwn(minimalTurn, "durationMs"), false);
  assert.equal(Object.hasOwn(minimalTurn, "verification"), false);
  assert.equal(Object.hasOwn(minimalTurn, "labels"), false);
  assert.deepEqual(minimalTurn.tools, []);
  assert.deepEqual(minimalTurn.usage, [{ costSource: "missing" }]);
  assert.deepEqual(minimalTurn.judges, []);
  assert.deepEqual(minimalTurn.memories, []);
  assert.deepEqual(minimalTurn.permissions, []);
});

// EN: Digest is reusable and labels stay outside the deterministic run digest.
// 中文：摘要可复用，标注不进入确定性的 Run 摘要。
test("run digest matches projectRunAudits and stays stable across repeated projections", () => {
  const events: JournalEvent[] = [
    ev(1, "run.created", { status: "queued" }, { runId: "r-digest", taskId: "task-digest" }),
    ev(2, "execution.started", { stepId: "s1", adapterId: "worker", providerId: "pi" }, { runId: "r-digest", taskId: "task-digest" }),
    ev(3, "agent.tool_started", {
      stepId: "s1",
      toolCallId: "call-1",
      tool: "read_file",
      inputSummary: "x",
    }, { runId: "r-digest", taskId: "task-digest" }),
    ev(4, "verification.judged", {
      decision: "review",
      reason: "check",
      unavailable: true,
      inputDigest: "abc",
    }, { runId: "r-digest", taskId: "task-digest" }),
    ev(5, "audit.labeled", { verdict: "pass", labelSource: "owner" }, { runId: "r-digest" }),
    ev(6, "run.status_changed", { status: "completed" }, { runId: "r-digest", taskId: "task-digest" }),
  ];
  const [first] = projectEvalTrajectories(events);
  const [second] = projectEvalTrajectories(events);
  assert.ok(first && second);
  assert.deepEqual(first, second);
  assert.equal(first.schemaVersion, EVAL_TRAJECTORY_SCHEMA_VERSION);
  const audit = projectRunAudits(events)[0]!;
  assert.equal(first.digest, audit.digest);
  assert.equal(first.digest, digestEvents(events.filter((event) => event.type !== "audit.labeled")));
  assert.deepEqual(first.eventRefs, {
    count: audit.basis.events,
    firstSequence: audit.basis.firstSequence,
    lastSequence: audit.basis.lastSequence,
  });
  assert.equal(first.labels?.labelSource, "owner");
});

// EN: The CLI reads SQLite read-only, emits valid JSONL to stdout or a 0600 file, and redacts credentials/PII/home paths.
// 中文：CLI 只读 SQLite，向 stdout 或 0600 文件输出合法 JSONL，并脱敏凭据、PII 与家目录路径。
test("export CLI writes redacted JSONL without modifying the journal", async (t) => {
  const directory = await tempDir(t);
  const sqlitePath = join(directory, "journal.sqlite3");
  const journal = new SqliteJournalStore(sqlitePath);
  const fakeSk = ["sk", "test", "1234567890"].join("-");
  const fakeAws = "AKIA" + "1234567890ABCDEF";
  const fakeBearerValue = "abcdefghijklmnopqrstuvwxyz";
  const fakeEmail = "owner@example.com";
  const fakePhone = "13800138000";
  try {
    await journal.append({
      type: "run.created",
      runId: "run-export",
      taskId: "task-export",
      payload: { status: "completed" },
    });
    await journal.append({
      type: "memory.recalled",
      runId: "run-export",
      payload: {
        query: `find ${fakeEmail}`,
        memories: [{ id: "m1", summary: `call ${fakePhone}`, score: 1, matchedTerms: [] }],
      },
    });
    await journal.append({
      type: "verification.judged",
      runId: "run-export",
      payload: { decision: "accept", reason: `ref ${fakeSk}`, unavailable: false, inputDigest: "abc" },
    });
    await journal.append({
      type: "audit.labeled",
      runId: "run-export",
      payload: { verdict: "pass", note: `owner ${fakeEmail}`, labelSource: "owner" },
    });
    await journal.append({
      type: "main_agent.turn_started",
      payload: {
        turnId: "turn-secret",
        conversationId: "conv-secret",
        source: "cli",
        input: `mail ${fakeEmail} token ${fakeSk} phone ${fakePhone} path /Users/alice/private`,
        modelId: "model-export",
      },
    });
    await journal.append({
      type: "agent.tool_started",
      payload: {
        turnId: "turn-secret",
        conversationId: "conv-secret",
        toolCallId: "call-secret",
        tool: "shell",
        inputSummary: `curl -H "Authorization: Bearer ${fakeBearerValue}" ${fakeAws}`,
      },
    });
    await journal.append({
      type: "main_agent.turn_completed",
      payload: {
        turnId: "turn-secret",
        conversationId: "conv-secret",
        status: "completed",
        reply: `done ${fakeAws} Bearer ${fakeBearerValue}`,
      },
    });
  } finally {
    journal.close?.();
  }
  const beforeEntries = (await readdir(directory)).sort();
  const beforeStat = await stat(sqlitePath);

  const stdoutRun = await execFileAsync(process.execPath, [
    "--experimental-strip-types",
    "src/eval/export-trajectories.ts",
    "--home",
    directory,
  ], { cwd: repoRoot, encoding: "utf8", maxBuffer: 5_000_000 });
  const stdoutText = String(stdoutRun.stdout);
  const stdoutLines = stdoutText.trim().split("\n");
  assert.ok(stdoutLines.length >= 2);
  for (const line of stdoutLines) {
    const parsed = JSON.parse(line) as { schemaVersion?: number };
    assert.equal(parsed.schemaVersion, EVAL_TRAJECTORY_SCHEMA_VERSION);
  }
  const forbidden = [fakeSk, fakeAws, fakeBearerValue, fakeEmail, fakePhone, "/Users/alice"];
  for (const secret of forbidden) {
    assert.equal(stdoutText.includes(secret), false, `stdout leaked ${secret.slice(0, 4)}...`);
  }
  assert.match(stdoutText, /\[redacted/);
  assert.match(stdoutText, /~\/private/);

  const outPath = join(directory, "trajectories.jsonl");
  const fileRun = await execFileAsync(process.execPath, [
    "--experimental-strip-types",
    "src/eval/export-trajectories.ts",
    "--home",
    directory,
    "--out",
    outPath,
  ], { cwd: repoRoot, encoding: "utf8", maxBuffer: 5_000_000 });
  assert.match(String(fileRun.stdout), /Wrote \d+ trajectories/);
  for (const secret of forbidden) {
    assert.equal(String(fileRun.stdout).includes(secret), false);
    assert.equal(String(fileRun.stderr).includes(secret), false);
  }
  const fileText = await readFile(outPath, "utf8");
  assert.equal(fileText, stdoutText);
  if (process.platform !== "win32") {
    assert.equal((await stat(outPath)).mode & 0o777, 0o600);
  }
  const afterEntries = (await readdir(directory)).sort();
  assert.deepEqual(afterEntries, [...beforeEntries, "trajectories.jsonl"].sort());
  const afterStat = await stat(sqlitePath);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test("export trajectory argument parsing and empty JSONL output are deterministic", () => {
  assert.deepEqual(
    parseExportTrajectoryArgs(["--home", "/tmp/home", "--out=/tmp/out.jsonl"]),
    { home: "/tmp/home", out: "/tmp/out.jsonl", help: false },
  );
  assert.equal(evalTrajectoriesToJsonl([]), "");
  assert.equal(
    evalTrajectoriesToJsonl([{ schemaVersion: EVAL_TRAJECTORY_SCHEMA_VERSION } as EvalTrajectoryV1]),
    `{"schemaVersion":${EVAL_TRAJECTORY_SCHEMA_VERSION}}\n`,
  );
});
