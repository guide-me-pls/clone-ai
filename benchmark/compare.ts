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
import {
  groupPassFlags,
  pairedBootstrap,
  percent,
  powerNote,
  summarizeReliability,
  type BootstrapOptions,
  type Decision,
  type PairedDifference,
  type PowerNote,
  type ReliabilitySummary,
} from "./stats.ts";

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
  /** Reliability of each side when the records carry reliability or it was requested. 记录携带可靠性或请求包含时两侧的可靠性。 */
  reliability?: { baseline: ReliabilitySummary; run: ReliabilitySummary };
  /** Power note for the paired difference. 配对差的功效说明。 */
  power?: PowerNote;
}

/**
 * A comparison that cannot support its claim at the requested power. Thrown
 * only when `requirePower` is set, so callers that predate the power rule
 * keep their old behavior.
 * 在要求的功效下无法支撑其主张的比较。仅在设置 `requirePower` 时抛出，因此早于功效规则的
 * 调用方保持旧行为。
 */
export class UnderpoweredComparisonError extends Error {
  readonly comparison: Comparison;
  readonly reasons: string[];

  constructor(comparison: Comparison, reasons: string[]) {
    super(`The comparison is underpowered:\n${reasons.map((reason) => `  - ${reason}`).join("\n")}`);
    this.name = "UnderpoweredComparisonError";
    this.comparison = comparison;
    this.reasons = reasons;
  }
}

/** Options for `compareRecords`: bootstrap plus the optional power gate. `compareRecords` 的选项：bootstrap 加上可选的功效门禁。 */
export interface CompareRecordsOptions extends BootstrapOptions {
  /** Refuse an underpowered claim instead of returning a decision. 拒绝功效不足的主张，而不是返回判定。 */
  requirePower?: boolean;
  /** Include reliability summaries even for records that do not carry them. 即使记录未携带也包含可靠性汇总。 */
  includeReliability?: boolean;
}

/**
 * Reasons a comparison cannot support its claim. Empty when the observed
 * effect is zero (no change claim needs no power) or the task count meets
 * `minSampleSize` for the observed difference.
 * 比较无法支撑其主张的原因。观测效应为零（无变化主张不需要功效）或任务数满足观测差异的
 * `minSampleSize` 时为空。
 */
export function powerRefusalReasons(comparison: Comparison): string[] {
  const power = comparison.power ?? powerNote(comparison.paired.tasks, comparison.paired.difference);
  if (power.powered !== false) return [];
  if (power.observedEffect === null) {
    return [`the comparison has ${power.units} task(s) and no finite observed effect to judge.`];
  }
  if (power.requiredSamples === null) {
    return [
      `the observed difference ${percent(power.observedEffect)} is at the maximum; minSampleSize is undefined at delta >= 1, so ${power.units} task(s) cannot be certified as powered.`,
    ];
  }
  return [
    `the observed difference ${percent(power.observedEffect)} needs ${power.requiredSamples} task(s) at 80% power (two-sided 0.05); `
    + `this comparison has ${power.units} task(s) (minimum detectable effect ${power.minimumDetectableEffect === null ? "n/a" : percent(power.minimumDetectableEffect)}).`,
  ];
}

/**
 * Compare the run with its baseline on per-task rates. Throws
 * `IncompatibleRunError` when the two files do not measure the same thing.
 * 按各任务通过率比较运行与基线。两份文件测的不是同一件事时抛出 `IncompatibleRunError`。
 */
export function compareRecords(
  baseline: RunRecord,
  run: RunRecord,
  options: CompareRecordsOptions = {},
  baselinePath = "baseline",
  compatibility: { allowDifferentModel?: boolean } = {},
): Comparison {
  checkCompatible(baseline, run, baselinePath, compatibility);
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
  const decision: Decision = paired.high < 0 ? "REGRESSION" : paired.low > 0 ? "IMPROVEMENT" : "NO_CHANGE";
  const power = powerNote(paired.tasks, paired.difference);
  const includeReliability = options.includeReliability === true
    || options.requirePower === true
    || baseline.reliability !== undefined
    || run.reliability !== undefined;
  const reliability = includeReliability
    ? {
        baseline: summarizeReliability(groupPassFlags(baseline.records), { k: baseline.repeat, targetEffect: paired.difference }),
        run: summarizeReliability(groupPassFlags(run.records), { k: run.repeat, targetEffect: paired.difference }),
      }
    : undefined;
  const comparison: Comparison = {
    tasks,
    paired,
    decision,
    ...(reliability === undefined ? {} : { reliability }),
    power,
  };
  if (options.requirePower === true) {
    const reasons = powerRefusalReasons(comparison);
    if (reasons.length > 0) throw new UnderpoweredComparisonError(comparison, reasons);
  }
  return comparison;
}

export interface CompareOptions {
  baseline: string;
  run: string;
  samples?: number;
  seed?: number;
  /** Compare two models instead of two commits of one system. 比较两个模型，而不是同一系统的两个 commit。 */
  allowDifferentModel?: boolean;
  /** Refuse a claim when the comparison is underpowered. 比较功效不足时拒绝给出主张。 */
  requirePower?: boolean;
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
    comparison: compareRecords(
      baseline,
      run,
      { samples: options.samples, seed: options.seed, requirePower: options.requirePower === true },
      options.baseline,
      { allowDifferentModel: options.allowDifferentModel === true },
    ),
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
  if (comparison.reliability !== undefined) {
    lines.push("");
    lines.push(reliabilityLine("Reliability baseline", comparison.reliability.baseline));
    lines.push(reliabilityLine("Reliability run", comparison.reliability.run));
    if (comparison.power !== undefined) lines.push(`Power: ${comparison.power.note}`);
  }
  lines.push(`Decision: ${decision}`);
  return lines;
}

function reliabilityLine(label: string, summary: ReliabilitySummary): string {
  const rate = (value: number | null): string => (value === null ? "n/a" : percent(value));
  return `${label}: pass@1 ${rate(summary.passAt1)}, pass@${summary.k} ${rate(summary.passAtK)}, `
    + `pass^${summary.k} ${rate(summary.passPowerK)}, variance ${summary.variance.toFixed(4)}; `
    + `Wilson 95% [${percent(summary.wilson.low)}, ${percent(summary.wilson.high)}], `
    + `bootstrap 95% [${percent(summary.bootstrap.low)}, ${percent(summary.bootstrap.high)}]`;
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
  --allow-different-model
                      compare two models instead of two commits of one
                      system; the report prints both models and their
                      sampling, and the decision is not a gate
  --require-power     refuse a claim when the comparison is underpowered for
                      the observed difference at 80% power (two-sided 0.05);
                      exits 2 with the reason instead of printing a decision
  --help              show this text

Exit codes: 0 NO_CHANGE or IMPROVEMENT, 1 REGRESSION,
            2 the files cannot be compared (task set, repeat, model or
            sampling or environment differs without --allow-different-model),
            the claim is underpowered under --require-power, or a file is
            unreadable.`;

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
  const allowDifferentModel = process.argv.includes("--allow-different-model");
  const requirePower = process.argv.includes("--require-power");
  const options: CompareOptions = {
    baseline,
    run,
    ...(samples === undefined ? {} : { samples: Number(samples) }),
    ...(seed === undefined ? {} : { seed: Number(seed) }),
    ...(allowDifferentModel ? { allowDifferentModel: true } : {}),
    ...(requirePower ? { requirePower: true } : {}),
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
  if (allowDifferentModel) {
    // A cross-model difference measures the models, not a change in this
    // system; the reader has to see that before the table.
    // 跨模型的差测的是模型，不是本系统的变化；读者必须在看表格之前就知道这一点。
    console.log(
      `Cross-model comparison: baseline model ${baselineRecord.model} (effort ${baselineRecord.effort ?? "unknown"}, `
      + `temperature ${baselineRecord.temperature ?? "unknown"}, seed ${baselineRecord.seed ?? "unknown"}) against `
      + `run model ${runRecord.model} (effort ${runRecord.effort ?? "unknown"}, temperature ${runRecord.temperature ?? "unknown"}, `
      + `seed ${runRecord.seed ?? "unknown"}). The decision below is not a regression gate.`,
    );
  }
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
