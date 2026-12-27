#!/usr/bin/env node
/**
 * Eval-asset methodology audit — `node --experimental-strip-types scripts/eval-audit.mjs`.
 *
 * Audits benchmark manifests, registered TS/MJS suites and gate fixtures for
 * required case fields, duplicates, near-duplicates, bucket balance, difficulty
 * distribution, fixed/rotating split metadata, holdout proofs, contamination
 * corpus matches, benchmark-name blocklist hits and advisory size thresholds.
 * The rules live in src/eval/methodology.ts; this file only reads arguments,
 * loads assets, prints the report, and chooses the exit code.
 *
 * 评测资产方法论审计——`node --experimental-strip-types scripts/eval-audit.mjs`。
 *
 * 审计 benchmark manifest、已注册的 TS/MJS 套件与门禁夹具中的必填字段、重复、近似重复、
 * 桶平衡、难度分布、固定/轮换切分元数据、holdout 证明、污染语料匹配、基准名称黑名单命中
 * 与建议规模阈值。规则位于 src/eval/methodology.ts；本文件只负责读取参数、加载资产、
 * 打印报告与决定退出码。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  auditRepo,
  discoverEvalAssets,
  formatMethodologyReport,
  hasFailingFindings,
} from "../src/eval/methodology.ts";
import { analyzeSplitHygiene } from "../src/eval/split-hygiene.ts";

const HELP = `Usage: node --experimental-strip-types scripts/eval-audit.mjs [root] [options]

Audit benchmark manifests, registered TS/MJS suites, gate fixtures, holdout
proofs and contamination corpus matches for eval-asset methodology.

Options:
  --json          print the structured audit result as JSON
  --strict        also exit non-zero when warning-severity findings exist
  --split-hygiene also run cross-split prompt/identifier checks
  --root <dir>    repository root to audit (default: current directory)
  --help, -h      show this help

Exit code is 0 unless error-severity findings exist; --split-hygiene includes leak
errors; --strict also fails warnings.
`;

let root = process.cwd();
let rootSet = false;
let json = false;
let strict = false;
let splitHygiene = false;
const HYGIENE_COLLECTION_KEYS = ["cases", "tasks", "probes", "scenarios", "items", "examples", "samples"];

const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    process.exit(0);
  }
  if (arg === "--json") {
    json = true;
    continue;
  }
  if (arg === "--strict") {
    strict = true;
    continue;
  }
  if (arg === "--split-hygiene") {
    splitHygiene = true;
    continue;
  }
  if (arg === "--root") {
    const value = args[index + 1];
    if (value === undefined) {
      console.error("--root requires a directory");
      process.exit(2);
    }
    root = resolve(process.cwd(), value);
    rootSet = true;
    index += 1;
    continue;
  }
  if (arg.startsWith("--root=")) {
    root = resolve(process.cwd(), arg.slice("--root=".length));
    rootSet = true;
    continue;
  }
  if (arg.startsWith("-")) {
    console.error(`Unknown option: ${arg}\n\n${HELP}`);
    process.exit(2);
  }
  if (rootSet) {
    console.error(`Unexpected extra root argument: ${arg}\n\n${HELP}`);
    process.exit(2);
  }
  root = resolve(process.cwd(), arg);
  rootSet = true;
}

if (!existsSync(root) || !statSync(root).isDirectory()) {
  console.error(`Not a directory: ${root}`);
  process.exit(2);
}

const result = auditRepo(root);
const hygiene = splitHygiene ? auditSplitHygiene(root) : undefined;
if (json) {
  const output = hygiene === undefined ? result : { ...result, splitHygiene: hygiene };
  console.log(JSON.stringify(output, null, 2));
} else {
  console.log(formatMethodologyReport(result));
  if (hygiene !== undefined) {
    console.log(`\n${formatSplitHygieneReport(hygiene)}`);
  }
}
const hygieneFails = hygiene !== undefined && (
  hygiene.summary.errors > 0 || (strict && hygiene.summary.warnings > 0)
);
process.exitCode = hasFailingFindings(result, strict) || hygieneFails ? 1 : 0;

/**
 * Collect all discovered manifests into one split-hygiene case stream while
 * preserving each manifest's dataset-level split and fixed/rotating membership.
 * 将所有已发现 manifest 汇总为一条 split 卫生用例流，同时保留各 manifest 的数据集级
 * split 与 fixed/rotating 成员关系。
 */
function auditSplitHygiene(rootDirectory) {
  const files = discoverEvalAssets(rootDirectory);
  const cases = [];
  let parsedFiles = 0;
  let skippedFiles = 0;
  for (const file of files) {
    let data;
    try {
      data = JSON.parse(readFileSync(join(rootDirectory, file), "utf8"));
      parsedFiles += 1;
    } catch {
      skippedFiles += 1;
      continue;
    }
    cases.push(...hygieneCases(data));
  }
  const report = analyzeSplitHygiene({ cases });
  return {
    files: files.length,
    parsedFiles,
    skippedFiles,
    findings: report.findings,
    summary: report.summary,
  };
}

function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function hygieneSplit(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const split = String(value).trim();
  return split.length > 0 ? split : null;
}

function hygieneDatasetSplit(data) {
  const record = asRecord(data);
  if (record === null) return null;
  const nested = (key) => {
    const value = asRecord(record[key]);
    return value === null ? null : value;
  };
  for (const item of [record, nested("dataset"), nested("metadata")]) {
    if (item === null) continue;
    for (const key of ["split", "datasetSplit"]) {
      const split = hygieneSplit(item[key]);
      if (split !== null) return split;
    }
  }
  return null;
}

function hygieneSplitIds(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string" || typeof item === "number") return [String(item)];
      const record = asRecord(item);
      return record !== null && record.id !== undefined && record.id !== null && String(record.id).trim().length > 0
        ? [String(record.id)]
        : [];
    });
  }
  const record = asRecord(value);
  if (record === null) return [];
  if (Array.isArray(record.ids)) return hygieneSplitIds(record.ids);
  if (Array.isArray(record.cases)) return hygieneSplitIds(record.cases);
  return [];
}

function hygieneMembership(data) {
  const membership = new Map();
  const record = asRecord(data);
  if (record === null) return membership;
  const splitRecord = asRecord(record.split);
  const records = [
    record,
    asRecord(record.dataset),
    asRecord(record.metadata),
    asRecord(record.splits),
    splitRecord,
  ];
  for (const item of records) {
    if (item === null) continue;
    for (const [keys, split] of [
      [["fixed", "fixedSplit", "fixedIds"], "fixed"],
      [["rotating", "rotatingSplit", "rotatingIds"], "rotating"],
    ]) {
      for (const key of keys) {
        for (const id of hygieneSplitIds(item[key])) {
          if (!membership.has(id)) membership.set(id, split);
        }
      }
    }
  }
  return membership;
}

function hygieneCases(data) {
  if (Array.isArray(data)) return data;
  const record = asRecord(data);
  if (record === null) return [];
  const fallbackSplit = hygieneDatasetSplit(record);
  const membership = hygieneMembership(record);
  const rawCases = HYGIENE_COLLECTION_KEYS.flatMap((key) => (
    Array.isArray(record[key]) ? record[key] : []
  ));
  return rawCases.map((raw, index) => {
    const item = asRecord(raw);
    if (item === null) return raw;
    for (const key of ["split", "datasetSplit", "splitName"]) {
      if (hygieneSplit(item[key]) !== null) return item;
    }
    if (item.fixed === true || item.rotating === true) return item;
    const rawId = item.id;
    const id = (typeof rawId === "string" && rawId.trim().length > 0) || typeof rawId === "number"
      ? String(rawId).trim()
      : `case-${index + 1}`;
    const member = membership.get(id);
    if (member !== undefined) return { ...item, split: member };
    if (fallbackSplit !== null) return { ...item, split: fallbackSplit };
    return item;
  });
}

function formatSplitHygieneReport(report) {
  const summary = report.summary;
  const lines = [
    "Split hygiene audit",
    `Files: ${report.parsedFiles}/${report.files} parsed${report.skippedFiles > 0 ? `  skipped: ${report.skippedFiles}` : ""}  cases: ${summary.cases}`,
    `Known split: ${summary.knownSplitCases}  Unknown split: ${summary.unknownSplitCases}`,
    `Errors: ${summary.errors}  Warnings: ${summary.warnings}  Findings: ${summary.findings}`,
    `Exact prompt leaks: ${summary.exactPromptDuplicates}  Near duplicates: ${summary.nearPromptDuplicates}  Shared identifiers: ${summary.sharedIdentifiers}  Missing split: ${summary.missingSplits}`,
  ];
  const limit = 20;
  for (const finding of report.findings.slice(0, limit)) {
    lines.push(`  [${finding.severity}] ${finding.rule}: ${finding.message}`);
  }
  if (report.findings.length > limit) {
    lines.push(`  ... ${report.findings.length - limit} more finding(s); use --json for the complete list`);
  }
  return lines.join("\n");
}
