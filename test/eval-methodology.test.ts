/**
 * Eval-asset methodology audit tests: each rule gets a synthetic manifest,
 * alternate manifest shapes must not crash, and the actual repository manifests
 * get a smoke audit.
 *
 * 评测资产方法论审计测试：每条规则都有合成 manifest，替代 manifest 形态不得崩溃，
 * 并对仓库真实 manifest 做一次冒烟审计。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BUCKET_BALANCE_MIN_CASES,
  COUNT_THRESHOLDS,
  NEAR_DUPLICATE_THRESHOLD,
  auditManifest,
  auditManifests,
  auditRepo,
  countTier,
  discoverEvalAssets,
  hasFailingFindings,
  normalizePrompt,
  promptSimilarity,
} from "../src/eval/methodology.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function uniquePrompt(index: number): string {
  const left = Math.imul(index + 1, 2654435761) >>> 0;
  const right = Math.imul(index + 37, 2246822519) >>> 0;
  const mixed = (left ^ right) >>> 0;
  return `Synthetic evaluation scenario ${index}: ${left.toString(36)} ${right.toString(36)} ${mixed.toString(36)} requires distinct observable behavior for case ${index}.`;
}

function validCase(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `case-${index}`,
    prompt: uniquePrompt(index),
    expected: `result-${index}`,
    bucket: ["positive", "positive", "positive", "positive", "positive", "negative", "negative", "negative", "boundary", "boundary"][index % 10],
    difficulty: `L${(index % 5) + 1}`,
    source: "synthetic-suite",
    ...overrides,
  };
}

function dataset(cases: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "synthetic",
    version: "1.0.0",
    split: "development",
    source: "synthetic-suite",
    cases,
    ...extra,
  };
}

function rules(findings: ReturnType<typeof auditManifest>["findings"]): string[] {
  return findings.map((finding) => finding.rule);
}

test("required fields report missing id, prompt/input, expected, bucket, difficulty and provenance", () => {
  // 必填字段缺失时分别报告错误或警告，并接受套件专属别名字段。
  const audit = auditManifest(
    "synthetic/missing.json",
    dataset([
      {},
      {
        id: "no-prompt",
        expected: "pass",
        bucket: "positive",
        difficulty: "L1",
        source: "synthetic-suite",
      },
      {
        id: "no-expected",
        prompt: "Explain the migration",
        bucket: "positive",
        difficulty: "L1",
        source: "synthetic-suite",
      },
      {
        id: "no-bucket",
        prompt: "Explain the rollout",
        expected: "pass",
        difficulty: "L1",
        source: "synthetic-suite",
      },
      {
        id: "no-difficulty",
        prompt: "Explain the rollback",
        expected: "pass",
        bucket: "negative",
        source: "synthetic-suite",
      },
    ]),
  );

  assert.ok(audit.findings.some((finding) => finding.rule === "case.missing_id" && finding.severity === "error"));
  assert.ok(audit.findings.some((finding) => finding.rule === "case.missing_prompt" && finding.severity === "error"));
  assert.ok(audit.findings.some((finding) => finding.rule === "case.missing_expected" && finding.severity === "error"));
  assert.ok(audit.findings.some((finding) => finding.rule === "case.missing_bucket" && finding.severity === "warn"));
  assert.ok(audit.findings.some((finding) => finding.rule === "case.missing_difficulty" && finding.severity === "warn"));

  const noProvenance = auditManifest(
    "synthetic/no-provenance.json",
    { name: "no-source", version: "1", split: "development", cases: [validCase(1, { source: undefined })] },
  );
  assert.ok(noProvenance.findings.some((finding) => finding.rule === "case.missing_provenance" && finding.severity === "warn"));
  assert.ok(noProvenance.findings.some((finding) => finding.rule === "dataset.missing_metadata"));

  const aliases = auditManifest(
    "synthetic/aliases.json",
    dataset(
      [
        { id: "instruction", instruction: "Click the settings icon", bbox: [1, 2, 3, 4], source: "s" },
        { id: "question", question: "Which target is active?", mustInclude: ["production"], source: "s" },
        { id: "request", request: "Use pi-agent for review", expectedOutcome: "allowed", source: "s" },
        {
          id: "nested-step",
          step: { instructions: "Delete archived data", acceptanceCriteria: ["archive removed"] },
          expectedOutcome: "approval_required",
          source: "s",
        },
      ],
      { name: "aliases", version: "1", split: "development", source: "s" },
    ),
  );
  assert.equal(aliases.findings.some((finding) => finding.rule === "case.missing_prompt"), false);
  assert.equal(aliases.findings.some((finding) => finding.rule === "case.missing_expected"), false);
  assert.equal(aliases.dataset.caseCount, 4);
});

test("duplicate ids, normalized prompt duplicates, and near-duplicates are distinguished", () => {
  // 区分重复 id、规范化后的重复提示词，以及 8-gram Jaccard 近似重复。
  const duplicateIds = auditManifest(
    "synthetic/ids.json",
    dataset([
      validCase(1, { id: "same-id" }),
      validCase(2, { id: "same-id" }),
    ]),
  );
  const duplicateIdFindings = duplicateIds.findings.filter((finding) => finding.rule === "case.duplicate_id");
  assert.equal(duplicateIdFindings.length, 1);
  assert.equal(duplicateIdFindings[0]!.severity, "error");

  assert.equal(normalizePrompt("  Build\u00a0A  Pricing\nTABLE "), "build a pricing table");
  const duplicatePrompts = auditManifest(
    "synthetic/prompts.json",
    dataset([
      validCase(1, { prompt: "Build a pricing table with three cards" }),
      validCase(2, { prompt: "build  a pricing\nTABLE with three cards" }),
    ]),
  );
  const duplicatePromptFindings = duplicatePrompts.findings.filter((finding) => finding.rule === "case.duplicate_prompt");
  assert.equal(duplicatePromptFindings.length, 1);
  assert.equal(duplicatePromptFindings[0]!.severity, "warn");
  assert.equal(duplicatePrompts.dataset.duplicatePromptPairs, 1);

  const left = "Build a responsive dashboard with three cards and a search input that filters rows by name and team.";
  const right = "Build a responsive dashboard with three cards and a search input that filters rows by name and owner.";
  assert.ok(promptSimilarity(left, right) >= NEAR_DUPLICATE_THRESHOLD);
  assert.ok(promptSimilarity(left, "Explain the deployment rollback procedure for the staging cluster.") < NEAR_DUPLICATE_THRESHOLD);

  const near = auditManifest(
    "synthetic/near.json",
    dataset([
      validCase(1, { prompt: left }),
      validCase(2, { prompt: right }),
      validCase(3, { prompt: "Explain the deployment rollback procedure for the staging cluster." }),
    ]),
  );
  const nearFindings = near.findings.filter((finding) => finding.rule === "case.near_duplicate");
  assert.equal(nearFindings.length, 1);
  assert.equal(nearFindings[0]!.severity, "warn");
  assert.equal(nearFindings[0]!.caseId, "case-2");
  assert.equal(near.dataset.nearDuplicatePairs, 1);
});

test("invalid bucket and difficulty are errors while valid values are case-insensitive", () => {
  // 非法 bucket/difficulty 为错误；合法值大小写不敏感。
  const audit = auditManifest(
    "synthetic/invalid-enums.json",
    dataset([
      validCase(1, { bucket: "unsure", difficulty: "L6" }),
      validCase(2, { bucket: "Positive", difficulty: "l2" }),
    ]),
  );
  const invalidBucket = audit.findings.filter((finding) => finding.rule === "case.invalid_bucket");
  const invalidDifficulty = audit.findings.filter((finding) => finding.rule === "case.invalid_difficulty");
  assert.equal(invalidBucket.length, 1);
  assert.equal(invalidBucket[0]!.severity, "error");
  assert.equal(invalidDifficulty.length, 1);
  assert.equal(invalidDifficulty[0]!.severity, "error");
  assert.equal(audit.dataset.buckets.positive, 1);
  assert.equal(audit.dataset.buckets.invalid, 1);
  assert.equal(audit.dataset.difficulties.L2, 1);
  assert.equal(audit.dataset.difficulties.invalid, 1);
});

test("bucket balance is advisory 5:3:2 and count thresholds are informational", () => {
  // 桶平衡按 5:3:2 建议检查；数量阈值只给信息级提示，不产生硬错误。
  assert.equal(countTier(COUNT_THRESHOLDS.smoke - 1), "below-smoke");
  assert.equal(countTier(COUNT_THRESHOLDS.smoke), "smoke");
  assert.equal(countTier(COUNT_THRESHOLDS.regression), "regression");
  assert.equal(countTier(COUNT_THRESHOLDS.gate), "gate");

  const balancedCases = Array.from({ length: BUCKET_BALANCE_MIN_CASES }, (_, index) =>
    validCase(index, {
      bucket: index < 5 ? "positive" : index < 8 ? "negative" : "boundary",
    }),
  );
  const balanced = auditManifest("synthetic/balanced.json", dataset(balancedCases));
  assert.equal(balanced.findings.some((finding) => finding.rule === "dataset.bucket_balance"), false);
  const countFinding = balanced.findings.find((finding) => finding.rule === "dataset.count_threshold");
  assert.ok(countFinding);
  assert.equal(countFinding!.severity, "info");
  assert.equal(countFinding!.message.includes("30 smoke / 100 regression / 300 gate"), true);
  assert.equal(hasFailingFindings(auditManifests([{ file: "synthetic/balanced.json", data: dataset(balancedCases) }])), false);

  const unbalancedCases = Array.from({ length: BUCKET_BALANCE_MIN_CASES }, (_, index) =>
    validCase(index, { bucket: "positive" }),
  );
  const unbalanced = auditManifest("synthetic/unbalanced.json", dataset(unbalancedCases));
  const balanceFinding = unbalanced.findings.find((finding) => finding.rule === "dataset.bucket_balance");
  assert.ok(balanceFinding);
  assert.equal(balanceFinding!.severity, "warn");
  assert.equal(balanceFinding!.message.includes("5:3:2"), true);
});

test("fixed/rotating split metadata is reported from dataset and case declarations", () => {
  // 固定/轮换切分从数据集或用例声明推导，并报告缺失或不完整。
  const declared = auditManifest(
    "synthetic/split-declared.json",
    dataset([validCase(1), validCase(2)], {
      fixed: ["case-1"],
      rotating: ["case-2"],
    }),
  );
  assert.deepEqual(declared.dataset.fixedRotating, {
    declared: true,
    fixed: 1,
    rotating: 1,
    source: "dataset",
  });
  assert.equal(declared.findings.some((finding) => finding.rule.startsWith("dataset.fixed_rotating")), false);

  const caseLabeled = auditManifest(
    "synthetic/split-cases.json",
    dataset([
      validCase(1, { split: "fixed" }),
      validCase(2, { split: "rotating" }),
    ], { split: undefined }),
  );
  assert.equal(caseLabeled.dataset.fixedRotating.declared, true);
  assert.equal(caseLabeled.dataset.fixedRotating.source, "cases");
  assert.equal(caseLabeled.dataset.fixedRotating.fixed, 1);
  assert.equal(caseLabeled.dataset.fixedRotating.rotating, 1);
  assert.equal(caseLabeled.findings.some((finding) => finding.rule === "dataset.fixed_rotating_missing"), false);

  const missing = auditManifest(
    "synthetic/split-missing.json",
    dataset([validCase(1)]),
  );
  assert.ok(missing.findings.some((finding) => finding.rule === "dataset.fixed_rotating_missing" && finding.severity === "warn"));

  const incomplete = auditManifest(
    "synthetic/split-incomplete.json",
    dataset([validCase(1), validCase(2)], { fixed: ["case-1", "case-2"], rotating: [] }),
  );
  assert.ok(incomplete.findings.some((finding) => finding.rule === "dataset.fixed_rotating_incomplete" && finding.severity === "warn"));
});

test("alternate manifest shapes are handled without crashing", () => {
  // 替代 manifest 形态不得崩溃，并能推导合理计数。
  const shapes: Array<{ file: string; data: unknown; rule?: string }> = [
    {
      file: "array.json",
      data: [validCase(1), { id: "alias", instruction: "Do the thing", bbox: [0, 0, 1, 1], source: "s" }],
    },
    { file: "tasks.json", data: { tasks: [validCase(1)] } },
    { file: "probes.json", data: { probes: [{ id: "p", prompt: "Check", expect: { mustInclude: ["x"] } }] } },
    {
      file: "scenarios.json",
      data: {
        scenarios: [
          {
            id: "s",
            sessions: ["Remember this"],
            question: "What should be remembered?",
            mustInclude: ["Remember"],
          },
        ],
      },
    },
    { file: "object-cases.json", data: { cases: { one: "pass", two: "fail" } }, rule: "dataset.no_case_collection" },
    { file: "entries.json", data: { entries: [{ file: "x", rule: "allow" }] }, rule: "dataset.no_case_collection" },
    { file: "null.json", data: null, rule: "dataset.no_case_collection" },
    { file: "primitive.json", data: "just text", rule: "dataset.no_case_collection" },
    { file: "empty.json", data: { cases: [] }, rule: "dataset.empty" },
  ];

  const audit = auditManifests(
    shapes.map(({ file, data }) => ({ file, data })),
  );
  assert.equal(audit.summary.files, shapes.length);
  assert.equal(audit.summary.errors, 0);
  for (const shape of shapes) {
    const summary = audit.datasets.find((entry) => entry.file === shape.file);
    assert.ok(summary, `missing summary for ${shape.file}`);
    if (shape.rule !== undefined) {
      assert.ok(
        audit.findings.some((finding) => finding.file === shape.file && finding.rule === shape.rule),
        `expected ${shape.rule} for ${shape.file}`,
      );
    }
  }
  assert.equal(audit.datasets.find((entry) => entry.file === "array.json")!.caseCount, 2);
  assert.equal(audit.datasets.find((entry) => entry.file === "tasks.json")!.caseCount, 1);
  assert.equal(audit.datasets.find((entry) => entry.file === "probes.json")!.caseCount, 1);
  assert.equal(audit.datasets.find((entry) => entry.file === "scenarios.json")!.caseCount, 1);
  assert.equal(audit.datasets.find((entry) => entry.file === "object-cases.json")!.caseCount, 0);
  assert.equal(audit.datasets.find((entry) => entry.file === "entries.json")!.caseCount, 0);

  const invalidEntry = auditManifest("synthetic/non-object-entry.json", dataset([null, "text"]));
  assert.equal(invalidEntry.findings.filter((finding) => finding.rule === "case.invalid_entry").length, 2);
});

test("actual repository manifests and gate fixtures pass a smoke audit without structural errors", () => {
  // 仓库真实 manifest 与门禁夹具的冒烟审计：关键文件均可读取，且不存在结构性错误。
  const assets = discoverEvalAssets(REPO_ROOT);
  for (const expected of [
    "benchmark/ui/manifest.json",
    "benchmark/grounding/manifest.json",
    "benchmark/persistence/manifest.json",
    "benchmark/integrity/manifest.json",
    "benchmark/coding/manifest.json",
    "benchmark/gate/memory-cases.json",
    "benchmark/gate/policy-cases.json",
    "benchmark/gate/routing-cases.json",
    "benchmark/gate/verdict-cases.json",
  ]) {
    assert.ok(assets.includes(expected), `expected discovered eval asset ${expected}`);
  }

  const result = auditRepo(REPO_ROOT);
  assert.equal(result.summary.files, assets.length);
  assert.ok(result.summary.datasets >= 12);
  assert.ok(result.summary.cases >= 250);
  assert.equal(result.findings.some((finding) => finding.rule === "dataset.invalid_json"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_id"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_prompt"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_expected"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.invalid_entry"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_bucket"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_difficulty"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "case.missing_provenance"), false);
  assert.equal(result.findings.some((finding) => finding.rule === "dataset.missing_metadata"), false);
  assert.equal(result.summary.findings, result.findings.length);
  assert.equal(
    result.summary.errors,
    result.findings.filter((finding) => finding.severity === "error").length,
  );
  for (const file of [
    "benchmark/ui/manifest.json",
    "benchmark/grounding/manifest.json",
    "benchmark/persistence/manifest.json",
    "benchmark/integrity/manifest.json",
    "benchmark/coding/manifest.json",
  ]) {
    const summary = result.datasets.find((dataset) => dataset.file === file);
    assert.ok(summary && summary.caseCount > 0, `expected cases in ${file}`);
  }
  assert.equal(result.datasets.find((dataset) => dataset.file === "benchmark/gate/baseline.json")!.caseCount, 0);
  assert.equal(result.datasets.find((dataset) => dataset.file === "benchmark/gate/test-lint-allow.json")!.caseCount, 0);

  const cliOutput = execFileSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/eval-audit.mjs", "--json", "--root", REPO_ROOT],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  const cliResult = JSON.parse(cliOutput) as typeof result;
  assert.equal(cliResult.summary.files, result.summary.files);
  assert.equal(cliResult.summary.cases, result.summary.cases);
  assert.equal(hasFailingFindings(cliResult), false);
});

test("declared fixed/rotating membership reflects provenance splits and keeps rotating-only tiers visible", () => {
  // 固定/轮换成员按真实来源切分声明，纯轮换层级保留不完整切分警告。
  const result = auditRepo(REPO_ROOT);
  const declared: Array<[string, number, number]> = [
    ["benchmark/coding/manifest.json", 12, 8],
    ["benchmark/coding/breadth/manifest.json", 34, 16],
    ["benchmark/coding/manifest-v1.json", 1, 2],
    ["benchmark/voice/manifest.json", 4, 16],
    ["benchmark/gate/routing-cases.json", 6, 40],
  ];
  for (const [file, fixed, rotating] of declared) {
    const summary = result.datasets.find((dataset) => dataset.file === file);
    assert.ok(summary, `missing dataset summary for ${file}`);
    assert.equal(summary!.fixedRotating.declared, true, `${file} must declare fixed/rotating`);
    assert.equal(summary!.fixedRotating.fixed, fixed, `${file} fixed count`);
    assert.equal(summary!.fixedRotating.rotating, rotating, `${file} rotating count`);
    assert.equal(
      result.findings.some((finding) => finding.file === file && finding.rule.startsWith("dataset.fixed_rotating")),
      false,
      `${file} should not warn about fixed/rotating`,
    );
  }
  for (const file of [
    "benchmark/coding/hard/manifest.json",
    "benchmark/coding/extreme/manifest.json",
    "benchmark/coding/brutal/manifest.json",
    "benchmark/coding/multi/manifest.json",
    "benchmark/doctranslate/manifest.json",
  ]) {
    const summary = result.datasets.find((dataset) => dataset.file === file);
    assert.ok(summary, `missing dataset summary for ${file}`);
    assert.equal(summary!.fixedRotating.declared, true, `${file} must declare rotating-only membership`);
    assert.equal(summary!.fixedRotating.fixed, 0, `${file} fixed count`);
    assert.ok((summary!.fixedRotating.rotating ?? 0) > 0, `${file} rotating count`);
    assert.ok(
      result.findings.some(
        (finding) =>
          finding.file === file
          && finding.rule === "dataset.fixed_rotating_incomplete"
          && finding.severity === "warn",
      ),
      `${file} should keep the incomplete-split warning`,
    );
  }
  const selector = result.datasets.find(
    (dataset) => dataset.file === "benchmark/computer-use-long/manifest.authority.json",
  );
  assert.ok(selector);
  assert.equal(selector!.holdout.required, false);
  assert.equal(
    result.findings.some(
      (finding) =>
        finding.file === selector!.file && finding.rule === "dataset.holdout_proof_missing",
    ),
    false,
  );
});
