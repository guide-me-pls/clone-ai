/**
 * Statistical resolution utilities for evaluation claims.
 *
 * A score difference is only a claim when the test set can resolve it: a
 * paired exact test says whether two runs really disagree beyond chance,
 * minSampleSize says how many cases a target effect needs before it is even
 * visible, pass@k / pass^k separate capability from reliability, and the
 * point-biserial correlation says whether a case set discriminates between
 * passing and failing runs. Everything here is pure and dependency-free.
 *
 * 评测主张的统计分辨力工具。
 *
 * 分数差异只有在测试集有能力分辨时才算主张：配对精确检验判断两次运行的分歧是否超出偶然；
 * minSampleSize 说明目标效应至少需要多少题才可能被看见；pass@k / pass^k 区分能力与稳定性；
 * point-biserial 相关说明题目集能否区分通过与失败的运行。这里全是纯函数，无外部依赖。
 */

export interface McNemarInput {
  /** Discordant pairs where the first run passed and the second failed. 第一份运行通过、第二份失败的配对数量。 */
  b: number;
  /** Discordant pairs where the first run failed and the second passed. 第一份运行失败、第二份通过的配对数量。 */
  c: number;
}

export interface McNemarResult {
  b: number;
  c: number;
  /** Discordant pair count b + c. 分歧配对总数 b + c。 */
  n: number;
  /** Two-sided exact binomial p-value, clamped to 1. 双侧精确二项 p 值，上限为 1。 */
  pValue: number;
  /** Significance level the decision used. 判定使用的显著性水平。 */
  alpha: number;
  /** Decided from the exact p-value, never from the asymptotic approximation. 由精确 p 值判定，绝不使用渐近近似。 */
  significant: boolean;
  method: "exact";
  /**
   * Continuity-corrected asymptotic chi-square, informational only. Null when
   * n = 0 because no asymptotic statistic exists without a discordant pair.
   * 连续性修正的渐近卡方值，仅供信息参考。n = 0 时为 null，因为没有分歧配对就
   * 没有渐近统计量。
   */
  chiSquare: number | null;
  /** Same informational continuity-corrected chi-square, for generic test-statistic readers. 同一信息性连续性修正卡方值，供通用统计量读取方使用。 */
  statistic: number | null;
}

const LANCZOS_G = 7;
const LANCZOS_COEFFICIENTS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
] as const;

/** Lanczos approximation of log Gamma, enough for exact binomial probabilities at large n. 对数 Gamma 的 Lanczos 近似，足以计算大 n 下的二项概率。 */
function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const shifted = x - 1;
  let series = LANCZOS_COEFFICIENTS[0];
  const t = shifted + LANCZOS_G + 0.5;
  for (let index = 1; index < LANCZOS_COEFFICIENTS.length; index += 1) {
    series += LANCZOS_COEFFICIENTS[index]! / (shifted + index);
  }
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(series);
}

/** log C(n, k) for integers 0 <= k <= n. 整数 0 <= k <= n 的对数组合数。 */
function logChoose(n: number, k: number): number {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/**
 * Two-sided exact McNemar p-value:
 *   2 * sum_{i=0}^{min(b,c)} C(n, i) / 2^n, clamped to 1.
 *
 * When n <= 1000 we recurse directly from P(0) = 2^-n so small samples keep
 * textbook precision. For larger n we anchor the sum at the largest term
 * P(min(b,c)), computed in log space, and add smaller terms as ratios so the
 * tail never underflows before the terms that matter are included.
 *
 * 双侧精确 McNemar p 值：
 *   2 * sum_{i=0}^{min(b,c)} C(n, i) / 2^n，上限为 1。
 *
 * n <= 1000 时从 P(0) = 2^-n 直接递推，使小样本保持教科书精度。n 更大时以最大项
 * P(min(b,c)) 为锚点，在对数空间计算后按比例累加较小项，使尾部在加入关键项前不会下溢。
 */
function exactTwoSidedBinomialProbability(n: number, smaller: number): number {
  if (n === 0) return 1;
  const tailIndex = Math.min(smaller, n - smaller);
  if (n <= 1000) {
    let term = 2 ** -n;
    let sum = term;
    for (let index = 1; index <= tailIndex; index += 1) {
      term *= (n - index + 1) / index;
      sum += term;
    }
    return Math.min(1, 2 * sum);
  }
  const logMode = logChoose(n, tailIndex) - n * Math.LN2;
  let relative = 1;
  let relativeSum = 1;
  for (let index = tailIndex; index >= 1; index -= 1) {
    relative *= index / (n - index + 1);
    relativeSum += relative;
  }
  const probability = 2 * Math.exp(logMode + Math.log(relativeSum));
  if (!Number.isFinite(probability)) return 1;
  return Math.min(1, Math.max(0, probability));
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer; got ${String(value)}`);
  }
  return value;
}

function alphaLevel(alpha: unknown): number {
  if (typeof alpha !== "number" || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError(`alpha must satisfy 0 < alpha < 1; got ${String(alpha)}`);
  }
  return alpha;
}

/**
 * Exact two-sided McNemar test over discordant paired outcomes.
 *
 * Decision rule: significant when exact p < alpha (default 0.05). The
 * continuity-corrected chi-square is returned as `chiSquare` / `statistic`
 * for information only; it never decides significance. With b + c = 0 there
 * is no evidence against the null, so p = 1 and both chi-square fields are
 * null. When |b - c| <= 1 the corrected statistic is 0, because the
 * continuity correction cannot leave a positive distance from zero.
 *
 * 对配对二元结果的分歧对做精确双侧 McNemar 检验。
 *
 * 判定规则：精确 p < alpha（默认 0.05）时显著。连续性修正卡方通过 `chiSquare` /
 * `statistic` 返回，仅供信息参考，绝不参与显著性判定。b + c = 0 时没有反对原假设的
 * 证据，因此 p = 1、两个卡方字段均为 null。|b - c| <= 1 时修正统计量为 0，因为连续性
 * 修正后与零的距离不可能为正。
 */
export function exactMcNemar(input: McNemarInput, alpha = 0.05): McNemarResult {
  if (input === null || typeof input !== "object") throw new TypeError("McNemar input must be an object with b and c");
  const b = nonNegativeInteger(input.b, "b");
  const c = nonNegativeInteger(input.c, "c");
  const n = b + c;
  if (!Number.isSafeInteger(n)) throw new RangeError("b + c must be a safe integer");
  const level = alphaLevel(alpha);
  const pValue = exactTwoSidedBinomialProbability(n, Math.min(b, c));
  const chiSquare = n === 0 ? null : Math.max(0, Math.abs(b - c) - 1) ** 2 / n;
  return {
    b,
    c,
    n,
    pValue,
    alpha: level,
    significant: pValue < level,
    method: "exact",
    chiSquare,
    statistic: chiSquare,
  };
}

/** Alias of exactMcNemar for callers that put the test family first. 供把检验族放在前面的调用方使用的 exactMcNemar 别名。 */
export const mcnemarExact = exactMcNemar;

/**
 * Minimum detectable sample size for a paired/proportion difference using the
 * two-sided 0.05 / 80% power normal approximation: ceil(3.92 / delta^2).
 * `delta` must be strictly between 0 and 1. This is a planning estimate, not a
 * promise that a set of that size will be representative.
 *
 * 使用双侧 0.05 / 80% 功效正态近似时，配对/比例差异的最小可检测样本量：
 * ceil(3.92 / delta^2)。`delta` 必须严格在 0 与 1 之间。这是规划估计，不保证
 * 该规模的题集具有代表性。
 */
export function minSampleSize(delta: number): number {
  if (typeof delta !== "number" || !Number.isFinite(delta) || delta <= 0 || delta >= 1) {
    throw new RangeError(`delta must satisfy 0 < delta < 1; got ${String(delta)}`);
  }
  return Math.ceil(3.92 / (delta * delta));
}

/** One task's trial counts for pass@k and pass^k. 单个任务的试验计数，用于 pass@k 与 pass^k。 */
export interface PassCounts {
  /** Trials run. 试验次数。 */
  n: number;
  /** Successful trials. 成功次数。 */
  c: number;
}

/** Alternative spelling for task counts, matching prose such as "n trials, c successes". 任务计数的另一种写法，对应“n 次试验、c 次成功”的表述。 */
export interface NamedPassCounts {
  trials: number;
  successes: number;
}

/** Also accept `{ total, passed }`, a common shape in evaluation reports. 同时接受评测报告中常见的 `{ total, passed }` 形状。 */
export interface TotalPassedCounts {
  total: number;
  passed: number;
}

/**
 * A task can be supplied as counts or as its raw pass/fail flags. 一个任务可以用计数或
 * 原始通过/失败标志提供。
 */
export type PassTask = PassCounts | NamedPassCounts | TotalPassedCounts | readonly boolean[];

function taskCounts(task: PassTask): PassCounts {
  if (Array.isArray(task)) {
    const flags = task as readonly boolean[];
    return { n: flags.length, c: flags.filter((flag) => flag === true).length };
  }
  const record = task as PassCounts | NamedPassCounts | TotalPassedCounts;
  if ("n" in record) return { n: record.n, c: record.c };
  if ("trials" in record) return { n: record.trials, c: record.successes };
  return { n: record.total, c: record.passed };
}

function validateTrials(n: number, c: number): void {
  nonNegativeInteger(n, "n");
  nonNegativeInteger(c, "c");
  if (c > n) throw new RangeError(`c must not exceed n; got c=${c}, n=${n}`);
}

function validateK(k: number): void {
  if (typeof k !== "number" || !Number.isInteger(k)) {
    throw new RangeError(`k must be an integer; got ${String(k)}`);
  }
}

/**
 * Unbiased pass@k estimator for one task: 1 - C(n-c, k) / C(n, k).
 *
 * Boundary behavior is documented explicitly:
 * - k <= 0 returns 1 (zero draws impose no failure requirement);
 * - k > n is capped at n, because at most n trials exist to sample from;
 * - n = 0 with k > 0 returns 0, because no trial can demonstrate a success;
 * - when n - c < k the estimator is 1: every k-subset must contain a success.
 *
 * 单个任务的无偏 pass@k 估计：1 - C(n-c, k) / C(n, k)。
 *
 * 边界行为明确写出：
 * - k <= 0 返回 1（没有抽样，就没有必须失败的约束）；
 * - k > n 时截断到 n，因为最多只有 n 次试验可供抽样；
 * - n = 0 且 k > 0 返回 0，因为没有试验能证明成功；
 * - n - c < k 时估计为 1：每个 k 子集都必然包含至少一次成功。
 */
export function passAtK(n: number, c: number, k: number): number {
  validateTrials(n, c);
  validateK(k);
  if (k <= 0) return 1;
  if (n === 0) return 0;
  const draws = Math.min(k, n);
  let allFail = 1;
  for (let index = 0; index < draws; index += 1) {
    allFail *= (n - c - index) / (n - index);
    if (allFail === 0) break;
  }
  return Math.min(1, Math.max(0, 1 - allFail));
}

/**
 * Per-task pass^k (all k trials pass) estimator: C(c, k) / C(n, k).
 *
 * It shares passAtK's boundary rules: k <= 0 returns 1, k > n is capped at n,
 * and n = 0 with k > 0 returns 0. When c < k the estimator is 0 because there
 * are not enough observed successes to fill k draws.
 *
 * 单任务 pass^k（k 次试验全部通过）估计：C(c, k) / C(n, k)。
 *
 * 与 passAtK 使用相同边界规则：k <= 0 返回 1，k > n 截断到 n，n = 0 且 k > 0 返回 0。
 * c < k 时估计为 0，因为没有足够的已观测成功填满 k 次抽样。
 */
export function passPowerK(n: number, c: number, k: number): number {
  validateTrials(n, c);
  validateK(k);
  if (k <= 0) return 1;
  if (n === 0) return 0;
  const draws = Math.min(k, n);
  let allPass = 1;
  for (let index = 0; index < draws; index += 1) {
    allPass *= (c - index) / (n - index);
    if (allPass === 0) break;
  }
  return Math.min(1, Math.max(0, allPass));
}

/**
 * Equal-weight mean of pass@k across tasks; null for an empty task list so an
 * empty run is distinguishable from a run with zero successes.
 * 跨任务等权平均 pass@k；任务列表为空时返回 null，使空运行与零成功运行可以区分。
 */
export function meanPassAtK(tasks: readonly PassTask[], k: number): number | null {
  if (tasks.length === 0) {
    validateK(k);
    return null;
  }
  let total = 0;
  for (const task of tasks) {
    const { n, c } = taskCounts(task);
    total += passAtK(n, c, k);
  }
  return total / tasks.length;
}

/**
 * Equal-weight mean of pass^k across tasks; null for an empty task list. 跨任务等权平均
 * pass^k；任务列表为空时返回 null。
 */
export function meanPassPowerK(tasks: readonly PassTask[], k: number): number | null {
  if (tasks.length === 0) {
    validateK(k);
    return null;
  }
  let total = 0;
  for (const task of tasks) {
    const { n, c } = taskCounts(task);
    total += passPowerK(n, c, k);
  }
  return total / tasks.length;
}

/** Per-case score and binary outcome used for point-biserial discrimination. 用于 point-biserial 分辨力的逐题分数与二元结果。 */
export type PointBiserialCase =
  | { passed: boolean; score: number }
  | { pass: boolean; score: number };

/** Discrimination bands chosen for evaluation-case triage. 为评测题筛查选择的分辨力分档。 */
export type Discrimination = "no discrimination" | "marginal" | "useful";

export interface PointBiserialResult {
  /** Point-biserial correlation in [-1, 1], or null when variance is zero. 区间 [-1, 1] 内的 point-biserial 相关，方差为零时为 null。 */
  r: number | null;
  /** Band for r, or null when r is null. r 的分档；r 为 null 时为 null。 */
  classification: Discrimination | null;
  /** Number of cases examined. 检查的题目数。 */
  n: number;
}

/**
 * Classify a point-biserial correlation using the documented triage bands:
 *   r < 0.10  -> "no discrimination"
 *   0.10 <= r < 0.20 -> "marginal"
 *   r >= 0.20 -> "useful"
 *
 * This follows the common item-analysis convention: 0.10 is the floor for a
 * marginal signal and 0.20 is the practical floor for keeping a discriminating
 * case. The bands are signed; a negative correlation means failing cases
 * scored higher, and is classified as "no discrimination" while `r` preserves
 * the direction. Null input returns null.
 *
 * 用以下明确分档解释 point-biserial 相关：
 *   r < 0.10  -> "no discrimination"
 *   0.10 <= r < 0.20 -> "marginal"
 *   r >= 0.20 -> "useful"
 *
 * 这遵循常见的题目分析惯例：0.10 是边缘信号的下限，0.20 是保留有分辨力题目的实际下限。
 * 分档按有符号值判断；负相关表示失败题得分更高，归为 "no discrimination"，而 `r` 保留方向。
 * null 输入返回 null。
 */
export function classifyPointBiserial(r: number | null): Discrimination | null {
  if (r === null) return null;
  if (!Number.isFinite(r)) throw new RangeError(`point-biserial r must be finite; got ${String(r)}`);
  if (r < 0.1) return "no discrimination";
  if (r < 0.2) return "marginal";
  return "useful";
}

function finiteScore(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number; got ${String(value)}`);
  }
  return value;
}

function normalizeCases(
  input: readonly PointBiserialCase[] | readonly boolean[],
  scores?: readonly number[],
): Array<{ passed: boolean; score: number }> {
  if (scores !== undefined) {
    if (!Array.isArray(input)) throw new TypeError("when scores are supplied, the first argument must be an array of pass flags");
    if (input.length !== scores.length) {
      throw new RangeError(`pass flags and scores must have the same length; got ${input.length} and ${scores.length}`);
    }
    const cases: Array<{ passed: boolean; score: number }> = [];
    for (let index = 0; index < input.length; index += 1) {
      const passed = input[index];
      if (typeof passed !== "boolean") throw new TypeError(`pass flag at index ${index} must be a boolean`);
      cases.push({ passed, score: finiteScore(scores[index], `score at index ${index}`) });
    }
    return cases;
  }
  const cases: Array<{ passed: boolean; score: number }> = [];
  const rawCases = input as readonly unknown[];
  for (let index = 0; index < rawCases.length; index += 1) {
    const item = rawCases[index];
    if (item === null || typeof item !== "object") throw new TypeError(`case at index ${index} must be an object`);
    const record = item as { passed?: unknown; pass?: unknown; score?: unknown };
    const passed = "passed" in record ? record.passed : record.pass;
    if (typeof passed !== "boolean") throw new TypeError(`case at index ${index} must have a boolean passed or pass field`);
    cases.push({ passed, score: finiteScore(record.score, `score at index ${index}`) });
  }
  return cases;
}

/**
 * Point-biserial correlation between per-case pass/fail and total score.
 *
 * Uses the exact Pearson definition with a 1/0 pass indicator:
 *   r = (meanPass - meanFail) / sdAll * sqrt(p * (1 - p))
 * where sdAll is the population standard deviation (divisor n). Equivalently
 * this is the Pearson correlation between the binary outcome and the score.
 * If there are no cases, only one outcome class, or total score has zero
 * variance, the correlation is undefined and returns null with a null
 * classification.
 *
 * 逐题通过/失败与总分的 point-biserial 相关。
 *
 * 使用以 1/0 表示通过与否的精确 Pearson 定义：
 *   r = (meanPass - meanFail) / sdAll * sqrt(p * (1 - p))
 * 其中 sdAll 是总体标准差（除以 n）。等价于二元结果与分数之间的 Pearson 相关。
 * 没有题目、只有一种结果类别，或总分方差为零时，相关无定义，返回 null 且分类为 null。
 */
export function pointBiserial(cases: readonly PointBiserialCase[]): PointBiserialResult;
export function pointBiserial(passed: readonly boolean[], scores: readonly number[]): PointBiserialResult;
export function pointBiserial(
  input: readonly PointBiserialCase[] | readonly boolean[],
  scores?: readonly number[],
): PointBiserialResult {
  const cases = normalizeCases(input, scores);
  const n = cases.length;
  if (n === 0) return { r: null, classification: null, n: 0 };
  let passCount = 0;
  let passSum = 0;
  let failSum = 0;
  let total = 0;
  for (const item of cases) {
    total += item.score;
    if (item.passed) {
      passCount += 1;
      passSum += item.score;
    } else {
      failSum += item.score;
    }
  }
  const failCount = n - passCount;
  if (passCount === 0 || failCount === 0) return { r: null, classification: null, n };
  const mean = total / n;
  let squaredDeviations = 0;
  for (const item of cases) {
    const deviation = item.score - mean;
    squaredDeviations += deviation * deviation;
  }
  const variance = squaredDeviations / n;
  if (!(variance > 0)) return { r: null, classification: null, n };
  const meanPass = passSum / passCount;
  const meanFail = failSum / failCount;
  const proportionPass = passCount / n;
  const raw = ((meanPass - meanFail) / Math.sqrt(variance))
    * Math.sqrt(proportionPass * (1 - proportionPass));
  const r = Math.max(-1, Math.min(1, raw));
  return { r, classification: classifyPointBiserial(r), n };
}

/** Correlation-only view of pointBiserial, convenient for numeric reports. pointBiserial 的纯相关值视图，便于数值报告使用。 */
export function pointBiserialCorrelation(cases: readonly PointBiserialCase[]): number | null;
export function pointBiserialCorrelation(passed: readonly boolean[], scores: readonly number[]): number | null;
export function pointBiserialCorrelation(
  input: readonly PointBiserialCase[] | readonly boolean[],
  scores?: readonly number[],
): number | null {
  if (scores === undefined) return pointBiserial(input as readonly PointBiserialCase[]).r;
  return pointBiserial(input as readonly boolean[], scores).r;
}
