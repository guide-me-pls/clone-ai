#!/usr/bin/env node
// Deterministically builds benchmark/osworld-style-v2/manifest.json from task specs.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadSpecs, toManifestTask, SUITE_NAME, SUITE_VERSION, DATASET_SPLIT, DATASET_NAME } from "./lib/catalog.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const specs = loadSpecs();
if (specs.length !== 16) throw new Error(`expected 16 tasks, got ${specs.length}`);
const manifest = {
  name: SUITE_NAME,
  version: SUITE_VERSION,
  dataset: {
    name: DATASET_NAME,
    version: SUITE_VERSION,
    split: DATASET_SPLIT,
    seed: "deterministic-fixtures-v2-issue-101",
  },
  split: DATASET_SPLIT,
  source: "self-authored-osworld-style-v2",
  provenance: "self-authored anti-bash-saturation OSWorld-schema tasks with per-task stateful HTTP audit protocol (issue #101)",
  schema: "osworld-local-workspace-http-v2",
  protocol: "osws2-audit-v1",
  fixed: specs.map((s) => s.id).slice(0, 12),
  rotating: specs.map((s) => s.id).slice(12),
  grader: "grader.mjs#gradeOsworldV2Task",
  tasks: specs.map(toManifestTask),
};
const out = join(here, "manifest.json");
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`wrote ${out} (${manifest.tasks.length} tasks)`);
