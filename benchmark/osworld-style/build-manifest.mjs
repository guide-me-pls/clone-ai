#!/usr/bin/env node
// Regenerates manifest.json deterministically from the self-authored task specifications.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DATASET_SPLIT, SUITE_NAME, SUITE_VERSION, loadSpecs, toOsworldTask } from "./lib/catalog.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const specs = loadSpecs();
if (specs.length !== 24) throw new Error(`expected 24 tasks, got ${specs.length}`);
const manifest = {
  name: SUITE_NAME,
  version: SUITE_VERSION,
  dataset: {
    name: "clone-ai-osworld-style-holdout",
    version: SUITE_VERSION,
    split: DATASET_SPLIT,
    seed: "deterministic-fixtures-v1",
  },
  provenance: "self-authored OSWorld-schema tasks (no upstream OSWorld task JSON copied); schema inspired by xlang-ai/OSWorld (Apache-2.0)",
  schema: "osworld-local-workspace-v1",
  grader: "grader.mjs#gradeWorkspaceTask",
  tasks: specs.map((spec, index) => toOsworldTask(spec, index)),
};
const out = join(here, "manifest.json");
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`wrote ${out} (${manifest.tasks.length} tasks)`);
