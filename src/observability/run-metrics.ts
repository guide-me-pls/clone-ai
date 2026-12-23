import type { JournalEvent, Run, RunStatus } from "../core/contracts.ts";

const STATUSES: readonly RunStatus[] = [
  "created",
  "planning",
  "queued",
  "running",
  "waiting_approval",
  "verifying",
  "waiting_review",
  "completed",
  "failed",
  "cancelled",
];

const TERMINAL = new Set<RunStatus>(["completed", "failed", "cancelled"]);

export interface RunMetrics {
  byStatus: Record<RunStatus, number>;
  terminalCount: number;
  /** Mean createdAt→updatedAt for terminal runs; null when none have finished. 终态 Run 的 createdAt→updatedAt 均值；尚无终态时为 null。 */
  averageDurationMs: number | null;
}

export interface LatencySummary {
  samples: number;
  p50: number | null;
  p95: number | null;
}

export interface UsageMetrics {
  records: number;
  totalTokens: number;
  totalCostUsd: number;
  modelCalls: number;
  durationMs: LatencySummary;
  firstTokenMs: LatencySummary;
}

export interface RecoveryMetrics {
  decisions: number;
  rerun: number;
  reconciled: number;
  blocked: number;
  orphanRequeued: number;
  orphanFailed: number;
  requeuedRuns: number;
  completedAfterRequeue: number;
  successRate: number | null;
}

export function emptyRunMetrics(): RunMetrics {
  return {
    byStatus: Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<RunStatus, number>,
    terminalCount: 0,
    averageDurationMs: null,
  };
}

/**
 * Counts every Run and the duration of those that already stopped.
 * Health exposes this; it is not a trace.
 * 统计全部 Run，以及已经停下的那些的耗时。Health 暴露它；它不是一条 trace。
 */
export function summarizeRuns(runs: readonly Run[]): RunMetrics {
  const metrics = emptyRunMetrics();
  let durationSum = 0;
  for (const run of runs) {
    metrics.byStatus[run.status] += 1;
    if (!TERMINAL.has(run.status)) continue;
    const started = Date.parse(run.createdAt);
    const ended = Date.parse(run.updatedAt);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) continue;
    metrics.terminalCount += 1;
    durationSum += ended - started;
  }
  metrics.averageDurationMs = metrics.terminalCount === 0
    ? null
    : Math.round(durationSum / metrics.terminalCount);
  return metrics;
}

/**
 * Summarize the usage and recovery facts already written to the Journal.
 *
 * Health is a product surface, not an internal debugging dump: it reports
 * measured p50/p95 latency, token and cost totals, and how recovery decisions
 * actually ended. Missing samples stay null rather than becoming zero.
 * 汇总 Journal 已经写下的用量与恢复事实。
 *
 * 健康面是产品界面，不是内部调试转储：它报告实测 p50/p95 延迟、token 与成本总量，以及恢复
 * 决策的真实结局。没有样本时保持 null，而不是变成零。
 */
export function summarizeUsage(events: readonly JournalEvent[]): UsageMetrics {
  const durations: number[] = [];
  const firstTokens: number[] = [];
  let records = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let modelCalls = 0;
  for (const event of events) {
    if (event.type !== "usage.recorded") continue;
    const payload = objectPayload(event.payload);
    if (payload === undefined) continue;
    records += 1;
    totalTokens += nonNegative(payload.totalTokens)
      || nonNegative(payload.inputTokens) + nonNegative(payload.outputTokens);
    totalCostUsd += nonNegative(payload.costUsd);
    modelCalls += nonNegative(payload.modelCalls);
    const duration = nonNegative(payload.durationMs);
    if (duration > 0) durations.push(duration);
    const firstToken = nonNegative(payload.firstTokenMs);
    if (firstToken > 0) firstTokens.push(firstToken);
  }
  return {
    records,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    modelCalls,
    durationMs: latencySummary(durations),
    firstTokenMs: latencySummary(firstTokens),
  };
}

/** Summarize recovery decisions and orphan outcomes from the Journal. 从 Journal 汇总恢复决策与孤儿结局。 */
export function summarizeRecovery(events: readonly JournalEvent[]): RecoveryMetrics {
  const metrics: RecoveryMetrics = {
    decisions: 0,
    rerun: 0,
    reconciled: 0,
    blocked: 0,
    orphanRequeued: 0,
    orphanFailed: 0,
    requeuedRuns: 0,
    completedAfterRequeue: 0,
    successRate: null,
  };
  const requeued = new Set<string>();
  const completed = new Set<string>();
  for (const event of events) {
    const payload = objectPayload(event.payload);
    if (payload === undefined) continue;
    if (event.type === "subagent.recovery_decided") {
      metrics.decisions += 1;
      const decision = typeof payload.decision === "string" ? payload.decision : "";
      if (decision === "rerun") metrics.rerun += 1;
      else if (decision === "reconciled") metrics.reconciled += 1;
      else if (decision === "blocked") metrics.blocked += 1;
      continue;
    }
    if (event.type !== "run.status_changed") continue;
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    if (/orphaned planning|executor died/i.test(reason)) {
      if (payload.status === "queued") {
        metrics.orphanRequeued += 1;
        if (event.runId !== undefined) requeued.add(event.runId);
      }
      else if (payload.status === "failed") metrics.orphanFailed += 1;
    }
    if (payload.status === "completed" && event.runId !== undefined) completed.add(event.runId);
  }
  metrics.requeuedRuns = requeued.size;
  metrics.completedAfterRequeue = [...requeued].filter((runId) => completed.has(runId)).length;
  metrics.successRate = requeued.size === 0
    ? null
    : Number((metrics.completedAfterRequeue / requeued.size).toFixed(3));
  return metrics;
}

function objectPayload(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function latencySummary(values: readonly number[]): LatencySummary {
  if (values.length === 0) return { samples: 0, p50: null, p95: null };
  const sorted = [...values].sort((left, right) => left - right);
  return {
    samples: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
  };
}

function percentile(sorted: readonly number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return Math.round(sorted[index]!);
}
