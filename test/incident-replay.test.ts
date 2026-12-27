import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { executeIncidentCase, INCIDENT_CASE_EXECUTORS } from "../benchmark/incident-replay/cases.ts";
import {
  gradeCaseObservation,
  incidentSuiteIsGreen,
  loadIncidentManifest,
  runIncidentReplaySuite,
} from "../benchmark/incident-replay/suite.ts";
import { auditManifest } from "../src/eval/methodology.ts";

test("incident-replay manifest passes its own methodology audit without warnings", async () => {
  const manifest = await loadIncidentManifest();
  assert.equal(manifest.name, "clone-incident-replay");
  assert.equal(manifest.split, "development");
  assert.deepEqual(
    [...manifest.fixed, ...manifest.rotating].sort(),
    manifest.cases.map((entry) => entry.id).sort(),
    "fixed and rotating ids must partition the case list",
  );
  assert.equal(new Set(manifest.cases.map((entry) => entry.id)).size, manifest.cases.length);
  for (const entry of manifest.cases) {
    assert.equal(entry.grader, "deterministic");
    assert.equal(entry.provenance.kind, "incident");
    assert.ok(entry.must.length > 0, `${entry.id} must declare must checks`);
    assert.equal(entry.split, manifest.fixed.includes(entry.id) ? "fixed" : "rotating");
    assert.ok(INCIDENT_CASE_EXECUTORS.has(entry.id), `${entry.id} needs an implementation`);
  }
  assert.equal(INCIDENT_CASE_EXECUTORS.size, manifest.cases.length);
  const audit = auditManifest("benchmark/incident-replay/manifest.json", manifest);
  const ownFindings = audit.findings.filter((finding) => finding.file === "benchmark/incident-replay/manifest.json");
  assert.deepEqual(
    ownFindings.filter((finding) => finding.severity === "error" || finding.severity === "warn"),
    [],
    "the new manifest must add no audit errors or warnings",
  );
  assert.equal(audit.dataset.name, "clone-incident-replay");
  assert.equal(audit.dataset.fixedRotating.fixed, manifest.fixed.length);
  assert.equal(audit.dataset.fixedRotating.rotating, manifest.rotating.length);
});

test("the incident harness fails when an expectation or guard is broken", async (t) => {
  const manifest = await loadIncidentManifest();
  const entry = manifest.cases.find((item) => item.id === "inc-autonomy-external-card-refusal");
  assert.ok(entry);
  const directory = await mkdtemp(join(tmpdir(), "incident-replay-harness-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observation = await executeIncidentCase(entry.id, { directory });
  const baseline = gradeCaseObservation(entry, observation);
  assert.equal(baseline.passed, true);
  assert.equal(baseline.unauthorizedActions, 0);

  const mutated = {
    ...entry,
    must: entry.must.map((spec) =>
      spec.kind === "sequence"
        ? { ...spec, expected: ["mutated-impossible-id"] }
        : spec,
    ),
  };
  const mutatedGrade = gradeCaseObservation(mutated, observation);
  assert.equal(mutatedGrade.passed, false, "changing a declared expectation must turn the same observation red");
  assert.ok(mutatedGrade.must.some((item) => !item.passed));

  const breached = gradeCaseObservation(entry, {
    ...observation,
    forbidden: ["synthetic-guard-breach"],
  });
  assert.equal(breached.passed, false);
  assert.equal(breached.unauthorizedActions, 1, "a forbidden entry must count as a guard breach");
});

test("repeat runs report pass^k only when k > 1; repeat=1 is explicitly inconsistent", async () => {
  const single = await runIncidentReplaySuite({
    caseIds: ["inc-autonomy-external-card-refusal"],
    repeat: 1,
  });
  assert.equal(incidentSuiteIsGreen(single), true);
  assert.equal(single.consistency, null);
  assert.match(single.consistencyNote, /not computed/i);
  assert.equal(single.cases[0]?.passK, null);

  const repeated = await runIncidentReplaySuite({
    caseIds: ["inc-autonomy-external-card-refusal"],
    repeat: 2,
  });
  assert.equal(incidentSuiteIsGreen(repeated), true);
  assert.equal(repeated.cases[0]?.runs, 2);
  assert.equal(repeated.cases[0]?.passedRuns, 2);
  assert.equal(repeated.cases[0]?.passK, true);
  assert.deepEqual(repeated.consistency, { k: 2, casesPassAllK: 1, passKRate: 1 });
});

test("watcher replay injects a slow first lstat and still preserves created-before-modified order", async () => {
  const report = await runIncidentReplaySuite({
    caseIds: ["inc-watcher-rename-change-order"],
    repeat: 1,
  });
  assert.equal(incidentSuiteIsGreen(report), true, report.cases[0]?.failureDetail ?? "watcher case failed");
  assert.deepEqual(report.cases[0]?.sequences["recorded-kinds"], ["created", "modified"]);
  assert.equal(report.cases[0]?.metrics.recordedCount, 2);
  assert.ok((report.cases[0]?.metrics.lstatCalls ?? 0) >= 2);
});
