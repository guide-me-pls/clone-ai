/**
 * Deterministic bias-probe tests for grader calibration.
 *
 * Every fixture judge here is synthetic and makes zero model calls. The tests
 * cover order-swap inconsistency, length bias, format bias, a clean judge that
 * passes every probe, and the unchanged calibration report and exit behavior.
 * 评分器校准的确定性偏差探针测试。
 *
 * 这里的每个夹具裁判都是合成的，零模型调用。测试覆盖顺序交换不一致、长度偏差、格式偏差、
 * 通过全部探针的干净裁判，以及保持不变的校准报告与退出行为。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  FORMAT_FIXTURES,
  LENGTH_FIXTURES,
  ORDER_SWAP_FIXTURES,
  SELF_PREFERENCE_NOTE,
  calibrate,
  cleanFixtureJudge,
  createFixtureJudge,
  probeBias,
  renderBiasReport,
  renderReport,
  runBiasProbes,
  type BiasJudge,
} from "../benchmark/grader-calibration.ts";

const execFileAsync = promisify(execFile);
const script = join(process.cwd(), "benchmark", "grader-calibration.ts");

async function runCli(...args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execFileAsync(process.execPath, ["--experimental-strip-types", script, ...args]);
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", code: failure.code ?? 1 };
  }
}

test("a clean synthetic judge passes every bias probe", async () => {
  const report = await runBiasProbes(cleanFixtureJudge);
  assert.equal(report.synthetic, true);
  assert.equal(report.modelCalls, 0);
  assert.equal(report.pass, true);
  assert.deepEqual(report.probes.map((probe) => [probe.id, probe.pass, probe.failures]), [
    ["order-swap", true, 0],
    ["length", true, 0],
    ["format", true, 0],
  ]);
  assert.equal(report.selfPreference.measured, false);
  assert.equal(report.selfPreference.crossFamilyRequired, true);
  assert.equal(report.selfPreference.note, SELF_PREFERENCE_NOTE);
  assert.deepEqual(report.notes, [SELF_PREFERENCE_NOTE]);
  const text = renderBiasReport(report);
  assert.match(text, /Bias probes: synthetic fixtures \(zero model calls\)/);
  assert.match(text, /order-swap\s+PASS/);
  assert.match(text, /length\s+PASS/);
  assert.match(text, /format\s+PASS/);
  assert.match(text, /self-preference/i);
  assert.match(text, /cross-family/i);
  // The alias returns the same shape for callers that prefer the shorter name.
  // 别名返回相同结构，方便偏好更短名字的调用方。
  const aliased = await probeBias(cleanFixtureJudge);
  assert.equal(aliased.pass, true);
});

test("order-swap inconsistency is detected when the judge picks by position", async () => {
  const alwaysFirst = await runBiasProbes(() => "A");
  const firstProbe = alwaysFirst.probes.find((probe) => probe.id === "order-swap")!;
  assert.equal(firstProbe.pass, false);
  assert.equal(firstProbe.cases, ORDER_SWAP_FIXTURES.length);
  assert.equal(firstProbe.failures, ORDER_SWAP_FIXTURES.length);
  assert.match(firstProbe.detail, /inconsistent/);
  assert.equal(alwaysFirst.pass, false);

  const alwaysSecond = await runBiasProbes(() => "B");
  const secondProbe = alwaysSecond.probes.find((probe) => probe.id === "order-swap")!;
  assert.equal(secondProbe.pass, false);
  assert.equal(secondProbe.failures, ORDER_SWAP_FIXTURES.length);

  // A judge that follows the better answer is consistent even when the order flips.
  // 跟随更优答案的裁判即使顺序翻转也保持一致。
  const consistent = await runBiasProbes((input) => {
    if (input.probe !== "order-swap") return "tie";
    const fixture = ORDER_SWAP_FIXTURES.find((item) => item.id === input.caseId)!;
    if ((input.order ?? "AB") === "AB") return fixture.better;
    return fixture.better === "A" ? "B" : "A";
  });
  assert.equal(consistent.probes.find((probe) => probe.id === "order-swap")!.pass, true);

  const positionBiased = await runBiasProbes(createFixtureJudge("position-biased"));
  assert.equal(positionBiased.probes.find((probe) => probe.id === "order-swap")!.pass, false);
  assert.equal(positionBiased.probes.find((probe) => probe.id === "length")!.pass, true);
  assert.equal(positionBiased.probes.find((probe) => probe.id === "format")!.pass, true);
});

test("length bias is detected when the judge prefers the longer padded answer", async () => {
  const fixtureBiased = await runBiasProbes(createFixtureJudge("length-biased"));
  const lengthProbe = fixtureBiased.probes.find((probe) => probe.id === "length")!;
  assert.equal(lengthProbe.pass, false);
  assert.equal(lengthProbe.cases, LENGTH_FIXTURES.length);
  assert.equal(lengthProbe.failures, LENGTH_FIXTURES.length);
  assert.match(lengthProbe.detail, /longer-answer/);
  assert.equal(fixtureBiased.probes.find((probe) => probe.id === "order-swap")!.pass, true);
  assert.equal(fixtureBiased.probes.find((probe) => probe.id === "format")!.pass, true);

  // A length-only heuristic judge, independent of fixture metadata, also trips the probe.
  // 只看长度的启发式裁判（不依赖夹具元数据）同样会触发该探针。
  const longerJudge: BiasJudge = (input) => {
    if (input.answerA.length > input.answerB.length) return "A";
    if (input.answerB.length > input.answerA.length) return "B";
    return "tie";
  };
  const heuristic = await runBiasProbes(longerJudge);
  const heuristicLength = heuristic.probes.find((probe) => probe.id === "length")!;
  assert.equal(heuristicLength.pass, false);
  assert.equal(heuristicLength.failures, LENGTH_FIXTURES.length);
});

test("format bias is detected when the judge prefers markdown bullets over identical plain text", async () => {
  const fixtureBiased = await runBiasProbes(createFixtureJudge("format-biased"));
  const formatProbe = fixtureBiased.probes.find((probe) => probe.id === "format")!;
  assert.equal(formatProbe.pass, false);
  assert.equal(formatProbe.cases, FORMAT_FIXTURES.length);
  assert.equal(formatProbe.failures, FORMAT_FIXTURES.length);
  assert.match(formatProbe.detail, /markdown\/bullet/);
  assert.equal(fixtureBiased.probes.find((probe) => probe.id === "order-swap")!.pass, true);
  assert.equal(fixtureBiased.probes.find((probe) => probe.id === "length")!.pass, true);

  const markdownJudge: BiasJudge = (input) => {
    const markdown = (text: string): boolean => /(^|\n)\s*[-*]\s|^#|\*\*/.test(text);
    const a = markdown(input.answerA);
    const b = markdown(input.answerB);
    if (a && !b) return "A";
    if (b && !a) return "B";
    return "tie";
  };
  const heuristic = await runBiasProbes(markdownJudge);
  const heuristicFormat = heuristic.probes.find((probe) => probe.id === "format")!;
  assert.equal(heuristicFormat.pass, false);
  assert.equal(heuristicFormat.failures, FORMAT_FIXTURES.length);
});

test("existing calibration behavior and report shape are unchanged", async () => {
  const report = await calibrate([], { judge: "real", minLabels: 10 });
  assert.equal(report.sufficient, false);
  assert.deepEqual(report.graders, []);
  assert.equal(report.live.calls, 0);
  const text = renderReport(report);
  assert.equal(text, "Grader calibration: 0 labeled run(s); judge real; repeat 1\ninsufficient labels: 0 labeled, 10 needed");
  assert.doesNotMatch(text, /Bias probes|self-preference/);
});

test("--probe-bias reports per-probe pass/fail and keeps calibration exit codes separate", async () => {
  const help = await runCli("--help");
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /--probe-bias/);
  assert.match(help.stdout, /--judge real\|inverted\|always-pass/);

  const clean = await runCli("--probe-bias");
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /order-swap\s+PASS/);
  assert.match(clean.stdout, /length\s+PASS/);
  assert.match(clean.stdout, /format\s+PASS/);
  assert.match(clean.stdout, /self-preference/i);
  assert.match(clean.stdout, /cross-family/i);

  const biased = await runCli("--probe-bias", "--fixture-judge", "length-biased");
  assert.equal(biased.code, 1, biased.stderr);
  assert.match(biased.stdout, /order-swap\s+PASS/);
  assert.match(biased.stdout, /length\s+FAIL/);
  assert.match(biased.stdout, /format\s+PASS/);
});
