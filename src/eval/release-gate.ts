/**
 * A release gate is a deterministic decision over a completed coding run.
 *
 * Development suites are for diagnosis. A release claim needs an independently
 * managed holdout, enough repeats to see flakiness, a clean commit, and no
 * per-task regression against the baseline. This module deliberately accepts
 * structural data instead of importing the runner, so the gate cannot execute
 * a model or accidentally depend on the code it is judging.
 * 发布门禁是对已完成 coding run 的确定性判定。
 *
 * 开发集用于诊断。发布主张需要独立管理的 holdout、足够重复以看见抖动、干净提交，以及相对
 * 基线没有逐题回退。本模块刻意接收结构化数据而不导入运行器，使门禁不能执行模型，也不会
 * 意外依赖它正在评判的代码。
 */

export interface ReleaseTrial {
  taskId: string;
  attempt: number;
  status: "resolved" | "unresolved" | "timeout" | "infrastructure-error";
}

export interface ReleaseQualification {
  taskId: string;
  ready: boolean;
}

export type HoldoutExposure = "not_exposed" | "exposed";

/**
 * An independence proof for a promotion holdout, borrowed from Clowder AI's
 * F267 decision-proof conditions: a holdout must not reuse the evaluation
 * cohort, must not have been exposed to candidate or rubric selection, and
 * must be either sealed before the selection cutoff or time-fresh after it.
 * 发布 holdout 的独立性证明，借鉴 Clowder AI F267 decision-proof 的条件：
 * holdout 不得复用 evaluation cohort，不得暴露给 candidate/rubric selection，
 * 并且必须在 selection cutoff 前封存，或在 cutoff 后保持 time-fresh。
 */
export interface HoldoutProof {
  kind: "sealed" | "time_fresh";
  source: string;
  owner: string;
  datasetSha256: string;
  evaluationCohortSha256: string;
  selectionCutoffMs: number;
  sealedAtMs?: number;
  window?: { startMs: number; endMs?: number };
  optimizerExposure: {
    candidateSelection: HoldoutExposure;
    rubricSelection: HoldoutExposure;
  };
}

export interface ReleaseRun {
  complete: boolean;
  finishedAt?: string;
  dataset: {
    name: string;
    split: "development" | "holdout";
    version: string;
    tasks: Array<{ id: string }>;
    holdout?: HoldoutProof;
  };
  git: { gitCommit: string; dirty: boolean };
  protocol: { provider: "scripted" | "openai-compatible"; repeat: number };
  qualifications: ReleaseQualification[];
  trials: ReleaseTrial[];
  summary: {
    passAt1: number | null;
    evaluated: number;
    resolved: number;
    infrastructureErrors: number;
    byTask: Record<string, { resolved: number; evaluated: number }>;
  };
}

export interface ReleaseGateOptions {
  baseline?: ReleaseRun;
  minTasks?: number;
  minRepeat?: number;
  minPassAt1?: number;
}

export interface ReleaseGateResult {
  ready: boolean;
  blockers: string[];
  metrics: {
    tasks: number;
    repeat: number;
    passAt1: number | null;
    resolved: number;
    evaluated: number;
    infrastructureErrors: number;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} must be a nonempty string`);
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
  return value;
}

function exposureValue(value: unknown, label: string): HoldoutExposure {
  if (value !== "not_exposed" && value !== "exposed") throw new Error(`${label} must be not_exposed or exposed`);
  return value;
}

/**
 * Parse and normalize one holdout proof. Structural errors throw; semantic
 * independence failures are reported as release-gate blockers instead.
 * 解析并规范化一份 holdout 证明。结构错误抛出；语义上的独立性失败由发布门禁报告为阻断项。
 */
export function parseHoldoutProof(value: unknown): HoldoutProof {
  if (!isRecord(value)) throw new Error("holdout proof must be an object");
  const kind = value.kind;
  if (kind !== "sealed" && kind !== "time_fresh") throw new Error("holdout kind must be sealed or time_fresh");
  const source = nonemptyString(value.source, "holdout source");
  const owner = nonemptyString(value.owner, "holdout owner");
  const datasetSha256 = nonemptyString(value.datasetSha256, "holdout datasetSha256");
  const evaluationCohortSha256 = nonemptyString(value.evaluationCohortSha256, "holdout evaluationCohortSha256");
  const selectionCutoffMs = finiteNumber(value.selectionCutoffMs, "holdout selectionCutoffMs");
  if (!isRecord(value.optimizerExposure)) throw new Error("holdout optimizerExposure must be an object");
  const optimizerExposure = {
    candidateSelection: exposureValue(value.optimizerExposure.candidateSelection, "holdout optimizerExposure.candidateSelection"),
    rubricSelection: exposureValue(value.optimizerExposure.rubricSelection, "holdout optimizerExposure.rubricSelection"),
  };
  const proof: HoldoutProof = {
    kind, source, owner, datasetSha256, evaluationCohortSha256, selectionCutoffMs, optimizerExposure,
  };
  if (kind === "sealed") {
    proof.sealedAtMs = finiteNumber(value.sealedAtMs, "holdout sealedAtMs");
  } else {
    if (!isRecord(value.window)) throw new Error("holdout window must be an object for time_fresh");
    const startMs = finiteNumber(value.window.startMs, "holdout window.startMs");
    const endMs = value.window.endMs === undefined ? undefined : finiteNumber(value.window.endMs, "holdout window.endMs");
    if (endMs !== undefined && endMs < startMs) throw new Error("holdout window.endMs must not precede window.startMs");
    proof.window = { startMs, ...(endMs === undefined ? {} : { endMs }) };
  }
  return proof;
}

function holdoutProofBlockers(run: ReleaseRun): string[] {
  const raw = (run.dataset as { holdout?: unknown }).holdout;
  if (raw === undefined) return ["holdout proof is missing"];
  let proof: HoldoutProof;
  try {
    proof = parseHoldoutProof(raw);
  } catch (error: unknown) {
    return [`holdout proof is invalid: ${error instanceof Error ? error.message : String(error)}`];
  }
  const blockers: string[] = [];
  if (proof.datasetSha256 !== run.dataset.version) blockers.push("holdout dataset hash does not match the dataset version");
  if (proof.evaluationCohortSha256 === proof.datasetSha256) blockers.push("holdout reuses the evaluation cohort");
  if (proof.optimizerExposure.candidateSelection !== "not_exposed") blockers.push("holdout was exposed to candidate selection");
  if (proof.optimizerExposure.rubricSelection !== "not_exposed") blockers.push("holdout was exposed to rubric selection");
  if (proof.kind === "sealed" && !(proof.sealedAtMs! < proof.selectionCutoffMs)) {
    blockers.push("holdout was not sealed before the selection cutoff");
  }
  if (proof.kind === "time_fresh" && !(proof.window!.startMs > proof.selectionCutoffMs)) {
    blockers.push("holdout is not time-fresh after the selection cutoff");
  }
  return blockers;
}

export function evaluateReleaseGate(run: ReleaseRun, options: ReleaseGateOptions = {}): ReleaseGateResult {
  const minTasks = options.minTasks ?? 20;
  const minRepeat = options.minRepeat ?? 3;
  const minPassAt1 = options.minPassAt1 ?? 0.95;
  const blockers: string[] = [];
  const taskIds = run.dataset.tasks.map((task) => task.id);
  const uniqueTaskIds = new Set(taskIds);

  if (!run.complete || run.finishedAt === undefined) blockers.push("the run is not complete");
  if (run.dataset.split !== "holdout") blockers.push(`dataset split is ${run.dataset.split}, not holdout`);
  blockers.push(...holdoutProofBlockers(run));
  if (taskIds.length < minTasks) blockers.push(`dataset has ${taskIds.length} tasks; release requires at least ${minTasks}`);
  if (uniqueTaskIds.size !== taskIds.length) blockers.push("dataset task ids are not unique");
  if (run.protocol.repeat < minRepeat) blockers.push(`repeat is ${run.protocol.repeat}; release requires at least ${minRepeat}`);
  if (run.git.dirty) blockers.push("the measured tree is dirty");
  if (run.git.gitCommit === "unknown") blockers.push("the measured commit is unknown");
  if (run.protocol.provider !== "openai-compatible") blockers.push("release requires a real provider run");
  if (run.qualifications.length !== taskIds.length || !run.qualifications.every((item) => item.ready)) {
    blockers.push("every task must be qualified");
  }
  const qualificationIds = new Set(run.qualifications.map((item) => item.taskId));
  if (qualificationIds.size !== uniqueTaskIds.size || [...uniqueTaskIds].some((taskId) => !qualificationIds.has(taskId))) {
    blockers.push("qualifications do not cover the dataset tasks");
  }
  if (run.summary.infrastructureErrors > 0) blockers.push(`${run.summary.infrastructureErrors} infrastructure error(s)`);
  if (run.summary.passAt1 === null || run.summary.passAt1 < minPassAt1) {
    blockers.push(`pass@1 ${run.summary.passAt1 === null ? "is missing" : run.summary.passAt1.toFixed(3)} is below ${minPassAt1.toFixed(2)}`);
  }
  const expectedTrials = taskIds.length * run.protocol.repeat;
  if (run.trials.length !== expectedTrials) blockers.push(`run has ${run.trials.length} trials; expected ${expectedTrials}`);
  const trialTaskIds = new Set(run.trials.map((trial) => trial.taskId));
  if (trialTaskIds.size !== uniqueTaskIds.size || [...uniqueTaskIds].some((taskId) => !trialTaskIds.has(taskId))) {
    blockers.push("trials do not cover the dataset tasks");
  }
  for (const taskId of taskIds) {
    const taskTrials = run.trials.filter((trial) => trial.taskId === taskId);
    if (taskTrials.length !== run.protocol.repeat) {
      blockers.push(`task ${taskId} has ${taskTrials.length} trials; expected ${run.protocol.repeat}`);
      continue;
    }
    const attempts = new Set(taskTrials.map((trial) => trial.attempt));
    if (attempts.size !== run.protocol.repeat || [...attempts].some((attempt) => attempt < 1 || attempt > run.protocol.repeat)) {
      blockers.push(`task ${taskId} trial attempts are not 1..${run.protocol.repeat}`);
    }
  }
  const resolvedTrials = run.trials.filter((trial) => trial.status === "resolved").length;
  if (run.summary.evaluated !== run.trials.length) blockers.push("summary evaluated count does not match trials");
  if (run.summary.resolved !== resolvedTrials) blockers.push("summary resolved count does not match trials");
  const computedPassAt1 = run.trials.length === 0 ? null : resolvedTrials / run.trials.length;
  if (computedPassAt1 !== null && (run.summary.passAt1 === null || Math.abs(run.summary.passAt1 - computedPassAt1) > 1e-9)) {
    blockers.push("summary pass@1 does not match trials");
  }
  for (const taskId of taskIds) {
    const taskTrials = run.trials.filter((trial) => trial.taskId === taskId);
    const resolved = taskTrials.filter((trial) => trial.status === "resolved").length;
    const summary = run.summary.byTask[taskId];
    if (summary === undefined) {
      blockers.push(`summary is missing task ${taskId}`);
      continue;
    }
    if (summary.evaluated !== taskTrials.length || summary.resolved !== resolved) {
      blockers.push(`summary for task ${taskId} does not match trials`);
    }
  }

  if (options.baseline !== undefined) {
    const baseline = options.baseline;
    if (baseline.dataset.name !== run.dataset.name || baseline.dataset.version !== run.dataset.version) {
      blockers.push("baseline dataset name or version differs");
    }
    if (baseline.protocol.repeat !== run.protocol.repeat) blockers.push("baseline repeat differs");
    for (const taskId of taskIds) {
      const before = baseline.summary.byTask[taskId];
      const after = run.summary.byTask[taskId];
      if (before === undefined || after === undefined) {
        blockers.push(`baseline is missing task ${taskId}`);
        continue;
      }
      const beforeRate = before.evaluated === 0 ? 0 : before.resolved / before.evaluated;
      const afterRate = after.evaluated === 0 ? 0 : after.resolved / after.evaluated;
      if (afterRate < beforeRate) blockers.push(`task ${taskId} regressed from ${beforeRate.toFixed(3)} to ${afterRate.toFixed(3)}`);
    }
  } else {
    blockers.push("a baseline is required for release");
  }

  return {
    ready: blockers.length === 0,
    blockers,
    metrics: {
      tasks: taskIds.length,
      repeat: run.protocol.repeat,
      passAt1: run.summary.passAt1,
      resolved: run.summary.resolved,
      evaluated: run.summary.evaluated,
      infrastructureErrors: run.summary.infrastructureErrors,
    },
  };
}
