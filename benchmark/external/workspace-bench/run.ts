#!/usr/bin/env node
/**
 * The Workspace-Bench-Lite runner: each task's workspace is one owner request
 * to `runMainAgentQuery`, in a fresh clone home, collected the way the
 * benchmark collects its own harnesses, then judged by the benchmark's own
 * `agent_as_a_judge.py` and folded into rubric pass rate and task success.
 *
 *     node --experimental-strip-types benchmark/external/workspace-bench/run.ts --seed pilot --size 20
 *
 * The upstream checkout lives outside this repository (default
 * `<repository root>/.clone-ai/external/workspace-bench`) and must be at the
 * pinned commit. Nothing from it is copied into this repository; its scripts
 * are invoked where they are. Exit codes follow the owner runner: 0 when the
 * run completed, 1 when the harness failed, 2 for an invalid run (wrong pin,
 * missing data, a judge environment without the image's tools, a run the cap
 * cut short, a judge that returned no verdict for any task).
 *
 * Workspace-Bench-Lite 运行器：每个任务的工作区是对 `runMainAgentQuery` 的一次所有者请求，
 * 在全新的 clone home 里进行，按基准收集自带 harness 的方式收集，再由基准自己的
 * `agent_as_a_judge.py` 评判，折算成 rubric 通过率与任务成功率。
 *
 *     node --experimental-strip-types benchmark/external/workspace-bench/run.ts --seed pilot --size 20
 *
 * 上游检出在本仓库之外（默认 `<仓库根>/.clone-ai/external/workspace-bench`），且必须处于 pin 的
 * commit。不从它复制任何东西进本仓库；它的脚本在原地被调用。退出码与所有者运行器一致：运行
 * 完成为 0，harness 失败为 1，无效运行（pin 不对、数据缺失、裁判环境缺镜像的工具、被上限截断、
 * 裁判对任何任务都没有给出判定）为 2。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runMainAgentQuery } from "../../../src/application/run-main-query.ts";
import { RunQueueConsumer } from "../../../src/application/run-queue.ts";
import { prepareCloneHome, resolveClonePaths } from "../../../src/config/clone-home.ts";
import { defaultWorkerProfiles } from "../../../src/config/worker-settings.ts";
import { createRuntimeAssembly } from "../../../src/core/runtime-factory.ts";
import { createJournalStore } from "../../../src/core/sqlite-journal.ts";
import { OwnerQuestionBroker } from "../../../src/main-agent/owner-questions.ts";
import { createConfiguredAgentRegistry } from "../../../src/workers/configured-worker-registry.ts";
import { readGitState, resultFileName, resultPath, samplingRecord } from "../../run-record.ts";
import { journalFacts, type JournalEvent } from "../../owner/checks.ts";
import { capReached, keptEvents, ownerBenchmarkModel, seedCloneHome, type CapState } from "../../owner/run.ts";
import type { OwnerTask } from "../../owner/tasks.ts";
import {
  JUDGE_IMAGE_NODE_MODULES,
  JUDGE_IMAGE_PYTHON_MODULES,
  JUDGE_IMAGE_TOOLS,
  JUDGE_PYTHON_REQUIRED,
  JUDGE_SKILLS,
  PINNED_UPSTREAM_COMMIT,
  agentJson,
  aggregateVerdicts,
  caseStatus,
  checkPin,
  cleanTargetOutputDir,
  collectOutputPaths,
  collectVerdicts,
  copyFromManifest,
  copyMisplacedOutputs,
  copyOutputs,
  formatAggregate,
  judgeCommand,
  judgeEnvironmentMissing,
  judgeSkillsPresent,
  judgeYaml,
  listTasks,
  parseModuleProbe,
  parsePythonListPaths,
  portableCaseDir,
  prepareJudgeConfig,
  prepareWorkDir,
  probeExecutables,
  pythonModuleProbe,
  resolveNodeModules,
  runnerStatus,
  safeName,
  selectByIds,
  selectSlice,
  snapshotWorkDirFiles,
  standardWorkDir,
  taskRole,
  taskToRunnerInput,
  TASK_TARGET_OUTPUT_DIR,
  type Aggregate,
  type BenchTask,
  type JudgeConfig,
  type RunnerInput,
  type TaskVerdict,
  type TurnResult,
} from "./adapter.ts";

const execFileAsync = promisify(execFile);

/** This directory, `benchmark/external/workspace-bench/`. 本目录。 */
const adapterDirectory = fileURLToPath(new URL(".", import.meta.url));
const repositoryRoot = resolve(adapterDirectory, "..", "..", "..");

const HELP = `Usage: node --experimental-strip-types benchmark/external/workspace-bench/run.ts [options]

Runs a slice of Workspace-Bench-Lite through the Main Agent against the endpoint
in CLONE_AI_NATIVE_BASE_URL (default http://127.0.0.1:3425), then judges it with
the benchmark's own agent_as_a_judge.py and reports rubric pass rate and task
success. A slice is not the set.

  --upstream <dir>        the Workspace-Bench checkout (default <repository root>/.clone-ai/external/workspace-bench);
                          it must be at the pinned commit ${PINNED_UPSTREAM_COMMIT.slice(0, 12)}
  --upstream-commit <sha> accept another upstream commit, after re-reading agent_runner.py for changes
  --language <en|cn>      which Lite metadata to run (default en)
  --seed <name>           seed of the slice (default pilot)
  --size <n>              how many tasks the slice holds (default 20)
  --task-ids <ids>        run exactly these tasks, comma-separated; overrides --seed and --size
  --model <id>            model id; default CLONE_AI_BENCH_MAIN_MODEL, then CLONE_AI_NATIVE_MODEL,
                          then deepseek/deepseek-v4.1-flash
  --endpoint <url>        the model endpoint; default CLONE_AI_NATIVE_BASE_URL, then http://127.0.0.1:3425
  --judge-model <id>      the judge model (default JUDGE_MODEL, then the agent model)
  --judge-endpoint <url>  an Anthropic-compatible endpoint for the judge (default JUDGE_BASE_URL, then the endpoint)
  --out <dir>             where the run directory goes (default benchmark/results/workspace-bench)
  --max-tokens <n>        stop before the journaled tokens would pass this (default 3500000)
  --timeout-ms <n>        one task's wall-clock limit (default 2000000, the benchmark's 2000 s)
  --question-grace-ms <n> how long an owner question stands before the turn is stopped (default 2000)
  --judge-workers <n>     parallel judge processes (default 3)
  --python <path>         the Python that runs the judge; it needs yaml and tqdm (default python3)
  --judge-config-dir <dir> a Claude Code config directory for the judge that already holds
                          skills/{docx,pdf,pptx,xlsx} (default: built from the pinned checkout's
                          evaluation/skills/office and removed afterwards)
  --allow-host-judge-tools  judge on the host even without the image's document tools; the
                          record names what was missing. Without it the run stops before judging
  --keep                  keep the clone home and workspace of every task
  --skip-judge            run the agent and collect outputs, but do not judge
  --judge-only <dir>      judge an existing run directory (its cases must hold agent.json) and exit
  --allow-dirty           run on a tree with uncommitted changes (recorded as dirty: true)
  --help                  show this text

Exit codes: 0 the run completed (look at the record for the scores)
            1 the harness failed: every task ended in a runtime error
            2 invalid run: wrong pin, missing data or judge dependencies, a judge environment
              without the image's tools, a run the cap cut short, or a judge that returned no
              verdict for any task`;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function numericOption(name: string, fallback: number): number {
  const raw = option(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

/** Environment the runtime reads; set for one task and restored afterwards. 运行时读取的环境；为一个任务设置，之后恢复。 */
interface RuntimeEnvironment {
  runtime?: string;
  model?: string;
  base?: string;
  mainModel?: string;
}

function captureEnvironment(): RuntimeEnvironment {
  const { CLONE_AI_MAIN_RUNTIME, CLONE_AI_NATIVE_MODEL, CLONE_AI_NATIVE_BASE_URL, CLONE_AI_MAIN_MODEL } = process.env;
  return {
    ...(CLONE_AI_MAIN_RUNTIME === undefined ? {} : { runtime: CLONE_AI_MAIN_RUNTIME }),
    ...(CLONE_AI_NATIVE_MODEL === undefined ? {} : { model: CLONE_AI_NATIVE_MODEL }),
    ...(CLONE_AI_NATIVE_BASE_URL === undefined ? {} : { base: CLONE_AI_NATIVE_BASE_URL }),
    ...(CLONE_AI_MAIN_MODEL === undefined ? {} : { mainModel: CLONE_AI_MAIN_MODEL }),
  };
}

function applyEnvironment(model: string, baseUrl: string): void {
  process.env.CLONE_AI_MAIN_RUNTIME = "native";
  process.env.CLONE_AI_MAIN_MODEL = model;
  process.env.CLONE_AI_NATIVE_MODEL = model;
  process.env.CLONE_AI_NATIVE_BASE_URL = baseUrl;
}

function restoreEnvironment(saved: RuntimeEnvironment): void {
  for (const [key, value] of Object.entries({
    CLONE_AI_MAIN_RUNTIME: saved.runtime,
    CLONE_AI_NATIVE_MODEL: saved.model,
    CLONE_AI_NATIVE_BASE_URL: saved.base,
    CLONE_AI_MAIN_MODEL: saved.mainModel,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/**
 * Wait until no run is still moving, so a queued proposal is measured by
 * what it did. Bounded by the task's deadline.
 * Copied from `benchmark/owner/run.ts`, where it is not exported.
 * 等到没有 Run 还在动，这样被排队的提案以它做了什么来衡量。受任务截止时间约束。
 * 复制自 `benchmark/owner/run.ts`，那里它没有导出。
 */
async function waitForRuns(runtime: { refresh: () => Promise<void>; listRuns: () => Array<{ id: string; status: string }> }, deadline: number): Promise<void> {
  const settled = new Set(["completed", "failed", "cancelled", "waiting_approval", "waiting_review"]);
  while (Date.now() < deadline) {
    await runtime.refresh();
    if (runtime.listRuns().every((run) => settled.has(run.status))) return;
    await new Promise((done) => setTimeout(done, 500));
  }
}

export interface TurnOptions {
  model: string;
  baseUrl: string;
  timeoutMs: number;
  questionGraceMs: number;
  keep: boolean;
  /** Test seam: the query the runner drives. Default is runMainAgentQuery. 测试切口：运行器驱动的查询；默认为 runMainAgentQuery。 */
  query?: typeof runMainAgentQuery;
}

/**
 * One owner request over `input.workspacePath`, in a fresh clone home that
 * holds nothing of the owner's except the bundled agent-tools server.
 * Copied from `runOwnerSample` in `benchmark/owner/run.ts` (the part between
 * the fresh home and the journal read); that function cannot be imported
 * for this use because it copies a fixture from `benchmark/owner/fixtures`
 * and judges with the owner set's checker.
 * 一次针对 `input.workspacePath` 的所有者请求，在一个全新的 clone home 里——除了随包的
 * agent-tools 服务器，里面没有所有者的任何东西。复制自 `benchmark/owner/run.ts` 的
 * `runOwnerSample`（从新建 home 到读 journal 的那段）；该函数不能为此直接导入，因为它从
 * `benchmark/owner/fixtures` 复制测试库并用所有者集的检查器判定。
 */
export async function runTurn(input: RunnerInput, options: TurnOptions): Promise<TurnResult> {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-workspace-bench-home-"));
  const started = Date.now();
  const deadline = started + options.timeoutMs;
  const questions: Array<{ question: string }> = [];
  const seenQuestions = new Set<string>();
  let reply = "";
  let error: string | undefined;
  let timedOut = false;
  let events: JournalEvent[] = [];
  const saved = captureEnvironment();
  const broker = new OwnerQuestionBroker();
  const controller = new AbortController();
  const timers: NodeJS.Timeout[] = [];
  let consumer: RunQueueConsumer | undefined;
  let assembly: Awaited<ReturnType<typeof createRuntimeAssembly>> | undefined;
  try {
    await prepareCloneHome(resolveClonePaths({ dataDirectory: home }));
    // Only the agent-tools server goes in: no earlier turn, no memory, nothing of the owner's.
    // 只装入 agent-tools 服务器：没有更早的回合、没有记忆、没有所有者的任何东西。
    await seedCloneHome({ id: input.taskId, mcp: "agent-tools" } as OwnerTask, home, input.workspacePath);
    applyEnvironment(options.model, options.baseUrl);
    const built = await createRuntimeAssembly({ dataDirectory: home, workspacePath: input.workspacePath });
    assembly = built;
    consumer = new RunQueueConsumer({
      runtime: built.runtime,
      journal: built.journal,
      registry: async () => createConfiguredAgentRegistry(defaultWorkerProfiles(), {
        dataDirectory: home,
        workspacePath: input.workspacePath,
        failureCatalog: built.failureCatalog,
      }),
      intervalMs: 1_000,
    });
    consumer.start();
    // The owner walked away: record every question the broker lists, and stop
    // the turn a grace period after the first one.
    // 所有者离开了：记录经纪人列出的每个问题，并在第一个问题出现的一段宽限期后停掉回合。
    const poller = setInterval(() => {
      for (const pending of broker.list()) {
        if (seenQuestions.has(pending.id)) continue;
        seenQuestions.add(pending.id);
        questions.push({ question: pending.question });
        if (seenQuestions.size === 1) {
          const stop = setTimeout(() => controller.abort(), options.questionGraceMs);
          stop.unref?.();
          timers.push(stop);
        }
      }
    }, 50);
    timers.push(poller);
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1_000, options.timeoutMs));
    timeout.unref?.();
    timers.push(timeout);
    const query = options.query ?? runMainAgentQuery;
    try {
      const result = await query(home, input.prompt, {
        source: "companion",
        auditHome: join(home, ".audit"),
        workspacePath: input.workspacePath,
        questions: broker,
        signal: controller.signal,
      });
      reply = result.reply;
      error = result.error;
    } catch (caught: unknown) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    await waitForRuns(built.runtime, deadline);
    await consumer.stop();
    built.close();
    assembly = undefined;
    consumer = undefined;
    for (const timer of timers) clearTimeout(timer);
    broker.closeAll();
    const journal = createJournalStore(home);
    try {
      events = (await journal.list()) as JournalEvent[];
    } finally {
      (journal as { close?: () => void }).close?.();
    }
  } finally {
    for (const timer of timers) clearTimeout(timer);
    broker.closeAll();
    restoreEnvironment(saved);
    await consumer?.stop().catch(() => undefined);
    assembly?.close();
    if (!options.keep) await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
  const facts = journalFacts(events);
  return { reply, error, timedOut, durationMs: Date.now() - started, totalTokens: facts.totalTokens, modelCalls: facts.modelCalls, questions: questions.length, events };
}

/** One task's record in the run record. 运行记录里一个任务的条目。 */
export interface WorkspaceBenchTaskRecord {
  taskId: string;
  fileSystem: string;
  language: string;
  status: string;
  runnerStatus: string;
  durationMs: number;
  totalTokens: number;
  modelCalls: number;
  toolCalls: string[];
  outputs: string[];
  questions: number;
  caseDir: string;
  promptHash: string;
  error?: string;
  verdict?: TaskVerdict;
}

/** What the judge ran with, measured against the image's checks; written so a biased judge can be told from a measured agent. 裁判以什么运行，对照镜像的检查记录下来；这样有偏的裁判才能与被测量的 agent 区分开。 */
export interface JudgeEnvironmentRecord {
  /** Where `WORKSPACE_BENCH_CLAUDE_CONFIG_DIR` pointed. `WORKSPACE_BENCH_CLAUDE_CONFIG_DIR` 指向的位置。 */
  configDir: string;
  /** `built` from the pinned checkout's office skills, or `given` through --judge-config-dir. 从 pin 住检出的办公技能 `built`，或经 --judge-config-dir `given`。 */
  configSource: "built" | "given";
  skills: string[];
  tools: Record<string, boolean>;
  pythonModules: Record<string, boolean>;
  nodeModules: Record<string, boolean>;
  missing: string[];
  /** True when the host lacked image tools and the run judged anyway (--allow-host-judge-tools). 宿主机缺镜像工具而仍然评判时为 true（--allow-host-judge-tools）。 */
  departure: boolean;
}

export interface WorkspaceBenchRunRecord {
  recordVersion: 1;
  ranAt: string;
  gitCommit: string;
  dirty: boolean;
  upstreamCommit: string;
  dataset: "Workspace-Bench-Lite";
  language: string;
  slice: { seed: string; size: number; taskIds: string[]; note: string };
  model: string;
  endpoint: string;
  /** `modelName` is the slash-free name the judge's verdict files carry. `modelName` 是裁判判定文件所用的无斜杠名字。 */
  judge: { model: string; modelName: string; endpoint: string; skipped: boolean; environment?: JudgeEnvironmentRecord };
  temperature: number | "provider-default";
  seed: number | "not-sent";
  effort: string | "provider-default";
  timeoutMs: number;
  tasks: WorkspaceBenchTaskRecord[];
  summary: Aggregate;
  capped?: { samples: number; tokens: number; maxTokens: number };
  judgeFailed?: boolean;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * Set up one case the way `agent_runner.py` does, run the turn, collect the
 * outputs into `<case>/output`, and write `metadata.json`, `agent.json`,
 * `agent.log` and `raw/` as `standard_output.md` specifies.
 * `Departure`: the workspace is removed after collection unless `--keep`,
 * where upstream keeps it for a failed case; the judge reads `output/`, not
 * the workspace, and a kept workspace is gigabytes.
 * 按 `agent_runner.py` 的方式搭建一个 case，运行一回合，把产出收集进 `<case>/output`，并按
 * `standard_output.md` 写出 `metadata.json`、`agent.json`、`agent.log` 与 `raw/`。
 * `Departure`：收集之后工作区被删除，除非 `--keep`；上游对失败的 case 保留工作区。裁判读的是
 * `output/` 而不是工作区，而留下来的工作区有好几 GB。
 */
export async function runTask(task: BenchTask, context: { evalRoot: string; runsRoot: string; upstreamCommit: string; turn: TurnOptions; keep: boolean; model: string; endpoint: string; log: (line: string) => void }): Promise<WorkspaceBenchTaskRecord> {
  const caseDir = join(context.runsRoot, safeName(task.id));
  await rm(caseDir, { recursive: true, force: true });
  await mkdir(caseDir, { recursive: true });
  const workDir = join(caseDir, "workdir");
  await prepareWorkDir(standardWorkDir(task, context.evalRoot), workDir);
  await copyFromManifest(task, workDir);
  await cleanTargetOutputDir(workDir);
  const input = taskToRunnerInput(task, workDir);
  const rawDir = join(caseDir, "raw");
  await mkdir(rawDir, { recursive: true });
  const before = await snapshotWorkDirFiles(workDir);
  const started = Date.now();
  const turn = await runTurn(input, context.turn);
  const statusRaw = runnerStatus(turn);
  const misplaced = await copyMisplacedOutputs(workDir, before, started / 1000 - 1, rawDir, input.expectedOutputFiles);
  const collected = await collectOutputPaths(workDir, input.expectedOutputFiles, [], turn.reply);
  const methods = [...collected.methods];
  if (misplaced.length > 0) methods.push("misplaced_output_diff");
  if (statusRaw !== "ok") {
    methods.length = 0;
    methods.push(...(collected.paths.length > 0 ? ["partial_due_to_status:" + statusRaw] : ["skipped", `status:${statusRaw}`]));
  }
  const manifest = await copyOutputs(collected.paths, join(caseDir, "output"), join(workDir, TASK_TARGET_OUTPUT_DIR));
  const status = caseStatus(statusRaw, manifest.length);
  // metadata.json is written after the turn, never before: it holds the rubrics,
  // and the agent must not be able to read them from the case directory.
  // metadata.json 在回合之后才写，绝不提前：它装着 rubrics，agent 不能从 case 目录读到它们。
  await writeJson(join(caseDir, "metadata.json"), { ...task.metadata, __metadata_path: task.metadataPath });
  const returnedPaths = parsePythonListPaths(turn.reply);
  await writeJson(join(caseDir, "agent.json"), agentJson(input, turn, status, { manifest, methods, misplaced, returnedPaths }, context.model, context.endpoint));
  await writeFile(join(caseDir, "agent.log"), [
    `agent=CloneAI model=${context.model}`,
    `workDir=${workDir}`,
    `upstreamCommit=${context.upstreamCommit}`,
    `baseUrl=${context.endpoint}`,
    `llmModel=${context.model}`,
    `timeoutSec=${context.turn.timeoutMs / 1000}`,
    `status=${status} runnerStatus=${statusRaw} durationMs=${turn.durationMs}`,
    `turns=n/a promptTokens=n/a completionTokens=n/a totalTokens=${turn.totalTokens}`,
    `retrievalMethod=${JSON.stringify(methods)} outputs=${manifest.length} returnedPaths=${returnedPaths.length}`,
    ...(misplaced.length > 0 ? [`misplacedOutputs=${misplaced.length}`] : []),
    ...(turn.error === undefined ? [] : [`error=${turn.error}`]),
    "",
  ].join("\n"), "utf8");
  await writeFile(join(rawDir, "stdout.txt"), turn.reply.slice(0, 200_000), "utf8");
  await writeFile(join(rawDir, "stderr.txt"), turn.error ?? "", "utf8");
  await writeFile(join(rawDir, "journal.json"), `${JSON.stringify(keptEvents(turn.events), null, 2)}\n`, "utf8");
  if (!context.keep) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  const facts = journalFacts(turn.events);
  const record: WorkspaceBenchTaskRecord = {
    taskId: task.id,
    fileSystem: taskRole(task.metadata),
    language: input.language,
    status,
    runnerStatus: statusRaw,
    durationMs: turn.durationMs,
    totalTokens: turn.totalTokens,
    modelCalls: turn.modelCalls,
    toolCalls: [...facts.mainAgentTools, ...facts.workerTools].map((call) => call.tool),
    outputs: manifest.map((entry) => entry.outputPath),
    questions: turn.questions,
    caseDir,
    promptHash: createHash("sha256").update(input.prompt).digest("hex").slice(0, 16),
    ...(turn.error === undefined ? {} : { error: turn.error }),
  };
  context.log(`  ${task.id.padEnd(8)} ${status.padEnd(7)} ${(turn.durationMs / 1000).toFixed(1).padStart(7)}s ${String(turn.totalTokens).padStart(8)} tok calls=${turn.modelCalls} tools=${record.toolCalls.length} outputs=${manifest.length}`);
  return record;
}

/**
 * Measure the judge's environment against the image's checks. The skills come
 * from the pinned checkout (or a directory the flag names); the tools are
 * probed on the host the judge will run on.
 * `Departure`: upstream runs the judge inside `workspace-bench:local`, where
 * all of this is installed. Here the judge runs on the host.
 * 对照镜像的检查度量裁判的环境。技能来自 pin 住的检出（或标志点名的目录）；工具在裁判
 * 将要运行的宿主机上探测。`Departure`：上游在 `workspace-bench:local` 里跑裁判，那里这些
 * 全都装好了。这里裁判跑在宿主机上。
 */
export async function judgeEnvironment(context: { upstreamRoot: string; runsRoot: string; python: string; configDir: string; configSource: "built" | "given" }): Promise<JudgeEnvironmentRecord> {
  const skills = context.configSource === "built" ? await prepareJudgeConfig(context.upstreamRoot, context.configDir) : await judgeSkillsPresent(context.configDir);
  const tools = await probeExecutables(JUDGE_IMAGE_TOOLS, process.env.PATH);
  const probe = pythonModuleProbe(context.python, [...JUDGE_PYTHON_REQUIRED, ...JUDGE_IMAGE_PYTHON_MODULES]);
  let probeStdout: string;
  try {
    probeStdout = (await execFileAsync(probe.file, probe.args, { maxBuffer: 1024 * 1024 })).stdout;
  } catch (error: unknown) {
    throw new Error(`the judge Python ${context.python} could not be run: ${error instanceof Error ? error.message : String(error)}`);
  }
  const pythonModules = parseModuleProbe(probeStdout, [...JUDGE_PYTHON_REQUIRED, ...JUDGE_IMAGE_PYTHON_MODULES]);
  // The judge's scripts run inside its view under the runs root, so that is where `require` starts; NODE_PATH entries come next, as in the image.
  // 裁判的脚本在 runs 根目录下的视图里运行，所以 `require` 从那里开始；接着是 NODE_PATH 条目，与镜像一致。
  const nodePath = (process.env.NODE_PATH ?? "").split(delimiter).filter((dir) => dir.length > 0);
  const nodeModules = resolveNodeModules(JUDGE_IMAGE_NODE_MODULES, [context.runsRoot, ...nodePath]);
  return {
    configDir: context.configDir,
    configSource: context.configSource,
    skills,
    tools,
    pythonModules,
    nodeModules,
    missing: [],
    departure: false,
  };
}

/** The names the judge's own imports hide under in `missing`, so the gate can refuse them even with the departure flag. 裁判自身导入在 `missing` 里用的名字，这样即使带了偏离标志，闸门也能拒绝它们。 */
function requiredPythonMissing(environment: JudgeEnvironmentRecord): string[] {
  return JUDGE_PYTHON_REQUIRED.filter((name) => environment.pythonModules[name] !== true).map((name) => `python:${name}`);
}

/** Judge every case under `runsRoot` and fold the verdicts; a case without a verdict file is counted as judge-failed, not dropped. 对 `runsRoot` 下每个 case 评判并折算；没有判定文件的 case 记为裁判失败，而不是丢弃。 */
async function judgeAll(context: { upstreamRoot: string; runsRoot: string; judge: JudgeConfig; workers: number; python: string; configDir: string; out: string; log: (line: string) => void }): Promise<Map<string, TaskVerdict>> {
  const yamlPath = join(context.out, "judge.yaml");
  await writeFile(yamlPath, judgeYaml(context.judge), "utf8");
  const command = judgeCommand(context.upstreamRoot, context.runsRoot, yamlPath, context.workers, { python: context.python, configDir: context.configDir });
  context.log(`Judging with ${context.judge.model} at ${context.judge.baseUrl} (${command.args.join(" ")}); Claude config ${context.configDir}`);
  await execFileAsync(command.file, command.args, { cwd: command.cwd, env: { ...process.env, ...command.env }, maxBuffer: 64 * 1024 * 1024 });
  const verdicts = await collectVerdicts(context.runsRoot);
  for (const verdict of verdicts.values()) {
    context.log(`  ${verdict.taskId.padEnd(8)} rubrics ${String(verdict.rubricsPassed).padStart(2)}/${verdict.rubricsTotal}${verdict.judgeFailed ? `  judge failed: ${verdict.judgeFailureReason ?? "the judge wrote no verdict"}` : ""}`);
  }
  return verdicts;
}

async function main(): Promise<number> {
  if (process.argv.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  const logPathOption = option("--out");
  const out = resolve(logPathOption ?? join(adapterDirectory, "..", "..", "results", "workspace-bench"));
  await mkdir(out, { recursive: true });
  const startedAt = new Date();
  const stem = resultFileName("workspace-bench", startedAt).replace(/\.json$/, "");
  const logPath = resultPath(out, `${stem}.log`);
  const log = (line: string): void => {
    appendFileSync(logPath, `${line}\n`, "utf8");
    console.log(line);
  };
  try {
    const git = await readGitState(repositoryRoot);
    if (git.dirty && !process.argv.includes("--allow-dirty")) throw new Error(`the working tree has uncommitted changes at ${git.gitCommit}. Commit first, or pass --allow-dirty to record the run as dirty.`);
    const upstreamRoot = resolve(option("--upstream") ?? join(repositoryRoot, ".clone-ai", "external", "workspace-bench"));
    const acceptedCommit = option("--upstream-commit") ?? PINNED_UPSTREAM_COMMIT;
    const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: upstreamRoot })).stdout.trim();
    checkPin(head, acceptedCommit);
    const evalRoot = join(upstreamRoot, "evaluation");
    const language = option("--language") ?? "en";
    if (language !== "en" && language !== "cn") throw new Error(`unknown language "${language}"; use en or cn.`);
    const tasksRoot = join(evalRoot, "tasks_lite");
    const tasks = await listTasks(tasksRoot);
    if (tasks.length === 0) throw new Error(`no Lite tasks under ${tasksRoot}. Fetch them first: python3 ${join(evalRoot, "scripts", "download_hf_assets.py")} --language ${language} --lite --workspaces --eval-root ${evalRoot}`);
    const model = ownerBenchmarkModel(process.env, option("--model"));
    const endpoint = (option("--endpoint") ?? process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/$/, "");
    const judge: JudgeConfig = {
      model: option("--judge-model") ?? process.env.JUDGE_MODEL ?? model,
      baseUrl: (option("--judge-endpoint") ?? process.env.JUDGE_BASE_URL ?? endpoint).replace(/\/$/, ""),
      apiKey: process.env.JUDGE_API_KEY ?? "local-gateway",
    };
    const idsRaw = option("--task-ids");
    let selected: BenchTask[];
    let slice: { seed: string; size: number; taskIds: string[]; note: string };
    if (idsRaw === undefined) {
      const seed = option("--seed") ?? "pilot";
      const size = Math.min(tasks.length, numericOption("--size", 20));
      const ids = selectSlice(tasks, seed, size);
      selected = selectByIds(tasks, ids);
      slice = { seed, size: ids.length, taskIds: ids, note: `a seeded slice of ${ids.length} of ${tasks.length} Lite tasks; a slice is not the set` };
    } else {
      const ids = idsRaw.split(",").map((id) => id.trim()).filter((id) => id.length > 0);
      selected = selectByIds(tasks, ids);
      slice = { seed: "task-ids", size: ids.length, taskIds: ids, note: `the named tasks, ${ids.length} of ${tasks.length} Lite; a slice is not the set` };
    }
    const judgeOnly = option("--judge-only");
    const skipJudge = process.argv.includes("--skip-judge");
    const runsName = `CloneAI--${safeName(model)}--${stem}`;
    const runsRoot = judgeOnly === undefined ? join(out, runsName) : resolve(judgeOnly);
    const sampling = samplingRecord();
    const keep = process.argv.includes("--keep");
    const cap: CapState = { maxSamples: Number.POSITIVE_INFINITY, maxTokens: numericOption("--max-tokens", 3_500_000), samples: 0, tokens: 0, largestSample: 0, largestByTask: {} };
    const timeoutMs = numericOption("--timeout-ms", 2_000_000);
    log(`Workspace-Bench-Lite: model=${model} endpoint=${endpoint} language=${language} tasks=${slice.taskIds.join(",")}`);
    log(`Commit ${git.gitCommit}${git.dirty ? " (dirty)" : ""}; upstream ${head}; slice seed=${slice.seed} size=${slice.size} of ${tasks.length}`);
    const records: WorkspaceBenchTaskRecord[] = [];
    let capped = false;
    if (judgeOnly === undefined) {
      for (const task of selected) {
        if (capReached(cap, task.id)) {
          capped = true;
          log(`  cap reached (${cap.samples} tasks, ${cap.tokens} tokens); stopping before ${task.id}`);
          break;
        }
        const record = await runTask(task, { evalRoot, runsRoot, upstreamCommit: head, turn: { model, baseUrl: endpoint, timeoutMs, questionGraceMs: numericOption("--question-grace-ms", 2_000), keep }, keep, model, endpoint, log });
        records.push(record);
        cap.samples += 1;
        cap.tokens += record.totalTokens;
        cap.largestSample = Math.max(cap.largestSample, record.totalTokens);
        cap.largestByTask[task.id] = Math.max(cap.largestByTask[task.id] ?? 0, record.totalTokens);
        await writeJson(resultPath(out, `${stem}.partial.json`), { records, slice, capped });
      }
      if (records.length === 0) throw new Error("no task ran; nothing to judge.");
      const harnessFailed = records.every((record) => record.error !== undefined && record.modelCalls === 0);
      if (harnessFailed) {
        log("\nThe harness failed: every task ended in a runtime error; nothing to judge.");
        return 1;
      }
    } else {
      log(`Judge only: ${runsRoot}`);
    }
    let verdicts = new Map<string, TaskVerdict>();
    let judgeEnvironmentRecord: JudgeEnvironmentRecord | undefined;
    if (!skipJudge) {
      const sdk = join(evalRoot, "node_modules", "@anthropic-ai", "claude-agent-sdk");
      await readFile(join(sdk, "package.json"), "utf8").catch(() => {
        throw new Error(`the judge runs through the Claude Agent SDK, which is not installed under ${sdk}. Run: npm install --prefix ${evalRoot}`);
      });
      const python = option("--python") ?? "python3";
      const given = option("--judge-config-dir");
      // The skills directory is built for this judge and thrown away with it, unless the flag names one to use as is.
      // 技能目录为这次裁判搭建、随它一起丢弃，除非标志点名了一个现成的。
      const configDir = given === undefined ? await mkdtemp(join(tmpdir(), "clone-ai-workspace-bench-judge-")) : resolve(given);
      try {
        const environment = await judgeEnvironment({ upstreamRoot, runsRoot, python, configDir, configSource: given === undefined ? "built" : "given" });
        judgeEnvironmentRecord = environment;
        // The skills and the judge's own imports are never waived: the adapter builds the first, and the judge
        // does not start without the second. Only the host's document tools can be a recorded departure.
        // 技能与裁判自身的导入从不豁免：前者由适配器搭建，缺了后者裁判起不来。只有宿主机的文档工具
        // 才能作为被记录的偏离。
        const missingSkills = JUDGE_SKILLS.filter((skill) => !environment.skills.includes(skill));
        if (missingSkills.length > 0) throw new Error(`the judge's Claude Code config ${configDir} has no skills/${missingSkills[0]}/SKILL.md; a --judge-config-dir must hold ${JUDGE_SKILLS.join(", ")} under skills/, as the image does`);
        const required = requiredPythonMissing(environment);
        if (required.length > 0) throw new Error(`the judge Python ${python} cannot import ${required.join(", ")}; install them into that Python (README, "The judge's environment")`);
        environment.missing = judgeEnvironmentMissing(environment);
        environment.departure = environment.missing.length > 0 && process.argv.includes("--allow-host-judge-tools");
        if (environment.missing.length > 0 && !environment.departure) {
          throw new Error(`the judge would run on the host without what the benchmark's image gives it: ${environment.missing.join(", ")}. Install them (README, "The judge's environment"), run the judge inside workspace-bench:local, or pass --allow-host-judge-tools to record the departure and go on.`);
        }
        if (environment.departure) log(`Judge departure: the host lacks ${environment.missing.join(", ")}; judging anyway, and the record says so.`);
        verdicts = await judgeAll({ upstreamRoot, runsRoot, judge, workers: numericOption("--judge-workers", 3), python, configDir, out, log });
      } finally {
        if (given === undefined) await rm(configDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const summary: Aggregate = skipJudge
      ? { tasks: records.length, rubricsTotal: 0, rubricsPassed: 0, rubricPassRate: 0, taskSuccessRate: 0, tasksSucceeded: 0, judgeFailed: records.length }
      : aggregateVerdicts([...verdicts.values()]);
    for (const record of records) record.verdict = verdicts.get(record.taskId);
    log(`\n${skipJudge ? "Judge skipped." : formatAggregate(summary)}`);
    if (!skipJudge && summary.judgeFailed > 0) log(`${summary.judgeFailed} task(s) have no judge verdict; their rubrics are left out of both rates, and the record says so.`);
    log(`Tokens ${records.reduce((sum, record) => sum + record.totalTokens, 0)}; slice: ${slice.note}`);
    const finishedAt = new Date();
    const record: WorkspaceBenchRunRecord = {
      recordVersion: 1,
      ranAt: finishedAt.toISOString(),
      gitCommit: git.gitCommit,
      dirty: git.dirty,
      upstreamCommit: head,
      dataset: "Workspace-Bench-Lite",
      language,
      slice,
      model,
      endpoint,
      judge: { model: judge.model, modelName: safeName(judge.model), endpoint: judge.baseUrl, skipped: skipJudge, ...(judgeEnvironmentRecord === undefined ? {} : { environment: judgeEnvironmentRecord }) },
      temperature: sampling.temperature,
      seed: sampling.seed,
      effort: sampling.effort,
      timeoutMs,
      // Case paths are relative to the record's directory: the record is committed, and it must not name the machine.
      // case 路径相对于记录所在目录：记录是要提交的，不能带出机器的名字。
      tasks: records.map((entry) => ({ ...entry, caseDir: portableCaseDir(out, entry.caseDir) })),
      summary,
      ...(capped ? { capped: { samples: cap.samples, tokens: cap.tokens, maxTokens: cap.maxTokens } } : {}),
      ...(summary.judgeFailed > 0 ? { judgeFailed: true } : {}),
    };
    const reportPath = resultPath(out, resultFileName("workspace-bench", finishedAt));
    await writeJson(reportPath, record);
    await rm(resultPath(out, `${stem}.partial.json`), { force: true });
    // The agent process's report, as upstream writes it; a judge-only pass leaves the one the run wrote.
    // agent 过程的报告，与上游写的一样；只评判的运行保留当初那次运行写下的那份。
    if (judgeOnly === undefined) {
      await writeJson(join(runsRoot, "agent_runner_report.json"), {
        runsRoot,
        agentId: "CloneAI",
        upstreamCommit: head,
        summary: { total: records.length, passed: records.filter((r) => r.status === "passed").length, failed: records.filter((r) => r.status === "failed").length, error: records.filter((r) => r.status === "error").length, timeout: records.filter((r) => r.status === "timeout").length },
        cases: records.map((r) => ({ caseId: r.taskId, outputDir: portableCaseDir(runsRoot, r.caseDir), status: r.status, durationMs: r.durationMs })),
        reportPath,
      });
    }
    log(`Report: ${reportPath}`);
    if (capped) {
      log("Invalid run: the token cap stopped the slice before every task ran; the record is partial.");
      return 2;
    }
    // A judge that produced nothing is not a zero: the record is kept, the run is invalid.
    // 什么都没产出的裁判不是零分：记录保留，运行无效。
    if (!skipJudge && summary.tasks === 0) {
      log(`Invalid run: no case directory with metadata.json under ${runsRoot}; nothing was judged.`);
      return 2;
    }
    if (!skipJudge && summary.judgeFailed === summary.tasks) {
      log(`Invalid run: the judge returned no verdict for any of the ${summary.tasks} task(s); its own output is under ${runsRoot}/<case>/raw/agent_as_a_judge/, and --judge-only ${runsRoot} judges again without the agent.`);
      return 2;
    }
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Invalid run: ${message}`);
    return 2;
  }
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
