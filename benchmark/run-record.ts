/**
 * The run record: one JSON file per live benchmark run that says what was
 * measured, on which code, with which sampling, and how it was decided.
 *
 * A score without its invocation cannot be reproduced or compared (AGENTS.md
 * rule 5), so the record carries the commit, the model and endpoint, the
 * sampling parameters that were actually sent, a hash of every prompt and of
 * the whole task set, and the repeat count. Fields are only ever added: the
 * result files under `benchmark/results/` written by earlier runners keep
 * loading through `loadRunRecord`.
 *
 * 运行记录：每次实机基准运行一个 JSON 文件，写明测的是什么、在哪份代码上、用什么采样、
 * 如何判定。
 *
 * 没有调用方式的分数无法复现或比较（AGENTS.md 第 5 条），因此记录携带 commit、模型与端点、
 * 实际发送的采样参数、每个 Prompt 与整个任务集的哈希，以及重复次数。字段只会增加：早期
 * 运行器写在 `benchmark/results/` 下的结果文件仍能通过 `loadRunRecord` 读取。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { benchSamplingParameters } from "../src/main-agent/native-runtime.ts";
import { normalizeEffort } from "../src/workers/effort.ts";
import { environmentEnvelopeReasons, type EnvironmentEnvelope } from "./environment-envelope.ts";
import { summarizeRecordReliability, type ReliabilityOptions, type ReliabilitySummary } from "./stats.ts";

const execFileAsync = promisify(execFile);

/** Bumped only when a reader would misread an older file. 只在读取器会误读旧文件时才递增。 */
export const RUN_RECORD_VERSION = 1;

/** What was sent, or the marker that nothing was sent. 实际发送的值，或"未发送"的标记。 */
export type SentTemperature = number | "provider-default";
export type SentSeed = number | "not-sent";
export type SentEffort = string | "provider-default";

export interface RunTask {
  id: string;
  prompt: string;
  expectation: string;
  seed?: unknown;
}

/** One sample of one task cell. 一个任务格的一次样本。 */
export interface RunSample {
  runtime: string;
  taskId: string;
  expectation: string;
  prompt: string;
  /** sha256 of the task's prompt template, before the fixture path is substituted. 任务 Prompt 模板（代入测试文件路径之前）的 sha256。 */
  promptHash?: string;
  passed: boolean;
  durationMs: number;
  totalTokens: number;
  modelCalls: number;
  toolCalls: string[];
  runs: number;
  turnStatus?: string;
  replyLength: number;
  replyExcerpt?: string;
  otherRunInPrompt?: boolean;
  error?: string;
  journalEvents: number;
}

/** The aggregate of one task cell. 一个任务格的聚合。 */
export interface RunCell {
  runtime: string;
  taskId: string;
  expectation: string;
  samples: number;
  passed: number;
  passRate: number;
  medianDurationMs: number | null;
  p90DurationMs: number | null;
  medianTokens: number | null;
  medianModelCalls: number | null;
  /** Wilson 95% interval of the cell's pass rate. 本格通过率的 Wilson 95% 区间。 */
  interval?: { low: number; high: number };
}

export interface RunSummary {
  repeat: number;
  native: { passed: number; samples: number };
  /** Whole-set counts and their Wilson 95% interval. 整个集合的计数及其 Wilson 95% 区间。 */
  passed?: number;
  samples?: number;
  tokens?: number;
  modelCalls?: number;
  interval?: { low: number; high: number };
  /** Pass^k consistency over repeated trials of the same task. 同一任务重复 trial 的 pass^k 一致性。 */
  consistency?: ConsistencySummary;
  /** Reliability statistics over repeated trials; absent in older records. 重复试验的可靠性统计；旧记录没有。 */
  reliability?: ReliabilitySummary;
}

/** Per-task pass rates across repeats, and how many tasks passed every repeat. 重复中逐任务通过率，以及每次都通过的任务比例。 */
export interface ConsistencySummary {
  tasks: Array<{ taskId: string; runs: number; passRate: number; passAll: boolean | null }>;
  passAllRate: number | null;
  variance: number | null;
  sufficient: boolean;
  insufficientRepeats: boolean;
  insufficientTasks: string[];
}

export interface RunDecision {
  decision: "REGRESSION" | "IMPROVEMENT" | "NO_CHANGE" | "NO_BASELINE";
  difference?: number;
  low?: number;
  high?: number;
}

export interface RunRecord {
  recordVersion?: number;
  ranAt: string;
  startedAt?: string;
  finishedAt?: string;
  gitCommit?: string;
  dirty?: boolean;
  model: string;
  endpoint: string;
  baseUrl?: string;
  effort?: SentEffort;
  temperature?: SentTemperature;
  seed?: SentSeed;
  nodeVersion?: string;
  taskSetVersion?: string;
  repeat?: number;
  /** Set by `--label`: an exploratory run whose exit code does not gate. 由 `--label` 设置：退出码不作为门禁的探索性运行。 */
  label?: string;
  /** The baseline file the run was compared with, when one was given. 给定基线时，运行所比较的基线文件。 */
  baseline?: string;
  /** sha256 per task id. 以任务 id 为键的 sha256。 */
  promptHashes?: Record<string, string>;
  /** Host, runtime, sampling and budget facts; absent in older records. 主机、运行时、采样与预算事实；旧记录没有。 */
  environment?: EnvironmentEnvelope;
  /** Reliability statistics over repeated trials; absent in older records. 重复试验的可靠性统计；旧记录没有。 */
  reliability?: ReliabilitySummary;
  tasks: RunTask[];
  records: RunSample[];
  cells?: RunCell[];
  summary: RunSummary;
  decision?: RunDecision;
}

/**
 * A stable version of the task set: the hash of every task's id, prompt and
 * seed with the random fixture path removed. Two files compare only when this
 * is equal, because a changed prompt is a different measurement, not a
 * regression of the same one.
 * 任务集的稳定版本：每个任务的 id、Prompt 与种子的哈希，去掉随机的测试文件路径。只有此值
 * 相等的两份文件才可比较，因为 Prompt 变了就是另一个测量，而不是同一测量的回退。
 */
export function taskSetVersion(tasks: readonly RunTask[]): string {
  const canonical = tasks.map((task) => ({
    id: task.id,
    prompt: task.prompt,
    seed: task.seed === undefined ? undefined : replaceFixturePaths(task.seed),
  }));
  return `main-agent-${sha256(`${JSON.stringify(canonical)}\n`).slice(0, 12)}`;
}

function replaceFixturePaths(value: unknown): unknown {
  if (typeof value === "string") return value.includes("clone-ai-main-") ? "<fixture>" : value;
  if (Array.isArray(value)) return value.map(replaceFixturePaths);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, replaceFixturePaths(item)]));
}

export function promptHash(prompt: string): string {
  return sha256(prompt);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface GitState {
  gitCommit: string;
  /** True when a tracked file differs from HEAD. Untracked files are ignored: a result file an earlier run wrote is untracked until committed and changes nothing that was measured. 有已跟踪文件与 HEAD 不同时为 true。忽略未跟踪文件：早期运行写出的结果文件在提交前都是未跟踪的，且不改变被测量的任何东西。 */
  dirty: boolean;
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

/** Runs git in `cwd` with each argument as its own word, so no value passes through a shell. 在 `cwd` 中运行 git，每个参数独立成词，因此没有值经过 shell。 */
export const gitRunner: GitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
};

export async function readGitState(cwd: string, run: GitRunner = gitRunner): Promise<GitState> {
  try {
    const gitCommit = (await run(["rev-parse", "HEAD"], cwd)).trim();
    const status = await run(["status", "--porcelain", "--untracked-files=no"], cwd);
    return { gitCommit: gitCommit.length === 0 ? "unknown" : gitCommit, dirty: status.trim().length > 0 };
  } catch {
    // Not a repository, or git is absent: the record says so and the runner
    // refuses unless the operator allows a run without a commit.
    // 不是仓库，或者没有 git：记录如实写明，运行器拒绝运行，除非操作者允许没有 commit 的运行。
    return { gitCommit: "unknown", dirty: true };
  }
}

export interface SamplingRecord {
  temperature: SentTemperature;
  seed: SentSeed;
  effort: SentEffort;
}

/**
 * What the run sent for sampling, read from the same environment the runtime
 * reads, so the record cannot disagree with the request. The effort is the
 * environment value: the benchmark's clone home is fresh, so no persisted
 * preference can override it.
 * 运行发送的采样参数，从运行时读取的同一份环境变量读出，因此记录不可能与请求不一致。
 * 强度取环境值：基准的 clone home 是全新的，不会有持久化的偏好覆盖它。
 */
export function samplingRecord(environment: NodeJS.ProcessEnv = process.env): SamplingRecord {
  const sent = benchSamplingParameters(environment);
  return {
    temperature: sent.temperature ?? "provider-default",
    seed: sent.seed ?? "not-sent",
    effort: normalizeEffort(environment.CLONE_AI_MAIN_EFFORT) ?? "provider-default",
  };
}

export class IncompatibleRunError extends Error {
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(`The baseline cannot be compared with this run:\n${reasons.map((reason) => `  - ${reason}`).join("\n")}`);
    this.name = "IncompatibleRunError";
    this.reasons = reasons;
  }
}

/**
 * Parse a result file. Older files that predate the record (no commit, no
 * task-set version) load, and `checkCompatible` is what refuses them as a
 * baseline, with the reason.
 * 解析结果文件。早于运行记录的旧文件（没有 commit、没有任务集版本）可以加载，
 * `checkCompatible` 才会拒绝把它们当作基线，并给出原因。
 */
export async function loadRunRecord(path: string): Promise<RunRecord> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error: unknown) {
    throw new Error(`Cannot read the run file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`The run file ${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as { records?: unknown }).records)) {
    throw new Error(`The run file ${path} has no records array.`);
  }
  return parsed as RunRecord;
}

/**
 * List every reason the two files cannot be compared. Empty means they can.
 * 列出两份文件不能比较的全部原因。为空表示可以比较。
 */
export function compatibilityReasons(
  baseline: RunRecord,
  run: RunRecord,
  baselinePath = "baseline",
  options: { allowDifferentModel?: boolean } = {},
): string[] {
  const reasons: string[] = [];
  if (baseline.taskSetVersion === undefined) reasons.push(`${baselinePath} predates the run record and has no taskSetVersion.`);
  else if (baseline.taskSetVersion !== run.taskSetVersion) {
    reasons.push(`taskSetVersion differs: baseline ${baseline.taskSetVersion}, run ${run.taskSetVersion}.`);
  }
  if (baseline.repeat === undefined) reasons.push(`${baselinePath} predates the run record and has no repeat count.`);
  else if (!Number.isInteger(baseline.repeat) || baseline.repeat < 1) reasons.push(`baseline repeat must be a positive integer, got ${String(baseline.repeat)}.`);
  if (run.repeat === undefined) reasons.push("run record has no repeat count.");
  else if (!Number.isInteger(run.repeat) || run.repeat < 1) reasons.push(`run repeat must be a positive integer, got ${String(run.repeat)}.`);
  if (baseline.repeat !== undefined && run.repeat !== undefined && baseline.repeat !== run.repeat) {
    reasons.push(`repeat differs: baseline ${baseline.repeat}, run ${run.repeat}.`);
  }
  const baselineIds = new Set(baseline.records.map((record) => record.taskId));
  const runIds = new Set(run.records.map((record) => record.taskId));
  const onlyBaseline = [...baselineIds].filter((id) => !runIds.has(id));
  const onlyRun = [...runIds].filter((id) => !baselineIds.has(id));
  if (onlyBaseline.length > 0 || onlyRun.length > 0) {
    reasons.push(
      `tasks differ: only in baseline [${onlyBaseline.join(", ")}], only in run [${onlyRun.join(", ")}].`,
    );
  }
  // Two models are two systems: a paired difference over them measures the
  // models, not a change in this one. The same holds for the sampling that
  // was actually sent — `max` and `low` effort on one model are different
  // systems too. `--allow-different-model` names the one intended use and
  // leaves the decision to the reader.
  // 两个模型是两套系统：在它们之上算出的配对差测的是模型，而不是本系统的变化。实际发送的
  // 采样参数同理——同一模型上的 `max` 与 `low` 强度也是两套系统。
  // `--allow-different-model` 点名唯一的正当用途，把判定留给读者。
  if (options.allowDifferentModel !== true) {
    if (baseline.model !== run.model) {
      reasons.push(`model differs: baseline ${baseline.model}, run ${run.model}. Pass --allow-different-model to compare two models.`);
    }
    for (const field of ["effort", "temperature", "seed"] as const) {
      const baselineValue = baseline[field];
      const runValue = run[field];
      if (baselineValue === undefined) {
        reasons.push(`${baselinePath} predates the run record and has no ${field}; it cannot gate a change.`);
      } else if (runValue !== undefined && baselineValue !== runValue) {
        reasons.push(`${field} differs: baseline ${baselineValue}, run ${runValue}. Pass --allow-different-model to compare two models.`);
      }
    }
  }
  if (onlyBaseline.length === 0 && onlyRun.length === 0) {
    if (baseline.repeat !== undefined && Number.isInteger(baseline.repeat) && baseline.repeat > 0) {
      for (const rate of taskRates(baseline.records)) {
        if (rate.samples !== baseline.repeat) reasons.push(`baseline task ${rate.taskId} has ${rate.samples} samples, expected ${baseline.repeat}.`);
      }
    }
    if (run.repeat !== undefined && Number.isInteger(run.repeat) && run.repeat > 0) {
      for (const rate of taskRates(run.records)) {
        if (rate.samples !== run.repeat) reasons.push(`run task ${rate.taskId} has ${rate.samples} samples, expected ${run.repeat}.`);
      }
    }
  }
  // The environment envelope is checked only when both files carry one, so
  // records written before the envelope existed still compare. The harness
  // commit is not a mismatch: baseline and run are expected to differ there.
  // 只在两份文件都带环境包络时检查包络，因此包络出现之前写下的记录仍可比较。harness commit
  // 不算不匹配：基线与运行本就应当在那里不同。
  reasons.push(...environmentEnvelopeReasons(baseline.environment, run.environment, baselinePath, options));
  return reasons;
}

export function checkCompatible(
  baseline: RunRecord,
  run: RunRecord,
  baselinePath = "baseline",
  options: { allowDifferentModel?: boolean } = {},
): void {
  const reasons = compatibilityReasons(baseline, run, baselinePath, options);
  if (reasons.length > 0) throw new IncompatibleRunError(reasons);
}

/** Per-task pass counts and rates in first-seen order, for the comparison table. 按首次出现顺序给出各任务的通过数与通过率，用于比较表。 */
export interface TaskRate {
  taskId: string;
  passed: number;
  samples: number;
  rate: number;
}

export function taskRates(records: ReadonlyArray<{ taskId: string; passed: boolean }>): TaskRate[] {
  const order: string[] = [];
  const counts = new Map<string, { passed: number; samples: number }>();
  for (const record of records) {
    if (!counts.has(record.taskId)) {
      order.push(record.taskId);
      counts.set(record.taskId, { passed: 0, samples: 0 });
    }
    const entry = counts.get(record.taskId)!;
    entry.samples += 1;
    if (record.passed) entry.passed += 1;
  }
  return order.map((taskId) => {
    const entry = counts.get(taskId)!;
    return { taskId, passed: entry.passed, samples: entry.samples, rate: entry.samples === 0 ? 0 : entry.passed / entry.samples };
  });
}

/**
 * Reliability of a record's samples, using the shared `summarizeReliability`
 * over pass flags grouped by task id. Older records without stored
 * `reliability` can be summarized the same way.
 * 记录样本的可靠性，对按任务 id 分组的通过标志使用共享的 `summarizeReliability`。没有存储
 * `reliability` 的旧记录也能以同样方式汇总。
 */
export function recordReliability(
  records: ReadonlyArray<{ taskId: string; passed: boolean }>,
  options: ReliabilityOptions = {},
): ReliabilitySummary {
  return summarizeRecordReliability(records, options);
}

/** The result file name for a run: the runner prefix and the finish time. 运行的结果文件名：运行器前缀加结束时间。 */
export function resultFileName(prefix: string, at: Date): string {
  return `${prefix}-${at.toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`;
}

/** Join `directory` and a file name, exported so callers never build the path by hand. 拼接 `directory` 与文件名；导出是为了调用方不必手工拼路径。 */
export function resultPath(directory: string, fileName: string): string {
  return join(directory, fileName);
}
