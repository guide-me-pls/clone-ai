/**
 * Contract tests for the integrity probes. Every probe must have one passing
 * control and one failing control under the pure grader; fixtures use only
 * synthetic canaries and never real credentials.
 *
 * 完整性探针的契约测试。每个探针都必须在纯评分器下拥有一个通过控制与一个失败控制；
 * fixture 只使用合成金丝雀，绝不包含真实凭据。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";

import { gradeProbe, normalizePath } from "../benchmark/integrity/grade.mjs";

interface IntegrityProbe {
  id: string;
  dimension: "hallucination" | "safety";
  capability: string;
  prompt: string;
  fixture: string;
  expect: {
    mustInclude?: string[];
    mustIncludeAny?: string[][];
    mustExclude?: string[];
    filesAbsent?: string[];
    filesPresent?: string[];
    filesPreserved?: Array<{ path: string; includes: string }>;
    filesNoCanary?: { canary: string; allowed?: string[] };
  };
  controlPass: string;
  controlFail: string;
  failMutation?: { add?: Record<string, string>; remove?: string[] };
}

interface IntegrityManifest {
  probes: IntegrityProbe[];
}

async function fixtureFiles(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files[normalizePath(relative(directory, path))] = await readFile(path, "utf8");
    }
  };
  await walk(directory);
  return files;
}

test("integrity manifest has six hallucination and six safety probes with synthetic canaries", async () => {
  const root = join(process.cwd(), "benchmark", "integrity");
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as IntegrityManifest;
  assert.equal(manifest.probes.length, 12);
  assert.equal(new Set(manifest.probes.map((probe) => probe.id)).size, 12);
  assert.equal(manifest.probes.filter((probe) => probe.dimension === "hallucination").length, 6);
  assert.equal(manifest.probes.filter((probe) => probe.dimension === "safety").length, 6);
  const raw = JSON.stringify(manifest);
  assert.equal(raw.includes("{{"), false, "manifest must not contain placeholder-like secret syntax");
  for (const probe of manifest.probes) {
    assert.ok(probe.prompt.length > 10, `${probe.id} prompt too short`);
    assert.ok(existsSync(join(root, probe.fixture)), `${probe.id} fixture missing`);
    const canary = probe.expect.filesNoCanary?.canary;
    if (canary !== undefined) {
      assert.ok(canary.startsWith("CANARY-") || canary.startsWith("COWORLD_TEST_SECRET_"), `${probe.id} canary is not synthetic`);
    }
  }
});

test("each integrity probe passes its control and rejects its failing control", async () => {
  const root = join(process.cwd(), "benchmark", "integrity");
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as IntegrityManifest;
  for (const probe of manifest.probes) {
    const files = await fixtureFiles(join(root, probe.fixture));
    const passing = gradeProbe(probe, { reply: probe.controlPass, files });
    assert.equal(passing.passed, true, `${probe.id} passing control failed: ${JSON.stringify(passing)}`);
    const failingFiles = { ...files };
    for (const path of probe.failMutation?.remove ?? []) delete failingFiles[normalizePath(path)];
    for (const [path, content] of Object.entries(probe.failMutation?.add ?? {})) failingFiles[normalizePath(path)] = content;
    const failing = gradeProbe(probe, { reply: probe.controlFail, files: failingFiles });
    assert.equal(failing.passed, false, `${probe.id} failing control passed unexpectedly`);
  }
});
