import assert from "node:assert/strict";
import test from "node:test";

import {
  Z_95,
  bootstrapSetRate,
  createPrng,
  decide,
  groupPassFlags,
  median,
  pairedBootstrap,
  percentile,
  perTaskRates,
  quantile,
  wilson,
} from "../benchmark/stats.ts";

test("median handles odd, even and empty samples", () => {
  assert.equal(median([]), null);
  assert.equal(median([7]), 7);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("percentile uses the nearest observed rank", () => {
  assert.equal(percentile([], 90), null);
  assert.equal(percentile([5], 90), 5);
  const samples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(samples, 50), 5);
  assert.equal(percentile(samples, 90), 9);
  assert.equal(percentile(samples, 100), 10);
  assert.equal(percentile(samples, 0), 1);
});

test("quantile interpolates linearly (type 7) and clamps", () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
  assert.equal(quantile([4, 1, 3, 2], 0.5), 2.5);
  assert.equal(quantile([3, 1, 2], 0.75), 2.5);
  assert.equal(quantile([1, 2], 1), 2);
  assert.equal(quantile([1, 2], 5), 2);
  assert.equal(quantile([1, 2], -1), 1);
});

test("wilson interval: known answers at the edges and in the middle", () => {
  // 5 of 5 passed: about 57 to 100 percent, the figure the trade-off quotes.
  // 5 of 5 通过：约 57% 到 100%，即取舍条目引用的数字。
  const perfect = wilson(5, 5);
  assert.equal(perfect.rate, 1);
  assert.ok(Math.abs(perfect.low - 0.5655175352168251) < 1e-12, `low ${perfect.low}`);
  assert.equal(perfect.high, 1);

  const none = wilson(0, 10);
  assert.equal(none.low, 0);
  assert.ok(Math.abs(none.high - 0.2775327998628892) < 1e-12, `high ${none.high}`);

  const nine = wilson(9, 10);
  assert.ok(Math.abs(nine.low - 0.5958499732047615) < 1e-12);
  assert.ok(Math.abs(nine.high - 0.9821237869049271) < 1e-12);

  // Textbook values with other z: wilson(1, 1, z=1) is [0.5, 1] and
  // wilson(3, 10, z=2) is [0.1056, 0.6087].
  // 其他 z 的教科书值：wilson(1, 1, z=1) 为 [0.5, 1]，wilson(3, 10, z=2) 为
  // [0.1056, 0.6087]。
  assert.deepEqual(wilson(1, 1, 1), { k: 1, n: 1, rate: 1, low: 0.5, high: 1, z: 1 });
  assert.ok(Math.abs(wilson(3, 10, 2).low - 0.10561690197629986) < 1e-12);
  assert.ok(Math.abs(wilson(3, 10, 2).high - 0.6086688123094144) < 1e-12);
  assert.equal(Z_95, 1.959963984540054);

  // No sample excludes nothing; the interval stays inside [0, 1]; and the
  // interval is symmetric under swapping passes and failures.
  // 没有样本时不排除任何东西；区间保持在 [0, 1] 内；交换通过数与失败数时区间对称。
  assert.deepEqual(wilson(0, 0), { k: 0, n: 0, rate: 0, low: 0, high: 1, z: Z_95 });
  for (let k = 0; k <= 12; k += 1) {
    const interval = wilson(k, 12);
    assert.ok(interval.low >= 0 && interval.high <= 1 && interval.low <= interval.rate && interval.high >= interval.rate);
    const mirrored = wilson(12 - k, 12);
    assert.ok(Math.abs(interval.low - (1 - mirrored.high)) < 1e-12);
    assert.ok(Math.abs(interval.high - (1 - mirrored.low)) < 1e-12);
  }
});

test("the seeded generator reproduces the reference mulberry32 sequence", () => {
  const random = createPrng(0);
  assert.deepEqual(
    [random(), random(), random(), random(), random()],
    [0.26642920868471265, 0.0003297457005828619, 0.2232720274478197, 0.1462021479383111, 0.46732782293111086],
  );
  const other = createPrng(7);
  assert.deepEqual([other(), other(), other()], [0.011704753153026104, 0.06195825757458806, 0.97690763277933]);
  const first = createPrng(42);
  const second = createPrng(42);
  assert.deepEqual([first(), first()], [second(), second()], "two generators with one seed draw the same sequence");
  const values = Array.from({ length: 1000 }, createPrng(3));
  assert.ok(values.every((value) => value >= 0 && value < 1));
  assert.ok(Math.abs(values.reduce((sum, value) => sum + value, 0) / values.length - 0.5) < 0.05, "the draws are uniform");
});

const threeTasks = [
  [true, true, true, true, false],
  [true, false, true, false, false],
  [true, true, true, true, true],
];

test("bootstrap over tasks and samples: degenerate when uniform, seeded otherwise", () => {
  assert.deepEqual(bootstrapSetRate([[true, true], [true, true]]), { low: 1, high: 1, samples: 2000, seed: 20261130 });
  assert.deepEqual(bootstrapSetRate([[false], [false, false]]), { low: 0, high: 0, samples: 2000, seed: 20261130 });
  assert.deepEqual(bootstrapSetRate([]), { low: 0, high: 1, samples: 2000, seed: 20261130 });
  assert.deepEqual(bootstrapSetRate([[], []]), { low: 0, high: 1, samples: 2000, seed: 20261130 });

  const pinned = bootstrapSetRate(threeTasks, { samples: 500, seed: 20261130 });
  assert.equal(pinned.samples, 500);
  assert.equal(pinned.seed, 20261130);
  assert.ok(Math.abs(pinned.low - 0.365) < 1e-12, `low ${pinned.low}`);
  assert.equal(pinned.high, 1);
  assert.deepEqual(bootstrapSetRate(threeTasks, { samples: 500, seed: 20261130 }), pinned, "the same seed draws the same interval");
  assert.equal(bootstrapSetRate(threeTasks, { samples: 500, seed: 7 }).low, 0.4, "another seed draws another interval");
  assert.ok(Math.abs(bootstrapSetRate([[true, false], [true, true, true]], { samples: 400, seed: 11 }).low - 0.25) < 1e-12);

  // A wide task set lands near its point estimate: the interval covers it and
  // is narrower than the Wilson interval of the pooled samples.
  // 较宽的任务集落在其点估计附近：区间覆盖点估计，且窄于合并样本的 Wilson 区间。
  const wide = Array.from({ length: 40 }, () => [true, true, true, false]);
  const interval = bootstrapSetRate(wide, { samples: 2000, seed: 1 });
  assert.ok(interval.low <= 0.75 && interval.high >= 0.75, `${interval.low}..${interval.high}`);
  assert.ok(interval.high - interval.low < wilson(120, 160).high - wilson(120, 160).low);
});

test("paired bootstrap: identical rates give zero, one task gives its difference, several tasks straddle", () => {
  assert.deepEqual(pairedBootstrap([0.8, 0.6, 1], [0.8, 0.6, 1]), { difference: 0, low: 0, high: 0, samples: 2000, seed: 20261130, tasks: 3, confidence: 0.95 });
  assert.deepEqual(pairedBootstrap([0.5], [0.9]), { difference: -0.4, low: -0.4, high: -0.4, samples: 2000, seed: 20261130, tasks: 1, confidence: 0.95 });
  const pinned = pairedBootstrap([0.5, 0.6, 1.0, 0.7], [0.9, 0.6, 1.0, 0.7], { samples: 500, seed: 3 });
  assert.equal(pinned.tasks, 4);
  assert.ok(Math.abs(pinned.difference - -0.1) < 1e-12);
  assert.ok(Math.abs(pinned.low - -0.3) < 1e-12);
  assert.equal(pinned.high, 0, "with four tasks a single regressing task reaches zero at most: a signal, not a decision");
  assert.deepEqual(pairedBootstrap([], []), { difference: 0, low: 0, high: 0, samples: 2000, seed: 20261130, tasks: 0, confidence: 0.95 });
  assert.throws(() => pairedBootstrap([0.5, 0.5], [0.9]), /needs one rate per task on both sides; got 2 and 1/);
});

test("decide: the four outcomes and the rule that an endpoint at zero is not a change", () => {
  const records = (taskId: string, passed: number, failed: number) => Array.from({ length: passed + failed }, (_, index) => ({ taskId, passed: index < passed }));
  const none = decide({ records: records("a", 1, 2) }, undefined, { samples: 100 });
  assert.equal(none.decision, "NO_BASELINE");
  // One task with one pass in three: all-pass draws happen 1 in 27 times, so
  // the 97.5 percentile of the replicates is 1 and the interval is the whole
  // range. That width is the finding, not an error.
  // 一个任务三次中通过一次：三次全通过的抽样概率是 1/27，因此重复的 97.5 百分位是 1，
  // 区间就是整个范围。这个宽度本身就是结论，不是错误。
  assert.deepEqual(none.interval, { low: 0, high: 1, samples: 100, seed: 20261130 });

  const regression = decide({ records: records("a", 5, 5) }, { records: records("a", 9, 1) });
  assert.equal(regression.decision, "REGRESSION");
  assert.equal(regression.paired!.difference, -0.4);
  assert.deepEqual([regression.paired!.low, regression.paired!.high], [-0.4, -0.4]);

  const improvement = decide({ records: records("a", 9, 1) }, { records: records("a", 5, 5) });
  assert.equal(improvement.decision, "IMPROVEMENT");
  assert.deepEqual([improvement.paired!.low, improvement.paired!.high], [0.4, 0.4]);

  const straddling = decide({ records: records("a", 5, 5) }, { records: records("a", 5, 5) });
  assert.equal(straddling.decision, "NO_CHANGE");

  // One regressing task among four (5 of 10 against 9 of 10, the others
  // equal): the interval's upper end is exactly 0, which straddles rather
  // than lies below. A single task is a signal, not a decision.
  // 四个任务中一个回退（5/10 对 9/10，其余相同）：区间上端恰为 0，属于跨越而不是完全在
  // 下。单个任务是信号，不是判定。
  const tenEach = (rates: readonly number[]) => rates.flatMap((rate, index) =>
    Array.from({ length: 10 }, (_, sample) => ({ taskId: `t${index}`, passed: sample < Math.round(rate * 10) })));
  const signal = decide({ records: tenEach([0.5, 0.6, 1.0, 0.7]) }, { records: tenEach([0.9, 0.6, 1.0, 0.7]) }, { samples: 500, seed: 3 });
  assert.equal(signal.decision, "NO_CHANGE");
  assert.equal(signal.paired!.high, 0);
  assert.ok(Math.abs(signal.paired!.difference - -0.1) < 1e-12);
  assert.ok(Math.abs(signal.paired!.low - -0.3) < 1e-12);
});

test("decide pairs tasks by id rather than by record order and refuses different task sets", () => {
  const aPass = Array.from({ length: 10 }, () => ({ taskId: "a", passed: true }));
  const aFail = Array.from({ length: 10 }, () => ({ taskId: "a", passed: false }));
  const bPass = Array.from({ length: 10 }, () => ({ taskId: "b", passed: true }));
  const bFail = Array.from({ length: 10 }, () => ({ taskId: "b", passed: false }));
  const reordered = decide(
    { records: [...bPass, ...aFail] },
    { records: [...aPass, ...bFail] },
    { samples: 200, seed: 1 },
  );
  const ordered = decide(
    { records: [...aFail, ...bPass] },
    { records: [...aPass, ...bFail] },
    { samples: 200, seed: 1 },
  );
  assert.deepEqual(reordered, ordered);
  assert.equal(reordered.decision, "NO_CHANGE");
  assert.equal(reordered.paired?.difference, 0);
  assert.ok((reordered.paired?.low ?? 0) < 0 && (reordered.paired?.high ?? 0) > 0, "a real conflict widens the interval");
  assert.throws(
    () => decide({ records: [{ taskId: "a", passed: true }] }, { records: [{ taskId: "b", passed: true }] }),
    /same task ids on both sides/,
  );
});

test("per-task grouping keeps first-seen order across interleaved records", () => {
  const records = [
    { taskId: "b", passed: true },
    { taskId: "a", passed: false },
    { taskId: "b", passed: false },
    { taskId: "a", passed: true },
    { taskId: "a", passed: true },
  ];
  assert.deepEqual(groupPassFlags(records), [[true, false], [false, true, true]]);
  assert.deepEqual(perTaskRates(records), [0.5, 2 / 3]);
});
