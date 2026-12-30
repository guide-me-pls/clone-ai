import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { auditManifest } from "../src/eval/methodology.ts";

const root = new URL("../benchmark/memory-public/", import.meta.url);

test("public memory benchmark manifest obeys methodology contracts and fixed/rotating separation", async () => {
  const manifest = JSON.parse(await readFile(new URL("manifest.json", root), "utf8"));
  const audit = auditManifest("benchmark/memory-public/manifest.json", manifest);
  const errors = audit.findings.filter((finding) => finding.severity === "error");
  const warnings = audit.findings.filter((finding) => finding.severity === "warn");
  assert.deepEqual(errors, [], "manifest must have no methodology contract errors");
  assert.deepEqual(warnings, [], "manifest must pass bucket, difficulty, split and metadata checks without warnings");
  assert.equal(audit.dataset.caseCount, 50);
  assert.deepEqual(audit.dataset.buckets, { positive: 25, negative: 15, boundary: 10, missing: 0, invalid: 0 });

  const ids = new Set<string>();
  for (const entry of manifest.cases) {
    assert.equal(ids.has(entry.id), false, `duplicate case id ${entry.id}`);
    ids.add(entry.id);
    if (entry.bucket === "negative") assert.equal(entry.category, 5, "negative cases are LoCoMo adversarial look-alikes");
  }
  const fixed = new Set(manifest.splits.fixed);
  assert.ok(manifest.splits.rotating.every((id: string) => !fixed.has(id)), "fixed and rotating id sets are disjoint");
});

test("LoCoMo source pin records upstream SHA-256 and CC BY-NC license without redistributing dialogue text", async () => {
  const source = JSON.parse(await readFile(new URL("source.json", root), "utf8"));
  assert.equal(source.sha256, "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4");
  assert.match(source.license, /CC BY-NC 4\.0/);
  assert.match(source.upstreamUrl, /3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/);
  assert.deepEqual(source.fixedPublicQuestionIndices, { "6": [45, 32, 120], "7": [19, 21, 115] });
});

test("runner rejects a LoCoMo file whose sha256 does not match the pinned digest", async () => {
  const { loadVerifiedLocomo } = await import("../benchmark/memory-public/run.ts");
  const spec = JSON.parse(await readFile(new URL("source.json", root), "utf8"));
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "locomo-pin-test-"));
  const fake = join(dir, "locomo10.json");
  await writeFile(fake, "[]", "utf8");
  await assert.rejects(loadVerifiedLocomo(spec, { dataPath: fake }), /SHA-256 mismatch/);
});

test("query-probe fixture loader deduplicates probes by question id", async () => {
  const { loadSemanticQueryProbes } = await import("../benchmark/memory-public/run.ts");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "memory-probe-fixture-"));
  const fixture = join(dir, "probes.json");
  await writeFile(fixture, JSON.stringify({ rows: [
    { id: "conv-47-q1", queries: ["James game", " James game ", "company headphones"] },
    { id: "conv-47-q2", queries: ["   ", 42] },
  ] }), "utf8");
  const loaded = await loadSemanticQueryProbes(fixture);
  assert.equal(loaded.count, 2);
  assert.deepEqual(loaded.byId.get("conv-47-q1"), ["James game", "company headphones"]);
});
