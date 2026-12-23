/**
 * Statistical resolution utilities must return the textbook answers and fail
 * closed on inputs that cannot support a claim.
 * 统计分辨力工具必须给出教科书式答案，并在无法支撑主张的输入上明确拒绝或返回无定义。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyPointBiserial,
  exactMcNemar,
  mcnemarExact,
  meanPassAtK,
  meanPassPowerK,
  minSampleSize,
  passAtK,
  passPowerK,
  pointBiserial,
  pointBiserialCorrelation,
} from "../src/eval/significance.ts";

test("exact McNemar matches hand-computed binomial tails", () => {
  // b + c = 7, b = 2: 2 * (C(7,0) + C(7,1) + C(7,2)) / 2^7 = 58 / 128.
  // b + c = 7，b = 2：精确二项尾部之和为 58 / 128。
  const result = exactMcNemar({ b: 2, c: 5 });
  assert.equal(result.method, "exact");
  assert.equal(result.n, 7);
  assert.equal(result.alpha, 0.05);
  assert.ok(Math.abs(result.pValue - 0.453125) < 1e-12);
  assert.equal(result.significant, false);
  assert.ok(Math.abs(result.chiSquare! - 4 / 7) < 1e-12);
  assert.ok(Math.abs(result.statistic! - 4 / 7) < 1e-12);
  assert.equal(mcnemarExact({ b: 2, c: 5 }).pValue, result.pValue);
});

test("exact McNemar handles significance boundaries, alpha, and zero pairs", () => {
  // n = 6, min = 0: 2 / 64 = 0.03125, below 0.05.
  // n = 6，min = 0：2 / 64 = 0.03125，低于 0.05。
  const significant = exactMcNemar({ b: 0, c: 6 });
  assert.ok(Math.abs(significant.pValue - 0.03125) < 1e-12);
  assert.equal(significant.significant, true);
  assert.ok(Math.abs(significant.chiSquare! - 25 / 6) < 1e-12);

  // n = 5, min = 0: 2 / 32 = 0.0625, not below 0.05 but below a 0.1 alpha.
  // n = 5，min = 0：2 / 32 = 0.0625，不低于 0.05，但低于 0.1 的 alpha。
  const borderline = exactMcNemar({ b: 0, c: 5 });
  assert.ok(Math.abs(borderline.pValue - 0.0625) < 1e-12);
  assert.equal(borderline.significant, false);
  const relaxed = exactMcNemar({ b: 0, c: 5 }, 0.1);
  assert.equal(relaxed.alpha, 0.1);
  assert.equal(relaxed.significant, true);

  // The two-sided sum reaches 2 when the counts are balanced; it is clamped to 1.
  // 计数平衡时双侧和达到 2，因此钳制到 1。
  const balanced = exactMcNemar({ b: 2, c: 2 });
  assert.equal(balanced.pValue, 1);
  assert.equal(balanced.significant, false);
  assert.equal(balanced.chiSquare, 0);

  // |b - c| <= 1 leaves zero distance after continuity correction.
  // |b - c| <= 1 时连续性修正后与零的距离为零。
  const adjacent = exactMcNemar({ b: 0, c: 1 });
  assert.equal(adjacent.pValue, 1);
  assert.equal(adjacent.chiSquare, 0);

  const empty = exactMcNemar({ b: 0, c: 0 });
  assert.equal(empty.n, 0);
  assert.equal(empty.pValue, 1);
  assert.equal(empty.significant, false);
  assert.equal(empty.chiSquare, null);
  assert.equal(empty.statistic, null);
});

test("exact McNemar is symmetric, monotone, and stable at larger counts", () => {
  for (const [b, c] of [[2, 5], [0, 6], [3, 3], [4, 9]] as const) {
    assert.equal(exactMcNemar({ b, c }).pValue, exactMcNemar({ b: c, c: b }).pValue);
  }
  let previous = 0;
  for (let smaller = 0; smaller <= 4; smaller += 1) {
    const result = exactMcNemar({ b: smaller, c: 10 - smaller });
    assert.ok(result.pValue >= previous - 1e-15);
    assert.ok(result.pValue >= 0 && result.pValue <= 1);
    previous = result.pValue;
  }
  const largeBalanced = exactMcNemar({ b: 600, c: 600 });
  assert.ok(Number.isFinite(largeBalanced.pValue));
  assert.ok(Math.abs(largeBalanced.pValue - 1) < 1e-12);
  const largeImbalanced = exactMcNemar({ b: 100, c: 1100 });
  assert.ok(Number.isFinite(largeImbalanced.pValue));
  assert.ok(largeImbalanced.pValue >= 0 && largeImbalanced.pValue < 1e-100);
});

test("exact McNemar rejects malformed counts and alpha levels", () => {
  assert.throws(() => exactMcNemar({ b: -1, c: 1 }), RangeError);
  assert.throws(() => exactMcNemar({ b: 1.5, c: 1 }), RangeError);
  assert.throws(() => exactMcNemar({ b: 1, c: Number.NaN }), RangeError);
  assert.throws(() => exactMcNemar({ b: 1, c: 1 }, 0), RangeError);
  assert.throws(() => exactMcNemar({ b: 1, c: 1 }, 1), RangeError);
});

test("minimum detectable sample size follows ceil(3.92 / delta^2)", () => {
  assert.equal(minSampleSize(0.1), 392);
  assert.equal(minSampleSize(0.05), 1568);
  assert.equal(minSampleSize(0.2), 98);
  assert.equal(minSampleSize(0.5), 16);
  for (const invalid of [0, 1, -0.1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => minSampleSize(invalid), RangeError);
  }
});

test("pass@k and pass^k match exact combinadic values", () => {
  // Example: n = 5, c = 3, k = 2 gives pass@2 = 1 - C(2,2)/C(5,2) = 1 - 1/10 = 0.9.
  // 示例：n = 5，c = 3，k = 2 时 pass@2 = 1 - C(2,2)/C(5,2) = 1 - 1/10 = 0.9。
  assert.ok(Math.abs(passAtK(5, 3, 2) - 0.9) < 1e-12);
  assert.ok(Math.abs(passPowerK(5, 3, 2) - 0.3) < 1e-12);
  assert.equal(passAtK(5, 3, 1), 0.6);
  assert.equal(passPowerK(5, 3, 1), 0.6);

  // Example: n = 10, c = 4, k = 3 gives pass@3 = 1 - C(6,3)/C(10,3) = 1 - 20/120 = 5/6.
  // 示例：n = 10，c = 4，k = 3 时 pass@3 = 1 - C(6,3)/C(10,3) = 1 - 20/120 = 5/6。
  assert.ok(Math.abs(passAtK(10, 4, 3) - 5 / 6) < 1e-12);
  assert.ok(Math.abs(passPowerK(10, 4, 3) - 1 / 30) < 1e-12);
});

test("pass@k and pass^k handle impossible, empty, and out-of-range k", () => {
  // When n - c < k every k-subset contains a success, so pass@k is 1.
  // n - c < k 时每个 k 子集都包含成功，因此 pass@k 为 1。
  assert.equal(passAtK(5, 3, 3), 1);
  assert.equal(passAtK(5, 5, 5), 1);
  assert.ok(Math.abs(passPowerK(5, 3, 3) - 0.1) < 1e-12);
  assert.equal(passPowerK(5, 3, 4), 0);
  assert.equal(passPowerK(5, 5, 5), 1);
  assert.equal(passAtK(5, 0, 2), 0);

  // k <= 0 returns 1 by convention, even when no trials exist.
  // 按约定 k <= 0 返回 1，即使没有试验。
  assert.equal(passAtK(0, 0, 0), 1);
  assert.equal(passPowerK(0, 0, 0), 1);
  assert.equal(passAtK(5, 3, -2), 1);
  assert.equal(passPowerK(5, 3, -2), 1);

  // n = 0 with k > 0 cannot demonstrate any success.
  // n = 0 且 k > 0 无法证明任何成功。
  assert.equal(passAtK(0, 0, 1), 0);
  assert.equal(passPowerK(0, 0, 1), 0);

  // k > n is capped at n: sample all available trials.
  // k > n 时截断到 n：抽取全部可用试验。
  assert.equal(passAtK(5, 3, 10), 1);
  assert.equal(passAtK(5, 0, 10), 0);
  assert.equal(passPowerK(5, 3, 10), 0);
  assert.equal(passPowerK(5, 5, 10), 1);

  assert.throws(() => passAtK(-1, 0, 1), RangeError);
  assert.throws(() => passAtK(5, 6, 1), RangeError);
  assert.throws(() => passAtK(5, 3, 1.5), RangeError);
  assert.throws(() => passPowerK(5, -1, 1), RangeError);
});

test("pass@k rises with k, pass^k falls with k, and pass^k never exceeds pass@k", () => {
  for (let successes = 0; successes <= 5; successes += 1) {
    let previousAtK = 0;
    let previousPowerK = 1;
    for (let k = 1; k <= 5; k += 1) {
      const atLeastOne = passAtK(5, successes, k);
      const all = passPowerK(5, successes, k);
      assert.ok(atLeastOne >= 0 && atLeastOne <= 1);
      assert.ok(all >= 0 && all <= 1);
      assert.ok(all <= atLeastOne + 1e-12);
      assert.ok(atLeastOne >= previousAtK - 1e-12);
      assert.ok(all <= previousPowerK + 1e-12);
      previousAtK = atLeastOne;
      previousPowerK = all;
    }
  }
});

test("aggregate pass helpers weight tasks equally and accept counts or flags", () => {
  // Task 1 pass@2 = 0.9; task 2 pass@2 = 1. Mean = 0.95.
  // 任务 1 的 pass@2 = 0.9；任务 2 的 pass@2 = 1。均值为 0.95。
  const tasks = [{ n: 5, c: 3 }, { n: 5, c: 5 }];
  assert.ok(Math.abs(meanPassAtK(tasks, 2)! - 0.95) < 1e-12);
  assert.ok(Math.abs(meanPassPowerK(tasks, 2)! - 0.65) < 1e-12);

  // Alternative count spellings and raw flags describe the same tasks.
  // 其他计数写法和原始标志描述的是同样的任务。
  assert.ok(Math.abs(meanPassAtK([{ trials: 5, successes: 3 }, { total: 5, passed: 5 }], 2)! - 0.95) < 1e-12);
  assert.ok(Math.abs(meanPassAtK([
    [true, true, true, false, false],
    [true, true, true, true, true],
  ], 2)! - 0.95) < 1e-12);

  assert.equal(meanPassAtK([], 2), null);
  assert.equal(meanPassPowerK([], 2), null);
  assert.throws(() => meanPassAtK([], 1.5), RangeError);
});

test("point-biserial matches hand-computed score separation", () => {
  // Passed scores are 3 and 4; failed scores are 1 and 2.
  // Mean pass = 3.5, mean fail = 1.5, population sd = sqrt(1.25), p = 0.5.
  // r = 2 / sqrt(1.25) * 0.5 = 0.894427...
  // 通过题分数为 3 与 4，失败题为 1 与 2。通过均值 3.5，失败均值 1.5，
  // 总体标准差 sqrt(1.25)，p = 0.5，r = 2 / sqrt(1.25) * 0.5 = 0.894427...。
  const cases = [
    { passed: false, score: 1 },
    { passed: false, score: 2 },
    { passed: true, score: 3 },
    { passed: true, score: 4 },
  ];
  const result = pointBiserial(cases);
  assert.equal(result.n, 4);
  assert.ok(Math.abs(result.r! - 0.8944271909999159) < 1e-12);
  assert.equal(result.classification, "useful");
  assert.equal(pointBiserialCorrelation(cases), result.r);
  assert.equal(pointBiserial([false, false, true, true], [1, 2, 3, 4]).r, result.r);
  assert.equal(pointBiserialCorrelation([false, false, true, true], [1, 2, 3, 4]), result.r);
});

test("point-biserial reaches +/-1 for perfectly separated groups and 0 at equal means", () => {
  const positive = pointBiserial([false, false, true, true], [0, 0, 10, 10]);
  assert.equal(positive.r, 1);
  assert.equal(positive.classification, "useful");
  const negative = pointBiserial([true, true, false, false], [0, 0, 10, 10]);
  assert.equal(negative.r, -1);
  assert.equal(negative.classification, "no discrimination");

  // Both groups have mean 2.5, so there is no score separation.
  // 两组均值都为 2.5，因此分数没有分离。
  const flat = pointBiserial([true, false, false, true], [1, 2, 3, 4]);
  assert.ok(Math.abs(flat.r!) < 1e-15);
  assert.equal(flat.classification, "no discrimination");
});

test("point-biserial classification uses documented 0.10 and 0.20 thresholds", () => {
  assert.equal(classifyPointBiserial(null), null);
  assert.equal(classifyPointBiserial(0.0999), "no discrimination");
  assert.equal(classifyPointBiserial(0.1), "marginal");
  assert.equal(classifyPointBiserial(0.1999), "marginal");
  assert.equal(classifyPointBiserial(0.2), "useful");
  assert.equal(classifyPointBiserial(-0.5), "no discrimination");
  assert.equal(classifyPointBiserial(1), "useful");
});

test("point-biserial returns null for zero variance, one class, and empty input", () => {
  assert.deepEqual(pointBiserial([]), { r: null, classification: null, n: 0 });
  assert.deepEqual(pointBiserial([], []), { r: null, classification: null, n: 0 });
  assert.deepEqual(
    pointBiserial([{ passed: true, score: 1 }, { passed: true, score: 2 }]),
    { r: null, classification: null, n: 2 },
  );
  assert.deepEqual(
    pointBiserial([{ passed: false, score: 1 }, { passed: false, score: 2 }]),
    { r: null, classification: null, n: 2 },
  );
  assert.deepEqual(
    pointBiserial([{ passed: false, score: 5 }, { passed: true, score: 5 }]),
    { r: null, classification: null, n: 2 },
  );
  assert.deepEqual(
    pointBiserial([{ pass: true, score: 5 }]),
    { r: null, classification: null, n: 1 },
  );
});

test("point-biserial is bounded and flips sign when pass and fail swap", () => {
  const scores = [1, 2, 3, 4];
  for (let mask = 0; mask < 16; mask += 1) {
    const flags = scores.map((_, index) => (mask & (1 << index)) !== 0);
    const inverted = flags.map((flag) => !flag);
    const forward = pointBiserial(flags, scores);
    const reverse = pointBiserial(inverted, scores);
    assert.equal(forward.n, 4);
    if (forward.r === null) {
      assert.equal(reverse.r, null);
      continue;
    }
    assert.ok(forward.r >= -1 && forward.r <= 1);
    assert.ok(Math.abs(forward.r + reverse.r!) < 1e-12);
  }
});

test("point-biserial rejects malformed cases and mismatched score arrays", () => {
  assert.throws(() => pointBiserial([true, false], [1]), RangeError);
  assert.throws(() => pointBiserial([{ passed: true, score: Number.NaN }]), RangeError);
  assert.throws(() => pointBiserial([{ passed: true, score: 1 }, { passed: "yes", score: 2 }] as never), TypeError);
});
