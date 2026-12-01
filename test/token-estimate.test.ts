import assert from "node:assert/strict";
import test from "node:test";

import { BOOTSTRAP_CHARS_PER_TOKEN, TokenCalibrator } from "../src/agent/token-estimate.ts";

test("a calibrator takes a starting ratio only when it is positive", () => {
  // A ratio of zero would divide by zero on the first estimate.
  // 零比例会在第一次估算时除以零。
  assert.equal(new TokenCalibrator({ charsPerToken: 0 }).charsPerToken, BOOTSTRAP_CHARS_PER_TOKEN);
  assert.equal(new TokenCalibrator({ charsPerToken: -2 }).charsPerToken, BOOTSTRAP_CHARS_PER_TOKEN);
  assert.equal(new TokenCalibrator({ charsPerToken: 2 }).charsPerToken, 2);
});

test("the smoothing weight is kept inside (0, 1]: zero would never learn, one replaces the ratio", () => {
  // Outside that range the default weight is used instead.
  // 超出这个范围时改用默认权重。
  const learned = (smoothing: number): number => {
    const calibrator = new TokenCalibrator({ smoothing });
    calibrator.observe(400, 200);
    const first = calibrator.charsPerToken;
    calibrator.observe(400, 100);
    assert.equal(first, 2);
    return calibrator.charsPerToken;
  };
  for (const smoothing of [0, -1, 1.5]) {
    const ratio = learned(smoothing);
    assert.ok(ratio > 2 && ratio < 4, `smoothing ${smoothing} must fall back to the default weight, got a ratio of ${ratio}`);
  }
  // A weight of one takes each new report whole.
  // 权重为一时，每份新报告都被完整采用。
  assert.equal(learned(1), 4);
});

test("a report the calibrator cannot use is ignored instead of corrupting the ratio", () => {
  const guarded = new TokenCalibrator();
  for (const [characters, promptTokens] of [[400, Number.NaN], [400, 0], [400, -5], [0, 100], [400, 1], [400, 1_000], [400, undefined]] as const) {
    guarded.observe(characters, promptTokens);
  }
  assert.equal(guarded.samples, 0);
  assert.equal(guarded.charsPerToken, BOOTSTRAP_CHARS_PER_TOKEN);

  // Both ends of the plausible band are plausible.
  // 可信区间的两端都是可信的。
  const lowest = new TokenCalibrator();
  lowest.observe(400, 400);
  assert.equal(lowest.charsPerToken, 1);
  const highest = new TokenCalibrator();
  highest.observe(1_200, 100);
  assert.equal(highest.charsPerToken, 12);
});
