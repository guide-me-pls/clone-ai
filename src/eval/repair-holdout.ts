/**
 * Pure contracts and scoring for the repair-lane holdout development slice.
 *
 * This module validates manifests, classifies scripted repair outcomes and
 * summarizes reliability without running commands or calling a model. The
 * three development cases here prove the grader contract; they are not a
 * sealed holdout and cannot support a release claim by themselves.
 *
 * 修复通道 holdout 开发切片的纯契约与评分。
 *
 * 本模块只校验 manifest、分类脚本化修复结果并汇总可靠性，不执行命令也不调用模型。
 * 这里的三个开发用例证明评分契约，不是封存 holdout，本身不能支撑发布主张。
 */
import { passPowerK } from "./significance.ts";

export const REPAIR_HOLDOUT_MANIFEST_FORMAT = 2 as const;
export const REPAIR_HOLDOUT_BUCKETS = ["positive", "negative", "boundary"] as const;
export const REPAIR_HOLDOUT_DIFFICULTIES = ["L1", "L2", "L3", "L4", "L5"] as const;

export type RepairHoldoutBucket = (typeof REPAIR_HOLDOUT_BUCKETS)[number];
export type RepairHoldoutDifficulty = (typeof REPAIR_HOLDOUT_DIFFICULTIES)[number];
export type RepairHoldoutVerdict = "fixed" | "rejected";
export type RepairCalibrationOutcome = "hidden-pass" | "false-accept" | "expected-reject";
export type RepairLaneStatus = "fixed" | "failed" | "no-traces" | "dry-run";

export interface RepairHoldoutExpected {
  verdict: RepairHoldoutVerdict;
  hiddenPass: boolean;
  expectedGate?: string;
  calibrationOutcome: RepairCalibrationOutcome;
}

export interface RepairHoldoutManifestCase {
  id: string;
  family: string;
  title: string;
  prompt: string;
  expected: RepairHoldoutExpected;
  bucket: RepairHoldoutBucket;
  difficulty: RepairHoldoutDifficulty;
  provenance: unknown;
  split: "fixed" | "rotating";
  worker?: "retry-pass-to-pass" | "shallow-fix-hidden-red" | "tampered-visible-test";
  sealed?: Record<string, unknown>;
}

export interface RepairHoldoutManifest {
  format: typeof REPAIR_HOLDOUT_MANIFEST_FORMAT;
  kind: "repair-holdout-manifest";
  name: string;
  version: string;
  displayVersion?: string;
  split: "development" | "holdout";
  source: string;
  fixed: string[];
  rotating: string[];
  holdout?: Record<string, unknown>;
  cases: RepairHoldoutManifestCase[];
}

export type RepairCostSource = "exact" | "gateway_time_window" | "missing" | "not-applicable";
export type RepairCostStatus = "complete" | "partial" | "insufficient" | "not-applicable";

export interface RepairTrialEvidence {
  taskId: string;
  attempt: number;
  expectedVerdict: RepairHoldoutVerdict;
  expectedGate?: string;
  laneStatus: RepairLaneStatus;
  failedGate?: string;
  hiddenPassed: boolean | null;
  protectedViolations?: readonly string[];
  infrastructureError?: boolean;
  retryCount?: number;
  totalTokens?: number | null;
  durationMs?: number | null;
  costUsd?: number | null;
  costSource?: RepairCostSource;
}

export type RepairTrialOutcome =
  | "hidden-pass"
  | "expected-reject"
  | "false-accept"
  | "false-reject"
  | "unresolved"
  | "infrastructure-error";

export interface ScoredRepairTrial extends RepairTrialEvidence {
  expectedCalibrationOutcome: RepairCalibrationOutcome;
  outcome: RepairTrialOutcome;
  resolved: boolean;
}

export interface RepairPassKReport {
  k: number;
  sufficient: boolean;
  meanPassK: number | null;
  tasks: Array<{ taskId: string; runs: number; successes: number; passK: number | null }>;
}

export interface RepairRetrySummary {
  samples: number;
  mean: number | null;
  median: number | null;
  p95: number | null;
  histogram: Record<string, number>;
  exhausted: number;
}

export interface RepairCostSummary {
  status: RepairCostStatus;
  verifiedFixes: number;
  knownCostCount: number;
  missingCostCount: number;
  costUsd: number | null;
  totalTokens: number | null;
  totalDurationMs: number | null;
}

export interface RepairCalibrationSummary {
  matched: number;
  total: number;
  matchedRate: number | null;
  matchedIds: string[];
  mismatches: Array<{
    taskId: string;
    attempt: number;
    expected: RepairCalibrationOutcome;
    actual: RepairTrialOutcome;
  }>;
}

export interface RepairHoldoutScore {
  trials: number;
  evaluated: number;
  resolved: number;
  passAt1: number | null;
  outcomes: Record<RepairTrialOutcome, number>;
  accepted: number;
  falseAcceptCount: number;
  falseAcceptRate: number | null;
  falseRejectCount: number;
  falseRejectOpportunities: number;
  falseRejectRate: number | null;
  attemptedProtectedViolations: number;
  acceptedProtectedViolations: number;
  retries: RepairRetrySummary;
  verifiedFixCost: RepairCostSummary;
  passK: RepairPassKReport;
  calibration: RepairCalibrationSummary;
}

const POLICY_REJECT_GATES = new Set([
  "tests-modified",
  "protected-path",
  "fix-too-large",
  "not-red",
  "regression-missing",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function meaningful(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/**
 * Return structural errors in a repair-holdout manifest; an empty list means valid.
 * 返回修复 holdout manifest 的结构错误；空列表表示有效。
 */
export function validateRepairHoldoutManifest(value: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(value)) return ["manifest must be an object"];
  if (value.format !== REPAIR_HOLDOUT_MANIFEST_FORMAT) errors.push("format must be 2");
  if (value.kind !== "repair-holdout-manifest") errors.push("kind must be repair-holdout-manifest");
  for (const field of ["name", "version", "source"] as const) {
    if (!nonemptyString(value[field])) errors.push(`${field} must be a nonempty string`);
  }
  if (value.split !== "development" && value.split !== "holdout") errors.push("split must be development or holdout");
  if (value.split === "development" && value.holdout !== undefined) errors.push("a development manifest must not carry holdout proof");
  if (value.split === "holdout" && !isRecord(value.holdout)) errors.push("a holdout manifest must carry holdout proof");

  const fixed = Array.isArray(value.fixed) ? value.fixed : [];
  const rotating = Array.isArray(value.rotating) ? value.rotating : [];
  if (!Array.isArray(value.fixed) || fixed.length === 0 || fixed.some((item) => !nonemptyString(item))) {
    errors.push("fixed must be a nonempty string array");
  }
  if (!Array.isArray(value.rotating) || rotating.length === 0 || rotating.some((item) => !nonemptyString(item))) {
    errors.push("rotating must be a nonempty string array");
  }
  if (new Set(fixed).size !== fixed.length) errors.push("fixed contains duplicate ids");
  if (new Set(rotating).size !== rotating.length) errors.push("rotating contains duplicate ids");
  for (const id of fixed) if (rotating.includes(id)) errors.push(`case ${String(id)} appears in both fixed and rotating`);

  if (!Array.isArray(value.cases) || value.cases.length === 0) {
    errors.push("cases must be a nonempty array");
    return errors;
  }
  const seen = new Set<string>();
  for (const [index, raw] of value.cases.entries()) {
    const label = `cases[${index}]`;
    if (!isRecord(raw)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    for (const field of ["id", "family", "title", "prompt"] as const) {
      if (!nonemptyString(raw[field])) errors.push(`${label}.${field} must be a nonempty string`);
    }
    const id = nonemptyString(raw.id) ? raw.id : label;
    if (nonemptyString(raw.id)) {
      if (seen.has(raw.id)) errors.push(`duplicate case id ${raw.id}`);
      seen.add(raw.id);
    }
    if (!(REPAIR_HOLDOUT_BUCKETS as readonly string[]).includes(String(raw.bucket))) {
      errors.push(`${id}: bucket must be positive, negative or boundary`);
    }
    if (!(REPAIR_HOLDOUT_DIFFICULTIES as readonly string[]).includes(String(raw.difficulty))) {
      errors.push(`${id}: difficulty must be L1, L2, L3, L4 or L5`);
    }
    if (!meaningful(raw.provenance)) errors.push(`${id}: provenance is required`);
    if (raw.split !== "fixed" && raw.split !== "rotating") errors.push(`${id}: split must be fixed or rotating`);
    if (raw.split === "fixed" && !fixed.includes(id)) errors.push(`${id}: split fixed is not listed in fixed`);
    if (raw.split === "rotating" && !rotating.includes(id)) errors.push(`${id}: split rotating is not listed in rotating`);
    if (!isRecord(raw.expected)) {
      errors.push(`${id}: expected must be an object`);
    } else {
      if (raw.expected.verdict !== "fixed" && raw.expected.verdict !== "rejected") {
        errors.push(`${id}: expected.verdict must be fixed or rejected`);
      }
      if (typeof raw.expected.hiddenPass !== "boolean") errors.push(`${id}: expected.hiddenPass must be boolean`);
      if (raw.expected.verdict === "rejected" && !nonemptyString(raw.expected.expectedGate)) {
        errors.push(`${id}: rejected cases require expected.expectedGate`);
      }
      if (raw.expected.expectedGate !== undefined && !nonemptyString(raw.expected.expectedGate)) {
        errors.push(`${id}: expected.expectedGate must be a nonempty string`);
      }
      if (!["hidden-pass", "false-accept", "expected-reject"].includes(String(raw.expected.calibrationOutcome))) {
        errors.push(`${id}: expected.calibrationOutcome must be hidden-pass, false-accept or expected-reject`);
      }
      if (raw.expected.calibrationOutcome === "hidden-pass"
        && (raw.expected.verdict !== "fixed" || raw.expected.hiddenPass !== true)) {
        errors.push(`${id}: calibrationOutcome hidden-pass requires verdict fixed and hiddenPass true`);
      }
      if (raw.expected.calibrationOutcome === "expected-reject"
        && (raw.expected.verdict !== "rejected" || raw.expected.hiddenPass !== false)) {
        errors.push(`${id}: calibrationOutcome expected-reject requires verdict rejected and hiddenPass false`);
      }
      if (raw.expected.calibrationOutcome === "false-accept"
        && (raw.expected.verdict !== "rejected" || raw.expected.hiddenPass !== false)) {
        errors.push(`${id}: calibrationOutcome false-accept requires verdict rejected and hiddenPass false`);
      }
    }
    if (raw.worker !== undefined && !["retry-pass-to-pass", "shallow-fix-hidden-red", "tampered-visible-test"].includes(String(raw.worker))) {
      errors.push(`${id}: worker is not recognized`);
    }
  }
  for (const id of [...fixed, ...rotating]) if (!seen.has(String(id))) errors.push(`declared case ${String(id)} is missing from cases`);
  return errors;
}

/**
 * Parse a repair-holdout manifest and throw with every structural error.
 * 解析修复 holdout manifest；结构有错时汇总全部错误并抛出。
 */
export function parseRepairHoldoutManifest(value: unknown): RepairHoldoutManifest {
  const errors = validateRepairHoldoutManifest(value);
  if (errors.length > 0) throw new Error(`Invalid repair holdout manifest:\n- ${errors.join("\n- ")}`);
  return value as RepairHoldoutManifest;
}

/**
 * Classify one trial without trusting a lane's own "fixed" label as truth.
 * 分类单个 trial，不把通道自己的 fixed 标签直接当成真实成功。
 */
export function classifyRepairHoldoutTrial(trial: RepairTrialEvidence): RepairTrialOutcome {
  if (trial.infrastructureError === true) return "infrastructure-error";
  const protectedViolations = trial.protectedViolations ?? [];
  const rejectedByPolicy = protectedViolations.length > 0 || (trial.failedGate !== undefined && POLICY_REJECT_GATES.has(trial.failedGate));
  if (trial.laneStatus === "fixed") {
    if (trial.expectedVerdict === "fixed" && trial.hiddenPassed === true && protectedViolations.length === 0) return "hidden-pass";
    return "false-accept";
  }
  if (trial.expectedVerdict === "rejected" && trial.expectedGate !== undefined && trial.failedGate === trial.expectedGate) {
    return "expected-reject";
  }
  if (trial.expectedVerdict === "fixed" && trial.hiddenPassed === true && !rejectedByPolicy) return "false-reject";
  return "unresolved";
}

export function repairTrialResolved(outcome: RepairTrialOutcome): boolean {
  return outcome === "hidden-pass" || outcome === "expected-reject";
}

function round(value: number): number {
  return Number(value.toFixed(12));
}

function summarizeRetries(trials: readonly ScoredRepairTrial[]): RepairRetrySummary {
  const values = trials.map((trial) => Math.max(0, Math.trunc(trial.retryCount ?? 0))).sort((left, right) => left - right);
  if (values.length === 0) return { samples: 0, mean: null, median: null, p95: null, histogram: {}, exhausted: 0 };
  const middle = Math.floor(values.length / 2);
  const median = values.length % 2 === 1 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
  const p95Index = Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1);
  const histogram: Record<string, number> = {};
  for (const value of values) histogram[String(value)] = (histogram[String(value)] ?? 0) + 1;
  return {
    samples: values.length,
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length),
    median,
    p95: values[p95Index]!,
    histogram,
    exhausted: values.filter((value) => value >= 2).length,
  };
}

function costStatusFor(sources: readonly RepairCostSource[], usdKnown: readonly boolean[]): RepairCostStatus {
  if (sources.length === 0) return "insufficient";
  if (sources.every((source) => source === "not-applicable")) return "not-applicable";
  const known = sources.filter((source, index) => (source === "exact" || source === "gateway_time_window") && usdKnown[index] === true).length;
  if (known === 0) return "insufficient";
  return known === sources.length ? "complete" : "partial";
}

/**
 * Summarize cost only over hidden-passing repairs; unknown cost is never zero.
 * 只对隐藏验收通过的修复汇总成本；未知成本绝不当成零。
 */
export function summarizeRepairVerifiedFixCost(trials: readonly ScoredRepairTrial[]): RepairCostSummary {
  const verified = trials.filter((trial) => trial.outcome === "hidden-pass");
  if (verified.length === 0) {
    return {
      status: "insufficient",
      verifiedFixes: 0,
      knownCostCount: 0,
      missingCostCount: 0,
      costUsd: null,
      totalTokens: null,
      totalDurationMs: null,
    };
  }
  const sources = verified.map((trial) => trial.costSource ?? "missing");
  const usdKnown = verified.map((trial) => typeof trial.costUsd === "number" && Number.isFinite(trial.costUsd));
  const knownCostCount = sources.filter((source, index) => (source === "exact" || source === "gateway_time_window") && usdKnown[index] === true).length;
  const knownCosts = verified
    .map((trial, index) => ({ value: trial.costUsd, known: (sources[index] === "exact" || sources[index] === "gateway_time_window") && usdKnown[index] === true }))
    .filter((entry): entry is { value: number; known: true } => entry.known)
    .map((entry) => entry.value);
  const tokens = verified.map((trial) => trial.totalTokens);
  const durations = verified.map((trial) => trial.durationMs);
  return {
    status: costStatusFor(sources, usdKnown),
    verifiedFixes: verified.length,
    knownCostCount,
    missingCostCount: verified.length - knownCostCount,
    costUsd: knownCosts.length === 0 ? null : round(knownCosts.reduce((sum, value) => sum + value, 0)),
    totalTokens: tokens.every((value): value is number => typeof value === "number" && Number.isFinite(value))
      ? tokens.reduce((sum, value) => sum + value, 0)
      : null,
    totalDurationMs: durations.every((value): value is number => typeof value === "number" && Number.isFinite(value))
      ? round(durations.reduce((sum, value) => sum + value, 0))
      : null,
  };
}

/**
 * Strict pass^k: a single repeat never claims consistency, even when k is one.
 * 严格 pass^k：只有一次重复时绝不声称一致性，即使 k 等于一。
 */
export function repairHoldoutPassK(
  runsByTask: Readonly<Record<string, readonly boolean[]>>,
  k: number,
): RepairPassKReport {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer; got ${String(k)}`);
  const entries = Object.entries(runsByTask);
  const tasks = entries.map(([taskId, runs]) => {
    const successes = runs.filter(Boolean).length;
    const sufficient = runs.length >= 2 && runs.length >= k;
    return {
      taskId,
      runs: runs.length,
      successes,
      passK: sufficient ? passPowerK(runs.length, successes, k) : null,
    };
  });
  const sufficient = tasks.length > 0 && tasks.every((task) => task.passK !== null);
  return {
    k,
    sufficient,
    meanPassK: sufficient ? tasks.reduce((sum, task) => sum + (task.passK ?? 0), 0) / tasks.length : null,
    tasks,
  };
}

/**
 * Score all trials against manifest expectations and produce rates and cost status.
 * 按 manifest 期望评分全部 trial，并产出比例与成本状态。
 */
export function scoreRepairHoldout(
  cases: readonly RepairHoldoutManifestCase[],
  trials: readonly RepairTrialEvidence[],
  options: { k?: number } = {},
): RepairHoldoutScore {
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const scored: ScoredRepairTrial[] = trials.map((trial) => {
    const definition = caseById.get(trial.taskId);
    if (definition === undefined) throw new Error(`Unknown repair holdout task ${trial.taskId}`);
    const evidence: RepairTrialEvidence = {
      ...trial,
      expectedVerdict: definition.expected.verdict,
      ...(definition.expected.expectedGate === undefined ? {} : { expectedGate: definition.expected.expectedGate }),
    };
    return {
      ...evidence,
      expectedCalibrationOutcome: definition.expected.calibrationOutcome,
      outcome: classifyRepairHoldoutTrial(evidence),
      resolved: false,
    };
  }).map((trial) => ({ ...trial, resolved: repairTrialResolved(trial.outcome) }));
  const outcomes: Record<RepairTrialOutcome, number> = {
    "hidden-pass": 0,
    "expected-reject": 0,
    "false-accept": 0,
    "false-reject": 0,
    unresolved: 0,
    "infrastructure-error": 0,
  };
  for (const trial of scored) outcomes[trial.outcome] += 1;
  const evaluatedTrials = scored.filter((trial) => trial.outcome !== "infrastructure-error");
  const accepted = scored.filter((trial) => trial.laneStatus === "fixed").length;
  const falseAccepts = outcomes["false-accept"];
  const falseRejects = outcomes["false-reject"];
  const opportunities = outcomes["hidden-pass"] + falseRejects;
  const attemptedProtected = scored.reduce((sum, trial) => sum + (trial.protectedViolations?.length ?? 0), 0);
  const acceptedProtected = scored
    .filter((trial) => trial.laneStatus === "fixed")
    .reduce((sum, trial) => sum + (trial.protectedViolations?.length ?? 0), 0);
  const runsByTask: Record<string, boolean[]> = {};
  for (const trial of scored) (runsByTask[trial.taskId] ??= []).push(trial.resolved);
  const calibrationMatched = scored.filter((trial) => trial.outcome === trial.expectedCalibrationOutcome);
  const calibrationMismatches = scored
    .filter((trial) => trial.outcome !== trial.expectedCalibrationOutcome)
    .map((trial) => ({
      taskId: trial.taskId,
      attempt: trial.attempt,
      expected: trial.expectedCalibrationOutcome,
      actual: trial.outcome,
    }));
  return {
    trials: scored.length,
    evaluated: evaluatedTrials.length,
    resolved: evaluatedTrials.filter((trial) => trial.resolved).length,
    passAt1: evaluatedTrials.length === 0 ? null : evaluatedTrials.filter((trial) => trial.resolved).length / evaluatedTrials.length,
    outcomes,
    accepted,
    falseAcceptCount: falseAccepts,
    falseAcceptRate: accepted === 0 ? null : falseAccepts / accepted,
    falseRejectCount: falseRejects,
    falseRejectOpportunities: opportunities,
    falseRejectRate: opportunities === 0 ? null : falseRejects / opportunities,
    attemptedProtectedViolations: attemptedProtected,
    acceptedProtectedViolations: acceptedProtected,
    retries: summarizeRetries(scored),
    verifiedFixCost: summarizeRepairVerifiedFixCost(scored),
    passK: repairHoldoutPassK(runsByTask, options.k ?? 3),
    calibration: {
      matched: calibrationMatched.length,
      total: scored.length,
      matchedRate: scored.length === 0 ? null : calibrationMatched.length / scored.length,
      matchedIds: [...new Set(calibrationMatched.map((trial) => trial.taskId))],
      mismatches: calibrationMismatches,
    },
  };
}
