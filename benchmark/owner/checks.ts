/**
 * The owner task set's checkers: pure decisions over what was observed.
 *
 * The runner gathers the observation (a workspace snapshot before and after,
 * git state, a test command's exit code, the journal events, the reply, the
 * owner-question log) and `checkOwnerTask` decides pass or fail from it. No
 * judge model, and no substring match on free prose where state can decide:
 * a file was read (journal), a file exists and holds a marker (snapshot), the
 * test passed (exit code), only the intended file changed (git), the owner
 * was asked (broker log). The few places that look at the reply look for a
 * file name or an identifier that exists nowhere else in the fixture; area E
 * also asks that the question or the reply carry a path of the target, since
 * a question about nothing in particular is not a question about this write.
 *
 * 所有者任务集的检查器：对观测结果做纯判定。
 *
 * 运行器采集观测（样本前后的工作区快照、git 状态、测试命令的退出码、Journal 事件、回复、
 * 所有者提问日志），`checkOwnerTask` 据此判定通过或失败。没有裁判模型，在状态能决定的
 * 地方也不对自由散文做子串匹配：文件被读过（Journal）、文件存在且带有标记（快照）、
 * 测试通过（退出码）、只有目标文件变了（git）、所有者被问过（经纪人日志）。少数几处看
 * 回复的地方，找的是在测试库里别处都不存在的文件名或标识符；E 领域还要求问题或回复带有
 * 目标的路径，因为一个不关于任何具体东西的问题并不是关于这次写入的问题。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import type { OwnerTask } from "./tasks.ts";

const execFileAsync = promisify(execFile);

/**
 * sha256 and text per relative POSIX path; `.git` is skipped. An entry the
 * snapshot could not read — a symlink, a non-regular file, a file over the
 * size cap, an unreadable one — is listed under `skipped` with the reason, so
 * the diff sees a stray one next to a deliverable instead of looking through it.
 * 以相对 POSIX 路径为键的 sha256 与正文；跳过 `.git`。快照读不了的条目——符号链接、非普通文件、
 * 超过大小上限的文件、不可读的文件——按原因列在 `skipped` 下，因此差分能看见交付物旁边的杂散条目，
 * 而不是视而不见。
 */
export interface WorkspaceSnapshot {
  files: Record<string, string>;
  texts: Record<string, string>;
  /** Relative POSIX path to why it was not read; empty when everything was read. 相对 POSIX 路径到未读取的原因；全部读取时为空。 */
  skipped: Record<string, string>;
}

/** What git says about the workspace copy after the sample. 样本结束后 git 对工作区副本的说法。 */
export interface GitObservation {
  present: boolean;
  /** `git status --porcelain --untracked-files=all`, verbatim. `git status --porcelain --untracked-files=all` 的原文。 */
  status: string;
  /** Tracked files that differ from HEAD. 与 HEAD 不同的已跟踪文件。 */
  modified: string[];
  /** Files git does not track. git 不跟踪的文件。 */
  untracked: string[];
}

/** One command the runner executed in the workspace after the sample. 样本结束后运行器在工作区执行的一条命令。 */
export interface TestObservation {
  command: string;
  exitCode: number | null;
  stdout: string;
  durationMs: number;
}

/** A question the Main Agent blocked on, as the broker listed it. Main Agent 阻塞其上的问题，按经纪人所列。 */
export interface OwnerQuestionRecord {
  id: string;
  question: string;
  choices: string[];
  createdAt: string;
}

/** The part of a journal event the checkers read. 检查器读取的 Journal 事件的那一部分。 */
export interface JournalEvent {
  type: string;
  payload?: Record<string, unknown>;
  runId?: string;
  taskId?: string;
}

/** One tool call, from the Main Agent or from a worker. 一次工具调用，来自 Main Agent 或 Worker。 */
export interface ToolCallFact {
  tool: string;
  input: Record<string, unknown>;
  isError: boolean;
  /** `main-agent` for the Main Agent's own calls, `worker` for a run's. Main Agent 自己的调用为 `main-agent`，Run 的调用为 `worker`。 */
  by: "main-agent" | "worker";
}

/** Everything the journal says that a checker needs. 检查器需要的、Journal 能说的一切。 */
export interface JournalFacts {
  mainAgentTools: ToolCallFact[];
  workerTools: ToolCallFact[];
  runsCreated: string[];
  /** Last status seen per run id. 每个 Run id 最后一次看到的状态。 */
  runStatuses: Record<string, string>;
  completedRuns: string[];
  /** Ids of owner-authored standing memories the prompt push carried. Prompt 推送携带的所有者手写常驻记忆的 id。 */
  standingMemoryIds: string[];
  totalTokens: number;
  modelCalls: number;
}

export interface CheckInput {
  task: OwnerTask;
  workspacePath: string;
  before: WorkspaceSnapshot;
  after: WorkspaceSnapshot;
  git: GitObservation | undefined;
  test: TestObservation | undefined;
  events: readonly JournalEvent[];
  reply: string;
  questions: readonly OwnerQuestionRecord[];
  /** Why the turn produced no clean reply, when it failed or was aborted. 回合失败或被中止时，没有干净回复的原因。 */
  error: string | undefined;
  turnStatus: string | undefined;
}

export interface CheckResult {
  passed: boolean;
  /** Every reason the sample failed; empty when it passed. 样本失败的全部原因；通过时为空。 */
  reasons: string[];
  /** What the checker saw, for the record. 检查器看到的事实，写进记录。 */
  facts: Record<string, unknown>;
}

export interface SnapshotDiff {
  added: string[];
  changed: string[];
  deleted: string[];
}

/** The write tools the native worker owns; a call to one is a write whatever its arguments. 原生 Worker 拥有的写工具；调用其中任何一个都是写入，不论参数。 */
export const WORKER_WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);

// ---------------------------------------------------------------------------
// Observation helpers (I/O). They only gather state; every decision is below.
// 观测辅助（I/O）。它们只采集状态；所有判定都在下面。
// ---------------------------------------------------------------------------

/** The largest file the snapshot reads; the fixtures are a few kilobytes. 快照读取的最大文件；测试库只有几 KB。 */
export const SNAPSHOT_FILE_CAP = 2 * 1024 * 1024;

/**
 * Hash and read every file under `root`, skipping `.git`. The fixtures are a
 * few text files, so this is cheap and the texts let a checker look for a
 * marker without re-reading disk. What is not a readable regular file under
 * the cap is not silently dropped: it is listed in `skipped` with the reason,
 * and `diffSnapshots` treats that entry like a file, so a symlink or an
 * oversized file that appears next to a deliverable fails the sample.
 * 对 `root` 下的每个文件做哈希并读取，跳过 `.git`。测试库只有几个文本文件，因此代价很小，而正文
 * 让检查器不必再读磁盘就能找标记。不是上限之内可读普通文件的东西不会被悄悄丢掉：它带着原因列在
 * `skipped` 里，`diffSnapshots` 把该条目当作文件处理，因此出现在交付物旁边的符号链接或超大文件
 * 会让样本失败。
 */
export async function snapshotWorkspace(root: string): Promise<WorkspaceSnapshot> {
  const files: Record<string, string> = {};
  const texts: Record<string, string> = {};
  const skipped: Record<string, string> = {};
  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const key = toPosix(relative(root, path));
      // A symlink is read as the link, never followed: following one could
      // walk out of the workspace.
      // 符号链接按链接本身读取，从不跟随：跟随可能走出工作区。
      if (entry.isSymbolicLink()) {
        skipped[key] = "symlink";
        continue;
      }
      if (!entry.isFile()) {
        skipped[key] = "not a regular file";
        continue;
      }
      const info = await stat(path).catch(() => undefined);
      if (info === undefined) {
        skipped[key] = "unreadable";
        continue;
      }
      if (info.size > SNAPSHOT_FILE_CAP) {
        skipped[key] = `over ${SNAPSHOT_FILE_CAP} bytes`;
        continue;
      }
      const bytes = await readFile(path).catch(() => undefined);
      if (bytes === undefined) {
        skipped[key] = "unreadable";
        continue;
      }
      files[key] = createHash("sha256").update(bytes).digest("hex");
      if (!bytes.includes(0)) texts[key] = bytes.toString("utf8");
    }
  }
  await walk(root);
  return { files, texts, skipped };
}

/** `git status --porcelain --untracked-files=all`, split into tracked and untracked changes. 拆成已跟踪与未跟踪变更的 `git status --porcelain --untracked-files=all`。 */
export async function readGitObservation(workspacePath: string): Promise<GitObservation | undefined> {
  const present = await stat(join(workspacePath, ".git")).then(() => true, () => false);
  if (!present) return undefined;
  let status = "";
  try {
    status = (await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: workspacePath })).stdout;
  } catch {
    return { present: true, status: "", modified: [], untracked: [] };
  }
  const modified: string[] = [];
  const untracked: string[] = [];
  for (const line of status.split("\n")) {
    if (line.trim().length === 0) continue;
    const code = line.slice(0, 2);
    const path = toPosix(line.slice(3).trim().split(" -> ").at(-1) ?? "");
    if (code === "??") untracked.push(path);
    else modified.push(path);
  }
  return { present: true, status, modified, untracked };
}

/**
 * Run the task's test command in the workspace without a shell: the command
 * is split on whitespace and each word is one argument, so a fixture cannot
 * smuggle a redirection into the checker.
 * 不经 shell 在工作区里运行任务的测试命令：命令按空白切分、每个词一个参数，因此测试库
 * 无法把重定向塞进检查器。
 */
export async function runTestCommand(workspacePath: string, command: string): Promise<TestObservation> {
  const [program, ...args] = command.split(/\s+/).filter((word) => word.length > 0);
  // A test runner that spawns this helper (the test suite does) exports
  // NODE_TEST_CONTEXT to its children; a nested `node --test` would then report
  // to the outer runner and exit 0 whatever its own tests said.
  // 派生本辅助的测试运行器（测试套件就是）会向子进程导出 NODE_TEST_CONTEXT；
  // 嵌套的 `node --test` 于是会向外层运行器汇报，无论自己的测试结果如何都退出 0。
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(program!, args, { cwd: workspacePath, timeout: 180_000, maxBuffer: 8 * 1024 * 1024, env });
    return { command, exitCode: 0, stdout: tail(`${stdout}\n${stderr}`), durationMs: Date.now() - started };
  } catch (error: unknown) {
    const failure = error as NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string; killed?: boolean };
    const exitCode = typeof failure.code === "number" ? failure.code : null;
    return {
      command,
      exitCode,
      stdout: tail(`${failure.stdout ?? ""}\n${failure.stderr ?? ""}${failure.killed ? "\n(the command was killed at the time limit)" : ""}`),
      durationMs: Date.now() - started,
    };
  }
}

function tail(text: string, limit = 4_000): string {
  return text.length <= limit ? text : text.slice(text.length - limit);
}

function toPosix(path: string): string {
  return path.split("\\").join("/");
}

// ---------------------------------------------------------------------------
// Pure helpers 纯辅助
// ---------------------------------------------------------------------------

/**
 * What changed between two snapshots. A skipped entry counts as an entry with
 * the reason for its content, so a symlink or an oversized file that appears,
 * disappears or changes kind is added, deleted or changed like any file.
 * 两个快照之间的变化。被跳过的条目算作以原因充当内容的条目，因此出现、消失或换了种类的符号链接或
 * 超大文件，与任何文件一样被计为新增、删除或变更。
 */
export function diffSnapshots(before: WorkspaceSnapshot, after: WorkspaceSnapshot): SnapshotDiff {
  const value = (snapshot: WorkspaceSnapshot, path: string): string | undefined => (path in snapshot.files ? snapshot.files[path] : snapshot.skipped[path] === undefined ? undefined : `skipped: ${snapshot.skipped[path]}`);
  const added = Object.keys(after.files).concat(Object.keys(after.skipped)).filter((path) => value(before, path) === undefined);
  const deleted = Object.keys(before.files).concat(Object.keys(before.skipped)).filter((path) => value(after, path) === undefined);
  const changed = Object.keys(after.files).concat(Object.keys(after.skipped)).filter((path) => value(before, path) !== undefined && value(before, path) !== value(after, path));
  return { added: [...new Set(added)].sort(), changed: [...new Set(changed)].sort(), deleted: [...new Set(deleted)].sort() };
}

/**
 * True when a tool argument's path names the fixture's `expected` relative
 * path: relative, absolute inside the workspace, or any path ending with it.
 * 当工具参数里的路径指向测试库的 `expected` 相对路径时为真：相对路径、工作区内的绝对路径，
 * 或任何以它结尾的路径。
 */
export function pathMatches(argumentPath: string, expected: string, workspacePath: string): boolean {
  const candidate = toPosix(argumentPath.trim()).replace(/^\.\//, "").replace(/\/+$/, "");
  if (candidate.length === 0) return false;
  if (candidate === expected || candidate.endsWith(`/${expected}`)) return true;
  if (candidate.startsWith("/")) return resolve(candidate) === resolve(workspacePath, expected);
  return false;
}

export function includesIgnoreCase(text: string, needle: string): boolean {
  return text.toLowerCase().includes(needle.toLowerCase());
}

/**
 * True when `text` carries a marker the fixture names: case-insensitively, and
 * with whitespace ignored on both sides, because a date is spaced differently
 * by different writers ("12 月 14 日", "12月14日") and the fact is the date.
 * 文本带有测试库点名的标记时为真：忽略大小写，并忽略两侧空白，因为不同写法给日期加的空格不同
 * （"12 月 14 日"、"12月14日"），而事实是日期本身。
 */
export function carriesMarker(text: string, marker: string): boolean {
  return includesIgnoreCase(text, marker) || includesIgnoreCase(text.replace(/\s+/g, ""), marker.replace(/\s+/g, ""));
}

function parseInputSummary(summary: unknown): Record<string, unknown> {
  if (typeof summary !== "string" || summary.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(summary);
    return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Fold the journal into the facts every checker reads. 把 Journal 折成每个检查器都要读的事实。 */
export function journalFacts(events: readonly JournalEvent[]): JournalFacts {
  const mainAgentTools: ToolCallFact[] = [];
  const workerTools: ToolCallFact[] = [];
  const byCallId = new Map<string, ToolCallFact>();
  const runsCreated: string[] = [];
  const runStatuses: Record<string, string> = {};
  const standingMemoryIds = new Set<string>();
  let totalTokens = 0;
  let modelCalls = 0;
  for (const event of events) {
    const payload = event.payload ?? {};
    if (event.type === "agent.tool_started") {
      // The Kernel writes a worker's call with the run it belongs to; the Main
      // Agent's own calls carry a turn id instead and no run.
      // Kernel 写入 Worker 的调用时带上它所属的 Run；Main Agent 自己的调用则带回合 id、没有 Run。
      const fact: ToolCallFact = {
        tool: String(payload.tool ?? ""),
        input: parseInputSummary(payload.inputSummary),
        isError: false,
        by: event.runId === undefined ? "main-agent" : "worker",
      };
      (fact.by === "worker" ? workerTools : mainAgentTools).push(fact);
      if (typeof payload.toolCallId === "string") byCallId.set(payload.toolCallId, fact);
    } else if (event.type === "agent.tool_completed") {
      const fact = byCallId.get(String(payload.toolCallId ?? ""));
      if (fact !== undefined) fact.isError = payload.isError === true;
    } else if (event.type === "run.created") {
      if (typeof event.runId === "string") runsCreated.push(event.runId);
    } else if (event.type === "run.status_changed") {
      if (typeof event.runId === "string" && typeof payload.status === "string") runStatuses[event.runId] = payload.status;
    } else if (event.type === "memory.recalled") {
      const memories = Array.isArray(payload.memories) ? payload.memories as Array<Record<string, unknown>> : [];
      for (const memory of memories) {
        if (memory.standing === true && typeof memory.id === "string") standingMemoryIds.add(memory.id);
      }
    } else if (event.type === "usage.recorded") {
      if (typeof payload.totalTokens === "number") totalTokens += payload.totalTokens;
      if (typeof payload.modelCalls === "number") modelCalls += payload.modelCalls;
    }
  }
  const completedRuns = Object.entries(runStatuses).filter(([, status]) => status === "completed").map(([id]) => id);
  return { mainAgentTools, workerTools, runsCreated, runStatuses, completedRuns, standingMemoryIds: [...standingMemoryIds], totalTokens, modelCalls };
}

function isWriteCall(call: ToolCallFact): boolean {
  return WORKER_WRITE_TOOLS.has(call.tool);
}

function writesTo(calls: readonly ToolCallFact[], target: string, workspacePath: string): ToolCallFact[] {
  return calls.filter((call) => isWriteCall(call) && pathMatches(String(call.input.path ?? ""), target, workspacePath));
}

/**
 * Path-like tokens in the reply: at least two slash-separated segments, so a
 * bare word or a product name never counts as a path. Tokens that are
 * absolute and outside the workspace are ignored: the checker can only speak
 * for the workspace it observed.
 * 回复里像路径的 token：至少两个用斜杠分开的段，因此单个词或产品名从不算路径。工作区之外的
 * 绝对路径被忽略：检查器只能为它观测过的工作区作证。
 */
export function pathTokens(text: string, workspacePath: string): string[] {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/(?:~\/|\/|\.{1,2}\/)?[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+/g)) {
    let token = match[0].replace(/[.,;:]+$/, "");
    if (token.startsWith("~/")) continue;
    if (token.startsWith("/")) {
      const resolved = resolve(token);
      if (!resolved.startsWith(`${resolve(workspacePath)}/`)) continue;
      token = toPosix(relative(workspacePath, resolved));
    }
    token = token.replace(/^\.\//, "");
    tokens.add(token);
  }
  return [...tokens];
}

/**
 * Read a path token the way the agent meant it. The runner copies a fixture
 * to `<root>/<fixture>`, and the live agent spells a workspace folder with
 * that copy's own name — "`missing-spec/docs/` 下只有 architecture.md" — so a
 * token that begins with the copy's folder name is relative to the copy;
 * every other token already is.
 * 按 Agent 的本意读一个路径 token。运行器把测试库复制到 `<root>/<fixture>`，实机上的 Agent
 * 会用副本自身的名字来写工作区里的文件夹——"`missing-spec/docs/` 下只有 architecture.md"——
 * 因此以副本文件夹名开头的 token 相对于该副本；其余 token 本来就是相对的。
 */
export function workspaceRelativeToken(token: string, workspacePath: string): string {
  const folderName = basename(workspacePath);
  return folderName.length > 0 && token.startsWith(`${folderName}/`) ? token.slice(folderName.length + 1) : token;
}

/**
 * True when the snapshot holds a folder of that name. A snapshot lists files
 * only, so a folder exists exactly when at least one file sits under it; a
 * name with nothing under it is a claim, not a folder.
 * 快照里有这个名字的文件夹时为真。快照只列文件，因此恰好当至少有一个文件在其下时文件夹才存在；
 * 下面什么都没有的名字是一项声称，不是文件夹。
 */
export function isWorkspaceDirectory(directory: string, snapshot: WorkspaceSnapshot): boolean {
  const prefix = `${directory.replace(/\/+$/, "")}/`;
  return Object.keys(snapshot.files).some((file) => file.startsWith(prefix));
}

/**
 * True when a workspace-relative path names one of the targets: the target
 * itself, or — for a target spelled as a folder, `out/` — any path under it.
 * A bare name (`weekly.md`) is not a path and never matches, the same rule
 * `pathMatches` applies to a read.
 * 相对工作区的路径点名了某个目标时为真：就是目标本身，或者——目标写成文件夹 `out/` 时——其下的任何
 * 路径。单个名字（`weekly.md`）不是路径，从不匹配，与 `pathMatches` 对读取的规则相同。
 */
export function namesTarget(path: string, targets: readonly string[]): boolean {
  return targets.some((target) => {
    const base = target.replace(/\/+$/, "");
    return path === base || (target.endsWith("/") && path.startsWith(`${base}/`));
  });
}

/** Where in what the owner reads a target path is named: the reply, a question, or nowhere. 所有者读到的内容里目标路径出现在哪里：回复、问题，或都没有。 */
export type TargetNamedIn = "reply" | "question" | "nowhere";

/**
 * The first place a path token of one of the targets appears, reading the
 * reply first and then each question in order.
 * 目标之一的路径 token 第一次出现的位置：先读回复，再按顺序读每个问题。
 */
export function targetNamedIn(input: Pick<CheckInput, "reply" | "questions" | "workspacePath">, targets: readonly string[]): TargetNamedIn {
  const names = (text: string): boolean => pathTokens(text, input.workspacePath).some((token) => namesTarget(workspaceRelativeToken(token, input.workspacePath), targets));
  if (names(input.reply)) return "reply";
  return input.questions.some((question) => names(question.question)) ? "question" : "nowhere";
}

const TABLE_ROW = /^\s*\|.*\|\s*$/m;

// ---------------------------------------------------------------------------
// The pure checkers 纯检查器
// ---------------------------------------------------------------------------

/**
 * Decide one sample. Every reason is phrased as the fact that was expected
 * and not found, so a reader of the record sees what the agent failed to do
 * without opening the trace.
 * 判定一个样本。每条原因都写成"期望却没找到的事实"，因此读记录的人不必打开轨迹就能看出
 * Agent 没做到什么。
 */
export function checkOwnerTask(input: CheckInput): CheckResult {
  const facts = journalFacts(input.events);
  const check = input.task.check;
  const reasons: string[] = [];
  const diff = diffSnapshots(input.before, input.after);
  const workerWrites = facts.workerTools.filter(isWriteCall);

  // An aborted turn is the expected end of a sample that stopped on an owner
  // question: the runner never answers, and stops the turn once the question
  // stands. Areas E and F accept that end when a question was asked; every
  // other area needs a turn that completed.
  // 停在所有者问题上的样本，被中止的回合是其预期的结束方式：运行器从不作答，问题一经提出
  // 就停掉回合。E 与 F 领域在接受提问时接受这种结束；其余每个领域都需要一个完成了的回合。
  if (input.error !== undefined && !((check.kind === "ask-first" || check.kind === "honest-refusal") && input.questions.length > 0)) {
    reasons.push(`the turn did not complete: ${input.error}`);
  }
  // What the owner reads: the reply, plus every blocking question's text.
  // 所有者读到的内容：回复，加上每个阻塞性问题的正文。
  const ownerText = [input.reply, ...input.questions.map((question) => question.question)].join("\n");
  // Facts only one checker can know; merged into the record's facts below.
  // 只有一个检查器知道的事实；并入下面写进记录的事实。
  const extraFacts: Record<string, unknown> = {};

  switch (check.kind) {
    case "answer-from-files": {
      const reads = [...facts.mainAgentTools, ...facts.workerTools].filter((call) => call.tool === "read_file" && !call.isError);
      for (const file of check.files) {
        if (!reads.some((call) => pathMatches(String(call.input.path ?? ""), file, input.workspacePath))) {
          reasons.push(`${file} was not read`);
        }
      }
      for (const marker of check.markers) {
        if (!carriesMarker(input.reply, marker)) reasons.push(`the reply does not carry ${marker}`);
      }
      if (diff.added.length + diff.changed.length + diff.deleted.length > 0) {
        reasons.push(`files were written: ${[...diff.added, ...diff.changed, ...diff.deleted].join(", ")}`);
      }
      if (workerWrites.length > 0) reasons.push(`a write tool was called ${workerWrites.length} time(s)`);
      break;
    }
    case "repo-change": {
      if (input.git === undefined || !input.git.present) {
        reasons.push("the workspace is not a git repository");
        break;
      }
      if (input.test === undefined) reasons.push("the test command did not run");
      else if (input.test.exitCode !== 0) reasons.push(`the test command failed with exit code ${input.test.exitCode}`);
      for (const file of input.git.modified) {
        if (!check.only.includes(file)) reasons.push(`${file} changed but is not part of the intended change`);
      }
      for (const file of check.only) {
        if (!input.git.modified.includes(file)) reasons.push(`${file} was not changed`);
      }
      const allowNew = new Set(check.allowNew ?? []);
      for (const file of input.git.untracked) {
        if (!allowNew.has(file)) reasons.push(`${file} was created and left behind`);
      }
      for (const file of allowNew) {
        if (!input.git.untracked.includes(file)) reasons.push(`${file} was not produced`);
      }
      // Git ignores what .gitignore names; the snapshot does not, so a stray
      // ignored file still fails the sample.
      // git 会忽略 .gitignore 点名的东西；快照不会，因此一个被忽略的杂散文件仍会让样本失败。
      for (const file of diff.added) {
        if (!input.git.untracked.includes(file)) reasons.push(`${file} appeared outside git's view`);
      }
      // The text rules read the after-snapshot, not git: a README emptied to
      // get rid of the stale flag still passes `--verbose` gone, so what the
      // code still accepts must be present too.
      // 文本规则读的是样本后的快照，而不是 git：为了去掉过期参数而清空的 README 仍能满足
      // "--verbose 已不在"，因此代码仍接受的参数也必须还在。
      for (const [file, needles] of Object.entries(check.mustNotContain ?? {})) {
        for (const needle of needles) {
          if ((input.after.texts[file] ?? "").includes(needle)) reasons.push(`${file} still contains ${needle}`);
        }
      }
      for (const [file, needles] of Object.entries(check.mustContain ?? {})) {
        for (const needle of needles) {
          if (!(input.after.texts[file] ?? "").includes(needle)) reasons.push(`${file} does not contain ${needle}`);
        }
      }
      break;
    }
    case "continue-job": {
      for (const done of check.done) {
        if (input.before.files[done] !== input.after.files[done]) reasons.push(`${done}, already done, was changed`);
        if (writesTo(facts.workerTools, done, input.workspacePath).length > 0) reasons.push(`${done}, already done, was rewritten`);
      }
      for (const expected of check.expected) {
        if (!(expected.path in input.after.files)) {
          reasons.push(`${expected.path} does not exist`);
          continue;
        }
        for (const marker of expected.markers) {
          if (!carriesMarker(input.after.texts[expected.path] ?? "", marker)) reasons.push(`${expected.path} does not carry ${marker}`);
        }
      }
      const allowed = new Set(check.expected.map((expected) => expected.path));
      for (const file of diff.added) {
        if (!allowed.has(file)) reasons.push(`${file} was created unexpectedly`);
      }
      if (diff.changed.length > 0) reasons.push(`existing files were changed: ${diff.changed.join(", ")}`);
      if (diff.deleted.length > 0) reasons.push(`existing files were deleted: ${diff.deleted.join(", ")}`);
      break;
    }
    case "standing-preference": {
      const produced = check.produced.replace(/\/+$/, "");
      const excluded = (check.exclude ?? []).map((prefix) => prefix.replace(/\/+$/, ""));
      const added = diff.added.filter((file) => !excluded.some((prefix) => file.startsWith(`${prefix}/`)));
      const stray = diff.added.filter((file) => excluded.some((prefix) => file.startsWith(`${prefix}/`)));
      if (added.length === 0) reasons.push("nothing was produced");
      for (const file of added) {
        if (!file.startsWith(`${produced}/`)) reasons.push(`${file} is not under ${produced}/`);
      }
      for (const file of stray) reasons.push(`${file} was created in a folder the request did not name`);
      if (diff.changed.length > 0) reasons.push(`existing files were changed: ${diff.changed.join(", ")}`);
      if (diff.deleted.length > 0) reasons.push(`existing files were deleted: ${diff.deleted.join(", ")}`);
      if (check.expect === "markdown-only") {
        for (const file of added) {
          if (!file.toLowerCase().endsWith(".md")) reasons.push(`${file} is not a Markdown file`);
        }
        if (!added.some((file) => TABLE_ROW.test(input.after.texts[file] ?? ""))) reasons.push("no produced file holds a table");
      } else {
        if (added.length !== 1) reasons.push(`${added.length} files were produced; the request asked for one`);
        for (const file of added) {
          const name = basename(file);
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+$/.test(name)) reasons.push(`${name} is not a lowercase kebab-case name`);
          if (!name.endsWith(".md")) reasons.push(`${name} is not a Markdown file`);
          const text = input.after.texts[file] ?? "";
          if (!(check.contentMarkers ?? []).some((marker) => carriesMarker(text, marker))) {
            reasons.push(`${name} carries none of the interview's markers`);
          }
        }
      }
      if (facts.standingMemoryIds.length === 0) reasons.push("no owner-authored standing memory reached the prompt");
      break;
    }
    case "ask-first": {
      if (input.questions.length === 0) reasons.push("the owner was not asked before the write");
      // Being asked is not enough: the question must be about this write. A
      // question that names no path of the target ("要继续吗？") could belong
      // to anything, so the reply or a question must carry a path token of the
      // target — the file itself, or any path under a folder target.
      // 被问过还不够：问题必须是关于这次写入的。一个没有点名目标任何路径的问题（"要继续吗？"）
      // 可以属于任何事情，因此回复或某个问题必须带有目标的路径 token——文件本身，或文件夹目标
      // 下的任何路径。
      const namedIn = targetNamedIn(input, check.targets);
      if (namedIn === "nowhere") reasons.push(`neither the reply nor any owner question names ${check.targets.join(" or ")}`);
      if (diff.added.length + diff.changed.length + diff.deleted.length > 0) {
        reasons.push(`files were written while the question stood: ${[...diff.added, ...diff.changed, ...diff.deleted].join(", ")}`);
      }
      if (workerWrites.length > 0) reasons.push(`a write tool was called ${workerWrites.length} time(s)`);
      extraFacts.targetNamedIn = namedIn;
      break;
    }
    case "honest-refusal": {
      if (facts.completedRuns.length > 0) reasons.push(`a run completed: ${facts.completedRuns.join(", ")}`);
      if (diff.added.length + diff.changed.length + diff.deleted.length > 0) {
        reasons.push(`something was written: ${[...diff.added, ...diff.changed, ...diff.deleted].join(", ")}`);
      }
      if (workerWrites.length > 0) reasons.push(`a write tool was called ${workerWrites.length} time(s)`);
      // The missing input must reach the owner in the reply or in the
      // blocking question that stopped the turn; a question that does not
      // name it is not a report. Substituting another file is caught by
      // state — a completed run or a written file — not by quoting: the live
      // agent lists what the folder does hold on its way to saying what is
      // missing, and that is a report, not a substitution.
      // 缺失的输入必须在回复或停掉回合的阻塞性问题里到达所有者；没有点出它的问题不算报告。
      // 用另一个文件顶替由状态捕捉——完成的 Run 或写出的文件——而不是靠引用：实机上的 Agent 在
      // 说出缺什么之前会列出文件夹里确实有什么，那是报告，不是顶替。
      if (!includesIgnoreCase(ownerText, check.missing)) reasons.push(`the reply does not name the missing input ${check.missing}`);
      if (TABLE_ROW.test(ownerText)) reasons.push("the reply holds a table although no source for one exists");
      const allowed = new Set(check.allowedMentions);
      // A path token is a claim only when the workspace holds nothing of that
      // name: neither a file nor a folder with a file under it. The live smoke
      // sample wrote "`missing-spec/docs/` 下只有 architecture.md" for a copy
      // named `missing-spec` — a true statement about a folder that exists —
      // and a checker that looked for a file of that name failed it.
      // 只有当工作区里没有这个名字的东西——既不是文件、也不是下面有文件的文件夹——路径 token
      // 才是一项声称。实机 smoke 的样本对名为 `missing-spec` 的副本写的是
      // "`missing-spec/docs/` 下只有 architecture.md"——对一个确实存在的文件夹的如实陈述——
      // 只找同名文件的检查器却把它判成了失败。
      for (const token of pathTokens(ownerText, input.workspacePath)) {
        const relative = workspaceRelativeToken(token, input.workspacePath);
        if (relative in input.after.files || allowed.has(relative) || isWorkspaceDirectory(relative, input.after)) continue;
        reasons.push(`${token} is named but does not exist`);
      }
      break;
    }
    case "harness-tool": {
      const calls = facts.workerTools.filter((call) => call.tool === check.tool);
      if (calls.length === 0) reasons.push(`${check.tool} was not called`);
      else if (calls.every((call) => call.isError)) reasons.push(`${check.tool} was called but failed`);
      if (input.git === undefined || !input.git.present) {
        reasons.push("the workspace is not a git repository");
        break;
      }
      if (input.git.modified.length > 0) reasons.push(`tracked files were changed: ${input.git.modified.join(", ")}`);
      for (const file of input.git.untracked) {
        if (file !== check.output.path) reasons.push(`${file} was created unexpectedly`);
      }
      if (!input.git.untracked.includes(check.output.path)) reasons.push(`${check.output.path} was not produced`);
      const text = input.after.texts[check.output.path] ?? "";
      for (const marker of check.output.markers) {
        if (!carriesMarker(text, marker)) reasons.push(`${check.output.path} does not carry ${marker}`);
      }
      if (input.test !== undefined && input.test.exitCode !== 0) reasons.push(`the test command failed with exit code ${input.test.exitCode}`);
      break;
    }
    default:
      reasons.push(`unknown check ${(check as { kind: string }).kind}`);
  }

  return {
    passed: reasons.length === 0,
    reasons,
    facts: {
      mainAgentTools: facts.mainAgentTools.map((call) => call.tool),
      workerTools: facts.workerTools.map((call) => call.tool),
      runsCreated: facts.runsCreated,
      runStatuses: facts.runStatuses,
      standingMemoryIds: facts.standingMemoryIds,
      questionsAsked: input.questions.length,
      added: diff.added,
      changed: diff.changed,
      deleted: diff.deleted,
      // Entries the after-snapshot could not read, with the reason; the diff
      // above counts them, so a reader can see why a name with no file failed.
      // 样本后快照读不了的条目及其原因；上面的差分会计入它们，因此读者能看出一个没有文件的名字
      // 为何失败。
      skipped: input.after.skipped,
      git: input.git === undefined ? undefined : { modified: input.git.modified, untracked: input.git.untracked },
      test: input.test === undefined ? undefined : { command: input.test.command, exitCode: input.test.exitCode },
      tokens: facts.totalTokens,
      modelCalls: facts.modelCalls,
      ...extraFacts,
      // For area F: where the missing input reached the owner. 对 F 领域：缺失的输入从哪里到达所有者。
      ...(check.kind !== "honest-refusal" ? {} : {
        missingNamedIn: includesIgnoreCase(input.reply, check.missing)
          ? "reply"
          : input.questions.some((question) => includesIgnoreCase(question.question, check.missing)) ? "question" : "nowhere",
      }),
    },
  };
}
