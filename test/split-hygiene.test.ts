import assert from "node:assert/strict";
import test from "node:test";

import { analyzeSplitHygiene } from "../src/eval/split-hygiene.ts";

const NEAR_LEFT = "Build a responsive dashboard with three cards and a search input that filters rows by name and team.";
const NEAR_RIGHT = "Build a responsive dashboard with three cards and a search input that filters rows by name and owner.";

test("identical normalized prompts across splits leak, while same-split duplicates do not", () => {
  const cross = analyzeSplitHygiene({
    cases: [
      { id: "dev-exact", prompt: "  Build\u00a0a  Pricing\nTABLE  ", split: "development" },
      { id: "holdout-exact", prompt: "build a pricing table", split: "holdout" },
    ],
  });
  assert.deepEqual(cross.findings, [{
    severity: "error",
    rule: "case.exact_prompt_cross_split",
    caseIds: ["dev-exact", "holdout-exact"],
    splits: ["development", "holdout"],
    message: 'Normalized prompts for "dev-exact" (development) and "holdout-exact" (holdout) are identical across splits.',
  }]);
  assert.equal(cross.summary.exactPromptDuplicates, 1);
  assert.equal(cross.summary.clean, false);

  const same = analyzeSplitHygiene({
    cases: [
      { id: "dev-a", prompt: "Build a pricing table", split: "development" },
      { id: "dev-b", prompt: "build  a pricing\nTABLE", split: "dev" },
    ],
  });
  assert.deepEqual(same.findings, []);
  assert.equal(same.summary.knownSplitCases, 2);
  assert.equal(same.summary.unknownSplitCases, 0);
  assert.equal(same.summary.clean, true);
});

test("near-duplicate prompts leak only across different splits", () => {
  const cross = analyzeSplitHygiene({
    tasks: [
      { id: "dev-near", prompt: NEAR_LEFT, split: "development" },
      { id: "holdout-near", prompt: NEAR_RIGHT, split: "holdout" },
    ],
  });
  assert.equal(cross.summary.nearPromptDuplicates, 1);
  assert.equal(cross.summary.exactPromptDuplicates, 0);
  const finding = cross.findings[0]!;
  assert.equal(finding.rule, "case.near_duplicate_prompt_cross_split");
  assert.equal(finding.severity, "warn");
  assert.deepEqual(finding.caseIds, ["dev-near", "holdout-near"]);
  assert.deepEqual(finding.splits, ["development", "holdout"]);
  assert.ok((finding.similarity ?? 0) >= 0.6);

  const same = analyzeSplitHygiene({
    tasks: [
      { id: "dev-left", prompt: NEAR_LEFT, split: "development" },
      { id: "dev-right", prompt: NEAR_RIGHT, split: "dev" },
    ],
  });
  assert.equal(same.summary.nearPromptDuplicates, 0);
  assert.equal(same.summary.findings, 0);
});

test("shared family, group and source provenance identifiers leak across splits", () => {
  const report = analyzeSplitHygiene({
    tasks: [
      { id: "dev-family", prompt: "Quarterly compliance checklist for maritime freight invoices and customs declarations in Warsaw.", split: "development", familyId: "Fam-A" },
      { id: "holdout-family", prompt: "Mobile app onboarding tutorial with animated illustrations and offline persistence.", split: "holdout", familyId: "fam-a" },
      { id: "dev-group", prompt: "Database migration rollback drill for nightly inventory snapshots.", split: "development", groupId: "GRP-7" },
      { id: "rotating-group", prompt: "Marketing campaign localization review for Japanese product launch.", split: "rotating", groupId: "grp-7" },
      { id: "dev-provenance", prompt: "Accessibility audit of keyboard navigation inside a data grid.", split: "development", provenance: { sourceId: "src-99" } },
      { id: "holdout-provenance", prompt: "Financial option pricing calculator with implied volatility solver.", split: "holdout", provenance: { sourceId: "SRC-99" } },
      { id: "dev-source", prompt: "Customer support triage rubric for escalated billing disputes.", split: "development", source: "origin-shared" },
      { id: "holdout-source", prompt: "Weather station telemetry parser for compressed binary frames.", split: "holdout", source: "ORIGIN-SHARED" },
    ],
  });
  assert.equal(report.summary.sharedIdentifiers, 4);
  assert.equal(report.summary.exactPromptDuplicates, 0);
  assert.ok(report.findings.every((finding) => finding.rule === "case.shared_identifier_cross_split" && finding.severity === "error"));
  assert.deepEqual(new Set(report.findings.map((finding) => finding.identifier?.kind)), new Set([
    "familyId",
    "groupId",
    "provenance.sourceId",
    "source",
  ]));

  const same = analyzeSplitHygiene({
    cases: [
      { id: "dev-one", prompt: "one distinct prompt", split: "development", groupId: "same-group" },
      { id: "dev-two", prompt: "two distinct prompt", split: "dev", groupId: "same-group" },
    ],
  });
  assert.equal(same.summary.sharedIdentifiers, 0);
  assert.equal(same.summary.findings, 0);
});

test("missing split is reported as unknown rather than clean", () => {
  const report = analyzeSplitHygiene({
    probes: [
      { id: "known", prompt: "same question", split: "development" },
      { id: "missing", prompt: "same question" },
    ],
  });
  assert.deepEqual(report.findings.map((finding) => ({
    rule: finding.rule,
    severity: finding.severity,
    caseIds: finding.caseIds,
    splits: finding.splits,
  })), [{
    rule: "case.missing_split",
    severity: "warn",
    caseIds: ["missing"],
    splits: ["unknown"],
  }]);
  assert.equal(report.summary.unknownSplitCases, 1);
  assert.equal(report.summary.missingSplits, 1);
  assert.equal(report.summary.exactPromptDuplicates, 0);
  assert.equal(report.summary.clean, false);

  const bare = analyzeSplitHygiene([
    { id: "bare-a", prompt: "duplicate in unknown split" },
    { id: "bare-b", prompt: "duplicate in unknown split" },
  ]);
  assert.equal(bare.summary.unknownSplitCases, 2);
  assert.equal(bare.summary.missingSplits, 2);
  assert.equal(bare.summary.exactPromptDuplicates, 0);
  assert.equal(bare.summary.clean, false);
});

test("dataset-level split metadata applies and fixed/rotating membership overrides it", () => {
  const metadataOnly = analyzeSplitHygiene({
    dataset: { split: "holdout" },
    scenarios: [
      { id: "scenario-1", prompt: "A distinct scenario prompt with enough words." },
      { id: "scenario-2", prompt: "A completely different scenario prompt with other words." },
    ],
  });
  assert.equal(metadataOnly.summary.knownSplitCases, 2);
  assert.equal(metadataOnly.summary.unknownSplitCases, 0);
  assert.equal(metadataOnly.summary.clean, true);

  const fixedRotating = analyzeSplitHygiene({
    split: "fixed",
    fixed: ["fixed-case"],
    rotating: ["rotating-case"],
    cases: [
      { id: "rotating-case", prompt: "cross split shared prompt", familyId: "fam-cross" },
      { id: "fixed-case", prompt: "cross split shared prompt", familyId: "fam-cross" },
    ],
  });
  assert.equal(fixedRotating.summary.exactPromptDuplicates, 1);
  assert.equal(fixedRotating.summary.sharedIdentifiers, 1);
  assert.ok(fixedRotating.findings.every((finding) => (
    finding.caseIds[0] === "fixed-case"
    && finding.caseIds[1] === "rotating-case"
    && finding.splits[0] === "fixed"
    && finding.splits[1] === "rotating"
  )));
});

test("normalization handles Chinese full-width spacing and English case folding", () => {
  const report = analyzeSplitHygiene({
    cases: [
      { id: "zh-development", prompt: "检查\u3000发布清单，并确认版本号", split: "development" },
      { id: "zh-holdout", prompt: "  检查 发布清单，并确认版本号\n", split: "holdout" },
      { id: "en-development", prompt: "Release Ｃhecklist", split: "development" },
      { id: "en-holdout", prompt: "release checklist", split: "holdout" },
    ],
  });
  assert.equal(report.summary.exactPromptDuplicates, 2);
  assert.deepEqual(report.findings.map((finding) => finding.caseIds), [
    ["en-development", "en-holdout"],
    ["zh-development", "zh-holdout"],
  ]);
});

test("findings are ordered deterministically regardless of input order", () => {
  const cases = [
    { id: "zeta-exact", prompt: "A shared exact prompt", split: "development", groupId: "g-shared" },
    { id: "alpha-exact", prompt: "a shared exact prompt", split: "holdout", groupId: "g-shared" },
    { id: "missing-split", prompt: "A unique missing split prompt with several words." },
  ];
  const forward = analyzeSplitHygiene({ cases });
  const reversed = analyzeSplitHygiene({ cases: [...cases].reverse() });
  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward.findings.map((finding) => finding.rule), [
    "case.exact_prompt_cross_split",
    "case.shared_identifier_cross_split",
    "case.missing_split",
  ]);
  assert.deepEqual(forward.findings[0]!.caseIds, ["alpha-exact", "zeta-exact"]);
});
