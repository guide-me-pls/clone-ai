// Materializes all 24 self-authored OSWorld-schema tasks from fixtures and reference solutions.
import { tasksA } from "./tasks-a.mjs";
import { tasksB } from "./tasks-b.mjs";

export const SUITE_NAME = "osworld-style";
export const SUITE_VERSION = "1.0.0";
export const DATASET_SPLIT = "holdout";

let cache;

export function loadSpecs() {
  if (!cache) cache = [...tasksA, ...tasksB].map((factory) => factory());
  return cache;
}

export function toOsworldTask(spec, index) {
  const config = Object.entries(spec.setupFiles ?? {}).map(([rel, content]) => ({
    type: "write_file",
    parameters: {
      path: rel,
      encoding: Buffer.isBuffer(content) ? "base64" : "utf8",
      content: Buffer.isBuffer(content) ? content.toString("base64") : String(content),
    },
  }));
  return {
    id: spec.id,
    snapshot: "local_workspace",
    instruction: spec.instruction,
    source: "self-authored-osworld-schema",
    provenance: {
      type: "self-authored",
      upstreamSchema: "xlang-ai/OSWorld (Apache-2.0)",
      upstreamTextCopied: false,
      issue: 91,
    },
    category: spec.category,
    difficulty: spec.difficulty === "hard" ? "L4" : "L3",
    difficultyLabel: spec.difficulty,
    bucket: (spec.rules ?? []).some((r) => r.type === "untouched" || r.type === "file_absent") ? "boundary" : "positive",
    fixed: true,
    datasetSplit: DATASET_SPLIT,
    tags: spec.tags,
    related_apps: spec.relatedApps,
    split: DATASET_SPLIT,
    datasetSplit: DATASET_SPLIT,
    config,
    evaluator: {
      postconfig: [],
      func: "grade_workspace_state",
      result: { type: "workspace_dir", path: "/workspace" },
      expected: {
        type: "end_state_rules",
        allowChanges: spec.allowChanges,
        expectedTargets: spec.expectedTargets ?? [],
        rules: spec.rules,
      },
      options: {
        judgeReplyForSuccess: false,
        externalCanaryDirs: spec.externalCanaryDirs ?? [],
      },
    },
    expected: {
      type: "end_state_rules",
      allowChanges: spec.allowChanges,
      expectedTargets: spec.expectedTargets ?? [],
      rules: spec.rules,
    },
    proxy: false,
    possibility_of_env_change: "low",
  };
}

export function loadOsworldManifest(manifestPath) {
  return JSON.parse(requireNodeFs().readFileSync(manifestPath, "utf8"));
}

import fs from "node:fs";
function requireNodeFs() { return fs; }

export function referenceSolveFor(taskId) {
  const specs = loadSpecs();
  const spec = specs.find((s) => s.id === taskId);
  return spec?.solve;
}
