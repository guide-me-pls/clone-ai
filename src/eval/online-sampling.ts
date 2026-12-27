/**
 * Pure online sampling and deterministic rule-based observability metrics for
 * EvalTrajectoryV1 records.
 *
 * There is no model call, network request, filesystem write, automatic
 * promotion or memory mutation here. Sampling is consistent hash sampling:
 * membership depends only on the seed and trajectory id, and max-count keeps
 * the lowest hash ranks, so results do not depend on input ordering.
 *
 * EvalTrajectoryV1 的纯在线采样与确定性规则可观测指标。
 *
 * 本模块不调用模型、不联网、不写文件、不自动晋升、不改写记忆。采样使用一致性哈希：
 * 是否命中只取决于 seed 与轨迹 id；maxCount 截断取哈希排名最低者，因此结果不依赖输入顺序。
 */
import { createHash } from "node:crypto";

import type { EvalTrajectoryV1, EvalTrajectoryUsage } from "./trajectory.ts";

export const ONLINE_SAMPLING_SCHEMA_VERSION = 1 as const;

export interface OnlineSamplingOptions {
  /** Hash seed; strings and finite numbers are accepted. 哈希种子；接受字符串与有限数字。 */
  seed?: string | number;
  /** Membership rate in [0, 1]; out-of-range finite values are clamped. 命中率，范围 [0, 1]；有限超界值会截断。 */
  rate?: number;
  /** Maximum selected count; omitted/Infinity means uncapped. 最大选中数；省略/Infinity 表示不设上限。 */
  maxCount?: number | null;
  /** Optional grouping key; return undefined to leave a trajectory out of byBucket. 可选分组键；返回 undefined 表示不放入 byBucket。 */
  bucketOf?: (trajectory: EvalTrajectoryV1) => string | undefined;
}

export interface OnlineSummaryOptions {
  bucketOf?: (trajectory: EvalTrajectoryV1) => string | undefined;
}

export interface OnlineOutcomeSummary {
  pass: number;
  fail: number;
  unknown: number;
  known: number;
  /** pass / known; null when no trajectory has an explicit outcome. 显式结局通过率；无显式结局时为 null。 */
  passRate: number | null;
}

export interface OnlineCostSourceSummary {
  entries: number;
  costKnownEntries: number;
  costUnknownEntries: number;
  /** Sum of explicit numeric costUsd values; omitted when none are present. 显式数值 costUsd 之和；无则省略。 */
  costUsd?: number;
}

export interface OnlineCostSummary {
  exact: OnlineCostSourceSummary;
  gateway_time_window: OnlineCostSourceSummary;
  missing: OnlineCostSourceSummary;
}

export interface OnlineToolSummary {
  total: number;
  errorCount: number;
  deniedCount: number;
}

export interface OnlineMemorySummary {
  withRecall: number;
  recallEvents: number;
  recalledItems: number;
}

export interface OnlineJudgeSummary {
  withJudge: number;
  events: number;
  accept: number;
  review: number;
  unavailable: number;
}

export interface OnlinePermissionSummary {
  withPermissions: number;
  events: number;
}

export interface OnlineEvalMetrics {
  total: number;
  outcomes: OnlineOutcomeSummary;
  cost: OnlineCostSummary;
  tools: OnlineToolSummary;
  memory: OnlineMemorySummary;
  judges: OnlineJudgeSummary;
  permissions: OnlinePermissionSummary;
}

export interface OnlineEvalSummary extends OnlineEvalMetrics {
  schemaVersion: typeof ONLINE_SAMPLING_SCHEMA_VERSION;
  byModel: Record<string, OnlineEvalMetrics>;
  byBucket: Record<string, OnlineEvalMetrics>;
}

export interface OnlineSamplingResult {
  schemaVersion: typeof ONLINE_SAMPLING_SCHEMA_VERSION;
  seed: string;
  rate: number;
  maxCount: number | null;
  totalTrajectories: number;
  sampledCount: number;
  sampledIds: string[];
  summary: OnlineEvalSummary;
}

interface MutableCostSource {
  entries: number;
  costKnownEntries: number;
  costUnknownEntries: number;
  costUsd: number;
}

interface MutableMetrics {
  total: number;
  pass: number;
  fail: number;
  unknown: number;
  exact: MutableCostSource;
  gateway_time_window: MutableCostSource;
  missing: MutableCostSource;
  toolsTotal: number;
  toolErrors: number;
  toolDenied: number;
  memoryWithRecall: number;
  recallEvents: number;
  recalledItems: number;
  judgeWith: number;
  judgeEvents: number;
  judgeAccept: number;
  judgeReview: number;
  judgeUnavailable: number;
  permissionWith: number;
  permissionEvents: number;
}

function emptyCostSource(): MutableCostSource {
  return { entries: 0, costKnownEntries: 0, costUnknownEntries: 0, costUsd: 0 };
}

function emptyMetrics(): MutableMetrics {
  return {
    total: 0,
    pass: 0,
    fail: 0,
    unknown: 0,
    exact: emptyCostSource(),
    gateway_time_window: emptyCostSource(),
    missing: emptyCostSource(),
    toolsTotal: 0,
    toolErrors: 0,
    toolDenied: 0,
    memoryWithRecall: 0,
    recallEvents: 0,
    recalledItems: 0,
    judgeWith: 0,
    judgeEvents: 0,
    judgeAccept: 0,
    judgeReview: 0,
    judgeUnavailable: 0,
    permissionWith: 0,
    permissionEvents: 0,
  };
}

function explicitOutcome(trajectory: EvalTrajectoryV1): "pass" | "fail" | "unknown" {
  // A human label is ground truth. Verification is the fallback only when its
  // passed field is explicitly boolean. Status/error/reply never imply success.
  // 人工标注优先。只有验证记录明确给出布尔 passed 时才作为后备；状态、错误或回复都不代表成功。
  const verdict = trajectory.labels?.verdict;
  if (verdict === "pass" || verdict === "fail") return verdict;
  const passed = trajectory.verification?.passed;
  if (passed === true) return "pass";
  if (passed === false) return "fail";
  return "unknown";
}

function addCostEntry(target: MutableCostSource, usage: EvalTrajectoryUsage, allowCost: boolean): void {
  target.entries += 1;
  if (!allowCost) {
    target.costUnknownEntries += 1;
    return;
  }
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
    target.costKnownEntries += 1;
    target.costUsd += usage.costUsd;
  } else {
    target.costUnknownEntries += 1;
  }
}

function addTrajectory(metrics: MutableMetrics, trajectory: EvalTrajectoryV1): void {
  metrics.total += 1;
  const outcome = explicitOutcome(trajectory);
  if (outcome === "pass") metrics.pass += 1;
  else if (outcome === "fail") metrics.fail += 1;
  else metrics.unknown += 1;

  const usage = Array.isArray(trajectory.usage) ? trajectory.usage : [];
  for (const entry of usage) {
    if (entry.costSource === "exact") addCostEntry(metrics.exact, entry, true);
    else if (entry.costSource === "gateway_time_window") addCostEntry(metrics.gateway_time_window, entry, true);
    else addCostEntry(metrics.missing, entry, false);
  }

  const tools = Array.isArray(trajectory.tools) ? trajectory.tools : [];
  metrics.toolsTotal += tools.length;
  for (const tool of tools) {
    if (tool.isError === true) metrics.toolErrors += 1;
    if (tool.denied === true) metrics.toolDenied += 1;
  }

  const memories = Array.isArray(trajectory.memories) ? trajectory.memories : [];
  if (memories.length > 0) metrics.memoryWithRecall += 1;
  metrics.recallEvents += memories.length;
  for (const recall of memories) {
    if (Array.isArray(recall.memories)) metrics.recalledItems += recall.memories.length;
  }

  const judges = Array.isArray(trajectory.judges) ? trajectory.judges : [];
  if (judges.length > 0) metrics.judgeWith += 1;
  metrics.judgeEvents += judges.length;
  for (const judge of judges) {
    if (judge.decision === "accept") metrics.judgeAccept += 1;
    else if (judge.decision === "review") metrics.judgeReview += 1;
    if (judge.unavailable === true) metrics.judgeUnavailable += 1;
  }

  const permissions = Array.isArray(trajectory.permissions) ? trajectory.permissions : [];
  if (permissions.length > 0) metrics.permissionWith += 1;
  metrics.permissionEvents += permissions.length;
}

function finalizeCostSource(source: MutableCostSource): OnlineCostSourceSummary {
  return {
    entries: source.entries,
    costKnownEntries: source.costKnownEntries,
    costUnknownEntries: source.costUnknownEntries,
    ...(source.costKnownEntries > 0 ? { costUsd: Number(source.costUsd.toFixed(12)) } : {}),
  };
}

function finalizeMetrics(metrics: MutableMetrics): OnlineEvalMetrics {
  const known = metrics.pass + metrics.fail;
  return {
    total: metrics.total,
    outcomes: {
      pass: metrics.pass,
      fail: metrics.fail,
      unknown: metrics.unknown,
      known,
      passRate: known === 0 ? null : metrics.pass / known,
    },
    cost: {
      exact: finalizeCostSource(metrics.exact),
      gateway_time_window: finalizeCostSource(metrics.gateway_time_window),
      missing: finalizeCostSource(metrics.missing),
    },
    tools: {
      total: metrics.toolsTotal,
      errorCount: metrics.toolErrors,
      deniedCount: metrics.toolDenied,
    },
    memory: {
      withRecall: metrics.memoryWithRecall,
      recallEvents: metrics.recallEvents,
      recalledItems: metrics.recalledItems,
    },
    judges: {
      withJudge: metrics.judgeWith,
      events: metrics.judgeEvents,
      accept: metrics.judgeAccept,
      review: metrics.judgeReview,
      unavailable: metrics.judgeUnavailable,
    },
    permissions: {
      withPermissions: metrics.permissionWith,
      events: metrics.permissionEvents,
    },
  };
}

function modelOf(trajectory: EvalTrajectoryV1): string | undefined {
  if (typeof trajectory.modelId === "string" && trajectory.modelId.length > 0) return trajectory.modelId;
  const usage = Array.isArray(trajectory.usage) ? trajectory.usage : [];
  for (const entry of usage) {
    if (entry.costSource === "missing") continue;
    if (typeof entry.modelId === "string" && entry.modelId.length > 0) return entry.modelId;
  }
  for (const entry of usage) {
    if (entry.costSource === "missing" || !Array.isArray(entry.models)) continue;
    const model = entry.models.find((value) => typeof value === "string" && value.length > 0);
    if (model !== undefined) return model;
  }
  return undefined;
}

function bucketOfTrajectory(
  trajectory: EvalTrajectoryV1,
  bucketOf: ((trajectory: EvalTrajectoryV1) => string | undefined) | undefined,
): string | undefined {
  if (bucketOf !== undefined) {
    const value = bucketOf(trajectory);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  for (const candidate of [trajectory.triggerKind, trajectory.source, trajectory.kind]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function sortedRecord(values: Map<string, OnlineEvalMetrics>): Record<string, OnlineEvalMetrics> {
  const record: Record<string, OnlineEvalMetrics> = {};
  for (const [key, value] of [...values.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    record[key] = value;
  }
  return record;
}

/**
 * Compute deterministic rule-based metrics from fields present on trajectories.
 * 从轨迹实际存在的字段计算确定性规则指标。
 */
export function summarizeEvalTrajectories(
  trajectories: readonly EvalTrajectoryV1[],
  options: OnlineSummaryOptions = {},
): OnlineEvalSummary {
  const overall = emptyMetrics();
  const models = new Map<string, MutableMetrics>();
  const buckets = new Map<string, MutableMetrics>();
  for (const trajectory of trajectories) {
    addTrajectory(overall, trajectory);
    const model = modelOf(trajectory);
    if (model !== undefined) {
      let metrics = models.get(model);
      if (metrics === undefined) {
        metrics = emptyMetrics();
        models.set(model, metrics);
      }
      addTrajectory(metrics, trajectory);
    }
    const bucket = bucketOfTrajectory(trajectory, options.bucketOf);
    if (bucket !== undefined) {
      let metrics = buckets.get(bucket);
      if (metrics === undefined) {
        metrics = emptyMetrics();
        buckets.set(bucket, metrics);
      }
      addTrajectory(metrics, trajectory);
    }
  }
  const finalModels = new Map<string, OnlineEvalMetrics>();
  for (const [key, value] of models) finalModels.set(key, finalizeMetrics(value));
  const finalBuckets = new Map<string, OnlineEvalMetrics>();
  for (const [key, value] of buckets) finalBuckets.set(key, finalizeMetrics(value));
  return {
    schemaVersion: ONLINE_SAMPLING_SCHEMA_VERSION,
    ...finalizeMetrics(overall),
    byModel: sortedRecord(finalModels),
    byBucket: sortedRecord(finalBuckets),
  };
}

function normalizeSeed(seed: string | number | undefined): string {
  if (seed === undefined) return "0";
  if (typeof seed === "number") {
    if (!Number.isFinite(seed)) throw new RangeError("Online sampling seed must be finite.");
    return String(seed);
  }
  if (typeof seed === "string") return seed;
  throw new TypeError("Online sampling seed must be a string or finite number.");
}

function normalizeRate(rate: number | undefined): number {
  if (rate === undefined) return 1;
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    throw new RangeError("Online sampling rate must be finite.");
  }
  return Math.min(1, Math.max(0, rate));
}

function normalizeMaxCount(maxCount: number | null | undefined): number | null {
  if (maxCount === undefined || maxCount === null) return null;
  if (typeof maxCount !== "number" || Number.isNaN(maxCount)) {
    throw new RangeError("Online sampling maxCount must be a number.");
  }
  if (maxCount === Number.POSITIVE_INFINITY) return null;
  if (maxCount === Number.NEGATIVE_INFINITY) return 0;
  return Math.max(0, Math.floor(maxCount));
}

function hashRank(seed: string, id: string): { digest: string; fraction: number } {
  const digest = createHash("sha256")
    .update("clone-ai.eval.online-sampling.v1\0")
    .update(seed)
    .update("\0")
    .update(id)
    .digest("hex");
  const fraction = Number.parseInt(digest.slice(0, 13), 16) / 0x10000000000000;
  return { digest, fraction };
}

function dedupeById<T extends EvalTrajectoryV1>(trajectories: readonly T[]): T[] {
  // Same-id duplicates choose the lexicographically smallest digest so even
  // malformed inputs stay independent of ordering.
  // 同 id 重复项选择字典序最小的摘要，使畸形输入也保持顺序无关。
  const sorted = [...trajectories].sort((left, right) => (
    left.id.localeCompare(right.id)
    || String(left.digest ?? "").localeCompare(String(right.digest ?? ""))
  ));
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const trajectory of sorted) {
    if (seen.has(trajectory.id)) continue;
    seen.add(trajectory.id);
    unique.push(trajectory);
  }
  return unique;
}

/**
 * Consistent hash sample trajectories. The membership decision depends only
 * on seed + id; when capped, the lowest hash ranks win.
 * 对轨迹做一致性哈希采样。命中只取决于 seed + id；截断时哈希排名最低者胜出。
 */
export function sampleEvalTrajectories<T extends EvalTrajectoryV1>(
  trajectories: readonly T[],
  options: OnlineSamplingOptions = {},
): T[] {
  const seed = normalizeSeed(options.seed);
  const rate = normalizeRate(options.rate);
  const maxCount = normalizeMaxCount(options.maxCount);
  if (rate === 0 || maxCount === 0) return [];
  const ranked = dedupeById(trajectories).map((trajectory) => ({
    trajectory,
    ...hashRank(seed, trajectory.id),
  }));
  const selected = ranked
    .filter((entry) => rate >= 1 || (rate > 0 && entry.fraction < rate))
    .sort((left, right) => left.digest.localeCompare(right.digest) || left.trajectory.id.localeCompare(right.trajectory.id));
  const capped = maxCount === null ? selected : selected.slice(0, maxCount);
  return capped
    .map((entry) => entry.trajectory)
    .sort((left, right) => left.id.localeCompare(right.id));
}

export const sampleTrajectories = sampleEvalTrajectories;
export const summarizeTrajectories = summarizeEvalTrajectories;

/**
 * Run the pure online sampler and summarize only the sampled trajectories.
 * 运行纯在线采样，并只对采中的轨迹计算汇总。
 */
export function runOnlineSampling(
  trajectories: readonly EvalTrajectoryV1[],
  options: OnlineSamplingOptions = {},
): OnlineSamplingResult {
  const seed = normalizeSeed(options.seed);
  const rate = normalizeRate(options.rate);
  const maxCount = normalizeMaxCount(options.maxCount);
  const sampled = sampleEvalTrajectories(trajectories, { ...options, seed, rate, maxCount });
  return {
    schemaVersion: ONLINE_SAMPLING_SCHEMA_VERSION,
    seed,
    rate,
    maxCount,
    totalTrajectories: trajectories.length,
    sampledCount: sampled.length,
    sampledIds: sampled.map((trajectory) => trajectory.id),
    summary: summarizeEvalTrajectories(sampled, { bucketOf: options.bucketOf }),
  };
}
