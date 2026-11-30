/**
 * The agreement statistics must return the textbook answers before any report
 * is built on them. Each case pins a number from the calibration spec.
 * 一致性统计在支撑任何报告之前必须给出教科书式的答案。每个用例固定校准规范里的一个数字。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  TRUST_MIN_LABELS,
  confusion,
  falsePassUpperBound,
  kappa,
  kappaBootstrap,
  recall,
  scoreGrader,
  seededRandom,
  smallestNForBound,
  trustRule,
  wilson,
  type GraderPair,
} from "../src/eval/agreement.ts";

function pair(runId: string, owner: "pass" | "fail", grader: "pass" | "fail"): GraderPair {
  return { runId, owner, grader };
}

test("Wilson lower bounds match the known answers", () => {
  assert.equal(wilson(38, 38)!.lower.toFixed(4), "0.9082");
  assert.equal(wilson(35, 38)!.lower.toFixed(3), "0.792");
});

test("Wilson is null with no trials and stays inside [0, 1]", () => {
  assert.equal(wilson(0, 0), null);
  const all = wilson(5, 5)!;
  assert.ok(all.lower > 0 && all.lower < 1);
  assert.equal(all.upper, 1);
  const none = wilson(0, 5)!;
  assert.equal(none.lower, 0);
  assert.ok(none.upper < 1);
});

test("kappa is 1 for identical raters and -1 for inverted balanced raters", () => {
  const identical = [pair("a", "pass", "pass"), pair("b", "pass", "pass"), pair("c", "fail", "fail"), pair("d", "fail", "fail")];
  assert.equal(kappa(identical), 1);
  const inverted = [pair("a", "pass", "fail"), pair("b", "pass", "fail"), pair("c", "fail", "pass"), pair("d", "fail", "pass")];
  assert.equal(kappa(inverted), -1);
});

test("kappa is null when only one owner verdict is present", () => {
  assert.equal(kappa([pair("a", "pass", "pass"), pair("b", "pass", "pass")]), null);
  assert.equal(kappa([]), null);
});

test("kappa corrects for chance: a balanced random grader scores near 0", () => {
  const random = seededRandom(7);
  const pairs: GraderPair[] = [];
  for (let index = 0; index < 4000; index += 1) {
    const owner: "pass" | "fail" = index % 2 === 0 ? "pass" : "fail";
    pairs.push(pair(String(index), owner, random() < 0.5 ? "pass" : "fail"));
  }
  assert.ok(Math.abs(kappa(pairs)!) < 0.05, `kappa ${kappa(pairs)}`);
});

test("the bootstrap interval is reproducible from its seed and brackets the estimate", () => {
  const pairs: GraderPair[] = [];
  const random = seededRandom(99);
  for (let index = 0; index < 60; index += 1) {
    const owner: "pass" | "fail" = index % 2 === 0 ? "pass" : "fail";
    // A decent but imperfect grader: right 85 percent of the time.
    // 一个不错但不完美的评分器：85% 的时候正确。
    pairs.push(pair(String(index), owner, random() < 0.85 ? owner : owner === "pass" ? "fail" : "pass"));
  }
  const first = kappaBootstrap(pairs, { seed: 42, resamples: 500 });
  const second = kappaBootstrap(pairs, { seed: 42, resamples: 500 });
  assert.deepEqual(first, second);
  assert.ok(first.interval !== null);
  assert.ok(first.interval.lower <= first.estimate! && first.estimate! <= first.interval.upper);
  assert.ok(first.interval.lower < first.interval.upper);
  assert.equal(first.defined, 500);
});

test("the bootstrap drops degenerate resamples instead of counting them as zero", () => {
  // Four identical pairs: most resamples are all-pass, which has no kappa.
  // 四对相同的配对：多数重采样全是通过，没有 kappa。
  const pairs = [pair("a", "pass", "pass"), pair("b", "pass", "pass"), pair("c", "fail", "fail"), pair("d", "pass", "pass")];
  const result = kappaBootstrap(pairs, { seed: 3, resamples: 1000 });
  assert.ok(result.defined < 1000);
  assert.equal(result.interval!.lower, 1);
});

test("zero false passes in 59 chances bounds the rate at 5 percent, and 58 does not", () => {
  assert.equal(smallestNForBound(0.05), 59);
  assert.equal(TRUST_MIN_LABELS, 59);
  assert.ok(falsePassUpperBound(59)! <= 0.05);
  assert.ok(falsePassUpperBound(58)! > 0.05);
  assert.equal(falsePassUpperBound(0), null);
});

test("the seeded generator is the same stream for the same seed", () => {
  const a = seededRandom(123);
  const b = seededRandom(123);
  for (let index = 0; index < 5; index += 1) assert.equal(a(), b());
});

test("the confusion matrix puts the dangerous cell where the name says", () => {
  const matrix = confusion([
    pair("a", "pass", "pass"), pair("b", "pass", "fail"), pair("c", "fail", "pass"), pair("d", "fail", "fail"), pair("e", "fail", "pass"),
  ]);
  assert.deepEqual(matrix, { ownerPassGraderPass: 1, ownerPassGraderFail: 1, ownerFailGraderPass: 2, ownerFailGraderFail: 1 });
});

test("per-class recall counts only that class", () => {
  const pairs = [pair("a", "pass", "pass"), pair("b", "pass", "fail"), pair("c", "fail", "fail"), pair("d", "fail", "fail")];
  assert.equal(recall(pairs, "pass"), 0.5);
  assert.equal(recall(pairs, "fail"), 1);
  assert.equal(recall([pair("x", "pass", "pass")], "fail"), null);
});

test("the trust rule names every failed condition and trusts only a clean, large, agreeing set", () => {
  const clean: GraderPair[] = [];
  for (let index = 0; index < 59; index += 1) {
    const owner: "pass" | "fail" = index < 30 ? "pass" : "fail";
    clean.push(pair(String(index), owner, owner));
  }
  const trusted = trustRule(scoreGrader(clean, { seed: 1 }));
  assert.equal(trusted.verdict, "TRUSTED");
  assert.deepEqual(trusted.failed, []);

  // A balanced subset of thirty: fifteen pass, fifteen fail, so kappa stays defined.
  // 三十条平衡的子集：十五条通过、十五条失败，kappa 仍有定义。
  const thirty = [...clean.slice(0, 15), ...clean.slice(30, 45)];
  const small = trustRule(scoreGrader(thirty, { seed: 1 }), { minLabels: 59, minKappa: 0.7 });
  assert.equal(small.verdict, "ADVISORY");
  assert.deepEqual(small.failed, ["30 labeled runs is fewer than 59"]);

  const oneFalsePass = clean.map((item, index) => (index === 40 ? { ...item, grader: "pass" as const } : item));
  const leaky = trustRule(scoreGrader(oneFalsePass, { seed: 1 }));
  assert.equal(leaky.verdict, "ADVISORY");
  assert.deepEqual(leaky.failed, ["1 false pass observed (zero required)"]);

  // Flip half of the owner's passes (and no fails): the grader stays safe — zero false passes — but kappa drops.
  // 只翻转一半所有者通过的 Run（不碰失败的）：评分器仍然安全——零误放行——但 kappa 下降。
  const weak = trustRule(scoreGrader(clean.map((item, index) => (item.owner === "pass" && index % 2 === 1 ? { ...item, grader: "fail" as const } : item)), { seed: 1 }));
  assert.equal(weak.verdict, "ADVISORY");
  assert.deepEqual(weak.failed.length, 1);
  assert.match(weak.failed[0]!, /^kappa -?\d+\.\d+ is below 0\.7$/);

  const inverted = clean.map((item) => ({ ...item, grader: item.owner === "pass" ? "fail" as const : "pass" as const }));
  const untrusted = trustRule(scoreGrader(inverted, { seed: 1 }));
  assert.equal(untrusted.verdict, "UNTRUSTED");
  assert.match(untrusted.failed[0]!, /at or below chance/);

  const oneSided = trustRule(scoreGrader(clean.filter((item) => item.owner === "pass"), { seed: 1 }));
  assert.equal(oneSided.verdict, "ADVISORY");
  assert.ok(oneSided.failed.some((line) => /kappa is undefined/.test(line)));
});

test("scoreGrader exposes every disagreement and the exact bound when the set is clean", () => {
  const pairs = [pair("a", "pass", "pass"), pair("b", "pass", "fail"), pair("c", "fail", "fail"), pair("d", "fail", "fail")];
  const score = scoreGrader(pairs, { seed: 1 });
  assert.equal(score.n, 4);
  assert.equal(score.agree, 3);
  assert.equal(score.agreement, 0.75);
  assert.equal(score.falsePasses, 0);
  assert.equal(score.falseFails, 1);
  assert.equal(score.falsePassTrials, 2);
  assert.ok(score.falsePassUpperBound !== null && score.falsePassUpperBound > 0.2);
  assert.deepEqual(score.disagreements.map((item) => item.runId), ["b"]);

  const leaky = scoreGrader([pair("a", "fail", "pass"), pair("b", "pass", "pass")], { seed: 1 });
  assert.equal(leaky.falsePasses, 1);
  assert.equal(leaky.falsePassUpperBound, null);
});
