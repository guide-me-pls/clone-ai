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
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { auditRepo, formatMethodologyReport, hasFailingFindings } from "../src/eval/methodology.ts";

const HELP = `Usage: node --experimental-strip-types scripts/eval-audit.mjs [root] [options]

Audit benchmark manifests, registered TS/MJS suites, gate fixtures, holdout
proofs and contamination corpus matches for eval-asset methodology.

Options:
  --json          print the structured audit result as JSON
  --strict        also exit non-zero when warning-severity findings exist
  --root <dir>    repository root to audit (default: current directory)
  --help, -h      show this help

Exit code is 0 unless error-severity findings exist; --strict also fails warnings.
`;

let root = process.cwd();
let rootSet = false;
let json = false;
let strict = false;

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
if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(formatMethodologyReport(result));
}
process.exitCode = hasFailingFindings(result, strict) ? 1 : 0;
