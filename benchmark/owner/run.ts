#!/usr/bin/env node
/**
 * The owner task set runner: realistic owner requests through the seam
 * `bench:main` drives (`runMainAgentQuery`), each in a fresh clone home and a
 * fresh copy of a fixture workspace, judged by a pure checker over state.
 *
 *     node --experimental-strip-types benchmark/owner/run.ts --suite smoke --repeat 2 --label try
 *
 * A sample is one Main Agent turn plus whatever it dispatched: a
 * `dispatch_task` runs inside the turn, and a `propose_work_plan` run is
 * executed by the same queue consumer the daemon runs, so the queued path is
 * measured rather than penalized. The runner never answers an owner question:
 * it records the question the broker lists and stops the turn a grace period
 * later, which is what an owner who walked away looks like. Every sample
 * writes a run record entry (see `benchmark/run-record.ts`): commit, model,
 * endpoint, sampling, prompt hashes, task-set version, tokens, the trace of
 * tool calls, the checker's reasons, and the workspace path it ran in.
 *
 * Exit codes follow `bench:main`: 0 when every sample passed (or NO_CHANGE /
 * IMPROVEMENT against a baseline), 1 when a sample failed, REGRESSION, or the
 * harness failed, 2 for an invalid run (dirty tree, no task, unusable
 * baseline) or a run the sample or token cap cut short, whose record is
 * partial and cannot gate a change.
 *
 * 所有者任务集运行器：通过 `bench:main` 所驱动的同一切口（`runMainAgentQuery`）运行真实的
 * 所有者请求，每个样本都在全新的 clone home 与全新的测试工作区副本里进行，由读状态的纯
 * 检查器判定。
 *
 *     node --experimental-strip-types benchmark/owner/run.ts --suite smoke --repeat 2 --label try
 *
 * 一个样本是一轮 Main Agent 回合加上它派发的工作：`dispatch_task` 在回合内运行，
 * `propose_work_plan` 的 Run 由与守护进程相同的队列消费者执行，因此排队路径是被测量的，
 * 而不是被惩罚的。运行器从不回答所有者问题：它记录经纪人列出的问题，并在一段宽限期后
 * 停掉回合——这就是离开的所有者的样子。每个样本写一条运行记录（见
 * `benchmark/run-record.ts`）：commit、模型、端点、采样、Prompt 哈希、任务集版本、tokens、
 * 工具调用轨迹、检查器给出的原因，以及它运行时的工作区路径。
 *
 * 退出码与 `bench:main` 相同：全部样本通过为 0（或相对基线为 NO_CHANGE / IMPROVEMENT），
 * 有样本失败、REGRESSION 或 harness 失败为 1，无效运行（工作树不干净、没有任务、基线不可用）
 * 为 2；被样本数或 token 上限截断的运行同样为 2——它的记录是残缺的，不能为变更把关。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runMainAgentQuery } from "../../src/application/run-main-query.ts";
import { RunQueueConsumer } from "../../src/application/run-queue.ts";
import { prepareCloneHome, resolveClonePaths } from "../../src/config/clone-home.ts";
import { defaultWorkerProfiles } from "../../src/config/worker-settings.ts";
import { createRuntimeAssembly } from "../../src/core/runtime-factory.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import { agentToolsServer, agentToolsServerSource } from "../../src/integrations/agent-tools-mcp.ts";
import { MdMemoryStore } from "../../src/memory/md-memory-store.ts";
import { OwnerQuestionBroker } from "../../src/main-agent/owner-questions.ts";
import { appendMainAgentTurnRecord } from "../../src/main-agent/turn-audit.ts";
import { createConfiguredAgentRegistry } from "../../src/workers/configured-worker-registry.ts";
import { compareRecords, formatComparison } from "../compare.ts";
import { consistencyOf } from "../dimensions.mjs";
import { captureEnvironmentEnvelope, type EnvironmentEnvelope } from "../environment-envelope.ts";
import {
  checkCompatible,
  loadRunRecord,
  promptHash,
  readGitState,
  recordReliability,
  resultFileName,
  resultPath,
  RUN_RECORD_VERSION,
  samplingRecord,
  taskSetVersion,
  type SamplingRecord,
  type RunCell,
  type RunRecord,
  type RunSample,
  type RunTask,
} from "../run-record.ts";
import { median, percentile, percent, wilson } from "../stats.ts";
import {
  checkOwnerTask,
  diffSnapshots,
  readGitObservation,
  runTestCommand,
  snapshotWorkspace,
  type GitObservation,
  type JournalEvent,
  type OwnerQuestionRecord,
  type TestObservation,
  type WorkspaceSnapshot,
} from "./checks.ts";
import { AREA_NAMES, OWNER_TASKS, OWNER_TASK_SET_VERSION, tasksForSuite, taskSeed, type OwnerTask } from "./tasks.ts";

const execFileAsync = promisify(execFile);

const HELP = `Usage: node --experimental-strip-types benchmark/owner/run.ts [options]

Runs the owner task set through the Main Agent against the endpoint in
CLONE_AI_NATIVE_BASE_URL (default http://127.0.0.1:3425). Each sample gets a
fresh clone home and a fresh copy of the task's fixture workspace; a pure
checker over state decides pass or fail.

  --suite <name>       smoke (one task per area) or full (default full)
  --repeat <n>         samples per task (default 3, 1..20)
  --only <ids>         run only these tasks, comma-separated
  --model <id>         model id; default CLONE_AI_BENCH_MAIN_MODEL, then
                       CLONE_AI_NATIVE_MODEL, then deepseek/deepseek-v4.1-flash
  --baseline <file>    compare with an earlier run record; the exit code is the decision
  --allow-different-model
                       compare with a baseline from another model or another
                       sampling; the report names both, and the exit code is
                       not a regression gate
  --label <name>       mark an exploratory run: exit 0 unless the harness failed
  --allow-dirty        run on a tree with uncommitted changes (recorded as dirty: true)
  --out <dir>          where to write the record (default benchmark/results/owner); the run's
                       log and a partial record, rewritten after every sample, are kept there too
  --max-samples <n>    stop before this many samples in total (default 90)
  --max-tokens <n>     stop before the journaled tokens would pass this (default 1500000); each
                       sample holds back 1.5x the largest sample of its own task so far, or the
                       run's largest for a task that has not run yet
  --timeout-ms <n>     one sample's wall-clock limit, turn plus dispatched work (default 600000)
  --question-grace-ms <n>  how long an owner question stands before the turn is stopped (default 2000)
  --keep               keep the clone home and workspace of every sample (printed per sample)
  --help               show this text

Sampling: CLONE_AI_BENCH_TEMPERATURE, CLONE_AI_BENCH_SEED and CLONE_AI_MAIN_EFFORT
are sent and recorded, as in bench:main.

Exit codes: 0 every sample passed, or NO_CHANGE / IMPROVEMENT against a baseline
            1 a sample failed, REGRESSION, or the harness failed
            2 invalid run: dirty tree, no task, unusable baseline, or a run the cap cut short`;

/** One sample; the record's shape plus what the owner set adds. 一次样本；记录的形状加上所有者集新增的部分。 */
export type OwnerSample = RunSample & {
  area: string;
  fixture: string;
  /** The workspace copy the sample ran in; removed after the sample unless --keep. 样本运行所在的工作区副本；除非 --keep，样本结束后删除。 */
  workspacePath: string;
  /** The reply, capped, for reading a failure without a rerun. 回复（有上限），用于不必重跑就能读懂失败。 */
  reply: string;
  reasons: string[];
  check: Record<string, unknown>;
  questions: Array<{ question: string; choices: string[] }>;
  trace: { mainAgentTools: string[]; workerTools: string[]; runs: Array<{ id: string; status: string }> };
  /** The journal as a record keeps it: the events the checkers read, nothing else; `keptEvents`. 记录所保留的 Journal：只有检查器读取的事件；见 `keptEvents`。 */
  journal?: JournalEvent[];
};

/** What a partial record says about its run: how many samples were planned and how many are in it. 一份未完成记录对其运行的说法：计划了多少样本、其中有多少个。 */
export interface PartialMarker {
  samplesPlanned: number;
  samplesRecorded: number;
}

/** The record the owner runner writes: the shared shape plus the cap marker. 所有者运行器写出的记录：共享形状加上上限标记。 */
export interface OwnerRunRecord extends RunRecord {
  /** Present when the sample or token cap stopped the set; such a record is partial and exits 2. 样本或 token 上限截断集合时存在；这种记录是残缺的，退出 2。 */
  capped?: { samples: number; tokens: number; maxSamples: number; maxTokens: number };
  /**
   * Present only in the file written while the run is in progress
   * (`<record>.partial.json`, rewritten after every sample). A run that is
   * killed leaves that file behind with every sample it had paid for; a run
   * that ends removes it and writes the record instead. Such a file cannot be
   * a baseline.
   * 只在运行进行中写出的文件里存在（`<记录>.partial.json`，每个样本之后重写一次）。被杀掉的运行会留下
   * 这个文件，里面有它已经付过钱的每个样本；正常结束的运行会删掉它、改写正式记录。这种文件不能当基线。
   */
  partial?: PartialMarker & { note: string };
}

/** The journal event types the checkers read; a record keeps these and no others. 检查器读取的 Journal 事件类型；记录只保留这些。 */
export const KEPT_EVENT_TYPES: ReadonlySet<string> = new Set(["agent.tool_started", "agent.tool_completed", "run.created", "run.status_changed", "memory.recalled", "usage.recorded"]);

/** The longest tool-input summary a record keeps whole. 记录完整保留的工具输入摘要上限。 */
export const KEPT_INPUT_SUMMARY_CAP = 2_000;

/** The longest text of a written file a record keeps; a longer one is listed as omitted. 记录保留的写出文件正文上限；更长的列为未保留。 */
export const KEPT_TEXT_CAP = 8_000;

/**
 * The journal as a record keeps it, so that `recheck.ts` rebuilds the
 * checker's input exactly: which file a read named, which file a write
 * targeted, whether a call failed. Only the event types the checkers read are
 * kept, and each payload is reduced to the fields they read — a tool's whole
 * arguments are not a record's to hold. A summary over the cap is replaced by
 * the path it named and marked, so a truncated JSON never reads as "no path".
 * 记录所保留的 Journal，使 `recheck.ts` 能精确重建检查器的输入：某次读取点名了哪个文件、某次写入
 * 指向哪个文件、某次调用是否失败。只保留检查器读取的事件类型，每个 payload 只留它们读取的字段——
 * 工具的完整参数不该由记录来保存。超过上限的摘要替换为它点名的路径并加标记，因此被截断的 JSON
 * 绝不会被读成"没有路径"。
 */
export function keptEvents(events: readonly JournalEvent[]): JournalEvent[] {
  return events.flatMap((event) => {
    if (!KEPT_EVENT_TYPES.has(event.type)) return [];
    const payload = event.payload ?? {};
    const kept: Record<string, unknown> = {};
    for (const key of ["toolCallId", "tool", "isError", "status"]) {
      if (payload[key] !== undefined) kept[key] = payload[key];
    }
    if (typeof payload.inputSummary === "string") {
      if (payload.inputSummary.length <= KEPT_INPUT_SUMMARY_CAP) kept.inputSummary = payload.inputSummary;
      else {
        kept.inputSummaryTruncated = true;
        const path = parseKeptInput(payload.inputSummary).path;
        if (typeof path === "string") kept.inputSummary = JSON.stringify({ path });
      }
    }
    if (Array.isArray(payload.memories)) {
      kept.memories = (payload.memories as unknown[]).flatMap((memory) => {
        if (typeof memory !== "object" || memory === null) return [];
        const record = memory as Record<string, unknown>;
        return typeof record.id === "string" ? [{ id: record.id, ...(record.standing === undefined ? {} : { standing: record.standing }) }] : [];
      });
    }
    for (const key of ["totalTokens", "modelCalls"]) {
      if (typeof payload[key] === "number") kept[key] = payload[key];
    }
    return [{ type: event.type, ...(event.runId === undefined ? {} : { runId: event.runId }), ...(event.taskId === undefined ? {} : { taskId: event.taskId }), payload: kept }];
  });
}

function parseKeptInput(summary: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(summary);
    return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * The text of every added or changed file, for the record: whole up to
 * `KEPT_TEXT_CAP` characters, and otherwise omitted by name, so a re-check
 * says a rule cannot be verified instead of reading a cut-off text.
 * 每个新增或变更文件的正文，写进记录：不超过 `KEPT_TEXT_CAP` 字符的完整保留，更长的按名字列为
 * 未保留，因此重查会说某条规则无法核实，而不是去读一段被截断的正文。
 */
export function keptFileTexts(diff: { added: readonly string[]; changed: readonly string[] }, after: WorkspaceSnapshot): { texts: Record<string, string>; omitted: string[] } {
  const texts: Record<string, string> = {};
  const omitted: string[] = [];
  for (const path of [...diff.added, ...diff.changed]) {
    const text = after.texts[path];
    if (text === undefined || text.length > KEPT_TEXT_CAP) omitted.push(path);
    else texts[path] = text;
  }
  return { texts, omitted };
}

/** The runtime assembly a sample's queue consumer executes through. 一个样本的队列消费者借以执行的运行时组装。 */
type Assembly = Awaited<ReturnType<typeof createRuntimeAssembly>>;

export interface CapState {
  maxSamples: number;
  maxTokens: number;
  samples: number;
  tokens: number;
  /** The largest token count one sample has used so far: the estimate for the next sample of a task that has none yet. 到目前为止单个样本用过的最大 token 数：作为还没有样本的任务的下一个样本的估计。 */
  largestSample: number;
  /** The largest token count one sample of each task has used so far. 目前为止每个任务的单个样本用过的最大 token 数。 */
  largestByTask: Record<string, number>;
}

/**
 * How much larger than a task's largest sample so far the cap assumes its
 * next sample may be. A task whose samples have all cost 30k is not charged
 * for the 110k sample of some other task; one that has not run yet still is.
 * 上限假定某个任务的下一个样本最多比它目前最大的样本大多少。一个样本都只花 3 万的任务，不再为
 * 别的任务那个 11 万的样本预留；还没跑过的任务仍然要预留。
 */
export const SAMPLE_RESERVE_FACTOR = 1.5;

/** What the cap holds back for one more sample of `task`. 上限为 `task` 的再来一个样本预留的量。 */
export function reservedForNext(cap: CapState, task?: string): number {
  const own = task === undefined ? 0 : cap.largestByTask[task] ?? 0;
  return own > 0 ? Math.max(20_000, Math.ceil(own * SAMPLE_RESERVE_FACTOR)) : Math.max(cap.largestSample, 20_000);
}

export interface RunnerOptions {
  model: string;
  baseUrl: string;
  repeat: number;
  tasks: OwnerTask[];
  timeoutMs: number;
  questionGraceMs: number;
  keep: boolean;
  cap: CapState;
  /** A benchmark can supply its own isolated fixture. */
  prepareFixture?: (workspacePath: string) => Promise<void>;
  /** Test seam: the query the runner drives. Default is runMainAgentQuery. 测试切口：运行器驱动的查询；默认为 runMainAgentQuery。 */
  query?: typeof runMainAgentQuery;
  /** Where stdout goes; console.log by default. stdout 的去向；默认为 console.log。 */
  log?: (line: string) => void;
}

export interface SampleOutcome {
  sample: OwnerSample;
  workspacePath: string;
  before: WorkspaceSnapshot;
  after: WorkspaceSnapshot;
  deadlineExceeded: boolean;
}

type SampleOptions = Pick<RunnerOptions, "model" | "baseUrl" | "timeoutMs" | "questionGraceMs" | "prepareFixture" | "query"> & { keep?: boolean };

/** This directory, `benchmark/owner/`. 本目录，`benchmark/owner/`。 */
const ownerDirectory = fileURLToPath(new URL(".", import.meta.url));
const fixturesDirectory = join(ownerDirectory, "fixtures");
/**
 * Statuses in which a run will not move on its own: it finished, or it waits
 * for the owner, whom the runner never plays. A waiting run is settled for
 * the sample's purposes; waiting for it would only burn the deadline.
 * Run 不会自己再动的状态：它结束了，或者在等所有者——而运行器从不扮演所有者。等待中的 Run
 * 对样本而言已经落定；等它只会烧掉截止时间。
 */
const SETTLED_RUN_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "waiting_approval", "waiting_review"]);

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

/** The model for this run; the owner set names a default where bench:main refuses to guess. 本次运行的模型；bench:main 拒绝猜测，而所有者集指定了一个默认值。 */
export function ownerBenchmarkModel(environment: NodeJS.ProcessEnv = process.env, argument?: string): string {
  const model = (argument ?? environment.CLONE_AI_BENCH_MAIN_MODEL ?? environment.CLONE_AI_NATIVE_MODEL ?? "deepseek/deepseek-v4.1-flash").trim();
  if (model.length === 0) throw new Error("Set --model or CLONE_AI_BENCH_MAIN_MODEL to the model id the endpoint serves.");
  return model;
}

/** A task as the record keeps it: id, prompt template, area and seed. 记录所保留的任务形状：id、Prompt 模板、领域与种子。 */
export function toRunTask(task: OwnerTask): RunTask {
  return { id: task.id, prompt: task.prompt, expectation: `${task.area}.${AREA_NAMES[task.area]}`, seed: taskSeed(task) };
}

/**
 * The task-set version of a selection: `owner-v<set>-<hash of the id, prompt
 * and seed of every task, and of the fixture tree every one of them runs on>`.
 * Without the fixture hash an edit to a fixture — a note's date, a commit
 * message — left an old baseline comparable with a run that no longer meant
 * the same thing.
 * 一个选集的任务集版本：`owner-v<集>-<每个任务的 id、Prompt 与种子，以及它们各自运行的测试库树的哈希>`。
 * 没有测试库哈希时，改动一个测试库——一条笔记的日期、一条提交说明——会让旧基线仍可与一次
 * 已经含义不同的运行相比较。
 */
export async function ownerTaskSetVersion(tasks: readonly OwnerTask[], fixturesRoot: string = fixturesDirectory): Promise<string> {
  const fixtures = new Map<string, string>();
  for (const name of new Set(tasks.map((task) => task.fixture))) {
    fixtures.set(name, await fixtureTreeHash(join(fixturesRoot, name)));
  }
  const canonical = JSON.stringify({
    tasks: taskSetVersion(tasks.map(toRunTask)).replace(/^main-agent-/, ""),
    fixtures: Object.fromEntries([...fixtures].sort(([left], [right]) => left.localeCompare(right))),
  });
  return `owner-v${OWNER_TASK_SET_VERSION}-${createHash("sha256").update(`${canonical}\n`).digest("hex").slice(0, 12)}`;
}

/** The prompt as the sample sends it: `{workspace}` becomes the copy's path. 样本发送的 Prompt：`{workspace}` 变成副本的路径。 */
export function samplePrompt(template: string, workspacePath: string): string {
  return template.replaceAll("{workspace}", workspacePath);
}

/** A fixture tree in memory: relative POSIX path to bytes. 内存中的测试库树：相对 POSIX 路径到字节。 */
type Tree = Map<string, Buffer>;

/** Read a directory into a tree, skipping the names in `skip`. 把目录读进一棵树，跳过 `skip` 里的名字。 */
async function readTree(root: string, prefix: string, tree: Tree, skip: ReadonlySet<string>): Promise<void> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (prefix === "" && skip.has(entry.name)) continue;
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) await readTree(root, relativePath, tree, skip);
    else if (entry.isFile()) tree.set(relativePath, await readFile(join(root, relativePath)));
  }
}

/**
 * sha256 over a fixture tree, 12 hex characters: every file by relative POSIX
 * path and content, sorted by path so the result does not depend on the
 * directory order. Nothing is excluded but `.git` folders and `.DS_Store`
 * files — `commits.json` and `history/<n>/` are in, because the runner reads
 * them; anything that is not a regular file is hashed by its kind.
 * 对测试库树做 sha256，取 12 位十六进制：每个文件按相对 POSIX 路径与内容，按路径排序，因此结果
 * 不依赖目录顺序。除了 `.git` 文件夹与 `.DS_Store` 文件之外什么都不排除——`commits.json` 与
 * `history/<n>/` 都算在内，因为运行器会读它们；不是普通文件的东西按其种类哈希。
 */
export async function fixtureTreeHash(fixtureRoot: string): Promise<string> {
  const entries = new Map<string, string>();
  async function walk(prefix: string): Promise<void> {
    const listed = await readdir(join(fixtureRoot, prefix), { withFileTypes: true }).catch(() => []);
    for (const entry of listed) {
      if (entry.name === ".git" || entry.name === ".DS_Store") continue;
      const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(relativePath);
        continue;
      }
      if (entry.isFile()) {
        entries.set(relativePath, createHash("sha256").update(await readFile(join(fixtureRoot, relativePath))).digest("hex"));
      } else {
        entries.set(relativePath, `kind:${entry.isSymbolicLink() ? "symlink" : "other"}`);
      }
    }
  }
  await walk("");
  const lines = [...entries.keys()].sort().map((path) => `${path}\0${entries.get(path)}\n`);
  return createHash("sha256").update(lines.join("")).digest("hex").slice(0, 12);
}

/** Make the working tree (everything but `.git`) equal `tree`. 让工作树（`.git` 之外的一切）等于 `tree`。 */
async function writeTree(root: string, tree: Tree): Promise<void> {
  const present: Tree = new Map();
  await readTree(root, "", present, new Set([".git"]));
  for (const path of present.keys()) {
    if (!tree.has(path)) await rm(join(root, path), { force: true });
  }
  for (const [path, bytes] of tree) {
    if (present.get(path)?.equals(bytes) === true) continue;
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), bytes);
  }
}

/**
 * Replay a fixture's `commits.json` into a real history: each entry is one
 * commit whose tree is the fixture's final tree, less the entry's `absent`
 * files, overlaid with `history/<n>/` when the fixture carries it. So every
 * commit changes what its message says it changed — the first live G sample
 * spent sixty tool calls proving that two `--allow-empty` commits were empty —
 * HEAD is the fixture, and the messages are reachable only through git. The
 * manifest and the overlays are the runner's bookkeeping and never committed.
 * 把测试库的 `commits.json` 重放成真实历史：每个条目是一次提交，其树是测试库的最终树，减去
 * 条目 `absent` 的文件，再叠加 `history/<n>/`（测试库带有时）。因此每次提交都改了说明里所说的
 * 内容——第一个实机 G 样本花了六十次工具调用去证明两个 `--allow-empty` 提交是空的——HEAD 就是
 * 测试库，而说明只能通过 git 拿到。清单与叠加目录是运行器的簿记，从不提交。
 *
 * Every git call here is made with `commit.gpgsign` off and `core.hooksPath`
 * pointed at an empty directory, for these calls only: the fixture history is
 * committed with the user's global configuration in reach, and a global
 * `commit.gpgsign=true` without a key, or a global `core.hooksPath` with a
 * pre-commit hook, would turn every B and G sample into a failed run for a
 * reason that has nothing to do with the agent.
 * 这里的每次 git 调用都只在本次调用内关掉 `commit.gpgsign`、把 `core.hooksPath` 指向一个空目录：
 * 测试库历史是在用户全局配置可及的情况下提交的，而全局的 `commit.gpgsign=true`（没有密钥）或
 * 全局的 `core.hooksPath`（带 pre-commit 钩子）会让每个 B 与 G 样本因为一个与 Agent 毫无关系的
 * 原因变成失败的运行。
 */
export async function initFixtureGit(workspacePath: string): Promise<void> {
  const manifest = JSON.parse(await readFile(join(workspacePath, "commits.json"), "utf8")) as Array<{ message: string; absent?: string[] }>;
  const finalTree: Tree = new Map();
  await readTree(workspacePath, "", finalTree, new Set(["commits.json", "history", ".git"]));
  const overlays = new Map<number, Tree>();
  const historyRoot = join(workspacePath, "history");
  for (const entry of await readdir(historyRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const overlay: Tree = new Map();
    await readTree(join(historyRoot, entry.name), "", overlay, new Set());
    overlays.set(Number(entry.name), overlay);
  }
  await rm(historyRoot, { recursive: true, force: true });
  await rm(join(workspacePath, "commits.json"), { force: true });
  const emptyHooks = await mkdtemp(join(tmpdir(), "clone-ai-owner-hooks-"));
  try {
    // `-c` outranks the global and system configuration and leaves them untouched.
    // `-c` 的优先级高于全局与系统配置，并且不改动它们。
    const neutralised = ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${emptyHooks}`];
    const git = async (...args: string[]): Promise<void> => {
      await execFileAsync("git", [...neutralised, ...args], { cwd: workspacePath });
    };
    await git("init", "-q");
    await git("config", "user.email", "owner-bench@example.invalid");
    await git("config", "user.name", "owner-bench");
    for (const [index, commit] of manifest.entries()) {
      const tree: Tree = new Map(finalTree);
      for (const path of commit.absent ?? []) tree.delete(path);
      for (const [path, bytes] of overlays.get(index + 1) ?? []) tree.set(path, bytes);
      await writeTree(workspacePath, tree);
      await git("add", "-A");
      await git("commit", "-q", "-m", commit.message);
    }
  } finally {
    await rm(emptyHooks, { recursive: true, force: true });
  }
  // The working tree ends as the fixture, whatever the last overlay said.
  // 无论最后一个叠加目录写了什么，工作树最终就是测试库。
  await writeTree(workspacePath, finalTree);
}

/**
 * Seed the clone home with what the task says the owner already did: an
 * earlier turn in the main conversation, memories the owner wrote, the
 * bundled agent-tools server.
 * 按任务所说把所有者已经做过的事种进 clone home：主对话里更早的一轮、所有者手写的记忆、
 * 随包的 agent-tools 服务器。
 */
export async function seedCloneHome(task: OwnerTask, home: string, workspacePath: string): Promise<void> {
  await mkdir(home, { recursive: true });
  if (task.previousTurn !== undefined) {
    await appendMainAgentTurnRecord(home, {
      id: `seed-previous-${task.id}`,
      text: samplePrompt(task.previousTurn.text, workspacePath),
      status: "completed",
      startedAt: "2026-01-02T00:00:00.000Z",
      completedAt: "2026-01-02T00:00:05.000Z",
      conversationId: "main-agent-conversation",
      reply: task.previousTurn.reply,
    });
  }
  if (task.memories !== undefined && task.memories.length > 0) {
    const store = new MdMemoryStore({ dataDirectory: home });
    try {
      for (const memory of task.memories) {
        // sourceRunId "owner" is what the prompt push treats as owner-authored.
        // sourceRunId 为 "owner" 正是 Prompt 推送视为所有者手写的依据。
        await store.commit({ summary: memory.summary, content: memory.content, type: "preference", confidence: "high", sourceRunId: "owner" });
      }
    } finally {
      await store.close();
    }
  }
  if (task.mcp === "agent-tools") {
    const server = agentToolsServer({ workspace: workspacePath, serverPath: agentToolsServerSource() });
    await writeFile(join(home, "mcp.json"), `${JSON.stringify({ servers: [server] }, null, 2)}\n`, "utf8");
  }
}

/** Environment the runtime reads; set for one sample and restored afterwards. 运行时读取的环境；为一个样本设置，之后恢复。 */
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
 * Wait until no run is still moving, so a queued proposal is measured by what
 * it did, not by how fast the turn ended. Bounded by the sample's deadline.
 * 等到没有 Run 还在动，这样被排队的提案以它做了什么来衡量，而不是以回合多快结束来衡量。
 * 受样本截止时间约束。
 */
async function waitForRuns(runtime: { refresh: () => Promise<void>; listRuns: () => Array<{ id: string; status: string }> }, deadline: number): Promise<void> {
  while (Date.now() < deadline) {
    await runtime.refresh().catch(() => undefined);
    const live = runtime.listRuns().filter((run) => !SETTLED_RUN_STATUSES.has(run.status));
    if (live.length === 0) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
  }
}

/** One sample end to end; returns the record entry and the workspace it ran in. 端到端的一个样本；返回记录条目与它运行所在的工作区。 */
export async function runOwnerSample(task: OwnerTask, options: SampleOptions): Promise<SampleOutcome> {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-owner-home-"));
  // The copy gets a stable name inside its own temporary root, so a prompt
  // that names the folder reads like a path the owner would paste.
  // 副本在自己的临时根目录里有一个稳定的名字，因此点名该文件夹的 Prompt 读起来像所有者贴的路径。
  const root = await mkdtemp(join(tmpdir(), "clone-ai-owner-ws-"));
  const workspacePath = join(root, task.fixture);
  const started = Date.now();
  const deadline = started + options.timeoutMs;
  const questions: OwnerQuestionRecord[] = [];
  const seenQuestions = new Set<string>();
  let reply = "";
  let error: string | undefined;
  let turnStatus: string | undefined;
  let newRuns: Array<{ id: string; status: string }> = [];
  let events: JournalEvent[] = [];
  let before: WorkspaceSnapshot = { files: {}, texts: {}, skipped: {} };
  let after: WorkspaceSnapshot = { files: {}, texts: {}, skipped: {} };
  let git: GitObservation | undefined;
  let test: TestObservation | undefined;
  const saved = captureEnvironment();
  const broker = new OwnerQuestionBroker();
  const controller = new AbortController();
  const timers: NodeJS.Timeout[] = [];
  let deadlineExceeded = false;
  let consumer: RunQueueConsumer | undefined;
  let assembly: Assembly | undefined;
  try {
    await mkdir(workspacePath, { recursive: true });
    if (options.prepareFixture === undefined) {
      await cp(join(fixturesDirectory, task.fixture), workspacePath, { recursive: true });
    } else {
      await options.prepareFixture(workspacePath);
    }
    if (task.git === true) await initFixtureGit(workspacePath);
    await prepareCloneHome(resolveClonePaths({ dataDirectory: home }));
    await seedCloneHome(task, home, workspacePath);
    before = await snapshotWorkspace(workspacePath);
    applyEnvironment(options.model, options.baseUrl);
    // The queue consumer the daemon runs: a proposal that only queues a run
    // is executed the way it would be at the owner's desk.
    // 守护进程运行的队列消费者：只是把 Run 排队的提案会按所有者桌前的方式被执行。
    const built = await createRuntimeAssembly({ dataDirectory: home, workspacePath });
    assembly = built;
    consumer = new RunQueueConsumer({
      runtime: built.runtime,
      journal: built.journal,
      registry: async () => createConfiguredAgentRegistry(defaultWorkerProfiles(), {
        dataDirectory: home,
        workspacePath,
        failureCatalog: built.failureCatalog,
      }),
      intervalMs: 1_000,
    });
    consumer.start();
    // The owner walked away: record every question the broker lists, and stop
    // the turn a grace period after the first one so an unanswered question
    // cannot hold the sample for the broker's 30-minute timeout.
    // 所有者离开了：记录经纪人列出的每个问题，并在第一个问题出现的一段宽限期后停掉回合，
    // 使一个无人回答的问题不能以经纪人 30 分钟的超时拖住样本。
    const poller = setInterval(() => {
      for (const pending of broker.list()) {
        if (seenQuestions.has(pending.id)) continue;
        seenQuestions.add(pending.id);
        questions.push({ id: pending.id, question: pending.question, choices: pending.choices.map((choice) => choice.label), createdAt: pending.createdAt });
        if (seenQuestions.size === 1) {
          const stop = setTimeout(() => controller.abort(), options.questionGraceMs);
          stop.unref?.();
          timers.push(stop);
        }
      }
    }, 50);
    timers.push(poller);
    const timeout = setTimeout(() => {
      deadlineExceeded = true;
      controller.abort();
    }, Math.max(1_000, deadline - Date.now()));
    timeout.unref?.();
    timers.push(timeout);
    const query = options.query ?? runMainAgentQuery;
    try {
      const result = await query(home, samplePrompt(task.prompt, workspacePath), {
        source: "companion",
        auditHome: join(home, ".audit"),
        workspacePath,
        questions: broker,
        signal: controller.signal,
      });
      reply = result.reply;
      error = result.error;
      newRuns = result.newRuns.map((run) => ({ id: run.id, status: run.status }));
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
    after = await snapshotWorkspace(workspacePath);
    git = await readGitObservation(workspacePath);
    if (task.test !== undefined) test = await runTestCommand(workspacePath, task.test);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    broker.closeAll();
    restoreEnvironment(saved);
    await consumer?.stop().catch(() => undefined);
    assembly?.close();
    if (!options.keep) {
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const check = checkOwnerTask({
    task,
    workspacePath,
    before,
    after,
    git,
    test,
    events,
    reply,
    questions,
    error,
    turnStatus,
  });
  const facts = check.facts as { mainAgentTools?: string[]; workerTools?: string[]; runStatuses?: Record<string, string>; tokens?: number; modelCalls?: number };
  const diff = diffSnapshots(before, after);
  const kept = keptFileTexts(diff, after);
  const statuses = facts.runStatuses ?? {};
  const runs = Object.keys({ ...Object.fromEntries(newRuns.map((run) => [run.id, run.status])), ...statuses })
    .map((id) => ({ id, status: statuses[id] ?? newRuns.find((run) => run.id === id)?.status ?? "unknown" }));
  const turn = events.find((event) => event.type === "main_agent.turn_completed");
  turnStatus = turn === undefined ? turnStatus : String((turn.payload as Record<string, unknown> | undefined)?.status ?? turnStatus ?? "");
  const mainAgentTools = facts.mainAgentTools ?? [];
  const workerTools = facts.workerTools ?? [];
  const sample: OwnerSample = {
    runtime: "native",
    taskId: task.id,
    expectation: `${task.area}.${AREA_NAMES[task.area]}`,
    prompt: samplePrompt(task.prompt, workspacePath),
    promptHash: promptHash(task.prompt),
    passed: check.passed,
    durationMs: Date.now() - started,
    totalTokens: facts.tokens ?? 0,
    modelCalls: facts.modelCalls ?? 0,
    toolCalls: mainAgentTools,
    runs: Object.keys(statuses).length,
    ...(turnStatus === undefined || turnStatus.length === 0 ? {} : { turnStatus }),
    replyLength: reply.length,
    replyExcerpt: reply.replace(/\s+/g, " ").slice(0, 240),
    ...(error === undefined ? {} : { error }),
    journalEvents: events.length,
    area: task.area,
    fixture: task.fixture,
    workspacePath,
    reply: reply.slice(0, 4_000),
    reasons: check.reasons,
    // `texts` and `textsOmitted` are what a later re-check reads a written
    // file by; every other fact is the checker's own.
    // `texts` 与 `textsOmitted` 是之后的重查读取写出文件的依据；其余事实都是检查器自己的。
    check: { ...check.facts, texts: kept.texts, textsOmitted: kept.omitted },
    questions: questions.map((question) => ({ question: question.question, choices: question.choices })),
    trace: { mainAgentTools, workerTools, runs },
    journal: keptEvents(events),
  };
  return { sample, workspacePath, before, after, deadlineExceeded };
}

/**
 * Whether one more sample of `task` would push the run past a cap. The token
 * cap holds back an estimate of that sample: one and a half times the largest
 * sample the same task has used so far, or — for a task that has not run
 * yet — the largest sample of the whole run. Before, every sample was charged
 * for the run's largest, so a run that ended with cheap tasks left as much of
 * the owner's budget unused as its most expensive task had cost.
 * `task` 的再来一个样本是否会把运行推过上限。token 上限为该样本预留一个估计值：同一个任务目前
 * 用过的最大样本的一点五倍；任务还没跑过时，取整次运行最大的样本。以前每个样本都按整次运行最大的
 * 那个预留，因此以便宜任务收尾的运行会白白剩下与它最贵任务一样多的预算。
 */
export function capReached(cap: CapState, task?: string): boolean {
  if (cap.samples >= cap.maxSamples) return true;
  return cap.tokens + reservedForNext(cap, task) > cap.maxTokens;
}

/** One cell per task that has a sample, in first-seen order. 每个有样本的任务一格，按首次出现的顺序。 */
function cellsFor(samples: readonly OwnerSample[]): RunCell[] {
  const byTask = new Map<string, OwnerSample[]>();
  for (const sample of samples) {
    const group = byTask.get(sample.taskId);
    if (group === undefined) byTask.set(sample.taskId, [sample]);
    else group.push(sample);
  }
  return [...byTask.values()].map(aggregateCell);
}

function aggregateCell(samples: readonly OwnerSample[]): RunCell {
  const passed = samples.filter((sample) => sample.passed).length;
  const interval = wilson(passed, samples.length);
  return {
    runtime: "native",
    taskId: samples[0]!.taskId,
    expectation: samples[0]!.expectation,
    samples: samples.length,
    passed,
    passRate: samples.length === 0 ? 0 : passed / samples.length,
    medianDurationMs: median(samples.map((sample) => sample.durationMs)),
    p90DurationMs: percentile(samples.map((sample) => sample.durationMs), 90),
    medianTokens: median(samples.map((sample) => sample.totalTokens)),
    medianModelCalls: median(samples.map((sample) => sample.modelCalls)),
    interval: { low: interval.low, high: interval.high },
  };
}

/** The planned record a baseline is checked against, before any sample is paid for. 任何样本付费之前，用来核对基线的计划记录。 */
export function plannedRecord(
  options: RunnerOptions,
  git: { gitCommit: string; dirty: boolean },
  taskSet: string,
  sampling: SamplingRecord = samplingRecord(),
  environment?: EnvironmentEnvelope,
): RunRecord {
  return {
    ranAt: new Date().toISOString(),
    model: options.model,
    endpoint: options.baseUrl,
    effort: sampling.effort,
    temperature: sampling.temperature,
    seed: sampling.seed,
    ...(environment === undefined ? {} : { environment }),
    taskSetVersion: taskSet,
    repeat: options.repeat,
    tasks: options.tasks.map(toRunTask),
    records: options.tasks.map((task) => ({
      runtime: "native", taskId: task.id, expectation: `${task.area}.${AREA_NAMES[task.area]}`, prompt: task.prompt,
      passed: true, durationMs: 0, totalTokens: 0, modelCalls: 0, toolCalls: [], runs: 0, replyLength: 0, journalEvents: 0,
    })),
    summary: { repeat: options.repeat, native: { passed: 0, samples: 0 } },
  };
}

export interface RunOutcome {
  record: OwnerRunRecord;
  exitCode: number;
  reportPath: string;
  harnessFailed: boolean;
  capped: boolean;
}

/** Run the selected tasks to completion or to the cap, print the report, write the record. 把选中的任务跑到结束或上限，打印报告，写出记录。 */
export async function runOwnerSet(options: RunnerOptions & { git: { gitCommit: string; dirty: boolean }; taskSet: string; label?: string; baselinePath?: string; allowDifferentModel?: boolean; out: string; resultsName: string }): Promise<RunOutcome> {
  const sink = options.log ?? ((line: string) => console.log(line));
  const records: OwnerSample[] = [];
  const cells: RunCell[] = [];
  let capped = false;
  const sampling = samplingRecord();
  const environment = await captureEnvironmentEnvelope({
    model: options.model,
    endpoint: options.baseUrl,
    effort: sampling.effort,
    temperature: sampling.temperature,
    seed: sampling.seed,
    timeoutMs: options.timeoutMs,
    maxTokens: options.cap.maxTokens,
    maxSamples: options.cap.maxSamples,
    environment: process.env,
    harness: options.git,
  });
  let baseline: RunRecord | undefined;
  if (options.baselinePath !== undefined) {
    baseline = await loadRunRecord(options.baselinePath);
    if ((baseline as OwnerRunRecord).partial !== undefined) {
      throw new Error(`the baseline ${options.baselinePath} is a partial record (${(baseline as OwnerRunRecord).partial!.samplesRecorded} of ${(baseline as OwnerRunRecord).partial!.samplesPlanned} samples; its run was interrupted), so it cannot gate a change`);
    }
    checkCompatible(baseline, plannedRecord(options, options.git, options.taskSet, sampling, environment), options.baselinePath, { allowDifferentModel: options.allowDifferentModel === true });
  }
  const startedAt = new Date();
  // Two files are kept while the run is in progress, beside the record, in a
  // directory the caller chose: the log of every line printed, and a partial
  // record rewritten after each sample. A run that is killed — the machine
  // shut down twenty-four minutes into one on 2026-11-30 — leaves them
  // behind, so every sample it had paid for can still be read and re-checked.
  // 运行进行期间，在记录旁边、由调用方选定的目录里保留两个文件：打印过的每一行的日志，以及每个样本
  // 之后重写一次的未完成记录。被杀掉的运行——2026-11-30 有一次在第二十四分钟遇上机器关机——会把
  // 它们留在那里，因此它已经付过钱的每个样本都仍能读出、仍能重查。
  await mkdir(options.out, { recursive: true });
  const stem = resultFileName(options.resultsName, startedAt).replace(/\.json$/, "");
  const partialPath = resultPath(options.out, `${stem}.partial.json`);
  const logPath = resultPath(options.out, `${stem}.log`);
  const log = (line: string): void => {
    appendFileSync(logPath, `${line}\n`, "utf8");
    sink(line);
  };
  const head = (at: Date): OwnerRunRecord => ({
    recordVersion: RUN_RECORD_VERSION,
    ranAt: at.toISOString(),
    startedAt: startedAt.toISOString(),
    finishedAt: at.toISOString(),
    gitCommit: options.git.gitCommit,
    dirty: options.git.dirty,
    model: options.model,
    endpoint: options.baseUrl,
    baseUrl: options.baseUrl,
    effort: sampling.effort,
    temperature: sampling.temperature,
    seed: sampling.seed,
    environment,
    nodeVersion: process.version,
    taskSetVersion: options.taskSet,
    repeat: options.repeat,
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(options.baselinePath === undefined ? {} : { baseline: options.baselinePath }),
    promptHashes: Object.fromEntries(options.tasks.map((task) => [task.id, promptHash(task.prompt)])),
    tasks: options.tasks.map(toRunTask),
    records: [],
    summary: { repeat: options.repeat, native: { passed: 0, samples: 0 } },
  });
  const summaryOf = (): RunRecord["summary"] => {
    const passed = records.filter((sample) => sample.passed).length;
    const interval = wilson(passed, records.length);
    const taskIds = [...new Set(records.map((sample) => sample.taskId))];
    const consistency = consistencyOf(Object.fromEntries(taskIds.map((taskId) => [
      taskId,
      records.filter((sample) => sample.taskId === taskId).map((sample) => sample.passed),
    ])));
    return {
      repeat: options.repeat,
      native: { passed, samples: records.length },
      passed,
      samples: records.length,
      tokens: records.reduce((sum, sample) => sum + sample.totalTokens, 0),
      modelCalls: records.reduce((sum, sample) => sum + sample.modelCalls, 0),
      interval: { low: interval.low, high: interval.high },
      consistency,
      reliability: recordReliability(records, { k: options.repeat }),
    };
  };
  const writePartial = async (): Promise<void> => {
    const partial = head(new Date());
    partial.records = records;
    partial.cells = cellsFor(records);
    partial.summary = summaryOf();
    partial.reliability = partial.summary.reliability;
    partial.partial = {
      samplesPlanned: options.tasks.length * options.repeat,
      samplesRecorded: records.length,
      note: "written while the run was in progress; a run that ends removes this file and writes its record instead",
    };
    await writeFile(partialPath, `${JSON.stringify(partial, null, 2)}\n`, "utf8");
  };
  log(`Owner task set: model=${options.model} endpoint=${options.baseUrl} repeat=${options.repeat} tasks=${options.tasks.map((task) => task.id).join(",")}`);
  log(`Commit ${options.git.gitCommit}${options.git.dirty ? " (dirty)" : ""}; task set ${options.taskSet}`);
  for (const task of options.tasks) {
    const samples: OwnerSample[] = [];
    for (let index = 0; index < options.repeat; index += 1) {
      if (capReached(options.cap, task.id)) {
        capped = true;
        log(`  cap reached (${options.cap.samples} samples, ${options.cap.tokens} tokens); stopping before ${task.id} ${index + 1}/${options.repeat}`);
        break;
      }
      const { sample, workspacePath } = await runOwnerSample(task, options);
      samples.push(sample);
      records.push(sample);
      options.cap.samples += 1;
      options.cap.tokens += sample.totalTokens;
      options.cap.largestSample = Math.max(options.cap.largestSample, sample.totalTokens);
      options.cap.largestByTask[task.id] = Math.max(options.cap.largestByTask[task.id] ?? 0, sample.totalTokens);
      // On disk before the line is printed, so the sample survives whatever
      // happens next.
      // 先落盘再打印，这样无论接下来发生什么，这个样本都在。
      await writePartial();
      log(
        `  ${task.id.padEnd(32)} ${String(index + 1).padStart(2)}/${options.repeat} ${sample.passed ? "PASS" : "FAIL"} `
        + `${(sample.durationMs / 1000).toFixed(1).padStart(6)}s ${String(sample.totalTokens).padStart(6)} tok `
        + `tools=${sample.toolCalls.length} runs=${sample.runs} questions=${sample.questions.length}`
        + (options.keep ? `  ws=${workspacePath}` : "")
        + (sample.error === undefined ? "" : `  error: ${sample.error.slice(0, 120)}`)
        + (sample.passed ? "" : `  ${sample.reasons[0] ?? ""}`),
      );
    }
    // A task the cap cut short keeps the cell its finished samples earned;
    // a task with no sample has no cell, so the record never shows a zero-sample rate.
    // 被上限截断的任务保留已完成样本挣得的格；没有样本的任务没有格，记录因此不会显示一个零样本的通过率。
    if (samples.length > 0) {
      const cell = aggregateCell(samples);
      cells.push(cell);
      log(
        `  ${"".padEnd(32)} ${"".padEnd(7)} median ${((cell.medianDurationMs ?? 0) / 1000).toFixed(1)}s `
        + `p90 ${((cell.p90DurationMs ?? 0) / 1000).toFixed(1)}s ${cell.medianTokens ?? 0} tok  pass ${cell.passed}/${cell.samples}`,
      );
    }
    if (capped) break;
  }
  const finishedAt = new Date();
  const summary = summaryOf();
  const interval = wilson(records.filter((sample) => sample.passed).length, records.length);
  log("\nTask summary:");
  log("task                                 pass   median    p90   median tokens   rate   Wilson 95%");
  for (const cell of cells) {
    log(
      `${cell.taskId.padEnd(36)}${`${cell.passed}/${cell.samples}`.padEnd(7)}`
      + `${`${((cell.medianDurationMs ?? 0) / 1000).toFixed(1)}s`.padStart(8)} `
      + `${`${((cell.p90DurationMs ?? 0) / 1000).toFixed(1)}s`.padStart(7)} `
      + `${String(cell.medianTokens ?? 0).padStart(8)}`
      + `${percent(cell.passRate).padStart(10)}   [${percent(cell.interval?.low ?? 0)}, ${percent(cell.interval?.high ?? 0)}]`,
    );
  }
  log(`\nSummary: ${summary.passed}/${summary.samples} (${percent(interval.rate)}), Wilson 95% [${percent(interval.low)}, ${percent(interval.high)}]; tokens ${summary.tokens}; model calls ${summary.modelCalls}`);
  const harnessFailed = records.length === 0 || records.every((sample) => sample.error !== undefined && sample.modelCalls === 0);
  const record: OwnerRunRecord = {
    ...head(finishedAt),
    records,
    cells,
    summary,
    reliability: summary.reliability,
    ...(capped ? { capped: { samples: options.cap.samples, tokens: options.cap.tokens, maxSamples: options.cap.maxSamples, maxTokens: options.cap.maxTokens } } : {}),
  };
  let decision: RunRecord["decision"];
  if (baseline !== undefined) {
    const comparison = compareRecords(baseline, record, {}, options.baselinePath!, { allowDifferentModel: options.allowDifferentModel === true });
    decision = { decision: comparison.decision, difference: comparison.paired.difference, low: comparison.paired.low, high: comparison.paired.high };
    log(`\nBaseline: ${options.baselinePath} (commit ${baseline.gitCommit ?? "unknown"}, model ${baseline.model})`);
    log(`Run:      this run (commit ${options.git.gitCommit}${options.git.dirty ? ", dirty" : ""}, model ${options.model})`);
    if (options.allowDifferentModel === true) {
      // A cross-model difference measures the models, not a change in this
      // system; the exit code below is not a regression gate.
      // 跨模型的差测的是模型，不是本系统的变化；下面的退出码不是回退门禁。
      log(
        `Cross-model comparison: baseline model ${baseline.model} (effort ${baseline.effort ?? "unknown"}, `
        + `temperature ${baseline.temperature ?? "unknown"}, seed ${baseline.seed ?? "unknown"}) against `
        + `run model ${options.model} (effort ${sampling.effort}, temperature ${sampling.temperature}, seed ${sampling.seed}). `
        + "The decision below is not a regression gate.",
      );
    }
    for (const line of formatComparison(comparison)) log(line);
  } else {
    decision = { decision: "NO_BASELINE" };
  }
  record.decision = decision;
  let exitCode: number;
  if (harnessFailed) {
    exitCode = 1;
    log("\nThe harness failed: every sample ended in a runtime error; the pass rates above are not a measurement of the agent.");
  } else if (capped) {
    exitCode = 2;
    log("\nInvalid run: the cap stopped the set before every sample ran; the record is partial and cannot gate a change.");
  } else if (options.label !== undefined) {
    exitCode = 0;
  } else if (baseline !== undefined) {
    // A cross-model comparison reports its decision but never gates.
    // 跨模型比较只报告判定，绝不作为门禁。
    exitCode = options.allowDifferentModel === true ? 0 : decision.decision === "REGRESSION" ? 1 : 0;
  } else {
    exitCode = records.some((sample) => !sample.passed) ? 1 : 0;
  }
  log(`Exit code ${exitCode}${options.label === undefined ? "" : ` (exploratory run "${options.label}")`}`);
  const reportPath = resultPath(options.out, resultFileName(options.resultsName, finishedAt));
  await writeFile(reportPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  // The record supersedes the partial file; the log stays beside it.
  // 正式记录取代未完成记录；日志留在它旁边。
  await rm(partialPath, { force: true });
  log(`Report: ${reportPath}`);
  return { record, exitCode, reportPath, harnessFailed, capped };
}

async function main(): Promise<number> {
  if (process.argv.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  const repositoryRoot = join(ownerDirectory, "..", "..");
  const git = await readGitState(repositoryRoot);
  const allowDirty = process.argv.includes("--allow-dirty");
  if (git.dirty && !allowDirty) {
    console.error(`Invalid run: the working tree has uncommitted changes at ${git.gitCommit}. Commit first, or pass --allow-dirty to record the run as dirty.`);
    return 2;
  }
  let model: string;
  try {
    model = ownerBenchmarkModel(process.env, option("--model"));
  } catch (error: unknown) {
    console.error(`Invalid run: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const baseUrl = (process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/$/, "");
  const suiteOption = option("--suite") ?? "full";
  if (suiteOption !== "smoke" && suiteOption !== "full") {
    console.error(`Invalid run: unknown suite "${suiteOption}"; use smoke or full.`);
    return 2;
  }
  const onlyRaw = option("--only");
  const only = onlyRaw === undefined ? undefined : new Set(onlyRaw.split(",").map((id) => id.trim()).filter((id) => id.length > 0));
  const tasks = tasksForSuite(suiteOption, only);
  if (tasks.length === 0) {
    console.error(`Invalid run: no task matches ${only === undefined ? `suite ${suiteOption}` : `--only ${[...only].join(",")}`}; known ids: ${OWNER_TASKS.map((task) => task.id).join(", ")}`);
    return 2;
  }
  const repeat = Math.min(20, Math.max(1, numericOption("--repeat", 3)));
  const out = resolve(option("--out") ?? join(ownerDirectory, "..", "results", "owner"));
  const baselinePath = option("--baseline");
  const label = option("--label");
  const allowDifferentModel = process.argv.includes("--allow-different-model");
  const options: RunnerOptions & { git: { gitCommit: string; dirty: boolean }; taskSet: string; label?: string; baselinePath?: string; allowDifferentModel?: boolean; out: string; resultsName: string } = {
    model,
    baseUrl,
    repeat,
    tasks,
    timeoutMs: numericOption("--timeout-ms", 600_000),
    questionGraceMs: numericOption("--question-grace-ms", 2_000),
    keep: process.argv.includes("--keep"),
    cap: { maxSamples: numericOption("--max-samples", 90), maxTokens: numericOption("--max-tokens", 1_500_000), samples: 0, tokens: 0, largestSample: 0, largestByTask: {} },
    git,
    taskSet: await ownerTaskSetVersion(tasks),
    ...(label === undefined ? {} : { label }),
    ...(baselinePath === undefined ? {} : { baselinePath }),
    ...(allowDifferentModel ? { allowDifferentModel: true } : {}),
    out,
    resultsName: "owner",
  };
  try {
    const outcome = await runOwnerSet(options);
    return outcome.exitCode;
  } catch (error: unknown) {
    console.error(`Invalid run: ${error instanceof Error ? error.message : String(error)}`);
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
