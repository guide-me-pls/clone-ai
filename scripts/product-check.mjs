#!/usr/bin/env node
/**
 * Run the deterministic product gate and write one auditable readiness record.
 *
 * The gate is intentionally boring: typecheck, the offline judgment gate, the
 * test lint, and the full unit suite. Live benchmarks stay separate because
 * they cost a provider call and need their own recorded invocation.
 * 运行确定性的产品门禁，并写出一份可审计的就绪记录。
 *
 * 门禁刻意保持朴素：类型检查、离线判断 gate、测试 lint 与完整单元套件。实机基准单独运行，
 * 因为它需要 Provider 调用，并且必须记录自己的调用方式。
 */
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { evaluateProductReadiness } from "../src/product/readiness.ts";

const checks = [
  { id: "typecheck", command: "npm", args: ["run", "typecheck"] },
  { id: "gate", command: "npm", args: ["run", "gate"] },
  { id: "test-lint", command: "npm", args: ["run", "lint:tests"] },
  { id: "unit-tests", command: "npm", args: ["test"] },
];

const results = [];
for (const check of checks) {
  const startedAt = Date.now();
  const result = spawnSync(check.command, check.args, {
    cwd: process.cwd(),
    encoding: "utf8",
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const durationMs = Date.now() - startedAt;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const status = result.status === 0 ? "pass" : "fail";
  results.push({
    id: check.id,
    command: `${check.command} ${check.args.join(" ")}`,
    status,
    durationMs,
    ...(status === "pass" ? {} : { detail: output.slice(-2_000) }),
  });
  console.log(`${status === "pass" ? "PASS" : "FAIL"} ${check.id} (${(durationMs / 1000).toFixed(1)}s)`);
  if (status !== "pass" && output.length > 0) console.error(output.slice(-2_000));
}

const report = evaluateProductReadiness(results);
const outputDirectory = join(process.cwd(), ".clone-ai", "product");
await mkdir(outputDirectory, { recursive: true });
const reportPath = join(outputDirectory, `readiness-${report.checkedAt.replaceAll(":", "-").replaceAll(".", "-")}.json`);
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(`\n${report.ready ? "READY" : "NOT READY"}: ${reportPath}`);
if (!report.ready) {
  for (const blocker of report.blockers) console.error(`- ${blocker}`);
  process.exitCode = 1;
}
