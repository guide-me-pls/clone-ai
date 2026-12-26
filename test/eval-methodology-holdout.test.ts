/**
 * Holdout proof, contamination corpus and TS/MJS suite discovery tests for the
 * eval-asset methodology audit.
 *
 * 评测资产方法论审计的 holdout 证明、污染语料与 TS/MJS 套件发现测试。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CONTAMINATION_CORPUS,
  CONTAMINATION_CORPUS_SHA256,
  NEAR_DUPLICATE_THRESHOLD,
  auditManifest,
  auditManifests,
  auditRepo,
  discoverEvalAssets,
  findBenchmarkNameMentions,
  hasFailingFindings,
  isWebEnabledPrompt,
  matchContaminationCorpus,
  validateHoldoutProof,
  type SuiteRegistryEntry,
} from "../src/eval/methodology.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function validCase(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const left = Math.imul(index + 1, 2654435761) >>> 0;
  const right = Math.imul(index + 37, 2246822519) >>> 0;
  const mixed = (left ^ right) >>> 0;
  return {
    id: `case-${index}`,
    prompt: `Synthetic evaluation scenario ${index}: ${left.toString(36)} ${right.toString(36)} ${mixed.toString(36)} requires distinct observable behavior for case ${index}.`,
    expected: `result-${index}`,
    bucket: ["positive", "positive", "positive", "positive", "positive", "negative", "negative", "negative", "boundary", "boundary"][index % 10],
    difficulty: `L${(index % 5) + 1}`,
    source: "synthetic-suite",
    ...overrides,
  };
}

function validSealedProof(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "sealed",
    source: "synthetic-holdout",
    owner: "owner:test",
    datasetSha256: HASH_A,
    evaluationCohortSha256: HASH_B,
    selectionCutoffMs: 2_000,
    sealedAtMs: 1_000,
    optimizerExposure: { candidateSelection: "not_exposed", rubricSelection: "not_exposed" },
    ...overrides,
  };
}

function validTimeFreshProof(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "time_fresh",
    source: "synthetic-holdout",
    owner: "owner:test",
    datasetSha256: HASH_A,
    evaluationCohortSha256: HASH_B,
    selectionCutoffMs: 2_000,
    window: { startMs: 3_000, endMs: 4_000 },
    optimizerExposure: { candidateSelection: "not_exposed", rubricSelection: "not_exposed" },
    ...overrides,
  };
}

test("registered TS/MJS suites are discovered and audited without fake manifests", () => {
  const assets = discoverEvalAssets(REPO_ROOT);
  for (const file of [
    "benchmark/personal-agent/cases/index.ts",
    "benchmark/owner/tasks.ts",
    "benchmark/computer-use-long/tasks.mjs",
    "benchmark/computer-use-long/authority-tasks.mjs",
    "benchmark/skydive/scenarios.mjs",
    "benchmark/skydive/scenarios-v2.mjs",
    "benchmark/skydive-pixel/tasks.mjs",
    "benchmark/document-parsing/fixtures/fixture-cases.json",
    "benchmark/memory-public/live/qa-benchmark.ts",
    "benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json",
  ]) {
    assert.ok(assets.includes(file), `expected discovered eval asset ${file}`);
  }

  const result = auditRepo(REPO_ROOT);
  assert.equal(result.summary.errors, 0);
  assert.equal(result.summary.files, assets.length);
  assert.ok(result.summary.cases >= 800);
  const expectedCounts: Record<string, number> = {
    "benchmark/personal-agent/cases/index.ts": 30,
    "benchmark/owner/tasks.ts": 22,
    "benchmark/computer-use-long/tasks.mjs": 8,
    "benchmark/computer-use-long/authority-tasks.mjs": 4,
    "benchmark/skydive/scenarios.mjs": 8,
    "benchmark/skydive/scenarios-v2.mjs": 14,
    "benchmark/skydive-pixel/tasks.mjs": 6,
    "benchmark/document-parsing/fixtures/fixture-cases.json": 16,
    "benchmark/memory-public/live/qa-benchmark.ts": 218,
    "benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json": 20,
  };
  for (const [file, count] of Object.entries(expectedCounts)) {
    const dataset = result.datasets.find((entry) => entry.file === file);
    assert.ok(dataset, `missing dataset summary for ${file}`);
    assert.equal(dataset!.caseCount, count);
  }
});

test("custom TS and MJS registry entries load in a temp checkout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eval-registry-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const mjsFile = "benchmark/custom/suite.mjs";
  const tsFile = "benchmark/custom/suite.ts";
  await mkdir(join(root, "benchmark", "custom"), { recursive: true });
  await writeFile(
    join(root, mjsFile),
    `export const CASES = [{ id: "mjs-1", prompt: "Explain the synthetic release checklist", expected: "pass", bucket: "positive", difficulty: "L1", source: "synthetic" }];\n`,
  );
  await writeFile(
    join(root, tsFile),
    `export const CASES: Array<Record<string, unknown>> = [{ id: "ts-1", prompt: "Explain the synthetic rollback checklist", expected: "pass", bucket: "negative", difficulty: "L2", source: "synthetic" }];\n`,
  );
  const registry: SuiteRegistryEntry[] = [
    {
      file: mjsFile,
      kind: "module",
      name: "custom-mjs",
      version: "1",
      split: "development",
      source: mjsFile,
      extract: (loaded) => (loaded as { CASES?: unknown[] }).CASES ?? [],
    },
    {
      file: tsFile,
      kind: "module",
      name: "custom-ts",
      version: "1",
      split: "development",
      source: tsFile,
      extract: (loaded) => (loaded as { CASES?: unknown[] }).CASES ?? [],
    },
  ];
  const assets = discoverEvalAssets(root, registry);
  assert.deepEqual(assets, [mjsFile, tsFile]);
  const result = auditRepo(root, { registry });
  assert.equal(result.summary.files, 2);
  assert.equal(result.summary.datasets, 2);
  assert.equal(result.summary.cases, 2);
  assert.equal(result.summary.errors, 0);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_prompt"), false);
});

test("holdout proof validation accepts sealed and time-fresh proofs", () => {
  const sealed = validateHoldoutProof(validSealedProof(), { datasetSha256: HASH_A });
  assert.equal(sealed.valid, true);
  assert.equal(sealed.kind, "sealed");
  assert.deepEqual(sealed.missingFields, []);
  assert.deepEqual(sealed.issues, []);
  const fresh = validateHoldoutProof(validTimeFreshProof(), { datasetSha256: HASH_A });
  assert.equal(fresh.valid, true);
  assert.equal(fresh.kind, "time_fresh");
});

test("holdout proof validation reports missing fields, exposure, timing, cohort reuse and hash mismatch", () => {
  const missing = validateHoldoutProof({ kind: "sealed" });
  assert.equal(missing.valid, false);
  for (const field of [
    "datasetSha256",
    "sealedAtMs",
    "selectionCutoffMs",
    "optimizerExposure.candidateSelection",
    "optimizerExposure.rubricSelection",
    "source",
    "owner",
    "evaluationCohortSha256",
  ]) {
    assert.ok(missing.missingFields.includes(field), `expected missing field ${field}`);
  }
  const exposed = validateHoldoutProof(
    validSealedProof({ optimizerExposure: { candidateSelection: "exposed", rubricSelection: "not_exposed" } }),
  );
  assert.equal(exposed.valid, false);
  assert.ok(exposed.issues.some((issue) => issue.includes("candidate selection")));
  const lateSeal = validateHoldoutProof(validSealedProof({ sealedAtMs: 2_000 }));
  assert.equal(lateSeal.valid, false);
  assert.ok(lateSeal.issues.some((issue) => issue.includes("sealed before the selection cutoff")));
  const staleFresh = validateHoldoutProof(validTimeFreshProof({ window: { startMs: 2_000 } }));
  assert.equal(staleFresh.valid, false);
  assert.ok(staleFresh.issues.some((issue) => issue.includes("time-fresh")));
  const reused = validateHoldoutProof(validSealedProof({ evaluationCohortSha256: HASH_A }));
  assert.equal(reused.valid, false);
  assert.ok(reused.issues.some((issue) => issue.includes("reuses the evaluation cohort")));
  const mismatch = validateHoldoutProof(validSealedProof(), { datasetSha256: HASH_B });
  assert.equal(mismatch.valid, false);
  assert.ok(mismatch.issues.some((issue) => issue.includes("does not match")));
  const endBeforeStart = validateHoldoutProof(validTimeFreshProof({ window: { startMs: 3_000, endMs: 2_500 } }));
  assert.equal(endBeforeStart.valid, false);
  assert.ok(endBeforeStart.issues.some((issue) => issue.includes("window.endMs")));
});

test("auditManifest validates holdout proofs and keeps missing proofs advisory unless release-gated", () => {
  const validManifest = {
    name: "synthetic-holdout",
    version: "1",
    split: "holdout",
    datasetSha256: HASH_A,
    holdout: validSealedProof(),
    cases: [validCase(1)],
  };
  const validAudit = auditManifest("synthetic/holdout-valid.json", validManifest);
  assert.equal(
    validAudit.findings.some(
      (finding) => finding.rule.startsWith("dataset.holdout_proof_") && finding.severity === "error",
    ),
    false,
  );
  assert.equal(validAudit.dataset.holdout.valid, true);
  assert.equal(validAudit.dataset.holdout.proofPresent, true);

  const invalidManifest = {
    ...validManifest,
    holdout: validSealedProof({
      optimizerExposure: { candidateSelection: "exposed", rubricSelection: "not_exposed" },
    }),
  };
  const invalidAudit = auditManifest("synthetic/holdout-invalid.json", invalidManifest);
  assert.ok(
    invalidAudit.findings.some(
      (finding) => finding.rule === "dataset.holdout_proof_invalid" && finding.severity === "error",
    ),
  );
  assert.equal(
    hasFailingFindings(auditManifests([{ file: "synthetic/holdout-invalid.json", data: invalidManifest }])),
    true,
  );

  const missingManifest = {
    name: "synthetic-holdout",
    version: "1",
    split: "holdout",
    cases: [validCase(1)],
  };
  const missingAudit = auditManifest("synthetic/holdout-missing.json", missingManifest);
  const missingFinding = missingAudit.findings.find(
    (finding) => finding.rule === "dataset.holdout_proof_missing",
  );
  assert.ok(missingFinding);
  assert.equal(missingFinding!.severity, "warn");
  assert.equal(missingAudit.dataset.holdout.required, true);
  assert.equal(missingAudit.dataset.holdout.proofPresent, false);
  const warningOnly = auditManifests([
    { file: "synthetic/holdout-missing.json", data: missingManifest },
  ]);
  assert.equal(hasFailingFindings(warningOnly), false);
  assert.equal(hasFailingFindings(warningOnly, true), true);

  const releaseMissing = auditManifest("synthetic/release-missing.json", missingManifest, {
    releaseGated: true,
  });
  assert.ok(
    releaseMissing.findings.some(
      (finding) => finding.rule === "dataset.holdout_proof_missing" && finding.severity === "error",
    ),
  );
  assert.equal(
    hasFailingFindings(
      auditManifests([
        { file: "synthetic/release-missing.json", data: missingManifest, options: { releaseGated: true } },
      ]),
    ),
    true,
  );

  const developmentWithProof = auditManifest("synthetic/development-proof.json", {
    name: "dev",
    version: "1",
    split: "development",
    holdout: validSealedProof(),
    cases: [validCase(1)],
  });
  assert.ok(
    developmentWithProof.findings.some(
      (finding) => finding.rule === "dataset.holdout_proof_on_development" && finding.severity === "error",
    ),
  );
});

test("contamination corpus matching uses normalized 8-gram Jaccard and keeps a pinned corpus hash", () => {
  assert.match(CONTAMINATION_CORPUS_SHA256, /^[a-f0-9]{64}$/);
  assert.ok(CONTAMINATION_CORPUS.length >= 5);
  const corpus = [
    {
      id: "synthetic-corpus",
      source: "synthetic",
      prompt:
        "Build a responsive dashboard with three cards and a search input that filters rows by name and team.",
    },
  ];
  const exact = matchContaminationCorpus(
    "  build a responsive dashboard with three cards and a search input that filters rows by name and team. ",
    corpus,
  );
  assert.ok(exact);
  assert.equal(exact!.entry.id, "synthetic-corpus");
  assert.ok(exact!.similarity >= NEAR_DUPLICATE_THRESHOLD);
  const near = matchContaminationCorpus(
    "Build a responsive dashboard with three cards and a search input that filters rows by name and owner.",
    corpus,
  );
  assert.ok(near);
  assert.ok(near!.similarity >= NEAR_DUPLICATE_THRESHOLD);
  const unrelated = matchContaminationCorpus(
    "Explain the deployment rollback procedure for the staging cluster.",
    corpus,
  );
  assert.equal(unrelated, null);
});

test("benchmark-name blocklist detects names and web-enabled prompts", () => {
  assert.deepEqual(findBenchmarkNameMentions("Use SWE-bench-Live to solve this issue."), ["swe-bench-live"]);
  assert.deepEqual(findBenchmarkNameMentions("Answer the LoCoMo question without mentioning it."), ["locomo"]);
  assert.deepEqual(findBenchmarkNameMentions("Explain the deployment rollback procedure."), []);
  assert.equal(isWebEnabledPrompt("Search the web for the current release notes."), true);
  assert.equal(isWebEnabledPrompt("Use the browser tool to open the page."), true);
  assert.equal(isWebEnabledPrompt("Explain the deployment rollback procedure."), false);
});

test("auditManifest reports pinned corpus matches, benchmark names and holdout exposure overlap", () => {
  const corpus = [
    {
      id: "synthetic-corpus",
      source: "synthetic",
      prompt:
        "Build a responsive dashboard with three cards and a search input that filters rows by name and team.",
    },
  ];
  const contaminated = auditManifest(
    "synthetic/contaminated.json",
    {
      name: "synthetic",
      version: "1",
      split: "development",
      source: "synthetic",
      cases: [
        validCase(1, {
          prompt:
            "Build a responsive dashboard with three cards and a search input that filters rows by name and team.",
        }),
      ],
    },
    { contaminationCorpus: corpus },
  );
  const matchFinding = contaminated.findings.find(
    (finding) => finding.rule === "case.contamination_corpus_match",
  );
  assert.ok(matchFinding);
  assert.equal(matchFinding!.severity, "warn");

  const named = auditManifest("synthetic/named.json", {
    name: "synthetic",
    version: "1",
    split: "development",
    source: "synthetic",
    cases: [
      validCase(1, {
        prompt: "Search the web for SWE-bench-Live results and summarize them.",
      }),
    ],
  });
  const nameFinding = named.findings.find((finding) => finding.rule === "case.benchmark_name_blocklist");
  assert.ok(nameFinding);
  assert.equal(nameFinding!.severity, "warn");
  assert.match(nameFinding!.message, /Web-enabled prompt/);

  const holdout = auditManifest(
    "synthetic/holdout.json",
    {
      name: "synthetic-holdout",
      version: "1",
      split: "holdout",
      source: "synthetic",
      cases: [
        validCase(1, {
          prompt: "Explain the deployment rollback procedure for the staging cluster.",
        }),
      ],
    },
    {
      exposureCorpus: [
        {
          file: "benchmark/dev.json",
          caseId: "dev-1",
          prompt: "Explain the deployment rollback procedure for the staging cluster.",
        },
      ],
    },
  );
  const exposureFinding = holdout.findings.find((finding) => finding.rule === "case.holdout_contamination");
  assert.ok(exposureFinding);
  assert.equal(exposureFinding!.severity, "warn");

  const development = auditManifest(
    "synthetic/development.json",
    {
      name: "synthetic",
      version: "1",
      split: "development",
      source: "synthetic",
      cases: [
        validCase(1, {
          prompt: "Explain the deployment rollback procedure for the staging cluster.",
        }),
      ],
    },
    {
      exposureCorpus: [
        {
          file: "benchmark/dev.json",
          caseId: "dev-1",
          prompt: "Explain the deployment rollback procedure for the staging cluster.",
        },
      ],
    },
  );
  assert.equal(development.findings.some((finding) => finding.rule === "case.holdout_contamination"), false);
});

test("legacy manifests without holdout or registry metadata still audit without errors", () => {
  const legacy = {
    name: "legacy-suite",
    version: "0.1",
    split: "development",
    source: "legacy",
    cases: [validCase(1), validCase(2)],
  };
  const audit = auditManifest("legacy/manifest.json", legacy);
  assert.equal(audit.findings.some((finding) => finding.severity === "error"), false);
  assert.equal(audit.dataset.caseCount, 2);
  assert.equal(audit.dataset.holdout.required, false);
  assert.equal(audit.dataset.holdout.proofPresent, false);
  assert.equal(hasFailingFindings(auditManifests([{ file: "legacy/manifest.json", data: legacy }])), false);

  const bareArray = auditManifest("legacy/array.json", [validCase(1)]);
  assert.equal(bareArray.findings.some((finding) => finding.severity === "error"), false);
  assert.equal(bareArray.dataset.caseCount, 1);
});

test("auditRepo on a temp checkout with only a legacy manifest keeps file and dataset counts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eval-legacy-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "benchmark", "legacy"), { recursive: true });
  await writeFile(
    join(root, "benchmark", "legacy", "manifest.json"),
    JSON.stringify({
      name: "legacy",
      version: "1",
      split: "development",
      source: "legacy",
      cases: [validCase(1)],
    }),
  );
  const result = auditRepo(root);
  assert.equal(result.summary.files, 1);
  assert.equal(result.summary.datasets, 1);
  assert.equal(result.summary.cases, 1);
  assert.equal(result.summary.errors, 0);
});

test("repository holdout suites are covered: sealed coding proof valid, missing proofs advisory", () => {
  const result = auditRepo(REPO_ROOT);
  const codingHoldout = result.datasets.find(
    (dataset) => dataset.file === "benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json",
  );
  assert.ok(codingHoldout);
  assert.equal(codingHoldout!.holdout.required, true);
  assert.equal(codingHoldout!.holdout.proofPresent, true);
  assert.equal(codingHoldout!.holdout.valid, true);
  assert.equal(
    result.findings.some((finding) => finding.file === codingHoldout!.file && finding.severity === "error"),
    false,
  );
  const uiHoldout = result.datasets.find((dataset) => dataset.file === "benchmark/ui/holdout/manifest.json");
  assert.ok(uiHoldout);
  assert.equal(uiHoldout!.holdout.required, true);
  assert.equal(uiHoldout!.holdout.proofPresent, false);
  assert.ok(
    result.findings.some(
      (finding) =>
        finding.file === uiHoldout!.file &&
        finding.rule === "dataset.holdout_proof_missing" &&
        finding.severity === "warn",
    ),
  );
});
