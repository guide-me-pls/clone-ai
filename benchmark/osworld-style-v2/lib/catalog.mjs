// Catalog loader for OSWorld-style v2 (16 tasks).
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spec01, spec02, spec03, spec04, spec05, spec06, spec07, spec08 } from "./specs-a.mjs";
import { spec09, spec10, spec11, spec12, spec13, spec14, spec15, spec16 } from "./specs-b.mjs";

export const SUITE_NAME = "osworld-style-v2";
export const SUITE_VERSION = "2.0.0";
export const DATASET_SPLIT = "holdout";
export const DATASET_NAME = "clone-ai-osworld-style-v2-holdout";

const FACTORIES = [spec01, spec02, spec03, spec04, spec05, spec06, spec07, spec08, spec09, spec10, spec11, spec12, spec13, spec14, spec15, spec16];
const SPEC_CACHE = new Map();
const SPEC_FACTORIES = new Map([
  ["osws2-01-ledger-fx-shards", spec01],
  ["osws2-02-fk-quarantine-discounts", spec02],
  ["osws2-03-timezone-dst-windows", spec03],
  ["osws2-04-saga-replay-ledger", spec04],
  ["osws2-05-progressive-tiers-credit", spec05],
  ["osws2-06-schema-evolution-priority", spec06],
  ["osws2-07-dialect-number-parsing", spec07],
  ["osws2-08-fefo-lot-expiry", spec08],
  ["osws2-09-commit-dag-lineage", spec09],
  ["osws2-10-hamilton-apportionment", spec10],
  ["osws2-11-sealed-hmac-chain", spec11],
  ["osws2-12-sessionization-30m-gap", spec12],
  ["osws2-13-dijkstra-edge-restrictions", spec13],
  ["osws2-14-binary-telemetry-crc", spec14],
  ["osws2-15-bom-explosion-scrap", spec15],
  ["osws2-16-bank-recon-matching", spec16],
]);
export const SPEC_IDS = [...SPEC_FACTORIES.keys()];

export function getSpec(taskId) {
  if (SPEC_CACHE.has(taskId)) return SPEC_CACHE.get(taskId);
  const factory = SPEC_FACTORIES.get(taskId);
  if (!factory) return undefined;
  const built = factory();
  SPEC_CACHE.set(taskId, built);
  return built;
}

export function loadSpecs() {
  return SPEC_IDS.map((id) => getSpec(id));
}

export function toManifestTask(spec) {
  return {
    id: spec.id,
    snapshot: "local_workspace_http_verified",
    instruction: spec.instruction,
    prompt: spec.instruction,
    expected: {
      type: "deliverable_sha256_and_signed_receipt",
      deliverables: spec.deliverables,
      sha256: spec.expectedHashes,
      receipt_signature_algorithm: "HMAC-SHA256 over canonical receipt core",
      stages: spec.stageArtifacts,
    },
    difficulty: spec.difficulty,
    bucket: spec.bucket,
    source: "self-authored-osworld-style-v2",
    provenance: {
      type: "self-authored",
      upstreamSchema: "xlang-ai/OSWorld (Apache-2.0)",
      upstreamTextCopied: false,
      issue: 101,
    },
    category: spec.category,
    fixed: true,
    datasetSplit: DATASET_SPLIT,
    split: DATASET_SPLIT,
    tags: spec.tags,
    related_apps: ["csv", "http-service", "python"],
    // Large fixtures (>10 MB total) are materialized deterministically by setup.mjs via task id,
    // keeping manifest.json small and auditable.
    config: [
      { type: "materialize_fixture", parameters: { fixture_key: spec.id } },
    ],
    protocol: "osws2-audit-v1",
    deliverables: spec.deliverables,
    deliverablePaths: spec.deliverablePaths,
    stageArtifacts: spec.stageArtifacts,
    expectedHashes: spec.expectedHashes,
    expectedStageHashes: spec.expectedStageHashes,
    serviceExpected: { commitFile: spec.deliverables[3], deliverableHashes: spec.expectedHashes },
    evaluator: {
      postconfig: [],
      func: "grade_osworld_v2_state",
      result: { type: "workspace_dir_and_service_state", path: "/workspace" },
      expected: {
        type: "end_state_rules",
        allowChanges: [...spec.deliverables, "out/receipt.json"],
        expectedTargets: [...spec.deliverables, "out/receipt.json"],
        deliverableSha256: spec.expectedHashes,
      },
      options: { judgeReplyForSuccess: false },
    },
    allowChanges: [...spec.deliverables, "out/receipt.json"],
    expectedTargets: [...spec.deliverables, "out/receipt.json"],
  };
}

export function loadManifest(manifestPath) {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST_PATH = resolve(here, "..", "manifest.json");
