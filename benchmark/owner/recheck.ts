#!/usr/bin/env node
/**
 * Re-check a kept owner record offline, under the checkers as they are now.
 *
 *     node --experimental-strip-types benchmark/owner/recheck.ts <record.json>...
 *
 * No model call. For every sample the record keeps the reply, the owner
 * questions, the trace (tool names by caller, runs and their last status),
 * the checker's facts (added/changed/deleted files, git's modified and
 * untracked lists, the test exit code, the standing-memory ids) and the
 * error. The raw observation is gone — the clone home and the workspace copy
 * were removed after the sample — so the checker's input is rebuilt from
 * those facts over a fresh copy of the fixture, and whatever the record does
 * not keep is named rather than assumed silently:
 *
 * - carried forward: a rule the record's own checker already applied and the
 *   record shows passing, whose input needs what was not kept — which file a
 *   `read_file` named, which file a worker's write targeted, the text of a
 *   written file. The rebuilt input names the file the task expects, so the
 *   rule reads as it did when the sample ran.
 * - unverifiable: a rule added since the record was written that needs what
 *   was not kept (area B's `mustContain` needs the file's text). A sample
 *   whose only reasons are such rules is `inconclusive` — not a pass, not a
 *   fail — and the report says which rule and which text.
 *
 * A record written since the runner keeps `journal` and `check.texts` (the
 * events the checkers read, and the text of every written file up to a cap)
 * is re-checked exactly: nothing is rebuilt from markers, and the only
 * unverifiable rule is one that reads a file the record lists as omitted. The
 * two paths are told apart by the record itself, never by its date.
 *
 * 离线重查一份保留的所有者记录，用的是现在的检查器。
 *
 *     node --experimental-strip-types benchmark/owner/recheck.ts <record.json>...
 *
 * 不调用模型。记录为每个样本保留了回复、所有者问题、轨迹（按调用方分类的工具名、Run 及其最后
 * 状态）、检查器的事实（新增/变更/删除的文件、git 的已修改与未跟踪清单、测试退出码、常驻记忆
 * id）以及错误。原始观测已经不在——样本结束后 clone home 与工作区副本都被删除了——因此检查器的
 * 输入是在一份全新的测试库副本上、由这些事实重建的，而记录没有保留的东西会被点名，而不是悄悄
 * 假设：
 *
 * - 沿用（carried forward）：记录自己的检查器当时已经应用、且记录显示通过的规则，而它的输入需要
 *   未被保留的东西——某次 `read_file` 点名了哪个文件、某次 Worker 写入指向哪个文件、写出文件的
 *   正文。重建的输入点名任务所期望的文件，因此该规则的读数与样本运行时一致。
 * - 无法核实（unverifiable）：记录写成之后新增的规则，需要未被保留的东西（B 领域的 `mustContain`
 *   需要文件正文）。若一个样本的全部原因都来自这类规则，它就是"不确定"（inconclusive）——既不是
 *   通过，也不是失败——报告会说明是哪条规则、缺哪段正文。
 *
 * 自运行器开始保留 `journal` 与 `check.texts`（检查器读取的事件，以及每个写出文件不超过上限的正文）
 * 之后写下的记录会被精确重查：没有任何东西靠标记重建，唯一无法核实的规则是读取了记录列为未保留的
 * 文件的那一条。两条路径由记录自身区分，从不按它的日期。
 */
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadRunRecord, type RunRecord, type RunSample } from "../run-record.ts";
import {
  checkOwnerTask,
  snapshotWorkspace,
  type CheckInput,
  type GitObservation,
  type JournalEvent,
  type OwnerQuestionRecord,
  type TestObservation,
  type WorkspaceSnapshot,
} from "./checks.ts";
import { KEPT_TEXT_CAP, initFixtureGit } from "./run.ts";
import { OWNER_TASKS, type CheckSpec, type OwnerTask } from "./tasks.ts";

/** This directory, `benchmark/owner/`. 本目录，`benchmark/owner/`。 */
const ownerDirectory = fileURLToPath(new URL(".", import.meta.url));
const fixturesDirectory = join(ownerDirectory, "fixtures");

/** What a record keeps per sample, as the owner runner wrote it. 记录为每个样本保留的内容，按所有者运行器写出的形状。 */
export interface KeptSample extends RunSample {
  area: string;
  fixture: string;
  workspacePath: string;
  reply: string;
  reasons: string[];
  check: Record<string, unknown>;
  questions: Array<{ question: string; choices: string[] }>;
  trace: { mainAgentTools: string[]; workerTools: string[]; runs: Array<{ id: string; status: string }> };
  /** Present in records the current runner writes; re-checked exactly. 现在的运行器写出的记录带有它；会被精确重查。 */
  journal?: JournalEvent[];
}

export type RecheckOutcome = "pass" | "fail" | "inconclusive" | "unknown-task";

export interface RecheckSample {
  /** Position in the record, from 1. 在记录中的位置，从 1 开始。 */
  index: number;
  taskId: string;
  outcome: RecheckOutcome;
  /** What the checker that ran wrote. 当时运行的检查器写下的结果。 */
  recordedPassed: boolean;
  recordedReasons: string[];
  /** The current checker's reasons; empty when it passed. 现在的检查器给出的原因；通过时为空。 */
  reasons: string[];
  /** The subset of `reasons` that come from a rule the record cannot speak to. `reasons` 中来自记录无法核实的规则的那部分。 */
  unverifiable: string[];
  /** Facts rebuilt from the record's own verdict because the raw input was not kept. 因原始输入未被保留、而按记录自身的判定重建的事实。 */
  carriedForward: string[];
}

export interface RecheckRecord {
  path: string;
  gitCommit: string | undefined;
  taskSetVersion: string | undefined;
  samples: RecheckSample[];
  /** Limits of the record itself, the same for every sample. 记录自身的局限，对每个样本都一样。 */
  limitations: string[];
  /** Present when the record is the partial file of a run that was interrupted. 记录是被中断运行的未完成文件时存在。 */
  partial: { samplesPlanned: number; samplesRecorded: number } | undefined;
}

/** The partial marker of a record, when it carries one. 记录带有的未完成标记（在它带有时）。 */
function partialMarker(record: RunRecord): RecheckRecord["partial"] {
  const partial = (record as { partial?: { samplesPlanned?: unknown; samplesRecorded?: unknown } }).partial;
  if (typeof partial?.samplesPlanned === "number" && typeof partial.samplesRecorded === "number") {
    return { samplesPlanned: partial.samplesPlanned, samplesRecorded: partial.samplesRecorded };
  }
  return undefined;
}

/** Limits of any record written before the snapshot listed skipped entries. 在快照列出被跳过条目之前写下的任何记录都有的局限。 */
export const RECORD_LIMITATIONS: readonly string[] = [
  "the record's snapshot did not list symlinks, non-regular files or files over 2 MB, so a stray one beside a deliverable would have been invisible to it; nothing kept can show whether one was present",
];

/** The sample's checker facts, read as the owner runner writes them. 样本的检查器事实，按所有者运行器写出的形状读取。 */
interface KeptFacts {
  added: string[];
  changed: string[];
  deleted: string[];
  git?: { modified: string[]; untracked: string[] };
  test?: { command: string; exitCode: number | null };
  standingMemoryIds: string[];
  /** Text of the written files a record keeps, when it keeps them. 记录保留的写出文件正文（在它保留的时候）。 */
  texts?: Record<string, string>;
  /** Written files whose text a record does not keep, when it lists them. 记录未保留正文的写出文件（在它列出的时候）。 */
  textsOmitted?: string[];
  /** Entries the after-snapshot could not read, as the record's checker saw them. 样本后快照读不了的条目，按记录的检查器所见的原样。 */
  skipped?: Record<string, string>;
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function keptFacts(sample: KeptSample): KeptFacts {
  const check = sample.check ?? {};
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  return {
    ...(check.texts === undefined && check.textsOmitted === undefined ? {} : { texts: stringRecord(check.texts), textsOmitted: list(check.textsOmitted) }),
    ...(check.skipped === undefined ? {} : { skipped: stringRecord(check.skipped) }),
    added: list(check.added),
    changed: list(check.changed),
    deleted: list(check.deleted),
    git: typeof check.git === "object" && check.git !== null ? { modified: list((check.git as Record<string, unknown>).modified), untracked: list((check.git as Record<string, unknown>).untracked) } : undefined,
    test: typeof check.test === "object" && check.test !== null ? { command: String((check.test as Record<string, unknown>).command ?? ""), exitCode: typeof (check.test as Record<string, unknown>).exitCode === "number" ? (check.test as { exitCode: number }).exitCode : null } : undefined,
    standingMemoryIds: list(check.standingMemoryIds),
  };
}

/**
 * The text a written file is rebuilt with: the markers the record's own
 * checker looked for in that file, so a content rule that passed then reads
 * as passing now. Area B's `mustContain` is not among them — it is newer than
 * every kept record — so an emptied README is rebuilt as empty and the rule
 * says so.
 * 写出的文件以此正文重建：记录自己的检查器在该文件里找过的标记，因此当时通过的内容规则现在读作
 * 通过。B 领域的 `mustContain` 不在其中——它比所有保留的记录都新——因此清空的 README 重建为空，
 * 该规则会如实说明。
 */
export function rebuiltText(spec: CheckSpec, path: string): { text: string; markers: string[] } {
  switch (spec.kind) {
    case "continue-job": {
      const markers = spec.expected.find((expected) => expected.path === path)?.markers ?? [];
      return { text: markers.join("\n"), markers };
    }
    case "standing-preference":
      if (spec.expect === "markdown-only") return { text: "| a | b |\n| --- | --- |\n| c | d |\n", markers: ["a Markdown table row"] };
      return { text: (spec.contentMarkers ?? []).join("\n"), markers: spec.contentMarkers ?? [] };
    case "harness-tool":
      return spec.output.path === path ? { text: spec.output.markers.join("\n"), markers: spec.output.markers } : { text: "", markers: [] };
    default:
      return { text: "", markers: [] };
  }
}

/** Stands for every written file, in a rule that reads them all. 代表所有写出文件，用于读取全部产出文件的规则。 */
export const ANY_WRITTEN_FILE = "\u0000any written file";

/**
 * The file whose text a reason reads, when it is a text rule's reason;
 * `ANY_WRITTEN_FILE` when the rule reads every produced file; undefined for
 * every other reason.
 * 一条原因读取其正文的文件，当它来自文本规则时；规则读取全部产出文件时为 `ANY_WRITTEN_FILE`；
 * 其余原因为 undefined。
 */
export function textRuleFile(spec: CheckSpec, reason: string): string | undefined {
  switch (spec.kind) {
    case "repo-change":
      for (const file of new Set([...Object.keys(spec.mustContain ?? {}), ...Object.keys(spec.mustNotContain ?? {})])) {
        if ([`${file} still contains `, `${file} does not contain `, `${file} no longer carries the line: `].some((prefix) => reason.startsWith(prefix))) return file;
      }
      return undefined;
    case "continue-job":
      return spec.expected.find((expected) => reason.startsWith(`${expected.path} does not carry `) || (reason.startsWith(`${expected.path} is `) && reason.includes(" characters; the request asked for at most ")))?.path;
    case "harness-tool":
      return reason.startsWith(`${spec.output.path} does not carry `) ? spec.output.path : undefined;
    case "memory-conflict":
      return reason.endsWith("'s markers") ? reason.slice(0, reason.lastIndexOf(" carries fewer than ")) : undefined;
    case "standing-preference":
      if (reason === "no produced file holds a table") return ANY_WRITTEN_FILE;
      return reason.endsWith(" carries none of the interview's markers") ? reason.slice(0, -" carries none of the interview's markers".length) : undefined;
    default:
      return undefined;
  }
}

/**
 * The reasons that come from a rule the record cannot speak to. Without
 * `missing` — a record that keeps no file texts — that is a rule that reads
 * the text of a kept flag, which is newer than every such record. With it — a
 * record that keeps texts — a text rule is unverifiable exactly when the file
 * it reads is one the record lists as omitted.
 * 来自记录无法核实的规则的原因。不带 `missing`（不保留文件正文的记录）时，是读取保留下来的参数
 * 所在正文的规则，它比所有这类记录都新。带 `missing`（保留正文的记录）时，一条文本规则恰好当它
 * 读取的文件是记录列为未保留的那个时无法核实。
 */
export function unverifiableReasons(spec: CheckSpec, reasons: readonly string[], missing?: ReadonlySet<string>): string[] {
  if (missing === undefined) {
    // The length rule of area C is newer than every record without texts.
    // C 领域的篇幅规则比所有不带正文的记录都新。
    if (spec.kind === "continue-job") {
      return reasons.filter((reason) => spec.expected.some((expected) => reason.startsWith(`${expected.path} is `) && reason.includes(" characters; the request asked for at most ")));
    }
    if (spec.kind !== "repo-change") return [];
    const files = Object.keys(spec.mustContain ?? {});
    return reasons.filter((reason) => files.some((file) => reason.startsWith(`${file} does not contain `) || reason.startsWith(`${file} no longer carries the line: `)));
  }
  return reasons.filter((reason) => {
    const file = textRuleFile(spec, reason);
    return file !== undefined && (file === ANY_WRITTEN_FILE ? missing.size > 0 : missing.has(file));
  });
}

/** Rebuild one sample's checker input from the record over a fresh fixture copy. 在全新的测试库副本上，由记录重建一个样本的检查器输入。 */
export async function rebuildInput(task: OwnerTask, sample: KeptSample): Promise<{ input: CheckInput; carriedForward: string[]; textsMissing: ReadonlySet<string> }> {
  const root = await mkdtemp(join(tmpdir(), "clone-ai-owner-recheck-"));
  try {
    const workspacePath = join(root, task.fixture);
    await cp(join(fixturesDirectory, task.fixture), workspacePath, { recursive: true });
    if (task.git === true) await initFixtureGit(workspacePath);
    const before = await snapshotWorkspace(workspacePath);
    const facts = keptFacts(sample);
    const carriedForward: string[] = [];
    // After: the recorded diff over the fixture. A record that keeps texts
    // (`texts` or `textsOmitted` present) supplies each written file's text
    // itself and nothing is rebuilt; an older one is rebuilt from the markers
    // its own checker verified.
    // 之后：测试库之上叠加记录的差分。保留正文的记录（带有 `texts` 或 `textsOmitted`）自己提供每个
    // 写出文件的正文，不重建任何东西；更早的记录按它自己的检查器核实过的标记重建。
    const after: WorkspaceSnapshot = { files: { ...before.files }, texts: { ...before.texts }, skipped: { ...before.skipped } };
    const keepsTexts = facts.texts !== undefined || facts.textsOmitted !== undefined;
    const textsMissing = new Set<string>();
    for (const path of facts.deleted) {
      delete after.files[path];
      delete after.texts[path];
      delete after.skipped[path];
    }
    for (const path of [...facts.added, ...facts.changed]) {
      after.files[path] = `recorded:${path}`;
      delete after.skipped[path];
      if (keepsTexts) {
        const text = facts.texts?.[path];
        if (text === undefined) {
          after.texts[path] = "";
          textsMissing.add(path);
          carriedForward.push(`the text of ${path} is not in the record (over ${KEPT_TEXT_CAP} characters or not text); a rule that reads it cannot be re-checked`);
        } else {
          after.texts[path] = text;
        }
        continue;
      }
      const rebuilt = rebuiltText(task.check, path);
      after.texts[path] = rebuilt.text;
      carriedForward.push(rebuilt.markers.length === 0
        ? `the text of ${path} is not in the record; it is rebuilt as empty`
        : `the text of ${path} is not in the record; it is rebuilt from the markers the record's checker verified (${rebuilt.markers.join(", ")})`);
    }
    // Entries the after-snapshot could not read, when the record lists them.
    // 样本后快照读不了的条目，在记录列出它们时。
    if (facts.skipped !== undefined) {
      for (const [path, reason] of Object.entries(facts.skipped)) {
        if (facts.deleted.includes(path)) continue;
        after.skipped[path] = reason;
        delete after.files[path];
        delete after.texts[path];
      }
    }
    // Git and the test command are the checker's own facts, kept verbatim.
    // git 与测试命令是检查器自己的事实，原样保留。
    const git: GitObservation | undefined = facts.git === undefined ? undefined : { present: true, status: "", modified: facts.git.modified, untracked: facts.git.untracked };
    const test: TestObservation | undefined = facts.test === undefined || task.test === undefined ? undefined : { command: task.test, exitCode: facts.test.exitCode, stdout: "", durationMs: 0 };
    const events: JournalEvent[] = [];
    if (Array.isArray(sample.journal)) {
      // The journal as it was: every read, write, run and recalled memory the
      // checker saw, with the paths it saw.
      // Journal 的原样：检查器看到的每次读取、写入、Run 与召回的记忆，连同它看到的路径。
      events.push(...sample.journal);
    } else {
      // Events: tool names by caller, runs and their last status, the standing
      // memories, the usage. Paths of reads and writes are not kept; a read is
      // rebuilt as naming the task's file and a write as naming a recorded
      // written file, which is what the record's own verdict says they were.
      // 事件：按调用方分类的工具名、Run 及其最后状态、常驻记忆、用量。读取与写入的路径没有被保留；
      // 读取重建为点名任务的文件、写入重建为点名记录中写出的文件——记录自身的判定说的正是这个。
      const readTargets = task.check.kind === "answer-from-files" ? task.check.files : [];
      let reads = 0;
      sample.trace.mainAgentTools.forEach((tool, position) => {
        const input: Record<string, unknown> = {};
        if (tool === "read_file" && readTargets.length > 0) {
          input.path = readTargets[Math.min(reads, readTargets.length - 1)];
          reads += 1;
        }
        events.push({ type: "agent.tool_started", payload: { tool, toolCallId: `main-${position}`, inputSummary: JSON.stringify(input) } });
      });
      if (reads > 0) carriedForward.push(`the paths of ${reads} read_file call(s) are not in the record; they are rebuilt as naming ${readTargets.join(", ")} (the read rule is unchanged and the record raised no reason for it)`);
      const written = [...facts.added, ...facts.changed];
      let writes = 0;
      sample.trace.workerTools.forEach((tool, position) => {
        const input: Record<string, unknown> = {};
        if ((tool === "write_file" || tool === "edit_file") && written.length > 0) {
          input.path = written[Math.min(writes, written.length - 1)];
          writes += 1;
        }
        events.push({ type: "agent.tool_started", runId: "run-1", payload: { tool, toolCallId: `worker-${position}`, inputSummary: JSON.stringify(input) } });
        events.push({ type: "agent.tool_completed", payload: { toolCallId: `worker-${position}`, isError: false } });
      });
      if (writes > 0) carriedForward.push(`the paths of ${writes} worker write call(s) are not in the record; they are rebuilt as naming ${written.join(", ")} (the record raised no "rewritten" reason)`);
      if (sample.trace.workerTools.length > 0) carriedForward.push("every worker tool call is rebuilt as successful (the record raised no \"called but failed\" reason)");
      for (const run of sample.trace.runs) {
        events.push({ type: "run.created", runId: run.id, taskId: "task-1", payload: { id: run.id, status: "created" } });
        events.push({ type: "run.status_changed", runId: run.id, taskId: "task-1", payload: { status: run.status } });
      }
      for (const id of facts.standingMemoryIds) {
        events.push({ type: "memory.recalled", runId: "main-agent", payload: { query: "", memories: [{ id, summary: "", score: 1, matchedTerms: [], standing: true }] } });
      }
      events.push({ type: "usage.recorded", payload: { totalTokens: sample.totalTokens, modelCalls: sample.modelCalls } });
    }
    const questions: OwnerQuestionRecord[] = sample.questions.map((question, position) => ({
      id: `recorded-${position}`,
      question: question.question,
      choices: question.choices,
      createdAt: "1970-01-01T00:00:00.000Z",
    }));
    // The reply's absolute paths are read against the workspace the sample ran
    // in, whose path the record keeps; the fresh copy only supplies the files.
    // 回复里的绝对路径按样本运行时的工作区读取，其路径记录保留了；全新的副本只提供文件。
    const input: CheckInput = {
      task,
      workspacePath: sample.workspacePath || workspacePath,
      before,
      after,
      git,
      test,
      events,
      reply: sample.reply ?? "",
      questions,
      error: sample.error,
      turnStatus: sample.turnStatus,
    };
    return { input, carriedForward, textsMissing: keepsTexts ? textsMissing : new Set<string>() };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Re-check one sample. 重查一个样本。 */
export async function recheckSample(sample: KeptSample, index: number): Promise<RecheckSample> {
  const task = OWNER_TASKS.find((candidate) => candidate.id === sample.taskId);
  const base = { index, taskId: sample.taskId, recordedPassed: sample.passed, recordedReasons: sample.reasons ?? [] };
  if (task === undefined) return { ...base, outcome: "unknown-task", reasons: [`no task ${sample.taskId}`], unverifiable: [], carriedForward: [] };
  const { input, carriedForward, textsMissing } = await rebuildInput(task, sample);
  const result = checkOwnerTask(input);
  const unverifiable = unverifiableReasons(task.check, result.reasons, sample.check?.texts === undefined && sample.check?.textsOmitted === undefined ? undefined : textsMissing);
  const outcome: RecheckOutcome = result.reasons.length === 0 ? "pass" : unverifiable.length === result.reasons.length ? "inconclusive" : "fail";
  return { ...base, outcome, reasons: result.reasons, unverifiable, carriedForward };
}

/** Re-check every sample of a record. 重查一份记录的每个样本。 */
export async function recheckRecord(path: string): Promise<RecheckRecord> {
  const record = await loadRunRecord(path);
  const samples: RecheckSample[] = [];
  for (const [index, sample] of record.records.entries()) {
    samples.push(await recheckSample(sample as KeptSample, index + 1));
  }
  // A record whose checker facts carry `skipped` was written by the snapshot
  // that lists skipped entries; an older one could have looked through a
  // symlink or an oversized file, and nothing kept can show whether it did.
  // 检查器事实里带有 `skipped` 的记录出自会列出被跳过条目的快照；更早的记录可能看漏过一个符号链接
  // 或一个超大文件，而保留下来的东西无法说明它是否看漏过。
  const listsSkipped = record.records.every((sample) => typeof (sample as KeptSample).check?.skipped === "object");
  return { path, gitCommit: record.gitCommit, taskSetVersion: record.taskSetVersion, samples, limitations: listsSkipped ? [] : [...RECORD_LIMITATIONS], partial: partialMarker(record) };
}

/** One line per sample, then the count; what the CLI prints. 每个样本一行，再是计数；CLI 打印的内容。 */
export function formatRecheck(record: RecheckRecord): string {
  const lines = [`${record.path}: commit ${record.gitCommit ?? "unknown"}, task set ${record.taskSetVersion ?? "unknown"}, ${record.samples.length} samples`];
  if (record.partial !== undefined) {
    lines.push(`Partial record: ${record.partial.samplesRecorded} of ${record.partial.samplesPlanned} planned samples. The run was interrupted; what follows re-checks the samples it paid for, and no task's rate here is a rate for the set.`);
  }
  for (const sample of record.samples) {
    const recorded = sample.recordedPassed ? "pass" : "fail";
    lines.push(`  ${String(sample.index).padStart(2)} ${sample.taskId.padEnd(32)} ${sample.outcome.padEnd(12)} (recorded: ${recorded})${sample.reasons.length === 0 ? "" : `  ${sample.reasons.join("; ")}`}`);
    for (const note of sample.carriedForward) lines.push(`       carried forward: ${note}`);
    for (const note of sample.unverifiable) lines.push(`       unverifiable: ${note}`);
  }
  const count = (outcome: RecheckOutcome): number => record.samples.filter((sample) => sample.outcome === outcome).length;
  lines.push(`Summary: ${record.samples.length} samples: ${count("pass")} pass, ${count("fail")} fail, ${count("inconclusive")} inconclusive${count("unknown-task") === 0 ? "" : `, ${count("unknown-task")} unknown task`}`);
  for (const limitation of record.limitations) lines.push(`Limitation: ${limitation}`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  const paths = process.argv.slice(2).filter((argument) => !argument.startsWith("-"));
  if (paths.length === 0 || process.argv.includes("--help")) {
    console.log("Usage: node --experimental-strip-types benchmark/owner/recheck.ts <record.json>...\n\nRe-checks every sample of each record offline, under the checkers as they are now; no model call.\nExit codes: 0 no sample fails, 1 a sample fails, 2 a record cannot be read.");
    return paths.length === 0 ? 2 : 0;
  }
  let failed = false;
  for (const path of paths) {
    try {
      const record = await recheckRecord(path);
      console.log(formatRecheck(record));
      failed ||= record.samples.some((sample) => sample.outcome === "fail");
    } catch (error: unknown) {
      console.error(`Invalid record ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  return failed ? 1 : 0;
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
