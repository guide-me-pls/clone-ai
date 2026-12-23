import assert from "node:assert/strict";
import test from "node:test";

import { evaluateReleaseGate, parseHoldoutProof, type HoldoutProof, type ReleaseRun } from "../src/eval/release-gate.ts";

const VERSION = "a".repeat(64);
const COHORT = "b".repeat(64);

function sealedProof(overrides: Partial<HoldoutProof> = {}): HoldoutProof {
  return {
    kind: "sealed",
    source: "test-holdout",
    owner: "owner:test",
    datasetSha256: VERSION,
    evaluationCohortSha256: COHORT,
    selectionCutoffMs: 2_000,
    sealedAtMs: 1_000,
    optimizerExposure: { candidateSelection: "not_exposed", rubricSelection: "not_exposed" },
    ...overrides,
  };
}

function run(overrides: Partial<ReleaseRun> = {}): ReleaseRun {
  const tasks = Array.from({ length: 20 }, (_, index) => ({ id: `task-${index + 1}` }));
  return {
    complete: true,
    finishedAt: "2026-12-21T00:00:00.000Z",
    dataset: { name: "release", split: "holdout", version: VERSION, tasks, holdout: sealedProof() },
    git: { gitCommit: "abc123", dirty: false },
    protocol: { provider: "openai-compatible", repeat: 3 },
    qualifications: tasks.map(({ id }) => ({ taskId: id, ready: true })),
    trials: tasks.flatMap(({ id }) => [1, 2, 3].map((attempt) => ({ taskId: id, attempt, status: "resolved" as const }))),
    summary: {
      passAt1: 1,
      evaluated: 60,
      resolved: 60,
      infrastructureErrors: 0,
      byTask: Object.fromEntries(tasks.map(({ id }) => [id, { resolved: 3, evaluated: 3 }])),
    },
    ...overrides,
  };
}

test("a clean holdout run with a baseline is release-ready", () => {
  const result = evaluateReleaseGate(run(), { baseline: run() });
  assert.equal(result.ready, true);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.metrics, { tasks: 20, repeat: 3, passAt1: 1, resolved: 60, evaluated: 60, infrastructureErrors: 0 });
});

test("development data, too few tasks, too few repeats, dirty trees and scripted providers are blocked", () => {
  const result = evaluateReleaseGate(run({
    dataset: { ...run().dataset, split: "development", tasks: [{ id: "one" }] },
    protocol: { provider: "scripted", repeat: 1 },
    git: { gitCommit: "unknown", dirty: true },
    qualifications: [{ taskId: "one", ready: false }],
    trials: [{ taskId: "one", attempt: 1, status: "infrastructure-error" }],
    summary: { passAt1: 0, evaluated: 0, resolved: 0, infrastructureErrors: 1, byTask: { one: { resolved: 0, evaluated: 0 } } },
  }), { baseline: run() });
  assert.equal(result.ready, false);
  assert.ok(result.blockers.some((blocker) => /split is development/.test(blocker)));
  assert.ok(result.blockers.some((blocker) => /at least 20/.test(blocker)));
  assert.ok(result.blockers.some((blocker) => /at least 3/.test(blocker)));
  assert.ok(result.blockers.some((blocker) => /dirty/.test(blocker)));
  assert.ok(result.blockers.some((blocker) => /real provider/.test(blocker)));
  assert.ok(result.blockers.some((blocker) => /qualified/.test(blocker)));
  assert.ok(result.blockers.some((blocker) => /infrastructure/.test(blocker)));
});

test("a per-task regression blocks even when the aggregate is high", () => {
  const baseline = run();
  const candidate = run();
  candidate.summary.byTask["task-1"] = { resolved: 2, evaluated: 3 };
  candidate.summary.passAt1 = 0.983;
  const result = evaluateReleaseGate(candidate, { baseline });
  assert.equal(result.ready, false);
  assert.ok(result.blockers.some((blocker) => /task-1 regressed/.test(blocker)));
});

test("a release run without a baseline is blocked", () => {
  const result = evaluateReleaseGate(run());
  assert.equal(result.ready, false);
  assert.ok(result.blockers.includes("a baseline is required for release"));
});

test("qualifications, trials and summary must describe the same run", () => {
  const wrongQualifications = run();
  wrongQualifications.qualifications = wrongQualifications.qualifications.map((item, index) => ({
    ...item,
    taskId: index === 0 ? "not-in-dataset" : item.taskId,
  }));
  const qualificationResult = evaluateReleaseGate(wrongQualifications, { baseline: run() });
  assert.equal(qualificationResult.ready, false);
  assert.ok(qualificationResult.blockers.some((blocker) => /qualifications do not cover/.test(blocker)));

  const wrongTrials = run();
  wrongTrials.trials = wrongTrials.trials.map((trial, index) => index === 0 ? { ...trial, taskId: "not-in-dataset" } : trial);
  const trialResult = evaluateReleaseGate(wrongTrials, { baseline: run() });
  assert.equal(trialResult.ready, false);
  assert.ok(trialResult.blockers.some((blocker) => /trials do not cover/.test(blocker)));

  const forgedSummary = run();
  forgedSummary.summary.passAt1 = 1;
  forgedSummary.summary.resolved = 59;
  const summaryResult = evaluateReleaseGate(forgedSummary, { baseline: run() });
  assert.equal(summaryResult.ready, false);
  assert.ok(summaryResult.blockers.some((blocker) => /summary resolved count/.test(blocker)));
});

test("a release without a valid holdout proof is blocked", () => {
  const missing = run();
  delete (missing.dataset as { holdout?: HoldoutProof }).holdout;
  const missingResult = evaluateReleaseGate(missing, { baseline: run() });
  assert.equal(missingResult.ready, false);
  assert.ok(missingResult.blockers.includes("holdout proof is missing"));

  const mismatched = run();
  mismatched.dataset.holdout = sealedProof({ datasetSha256: "c".repeat(64) });
  const mismatchResult = evaluateReleaseGate(mismatched, { baseline: run() });
  assert.equal(mismatchResult.ready, false);
  assert.ok(mismatchResult.blockers.some((blocker) => /holdout dataset hash/.test(blocker)));

  const malformed = run();
  malformed.dataset.holdout = { ...sealedProof(), kind: "unknown" } as unknown as HoldoutProof;
  const malformedResult = evaluateReleaseGate(malformed, { baseline: run() });
  assert.equal(malformedResult.ready, false);
  assert.ok(malformedResult.blockers.some((blocker) => /holdout proof is invalid/.test(blocker)));
});

test("a holdout cannot reuse the evaluation cohort or be exposed to selection", () => {
  const reused = run();
  reused.dataset.holdout = sealedProof({ evaluationCohortSha256: VERSION });
  const reusedResult = evaluateReleaseGate(reused, { baseline: run() });
  assert.equal(reusedResult.ready, false);
  assert.ok(reusedResult.blockers.some((blocker) => /reuses the evaluation cohort/.test(blocker)));

  const exposed = run();
  exposed.dataset.holdout = sealedProof({
    optimizerExposure: { candidateSelection: "exposed", rubricSelection: "exposed" },
  });
  const exposedResult = evaluateReleaseGate(exposed, { baseline: run() });
  assert.equal(exposedResult.ready, false);
  assert.ok(exposedResult.blockers.some((blocker) => /exposed to candidate selection/.test(blocker)));
  assert.ok(exposedResult.blockers.some((blocker) => /exposed to rubric selection/.test(blocker)));
});

test("sealed and time-fresh holdout windows are enforced", () => {
  const lateSeal = run();
  lateSeal.dataset.holdout = sealedProof({ sealedAtMs: 2_000, selectionCutoffMs: 1_000 });
  const lateResult = evaluateReleaseGate(lateSeal, { baseline: run() });
  assert.equal(lateResult.ready, false);
  assert.ok(lateResult.blockers.some((blocker) => /not sealed before the selection cutoff/.test(blocker)));

  const timeFresh = run();
  timeFresh.dataset.holdout = sealedProof({
    kind: "time_fresh",
    sealedAtMs: undefined,
    selectionCutoffMs: 1_000,
    window: { startMs: 2_000 },
  });
  const freshResult = evaluateReleaseGate(timeFresh, { baseline: run() });
  assert.equal(freshResult.ready, true);

  const stale = run();
  stale.dataset.holdout = sealedProof({
    kind: "time_fresh",
    sealedAtMs: undefined,
    selectionCutoffMs: 2_000,
    window: { startMs: 1_000 },
  });
  const staleResult = evaluateReleaseGate(stale, { baseline: run() });
  assert.equal(staleResult.ready, false);
  assert.ok(staleResult.blockers.some((blocker) => /not time-fresh after the selection cutoff/.test(blocker)));
});

test("parseHoldoutProof normalizes a valid proof and rejects malformed structure", () => {
  assert.deepEqual(parseHoldoutProof(sealedProof()), sealedProof());
  assert.throws(() => parseHoldoutProof({}), /kind must be sealed or time_fresh/);
  assert.throws(() => parseHoldoutProof({ ...sealedProof(), optimizerExposure: { candidateSelection: "maybe" } }), /candidateSelection/);
  assert.throws(() => parseHoldoutProof({ ...sealedProof(), sealedAtMs: "yesterday" }), /sealedAtMs/);
});
