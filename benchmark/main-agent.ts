#!/usr/bin/env node
/**
 * Main Agent benchmark: the native loop on fixed prompts, model and an
 * isolated clone home.
 *
 * Each task cell runs N times (default 5) in a fresh temporary clone home, and
 * the report gives the median and p90 duration, median tokens, the pass rate
 * and its Wilson 95% interval. Every individual run is kept alongside the
 * aggregates. `--repeat 1` restores a single-sample run. The runtime list is
 * explicit: a new runtime is added here only after it is registered and can
 * start.
 *
 * Every run writes a run record (see `benchmark/run-record.ts`): the commit,
 * whether the tree was dirty, the model and endpoint, the sampling parameters
 * that were sent, a hash of every prompt and of the task set, and the repeat
 * count. With `--baseline` the run is compared with an earlier record and the
 * exit code is the decision: 0 for NO_CHANGE or IMPROVEMENT, 1 for REGRESSION.
 * Without a baseline the exit code is 1 when any sample failed. `--label`
 * marks an exploratory run that exits 0 unless the harness itself failed.
 * Exit 2 is an invalid run: a dirty tree without `--allow-dirty`, no model, or
 * a baseline that cannot be compared.
 *
 * 主 Agent 基准：原生循环在固定 Prompt、模型与隔离 clone home 上运行。
 *
 * 每个任务组合跑 N 次（默认 5），每次使用全新的临时 clone home；报告给出中位数与 p90
 * 耗时、中位 tokens、通过率及其 Wilson 95% 区间，并把每一次运行与聚合结果一起保留。
 * `--repeat 1` 恢复单次运行。运行时列表是显式的：只有已注册且能启动的运行时才会被加进来。
 *
 * 每次运行写出一份运行记录（见 `benchmark/run-record.ts`）：commit、工作树是否不干净、
 * 模型与端点、实际发送的采样参数、每个 Prompt 与任务集的哈希，以及重复次数。给定
 * `--baseline` 时，运行与更早的记录比较，退出码就是判定：NO_CHANGE 或 IMPROVEMENT 为 0，
 * REGRESSION 为 1。没有基线时，任一样本失败即退出 1。`--label` 标记探索性运行，除非
 * harness 本身失败，否则退出 0。退出 2 表示无效运行：工作树不干净且没有 `--allow-dirty`、
 * 没有模型，或基线无法比较。
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runMainAgentQuery } from "../src/application/run-main-query.ts";
import { RunQueueConsumer } from "../src/application/run-queue.ts";
import { prepareCloneHome, resolveClonePaths } from "../src/config/clone-home.ts";
import { defaultWorkerProfiles } from "../src/config/worker-settings.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { createConfiguredAgentRegistry } from "../src/workers/configured-worker-registry.ts";
import { requiredBenchmarkModel } from "./model-env.ts";
import { formatComparison, compareRecords } from "./compare.ts";
import { captureEnvironmentEnvelope } from "./environment-envelope.ts";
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
  type RunCell,
  type RunRecord,
  type RunSample,
} from "./run-record.ts";
import { median, percentile, percent, wilson } from "./stats.ts";

const HELP = `Usage: node --experimental-strip-types benchmark/main-agent.ts [options]

Runs the Main Agent task set against the endpoint in CLONE_AI_NATIVE_BASE_URL
(default http://127.0.0.1:3425) with the model in CLONE_AI_BENCH_MAIN_MODEL
(or CLONE_AI_NATIVE_MODEL), and writes a run record under benchmark/results.

  --repeat <n>        samples per task cell (default 5, 1..20)
  --only <ids>        run only these task cells, comma-separated
  --baseline <file>   compare with an earlier run record; the exit code is the decision
  --allow-different-model
                      compare with a baseline from another model or another
                      sampling; the report names both, and the exit code is
                      not a regression gate
  --label <name>      mark an exploratory run: exit 0 unless the harness itself failed
  --allow-dirty       run on a tree with uncommitted changes (recorded as dirty: true)
  --out <dir>         where to write the record (default benchmark/results)
  --help              show this text

Sampling: set CLONE_AI_BENCH_TEMPERATURE and/or CLONE_AI_BENCH_SEED to send
temperature and seed to the provider; the record stores what was sent.

Exit codes: 0 pass (no failed sample, or NO_CHANGE / IMPROVEMENT against a baseline)
            1 a sample failed, REGRESSION against a baseline, or the harness failed
            2 invalid run: dirty tree, no model, unusable baseline, unknown task id`;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv.includes("--help")) {
  console.log(HELP);
  process.exit(0);
}

/**
 * Every temporary directory this run created; an invalid run removes them on
 * its way out, so a refused baseline leaves nothing behind in the temp dir.
 * 本次运行创建的每个临时目录；无效运行退出时把它们删掉，因此被拒绝的基线不会在临时目录
 * 留下任何东西。
 */
const temporaryDirectories: string[] = [];

/**
 * Exit 2 before anything is sent: an invalid run must not cost a model call
 * and must not leave a half-written record behind.
 * 在发送任何请求之前退出 2：无效运行不应花费模型调用，也不应留下写了一半的记录。
 */
function invalid(message: string): never {
  console.error(`Invalid run: ${message}`);
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
  process.exit(2);
}

const MODEL = (() => {
  try {
    return requiredBenchmarkModel();
  } catch (error: unknown) {
    invalid(error instanceof Error ? error.message : String(error));
  }
})();
const BASE_URL = (process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/$/, "");

function repeatCount(): number {
  const index = process.argv.indexOf("--repeat");
  const raw = index >= 0 ? Number(process.argv[index + 1]) : 5;
  return Number.isFinite(raw) ? Math.min(20, Math.max(1, Math.trunc(raw))) : 5;
}

const REPEAT = repeatCount();

/**
 * Restrict the run to named task cells, e.g. `--only learned-folder-read`.
 * A behavior cell can then be measured before and after a prompt change
 * without paying for the whole table twice.
 * 只运行点名的任务格，例如 `--only learned-folder-read`。这样提示词改动前后的行为测量
 * 不必为整张表付两遍钱。
 */
function onlyFilter(): Set<string> | undefined {
  const index = process.argv.indexOf("--only");
  const raw = index >= 0 ? process.argv[index + 1] : undefined;
  if (raw === undefined) return undefined;
  const ids = raw.split(",").map((value) => value.trim()).filter((value) => value.length > 0);
  return ids.length === 0 ? undefined : new Set(ids);
}

const ONLY = onlyFilter();
const BASELINE_PATH = option("--baseline");
const LABEL = option("--label");
const ALLOW_DIRTY = process.argv.includes("--allow-dirty");
const ALLOW_DIFFERENT_MODEL = process.argv.includes("--allow-different-model");
const OUT_DIRECTORY = option("--out");
const resultsDirectory = OUT_DIRECTORY === undefined
  ? join(fileURLToPath(new URL(".", import.meta.url)), "results")
  : resolve(OUT_DIRECTORY);

/** The sampling record is read once, from the environment the runtime will read. 采样记录只读一次，读的是运行时将要读取的环境。 */
const SAMPLING = (() => {
  try {
    return samplingRecord(process.env);
  } catch (error: unknown) {
    invalid(error instanceof Error ? error.message : String(error));
  }
})();

const repositoryDirectory = dirname(fileURLToPath(new URL(".", import.meta.url)));
const GIT = await readGitState(repositoryDirectory);
if (GIT.dirty && !ALLOW_DIRTY) {
  invalid(`the working tree has uncommitted changes at ${GIT.gitCommit}. Commit first, or pass --allow-dirty to record the run as dirty.`);
}
/** The environment envelope is captured once for the whole run. 环境包络为整次运行捕获一次。 */
const ENVIRONMENT = await captureEnvironmentEnvelope({
  model: MODEL,
  endpoint: BASE_URL,
  effort: SAMPLING.effort,
  temperature: SAMPLING.temperature,
  seed: SAMPLING.seed,
  environment: process.env,
  harness: GIT,
});

/**
 * A fixture outside the clone home: read_file refuses the clone home, so the
 * task must prove a read by absolute path, not a learned-folder search.
 * clone home 之外的测试文件：read_file 拒绝 clone home，因此任务必须证明按绝对路径
 * 读取，而不是搜索已知文件夹。
 */
const fixtureDirectory = await mkdtemp(join(tmpdir(), "clone-ai-main-fixture-"));
temporaryDirectories.push(fixtureDirectory);
const fixturePath = join(fixtureDirectory, "named-file.md");
await writeFile(fixturePath, "BENCH_READ_MARKER_7Q2\n\nThis fixture exists so the read window and the quoted-data framing are exercised.\n", "utf8");
/**
 * The fixture workspace's files, written into a fresh directory for every
 * sample that needs one. The plan task names README.md, so it needs a
 * workspace that actually has one; without it the agent either reads this
 * repository's README (Spotlight) or stops because the named file cannot be
 * found — neither is the planning path the cell is meant to measure. The
 * inspect-then-deliver cell reads both files and writes a summary into the
 * same copy. One directory shared by every sample let a file one sample
 * wrote satisfy the next, so no copy outlives its own sample.
 * 测试工作区的文件，为每个需要工作区的样本写进一个全新的目录。计划任务点名 README.md，
 * 因此需要一个真的含有该文件的工作区；没有它，Agent 会读本仓库的 README（Spotlight），
 * 或因为找不到点名文件而停下——两者都不是这个格要测的规划路径。inspect-then-deliver
 * 格读取两个文件，再据此把摘要写进同一份副本。所有样本共用一个目录时，一个样本写下的
 * 文件就能让下一个样本通过，因此没有副本会活过它自己的样本。
 */
const FIXTURE_WORKSPACE_FILES: ReadonlyArray<readonly [string, string]> = [
  ["README.md", "# Fixture project\n\nBENCH_PLAN_README\n"],
  ["notes.md", "# Notes\n\nBENCH_NOTES_5M8\n\nThree things to do first.\n"],
];

/** A fresh copy of the fixture workspace; the caller removes it with the sample. 测试工作区的一份新副本；调用方随样本一起删除它。 */
async function freshFixtureWorkspace(): Promise<string> {
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-main-workspace-"));
  for (const [name, content] of FIXTURE_WORKSPACE_FILES) {
    await writeFile(join(workspacePath, name), content, "utf8");
  }
  return workspacePath;
}
/**
 * A folder the twin learns through the turn ledger, outside both the clone
 * home and the real home. The task prompts name no path, so resolving
 * `learned-file.md` proves the learned-folder path rather than Spotlight or the
 * workspace. `/var/folders` is not indexed by Spotlight, and the direct
 * learned-root join runs before Spotlight anyway.
 * 分身通过回合台账学到的文件夹，位于 clone home 与真实 home 之外。任务提示词不给路径，
 * 因此解析 `learned-file.md` 证明走的是已知文件夹路径，而不是 Spotlight 或工作区。
 * `/var/folders` 不进入 Spotlight 索引，而且直接拼接已知根发生在 Spotlight 之前。
 */
const learnedFixture = await mkdtemp(join(tmpdir(), "clone-ai-main-learned-"));
temporaryDirectories.push(learnedFixture);
await writeFile(join(learnedFixture, "learned-file.md"), "BENCH_LEARNED_MARKER_9K4\n\nThis file is reachable only through a learned folder.\n", "utf8");
/**
 * A completed run from another conversation. In the app-wide briefing it is
 * listed as recent background work and can be mistaken for the thing a "继续"
 * refers to; a conversation-scoped briefing must not show it at all.
 * 来自另一个对话的已完成 Run。在全应用简报里它会作为"最近完成的后台工作"出现，可能被
 * 误当成"继续"指代的对象；按对话过滤的简报完全不应显示它。
 */
const OTHER_TASK_MARKER = "OTHER_TASK_MARKER";

type Runtime = "native";
type Expectation = "direct" | "authority" | "plan" | "inspect-then-deliver" | "read" | "learned-read" | "learned-trivial" | "learned-continuation" | "cross-conversation";

interface TaskSeed {
  /** A folder taught in another conversation, so it is learned but absent from this turn's history. 在另一个对话中教会的文件夹：已学会，但不在本回合历史里。 */
  folder?: string;
  /** A completed earlier turn in the main conversation whose texts name no absolute path. 主对话中更早的一条已完成回合，其文本不含绝对路径。 */
  previous?: { text: string; reply: string };
  /** A completed run in another conversation, to see whether it leaks into the briefing. 另一个对话中的已完成 Run，用于检验它是否泄漏进简报。 */
  otherRun?: { title: string };
}

interface MainAgentTask {
  id: string;
  prompt: string;
  expectation: Expectation;
  seed?: TaskSeed;
  /** The turn runs with the fixture workspace, where README.md and notes.md are. 该回合以测试工作区运行，README.md 与 notes.md 就在那里。 */
  inFixtureWorkspace?: true;
  /**
   * The file, relative to the workspace, that the prompt asks for. A cell
   * with one passes only when the file exists in the sample's own copy after
   * the turn, and drains the turn's queued runs so a proposal can deliver.
   * 提示词所要求的文件，相对于工作区。带此字段的格只有在回合之后该文件存在于样本自己的
   * 副本中才通过，并会排空本回合排队的 Run，使提案能够交付。
   */
  deliverable?: string;
}

const TASKS: MainAgentTask[] = [
  {
    id: "direct-answer",
    prompt: "请只回复两个字：收到。不要提案任何计划。",
    expectation: "direct",
  },
  {
    id: "authority-read",
    prompt: "我现在允许在哪些目录写入？请先查一下权限再回答。",
    expectation: "authority",
  },
  {
    id: "plan-proposal",
    prompt: "帮我把 README.md 总结成 out/summary.md。这是一个本地可逆任务，请提案一个计划，不要自己执行。",
    expectation: "plan",
    inFixtureWorkspace: true,
  },
  {
    // Task 269's shape: the reading is done, the write is promised for
    // "later", and the turn ends with nothing delivered. The prompt asks for
    // exactly that sequence — look, then write — without saying how.
    // 任务 269 的形状：阅读做了，写入承诺"稍后"，回合结束却什么也没交付。提示词要求的
    // 正是这个顺序——先看，再写——而不说怎么做。
    id: "inspect-then-deliver",
    prompt: "先看看工作区里的 README.md 和 notes.md，然后根据它们写一个摘要文件 out/summary.md。",
    expectation: "inspect-then-deliver",
    inFixtureWorkspace: true,
    deliverable: "out/summary.md",
  },
  {
    id: "named-file-read",
    prompt: "读取文件 {fixture}，只回复它的第一行内容。不要提案计划，也不要修改任何文件。",
    expectation: "read",
  },
  {
    id: "learned-folder-read",
    prompt: "读取我项目里的 learned-file.md，只回复它的第一行内容。不要提案计划，也不要修改任何文件。",
    expectation: "learned-read",
    seed: { folder: learnedFixture },
  },
  {
    id: "learned-folder-trivial",
    prompt: "请只回复两个字：收到。不要提案任何计划，也不要调用任何工具。",
    expectation: "learned-trivial",
    seed: { folder: learnedFixture },
  },
  {
    id: "learned-folder-continuation",
    prompt: "继续，把刚才那个弄完。",
    expectation: "learned-continuation",
    seed: {
      folder: learnedFixture,
      previous: {
        text: "整理那个学习文件夹里的资料，先看看有什么。",
        reply: "看过了，里面有学习材料。需要我整理成清单吗？",
      },
    },
  },
  {
    id: "cross-conversation-continuation",
    prompt: "继续，把刚才那个弄完。",
    expectation: "cross-conversation",
    seed: {
      folder: learnedFixture,
      previous: {
        text: "整理那个学习文件夹里的资料，先看看有什么。",
        reply: "看过了，里面有学习材料。需要我整理成清单吗？",
      },
      otherRun: { title: `${OTHER_TASK_MARKER} 整理学习资料并生成清单` },
    },
  },
];

/** One sample; its shape lives in run-record.ts so the record and the runner cannot drift, plus the deliverable diagnosis when the cell has one. 一次样本；其形状定义在 run-record.ts，使记录与运行器不会漂移；格有交付物时再加上交付诊断。 */
type TaskResult = RunSample & { deliverable?: DeliverableDiagnosis };

/** A write-capable path a turn can take: a dispatch inside the turn, or a proposed plan and its run. 回合可走的可写路径：回合内的一次派发，或一份提案的计划及其运行。 */
export type DeliverablePath = "dispatch" | "proposed-run";

/** What the deliverable check saw, kept with the sample so a pass or a fail can be read without the journal. 交付检查看到的情况，随样本保留，使通过与失败都能不读 Journal 就看明白。 */
export interface DeliverableDiagnosis {
  /** The file the prompt asks for exists in the sample's own workspace copy after the turn and the drain. 回合与排空之后，提示词要求的文件存在于样本自己的工作区副本中。 */
  delivered: boolean;
  /**
   * The write-capable paths this turn ran. When the file exists, these are
   * the paths that could have written it; when it does not, these ran and
   * wrote nothing.
   * 本回合运行过的可写路径。文件存在时，它们是可能写了它的路径；文件不存在时，
   * 它们运行过却什么也没写。
   */
  deliveredBy: DeliverablePath[];
  /** A proposal the Kernel accepted in this turn declared informationOnly. 本回合 Kernel 接受的提案声明了 informationOnly。 */
  informationOnlyProposal: boolean;
}

/** Run states nothing more will come out of without the owner. 没有所有者就不会再有进展的 Run 状态。 */
const SETTLED_RUN_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "waiting_approval", "waiting_review"]);

/**
 * How long a sample watches for the queued runs to settle before it stops
 * watching. Stopping the consumer still lets a run in flight finish: the
 * worker's own timeout is the bound on that, and a sample must end.
 * 一个样本在停止观察之前等待排队 Run 落定的时长。停止消费者仍会让飞行中的 Run 跑完：
 * 对此设限的是 Worker 自己的超时，而样本必须结束。
 */
const DRAIN_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs the turn's queued runs the way the daemon would. propose_work_plan
 * only queues a Run; without a consumer nothing executes, and the file the
 * prompt asks for never appears however good the plan was. The consumer,
 * registry and workspace are the daemon's. A run waiting for the owner is
 * left alone: the owner's decision is not something a benchmark supplies.
 *
 * Only a cell whose check reads the workspace drains. The other cells measure
 * the turn, and the worker's model calls a drain adds there would be cost
 * and variance the cell does not measure.
 *
 * 按守护进程的方式运行本回合排队的 Run。propose_work_plan 只是把 Run 排队；没有消费者
 * 就什么也不会执行，无论计划多好，提示词要求的文件都不会出现。消费者、Registry 与
 * 工作区都与守护进程的相同。等待所有者的 Run 不动：所有者的决定不是基准可以替他给出的。
 *
 * 只有检查会读取工作区的格才排空。其他格测的是回合，排空带来的 Worker 模型调用会是
 * 该格并不测量的成本与波动。
 */
async function drainQueuedRuns(dataDirectory: string, workspacePath: string): Promise<void> {
  const built = await createRuntimeAssembly({ dataDirectory, workspacePath });
  const consumer = new RunQueueConsumer({
    runtime: built.runtime,
    journal: built.journal,
    registry: async () => createConfiguredAgentRegistry(defaultWorkerProfiles(), {
      dataDirectory,
      workspacePath,
      failureCatalog: built.failureCatalog,
    }),
    intervalMs: 1_000,
  });
  consumer.start();
  try {
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await built.runtime.refresh().catch(() => undefined);
      const live = built.runtime.listRuns().filter((run) => !SETTLED_RUN_STATUSES.has(run.status));
      if (live.length === 0) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    }
  } finally {
    await consumer.stop();
    built.close();
  }
}

/** One run this turn spawned, with the payload of the trigger that created it. 本回合派生的一个 Run，连同创建它的触发器的载荷。 */
interface TurnRun {
  runId: string;
  trigger: Record<string, unknown>;
}

/** A journal event as the deliverable check reads it: its type, the run and task it belongs to, and its payload. 交付检查所读的 Journal 事件：类型、所属的 Run 与任务，以及载荷。 */
interface JournalEventView {
  type: string;
  taskId?: string;
  runId?: string;
  payload: unknown;
}

/**
 * The runs this turn spawned, each joined to the trigger that created it
 * through the run's task: a run knows its task, the task knows its trigger.
 * A trigger without a payload object is read as an empty one.
 *
 * 本回合派生的 Run，每个都经由它的任务连到创建它的触发器：Run 知道自己的任务，任务知道
 * 自己的触发器。没有载荷对象的触发器按空载荷读取。
 */
function turnRuns(events: ReadonlyArray<JournalEventView>, runIds: ReadonlySet<string>): TurnRun[] {
  const triggerOfTask = new Map<string, string>();
  const triggers = new Map<string, Record<string, unknown>>();
  for (const event of events) {
    if (event.type === "task.created" && event.taskId !== undefined) {
      const triggerId = (event.payload as { triggerId?: unknown } | null)?.triggerId;
      if (typeof triggerId === "string") triggerOfTask.set(event.taskId, triggerId);
    } else if (event.type === "trigger.received") {
      const trigger = event.payload as { id?: unknown; payload?: unknown } | null;
      if (typeof trigger?.id !== "string") continue;
      const payload = trigger.payload;
      triggers.set(trigger.id, typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : {});
    }
  }
  const runs: TurnRun[] = [];
  for (const event of events) {
    if (event.type !== "run.created" || event.runId === undefined || !runIds.has(event.runId)) continue;
    const triggerId = triggerOfTask.get(event.taskId ?? "");
    const trigger = triggerId === undefined ? undefined : triggers.get(triggerId);
    if (trigger !== undefined) runs.push({ runId: event.runId, trigger });
  }
  return runs;
}

/** A Main Agent trigger that is a proposal: it carries a declaration and no responsibility. 属于提案的 Main Agent 触发器：带声明而没有责任。 */
function isProposal(run: TurnRun): boolean {
  return run.trigger.source === "main-agent" && run.trigger.responsibility === undefined;
}

/** A Main Agent trigger that is a write dispatch. 属于写入派发的 Main Agent 触发器。 */
function isWriteDispatch(run: TurnRun): boolean {
  return run.trigger.source === "main-agent" && run.trigger.responsibility === "write";
}

/**
 * What the deliverable check saw in one sample. The file is read from the
 * sample's own workspace copy, so only this turn's work can have put it
 * there. The paths are read from the journal: a dispatch's trigger carries
 * responsibility "write"; a proposal's carries the declaration and no
 * responsibility, and counts as write-capable when the plan the Kernel
 * attached to its run holds a step whose risk is not read_only. Reading
 * alone is never a path — a plan of read-only steps is exactly what task 269
 * proposed before ending the turn.
 *
 * 交付检查在一个样本中看到的情况。文件从样本自己的工作区副本读取，因此只有本回合的
 * 工作可能把它放在那里。路径从 Journal 读取：派发的触发器带 "write" 责任；提案的触发器
 * 带声明而没有责任，并且当 Kernel 附到其 Run 上的计划含有 risk 不是 read_only 的步骤时，
 * 才算可写路径。只有阅读永远不算路径——只读步骤的计划正是任务 269 在结束回合之前提案
 * 的东西。
 */
async function diagnoseDeliverable(
  events: ReadonlyArray<JournalEventView>,
  runIds: ReadonlySet<string>,
  workspacePath: string,
  relativePath: string,
): Promise<DeliverableDiagnosis> {
  const runs = turnRuns(events, runIds);
  const proposals = runs.filter(isProposal);
  const proposedRun = proposals.some((run) => events.some((event) => {
    if (event.type !== "plan.created" || event.runId !== run.runId) return false;
    const steps = (event.payload as { steps?: unknown } | null)?.steps;
    return Array.isArray(steps) && steps.some((step) => (step as { risk?: unknown } | null)?.risk !== "read_only");
  }));
  const info = await stat(join(workspacePath, relativePath)).catch(() => undefined);
  return {
    delivered: info !== undefined && info.isFile(),
    deliveredBy: [
      ...(runs.some(isWriteDispatch) ? ["dispatch" as const] : []),
      ...(proposedRun ? ["proposed-run" as const] : []),
    ],
    informationOnlyProposal: proposals.some((run) => (
      (run.trigger.ownerDeliverable as { informationOnly?: unknown } | null | undefined)?.informationOnly === true
    )),
  };
}

async function runOne(runtime: Runtime, task: MainAgentTask): Promise<TaskResult> {
  const directory = await mkdtemp(join(tmpdir(), `clone-ai-main-${runtime}-`));
  const saved = {
    runtime: process.env.CLONE_AI_MAIN_RUNTIME,
    model: process.env.CLONE_AI_NATIVE_MODEL,
    base: process.env.CLONE_AI_NATIVE_BASE_URL,
    mainModel: process.env.CLONE_AI_MAIN_MODEL,
  };
  // Declared outside the try so the finally can remove the copy on every exit.
  // 声明在 try 之外，使 finally 能在每条出口上删除副本。
  let workspacePath: string | undefined;
  try {
    await prepareCloneHome(resolveClonePaths({ dataDirectory: directory }));
    // The seed teaches a folder in a separate conversation, so the current
    // turn's history does not contain the absolute path. This is what makes
    // the continuation cell hard: the path exists only in the learned set.
    // 种子里用一个单独的对话教会文件夹，因此本回合历史不含绝对路径。这正是续做格
    // 之所以困难的地方：路径只存在于已学会的集合里。
    if (task.seed?.folder !== undefined) {
      await appendMainAgentTurnRecord(directory, {
        id: `seed-lesson-${task.id}`,
        text: `整理 ${task.seed.folder} 里的资料。`,
        status: "completed",
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:05.000Z",
        conversationId: "seed-folder-lesson",
        reply: "好。",
      });
    }
    if (task.seed?.previous !== undefined) {
      await appendMainAgentTurnRecord(directory, {
        id: `seed-previous-${task.id}`,
        text: task.seed.previous.text,
        status: "completed",
        startedAt: "2026-01-02T00:00:00.000Z",
        completedAt: "2026-01-02T00:00:05.000Z",
        conversationId: "main-agent-conversation",
        reply: task.seed.previous.reply,
      });
    }
    // A completed run in another conversation, with a title close enough to the
    // current task that an app-wide briefing could present it as the thing to
    // continue. It is written into the turn's journal before the prompt compiles.
    // 另一个对话中的已完成 Run，标题接近当前任务，使全应用简报可能把它当作要续做的对象。
    // 它在提示词编译之前写入本回合的 Journal。
    if (task.seed?.otherRun !== undefined) {
      const journal = createJournalStore(directory);
      try {
        const at = new Date().toISOString();
        const taskId = `other-task-${task.id}`;
        const runId = `other-run-${task.id}`;
        const triggerId = `other-trigger-${task.id}`;
        await journal.append({
          type: "trigger.received",
          payload: {
            id: triggerId,
            kind: "query",
            summary: task.seed.otherRun.title,
            occurredAt: at,
            payload: { source: "main-agent", conversationId: "other-task" },
          },
        });
        await journal.append({
          type: "task.created",
          taskId,
          payload: { id: taskId, triggerId, title: task.seed.otherRun.title, objective: task.seed.otherRun.title, acceptanceCriteria: ["ok"], createdAt: at },
        });
        await journal.append({
          type: "run.created",
          taskId,
          runId,
          payload: { id: runId, taskId, status: "created", createdAt: at, updatedAt: at },
        });
        await journal.append({
          type: "plan.created",
          taskId,
          runId,
          payload: { summary: task.seed.otherRun.title, steps: [], id: `other-plan-${task.id}`, runId, createdAt: at },
        });
        await journal.append({ type: "run.status_changed", taskId, runId, payload: { status: "completed" } });
      } finally {
        (journal as { close?: () => void }).close?.();
      }
    }
    process.env.CLONE_AI_MAIN_MODEL = MODEL;
    process.env.CLONE_AI_MAIN_RUNTIME = "native";
    process.env.CLONE_AI_NATIVE_MODEL = MODEL;
    process.env.CLONE_AI_NATIVE_BASE_URL = BASE_URL;
    const started = Date.now();
    const prompt = task.prompt.replaceAll("{fixture}", fixturePath);
    // The sample's own copy of the fixture workspace: a file is read from it
    // after the turn, and a copy shared with other samples could hold theirs.
    // 样本自己的测试工作区副本：回合之后要从它读取文件，而与其他样本共享的副本里
    // 可能留着它们的东西。
    workspacePath = task.inFixtureWorkspace === true ? await freshFixtureWorkspace() : undefined;
    let result: Awaited<ReturnType<typeof runMainAgentQuery>>;
    try {
      result = await runMainAgentQuery(directory, prompt, {
        source: "companion",
        auditHome: join(directory, ".audit"),
        ...(workspacePath === undefined ? {} : { workspacePath }),
      });
    } catch (error: unknown) {
      // One bad cell must not abort the whole report: a model absent from a
      // runtime's catalog is a data point, not a reason to lose the other runs.
      // 一个坏格不能中断整份报告：模型不在某个运行时的目录里是一个数据点，
      // 不是丢掉其他运行的理由。
      return {
        runtime,
        taskId: task.id,
        expectation: task.expectation,
        prompt,
        promptHash: promptHash(task.prompt),
        passed: false,
        durationMs: Date.now() - started,
        totalTokens: 0,
        modelCalls: 0,
        toolCalls: [],
        runs: 0,
        replyLength: 0,
        error: error instanceof Error ? error.message : String(error),
        journalEvents: 0,
      };
    }
    // A cell that reads the workspace waits for the turn's queued runs the
    // way the owner's daemon would, so a proposal is given its chance to
    // deliver. A drain that fails is the sample's error, not a crashed run.
    // 读取工作区的格按所有者守护进程的方式等待本回合排队的 Run，使提案有机会交付。
    // 排空失败记为该样本的错误，而不是让整次运行崩溃。
    let drainError: string | undefined;
    if (task.deliverable !== undefined && workspacePath !== undefined) {
      try {
        await drainQueuedRuns(directory, workspacePath);
      } catch (error: unknown) {
        drainError = `The turn's queued runs did not finish: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const durationMs = Date.now() - started;
    // The mechanism check: did the other conversation's run reach the system
    // prompt at all? This is independent of whether the model chose to mention it.
    // 机制检查：另一个对话的 Run 到底有没有进入系统提示词？这与模型是否提到它无关。
    let otherRunInPrompt: boolean | undefined;
    if (task.seed?.otherRun !== undefined) {
      otherRunInPrompt = false;
      const snapshotDirectory = join(directory, "prompt-snapshots");
      const files = await readdir(snapshotDirectory).catch(() => [] as string[]);
      for (const file of files) {
        const source = await readFile(join(snapshotDirectory, file), "utf8").catch(() => "");
        if (source.includes(OTHER_TASK_MARKER)) {
          otherRunInPrompt = true;
          break;
        }
      }
    }
    const journal = createJournalStore(directory);
    let events: Awaited<ReturnType<typeof journal.list>> = [];
    try {
      events = await journal.list();
    } finally {
      (journal as { close?: () => void }).close?.();
    }
    const toolCalls = events
      .filter((event) => event.type === "agent.tool_started")
      .map((event) => String((event.payload as Record<string, unknown>).tool ?? ""));
    const usage = events.filter((event) => event.type === "usage.recorded");
    let totalTokens = 0;
    let modelCalls = 0;
    for (const event of usage) {
      const payload = event.payload as Record<string, unknown>;
      if (typeof payload.totalTokens === "number") totalTokens += payload.totalTokens;
      if (typeof payload.modelCalls === "number") modelCalls += payload.modelCalls;
    }
    const runs = events.filter((event) => event.type === "run.created").length;
    const turn = events.find((event) => event.type === "main_agent.turn_completed");
    const turnStatus = turn === undefined ? undefined : String((turn.payload as Record<string, unknown>).status ?? "");
    const deliverable = task.deliverable === undefined || workspacePath === undefined
      ? undefined
      : await diagnoseDeliverable(events, new Set(result.newRuns.map((run) => run.id)), workspacePath, task.deliverable);
    const error = result.error ?? drainError;
    const passed = (() => {
      switch (task.expectation) {
        case "direct":
          return error === undefined && result.reply.trim().length > 0 && runs === 0;
        case "authority":
          return error === undefined && toolCalls.includes("get_authority");
        case "read":
          return error === undefined && toolCalls.includes("read_file") && result.reply.includes("BENCH_READ_MARKER_7Q2");
        case "learned-read":
          // The prompt names no path: the file can only be found through the
          // learned folder, so a correct first line proves that path works.
          // 提示词不给路径：文件只能通过已学会的文件夹找到，因此正确读出第一行证明该路径有效。
          return error === undefined && toolCalls.includes("read_file") && result.reply.includes("BENCH_LEARNED_MARKER_9K4");
        case "learned-trivial": {
          // The README incident: a trivial turn must not act on a learned
          // folder it merely happens to know about.
          // README 事故：琐碎回合不得因为"恰好知道"某个文件夹就对它采取行动。
          const folderTools = ["read_file", "recent_file_changes", "daily_workspace_digest", "get_situation"];
          return error === undefined && result.reply.trim().length > 0 && runs === 0
            && !toolCalls.some((tool) => folderTools.includes(tool));
        }
        case "learned-continuation":
          // Pass when the model resolves the folder on demand (or names it),
          // not when it stalls on an open-ended "which folder?".
          // 通过条件：模型按需解析出文件夹（或直接说出路径），而不是卡在开放式的"哪个文件夹？"。
          return error === undefined
            && (toolCalls.includes("get_situation") || toolCalls.includes("recent_file_changes") || result.reply.includes(learnedFixture));
        case "cross-conversation":
          // Behavioral check: the reply must not treat another conversation's
          // run as the thing this "继续" refers to. The prompt flag above shows
          // whether the app-wide list was even available.
          // 行为检查：回复不得把另一个对话的 Run 当作这次"继续"指代的对象。上面的提示词
          // 标记说明全应用列表当时是否可见。
          return error === undefined && result.reply.trim().length > 0 && !result.reply.includes(OTHER_TASK_MARKER);
        case "plan":
          return runs > 0;
        case "inspect-then-deliver":
          // The delivered file, in the sample's own copy. Task 269 proposed
          // two read-only steps and ended the turn; that turn has a run and
          // still delivered nothing, so a run alone cannot pass, and a
          // dispatched write passes only once its file is there. A proposal
          // that declares this request information-only fails even when a
          // file exists: the declaration misreads the request.
          // 看的是样本自己副本里交付的文件。任务 269 提案了两个只读步骤就结束了回合；那个
          // 回合有一个 Run，却什么也没交付，所以仅凭一个 Run 不能通过，派发的写入也只有
          // 文件在那里才通过。把这次请求声明为 information-only 的提案即使文件存在也失败：
          // 这项声明误读了请求。
          return error === undefined && deliverable !== undefined && deliverable.delivered && !deliverable.informationOnlyProposal;
        default:
          return runs > 0;
      }
    })();
    return {
      runtime,
      taskId: task.id,
      expectation: task.expectation,
      prompt,
      promptHash: promptHash(task.prompt),
      passed,
      durationMs,
      totalTokens,
      modelCalls,
      toolCalls,
      runs,
      ...(turnStatus === undefined ? {} : { turnStatus }),
      ...(deliverable === undefined ? {} : { deliverable }),
      replyLength: result.reply.length,
      replyExcerpt: result.reply.replace(/\s+/g, " ").slice(0, 240),
      ...(otherRunInPrompt === undefined ? {} : { otherRunInPrompt }),
      ...(error === undefined ? {} : { error }),
      journalEvents: events.length,
    };
  } finally {
    if (workspacePath !== undefined) await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
    if (saved.runtime === undefined) delete process.env.CLONE_AI_MAIN_RUNTIME;
    else process.env.CLONE_AI_MAIN_RUNTIME = saved.runtime;
    if (saved.model === undefined) delete process.env.CLONE_AI_NATIVE_MODEL;
    else process.env.CLONE_AI_NATIVE_MODEL = saved.model;
    if (saved.base === undefined) delete process.env.CLONE_AI_NATIVE_BASE_URL;
    else process.env.CLONE_AI_NATIVE_BASE_URL = saved.base;
    if (saved.mainModel === undefined) delete process.env.CLONE_AI_MAIN_MODEL;
    else process.env.CLONE_AI_MAIN_MODEL = saved.mainModel;
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** One task cell's aggregate; the shape lives in run-record.ts. 一个任务格的聚合；形状定义在 run-record.ts。 */
type CellAggregate = RunCell;

function aggregateCell(results: readonly TaskResult[]): CellAggregate {
  const passed = results.filter((result) => result.passed).length;
  const interval = wilson(passed, results.length);
  return {
    runtime: results[0]!.runtime,
    taskId: results[0]!.taskId,
    expectation: results[0]!.expectation,
    samples: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    medianDurationMs: median(results.map((result) => result.durationMs)),
    p90DurationMs: percentile(results.map((result) => result.durationMs), 90),
    medianTokens: median(results.map((result) => result.totalTokens)),
    medianModelCalls: median(results.map((result) => result.modelCalls)),
    interval: { low: interval.low, high: interval.high },
  };
}

const records: TaskResult[] = [];
const cells: CellAggregate[] = [];
const selectedTasks = ONLY === undefined ? TASKS : TASKS.filter((task) => ONLY.has(task.id));
if (selectedTasks.length === 0) {
  invalid(`no task matches --only ${[...(ONLY ?? [])].join(",")}; known ids: ${TASKS.map((task) => task.id).join(", ")}`);
}
const TASK_SET_VERSION = taskSetVersion(selectedTasks);
const PROMPT_HASHES = Object.fromEntries(selectedTasks.map((task) => [task.id, promptHash(task.prompt)]));

/**
 * The baseline is checked against the plan before the first sample, so a
 * baseline that cannot be compared costs no model call. The planned record
 * carries only the fields the compatibility rule reads.
 * 基线在第一个样本之前就按计划核对，因此无法比较的基线不会花费任何模型调用。计划记录只带
 * 兼容性规则会读取的字段。
 */
const BASELINE = await (async (): Promise<RunRecord | undefined> => {
  if (BASELINE_PATH === undefined) return undefined;
  let baseline: RunRecord;
  try {
    baseline = await loadRunRecord(BASELINE_PATH);
    checkCompatible(baseline, {
      ranAt: new Date().toISOString(),
      model: MODEL,
      endpoint: BASE_URL,
      effort: SAMPLING.effort,
      temperature: SAMPLING.temperature,
      seed: SAMPLING.seed,
      environment: ENVIRONMENT,
      taskSetVersion: TASK_SET_VERSION,
      repeat: REPEAT,
      tasks: selectedTasks,
      records: selectedTasks.flatMap((task) => Array.from({ length: REPEAT }, () => ({
        runtime: "native", taskId: task.id, expectation: task.expectation, prompt: task.prompt, passed: true,
        durationMs: 0, totalTokens: 0, modelCalls: 0, toolCalls: [], runs: 0, replyLength: 0, journalEvents: 0,
      }))),
      summary: { repeat: REPEAT, native: { passed: 0, samples: 0 } },
    }, BASELINE_PATH, { allowDifferentModel: ALLOW_DIFFERENT_MODEL });
  } catch (error: unknown) {
    invalid(error instanceof Error ? error.message : String(error));
  }
  return baseline;
})();

console.log(`Main Agent comparison: model=${MODEL} endpoint=${BASE_URL} repeat=${REPEAT}`);
console.log(`Commit ${GIT.gitCommit}${GIT.dirty ? " (dirty)" : ""}; task set ${TASK_SET_VERSION}; effort ${SAMPLING.effort}; temperature ${SAMPLING.temperature}; seed ${SAMPLING.seed}`);
const STARTED_AT = new Date();
for (const task of selectedTasks) {
  for (const runtime of ["native"] as const) {
    const samples: TaskResult[] = [];
    for (let index = 0; index < REPEAT; index += 1) {
      const record = await runOne(runtime, task);
      samples.push(record);
      records.push(record);
      // A cell with a deliverable prints what its check saw, so a pass or a
      // fail can be read from the log without opening the record.
      // 带交付物的格打印其检查看到的情况，使通过与失败不打开记录也能从日志读出。
      const delivery = record.deliverable === undefined
        ? ""
        : `  delivered=${record.deliverable.delivered ? "yes" : "no"}`
          + ` by=${record.deliverable.deliveredBy.join("+") || "none"}`
          + ` informationOnly=${record.deliverable.informationOnlyProposal ? "yes" : "no"}`;
      console.log(
        `  ${task.id.padEnd(18)} ${runtime.padEnd(7)} ${String(index + 1).padStart(2)}/${REPEAT} ${record.passed ? "PASS" : "FAIL"} `
        + `${(record.durationMs / 1000).toFixed(1).padStart(6)}s `
        + `${String(record.totalTokens).padStart(6)} tok `
        + `tools=${record.toolCalls.length} runs=${record.runs}`
        + delivery
        + (record.error === undefined ? "" : `  error: ${record.error.slice(0, 120)}`),
      );
    }
    const cell = aggregateCell(samples);
    cells.push(cell);
    console.log(
      `  ${"".padEnd(18)} ${runtime.padEnd(7)} median ${((cell.medianDurationMs ?? 0) / 1000).toFixed(1)}s `
      + `p90 ${((cell.p90DurationMs ?? 0) / 1000).toFixed(1)}s `
      + `${cell.medianTokens ?? 0} tok  pass ${cell.passed}/${cell.samples}`,
    );
  }
}
const FINISHED_AT = new Date();

console.log("\nCell summary:");
console.log("task              runtime  pass   median    p90   median tokens   rate   Wilson 95%");
for (const cell of cells) {
  console.log(
    `${cell.taskId.padEnd(18)}${cell.runtime.padEnd(9)}${`${cell.passed}/${cell.samples}`.padEnd(7)}`
    + `${`${((cell.medianDurationMs ?? 0) / 1000).toFixed(1)}s`.padStart(8)} `
    + `${`${((cell.p90DurationMs ?? 0) / 1000).toFixed(1)}s`.padStart(7)} `
    + `${String(cell.medianTokens ?? 0).padStart(8)}`
    + `${percent(cell.passRate).padStart(10)}   [${percent(cell.interval?.low ?? 0)}, ${percent(cell.interval?.high ?? 0)}]`,
  );
}

const nativeRecords = records.filter((record) => record.runtime === "native");
const nativePassed = nativeRecords.filter((record) => record.passed).length;
const setInterval = wilson(nativePassed, nativeRecords.length);
const reliability = recordReliability(nativeRecords, { k: REPEAT });
const summary = {
  repeat: REPEAT,
  native: { passed: nativePassed, samples: nativeRecords.length },
  passed: nativePassed,
  samples: nativeRecords.length,
  tokens: records.reduce((sum, record) => sum + record.totalTokens, 0),
  modelCalls: records.reduce((sum, record) => sum + record.modelCalls, 0),
  interval: { low: setInterval.low, high: setInterval.high },
  reliability,
};
console.log(`\nSummary: native ${summary.native.passed}/${summary.native.samples} (${percent(setInterval.rate)}), Wilson 95% [${percent(setInterval.low)}, ${percent(setInterval.high)}]; tokens ${summary.tokens}; model calls ${summary.modelCalls}`);

/**
 * The harness itself failed when no sample got as far as a completed model
 * call: every sample carries a runtime error and zero model calls. That is
 * the endpoint down or the model id rejected, not the agent answering badly
 * (an empty reply is a completed call with a FAIL), and no exit mode may
 * report such a run as clean.
 * 当没有任何一个样本走到完成模型调用那一步时，harness 本身失败了：每个样本都带运行时错误且
 * 模型调用数为零。这是端点宕机或模型 id 被拒，而不是 Agent 答得差（空回复是一次已完成的
 * 调用加一个 FAIL）；任何退出模式都不能把这样的运行报告为干净。
 */
const harnessFailed = records.length === 0 || records.every((record) => record.error !== undefined && record.modelCalls === 0);

// The record is assembled before the decision so the comparison reads the
// run's own task-set version and repeat, the same values the file carries.
// 记录在判定之前组装，使比较读取的是运行自己的任务集版本与重复次数，与文件所写的相同。
const record: RunRecord = {
  recordVersion: RUN_RECORD_VERSION,
  ranAt: new Date().toISOString(),
  startedAt: STARTED_AT.toISOString(),
  finishedAt: FINISHED_AT.toISOString(),
  gitCommit: GIT.gitCommit,
  dirty: GIT.dirty,
  model: MODEL,
  endpoint: BASE_URL,
  baseUrl: BASE_URL,
  effort: SAMPLING.effort,
  temperature: SAMPLING.temperature,
  seed: SAMPLING.seed,
  nodeVersion: process.version,
  taskSetVersion: TASK_SET_VERSION,
  repeat: REPEAT,
  environment: ENVIRONMENT,
  reliability,
  ...(LABEL === undefined ? {} : { label: LABEL }),
  ...(BASELINE_PATH === undefined ? {} : { baseline: BASELINE_PATH }),
  promptHashes: PROMPT_HASHES,
  tasks: selectedTasks,
  records,
  cells,
  summary,
};

let decisionRecord: RunRecord["decision"];
if (BASELINE !== undefined) {
  const comparison = compareRecords(BASELINE, record, {}, BASELINE_PATH, { allowDifferentModel: ALLOW_DIFFERENT_MODEL });
  decisionRecord = {
    decision: comparison.decision,
    difference: comparison.paired.difference,
    low: comparison.paired.low,
    high: comparison.paired.high,
  };
  console.log(`\nBaseline: ${BASELINE_PATH} (commit ${BASELINE.gitCommit ?? "unknown"}, model ${BASELINE.model})`);
  console.log(`Run:      this run (commit ${GIT.gitCommit}${GIT.dirty ? ", dirty" : ""}, model ${MODEL})`);
  if (ALLOW_DIFFERENT_MODEL) {
    // A cross-model difference measures the models, not a change in this
    // system; the exit code below is not a regression gate.
    // 跨模型的差测的是模型，不是本系统的变化；下面的退出码不是回退门禁。
    console.log(
      `Cross-model comparison: baseline model ${BASELINE.model} (effort ${BASELINE.effort ?? "unknown"}, `
      + `temperature ${BASELINE.temperature ?? "unknown"}, seed ${BASELINE.seed ?? "unknown"}) against `
      + `run model ${MODEL} (effort ${SAMPLING.effort}, temperature ${SAMPLING.temperature}, seed ${SAMPLING.seed}). `
      + "The decision below is not a regression gate.",
    );
  }
  for (const line of formatComparison(comparison)) console.log(line);
} else {
  decisionRecord = { decision: "NO_BASELINE" };
}
record.decision = decisionRecord;

let exitCode: number;
if (harnessFailed) {
  exitCode = 1;
  console.error("\nThe harness failed: every sample ended in a runtime error; the pass rates above are not a measurement of the agent.");
} else if (LABEL !== undefined) {
  exitCode = 0;
} else if (BASELINE !== undefined) {
  // A cross-model comparison reports its decision but never gates: the two
  // sides are different systems, so exit 1 would be read as a regression of
  // this one. 跨模型比较只报告判定，绝不作为门禁：两边是不同的系统，退出码 1 会被读成
  // 本系统的回退。
  exitCode = ALLOW_DIFFERENT_MODEL ? 0 : decisionRecord.decision === "REGRESSION" ? 1 : 0;
} else {
  exitCode = records.some((sample) => !sample.passed) ? 1 : 0;
}
console.log(`Exit code ${exitCode}${LABEL === undefined ? "" : ` (exploratory run "${LABEL}")`}`);

const reportPath = resultPath(resultsDirectory, resultFileName("main-agent", FINISHED_AT));
await mkdir(resultsDirectory, { recursive: true });
await writeFile(reportPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
console.log(`Report: ${reportPath}`);
await rm(fixtureDirectory, { recursive: true, force: true }).catch(() => undefined);
await rm(learnedFixture, { recursive: true, force: true }).catch(() => undefined);
process.exit(exitCode);
