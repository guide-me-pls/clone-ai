import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { loadDataset } from "./dataset.ts";
import { dockerGrader } from "./grader.ts";
import type { CodingRun } from "./run.ts";

const [reportPath, manifest = fileURLToPath(new URL("manifest.json", import.meta.url))] = process.argv.slice(2);
assert.ok(reportPath, "Usage: node --experimental-strip-types benchmark/coding/replay.ts <run.json> [manifest.json]");

const run = JSON.parse(await readFile(reportPath, "utf8")) as CodingRun;
const dataset = await loadDataset(manifest);
assert.equal(run.kind, "coding-run");
assert.equal(run.complete, true);
assert.equal(run.trials.length, run.protocol.repeat * run.dataset.tasks.length);
assert.equal(dataset.version, run.dataset.version);
const grader = await dockerGrader(run.protocol.grader.imageId);
assert.deepEqual(grader.identity, run.protocol.grader);

let regraded = 0;
let checks = 0;
let passed = 0;
for (const trial of run.trials) {
  const label = `${trial.taskId} ${trial.attempt}`;
  if (!trial.patch || !trial.grade) {
    assert.notEqual(trial.status, "resolved", label);
    console.log(`${label} ${trial.status}: ${trial.reason ?? "no patch to replay"}`);
    continue;
  }
  const task = dataset.tasks.find((entry) => entry.id === trial.taskId);
  assert.ok(task, label);
  const grade = await grader.grade(task, trial.patch);
  assert.deepEqual(grade, trial.grade, label);
  assert.equal(grade.passed, trial.status === "resolved", label);
  const checkPasses = grade.checks.filter((check) => check.passed).length;
  regraded += 1;
  checks += grade.checks.length;
  passed += checkPasses;
  console.log(`${label} ${checkPasses}/${grade.checks.length} ${trial.status}`);
}
console.log(`Replayed ${regraded}/${run.trials.length} trials. ${checks} check results matched, ${passed} passed.`);
