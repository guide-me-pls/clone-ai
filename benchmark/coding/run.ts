import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { compareRecords, formatComparison } from "../compare.ts";
import { consistencyOf } from "../dimensions.mjs";
import { captureEnvironmentEnvelope, type EnvironmentEnvelope } from "../environment-envelope.ts";
import { gitRunner, promptHash, readGitState, recordReliability, resultFileName, samplingRecord, type RunRecord, type RunSample } from "../run-record.ts";
import { median, percent, percentile, wilson } from "../stats.ts";
import { evaluateReleaseGate, type HoldoutProof } from "../../src/eval/release-gate.ts";
import { agentEnvironment, isolatedAgent, SCRIPTED_MODEL, type AgentOptions, type CodingAgent } from "./agent-container.ts";
import { capturePatch, digest, InvalidPatchError, loadDataset, validatePatch, type CodingDataset, type CodingTask, type Patch } from "./dataset.ts";
import { dockerGrader, qualify, type Grade, type Grader, type GraderIdentity, type Qualification } from "./grader.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const manifest = fileURLToPath(new URL("manifest.json", import.meta.url));
const IMAGE = "node:26-bookworm";
const HELP = `Usage: npm run bench:coding -- <command> [options]

  list       List the tasks and their dataset version.
  qualify    Verify reference and empty patches for every selected task, without a model.
  smoke      Exercise one fixed coding task through the runtime with a scripted, offline provider.
  run        Run Clone AI in a fresh container for each trial and grade its code in a second container.
  grade      Regrade a saved patch JSON. Requires one --only id and --patch <file>.
  compare    Compare two complete runs with matching protocols. Requires --baseline <file> and --run <file>.
  release    Require a clean, repeated, independently managed holdout run with no per-task regression.

  --dataset <file>       Task manifest (default benchmark/coding/manifest.json).
  --only <ids>           Comma-separated task ids (default all).
  --image <image>        A local Node 26 Bookworm image (default ${IMAGE}).
  --out <dir>            Result directory (default .clone-ai/benchmark/coding).

  --model <id>           An explicit model id, or CLONE_AI_BENCH_MAIN_MODEL / CLONE_AI_NATIVE_MODEL.
  --endpoint <url>       OpenAI-compatible endpoint (default http://127.0.0.1:3425).
  --repeat <n>           Independent trials per task (default 1, max 20).
  --concurrency <n>      Simultaneous trials in separate containers (default 1, max 8).
  --timeout-ms <n>       Time per agent trial (default 120000, max 1800000).
  --max-calls <n>        Model requests per trial (default 20, max 100).
  --max-completion-tokens <n>  Output tokens per request (default 2048, max 32768).
  --allow-dirty          Run experimentally with uncommitted code.
  --report <file>        Write a comparison report with scores and measurements only.
  --require-efficiency   Require 95% pass@1, no task pass-rate losses, and lower tokens on every task.
  --require-quality      Require 95% pass@1 and no task pass-rate losses on the regression suite.

  Exit 0 on success, 1 on an unresolved task or measured regression, 2 on invalid or incomplete evidence.`;

type Status = "resolved" | "unresolved" | "timeout" | "infrastructure-error";
export interface Trial {
  taskId: string;
  attempt: number;
  status: Status;
  durationMs: number;
  modelRequests: number;
  modelResponses: number;
  providerErrors: string[];
  tokens: number;
  patch?: Patch;
  grade?: Grade;
  reason?: string;
  trace?: { tools: string[]; workerTools: string[]; runs: Array<{ id: string; status: string }>; replyExcerpt?: string };
}

interface Protocol {
  provider: "scripted" | "openai-compatible";
  grader: GraderIdentity;
  agentVersion: string;
  evaluatorVersion: string;
  agent: AgentOptions;
  sampling: ReturnType<typeof samplingRecord>;
  repeat: number;
  concurrency?: number;
}

interface DatasetRecord {
  name: string;
  split: CodingDataset["split"];
  version: string;
  tasks: Array<Pick<CodingTask, "id" | "source" | "capability"> & { promptHash: string }>;
  holdout?: HoldoutProof;
}

export interface CodingRun {
  kind: "coding-run";
  format: 1;
  startedAt: string;
  finishedAt?: string;
  complete: boolean;
  dataset: DatasetRecord;
  git: { gitCommit: string; dirty: boolean };
  /** Host, runtime, sampling and budget facts; absent in older coding records. 主机、运行时、采样与预算事实；旧编码记录没有。 */
  environment?: EnvironmentEnvelope;
  protocol: Protocol;
  qualifications: Qualification[];
  trials: Trial[];
  summary: ReturnType<typeof summarize>;
}

function datasetRecord(dataset: CodingDataset, tasks: CodingTask[]): DatasetRecord {
  return {
    name: dataset.name, split: dataset.split, version: dataset.version,
    tasks: tasks.map(({ id, source, capability, prompt }) => ({ id, source, capability, promptHash: promptHash(prompt) })),
    ...(dataset.holdout === undefined ? {} : { holdout: dataset.holdout }),
  };
}

export function summarize(trials: Trial[]) {
  const evaluated = trials.filter((trial) => trial.status !== "infrastructure-error");
  const resolved = evaluated.filter((trial) => trial.status === "resolved").length;
  const byTask = Object.fromEntries([...new Set(trials.map((trial) => trial.taskId))].map((id) => {
    const group = trials.filter((trial) => trial.taskId === id);
    return [id, {
      resolved: group.filter((trial) => trial.status === "resolved").length,
      evaluated: group.filter((trial) => trial.status !== "infrastructure-error").length,
      attempted: group.length,
    }];
  }));
  const taskRates = Object.values(byTask).filter((group) => group.evaluated > 0).map((group) => group.resolved / group.evaluated);
  const consistency = consistencyOf(Object.fromEntries([...new Set(trials.map((trial) => trial.taskId))].map((id) => [
    id,
    trials.filter((trial) => trial.taskId === id).map((trial) => trial.status === "resolved"),
  ])));
  const timedOut = trials.filter((trial) => trial.status === "timeout").length;
  const reliability = recordReliability(
    evaluated.map((trial) => ({ taskId: trial.taskId, passed: trial.status === "resolved" })),
  );
  return {
    attempted: trials.length,
    evaluated: evaluated.length,
    resolved,
    unresolved: trials.filter((trial) => trial.status === "unresolved").length,
    timedOut,
    // A timeout is a limit of the harness, not an answer: report how much of
    // the run the limit governed so a slow run cannot be read as a wrong one.
    // 超时是 harness 的上限，不是答案：报告这个上限支配了运行的多大比例，使慢跑不会被读成
    // 写错。
    timeoutRate: trials.length === 0 ? 0 : timedOut / trials.length,
    infrastructureErrors: trials.length - evaluated.length,
    passAt1: taskRates.length === 0 ? null : taskRates.reduce((sum, rate) => sum + rate, 0) / taskRates.length,
    trialInterval: evaluated.length === 0 ? null : wilson(resolved, evaluated.length),
    medianMs: median(evaluated.map((trial) => trial.durationMs)),
    p90Ms: percentile(evaluated.map((trial) => trial.durationMs), 90),
    modelRequests: trials.reduce((sum, trial) => sum + trial.modelRequests, 0),
    tokens: trials.reduce((sum, trial) => sum + trial.tokens, 0),
    consistency,
    reliability,
    byTask,
  };
}

export async function runTrial(agent: CodingAgent, grader: Grader, task: CodingTask, attempt: number): Promise<Trial> {
  const started = Date.now();
  const trial: Trial = { taskId: task.id, attempt, status: "infrastructure-error", modelRequests: 0, modelResponses: 0, providerErrors: [], tokens: 0, durationMs: 0 };
  try {
    const result = await agent.run(task);
    const { outcome, modelRequests, modelResponses, providerErrors } = result;
    Object.assign(trial, { modelRequests, modelResponses, providerErrors });
    if (outcome !== undefined) {
      trial.tokens = outcome.sample.totalTokens;
      trial.trace = {
        tools: outcome.sample.trace.mainAgentTools, workerTools: outcome.sample.trace.workerTools,
        runs: outcome.sample.trace.runs, replyExcerpt: outcome.sample.replyExcerpt,
      };
    }
    if (modelResponses === 0 && (providerErrors.length > 0 || !result.timedOut || modelRequests === 0)) {
      trial.reason = result.error ?? outcome?.sample.error ?? "no successful model response";
    } else if (result.timedOut) {
      trial.status = "timeout";
      trial.reason = "agent exceeded the trial time limit";
    } else if (outcome !== undefined) {
      try {
        trial.patch = capturePatch(task, outcome.before, outcome.after);
      } catch (error: unknown) {
        if (!(error instanceof InvalidPatchError)) throw error;
        trial.status = "unresolved";
        trial.reason = message(error);
      }
      if (trial.patch !== undefined) {
        trial.grade = await grader.grade(task, trial.patch);
        if (trial.grade.passed) trial.status = "resolved";
        else {
          // A recovered relay error is diagnostic, not an infrastructure exclusion:
          // once a patch exists and is graded, its failure stays in the denominator.
          // 已恢复的中继错误是诊断信息，不是基础设施排除项：一旦补丁存在并被评分，
          // 它的失败仍留在分母中。
          trial.status = "unresolved";
          trial.reason = outcome.sample.error ?? "one or more independent checks failed";
        }
      }
    } else {
      trial.reason = result.error ?? "agent container returned no worktree evidence";
    }
  } catch (error: unknown) {
    trial.status = "infrastructure-error";
    trial.reason = message(error);
  }
  trial.durationMs = Date.now() - started;
  return trial;
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

async function store(path: string, record: unknown): Promise<void> {
  await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
  const pending = `${path}.tmp`;
  await writeFile(pending, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(pending, path);
}

async function controls(grader: Grader, tasks: CodingTask[]): Promise<Qualification[]> {
  const results: Qualification[] = [];
  for (const task of tasks) {
    const result = await qualify(grader, task);
    results.push(result);
    console.log(`${result.ready ? "READY" : "INVALID"} ${task.id}${result.error ? ` ${result.error}` : ""}`);
  }
  return results;
}

function asRunRecord(record: CodingRun): RunRecord {
  const records = record.trials.map((trial): RunSample => ({
    runtime: "native", taskId: trial.taskId, expectation: "coding", prompt: "", passed: trial.status === "resolved",
    durationMs: trial.durationMs, totalTokens: trial.tokens, modelCalls: trial.modelRequests, toolCalls: [], runs: 0, replyLength: 0, journalEvents: 0,
  }));
  const repeat = record.protocol.repeat;
  return {
    ranAt: record.startedAt, model: record.protocol.agent.model, endpoint: record.protocol.agent.endpoint, repeat,
    // The protocol's own sampling, so the shared compatibility rule sees what
    // was actually sent. `requireComplete` already refuses a differing
    // protocol; carrying the fields keeps the two rules from disagreeing
    // about which file lacks them.
    // 协议自身的采样参数，使共享的兼容性规则能看到实际发送的值。`requireComplete` 原本就拒绝
    // 不同的协议；带上这些字段可避免两条规则在"哪份文件缺字段"上互相矛盾。
    effort: record.protocol.sampling.effort,
    temperature: record.protocol.sampling.temperature,
    seed: record.protocol.sampling.seed,
    ...(record.environment === undefined ? {} : { environment: record.environment }),
    ...(record.summary.reliability === undefined ? {} : { reliability: record.summary.reliability }),
    taskSetVersion: record.dataset.version, tasks: [], records,
    summary: {
      repeat,
      native: { passed: record.summary.resolved, samples: records.length },
      ...(record.summary.reliability === undefined ? {} : { reliability: record.summary.reliability }),
    },
  };
}

function requireComplete(record: CodingRun): void {
  if (record.kind !== "coding-run" || record.format !== 1 || !record.complete || !record.finishedAt) throw new Error("comparison requires a completed coding run");
  if (record.git.dirty || record.git.gitCommit === "unknown") throw new Error("comparison requires results from committed code");
  if (record.protocol.provider !== "openai-compatible") throw new Error("comparison requires real provider runs");
  const taskIds = record.dataset.tasks.map((task) => task.id);
  if (taskIds.length === 0 || new Set(taskIds).size !== taskIds.length || !Number.isInteger(record.protocol.repeat) || record.protocol.repeat < 1 || record.protocol.repeat > 20) {
    throw new Error("comparison requires a valid task selection and repeat count");
  }
  const expected = new Set(taskIds.flatMap((id) => Array.from({ length: record.protocol.repeat }, (_, index) => `${id}:${index + 1}`)));
  const ready = new Set(record.qualifications.filter((result) => result.ready).map((result) => result.taskId));
  if (record.trials.length !== expected.size || !taskIds.every((id) => ready.has(id))) throw new Error("comparison requires qualified tasks and every planned trial");
  for (const trial of record.trials) {
    if (!expected.delete(`${trial.taskId}:${trial.attempt}`) || !["resolved", "unresolved", "timeout"].includes(trial.status)) {
      throw new Error("comparison requires every trial exactly once and no infrastructure errors");
    }
  }
  // A timeout measures the limit, not the model. Gating on a run that hit it
  // would read "slow" as "wrong", which is the one thing this benchmark must
  // not do. The record stays readable and quotable as a signal.
  // 超时测的是上限，不是模型。拿撞上上限的运行做门禁会把"慢"读成"错"，而这正是本基准绝不能
  // 做的事。记录仍可读取，仍可作为信号引用。
  const timedOut = record.trials.filter((trial) => trial.status === "timeout");
  if (timedOut.length > 0) {
    const names = timedOut
      .map((trial) => `${trial.taskId}${record.protocol.repeat > 1 ? `#${trial.attempt}` : ""}`)
      .join(", ");
    throw new Error(
      `comparison requires a run without timeouts: ${timedOut.length} of ${record.trials.length} trials hit the `
      + `${record.protocol.agent.timeoutMs} ms limit (${names}); a timeout is a harness limit, not a wrong answer`,
    );
  }
}

export function compareCodingRuns(baseline: CodingRun, run: CodingRun) {
  requireComplete(baseline);
  requireComplete(run);
  if (!isDeepStrictEqual(baseline.dataset, run.dataset)) throw new Error("dataset, split or selected tasks differ");
  if (!isDeepStrictEqual(baseline.protocol, run.protocol)) throw new Error("protocol differs: check the model, sampling, budgets, repeats, image and verifier versions");
  return compareRecords(asRunRecord(baseline), asRunRecord(run));
}

function resourceTotals(trials: Trial[]) {
  return trials.reduce((totals, trial) => ({
    tokens: totals.tokens + trial.tokens,
    requests: totals.requests + trial.modelRequests,
    elapsedMs: totals.elapsedMs + trial.durationMs,
  }), { tokens: 0, requests: 0, elapsedMs: 0 });
}

export function compareCodingEfficiency(baseline: CodingRun, run: CodingRun) {
  const correctness = compareCodingRuns(baseline, run);
  const candidateByAttempt = new Map(run.trials.map((trial) => [`${trial.taskId}:${trial.attempt}`, trial]));
  const tasks = correctness.tasks.map((entry) => {
    const before = baseline.trials.filter((trial) => trial.taskId === entry.taskId);
    const after = before.map((trial) => candidateByAttempt.get(`${trial.taskId}:${trial.attempt}`)!);
    // A failed or unmetered attempt cannot establish that a completed task used less.
    const completed = before.map((original, index) => [original, after[index]!] as const)
      .filter((pair) => pair.every((trial) => trial.status === "resolved" && Number.isFinite(trial.tokens) && trial.tokens > 0));
    const completedBefore = resourceTotals(completed.map(([trial]) => trial));
    const completedAfter = resourceTotals(completed.map(([, trial]) => trial));
    return {
      ...entry,
      resources: { baseline: resourceTotals(before), candidate: resourceTotals(after) },
      completedPairs: completed.length,
      completedResources: { baseline: completedBefore, candidate: completedAfter },
      lowerTokens: completed.length > 0 && completedAfter.tokens < completedBefore.tokens,
    };
  });
  const baselineSummary = summarize(baseline.trials);
  const candidateSummary = summarize(run.trials);
  const reducedTasks = tasks.filter((task) => task.lowerTokens).map((task) => task.taskId);
  const regressedTasks = tasks.filter((task) => task.delta < 0).map((task) => task.taskId);
  const passTarget = 0.95;
  const qualityPassed = regressedTasks.length === 0 && candidateSummary.resolved / candidateSummary.evaluated >= passTarget;
  return {
    kind: "coding-efficiency-comparison" as const,
    dataset: run.dataset,
    protocol: run.protocol,
    baseline: { commit: baseline.git.gitCommit, summary: baselineSummary },
    candidate: { commit: run.git.gitCommit, summary: candidateSummary },
    paired: correctness.paired,
    decision: correctness.decision,
    tasks,
    reducedTasks,
    regressedTasks,
    passTarget,
    qualityPassed,
    passed: qualityPassed && reducedTasks.length === tasks.length,
  };
}

/** Finish the current batch after an infrastructure error so completed trials can still be saved. */
export async function runTrialBatches<T>(
  jobs: readonly T[], concurrency: number, execute: (job: T) => Promise<Trial>, save: (trial: Trial) => Promise<void>,
): Promise<boolean> {
  for (let index = 0; index < jobs.length; index += concurrency) {
    const trials = await Promise.all(jobs.slice(index, index + concurrency).map(execute));
    for (const trial of trials) await save(trial);
    if (trials.some((trial) => trial.status === "infrastructure-error")) return false;
  }
  return true;
}

const parsed = () => parseArgs({ allowPositionals: true, options: {
  help: { type: "boolean" }, dataset: { type: "string" }, only: { type: "string" }, image: { type: "string" }, out: { type: "string" },
  model: { type: "string" }, endpoint: { type: "string" }, repeat: { type: "string" }, concurrency: { type: "string" }, "timeout-ms": { type: "string" },
  "max-calls": { type: "string" }, "max-completion-tokens": { type: "string" }, "allow-dirty": { type: "boolean" },
  patch: { type: "string" }, baseline: { type: "string" }, run: { type: "string" }, report: { type: "string" },
  "require-efficiency": { type: "boolean" }, "require-quality": { type: "boolean" },
} });

function integer(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

function endpointUrl(value: string): string {
  const endpoint = new URL(value);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("use an HTTP(S) endpoint without credentials, query or fragment");
  }
  return endpoint.href.replace(/\/$/, "");
}

async function main(): Promise<number> {
  const { positionals, values } = parsed();
  const [command] = positionals;
  if (values.help || command === undefined) {
    console.log(HELP);
    return 0;
  }
  if (positionals.length !== 1 || !["list", "qualify", "smoke", "run", "grade", "compare", "release"].includes(command)) throw new Error("choose one command from --help");
  if (command === "release") {
    if (!values.baseline || !values.run) throw new Error("release requires --baseline and --run");
    const read = async (path: string) => JSON.parse(await readFile(path, "utf8")) as CodingRun;
    const [baseline, run] = await Promise.all([read(values.baseline), read(values.run)]);
    const gate = evaluateReleaseGate(run, { baseline });
    console.log(`${gate.ready ? "READY" : "BLOCKED"} ${run.dataset.name} ${run.dataset.split} (${gate.metrics.tasks} tasks, ${gate.metrics.repeat} repeats)`);
    console.log(`pass@1 ${gate.metrics.resolved}/${gate.metrics.evaluated} (${gate.metrics.passAt1 === null ? "-" : percent(gate.metrics.passAt1)}), infrastructure errors ${gate.metrics.infrastructureErrors}`);
    for (const blocker of gate.blockers) console.log(`- ${blocker}`);
    if (values.report !== undefined) {
      const output = resolve(values.report);
      if (output === resolve(values.baseline) || output === resolve(values.run)) throw new Error("write the release gate to a new path");
      await store(output, gate);
      console.log(`Report: ${output}`);
    }
    return gate.ready ? 0 : 1;
  }
  if (command === "compare") {
    if (!values.baseline || !values.run) throw new Error("compare requires --baseline and --run");
    const read = async (path: string) => JSON.parse(await readFile(path, "utf8")) as CodingRun;
    const [baseline, run] = await Promise.all([read(values.baseline), read(values.run)]);
    const comparison = compareCodingEfficiency(baseline, run);
    console.log(`${run.dataset.name} ${run.dataset.split} (${run.dataset.tasks.length} tasks, ${run.protocol.repeat} trials per task)`);
    for (const line of formatComparison(comparison)) console.log(line);
    console.log("Per-task resources (all attempts, baseline -> candidate):");
    for (const task of comparison.tasks) {
      const { baseline: before, candidate: after } = task.resources;
      const paired = task.completedResources;
      const evidence = task.completedPairs === 0 ? "no metered pass/pass pair"
        : `${task.completedPairs} pass/pass: ${paired.baseline.tokens} -> ${paired.candidate.tokens} tokens`;
      console.log(`${task.taskId}  ${before.tokens} -> ${after.tokens} tokens, ${before.requests} -> ${after.requests} calls, ${before.elapsedMs} -> ${after.elapsedMs} ms (${evidence})`);
    }
    const before = comparison.baseline.summary;
    const after = comparison.candidate.summary;
    console.log(`pass@1 ${before.resolved}/${before.evaluated} (${percent(before.passAt1!)}), then ${after.resolved}/${after.evaluated} (${percent(after.passAt1!)})`);
    console.log(`Lower completed-task tokens ${comparison.reducedTasks.length}/${comparison.tasks.length}. Pass-rate losses ${comparison.regressedTasks.length}. Quality ${comparison.qualityPassed ? "PASS" : "FAIL"}. Efficiency ${comparison.passed ? "PASS" : "FAIL"}.`);
    if (values.report !== undefined) {
      const output = resolve(values.report);
      if (output === resolve(values.baseline) || output === resolve(values.run)) throw new Error("write the comparison to a new path");
      await store(output, comparison);
      console.log(`Report: ${output}`);
    }
    if (run.dataset.tasks.length < 2) console.log("One task gives a directional result for that task.");
    if (values["require-efficiency"]) return comparison.passed ? 0 : 1;
    if (values["require-quality"]) return comparison.qualityPassed ? 0 : 1;
    return comparison.decision === "REGRESSION" ? 1 : 0;
  }
  if (values.report !== undefined || values["require-efficiency"] || values["require-quality"]) throw new Error("--report, --require-efficiency and --require-quality require compare or release");

  const scripted = command === "smoke";
  if (scripted && (values.dataset || values.only || values.repeat || values.concurrency || values.model || values.endpoint)) throw new Error("smoke uses a fixed local task and provider");
  const dataset = await loadDataset(resolve(values.dataset ?? manifest));
  const selected = scripted ? ["slugify-lowercase"] : values.only?.split(",").map((id) => id.trim());
  if (selected?.some((id) => !dataset.tasks.some((task) => task.id === id))) throw new Error("--only contains an unknown task id");
  const tasks = dataset.tasks.filter((task) => selected === undefined || selected.includes(task.id));
  const selection = datasetRecord(dataset, tasks);
  console.log(`${selection.name} ${selection.split} ${selection.version}`);
  if (command === "list") {
    for (const task of tasks) console.log(`${task.id} ${task.source} ${task.capability} (${task.cases.length} checks)`);
    return 0;
  }

  const out = resolve(values.out ?? join(repo, ".clone-ai", "benchmark", "coding"));
  const started = new Date();
  const path = join(out, resultFileName(`coding-${command}`, started));
  const grader = await dockerGrader(values.image ?? IMAGE);
  if (command === "grade") {
    if (tasks.length !== 1 || !values.patch) throw new Error("grade requires exactly one task and --patch");
    const task = tasks[0]!;
    const patch = validatePatch(task, JSON.parse(await readFile(values.patch, "utf8")));
    const grade = await grader.grade(task, patch);
    await store(path, { kind: "coding-grade", startedAt: started.toISOString(), dataset: selection, grader: grader.identity, grade });
    console.log(`${grade.passed ? "PASS" : "FAIL"} ${task.id}\nReport: ${path}`);
    return grade.passed ? 0 : 1;
  }
  if (command === "qualify") {
    const qualifications = await controls(grader, tasks);
    await store(path, { kind: "coding-qualification", startedAt: started.toISOString(), dataset: selection, grader: grader.identity, qualifications });
    console.log(`Report: ${path}`);
    return qualifications.every((result) => result.ready) ? 0 : 2;
  }

  const model = scripted ? SCRIPTED_MODEL : (values.model ?? process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "").trim();
  if (model === "") throw new Error("set --model to an id served by your provider");
  if (!scripted && model === SCRIPTED_MODEL) throw new Error("use the smoke command for the scripted provider");
  const repeat = integer("--repeat", values.repeat, 1, 1, 20);
  const concurrency = integer("--concurrency", values.concurrency, 1, 1, 8);
  const options: AgentOptions = {
    model, endpoint: scripted ? "scripted" : endpointUrl(values.endpoint ?? process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425"),
    timeoutMs: integer("--timeout-ms", values["timeout-ms"], 120_000, 1_000, 1_800_000),
    maxCalls: integer("--max-calls", values["max-calls"], 20, 1, 100),
    maxCompletionTokens: integer("--max-completion-tokens", values["max-completion-tokens"], 2_048, 1, 32_768),
    environment: scripted ? {} : agentEnvironment(),
  };
  const git = await readGitState(repo);
  if (!git.dirty) git.dirty = (await gitRunner(["status", "--porcelain", "--untracked-files=normal", "--", "src", "benchmark", "package-lock.json"], repo)).trim() !== "";
  if (git.dirty && !scripted && !values["allow-dirty"]) throw new Error("commit the measured code or set --allow-dirty for an exploratory run");
  const sampling = samplingRecord(options.environment);
  const environment = await captureEnvironmentEnvelope({
    model: options.model,
    endpoint: options.endpoint,
    effort: sampling.effort,
    temperature: sampling.temperature,
    seed: sampling.seed,
    timeoutMs: options.timeoutMs,
    maxTokens: options.maxCompletionTokens,
    maxCalls: options.maxCalls,
    environment: process.env,
    harness: git,
  });
  const agent = await isolatedAgent(repo, grader.identity, options);
  try {
    const record: CodingRun = {
      kind: "coding-run", format: 1, startedAt: started.toISOString(), complete: false, dataset: selection, git,
      environment,
      protocol: { provider: scripted ? "scripted" : "openai-compatible", agent: options, grader: grader.identity, agentVersion: agent.version, evaluatorVersion: digest(await readFile(new URL(import.meta.url))), sampling, repeat, concurrency },
      qualifications: [], trials: [], summary: summarize([]),
    };
    await store(path, record);
    console.log(`Report: ${path}`);
    record.qualifications = await controls(grader, tasks);
    await store(path, record);
    if (!record.qualifications.every((result) => result.ready)) return 2;
    const jobs = Array.from({ length: repeat }, (_, index) => tasks.map((task) => ({ task, attempt: index + 1 }))).flat();
    const complete = await runTrialBatches(jobs, concurrency,
      ({ task, attempt }) => runTrial(agent, grader, task, attempt), async (trial) => {
        record.trials.push(trial);
        record.summary = summarize(record.trials);
        await store(path, record);
        console.log(`${trial.status} ${trial.taskId} ${trial.attempt}/${repeat} ${(trial.durationMs / 1_000).toFixed(1)}s ${trial.tokens} tokens${trial.reason ? ` ${trial.reason}` : ""}`);
      });
    if (!complete) return 2;
    record.complete = true;
    record.finishedAt = new Date().toISOString();
    await store(path, record);
    console.log(
      `Resolved ${record.summary.resolved}/${record.summary.evaluated}, ${record.summary.tokens} tokens, `
      + `${record.summary.modelRequests} model requests; time limit ${record.protocol.agent.timeoutMs} ms, `
      + `timeouts ${record.summary.timedOut}/${record.summary.attempted}`,
    );
    if (record.summary.timedOut > 0) {
      console.log(
        `Timeout-limited: ${record.summary.timedOut} trial(s) hit the ${record.protocol.agent.timeoutMs} ms limit; `
        + "the record is a signal, not a gate.",
      );
    }
    return record.summary.resolved === record.summary.evaluated ? 0 : 1;
  } finally {
    await agent.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error(message(error));
    process.exitCode = 2;
  });
}
