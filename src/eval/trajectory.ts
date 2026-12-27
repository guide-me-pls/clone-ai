/**
 * Read-only EvalTrajectory v1 projection.
 *
 * This module is deliberately a view over existing Journal events and audit
 * projections. It never mutates events and never invents missing fields: a
 * turn/run relation that cannot be proved is emitted as `unlinked`, exact and
 * gateway-time-window usage stay separate, and judge/memory/permission/label
 * data comes only from events that are actually present.
 *
 * 只读 EvalTrajectory v1 投影。
 *
 * 本模块只是现有 Journal 事件与审计投影之上的视图，不修改事件、不推断缺失字段：
 * 证明不了的 turn/run 关系标为 `unlinked`，精确用量与网关时间窗估算保持分离，
 * 裁判、记忆、权限与标注只投影实际存在的事件。
 */
import {
  attachGatewayUsage,
  digestEvents,
  projectRunAudits,
  type AuditExecution,
  type AuditLabel,
  type AuditToolCall,
  type RunAuditRecord,
} from "../audit/run-audit.ts";
import {
  projectTurnAudits,
  turnAuditKey,
  type MainAgentTurnAudit,
  type MainAgentTurnToolCall,
} from "../audit/turn-audit.ts";
import type { JournalEvent } from "../core/contracts.ts";
import type { GatewayRequestRow } from "../integrations/magpie-usage.ts";
import { conversationIdOf } from "../main-agent/conversation.ts";
import { mainAgentRunConversations } from "../main-agent/run-triggers.ts";
import type { UsageRecord } from "../observability/usage.ts";

export const EVAL_TRAJECTORY_SCHEMA_VERSION = 1 as const;

/**
 * How a trajectory is anchored to the turn/run graph.
 * 轨迹在 turn/run 图中的锚点。
 */
export type TrajectoryLink =
  | { kind: "turn"; conversationId: string; turnId: string }
  | { kind: "run"; runId: string; taskId?: string }
  | { kind: "unlinked"; reason: string };

export type EvalTrajectoryCostSource = "exact" | "gateway_time_window" | "missing";

export interface EvalTrajectoryUsage {
  costSource: EvalTrajectoryCostSource;
  source?: string;
  turnId?: string;
  runId?: string;
  stepId?: string;
  workOrderId?: string;
  modelId?: string;
  provider?: string;
  providerId?: string;
  modelProfileId?: string;
  routeAttempts?: unknown[];
  durationMs?: number;
  firstTokenMs?: number;
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  calls?: number;
  errors?: number;
  models?: string[];
  errorSamples?: unknown[];
  correlation?: string;
}

export interface EvalTrajectoryTool {
  toolCallId?: string;
  tool?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  isError?: boolean;
  denied?: boolean;
  inputSummary?: string;
  stepId?: string;
  workOrderId?: string;
}

export interface EvalTrajectoryVerification {
  passed?: boolean;
  needsReview?: boolean;
  unverifiedCriteria?: string[];
  summary?: string;
  at?: string;
}

export interface EvalTrajectoryJudge {
  decision: "accept" | "review";
  reason?: string;
  unavailable?: boolean;
  inputDigest?: string;
  judgedAt: string;
  stepId?: string;
  workOrderId?: string;
}

export interface EvalTrajectoryMemoryItem {
  id?: string;
  summary?: string;
  score?: number;
  matchedTerms?: string[];
  type?: string;
  createdAt?: string;
  sensitivity?: string;
}

export interface EvalTrajectoryMemoryRecall {
  at: string;
  query?: string;
  scope?: unknown;
  mode?: string;
  synthesisChars?: number;
  standingCount?: number;
  evidenceIds?: string[];
  memories?: EvalTrajectoryMemoryItem[];
}

export interface EvalTrajectoryPermission {
  type: string;
  at: string;
  stepId?: string;
  outcome?: string;
  reason?: string;
  policyIds?: string[];
  scopeVerdicts?: unknown[];
  unrestrictedDomains?: string[];
  riskWaived?: boolean;
  decision?: unknown;
  id?: string;
  channel?: string;
  judge?: string;
  judgeReason?: string;
  grantedAt?: string;
  requestedAt?: string;
  grantedBy?: string;
  note?: string;
  taskId?: string;
  selectedAgentId?: string;
  providerId?: string;
  source?: string;
  matchedRuleIds?: string[];
  usedMemoryIds?: string[];
  alternatives?: unknown[];
  sessionPolicy?: unknown;
  intentKind?: string;
  explicitAgentId?: string;
  excludedAgentIds?: string[];
  code?: string;
  requestedAgentId?: string;
  consideredAgentIds?: string[];
  change?: string;
  [key: string]: unknown;
}

export interface EvalTrajectoryLabel extends Omit<AuditLabel, "note"> {
  note?: string;
  labelSource?: string;
}

export interface EvalTrajectoryV1 {
  schemaVersion: typeof EVAL_TRAJECTORY_SCHEMA_VERSION;
  id: string;
  kind: "turn" | "run";
  link: TrajectoryLink;
  status: string;

  turnId?: string;
  conversationId?: string;
  runId?: string;
  taskId?: string;
  source?: string;
  input?: string;
  inputTruncated?: boolean;
  reply?: string;
  replyTruncated?: boolean;
  error?: string;
  taskTitle?: string;
  objective?: string;
  triggerKind?: string;
  modelId?: string;
  provider?: string;
  effort?: string;
  promptMaterialHash?: string;
  historyTurns?: number;
  historyMessages?: number;
  spawnedRunIds?: string[];
  createdAt?: string;
  startedAt?: string;
  endedAt?: string;
  completedAt?: string;
  durationMs?: number;
  outcome?: RunAuditRecord["outcome"];
  plan?: RunAuditRecord["plan"];
  evidence?: RunAuditRecord["evidence"];
  tools: EvalTrajectoryTool[];
  usage: EvalTrajectoryUsage[];
  verification?: EvalTrajectoryVerification;
  judges: EvalTrajectoryJudge[];
  memories: EvalTrajectoryMemoryRecall[];
  permissions: EvalTrajectoryPermission[];
  labels?: EvalTrajectoryLabel;
  eventRefs: { count: number; firstSequence: number; lastSequence: number };
  digest: string;
}

export interface EvalTrajectoryProjectionOptions {
  /** Optional gateway rows let the projection attach time-window estimates without touching the journal. 可选网关行用于附加时间窗估算，不触碰 Journal。 */
  gatewayRows?: readonly GatewayRequestRow[];
}

type Payload = Record<string, unknown>;

function asRecord(value: unknown): Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Payload : {};
}

function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (value !== null && typeof value === "object") {
    const out: Payload = {};
    for (const key of Object.keys(value as Payload).sort()) {
      const cloned = cloneJson((value as Payload)[key]);
      if (cloned !== undefined) out[key] = cloned;
    }
    return out;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  return undefined;
}

function copyExplicitRecord(value: unknown): Payload {
  const source = asRecord(value);
  const out: Payload = {};
  for (const key of Object.keys(source).sort()) {
    const cloned = cloneJson(source[key]);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function putString(target: Payload, key: string, value: unknown): void {
  if (typeof value === "string") target[key] = value;
}

function putNumber(target: Payload, key: string, value: unknown): void {
  if (typeof value === "number" && Number.isFinite(value)) target[key] = value;
}

function putBoolean(target: Payload, key: string, value: unknown): void {
  if (typeof value === "boolean") target[key] = value;
}

function putStringArray(target: Payload, key: string, value: unknown): void {
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) target[key] = [...value];
}

function putCloned(target: Payload, key: string, value: unknown): void {
  const cloned = cloneJson(value);
  if (cloned !== undefined) target[key] = cloned;
}

const USAGE_STRING_FIELDS = [
  "source",
  "turnId",
  "runId",
  "stepId",
  "workOrderId",
  "modelId",
  "provider",
  "providerId",
  "modelProfileId",
  "correlation",
] as const;

const USAGE_NUMBER_FIELDS = [
  "durationMs",
  "firstTokenMs",
  "modelCalls",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "cacheReadTokens",
  "costUsd",
  "calls",
  "errors",
] as const;

function usageEntryFromRecord(record: Payload): EvalTrajectoryUsage {
  const explicitCostSource = record.costSource;
  const costSource: EvalTrajectoryCostSource = explicitCostSource === "gateway_time_window"
    || record.correlation === "time_window"
    || record.source === "gateway_time_window"
    ? "gateway_time_window"
    : explicitCostSource === "missing"
      ? "missing"
      : "exact";
  const out: Payload = { costSource };
  for (const key of USAGE_STRING_FIELDS) putString(out, key, record[key]);
  for (const key of USAGE_NUMBER_FIELDS) putNumber(out, key, record[key]);
  if (Array.isArray(record.routeAttempts)) putCloned(out, "routeAttempts", record.routeAttempts);
  putStringArray(out, "models", record.models);
  if (Array.isArray(record.errorSamples)) putCloned(out, "errorSamples", record.errorSamples);
  return out as unknown as EvalTrajectoryUsage;
}

function gatewayUsageEntry(execution: AuditExecution): EvalTrajectoryUsage | undefined {
  const gateway = execution.gatewayUsage;
  if (gateway === undefined) return undefined;
  const out: Payload = {
    costSource: "gateway_time_window",
    correlation: gateway.correlation,
    calls: gateway.calls,
    errors: gateway.errors,
    inputTokens: gateway.inputTokens,
    outputTokens: gateway.outputTokens,
    cacheReadTokens: gateway.cacheReadTokens,
    costUsd: gateway.costUsd,
    models: [...gateway.models],
    errorSamples: cloneJson(gateway.errorSamples),
  };
  putString(out, "stepId", execution.stepId);
  putString(out, "workOrderId", execution.workOrderId);
  putString(out, "providerId", execution.providerId);
  return out as unknown as EvalTrajectoryUsage;
}

interface ToolBucket {
  byId: Map<string, EvalTrajectoryTool>;
  entries: EvalTrajectoryTool[];
  consumed: Set<EvalTrajectoryTool>;
}

function createToolBucket(): ToolBucket {
  return { byId: new Map(), entries: [], consumed: new Set() };
}

function addRawToolEvent(bucket: ToolBucket, event: JournalEvent, payload: Payload): void {
  const started = event.type === "agent.tool_started";
  const completed = event.type === "agent.tool_completed";
  if (!started && !completed) return;
  const toolCallId = typeof payload.toolCallId === "string" && payload.toolCallId.length > 0
    ? payload.toolCallId
    : undefined;
  let entry: EvalTrajectoryTool | undefined = toolCallId === undefined ? undefined : bucket.byId.get(toolCallId);
  if (entry === undefined) {
    entry = toolCallId === undefined ? {} : { toolCallId };
    if (toolCallId !== undefined) bucket.byId.set(toolCallId, entry);
    // A malformed tool event with neither an id nor a tool name has nothing
    // that can be consumed by an eval; do not fabricate a placeholder.
    // 既没有 id 也没有工具名的畸形事件没有可供评测消费的信息，不编造占位值。
    if (toolCallId === undefined && typeof payload.tool !== "string") return;
    bucket.entries.push(entry);
  }
  if (entry.tool === undefined) putString(entry as unknown as Payload, "tool", payload.tool);
  if (started && entry.startedAt === undefined) entry.startedAt = event.occurredAt;
  if (completed) entry.completedAt = event.occurredAt;
  putString(entry as unknown as Payload, "stepId", payload.stepId);
  putString(entry as unknown as Payload, "workOrderId", payload.workOrderId);
  if (typeof payload.inputSummary === "string" && (entry.inputSummary === undefined || payload.inputSummary.length > 0)) {
    entry.inputSummary = payload.inputSummary;
  }
  putNumber(entry as unknown as Payload, "durationMs", payload.durationMs);
  putBoolean(entry as unknown as Payload, "isError", payload.isError);
  // Denied is a structured permission outcome, not a guess from isError or a
  // tool name. Keep it only when the event itself carries a boolean value.
  // denied 是结构化权限结果，不从 isError 或工具名猜测；仅当事件明确带布尔值才保留。
  putBoolean(entry as unknown as Payload, "denied", payload.denied);
}

function mergeTurnAuditTools(bucket: ToolBucket, turn: MainAgentTurnAudit): void {
  for (const call of turn.toolCalls) {
    mergeTurnAuditToolCall(bucket, call);
  }
}

function mergeTurnAuditToolCall(bucket: ToolBucket, call: MainAgentTurnToolCall): void {
  let entry = bucket.byId.get(call.toolCallId);
  if (entry === undefined) {
    entry = { toolCallId: call.toolCallId, tool: call.name };
    bucket.byId.set(call.toolCallId, entry);
    bucket.entries.push(entry);
  } else if (entry.tool === undefined) {
    entry.tool = call.name;
  }
  if (entry.inputSummary === undefined && call.inputSummary !== undefined) entry.inputSummary = call.inputSummary;
  if (entry.durationMs === undefined && call.durationMs !== undefined) entry.durationMs = call.durationMs;
  // The turn audit normalises an omitted isError to false; only a true value is
  // evidence that the call actually failed.
  // 回合审计会把缺失的 isError 归一为 false；只有 true 才证明调用确实失败。
  if (entry.isError === undefined && call.isError === true) entry.isError = true;
}

function matchesAuditTool(entry: EvalTrajectoryTool, execution: AuditExecution, tool: AuditToolCall): boolean {
  if (entry.tool !== tool.tool || entry.startedAt !== tool.startedAt) return false;
  const sameOrder = (entry.workOrderId ?? undefined) === (execution.workOrderId ?? undefined);
  return entry.stepId === execution.stepId && sameOrder;
}

function mergeRunAuditTools(bucket: ToolBucket, run: RunAuditRecord): void {
  for (const execution of run.executions) {
    for (const tool of execution.tools ?? []) {
      // `…` is run-audit's truncation sentinel, not a tool the worker called.
      // `…` 是审计截断标记，不是 Worker 真实调用过的工具。
      if (tool.tool === "…") continue;
      const existing = bucket.entries.find((entry) => !bucket.consumed.has(entry) && matchesAuditTool(entry, execution, tool));
      if (existing !== undefined) {
        bucket.consumed.add(existing);
        if (existing.durationMs === undefined && tool.durationMs !== undefined) existing.durationMs = tool.durationMs;
        if (existing.isError === undefined && tool.isError === true) existing.isError = true;
        if (existing.inputSummary === undefined && tool.inputSummary !== undefined) existing.inputSummary = tool.inputSummary;
        continue;
      }
      const entry: EvalTrajectoryTool = {
        tool: tool.tool,
        startedAt: tool.startedAt,
        ...(tool.durationMs === undefined ? {} : { durationMs: tool.durationMs }),
        ...(tool.isError === true ? { isError: true } : {}),
        ...(tool.inputSummary === undefined ? {} : { inputSummary: tool.inputSummary }),
        ...(execution.stepId === undefined ? {} : { stepId: execution.stepId }),
        ...(execution.workOrderId === undefined ? {} : { workOrderId: execution.workOrderId }),
      };
      bucket.entries.push(entry);
      bucket.consumed.add(entry);
    }
  }
}

function projectPermission(event: JournalEvent, payload: Payload): EvalTrajectoryPermission {
  // Copy only fields present on the event payload; never synthesize defaults.
  // 只复制事件载荷中实际存在的字段，绝不合成默认值。
  const entry: Payload = { ...copyExplicitRecord(payload), type: event.type, at: event.occurredAt };
  if (event.type === "policy.decided") {
    const decision = asRecord(payload.decision);
    putString(entry, "outcome", decision.outcome);
    putString(entry, "reason", decision.reason);
    putStringArray(entry, "policyIds", decision.policyIds);
    if (Array.isArray(decision.scopeVerdicts)) putCloned(entry, "scopeVerdicts", decision.scopeVerdicts);
    putStringArray(entry, "unrestrictedDomains", decision.unrestrictedDomains);
    putBoolean(entry, "riskWaived", decision.riskWaived);
  } else if (event.type === "dispatch.decided" || event.type === "dispatch.blocked"
    || event.type === "approval.requested" || event.type === "approval.granted") {
    putString(entry, "stepId", payload.stepId);
    putString(entry, "taskId", payload.taskId);
    putString(entry, "reason", payload.reason);
    putString(entry, "selectedAgentId", payload.selectedAgentId);
    putString(entry, "providerId", payload.providerId);
    putString(entry, "source", payload.source);
    putStringArray(entry, "matchedRuleIds", payload.matchedRuleIds);
    putStringArray(entry, "usedMemoryIds", payload.usedMemoryIds);
    if (Array.isArray(payload.alternatives)) putCloned(entry, "alternatives", payload.alternatives);
    putCloned(entry, "sessionPolicy", payload.sessionPolicy);
    putString(entry, "intentKind", payload.intentKind);
    putString(entry, "explicitAgentId", payload.explicitAgentId);
    putStringArray(entry, "excludedAgentIds", payload.excludedAgentIds);
    putString(entry, "code", payload.code);
    putString(entry, "requestedAgentId", payload.requestedAgentId);
    putStringArray(entry, "consideredAgentIds", payload.consideredAgentIds);
  }
  return entry as unknown as EvalTrajectoryPermission;
}

function projectMemoryRecall(event: JournalEvent, payload: Payload): EvalTrajectoryMemoryRecall {
  const out: Payload = { ...copyExplicitRecord(payload), at: event.occurredAt };
  if (Array.isArray(payload.memories)) {
    out.memories = payload.memories.map((item) => {
      const memory = asRecord(item);
      const projected: EvalTrajectoryMemoryItem = {};
      for (const key of ["id", "summary", "type", "createdAt", "sensitivity"] as const) {
        const value = memory[key];
        if (typeof value === "string") projected[key] = value;
      }
      if (typeof memory.score === "number" && Number.isFinite(memory.score)) projected.score = memory.score;
      if (Array.isArray(memory.matchedTerms) && memory.matchedTerms.every((term) => typeof term === "string")) {
        projected.matchedTerms = [...memory.matchedTerms];
      }
      return projected;
    });
  }
  return out as unknown as EvalTrajectoryMemoryRecall;
}

function projectJudge(event: JournalEvent, payload: Payload): EvalTrajectoryJudge | undefined {
  if (payload.decision !== "accept" && payload.decision !== "review") return undefined;
  const out: Payload = { decision: payload.decision, judgedAt: event.occurredAt };
  putString(out, "reason", payload.reason);
  putBoolean(out, "unavailable", payload.unavailable);
  putString(out, "inputDigest", payload.inputDigest);
  putString(out, "stepId", payload.stepId);
  putString(out, "workOrderId", payload.workOrderId);
  return out as unknown as EvalTrajectoryJudge;
}

function projectVerification(event: JournalEvent, payload: Payload): EvalTrajectoryVerification {
  const out: Payload = { at: event.occurredAt };
  putBoolean(out, "passed", payload.passed);
  putBoolean(out, "needsReview", payload.needsReview);
  putStringArray(out, "unverifiedCriteria", payload.unverifiedCriteria);
  putString(out, "summary", payload.summary);
  return out as unknown as EvalTrajectoryVerification;
}

function projectLabel(event: JournalEvent, payload: Payload): EvalTrajectoryLabel | undefined {
  if (payload.verdict !== "pass" && payload.verdict !== "fail") return undefined;
  const label: EvalTrajectoryLabel = {
    verdict: payload.verdict,
    labeledAt: event.occurredAt,
  };
  if (typeof payload.note === "string" && payload.note.length > 0) label.note = payload.note;
  // labelSource is opt-in: the standard labelRun writer does not emit it, so
  // its absence must remain absence rather than a guessed source.
  // labelSource 是显式可选项：标准 labelRun 写入器不产生它，缺失时必须保持缺失，不能猜来源。
  if (typeof payload.labelSource === "string" && payload.labelSource.length > 0) {
    label.labelSource = payload.labelSource;
  }
  return label;
}

function firstSequenceOf(events: readonly JournalEvent[]): number {
  let first = Number.POSITIVE_INFINITY;
  for (const event of events) first = Math.min(first, event.sequence);
  return Number.isFinite(first) ? first : 0;
}

function addUsage(list: EvalTrajectoryUsage[], entry: EvalTrajectoryUsage): void {
  list.push(entry);
}

function withMissingUsage(list: EvalTrajectoryUsage[]): EvalTrajectoryUsage[] {
  return list.length === 0 ? [{ costSource: "missing" }] : list;
}

function mergeTurnUsage(
  auditUsage: UsageRecord | undefined,
  rawUsage: readonly EvalTrajectoryUsage[],
): EvalTrajectoryUsage[] {
  if (auditUsage === undefined) return withMissingUsage([...rawUsage]);
  const primary = usageEntryFromRecord(auditUsage as unknown as Payload);
  if (rawUsage.length !== 1) return [primary];
  const raw = rawUsage[0]!;
  const merged: Payload = { ...primary } as Payload;
  for (const [key, value] of Object.entries(raw as unknown as Payload)) {
    if (merged[key] === undefined && value !== undefined) merged[key] = value;
  }
  merged.costSource = primary.costSource;
  return [merged as unknown as EvalTrajectoryUsage];
}

function deterministicTurnDigest(events: readonly JournalEvent[]): {
  digest: string;
  eventRefs: { count: number; firstSequence: number; lastSequence: number };
} {
  const included = events.filter((event) => event.type !== "audit.labeled");
  return {
    digest: digestEvents(included),
    eventRefs: {
      count: included.length,
      firstSequence: included[0]?.sequence ?? 0,
      lastSequence: included[included.length - 1]?.sequence ?? 0,
    },
  };
}

interface ResolvedRunLink {
  link: TrajectoryLink;
  turnId?: string;
  conversationId?: string;
}

function uniqueClaims(claims: readonly { conversationId: string; turnId: string }[]): Array<{ conversationId: string; turnId: string }> {
  const seen = new Set<string>();
  const out: Array<{ conversationId: string; turnId: string }> = [];
  for (const claim of claims) {
    const key = turnAuditKey(claim.conversationId, claim.turnId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(claim);
  }
  return out;
}

function resolveRunLink(
  runId: string,
  taskId: string | undefined,
  triggerConversation: string | undefined,
  claims: readonly { conversationId: string; turnId: string }[],
): ResolvedRunLink {
  const distinct = uniqueClaims(claims);
  if (distinct.length > 1) {
    return { link: { kind: "unlinked", reason: `multiple turns claim run ${runId}; refusing to pick one` } };
  }
  if (distinct.length === 1) {
    const claim = distinct[0]!;
    if (triggerConversation !== undefined && triggerConversation !== claim.conversationId) {
      return {
        link: {
          kind: "unlinked",
          reason: `main-agent trigger names conversation ${triggerConversation} but the claiming turn belongs to conversation ${claim.conversationId}`,
        },
      };
    }
    return {
      link: { kind: "turn", conversationId: claim.conversationId, turnId: claim.turnId },
      turnId: claim.turnId,
      conversationId: claim.conversationId,
    };
  }
  if (triggerConversation !== undefined) {
    return {
      link: {
        kind: "unlinked",
        reason: `main-agent trigger names conversation ${triggerConversation} but no turn completion proves a turnId for this run`,
      },
    };
  }
  return {
    link: {
      kind: "run",
      runId,
      ...(taskId === undefined ? {} : { taskId }),
    },
  };
}

/**
 * Project all Journal events into deterministic EvalTrajectory v1 records.
 * Input order is not significant; output order is by first sequence then id.
 * 将全部 Journal 事件投影为确定性的 EvalTrajectory v1 记录。
 * 输入顺序不影响结果；输出按首个 sequence 与 id 排序。
 */
export function projectEvalTrajectories(
  events: readonly JournalEvent[],
  options: EvalTrajectoryProjectionOptions | readonly GatewayRequestRow[] = {},
): EvalTrajectoryV1[] {
  const gatewayRows = Array.isArray(options)
    ? options as readonly GatewayRequestRow[]
    : (options as EvalTrajectoryProjectionOptions).gatewayRows;
  const ordered = [...events].sort((left, right) => (
    left.sequence - right.sequence || left.id.localeCompare(right.id)
  ));
  // `main-agent` is a pseudo run id used by memory push events, not a real Run.
  // `main-agent` 是记忆推送事件使用的伪 Run id，并不是真正的 Run。
  const MAIN_AGENT_PSEUDO_RUN_ID = "main-agent";
  const rawRunAudits = projectRunAudits(ordered).filter((record) => record.runId !== MAIN_AGENT_PSEUDO_RUN_ID);
  const runAudits = gatewayRows === undefined ? rawRunAudits : attachGatewayUsage(rawRunAudits, gatewayRows);
  const turns = projectTurnAudits(ordered);
  const runConversations = mainAgentRunConversations(ordered);

  const runById = new Map(runAudits.map((record) => [record.runId, record]));
  const turnByKey = new Map(turns.map((turn) => [turnAuditKey(turn.conversationId, turn.turnId), turn]));
  const turnsByTurnId = new Map<string, MainAgentTurnAudit[]>();
  for (const turn of turns) {
    const list = turnsByTurnId.get(turn.turnId) ?? [];
    list.push(turn);
    turnsByTurnId.set(turn.turnId, list);
  }
  const resolveTurn = (payload: Payload): MainAgentTurnAudit | undefined => {
    const turnId = typeof payload.turnId === "string" ? payload.turnId : undefined;
    if (turnId === undefined) return undefined;
    if (typeof payload.conversationId === "string") {
      return turnByKey.get(turnAuditKey(conversationIdOf(payload.conversationId), turnId));
    }
    const matches = turnsByTurnId.get(turnId) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  };
  const resolveRunId = (event: JournalEvent, payload: Payload): string | undefined => {
    if (typeof event.runId === "string" && runById.has(event.runId)) return event.runId;
    if (event.runId === undefined && typeof payload.runId === "string" && runById.has(payload.runId)) return payload.runId;
    return undefined;
  };
  const taskIdByRun = new Map<string, string>();
  for (const event of ordered) {
    if (event.type === "run.created" && typeof event.runId === "string" && typeof event.taskId === "string") {
      taskIdByRun.set(event.runId, event.taskId);
    }
  }
  const claimsByRun = new Map<string, Array<{ conversationId: string; turnId: string }>>();
  for (const turn of turns) {
    for (const runId of turn.spawnedRunIds ?? []) {
      const list = claimsByRun.get(runId) ?? [];
      list.push({ conversationId: turn.conversationId, turnId: turn.turnId });
      claimsByRun.set(runId, list);
    }
  }

  const eventsByRun = new Map<string, JournalEvent[]>();
  const eventsByTurn = new Map<string, JournalEvent[]>();
  for (const event of ordered) {
    const payload = asRecord(event.payload);
    const runId = resolveRunId(event, payload);
    if (runId !== undefined) {
      const list = eventsByRun.get(runId) ?? [];
      list.push(event);
      eventsByRun.set(runId, list);
      continue;
    }
    const turn = resolveTurn(payload);
    if (turn !== undefined) {
      const key = turnAuditKey(turn.conversationId, turn.turnId);
      const list = eventsByTurn.get(key) ?? [];
      list.push(event);
      eventsByTurn.set(key, list);
    }
  }

  const built: Array<{ first: number; id: string; trajectory: EvalTrajectoryV1 }> = [];

  for (const turn of turns) {
    const key = turnAuditKey(turn.conversationId, turn.turnId);
    const rawEvents = eventsByTurn.get(key) ?? [];
    const startedPayloads = rawEvents
      .filter((event) => event.type === "main_agent.turn_started")
      .map((event) => asRecord(event.payload));
    const completedPayloads = rawEvents
      .filter((event) => event.type === "main_agent.turn_completed")
      .map((event) => asRecord(event.payload));
    const turnMetaPayloads = [...startedPayloads, ...completedPayloads];
    const hasMetaString = (field: string): boolean => turnMetaPayloads.some((payload) => typeof payload[field] === "string");
    const hasStartedString = (field: string): boolean => startedPayloads.some((payload) => typeof payload[field] === "string");
    const hasStartedNumber = (field: string): boolean => startedPayloads.some((payload) => typeof payload[field] === "number");
    const toolBucket = createToolBucket();
    for (const event of rawEvents) {
      const payload = asRecord(event.payload);
      if (event.type === "agent.tool_started" || event.type === "agent.tool_completed") {
        addRawToolEvent(toolBucket, event, payload);
      }
    }
    mergeTurnAuditTools(toolBucket, turn);
    const rawUsage: EvalTrajectoryUsage[] = [];
    const judges: EvalTrajectoryJudge[] = [];
    const memories: EvalTrajectoryMemoryRecall[] = [];
    const permissions: EvalTrajectoryPermission[] = [];
    let verification: EvalTrajectoryVerification | undefined;
    let labels: EvalTrajectoryLabel | undefined;
    for (const event of rawEvents) {
      const payload = asRecord(event.payload);
      if (event.type === "usage.recorded") rawUsage.push(usageEntryFromRecord(payload));
      else if (event.type === "verification.judged") {
        const judge = projectJudge(event, payload);
        if (judge !== undefined) judges.push(judge);
      } else if (event.type === "memory.recalled") memories.push(projectMemoryRecall(event, payload));
      else if (event.type === "policy.decided" || event.type === "approval.requested" || event.type === "approval.granted"
        || event.type === "dispatch.decided" || event.type === "dispatch.blocked" || event.type === "authority.changed") {
        permissions.push(projectPermission(event, payload));
      } else if (event.type === "verification.completed") verification = projectVerification(event, payload);
      else if (event.type === "audit.labeled") labels = projectLabel(event, payload) ?? labels;
    }
    const digestInfo = deterministicTurnDigest(rawEvents);
    const trajectory: EvalTrajectoryV1 = {
      schemaVersion: EVAL_TRAJECTORY_SCHEMA_VERSION,
      id: `turn:${turn.conversationId}:${turn.turnId}`,
      kind: "turn",
      link: { kind: "turn", conversationId: turn.conversationId, turnId: turn.turnId },
      status: turn.status,
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      ...(hasMetaString("source") ? { source: turn.source } : {}),
      ...(startedPayloads.some((payload) => typeof payload.input === "string") ? { input: turn.input } : {}),
      ...(turn.inputTruncated === true ? { inputTruncated: true } : {}),
      ...(completedPayloads.some((payload) => typeof payload.reply === "string") && turn.reply !== undefined
        ? { reply: turn.reply }
        : {}),
      ...(turn.replyTruncated === true ? { replyTruncated: true } : {}),
      ...(completedPayloads.some((payload) => typeof payload.error === "string") && turn.error !== undefined
        ? { error: turn.error }
        : {}),
      ...(hasStartedString("modelId") && turn.modelId !== undefined ? { modelId: turn.modelId } : {}),
      ...(hasStartedString("provider") && turn.provider !== undefined ? { provider: turn.provider } : {}),
      ...(hasStartedString("effort") && turn.effort !== undefined ? { effort: turn.effort } : {}),
      ...(hasStartedString("promptMaterialHash") && turn.promptMaterialHash !== undefined
        ? { promptMaterialHash: turn.promptMaterialHash }
        : {}),
      ...(hasStartedNumber("historyTurns") && turn.historyTurns !== undefined ? { historyTurns: turn.historyTurns } : {}),
      ...(hasStartedNumber("historyMessages") && turn.historyMessages !== undefined
        ? { historyMessages: turn.historyMessages }
        : {}),
      // projectTurnAudits only defines spawnedRunIds when the completion event
      // explicitly carried the array.
      // projectTurnAudits 仅在完成事件明确携带数组时才定义 spawnedRunIds。
      ...(turn.spawnedRunIds === undefined ? {} : { spawnedRunIds: [...turn.spawnedRunIds] }),
      ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
      ...(turn.completedAt !== undefined && completedPayloads.some((payload) => typeof payload.completedAt === "string")
        ? { completedAt: turn.completedAt }
        : {}),
      ...(turn.durationMs !== undefined && completedPayloads.some((payload) => typeof payload.durationMs === "number")
        ? { durationMs: turn.durationMs }
        : {}),
      tools: toolBucket.entries,
      usage: mergeTurnUsage(turn.usage, rawUsage),
      ...(verification === undefined ? {} : { verification }),
      judges,
      memories,
      permissions,
      ...(labels === undefined ? {} : { labels }),
      eventRefs: digestInfo.eventRefs,
      digest: digestInfo.digest,
    };
    built.push({ first: firstSequenceOf(rawEvents), id: trajectory.id, trajectory });
  }

  for (const run of runAudits) {
    const rawEvents = eventsByRun.get(run.runId) ?? [];
    const taskId = taskIdByRun.get(run.runId);
    const linkInfo = resolveRunLink(
      run.runId,
      taskId,
      runConversations.get(run.runId),
      claimsByRun.get(run.runId) ?? [],
    );
    const toolBucket = createToolBucket();
    for (const event of rawEvents) {
      const payload = asRecord(event.payload);
      if (event.type === "agent.tool_started" || event.type === "agent.tool_completed") {
        addRawToolEvent(toolBucket, event, payload);
      }
    }
    mergeRunAuditTools(toolBucket, run);
    const usage: EvalTrajectoryUsage[] = [];
    const judges: EvalTrajectoryJudge[] = [];
    const memories: EvalTrajectoryMemoryRecall[] = [];
    const permissions: EvalTrajectoryPermission[] = [];
    let verification: EvalTrajectoryVerification | undefined;
    let labels: EvalTrajectoryLabel | undefined;
    for (const event of rawEvents) {
      const payload = asRecord(event.payload);
      if (event.type === "usage.recorded") addUsage(usage, usageEntryFromRecord(payload));
      else if (event.type === "verification.judged") {
        const judge = projectJudge(event, payload);
        if (judge !== undefined) judges.push(judge);
      } else if (event.type === "memory.recalled") memories.push(projectMemoryRecall(event, payload));
      else if (event.type === "policy.decided" || event.type === "approval.requested" || event.type === "approval.granted"
        || event.type === "dispatch.decided" || event.type === "dispatch.blocked" || event.type === "authority.changed") {
        permissions.push(projectPermission(event, payload));
      } else if (event.type === "verification.completed") verification = projectVerification(event, payload);
      else if (event.type === "audit.labeled") labels = projectLabel(event, payload) ?? labels;
    }
    for (const execution of run.executions) {
      const gateway = gatewayUsageEntry(execution);
      if (gateway !== undefined) addUsage(usage, gateway);
    }
    const trajectory: EvalTrajectoryV1 = {
      schemaVersion: EVAL_TRAJECTORY_SCHEMA_VERSION,
      id: `run:${run.runId}`,
      kind: "run",
      link: linkInfo.link,
      status: run.status,
      runId: run.runId,
      ...(taskId === undefined ? {} : { taskId }),
      ...(linkInfo.turnId === undefined ? {} : { turnId: linkInfo.turnId }),
      ...(linkInfo.conversationId === undefined ? {} : { conversationId: linkInfo.conversationId }),
      ...(run.taskTitle === undefined ? {} : { taskTitle: run.taskTitle }),
      ...(run.objective === undefined ? {} : { objective: run.objective }),
      ...(run.triggerKind === undefined ? {} : { triggerKind: run.triggerKind }),
      ...(run.createdAt === undefined ? {} : { createdAt: run.createdAt }),
      ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
      ...(run.durationMs === undefined ? {} : { durationMs: run.durationMs }),
      outcome: run.outcome,
      ...(run.plan.length === 0 ? {} : { plan: run.plan }),
      ...(run.evidence.length === 0 ? {} : { evidence: run.evidence }),
      tools: toolBucket.entries,
      usage: withMissingUsage(usage),
      ...(verification === undefined ? {} : { verification }),
      judges,
      memories,
      permissions,
      ...(labels === undefined ? {} : { labels }),
      eventRefs: {
        count: run.basis.events,
        firstSequence: run.basis.firstSequence,
        lastSequence: run.basis.lastSequence,
      },
      digest: run.digest,
    };
    built.push({ first: firstSequenceOf(rawEvents), id: trajectory.id, trajectory });
  }

  built.sort((left, right) => {
    const byFirst = (left.first || Number.MAX_SAFE_INTEGER) - (right.first || Number.MAX_SAFE_INTEGER);
    return byFirst || left.id.localeCompare(right.id);
  });
  return built.map((entry) => entry.trajectory);
}
