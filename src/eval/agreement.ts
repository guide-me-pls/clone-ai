/**
 * Agreement statistics for grader calibration: how well a grader's verdicts
 * match the owner's labels, with intervals that say how much to trust the
 * number at the sample size actually available.
 *
 * Everything here is pure. The bootstrap takes a seed so an interval can be
 * recomputed; nothing reads the clock or the environment.
 *
 * 评分器校准用的一致性统计：评分器的判定与所有者标注的吻合程度，并附带区间，说明在当前
 * 实际样本量下这个数字值得多少信任。
 *
 * 这里全是纯函数。自助法带种子，使区间可以重算；没有任何东西读取时钟或环境。
 */

export type Verdict = "pass" | "fail";

export interface Interval {
  lower: number;
  upper: number;
}

/** One labeled run as a grader saw it: the owner's verdict and the grader's. 一条带标注的 Run：所有者的判定与评分器的判定。 */
export interface GraderPair {
  runId: string;
  owner: Verdict;
  grader: Verdict;
}

/**
 * Rows of the matrix are the owner's verdict, columns the grader's, so
 * `ownerFailGraderPass` is the dangerous cell: the owner rejected the run and
 * the grader passed it.
 * 矩阵的行是所有者的判定，列是评分器的判定，因此 `ownerFailGraderPass` 是危险的那一格：
 * 所有者否决了这次 Run，而评分器放行了它。
 */
export interface ConfusionMatrix {
  ownerPassGraderPass: number;
  ownerPassGraderFail: number;
  ownerFailGraderPass: number;
  ownerFailGraderFail: number;
}

/** 95 percent two-sided, the conventional z. 双侧 95%，惯用的 z 值。 */
export const Z_95 = 1.959963984540054;

/**
 * Wilson score interval for a proportion. Chosen over the Wald interval
 * because it stays inside [0, 1] and is informative at k = n, where Wald
 * collapses to a point. `null` when nothing was observed: no trials, no
 * interval.
 * 比例的 Wilson 区间。选它而不是 Wald 区间，是因为它始终落在 [0, 1] 内，并且在 k = n 处
 * 仍有信息量，而 Wald 区间在那里退化成一个点。没有任何观测时返回 `null`：没有试验，
 * 就没有区间。
 */
export function wilson(successes: number, trials: number, z: number = Z_95): Interval | null {
  if (trials <= 0) return null;
  const n = trials;
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    lower: Math.max(0, (center - spread) / denominator),
    upper: Math.min(1, (center + spread) / denominator),
  };
}

export function confusion(pairs: readonly GraderPair[]): ConfusionMatrix {
  const matrix: ConfusionMatrix = { ownerPassGraderPass: 0, ownerPassGraderFail: 0, ownerFailGraderPass: 0, ownerFailGraderFail: 0 };
  for (const { owner, grader } of pairs) {
    if (owner === "pass") matrix[grader === "pass" ? "ownerPassGraderPass" : "ownerPassGraderFail"] += 1;
    else matrix[grader === "pass" ? "ownerFailGraderPass" : "ownerFailGraderFail"] += 1;
  }
  return matrix;
}

/**
 * Cohen's kappa: agreement corrected for the agreement chance would produce.
 * `null` when the expected agreement is exactly 1, which happens only when both
 * raters gave every item the same single verdict — then kappa is 0/0 and no
 * correction is defined.
 * Cohen's kappa：扣除随机也能达到的一致性之后的吻合度。期望一致性恰好为 1 时返回 `null`，
 * 这只在两个评分者对每一项都给出同一个判定时发生——此时 kappa 是 0/0，没有定义。
 */
export function kappa(pairs: readonly GraderPair[]): number | null {
  const n = pairs.length;
  if (n === 0) return null;
  const m = confusion(pairs);
  const observed = (m.ownerPassGraderPass + m.ownerFailGraderFail) / n;
  const ownerPass = m.ownerPassGraderPass + m.ownerPassGraderFail;
  const ownerFail = m.ownerFailGraderPass + m.ownerFailGraderFail;
  const graderPass = m.ownerPassGraderPass + m.ownerFailGraderPass;
  const graderFail = m.ownerPassGraderFail + m.ownerFailGraderFail;
  const expected = (ownerPass * graderPass + ownerFail * graderFail) / (n * n);
  if (expected >= 1) return null;
  return (observed - expected) / (1 - expected);
}

/**
 * Mulberry32: a tiny seeded generator, enough for a bootstrap and reproducible
 * from its seed on every platform.
 * Mulberry32：一个小巧的带种子生成器，够自助法用，并且在每个平台上都能由种子复现。
 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface KappaBootstrap {
  estimate: number | null;
  interval: Interval | null;
  /** How many resamples produced a defined kappa; the rest were degenerate. 多少次重采样得到了有定义的 kappa；其余是退化的。 */
  defined: number;
}

/**
 * Percentile bootstrap over the pairs, seeded. A resample with no variation
 * has no kappa and is dropped rather than counted as zero, so the interval
 * reflects the samples where the statistic exists.
 * 对配对做百分位自助法，带种子。没有变化的重采样没有 kappa，会被丢弃而不是记作零，
 * 因此区间反映的是统计量存在的那些样本。
 */
export function kappaBootstrap(
  pairs: readonly GraderPair[],
  options: { seed?: number; resamples?: number } = {},
): KappaBootstrap {
  const resamples = options.resamples ?? 2000;
  const random = seededRandom(options.seed ?? 20261130);
  const estimate = kappa(pairs);
  if (pairs.length < 2) return { estimate, interval: null, defined: 0 };
  const values: number[] = [];
  for (let iteration = 0; iteration < resamples; iteration += 1) {
    const sample: GraderPair[] = [];
    for (let index = 0; index < pairs.length; index += 1) sample.push(pairs[Math.floor(random() * pairs.length)]!);
    const value = kappa(sample);
    if (value !== null) values.push(value);
  }
  if (values.length === 0) return { estimate, interval: null, defined: 0 };
  values.sort((a, b) => a - b);
  const at = (quantile: number): number => values[Math.min(values.length - 1, Math.floor(quantile * values.length))]!;
  return { estimate, interval: { lower: at(0.025), upper: at(0.975) }, defined: values.length };
}

/** Share of a class the grader reproduced: of the owner's passes, how many it passed. 评分器复现某一类的比例：所有者判通过的里，它判通过了多少。 */
export function recall(pairs: readonly GraderPair[], owner: Verdict): number | null {
  const mine = pairs.filter((pair) => pair.owner === owner);
  if (mine.length === 0) return null;
  return mine.filter((pair) => pair.grader === owner).length / mine.length;
}

/**
 * The exact one-sided upper bound on the false-pass rate after zero false
 * passes in `trials` chances: the rate whose likelihood of producing zero is
 * exactly `1 - confidence`. `null` when there were no chances at all.
 * 在 `trials` 次机会中零次误放行之后，误放行率的精确单侧上界：也就是恰好以
 * `1 - confidence` 的概率产生零次的那个比率。完全没有机会时返回 `null`。
 */
export function falsePassUpperBound(trials: number, confidence = 0.95): number | null {
  if (trials <= 0) return null;
  return 1 - Math.pow(1 - confidence, 1 / trials);
}

/**
 * The smallest number of chances whose zero-false-pass bound is at or under
 * `target`. The rule-of-three approximation gives 3 / target; the exact answer
 * for 5 percent is 59, not 60.
 * 使零误放行上界不超过 `target` 的最少机会数。三法则近似给出 3 / target；5% 的精确
 * 答案是 59，而不是 60。
 */
export function smallestNForBound(target: number, confidence = 0.95): number {
  if (!(target > 0) || target >= 1) return 0;
  return Math.ceil(Math.log(1 - confidence) / Math.log(1 - target));
}

export interface GraderScore {
  n: number;
  agree: number;
  agreement: number | null;
  agreementInterval: Interval | null;
  kappa: number | null;
  kappaInterval: Interval | null;
  confusion: ConfusionMatrix;
  /** Owner failed, grader passed. 所有者判失败、评分器判通过。 */
  falsePasses: number;
  /** Owner passed, grader failed: cautious, not dangerous. 所有者判通过、评分器判失败：保守，不危险。 */
  falseFails: number;
  /** Owner-fail runs: the only runs a false pass could land on. 所有者判失败的 Run：误放行唯一可能落下的地方。 */
  falsePassTrials: number;
  falsePassUpperBound: number | null;
  recallPass: number | null;
  recallFail: number | null;
  disagreements: GraderPair[];
}

/** Scores one grader against the owner. 给一个评分器对照所有者打分。 */
export function scoreGrader(pairs: readonly GraderPair[], options: { seed?: number } = {}): GraderScore {
  const n = pairs.length;
  const matrix = confusion(pairs);
  const agree = matrix.ownerPassGraderPass + matrix.ownerFailGraderFail;
  const bootstrap = kappaBootstrap(pairs, { seed: options.seed });
  const falsePassTrials = matrix.ownerFailGraderPass + matrix.ownerFailGraderFail;
  return {
    n,
    agree,
    agreement: n === 0 ? null : agree / n,
    agreementInterval: wilson(agree, n),
    kappa: bootstrap.estimate,
    kappaInterval: bootstrap.interval,
    confusion: matrix,
    falsePasses: matrix.ownerFailGraderPass,
    falseFails: matrix.ownerPassGraderFail,
    falsePassTrials,
    falsePassUpperBound: matrix.ownerFailGraderPass === 0 ? falsePassUpperBound(falsePassTrials) : null,
    recallPass: recall(pairs, "pass"),
    recallFail: recall(pairs, "fail"),
    disagreements: pairs.filter((pair) => pair.owner !== pair.grader),
  };
}

export type TrustVerdict = "TRUSTED" | "ADVISORY" | "UNTRUSTED";

export interface TrustResult {
  verdict: TrustVerdict;
  /** The conditions that were not met, one sentence each, in rule order. 未满足的条件，每条一句，按规则顺序。 */
  failed: string[];
}

export interface TrustThresholds {
  /**
   * The highest false-pass rate a record of zero false passes may still leave
   * open, read off the exact one-sided bound over the owner-fail runs.
   * 零误放行的记录仍可能留下的最高误放行率，从所有者失败 Run 上的精确单侧上界读出。
   */
  maxFalsePassRate: number;
  minKappa: number;
}

/** The false-pass rate the trust rule tolerates. 信任规则容忍的误放行率。 */
export const TRUST_FALSE_PASS_TARGET = 0.05;

/**
 * The owner-fail count behind the trust rule: the smallest number of chances
 * — owner-fail runs, the only runs a false pass can land on — whose
 * zero-false-pass bound is at or under the target. Derived, not typed, so it
 * cannot drift from the bound it stands for. It counts owner fails, not
 * labels: 59 labels with 29 owner fails leave the bound at 9.81 percent.
 * 信任规则背后的所有者失败数：使零误放行上界不超过目标的最少机会数——机会就是所有者判
 * 失败的 Run，误放行唯一可能落下的地方。由推导得出而非手写，因此不会与它所代表的那个上界
 * 脱节。它数的是所有者的失败而不是标注：59 条标注里只有 29 条所有者失败，上界仍是 9.81%。
 */
export const TRUST_MIN_OWNER_FAILS: number = smallestNForBound(TRUST_FALSE_PASS_TARGET);

/**
 * The sentence for too few owner-fail runs. A clean record names the bound it
 * did reach, so a reader sees the gap (9.81 percent against 5) and not just a
 * count; a record with no owner fail has no bound to name and says so.
 * 所有者失败 Run 太少时的句子。干净的记录点名它实际达到的上界，使读者看到差距（9.81% 对
 * 5%）而不只是一个计数；没有所有者失败的记录没有上界可点名，便如实说明。
 */
function ownerFailSentence(score: GraderScore, needed: number, target: string): string {
  const head = `${score.falsePassTrials} owner-fail runs is fewer than ${needed}`;
  // A leaky record has no bound (one is only defined at zero false passes) and already said so.
  // 有泄漏的记录没有上界（上界只在零误放行时有定义），而且前面已经说过。
  if (score.falsePasses > 0 || score.falsePassUpperBound === null) {
    return score.falsePassTrials === 0 ? `${head}: no owner failed a run, so zero false passes says nothing` : head;
  }
  return `${head}: zero false passes there bounds the rate at ${(score.falsePassUpperBound * 100).toFixed(2)}%, not ${target}`;
}

/**
 * The trust rule. A grader at or below chance is UNTRUSTED whatever else is
 * true, because inverting it would do as well or better. Otherwise it is
 * TRUSTED only when it passed no owner-failed run, that clean record bounds
 * the false-pass rate at the target (which takes at least 59 owner-fail runs),
 * and kappa is at or above the bar; each unmet condition is named so a reader
 * knows what to collect. The rule reads the bound, not the label count, so a
 * TRUSTED line never sits above a bound wider than the target.
 * 信任规则。不高于随机水平的评分器无论其他条件如何都是 UNTRUSTED，因为把它反过来用
 * 一样好甚至更好。否则只有在没有放行任何所有者失败的 Run、这一干净记录把误放行率压在目标
 * 之内（至少需要 59 条所有者失败的 Run）、且 kappa 达标时才是 TRUSTED；每个未满足的条件
 * 都会被点名，使读者知道接下来要收集什么。规则读的是上界而不是标注数，因此一行 TRUSTED
 * 永远不会落在宽于目标的上界之上。
 */
export function trustRule(score: GraderScore, thresholds: TrustThresholds = { maxFalsePassRate: TRUST_FALSE_PASS_TARGET, minKappa: 0.7 }): TrustResult {
  if (score.agreement !== null && score.agreement <= 0.5) {
    return {
      verdict: "UNTRUSTED",
      failed: [`agreement ${percent(score.agreement)} is at or below chance (50.0%)`],
    };
  }
  const failed: string[] = [];
  if (score.falsePasses > 0) failed.push(`${score.falsePasses} false pass${score.falsePasses === 1 ? "" : "es"} observed (zero required)`);
  const needed = smallestNForBound(thresholds.maxFalsePassRate);
  if (score.falsePassTrials < needed) failed.push(ownerFailSentence(score, needed, `${thresholds.maxFalsePassRate * 100}%`));
  if (score.kappa === null) failed.push("kappa is undefined: the labeled set has only one owner verdict");
  else if (score.kappa < thresholds.minKappa) failed.push(`kappa ${score.kappa.toFixed(2)} is below ${thresholds.minKappa}`);
  return failed.length === 0 ? { verdict: "TRUSTED", failed: [] } : { verdict: "ADVISORY", failed };
}

/** Rounds to four places so a printed number is the number compared. 四舍五入到四位，使打印出来的数字就是被比较的数字。 */
export function round4(value: number | null): number | null {
  return value === null ? null : Number(value.toFixed(4));
}

/** A share as one decimal place of percent, the form every line of the report uses. 以一位小数的百分比表示比例，报告里每一行都用这个形式。 */
export function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}
