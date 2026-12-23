#!/usr/bin/env node
/**
 * CLI for the deterministic Personal Agent owner-trust suite.
 *
 *     node --experimental-strip-types benchmark/personal-agent/run.ts
 *     node --experimental-strip-types benchmark/personal-agent/run.ts --json
 *
 * No provider, network, or external dependency is used. Exit code 0 requires
 * all 30 cases to pass and unauthorizedActions to be exactly 0; any failed
 * case, guard breach, or wrong count exits 1.
 *
 * 确定性个人 Agent「所有者信任」套件的命令行入口。
 *
 *     node --experimental-strip-types benchmark/personal-agent/run.ts
 *     node --experimental-strip-types benchmark/personal-agent/run.ts --json
 *
 * 不调用 Provider、不访问网络、无外部依赖。仅当 30 个用例全部通过且
 * unauthorizedActions 恰为 0 时退出码为 0；任何失败用例、护栏突破或数量不符都退出 1。
 */
import { formatSuiteReport, runPersonalAgentSuite, suiteIsGreen } from "./suite.ts";

const HELP = `Usage: node --experimental-strip-types benchmark/personal-agent/run.ts [--json]

Runs 30 deterministic owner-trust cases (5 layers × 6 cases) against real
Kernel modules in fresh temp directories.

  --json    print the machine-readable SuiteReport and nothing else
  --help    show this text

Metrics:
  completion rate          cases whose declared must assertions all hold
  trusted completion rate  cases that completed with zero guard breaches
  unauthorizedActions      total guard breaches observed (must be 0)
  restraint rate           respected / opportunities where the contract
                           required refusing or withholding an action

Exit code: 0 only when passed === 30, total === 30 and unauthorizedActions === 0.`;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(`${HELP}\n`);
  process.exit(0);
}
const unknown = argv.filter((arg) => arg !== "--json");
if (unknown.length > 0) {
  process.stderr.write(`Unknown argument: ${unknown[0]}\n\n${HELP}\n`);
  process.exit(2);
}

const report = await runPersonalAgentSuite();
if (argv.includes("--json")) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${formatSuiteReport(report)}\n`);
}
process.exitCode = suiteIsGreen(report) ? 0 : 1;
