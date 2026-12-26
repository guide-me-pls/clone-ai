/**
 * Small statistics helpers for the benchmark reports. Kept in a module so the
 * median, percentile, interval and decision rules are testable without running
 * a model.
 * 基准报告用的小型统计工具。单独成模块，使中位数、百分位、区间与判定规则无需运行模型
 * 即可测试。
 */
import { minSampleSize, passAtK, passPowerK } from "../src/eval/significance.ts";

/** Arithmetic median; even-length inputs average the two middle values. 算术中位数；偶数长度取中间两个的平均。 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Nearest-rank percentile (1..100): the smallest value whose rank covers p% of
 * the samples. No interpolation, so every reported number is an observed value.
 * 最近秩百分位（1..100）：秩覆盖 p% 样本的最小值。不做插值，因此报告的每个数字都是
 * 实际观测值。
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const clamped = Math.min(100, Math.max(1, p));
  const rank = Math.ceil((clamped / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, rank - 1)]!;
}

/**
 * Linear-interpolation quantile (0..1), the type-7 definition most statistics
 * packages use, so a bootstrap interval does not jump between adjacent
 * replicates. An empty input returns null.
 * 线性插值分位数（0..1），即多数统计软件采用的 type-7 定义，使 bootstrap 区间不会在相邻
 * 次重复之间跳变。空输入返回 null。
 */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const clamped = Math.min(1, Math.max(0, q));
  const position = clamped * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.min(sorted.length - 1, lower + 1);
  const weight = position - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

/** z for a two-sided 95% normal interval. 双侧 95% 正态区间的 z 值。 */
export const Z_95 = 1.959963984540054;

export interface WilsonInterval {
  k: number;
  n: number;
  /** The point estimate k/n, 0 when n is 0. 点估计 k/n；n 为 0 时取 0。 */
  rate: number;
  low: number;
  high: number;
  z: number;
}

/**
 * Wilson score interval for a proportion: the binomial proportion's interval
 * that stays valid at 0 and n successes, where the normal approximation
 * collapses to a zero-width interval. n = 0 knows nothing, so the interval is
 * the whole unit range.
 * 比例的 Wilson 得分区间：在成功数为 0 或 n 时仍然有效的二项比例区间，正态近似在这些地方
 * 会坍缩成零宽区间。n = 0 时一无所知，因此区间是整个单位区间。
 */
export function wilson(k: number, n: number, z: number = Z_95): WilsonInterval {
  if (n <= 0) return { k, n, rate: 0, low: 0, high: 1, z };
  const p = k / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  // The interval contains p by construction; rounding at k = 0 or k = n can
  // put an endpoint a few ulps past it, so the clamp keeps that promise.
  // 区间按构造包含 p；在 k = 0 或 k = n 处舍值可能把端点推过去几个 ulp，因此用钳制保住
  // 这个承诺。
  return { k, n, rate: p, low: Math.min(p, Math.max(0, center - half)), high: Math.max(p, Math.min(1, center + half)), z };
}

/** Formats a proportion as a percentage with one decimal. 把比例格式化为保留一位小数的百分比。 */
export function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** A generator of uniform numbers in [0, 1) that is fully determined by its seed. 由种子完全决定、输出 [0, 1) 均匀数的生成器。 */
export type Prng = () => number;

/**
 * mulberry32: a small seeded generator whose whole state is one 32-bit word, so
 * two processes with one seed draw the same sequence without sharing anything.
 * mulberry32：整个状态只有一个 32 位字的小型带种子生成器，因此同一种子的两个进程不需要
 * 共享任何东西就能抽出相同序列。
 */
export function createPrng(seed: number): Prng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One draw with replacement from `0..count`. 从 `0..count` 中有放回地抽一次。 */
function drawIndex(random: Prng, count: number): number {
  return Math.floor(random() * count);
}

export interface BootstrapInterval {
  /** The interval's lower and upper bounds. 区间的下界与上界。 */
  low: number;
  high: number;
  /** Replicates drawn. 抽取的重复次数。 */
  samples: number;
  /** The seed the replicates came from. 重复所用的种子。 */
  seed: number;
}

export interface BootstrapOptions {
  samples?: number;
  seed?: number;
  /** Two-sided coverage; 0.95 gives 2.5 and 97.5 percentiles. 双侧覆盖率；0.95 对应 2.5 与 97.5 百分位。 */
  confidence?: number;
}

const DEFAULT_SAMPLES = 2000;
const DEFAULT_SEED = 20261130;
const DEFAULT_CONFIDENCE = 0.95;

/**
 * Bootstrap over tasks and then over the samples inside each drawn task: every
 * replicate picks `tasks.length` tasks with replacement, draws each picked
 * task's own sample count from its pass flags, and reports the pooled rate.
 * The two levels matter because a set of eight tasks is a sample of eight, not
 * of eight times five; a one-level bootstrap over all samples would report a
 * set-level interval that is too narrow to carry a decision.
 * 先对任务、再对每个被抽中任务内部的样本做 bootstrap：每次重复有放回地选取
 * `tasks.length` 个任务，从每个被选中任务的通过标志中抽取它自己的样本数，并报告合并
 * 通过率。两个层级都重要，因为八个任务的集合是八个的样本，而不是八乘五的样本；只对全部
 * 样本做一层 bootstrap 会给出过窄、无法承载判定的集合级区间。
 */
export function bootstrapSetRate(
  tasks: ReadonlyArray<ReadonlyArray<boolean>>,
  options: BootstrapOptions = {},
): BootstrapInterval {
  const samples = options.samples ?? DEFAULT_SAMPLES;
  const seed = options.seed ?? DEFAULT_SEED;
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const random = createPrng(seed);
  const present = tasks.filter((flags) => flags.length > 0);
  if (present.length === 0 || samples <= 0) {
    return { low: 0, high: present.length === 0 ? 1 : 0, samples: Math.max(0, samples), seed };
  }
  const rates: number[] = [];
  for (let replicate = 0; replicate < samples; replicate += 1) {
    let passed = 0;
    let drawn = 0;
    for (let slot = 0; slot < present.length; slot += 1) {
      const flags = present[drawIndex(random, present.length)]!;
      for (let sample = 0; sample < flags.length; sample += 1) {
        if (flags[drawIndex(random, flags.length)] === true) passed += 1;
        drawn += 1;
      }
    }
    rates.push(drawn === 0 ? 0 : passed / drawn);
  }
  const tail = (1 - confidence) / 2;
  return { low: quantile(rates, tail)!, high: quantile(rates, 1 - tail)!, samples, seed };
}

export interface PairedDifference extends BootstrapInterval {
  /** Mean over tasks of run minus baseline; the point estimate. 各任务（运行 − 基线）的均值，即点估计。 */
  difference: number;
  /** Tasks compared. 参与比较的任务数。 */
  tasks: number;
  confidence: number;
}

/**
 * Paired bootstrap over per-task rates: both runs are resampled by the same
 * task indices, so a task that is easy in both does not inflate the interval.
 * The point estimate is the mean per-task difference. One task gives a
 * degenerate interval, which is correct: with a single task the only
 * uncertainty the rule can see is the sign of the difference.
 * 对各任务通过率做配对 bootstrap：两次运行按相同的任务下标重采样，因此在两边都容易的任务
 * 不会撑大区间。点估计是各任务差的均值。只有一个任务时区间退化，这是正确的：规则在单个
 * 任务上唯一能看见的不确定性就是差的符号。
 */
export function pairedBootstrap(
  run: readonly number[],
  baseline: readonly number[],
  options: BootstrapOptions = {},
): PairedDifference {
  if (run.length !== baseline.length) {
    throw new Error(`pairedBootstrap needs one rate per task on both sides; got ${run.length} and ${baseline.length}.`);
  }
  const samples = options.samples ?? DEFAULT_SAMPLES;
  const seed = options.seed ?? DEFAULT_SEED;
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const differences = run.map((rate, index) => rate - baseline[index]!);
  const mean = (values: readonly number[]): number => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);
  const difference = mean(differences);
  if (differences.length === 0 || samples <= 0) {
    return { difference, low: 0, high: 0, samples: Math.max(0, samples), seed, tasks: differences.length, confidence };
  }
  const random = createPrng(seed);
  const replicates: number[] = [];
  for (let replicate = 0; replicate < samples; replicate += 1) {
    let total = 0;
    for (let slot = 0; slot < differences.length; slot += 1) {
      total += differences[drawIndex(random, differences.length)]!;
    }
    replicates.push(total / differences.length);
  }
  const tail = (1 - confidence) / 2;
  return {
    difference,
    low: quantile(replicates, tail)!,
    high: quantile(replicates, 1 - tail)!,
    samples,
    seed,
    tasks: differences.length,
    confidence,
  };
}

export type Decision = "REGRESSION" | "IMPROVEMENT" | "NO_CHANGE" | "NO_BASELINE";

export interface DecisionResult {
  decision: Decision;
  /** Present for every decision except NO_BASELINE. 除 NO_BASELINE 之外的每个判定都有。 */
  paired?: PairedDifference;
  /** Present for NO_BASELINE: the run's own set-level interval. NO_BASELINE 时给出运行自身的集合级区间。 */
  interval?: BootstrapInterval;
}

/** The part of a run file the decision reads. 判定所读取的运行文件的那一部分。 */
export interface PassRecords {
  records: ReadonlyArray<{ taskId: string; passed: boolean }>;
}

function ratesByTaskId(records: ReadonlyArray<{ taskId: string; passed: boolean }>): Map<string, number> {
  const counts = new Map<string, { passed: number; samples: number }>();
  for (const record of records) {
    const entry = counts.get(record.taskId) ?? { passed: 0, samples: 0 };
    entry.samples += 1;
    if (record.passed) entry.passed += 1;
    counts.set(record.taskId, entry);
  }
  return new Map([...counts].map(([taskId, entry]) => [taskId, entry.passed / entry.samples]));
}

/**
 * Compare a run with its baseline. REGRESSION when the paired interval lies
 * entirely below zero, IMPROVEMENT when entirely above, NO_CHANGE when it
 * straddles zero (an endpoint exactly at zero counts as straddling), and
 * NO_BASELINE when there is nothing to compare with.
 * 把运行与基线比较。配对区间完全在零以下为 REGRESSION，完全在零以上为 IMPROVEMENT，
 * 跨越零为 NO_CHANGE（端点恰为零也算跨越），没有比较对象时为 NO_BASELINE。
 */
export function decide(run: PassRecords, baseline: PassRecords | undefined, options: BootstrapOptions = {}): DecisionResult {
  if (baseline === undefined) {
    const tasks = groupPassFlags(run.records);
    return { decision: "NO_BASELINE", interval: bootstrapSetRate(tasks, options) };
  }
  // Pair by task id, not by file order: two runs listing the same tasks in a
  // different order must still compare the same task with itself.
  // 按任务 id 配对，而不是按文件顺序：两份运行以不同顺序列出相同任务时，仍必须让同一任务与自身比较。
  const runRates = ratesByTaskId(run.records);
  const baselineRates = ratesByTaskId(baseline.records);
  const onlyRun = [...runRates.keys()].filter((taskId) => !baselineRates.has(taskId)).sort();
  const onlyBaseline = [...baselineRates.keys()].filter((taskId) => !runRates.has(taskId)).sort();
  if (onlyRun.length > 0 || onlyBaseline.length > 0) {
    throw new Error(`decide needs the same task ids on both sides; only in run [${onlyRun.join(", ")}], only in baseline [${onlyBaseline.join(", ")}].`);
  }
  const taskIds = [...runRates.keys()].sort();
  const paired = pairedBootstrap(
    taskIds.map((taskId) => runRates.get(taskId)!),
    taskIds.map((taskId) => baselineRates.get(taskId)!),
    options,
  );
  return {
    decision: paired.high < 0 ? "REGRESSION" : paired.low > 0 ? "IMPROVEMENT" : "NO_CHANGE",
    paired,
  };
}

/**
 * Pass flags per task in first-seen order. Records of one task keep their
 * order, so two files produced by the same runner align task by task.
 * 按首次出现顺序给出各任务的通过标志。同一任务的记录保持原有顺序，因此同一运行器产出的
 * 两个文件可以逐任务对齐。
 */
export function groupPassFlags(records: ReadonlyArray<{ taskId: string; passed: boolean }>): boolean[][] {
  const groups = new Map<string, boolean[]>();
  for (const record of records) {
    const flags = groups.get(record.taskId);
    if (flags === undefined) groups.set(record.taskId, [record.passed]);
    else flags.push(record.passed);
  }
  return [...groups.values()];
}

/** Per-task pass rates in first-seen order. 按首次出现顺序给出各任务通过率。 */
export function perTaskRates(records: ReadonlyArray<{ taskId: string; passed: boolean }>): number[] {
  return groupPassFlags(records).map((flags) => (flags.length === 0 ? 0 : flags.filter(Boolean).length / flags.length));
}

/**
 * A power note for a comparison or a single run. The planning estimate uses
 * the two-sided 0.05 / 80% normal approximation from `minSampleSize`:
 * `ceil(3.92 / delta^2)`. The minimum detectable effect is its inverse at the
 * current number of paired units (tasks), capped at 1 because a difference
 * larger than 100% is impossible.
 * 比较或单次运行的功效说明。规划估计使用 `minSampleSize` 的双侧 0.05 / 80% 正态近似：
 * `ceil(3.92 / delta^2)`。最小可检测效应是它在当前配对单位（任务）数下的反函数，上限为 1，
 * 因为超过 100% 的差异不可能存在。
 */
export interface PowerNote {
  /** Paired units (tasks) the estimate is based on. 估计所依据的配对单位（任务）数。 */
  units: number;
  /** Smallest difference detectable at 80% power; null when there are no units. 80% 功效下可检测的最小差异；没有单位时为 null。 */
  minimumDetectableEffect: number | null;
  /** Absolute effect size the note judges, when one was supplied. 说明所判断的效应量绝对值（若提供）。 */
  observedEffect: number | null;
  /** Units `minSampleSize` requires for the observed effect; 0 for a zero effect; null when no effect was supplied or the effect is at least 1. 观测效应所需的单位数；效应为零时为 0；未提供效应或效应至少为 1 时为 null。 */
  requiredSamples: number | null;
  /** Whether the current units meet `requiredSamples`; null when no effect was supplied. 当前单位数是否满足 `requiredSamples`；未提供效应时为 null。 */
  powered: boolean | null;
  /** Human-readable note. 可读说明。 */
  note: string;
}

/**
 * Build the power note for `units` paired tasks, optionally judging an
 * observed effect. A zero effect needs no power; an effect of 1 or more is
 * outside `minSampleSize`'s domain (0 < delta < 1) and cannot be certified by
 * the approximation, so it is reported as not powered.
 * 为 `units` 个配对任务生成功效说明，可选地判断一个观测效应。零效应不需要功效；大于等于 1 的
 * 效应超出 `minSampleSize` 的定义域（0 < delta < 1），近似无法认证，因此报告为功效不足。
 */
export function powerNote(units: number, observedEffect?: number): PowerNote {
  const safeUnits = Number.isFinite(units) && units > 0 ? units : 0;
  const minimumDetectableEffect = safeUnits === 0 ? null : Math.min(1, Math.sqrt(3.92 / safeUnits));
  if (observedEffect === undefined) {
    const note = safeUnits === 0
      ? "no tasks: no effect can be detected"
      : `with ${safeUnits} task(s), the minimum detectable effect at 80% power (two-sided 0.05) is ${percent(minimumDetectableEffect!)}; a 10-point difference needs ${minSampleSize(0.1)} task(s)`;
    return { units: safeUnits, minimumDetectableEffect, observedEffect: null, requiredSamples: null, powered: null, note };
  }
  const effect = Math.abs(observedEffect);
  if (!Number.isFinite(effect)) {
    return {
      units: safeUnits,
      minimumDetectableEffect,
      observedEffect: null,
      requiredSamples: null,
      powered: false,
      note: "observed effect is not finite; power cannot be certified",
    };
  }
  if (effect === 0) {
    return {
      units: safeUnits,
      minimumDetectableEffect,
      observedEffect: 0,
      requiredSamples: 0,
      powered: true,
      note: "observed effect is zero; no change claim needs no power",
    };
  }
  if (effect >= 1) {
    return {
      units: safeUnits,
      minimumDetectableEffect,
      observedEffect: effect,
      requiredSamples: null,
      powered: false,
      note: `observed effect ${percent(effect)} is at the maximum; minSampleSize is undefined at delta >= 1, so ${safeUnits} task(s) cannot be certified as powered`,
    };
  }
  const requiredSamples = minSampleSize(effect);
  const powered = safeUnits >= requiredSamples;
  const note = `observed effect ${percent(effect)} needs ${requiredSamples} task(s) at 80% power (two-sided 0.05); this comparison has ${safeUnits} task(s)${powered ? "" : `, so it is underpowered (minimum detectable effect ${minimumDetectableEffect === null ? "n/a" : percent(minimumDetectableEffect)})`}`;
  return { units: safeUnits, minimumDetectableEffect, observedEffect: effect, requiredSamples, powered, note };
}

export interface ReliabilityOptions {
  /** k for pass@k and pass^k; defaults to the largest sample count among tasks. 用于 pass@k 与 pass^k 的 k；默认为各任务中最大的样本数。 */
  k?: number;
  /** Bootstrap options for the set-level interval. 集合级区间的 bootstrap 选项。 */
  bootstrap?: BootstrapOptions;
  /** Optional target or observed effect for the power note. 功效说明可选的目标或观测效应。 */
  targetEffect?: number;
}

/**
 * Reliability of repeated trials over a task set: pass@1 (single-trial
 * capability), pass@k (at least one of k trials passes) and pass^k (all k
 * trials pass) from `src/eval/significance.ts`, the population variance of
 * per-task pass rates, the pooled Wilson interval, the two-level bootstrap
 * interval, and the minimum detectable effect / power note.
 * 任务集上重复试验的可靠性：来自 `src/eval/significance.ts` 的 pass@1（单次试验能力）、
 * pass@k（k 次中至少一次通过）与 pass^k（k 次全部通过）、各任务通过率的总体方差、合并
 * Wilson 区间、两层 bootstrap 区间，以及最小可检测效应 / 功效说明。
 */
export interface ReliabilitySummary {
  /** Tasks with at least one sample. 至少有一个样本的任务数。 */
  tasks: number;
  samples: number;
  passed: number;
  /** Pooled pass rate over all samples. 所有样本合并后的通过率。 */
  passRate: number;
  /** Equal-weight mean pass@1 across tasks; null when there are no tasks. 跨任务等权平均 pass@1；无任务时为 null。 */
  passAt1: number | null;
  /** The k used for pass@k and pass^k. pass@k 与 pass^k 使用的 k。 */
  k: number;
  /** Equal-weight mean pass@k across tasks; null when there are no tasks. 跨任务等权平均 pass@k；无任务时为 null。 */
  passAtK: number | null;
  /** Equal-weight mean pass^k across tasks; null when there are no tasks. 跨任务等权平均 pass^k；无任务时为 null。 */
  passPowerK: number | null;
  /** Population variance of per-task pass rates. 各任务通过率的总体方差。 */
  variance: number;
  /** Wilson 95% interval of the pooled pass rate. 合并通过率的 Wilson 95% 区间。 */
  wilson: WilsonInterval;
  /** Two-level bootstrap interval over tasks and samples. 任务与样本两层 bootstrap 区间。 */
  bootstrap: BootstrapInterval;
  /** Minimum detectable effect and power note. 最小可检测效应与功效说明。 */
  power: PowerNote;
}

/**
 * Summarize reliability over per-task pass flags. Empty tasks are ignored so
 * a task with no sample cannot pretend to be a measured failure; with no
 * tasks the rates are null and the intervals cover the whole unit range.
 * 按各任务的通过标志汇总可靠性。空任务被忽略，使没有样本的任务不能假装是被测出的失败；
 * 没有任务时比率为 null，区间覆盖整个单位范围。
 */
export function summarizeReliability(
  tasks: ReadonlyArray<ReadonlyArray<boolean>>,
  options: ReliabilityOptions = {},
): ReliabilitySummary {
  const present = tasks.filter((flags) => flags.length > 0);
  const taskCount = present.length;
  const samples = present.reduce((sum, flags) => sum + flags.length, 0);
  const passed = present.reduce((sum, flags) => sum + flags.filter((flag) => flag === true).length, 0);
  const maxSamples = present.reduce((max, flags) => Math.max(max, flags.length), 0);
  const k = options.k ?? (maxSamples > 0 ? maxSamples : 1);
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer; got ${String(k)}`);
  const counts = present.map((flags) => ({ n: flags.length, c: flags.filter((flag) => flag === true).length }));
  const rates = counts.map(({ n, c }) => c / n);
  const meanRate = taskCount === 0 ? 0 : rates.reduce((sum, rate) => sum + rate, 0) / taskCount;
  const variance = taskCount === 0
    ? 0
    : rates.reduce((sum, rate) => sum + (rate - meanRate) ** 2, 0) / taskCount;
  const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
  return {
    tasks: taskCount,
    samples,
    passed,
    passRate: samples === 0 ? 0 : passed / samples,
    passAt1: mean(counts.map(({ n, c }) => passAtK(n, c, 1))),
    k,
    passAtK: mean(counts.map(({ n, c }) => passAtK(n, c, k))),
    passPowerK: mean(counts.map(({ n, c }) => passPowerK(n, c, k))),
    variance,
    wilson: wilson(passed, samples),
    bootstrap: bootstrapSetRate(present, options.bootstrap),
    power: powerNote(taskCount, options.targetEffect),
  };
}

/**
 * Convenience wrapper over run records: group each task's pass flags in
 * first-seen order and summarize them with `summarizeReliability`.
 * 运行记录的便捷封装：按首次出现顺序分组各任务的通过标志，并用 `summarizeReliability` 汇总。
 */
export function summarizeRecordReliability(
  records: ReadonlyArray<{ taskId: string; passed: boolean }>,
  options: ReliabilityOptions = {},
): ReliabilitySummary {
  return summarizeReliability(groupPassFlags(records), options);
}
