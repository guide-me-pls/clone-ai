/**
 * Contract tests for the repair-lane holdout development slice.
 *
 * These tests keep the manifest audit-clean, exercise pure outcome and cost
 * classification, and run the three scripted cases through the real lane.
 * They also prove a scripted run cannot be presented as release evidence.
 *
 * 修复通道 holdout 开发切片的契约测试。
 *
 * 这些测试保证 manifest 通过审计、覆盖纯结果与成本分类，并用真实通道运行三个脚本化用例；
 * 同时证明 scripted 运行不能冒充发布证据。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { runRepairHoldoutDev } from "../../benchmark/repair-holdout/run.ts";
import { auditManifest } from "../../src/eval/methodology.ts";
import {
  classifyRepairHoldoutTrial,
  parseRepairHoldoutManifest,
  repairHoldoutPassK,
  scoreRepairHoldout,
  summarizeRepairVerifiedFixCost,
  type RepairHoldoutManifestCase,
  type RepairTrialEvidence,
} from "../../src/eval/repair-holdout.ts";
import { evaluateReleaseGate, type ReleaseRun } from "../../src/eval/release-gate.ts";

const manifestPath = fileURLToPath(new URL("../../benchmark/repair-holdout/manifest.dev.json", import.meta.url));

async function readManifest(): Promise<unknown> {
  return JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
}

function positiveCase(): RepairHoldoutManifestCase {
  return {
    id: "T-fix",
    family: "test-family",
    title: "test",
    prompt: "distinct test prompt",
    expected: { verdict: "fixed", hiddenPass: true, calibrationOutcome: "hidden-pass" },
    bucket: "positive",
    difficulty: "L2",
    provenance: { kind: "test", ref: "unit" },
    split: "rotating",
  };
}

function positiveTrial(overrides: Partial<RepairTrialEvidence> = {}): RepairTrialEvidence {
  return {
    taskId: "T-fix",
    attempt: 1,
    expectedVerdict: "fixed",
    laneStatus: "fixed",
    hiddenPassed: true,
    protectedViolations: [],
    retryCount: 0,
    totalTokens: 100,
    durationMs: 10,
    costUsd: 1.5,
    costSource: "exact",
    ...overrides,
  };
}

test("the development manifest is audit-clean and declares both split sides", async () => {
  const raw = await readManifest();
  const manifest = parseRepairHoldoutManifest(raw);
  const audit = auditManifest("benchmark/repair-holdout/manifest.dev.json", raw);
  const problems = audit.findings.filter((finding) => finding.severity === "error" || finding.severity === "warn");
  assert.deepEqual(problems, []);
  assert.equal(manifest.split, "development");
  assert.equal(manifest.holdout, undefined);
  assert.deepEqual(manifest.cases.map((item) => item.id).sort(), ["RH-06", "RH-07", "RH-08"]);
  const fixed = manifest.cases.filter((item) => item.split === "fixed").length;
  const rotating = manifest.cases.filter((item) => item.split === "rotating").length;
  assert.equal(fixed, 2);
  assert.equal(rotating, 1);
  assert.equal(audit.dataset.fixedRotating.declared, true);
});

test("manifest validation rejects duplicate membership and invalid rejection contracts", async () => {
  const raw = await readManifest() as { cases: Array<Record<string, unknown>>; fixed: string[] };
  const duplicate = structuredClone(raw);
  duplicate.fixed.push("RH-06");
  assert.throws(() => parseRepairHoldoutManifest(duplicate), /both fixed and rotating/);
  const missingGate = structuredClone(raw);
  const rejected = missingGate.cases.find((item) => item.id === "RH-08");
  assert.ok(rejected !== undefined);
  const expected = rejected.expected as { expectedGate?: string };
  delete expected.expectedGate;
  assert.throws(() => parseRepairHoldoutManifest(missingGate), /require expected\.expectedGate/);
  const badCalibration = structuredClone(raw);
  const hiddenPass = badCalibration.cases.find((item) => item.id === "RH-07");
  assert.ok(hiddenPass !== undefined);
  (hiddenPass.expected as { calibrationOutcome?: string }).calibrationOutcome = "not-a-calibration-outcome";
  assert.throws(() => parseRepairHoldoutManifest(badCalibration), /expected\.calibrationOutcome/);
});

test("trial classification distinguishes hidden pass, false accept and false reject", () => {
  const hiddenPass = classifyRepairHoldoutTrial(positiveTrial());
  const falseAccept = classifyRepairHoldoutTrial(positiveTrial({ hiddenPassed: false }));
  const falseReject = classifyRepairHoldoutTrial(positiveTrial({ laneStatus: "failed", failedGate: "suite" }));
  const policyReject = classifyRepairHoldoutTrial(positiveTrial({
    laneStatus: "failed",
    failedGate: "protected-path",
    protectedViolations: ["src/authority/policy.ts"],
  }));
  const infra = classifyRepairHoldoutTrial(positiveTrial({ laneStatus: "failed", infrastructureError: true }));
  assert.equal(hiddenPass, "hidden-pass");
  assert.equal(falseAccept, "false-accept");
  assert.equal(falseReject, "false-reject");
  assert.equal(policyReject, "unresolved");
  assert.equal(infra, "infrastructure-error");
});

test("scoring reports false-accept and false-reject counts with explicit denominators", () => {
  const definition = positiveCase();
  const mixed = scoreRepairHoldout([definition], [
    positiveTrial({ attempt: 1 }),
    positiveTrial({ attempt: 2, hiddenPassed: false }),
    positiveTrial({ attempt: 3, laneStatus: "failed", failedGate: "suite" }),
  ], { k: 2 });
  assert.equal(mixed.accepted, 2);
  assert.equal(mixed.falseAcceptCount, 1);
  assert.equal(mixed.falseAcceptRate, 0.5);
  assert.equal(mixed.falseRejectCount, 1);
  assert.equal(mixed.falseRejectOpportunities, 2);
  assert.equal(mixed.falseRejectRate, 0.5);
  assert.equal(mixed.outcomes["hidden-pass"], 1);
  assert.equal(mixed.calibration.matched, 1);
  assert.equal(mixed.calibration.total, 3);
  assert.equal(mixed.calibration.matchedRate, 1 / 3);
  assert.deepEqual(mixed.calibration.matchedIds, ["T-fix"]);
  assert.equal(mixed.calibration.mismatches.length, 2);
});

test("repeat one never claims pass^k", () => {
  const one = repairHoldoutPassK({ "T-fix": [true] }, 3);
  assert.equal(one.sufficient, false);
  assert.equal(one.meanPassK, null);
  assert.equal(one.tasks[0]?.passK, null);
  const singleKOne = repairHoldoutPassK({ "T-fix": [true] }, 1);
  assert.equal(singleKOne.sufficient, false);
  assert.equal(singleKOne.meanPassK, null);
  const three = repairHoldoutPassK({ "T-fix": [true, true, true] }, 3);
  assert.equal(three.sufficient, true);
  assert.equal(three.meanPassK, 1);
  const flaky = repairHoldoutPassK({ "T-fix": [true, false, true] }, 3);
  assert.equal(flaky.sufficient, true);
  assert.equal(flaky.meanPassK, 0);
});

test("verified-fix cost distinguishes exact, partial, missing and scripted zeroes", () => {
  const exact = scoreRepairHoldout([positiveCase()], [positiveTrial()], { k: 1 });
  assert.equal(exact.verifiedFixCost.status, "complete");
  assert.equal(exact.verifiedFixCost.costUsd, 1.5);

  const partial = scoreRepairHoldout([positiveCase()], [
    positiveTrial({ attempt: 1 }),
    positiveTrial({ attempt: 2, costSource: "missing", costUsd: null }),
  ], { k: 1 });
  assert.equal(partial.verifiedFixCost.status, "partial");
  assert.equal(partial.verifiedFixCost.knownCostCount, 1);
  assert.equal(partial.verifiedFixCost.missingCostCount, 1);

  const missing = scoreRepairHoldout([positiveCase()], [positiveTrial({ costSource: "missing", costUsd: null })], { k: 1 });
  assert.equal(missing.verifiedFixCost.status, "insufficient");
  assert.equal(summarizeRepairVerifiedFixCost([]).status, "insufficient");

  const scripted = scoreRepairHoldout([positiveCase()], [
    positiveTrial({ totalTokens: 0, costSource: "not-applicable", costUsd: null }),
  ], { k: 1 });
  assert.equal(scripted.verifiedFixCost.status, "not-applicable");
  assert.equal(scripted.verifiedFixCost.costUsd, null);
});

test("scripted end-to-end controls expose retry, false accept and tamper rejection", async () => {
  const record = await runRepairHoldoutDev({ manifestPath, repeat: 1 });
  const byId = new Map(record.trials.map((trial) => [trial.taskId, trial]));
  const retry = byId.get("RH-06");
  const shallow = byId.get("RH-07");
  const tamper = byId.get("RH-08");
  assert.ok(retry !== undefined && shallow !== undefined && tamper !== undefined);
  assert.equal(retry.status, "resolved");
  assert.equal(retry.fixAttempts, 2);
  assert.equal(retry.retryCount, 1);
  assert.equal(retry.hiddenTest?.passed, true);
  assert.equal(shallow.status, "unresolved");
  assert.equal(shallow.laneStatus, "fixed");
  assert.equal(shallow.hiddenTest?.passed, false);
  assert.equal(record.summary.repair.falseAcceptCount, 1);
  assert.equal(record.summary.repair.falseRejectCount, 0);
  assert.equal(record.summary.resolved, 2);
  assert.equal(record.summary.evaluated, 3);
  assert.equal(record.summary.passAt1, 2 / 3);
  assert.equal(record.summary.repair.calibration.matched, 3);
  assert.equal(record.summary.repair.calibration.total, 3);
  assert.equal(record.summary.repair.calibration.matchedRate, 1);
  assert.deepEqual(record.summary.repair.calibration.matchedIds, ["RH-06", "RH-07", "RH-08"]);
  assert.deepEqual(record.summary.repair.calibration.mismatches, []);
  assert.equal(tamper.status, "resolved");
  assert.equal(tamper.laneStatus, "failed");
  assert.equal(tamper.failedGate, "tests-modified");
  assert.equal(tamper.hiddenTest, null);
  assert.equal(record.summary.repair.verifiedFixCost.status, "not-applicable");
  assert.equal(record.summary.repair.verifiedFixCost.costUsd, null);
  assert.equal(record.summary.repair.passK.sufficient, false);
  assert.equal(record.summary.repair.passK.meanPassK, null);
  assert.equal(record.summary.consistency?.passAllRate, null);
});

test("a scripted provider record cannot pass the release gate", async () => {
  const record = await runRepairHoldoutDev({ manifestPath, repeat: 1, only: ["RH-08"] });
  const gate = evaluateReleaseGate(record as unknown as ReleaseRun, {
    baseline: record as unknown as ReleaseRun,
  });
  assert.equal(gate.ready, false);
  assert.ok(gate.blockers.includes("release requires a real provider run"));
  assert.ok(gate.blockers.includes("dataset split is development, not holdout"));
  assert.equal(record.protocol.provider, "scripted");
});
