#!/usr/bin/env node
/**
 * Compare two Main Agent run files: a per-task table, the paired difference
 * over per-task rates with its 95% bootstrap interval, and the decision.
 *
 *     node --experimental-strip-types benchmark/compare.ts --baseline <file> --run <file>
 *
 * Exit 0 for NO_CHANGE or IMPROVEMENT, 1 for REGRESSION, 2 when the two files
 * cannot be compared (a different task set or repeat count), with the reason.
 *
 * 比较两份主 Agent 运行文件：逐任务表、各任务通过率的配对差及其 95% bootstrap 区间，以及
 * 判定。
 *
 *     node --experimental-strip-types benchmark/compare.ts --baseline <file> --run <file>
 *
 * NO_CHANGE 或 IMPROVEMENT 退出 0，REGRESSION 退出 1，两份文件无法比较（任务集或重复次数
 * 不同）时退出 2 并给出原因。
 */
import { fileURLToPath } from "node:url";

import {
  checkCompatible,
  loadRunRecord,
  taskRates,
  type RunRecord,
} from "./run-record.ts";
import { decide, pairedBootstrap, percent, type BootstrapOptions, type Decision, type PairedDifference } from "./stats.ts";

export interface TaskComparison {
  taskId: string;
  baseline: number;
  run: number;
  /** run minus baseline. 运行减基线。 */
  delta: number;
}

export interface Comparison {
  tasks: TaskComparison[];
  paired: PairedDifference;
  decision: Decision;
}

/**
 * Compare the run with its baseline on per-task rates. Throws
 * `IncompatibleRunError` when the two files do not measure the same thing.
 * 按各任务通过率比较运行与基线。两份文件测的不是同一件事时抛出 `IncompatibleRunError`。
 */
export function compareRecords(baseline: RunRecord, run: RunRecord, options: BootstrapOptions = {}, baselinePath = "baseline"): Comparison {
  checkCompatible(baseline, run, baselinePath);
  const baselineRates = taskRates(baseline.records);
  const runRates = new Map(taskRates(run.records).map((entry) => [entry.taskId, entry.rate]));
  const tasks: TaskComparison[] = baselineRates.map((entry) => {
    const runRate = runRates.get(entry.taskId)!;
    return { taskId: entry.taskId, baseline: entry.rate, run: runRate, delta: runRate - entry.rate };
  });
  const paired = pairedBootstrap(
    tasks.map((entry) => entry.run),
    tasks.map((entry) => entry.baseline),
    options,
  );
  return {
    tasks,
    paired,
    decision: paired.high < 0 ? "REGRESSION" : paired.low > 0 ? "IMPROVEMENT" : "NO_CHANGE",
  };
}

export interface CompareOptions {
  baseline: string;
  run: string;
  samples?: number;
  seed?: number;
}

export interface LoadedComparison {
  comparison: Comparison;
  baseline: RunRecord;
  run: RunRecord;
}

/**
 * Load both files and compare them; a refusal names the path and the reason.
 * `IncompatibleRunError` is thrown as-is so the caller can print its reasons.
 * 加载两份文件并比较；拒绝时点名路径与原因。`IncompatibleRunError` 原样抛出，使调用方能打印
 * 其原因。
 */
export async function compareFiles(options: CompareOptions): Promise<LoadedComparison> {
  const [baseline, run] = await Promise.all([loadRunRecord(options.baseline), loadRunRecord(options.run)]);
  return {
    comparison: compareRecords(baseline, run, { samples: options.samples, seed: options.seed }, options.baseline),
    baseline,
    run,
  };
}

/** Plain-text report of a comparison, one line per task, then the decision. 比较的纯文本报告：每个任务一行，然后是判定。 */
export function formatComparison(comparison: Comparison): string[] {
  const lines: string[] = [];
  lines.push("Per-task pass rate:");
  lines.push("task                baseline  run       delta");
  for (const entry of comparison.tasks) {
    lines.push(
      `${entry.taskId.padEnd(20)}${percent(entry.baseline).padEnd(10)}${percent(entry.run).padEnd(10)}${signed(entry.delta)}`,
    );
  }
  const { paired, decision } = comparison;
  lines.push("");
  lines.push(
    `Paired difference over ${paired.tasks} task(s): ${signed(paired.difference)} `
    + `95% interval [${signed(paired.low)}, ${signed(paired.high)}] `
    + `(${paired.samples} bootstrap replicates, seed ${paired.seed})`,
  );
  lines.push(`Decision: ${decision}`);
  return lines;
}

function signed(value: number): string {
  const text = `${(Math.abs(value) * 100).toFixed(1)}%`;
  return value < 0 ? `-${text}` : value > 0 ? `+${text}` : ` ${text}`;
}

export const HELP = `Usage: node --experimental-strip-types benchmark/compare.ts --baseline <file> --run <file> [options]

Compares two Main Agent run files on per-task pass rates.

  --baseline <file>   the earlier run record (the reference)
  --run <file>        the run to judge
  --samples <n>       bootstrap replicates per comparison (default 2000)
  --seed <n>          bootstrap seed (default 20261130)
  --help              show this text

Exit codes: 0 NO_CHANGE or IMPROVEMENT, 1 REGRESSION,
            2 the files cannot be compared (task set or repeat differs), or a file is unreadable.`;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<number> {
  if (process.argv.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  const baseline = option("--baseline");
  const run = option("--run");
  if (baseline === undefined || run === undefined) {
    console.error("compare needs --baseline <file> and --run <file>. Try --help.");
    return 2;
  }
  const samples = option("--samples");
  const seed = option("--seed");
  const options: CompareOptions = {
    baseline,
    run,
    ...(samples === undefined ? {} : { samples: Number(samples) }),
    ...(seed === undefined ? {} : { seed: Number(seed) }),
  };
  let loaded: LoadedComparison;
  try {
    loaded = await compareFiles(options);
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const { comparison, baseline: baselineRecord, run: runRecord } = loaded;
  console.log(`Baseline: ${options.baseline} (commit ${baselineRecord.gitCommit ?? "unknown"}, model ${baselineRecord.model})`);
  console.log(`Run:      ${options.run} (commit ${runRecord.gitCommit ?? "unknown"}, model ${runRecord.model})`);
  for (const line of formatComparison(comparison)) console.log(line);
  return comparison.decision === "REGRESSION" ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    },
  );
}
