#!/usr/bin/env node
/**
 * `npm run lint:tests` — the test-suite lint as a command.
 *
 * Usage:
 *   node --experimental-strip-types scripts/lint-tests.mjs [directories...]
 *       [--allow benchmark/gate/test-lint-allow.json]
 *
 * Defaults to `test/`, which includes `test/regression/`. Every finding is
 * printed as `file:line  rule  reason`; the exit code is 1 when a finding
 * remains, when an allow-list entry no longer matches, or when the allow-list
 * cannot be read. The rules live in `src/eval/test-lint.ts`; this file only
 * reads arguments and prints.
 *
 * `npm run lint:tests`——作为命令运行的测试集 lint。
 *
 * 用法：
 *   node --experimental-strip-types scripts/lint-tests.mjs [目录...]
 *       [--allow benchmark/gate/test-lint-allow.json]
 *
 * 默认检查 `test/`（含 `test/regression/`）。每条发现打印为 `file:line  rule  reason`；仍有发现、
 * 白名单条目不再匹配、或白名单无法读取时，退出码为 1。规则位于 `src/eval/test-lint.ts`；
 * 本文件只负责读参数与打印。
 */
import { resolve } from "node:path";

import { formatTestLintReport, lintTestTree, readTestLintAllowList } from "../src/eval/test-lint.ts";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node --experimental-strip-types scripts/lint-tests.mjs [directories...] [--allow <file>]");
  process.exit(0);
}

const root = process.cwd();
let allowPath = "benchmark/gate/test-lint-allow.json";
const directories = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--allow") {
    allowPath = args[index + 1] ?? allowPath;
    index += 1;
  } else if (arg.startsWith("--allow=")) {
    allowPath = arg.slice("--allow=".length);
  } else {
    directories.push(resolve(root, arg));
  }
}
if (directories.length === 0) directories.push(resolve(root, "test"));

const allow = await readTestLintAllowList(resolve(root, allowPath));
if (allow.error !== undefined) {
  console.error(`allow-list  ${allow.error}`);
  process.exit(1);
}
const result = await lintTestTree(directories, { root, allowList: allow.entries });
console.log(formatTestLintReport(result));
process.exit(result.findings.length === 0 && result.staleAllowEntries.length === 0 && result.invalidAllowEntries.length === 0 ? 0 : 1);
