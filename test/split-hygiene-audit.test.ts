import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const AUDIT_SCRIPT = join(REPO_ROOT, "scripts", "eval-audit.mjs");

function runEvalAudit(args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", AUDIT_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-split-hygiene-audit-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeFixture(root: string): Promise<void> {
  const uiDirectory = join(root, "benchmark", "ui");
  const holdoutDirectory = join(uiDirectory, "holdout");
  const gateDirectory = join(root, "benchmark", "gate");
  await mkdir(holdoutDirectory, { recursive: true });
  await mkdir(gateDirectory, { recursive: true });
  await writeFile(join(uiDirectory, "manifest.json"), JSON.stringify({
    format: "clone-eval-v1",
    name: "fixture-dev",
    split: "development",
    tasks: [
      {
        id: "dev-1",
        prompt: "Build a pricing table with columns and filters",
        expected: "pricing table",
        bucket: "positive",
        difficulty: "L1",
        familyId: "shared-family",
      },
      {
        id: "dev-2",
        prompt: "A distinct development prompt about backups and retention policies",
        expected: "backup policy",
        bucket: "positive",
        difficulty: "L2",
      },
    ],
  }, null, 2));
  await writeFile(join(holdoutDirectory, "manifest.json"), JSON.stringify({
    format: "clone-eval-v1",
    name: "fixture-holdout",
    split: "holdout",
    tasks: [
      {
        id: "holdout-1",
        prompt: "  build   a PRICING table with columns and filters",
        expected: "pricing table",
        bucket: "positive",
        difficulty: "L1",
        familyId: "shared-family",
      },
      {
        id: "holdout-2",
        prompt: "A completely different holdout prompt about observability and alerts",
        expected: "alerts",
        bucket: "positive",
        difficulty: "L2",
      },
    ],
  }, null, 2));
  // EN: A gate fixture without split metadata becomes an unknown-split warning, not clean.
  // 中文：没有 split 元数据的门禁夹具会变成 unknown split 警告，而不是干净。
  await writeFile(join(gateDirectory, "unknown-cases.json"), JSON.stringify({
    schemaVersion: 1,
    cases: [{
      id: "unknown-1",
      prompt: "An unrelated gate prompt with no split metadata at all",
      expected: "gate result",
      bucket: "positive",
      difficulty: "L1",
    }],
  }, null, 2));
}

// EN: Help must advertise the opt-in flag without changing the existing option names.
// 中文：帮助必须展示 opt-in 参数，同时保留既有参数名。
test("help documents --split-hygiene alongside existing options", () => {
  const result = runEvalAudit(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--split-hygiene/);
  assert.match(result.stdout, /--json/);
  assert.match(result.stdout, /--strict/);
});

// EN: Default output/exit stays unchanged; the flag adds split findings and fails only on leak errors (or warnings with --strict).
// 中文：默认输出/退出保持不变；新参数追加 split 发现，仅泄漏错误（或 --strict 下警告）导致失败。
test("--split-hygiene reports cross-split leaks while the default path stays unchanged", async (t) => {
  const root = await tempDir(t);
  await writeFixture(root);

  const defaultJson = runEvalAudit(["--json", "--root", root]);
  assert.equal(defaultJson.status, 0);
  const defaultResult = JSON.parse(defaultJson.stdout) as {
    summary: { errors: number };
    splitHygiene?: unknown;
  };
  assert.equal(defaultResult.summary.errors, 0);
  assert.equal(Object.hasOwn(defaultResult, "splitHygiene"), false);

  const defaultText = runEvalAudit(["--root", root]);
  assert.equal(defaultText.status, 0);
  assert.equal(defaultText.stdout.includes("Split hygiene audit"), false);

  const flaggedJson = runEvalAudit(["--split-hygiene", "--json", "--root", root]);
  assert.equal(flaggedJson.status, 1);
  const flagged = JSON.parse(flaggedJson.stdout) as {
    summary: { errors: number };
    splitHygiene: {
      files: number;
      parsedFiles: number;
      skippedFiles: number;
      findings: Array<{ rule: string }>;
      summary: {
        errors: number;
        warnings: number;
        findings: number;
        unknownSplitCases: number;
        exactPromptDuplicates: number;
        sharedIdentifiers: number;
      };
    };
  };
  assert.equal(flagged.summary.errors, 0);
  assert.equal(flagged.splitHygiene.files, 3);
  assert.equal(flagged.splitHygiene.parsedFiles, 3);
  assert.equal(flagged.splitHygiene.skippedFiles, 0);
  assert.equal(flagged.splitHygiene.summary.errors, 2);
  assert.equal(flagged.splitHygiene.summary.warnings, 1);
  assert.equal(flagged.splitHygiene.summary.findings, 3);
  assert.equal(flagged.splitHygiene.summary.unknownSplitCases, 1);
  assert.equal(flagged.splitHygiene.summary.exactPromptDuplicates, 1);
  assert.equal(flagged.splitHygiene.summary.sharedIdentifiers, 1);
  assert.equal(flagged.splitHygiene.findings.some((finding) => finding.rule === "case.exact_prompt_cross_split"), true);
  assert.equal(flagged.splitHygiene.findings.some((finding) => finding.rule === "case.shared_identifier_cross_split"), true);
  assert.equal(flagged.splitHygiene.findings.some((finding) => finding.rule === "case.missing_split"), true);

  const flaggedText = runEvalAudit(["--split-hygiene", "--root", root]);
  assert.equal(flaggedText.status, 1);
  assert.match(flaggedText.stdout, /Split hygiene audit/);
  assert.match(flaggedText.stdout, /Errors: 2  Warnings: 1  Findings: 3/);
  assert.match(flaggedText.stdout, /Unknown split: 1/);
});

// EN: With no leak errors, the flag stays green unless --strict promotes hygiene warnings.
// 中文：没有泄漏错误时，新参数保持成功；只有 --strict 才把卫生警告提升为失败。
test("--split-hygiene only fails warnings when --strict is requested", async (t) => {
  const root = await tempDir(t);
  const directory = join(root, "benchmark", "gate");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "unknown-cases.json"), JSON.stringify({
    schemaVersion: 1,
    cases: [{
      id: "only-unknown",
      prompt: "A single prompt with no split metadata and no cross-split leak",
      expected: "gate result",
      bucket: "positive",
      difficulty: "L1",
    }],
  }, null, 2));

  const flagOnly = runEvalAudit(["--split-hygiene", "--json", "--root", root]);
  assert.equal(flagOnly.status, 0);
  const parsed = JSON.parse(flagOnly.stdout) as {
    splitHygiene: { summary: { errors: number; warnings: number; unknownSplitCases: number } };
  };
  assert.equal(parsed.splitHygiene.summary.errors, 0);
  assert.equal(parsed.splitHygiene.summary.warnings, 1);
  assert.equal(parsed.splitHygiene.summary.unknownSplitCases, 1);

  const strict = runEvalAudit(["--split-hygiene", "--strict", "--json", "--root", root]);
  assert.equal(strict.status, 1);
  const strictResult = JSON.parse(strict.stdout) as { splitHygiene: { summary: { errors: number; warnings: number } } };
  assert.equal(strictResult.splitHygiene.summary.errors, 0);
  assert.equal(strictResult.splitHygiene.summary.warnings, 1);
});
