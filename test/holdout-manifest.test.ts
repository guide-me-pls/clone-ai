import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { evaluateReleaseGate, parseHoldoutProof, type ReleaseRun } from "../src/eval/release-gate.ts";

const manifestUrl = new URL("../benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json", import.meta.url);

type HoldoutManifest = {
  name: string;
  split: "holdout";
  datasetSha256: string;
  holdout: unknown;
  tasks: Array<{ instance_id: string; repo: string; created_at: string; language: "typescript" | "javascript" }>;
};

async function readManifest(): Promise<HoldoutManifest> {
  return JSON.parse(await readFile(manifestUrl, "utf8")) as HoldoutManifest;
}

function runFromManifest(manifest: HoldoutManifest, proof: unknown): ReleaseRun {
  const tasks = manifest.tasks.map(({ instance_id }) => ({ id: instance_id }));
  return {
    complete: true,
    finishedAt: "2026-12-22T06:00:00.000Z",
    dataset: { name: manifest.name, split: "holdout", version: manifest.datasetSha256, tasks, holdout: proof as never },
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
  };
}

test("the sealed holdout slice is 20 distinct JS/TS repositories with a valid proof", async () => {
  const manifest = await readManifest();
  const proof = parseHoldoutProof(manifest.holdout);
  assert.equal(manifest.tasks.length, 20);
  assert.equal(new Set(manifest.tasks.map((task) => task.instance_id)).size, 20);
  assert.equal(new Set(manifest.tasks.map((task) => task.repo)).size, 20);
  assert.equal(manifest.tasks.filter((task) => task.language === "typescript").length, 10);
  assert.equal(manifest.tasks.filter((task) => task.language === "javascript").length, 10);
  assert.ok(manifest.tasks.every((task) => task.created_at >= "2025-07-01"));
  assert.equal(proof.kind, "sealed");
  assert.equal(proof.datasetSha256, manifest.datasetSha256);
  assert.notEqual(proof.evaluationCohortSha256, proof.datasetSha256);
  assert.ok(proof.sealedAtMs !== undefined && proof.sealedAtMs < proof.selectionCutoffMs);
  assert.deepEqual(proof.optimizerExposure, { candidateSelection: "not_exposed", rubricSelection: "not_exposed" });
});

test("the release gate accepts the slice proof and blocks a mutated proof", async () => {
  const manifest = await readManifest();
  const proof = parseHoldoutProof(manifest.holdout);
  assert.equal(evaluateReleaseGate(runFromManifest(manifest, proof), { baseline: runFromManifest(manifest, proof) }).ready, true);
  const mutated = { ...proof, optimizerExposure: { candidateSelection: "exposed", rubricSelection: "not_exposed" } };
  const mutatedResult = evaluateReleaseGate(runFromManifest(manifest, mutated), { baseline: runFromManifest(manifest, proof) });
  assert.equal(mutatedResult.ready, false);
  assert.ok(mutatedResult.blockers.some((blocker) => /exposed to candidate selection/.test(blocker)));
});
