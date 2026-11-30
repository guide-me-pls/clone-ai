/**
 * Run audit: one self-contained, replayable record per Run, projected from the
 * journal and nothing else.
 *
 * It exists because the journal is the only truth, but it is a flat event
 * stream: answering "why did this run fail, which provider, after how long,
 * with what evidence, under which policy decision" meant reading raw events,
 * and until now a failed step did not even record its reason. An eval needs the
 * same answers as a joined row, so this projection produces exactly that, plus
 * a digest so an exported record can be checked against the journal later.
 *
 * Run 审计：从 Journal 且仅从 Journal 投影出的、每个 Run 一条自包含可重放的记录。
 *
 * 之所以需要它：Journal 是唯一真相，但它是扁平事件流；回答"这个 Run 为何失败、哪个 Provider、
 * 多久之后、带着什么证据、经过哪次策略决定"需要读原始事件，而此前失败步骤连原因都不记录。
 * 评估需要的正是这些答案的一行联表记录，所以这个投影直接产出它，并附一个摘要，使导出的记录
 * 之后可以与 Journal 对账。
 */
import { createHash } from "node:crypto";

import type { JournalEvent, PolicyDecision } from "../core/contracts.ts";
import { usageForWindow, type GatewayRequestRow, type GatewayUsage } from "../integrations/magpie-usage.ts";

export type FailureStage = "none" | "planning" | "policy" | "execution" | "verification" | "cancelled" | "unknown";

/** One tool call a worker made, in order, so the audit answers "what did it actually do". 一个 Worker 按顺序发起的工具调用，使审计能回答"它实际做了什么"。 */
export interface AuditToolCall {
  tool: string;
  startedAt: string;
  durationMs?: number;
  isError?: boolean;
  /** Redacted, bounded arguments. 已脱敏、有界的入参。 */
  inputSummary?: string;
}

export interface AuditExecution {
  stepId: string;
  /** Subagent work order id when the step delegated; absent for a single-agent step. 步骤委派子 Agent 时的 WorkOrder id；单 Agent 步骤没有。 */
  workOrderId?: string;
  agentId?: string;
  providerId?: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  progressEvents: number;
  outcome: "completed" | "failed" | "unfinished";
  failure?: { message: string; category?: string; signature?: string; exitCode?: number | null };
  /** Model-gateway view of this execution (tokens, cost, HTTP errors). Inferred by time window, never exact. 模型网关视角下的此次执行（token、费用、HTTP 错误）；按时间窗口推断，不是精确归因。 */
  gatewayUsage?: GatewayUsage;
  /**
   * The tools this execution called, in order. Browser tools are the ones an
   * owner most needs to see: a screenshot that returned an image leaves no
   * path-based evidence, so without this list the visual iteration is invisible
   * in the audit.
   * 本次执行按顺序调用的工具。浏览器工具是所有者最需要看到的：返回图片的截图不会留下基于路径的
   * 证据，没有这个列表，视觉迭代在审计里就是不可见的。
   */
  tools?: AuditToolCall[];
  /** Exact usage reported by the adapter for this execution. Adapter 为本次执行报告的精确用量。 */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedInputTokens?: number;
    modelCalls?: number;
    costUsd?: number;
  };
}

export interface AuditEvidence {
  stepId: string;
  kind: string;
  producedBy?: string;
  locator?: string;
  summary: string;
}

export interface AuditLabel {
  verdict: "pass" | "fail";
  note?: string;
  labeledAt: string;
}

/**
 * The latest artifact-judge verdict for the run, as journaled. Kept separate
 * from `verification` because it is one judge's opinion inside verification,
 * and the calibration scores it on its own.
 * Run 最新的产物裁判判定，按 Journal 所记。与 `verification` 分开，因为它只是验证过程中
 * 一个裁判的意见，校准要单独给它打分。
 */
export interface AuditJudgeVerdict {
  decision: "accept" | "review";
  reason: string;
  /** True when the judge could not be asked at all. 裁判根本无法被询问时为 true。 */
  unavailable: boolean;
  /** sha256 of what the judge saw. 裁判所见内容的 sha256。 */
  inputDigest: string;
  judgedAt: string;
}

export interface RunAuditRecord {
  runId: string;
  /** Latest owner verdict, kept out of the digest because it is judgement, not what happened. 所有者最新的判定；它是判断而不是发生过的事，所以不进摘要。 */
  label?: AuditLabel;
  /** True when the owner deleted the session from the conversation list; the record itself stays. 所有者已把会话从列表删除；记录本身保留。 */
  deleted?: boolean;
  taskTitle?: string;
  objective?: string;
  triggerKind?: string;
  status: string;
  createdAt?: string;
  endedAt?: string;
  durationMs?: number;
  plan: Array<{ id: string; title: string; risk: string; agentId?: string; scopes?: unknown; subagents: number }>;
  policy: Array<{ stepId: string; outcome: PolicyDecision["outcome"]; reason: string; policyIds?: string[]; scopeVerdicts?: PolicyDecision["scopeVerdicts"] }>;
  executions: AuditExecution[];
  evidence: AuditEvidence[];
  verification?: { passed: boolean; needsReview: boolean; unverifiedCriteria: string[]; summary: string };
  /** Latest artifact-judge verdict; absent when the judge was never consulted. 最新的产物裁判判定；裁判从未被询问时不存在。 */
  judge?: AuditJudgeVerdict;
  outcome: {
    status: string;
    /** Where the run stopped, so failures can be grouped without parsing prose. Run 在哪个阶段停下，使失败无需解析文字即可分组。 */
    failureStage: FailureStage;
    failureCategory?: string;
    reason?: string;
  };
  /** Number of journal events behind this record and the sequence span they cover. 支撑此记录的 Journal 事件数及其序号范围。 */
  basis: { events: number; firstSequence: number; lastSequence: number };
  /** sha256 over the run's events, canonicalised; recompute from the journal to verify an export. 对 Run 事件规范化后的 sha256；从 Journal 重算即可校验导出。 */
  digest: string;
}

type Payload = Record<string, any>;

const TOOL_CALL_LIMIT = 200;

export function projectRunAudits(events: readonly JournalEvent[]): RunAuditRecord[] {
  const byRun = new Map<string, JournalEvent[]>();
  const tasks = new Map<string, Payload>();
  const triggers = new Map<string, Payload>();
  for (const event of events) {
    if (event.type === "task.created") tasks.set((event.payload as Payload).id, event.payload as Payload);
    if (event.type === "trigger.received") triggers.set((event.payload as Payload).id, event.payload as Payload);
    if (event.runId === undefined) continue;
    const list = byRun.get(event.runId) ?? [];
    list.push(event);
    byRun.set(event.runId, list);
  }
  return [...byRun.entries()].map(([runId, runEvents]) => projectOne(runId, runEvents, tasks, triggers));
}

export function projectRunAudit(events: readonly JournalEvent[], runId: string): RunAuditRecord | undefined {
  return projectRunAudits(events).find((record) => record.runId === runId);
}

function projectOne(
  runId: string,
  events: JournalEvent[],
  tasks: Map<string, Payload>,
  triggers: Map<string, Payload>,
): RunAuditRecord {
  const all = [...events].sort((a, b) => a.sequence - b.sequence);
  const sorted = all.filter((event) => event.type !== "audit.labeled");
  const record: RunAuditRecord = {
    runId,
    status: "created",
    plan: [],
    policy: [],
    executions: [],
    evidence: [],
    outcome: { status: "created", failureStage: "none" },
    basis: { events: sorted.length, firstSequence: sorted[0]?.sequence ?? 0, lastSequence: sorted.at(-1)?.sequence ?? 0 },
    digest: "",
  };
  for (const event of all) {
    if (event.type !== "audit.labeled") continue;
    const p = (event.payload ?? {}) as Payload;
    if (p.verdict === "pass" || p.verdict === "fail") {
      record.label = { verdict: p.verdict, ...(typeof p.note === "string" && p.note.length > 0 ? { note: p.note } : {}), labeledAt: event.occurredAt };
    }
  }
  const open = new Map<string, AuditExecution>();
  const pendingTools = new Map<string, AuditToolCall>();
  let lastFailure: { stage: FailureStage; category?: string; reason?: string } | undefined;
  let sawExecution = false;

  for (const event of sorted) {
    const p = (event.payload ?? {}) as Payload;
    switch (event.type) {
      case "run.created": {
        record.createdAt = event.occurredAt;
        const task = event.taskId === undefined ? undefined : tasks.get(event.taskId);
        if (task !== undefined) {
          record.taskTitle = task.title;
          record.objective = task.objective;
          record.triggerKind = triggers.get(task.triggerId)?.kind;
        }
        break;
      }
      case "plan.created":
        record.plan = (Array.isArray(p.steps) ? p.steps : []).map((step: Payload) => ({
          id: step.id,
          title: step.title,
          risk: step.risk,
          ...(step.agentId === undefined ? {} : { agentId: step.agentId }),
          ...(step.scopes === undefined ? {} : { scopes: step.scopes }),
          subagents: Array.isArray(step.subagents) ? step.subagents.length : 0,
        }));
        break;
      case "policy.decided":
        record.policy.push({
          stepId: p.stepId,
          outcome: p.decision?.outcome,
          reason: p.decision?.reason,
          ...(p.decision?.policyIds === undefined ? {} : { policyIds: p.decision.policyIds }),
          ...(p.decision?.scopeVerdicts === undefined ? {} : { scopeVerdicts: p.decision.scopeVerdicts }),
        });
        if (p.decision?.outcome === "denied") lastFailure = { stage: "policy", reason: p.decision.reason };
        break;
      case "execution.started": {
        sawExecution = true;
        const execution: AuditExecution = {
          stepId: p.stepId,
          agentId: p.adapterId,
          providerId: p.providerId,
          startedAt: event.occurredAt,
          progressEvents: 0,
          outcome: "unfinished",
        };
        record.executions.push(execution);
        open.set(p.stepId, execution);
        break;
      }
      case "execution.progress":
        if (open.has(p.stepId)) open.get(p.stepId)!.progressEvents += 1;
        break;
      case "agent.tool_started": {
        // Keyed by the step (and work order) that was open when it ran, so a
        // delegated worker's calls land on its own execution row.
        // 以调用发生时打开的步骤（与工作单元）为键，使被派发的 Worker 的调用落在它自己的执行行上。
        const execution = p.workOrderId === undefined
          ? open.get(p.stepId)
          : open.get(`${p.stepId}/${p.workOrderId}`) ?? open.get(p.stepId);
        if (execution === undefined) break;
        const tools = execution.tools ?? (execution.tools = []);
        // A long step can call hundreds of tools; keep the record bounded but
        // say how many were dropped rather than silently truncating.
        // 长步骤可能调用数百次工具；记录有界，但明确说明丢弃了多少，而不是静默截断。
        if (tools.length >= TOOL_CALL_LIMIT) {
          // Say that calls were dropped instead of silently truncating.
          // 明确说明有调用被丢弃，而不是静默截断。
          // 明确说明有调用被丢弃，而不是静默截断。
          if (!tools.some((entry) => entry.tool === "…")) {
            tools.push({ tool: "…", startedAt: event.occurredAt });
          }
          break;
        }
        tools.push({
          tool: String(p.tool ?? "?"),
          startedAt: event.occurredAt,
          ...(typeof p.inputSummary === "string" && p.inputSummary.length > 0
            ? { inputSummary: p.inputSummary.slice(0, 240) }
            : {}),
        });
        pendingTools.set(String(p.toolCallId ?? ""), tools[tools.length - 1]!);
        break;
      }
      case "agent.tool_completed": {
        const entry = pendingTools.get(String(p.toolCallId ?? ""));
        if (entry === undefined) break;
        if (typeof p.durationMs === "number") entry.durationMs = p.durationMs;
        if (p.isError === true) entry.isError = true;
        break;
      }
      case "execution.failed": {
        const execution = open.get(p.stepId) ?? ensureExecution(record, p.stepId, p.agentId);
        closeExecution(execution, event.occurredAt, "failed");
        execution.failure = {
          message: p.message,
          ...(p.report?.category === undefined ? {} : { category: p.report.category }),
          ...(p.report?.signature === undefined ? {} : { signature: p.report.signature }),
          ...(p.report?.exitCode === undefined ? {} : { exitCode: p.report.exitCode }),
        };
        lastFailure = { stage: "execution", category: p.report?.category ?? (p.errorKind === "kernel" ? "kernel_error" : undefined), reason: p.message };
        break;
      }
      case "subagent.dispatched": {
        sawExecution = true;
        const execution: AuditExecution = {
          stepId: p.stepId,
          workOrderId: p.workOrderId,
          agentId: p.adapterId,
          providerId: p.providerId,
          startedAt: event.occurredAt,
          progressEvents: 0,
          outcome: "unfinished",
        };
        record.executions.push(execution);
        open.set(`${p.stepId}/${p.workOrderId}`, execution);
        break;
      }
      case "subagent.progress": {
        const execution = open.get(`${p.stepId}/${p.workOrderId}`);
        if (execution !== undefined) execution.progressEvents += 1;
        break;
      }
      case "subagent.completed": {
        const execution = findOrder(record, p.workOrderId);
        if (execution !== undefined) closeExecution(execution, event.occurredAt, "completed");
        break;
      }
      case "subagent.failed": {
        const execution = findOrder(record, p.workOrderId);
        if (execution !== undefined) {
          closeExecution(execution, event.occurredAt, "failed");
          execution.failure = {
            message: p.message,
            ...(p.report?.category === undefined ? {} : { category: p.report.category }),
            ...(p.report?.signature === undefined ? {} : { signature: p.report.signature }),
            ...(p.report?.exitCode === undefined ? {} : { exitCode: p.report.exitCode }),
          };
        }
        lastFailure = { stage: "execution", category: p.report?.category, reason: p.message };
        break;
      }
      case "evidence.recorded":
        record.evidence.push({ stepId: p.stepId, kind: p.kind, producedBy: p.producedBy, locator: p.locator, summary: p.summary });
        // A step that recorded evidence and reached the next state completed. 记录了证据且继续推进的步骤视为完成。
        break;
      case "usage.recorded": {
        if (typeof p.stepId !== "string") break;
        const execution = (typeof p.workOrderId === "string" ? open.get(`${p.stepId}/${p.workOrderId}`) : undefined)
          ?? open.get(p.stepId)
          ?? record.executions.find((item) => item.stepId === p.stepId);
        if (execution === undefined) break;
        execution.usage = {
          ...(typeof p.inputTokens === "number" ? { inputTokens: p.inputTokens } : {}),
          ...(typeof p.outputTokens === "number" ? { outputTokens: p.outputTokens } : {}),
          ...(typeof p.totalTokens === "number" ? { totalTokens: p.totalTokens } : {}),
          ...(typeof p.cachedInputTokens === "number" ? { cachedInputTokens: p.cachedInputTokens } : {}),
          ...(typeof p.modelCalls === "number" ? { modelCalls: p.modelCalls } : {}),
          ...(typeof p.costUsd === "number" ? { costUsd: p.costUsd } : {}),
        };
        break;
      }
      case "verification.completed":
        record.verification = {
          passed: p.passed === true,
          needsReview: p.needsReview === true,
          unverifiedCriteria: Array.isArray(p.unverifiedCriteria) ? p.unverifiedCriteria : [],
          summary: p.summary,
        };
        if (p.passed !== true && p.needsReview !== true) lastFailure = { stage: "verification", reason: p.summary };
        break;
      case "verification.judged":
        // Latest wins, like the label: one run may consult the judge for several work orders.
        // 与标注一样取最新：一个 Run 可能就多个工作单元询问裁判。
        if (p.decision === "accept" || p.decision === "review") {
          record.judge = {
            decision: p.decision,
            reason: typeof p.reason === "string" ? p.reason : "",
            unavailable: p.unavailable === true,
            inputDigest: typeof p.inputDigest === "string" ? p.inputDigest : "",
            judgedAt: event.occurredAt,
          };
        }
        break;
      case "run.status_changed":
        record.status = p.status;
        // The run moving past execution is the only end marker a successful single-agent
        // step leaves, so it closes the step's time window.
        // 对成功的单 Agent 步骤来说，Run 离开执行阶段是它唯一留下的结束标记，用它闭合时间窗口。
        if (["verifying", "waiting_review", "completed", "failed", "cancelled"].includes(p.status)) {
          for (const execution of record.executions) {
            if (execution.endedAt === undefined && execution.startedAt !== undefined) {
              execution.endedAt = event.occurredAt;
              execution.durationMs = Date.parse(event.occurredAt) - Date.parse(execution.startedAt);
            }
          }
        }
        if (["completed", "failed", "cancelled"].includes(p.status)) record.endedAt = event.occurredAt;
        if (p.status === "cancelled") lastFailure = { stage: "cancelled", reason: p.reason };
        if (p.status === "failed" && typeof p.reason === "string") lastFailure = { stage: lastFailure?.stage ?? "unknown", ...lastFailure, reason: p.reason };
        break;
      default:
        break;
    }
  }

  // A step that finished without a failure event and has evidence completed.
  // 没有失败事件且有证据的步骤视为完成。
  for (const execution of record.executions) {
    if (execution.outcome === "unfinished" && record.evidence.some((item) => item.stepId === execution.stepId)
      && record.status !== "running" && record.status !== "queued") {
      execution.outcome = "completed";
    }
  }
  if (record.createdAt !== undefined && record.endedAt !== undefined) {
    record.durationMs = Date.parse(record.endedAt) - Date.parse(record.createdAt);
  }
  record.outcome = { status: record.status, failureStage: "none" };
  if (record.status === "failed" || record.status === "cancelled") {
    const stage: FailureStage = lastFailure?.stage ?? (sawExecution ? "unknown" : "planning");
    record.outcome = {
      status: record.status,
      failureStage: stage,
      ...(lastFailure?.category === undefined ? {} : { failureCategory: lastFailure.category }),
      // A failed run with no recorded reason is itself a finding, not a blank. 没有记录原因的失败 Run 本身就是一项发现，而不是空白。
      reason: lastFailure?.reason ?? "No failure reason was journaled for this run.",
    };
  }
  record.digest = digestEvents(sorted);
  return record;
}

function ensureExecution(record: RunAuditRecord, stepId: string, agentId?: string): AuditExecution {
  const existing = record.executions.find((execution) => execution.stepId === stepId && execution.workOrderId === undefined);
  if (existing !== undefined) return existing;
  const created: AuditExecution = { stepId, ...(agentId === undefined ? {} : { agentId }), progressEvents: 0, outcome: "unfinished" };
  record.executions.push(created);
  return created;
}

function findOrder(record: RunAuditRecord, workOrderId: string): AuditExecution | undefined {
  return [...record.executions].reverse().find((execution) => execution.workOrderId === workOrderId);
}

function closeExecution(execution: AuditExecution, at: string, outcome: "completed" | "failed"): void {
  execution.endedAt = at;
  execution.outcome = outcome;
  if (execution.startedAt !== undefined) execution.durationMs = Date.parse(at) - Date.parse(execution.startedAt);
}

/** Canonical digest: event identity and content only, so it is stable across re-reads. 规范化摘要：只含事件身份与内容，重读结果稳定。 */
export function digestEvents(events: readonly JournalEvent[]): string {
  const hash = createHash("sha256");
  for (const event of events) hash.update(`${event.sequence}|${event.id}|${event.type}|${event.occurredAt}|${stableJson(event.payload)}\n`);
  return hash.digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export interface ProviderSummary {
  runs: number;
  failed: number;
  completed: number;
  medianDurationMs: number | null;
  costUsd: number;
  gatewayErrors: number;
}

export interface AuditSummary {
  runs: number;
  byStatus: Record<string, number>;
  byFailureStage: Record<string, number>;
  byFailureCategory: Record<string, number>;
  byProvider: Record<string, ProviderSummary>;
  /** completed / (completed + failed). Runs waiting on the owner are neither, so they do not drag the rate down. 完成 /（完成 + 失败）；等待所有者复核的 Run 两者都不是，所以不会拉低通过率。 */
  passRate: number | null;
  averageDurationMs: number | null;
  totals: { costUsd: number; inputTokens: number; outputTokens: number; gatewayErrors: number };
  /** Last 14 local days, so a regression shows as a shape rather than a number. 最近 14 个本地日，让回退以形状而不是数字呈现。 */
  byDay: Array<{ day: string; completed: number; failed: number; other: number }>;
  /**
   * How the system's verdict compares with the owner's: the eval ground truth.
   * `falsePass` (system completed, owner failed) is the dangerous one.
   * 系统判定与所有者判定的对照，即评估的真值。`falsePass`（系统判完成、所有者判失败）最危险。
   */
  evaluation: { labeled: number; unlabeledFinished: number; agree: number; falsePass: number; falseFail: number; agreement: number | null };
}

/** Aggregates for eval dashboards: pass rate and failure mix by stage / category / provider. 评估面板用的聚合：通过率，以及按阶段 / 类别 / Provider 的失败构成。 */
export function summarizeAudits(records: readonly RunAuditRecord[], now = new Date()): AuditSummary {
  const count = (target: Record<string, number>, key: string): void => { target[key] = (target[key] ?? 0) + 1; };
  const summary: AuditSummary = {
    runs: records.length, byStatus: {}, byFailureStage: {}, byFailureCategory: {}, byProvider: {},
    passRate: null, averageDurationMs: null,
    totals: { costUsd: 0, inputTokens: 0, outputTokens: 0, gatewayErrors: 0 },
    byDay: [],
    evaluation: { labeled: 0, unlabeledFinished: 0, agree: 0, falsePass: 0, falseFail: 0, agreement: null },
  };
  const durations = new Map<string, number[]>();
  const days = new Map<string, { day: string; completed: number; failed: number; other: number }>();
  for (let offset = 13; offset >= 0; offset -= 1) {
    const day = localDay(new Date(now.getTime() - offset * 86_400_000));
    days.set(day, { day, completed: 0, failed: 0, other: 0 });
  }
  let finished = 0;
  let passed = 0;
  let durationSum = 0;
  let durationCount = 0;
  for (const record of records) {
    count(summary.byStatus, record.status);
    const terminal = record.status === "completed" || record.status === "failed" || record.status === "cancelled";
    if (terminal) {
      if (record.status !== "cancelled") finished += 1;
      if (record.status === "completed") passed += 1;
      if (record.durationMs !== undefined) { durationSum += record.durationMs; durationCount += 1; }
      if (record.label === undefined) summary.evaluation.unlabeledFinished += 1;
    }
    // waiting_review means the system has no verdict yet, so the owner's label there is the
    // verdict itself, not something to compare against.
    // waiting_review 表示系统还没有判定，所以所有者在这里的标注就是判定本身，没有可对照的东西。
    if (record.status === "waiting_review" && record.label === undefined) summary.evaluation.unlabeledFinished += 1;
    if (record.label !== undefined && (record.status === "completed" || record.status === "failed")) {
      const evaluation = summary.evaluation;
      evaluation.labeled += 1;
      const systemPass = record.status === "completed";
      const ownerPass = record.label.verdict === "pass";
      if (systemPass === ownerPass) evaluation.agree += 1;
      else if (systemPass) evaluation.falsePass += 1;
      else evaluation.falseFail += 1;
    }
    const bucket = record.createdAt === undefined ? undefined : days.get(localDay(new Date(record.createdAt)));
    if (bucket !== undefined) {
      if (record.status === "completed") bucket.completed += 1;
      else if (record.status === "failed") bucket.failed += 1;
      else bucket.other += 1;
    }
    if (record.outcome.failureStage !== "none") count(summary.byFailureStage, record.outcome.failureStage);
    if (record.outcome.failureCategory !== undefined) count(summary.byFailureCategory, record.outcome.failureCategory);
    const providers = new Set(record.executions.map((execution) => execution.providerId).filter((id): id is string => id !== undefined));
    for (const execution of record.executions) {
      const usage = execution.gatewayUsage;
      if (usage === undefined) continue;
      summary.totals.costUsd += usage.costUsd;
      summary.totals.inputTokens += usage.inputTokens;
      summary.totals.outputTokens += usage.outputTokens;
      summary.totals.gatewayErrors += usage.errors;
      if (execution.providerId !== undefined) {
        const entry = (summary.byProvider[execution.providerId] ??= emptyProvider());
        entry.costUsd += usage.costUsd;
        entry.gatewayErrors += usage.errors;
      }
    }
    for (const provider of providers) {
      const entry = (summary.byProvider[provider] ??= emptyProvider());
      entry.runs += 1;
      if (record.status === "failed") entry.failed += 1;
      if (record.status === "completed") entry.completed += 1;
      if (record.durationMs !== undefined) durations.set(provider, [...(durations.get(provider) ?? []), record.durationMs]);
    }
  }
  for (const [provider, list] of durations) {
    const sorted = [...list].sort((a, b) => a - b);
    summary.byProvider[provider]!.medianDurationMs = sorted[Math.floor(sorted.length / 2)] ?? null;
  }
  summary.passRate = finished === 0 ? null : passed / finished;
  summary.averageDurationMs = durationCount === 0 ? null : Math.round(durationSum / durationCount);
  summary.totals.costUsd = Number(summary.totals.costUsd.toFixed(6));
  summary.byDay = [...days.values()];
  summary.evaluation.agreement = summary.evaluation.labeled === 0 ? null : summary.evaluation.agree / summary.evaluation.labeled;
  return summary;
}

function emptyProvider(): ProviderSummary {
  return { runs: 0, failed: 0, completed: 0, medianDurationMs: null, costUsd: 0, gatewayErrors: 0 };
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * Adds gateway usage to executions that have a closed time window. Pure over its
 * inputs (rows are passed in), so it is testable without a gateway.
 * 给有闭合时间窗口的执行附上网关用量。对输入是纯函数（行数据由外部传入），无需网关即可测试。
 */
export function attachGatewayUsage(records: RunAuditRecord[], rows: readonly GatewayRequestRow[]): RunAuditRecord[] {
  for (const record of records) {
    for (const execution of record.executions) {
      if (execution.providerId === undefined || execution.startedAt === undefined || execution.endedAt === undefined) continue;
      const usage = usageForWindow(rows, { providerId: execution.providerId, startedAt: execution.startedAt, endedAt: execution.endedAt });
      if (usage !== undefined) execution.gatewayUsage = usage;
    }
  }
  return records;
}
