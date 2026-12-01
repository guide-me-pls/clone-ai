#!/usr/bin/env node
/**
 * The pure parts of the Workspace-Bench adapter: the upstream pin, task
 * selection, the prompt the benchmark wraps around a task, the per-task
 * workspace and output collection, the judge invocation, and the mapping of
 * judge output into a run record. Nothing here calls a model or runs a
 * container; `run.ts` does the driving.
 *
 * What is copied from upstream (`evaluation/src/agent_runner.py`, commit
 * 96cff9c) and why: `_wrap_prompt`, `_expected_output_files`,
 * `_copy_from_manifest`, `_clean_target_output_dir`,
 * `_snapshot_work_dir_files`, `_copy_misplaced_outputs_to_target`,
 * `_collect_output_paths`, `_copy_outputs`, `_safe_name`, the status rules,
 * and the `agent.json` shape of `standard_output.md`. They are private
 * functions of a script that loads its agent from a Python module by name;
 * there is no seam to import them from TypeScript, and a task must be set up
 * and collected exactly as the benchmark's own harnesses are for the verdict
 * to mean the same thing. Every deviation is marked `Departure` below.
 *
 * Workspace-Bench 适配器的纯函数部分：上游 pin、任务选集、基准包在任务外的 Prompt、
 * 每个任务的工作区与产出收集、裁判调用，以及把裁判输出映射成运行记录。这里不调用模型、
 * 不跑容器；驱动由 `run.ts` 完成。
 *
 * 从上游（`evaluation/src/agent_runner.py`，commit 96cff9c）复制了什么、为什么：
 * `_wrap_prompt`、`_expected_output_files`、`_copy_from_manifest`、
 * `_clean_target_output_dir`、`_snapshot_work_dir_files`、
 * `_copy_misplaced_outputs_to_target`、`_collect_output_paths`、`_copy_outputs`、
 * `_safe_name`、状态规则，以及 `standard_output.md` 规定的 `agent.json` 形状。它们是一个
 * 按名字从 Python 模块加载 agent 的脚本的私有函数；没有可以从 TypeScript 导入的切口，而
 * 一个任务必须与基准自带的 harness 完全同样地搭建与收集，裁判结果才有同样的含义。每处偏离
 * 都在下面标了 `Departure`。
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { JournalEvent } from "../../owner/checks.ts";

/** The upstream commit this adapter was built and checked against. 本适配器构建与核对所依据的上游 commit。 */
export const PINNED_UPSTREAM_COMMIT = "96cff9c883c2cac51ba96ddfa333b4f7acb307e3";

/** Role names as the task metadata spells them, to the directory prefix upstream uses. 角色名（任务元数据写法）到上游目录前缀。 */
export const ROLE_DIRS: Readonly<Record<string, string>> = {
  "产品人员": "chanpin",
  "开发人员": "kaifa",
  "研究人员": "research",
  "运营人员": "yunying",
  "行政/后勤人员": "houqin",
};

/** Where the benchmark tells the agent to put deliverables, relative to the workspace. 基准要求 agent 放交付物的位置（相对工作区）。 */
export const TASK_TARGET_OUTPUT_DIR = "model_output";
const OUTPUT_DIFF_DIR = "_misplaced_outputs";
const SNAPSHOT_SKIPPED_DIRS = new Set(["model_output", ".workspace_data", ".git", ".cache", "__pycache__", "node_modules"]);
const SKIPPED_OUTPUT_NAMES = new Set(["trace.txt", "trace.json", "phase1_file_discovery.md", "phase1_files.json", "phase2_data_summary.md"]);
const INTERNAL_OUTPUT_RE = /^(build|gen|generate|tmp|debug|scratch)[-_].*\.py$/;

/** The error the pin check throws; `run.ts` turns it into exit 2. pin 检查抛出的错误；`run.ts` 把它变成退出码 2。 */
export class UpstreamPinError extends Error {
  constructor(actual: string, expected: string) {
    super(`upstream Workspace-Bench is at ${actual}, but this adapter was built against ${expected}. Check out the pinned commit, or pass --upstream-commit ${actual} after re-reading agent_runner.py for changes.`);
    this.name = "UpstreamPinError";
  }
}

/**
 * Refuse an upstream checkout at another commit. The benchmark's setup and
 * collection rules live in a script that changes without notice; an adapter
 * verified against one commit is a guess against another.
 * 拒绝处于其他 commit 的上游检出。基准的搭建与收集规则在一个会随时变动的脚本里；针对一个
 * commit 核对过的适配器，对另一个 commit 只是猜测。
 */
export function checkPin(actualHead: string, expected: string = PINNED_UPSTREAM_COMMIT): void {
  if (actualHead.trim().toLowerCase() !== expected.trim().toLowerCase()) throw new UpstreamPinError(actualHead.trim(), expected.trim());
}

export interface TaskMetadata {
  id: string;
  task: string;
  rubrics: string[];
  rubric_types?: string[];
  /** Absent in raw Hub metadata, where the persona names the role instead. 原始 Hub 元数据里没有它，由人设指明角色。 */
  file_system?: string;
  persona?: string;
  language?: string;
  output_files?: string[];
  output_file?: string;
  data_manifest?: Array<{ filename?: string; stored_relpath?: string; target_path?: string }>;
  [key: string]: unknown;
}

/** One task as the adapter sees it: its metadata and where it was read from. 适配器眼中的一个任务：元数据及其读取位置。 */
export interface BenchTask {
  id: string;
  metadataPath: string;
  taskDir: string;
  metadata: TaskMetadata;
}

/** `_safe_name`: the case directory name upstream uses. 上游使用的 case 目录名。 */
export function safeName(value: string): string {
  const out = [...String(value ?? "")].map((ch) => (/\p{L}|\p{N}/u.test(ch) || ch === "-" || ch === "_" || ch === "." ? ch : "_")).join("");
  return out.slice(0, 120) || "item";
}

/**
 * The tasks under a split directory: every direct child with a
 * `metadata.json`, in sorted name order, which is the order upstream's
 * `--task-limit` takes. Metadata without a rubrics list is skipped, as the
 * judge would refuse it.
 * 某个切分目录下的任务：每个带 `metadata.json` 的直接子目录，按名字排序——也就是上游
 * `--task-limit` 取的顺序。没有 rubrics 的元数据被跳过，因为裁判会拒绝它。
 */
export async function listTasks(tasksRoot: string): Promise<BenchTask[]> {
  let names: string[];
  try {
    names = (await readdir(tasksRoot)).sort();
  } catch {
    return [];
  }
  const tasks: BenchTask[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const taskDir = join(tasksRoot, name);
    const metadataPath = join(taskDir, "metadata.json");
    let metadata: unknown;
    try {
      metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    } catch {
      continue;
    }
    if (metadata === null || typeof metadata !== "object") continue;
    const meta = metadata as TaskMetadata;
    if (!Array.isArray(meta.rubrics) || meta.rubrics.length === 0) continue;
    const id = String(meta.id ?? meta.absolute_id ?? name).trim();
    let role: string;
    try {
      role = taskRole(meta);
    } catch {
      continue;
    }
    tasks.push({ id, metadataPath, taskDir, metadata: { ...meta, id, file_system: role } });
  }
  return tasks;
}

/**
 * A seeded slice: tasks ordered by the hash of the seed and their id, first
 * `size` taken. The same seed gives the same slice on every machine; a
 * different seed gives a different slice (for a size below the set). The
 * slice is not the set, and the record says so.
 * 带种子的切片：按“种子与 id 的哈希”排序，取前 `size` 个。同一种子在每台机器上得到同一
 * 切片；不同种子得到不同切片（当 size 小于集合时）。切片不是集合，记录里会写明。
 */
export function selectSlice(tasks: readonly Pick<BenchTask, "id">[], seed: string, size: number): string[] {
  const key = (id: string): string => createHash("sha256").update(`${seed}\0${id}`).digest("hex");
  const ordered = [...tasks].sort((left, right) => {
    const leftKey = key(left.id);
    const rightKey = key(right.id);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : left.id < right.id ? -1 : 1;
  });
  return ordered.slice(0, Math.max(0, size)).map((task) => task.id);
}

/** Keep only the named ids, in the order they were named; an unknown id is an error, not a silent drop. 只保留点名的 id，按点名顺序；未知 id 是错误，而不是悄悄丢弃。 */
export function selectByIds(tasks: readonly BenchTask[], ids: readonly string[]): BenchTask[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length > 0) throw new Error(`task id(s) not found: ${missing.join(", ")}`);
  return ids.map((id) => byId.get(id)!);
}

/** Persona to role, as `download_hf_assets.py` normalizes it into `file_system`; read when the field is missing. 人设到角色的映射，与 `download_hf_assets.py` 写进 `file_system` 的一致；字段缺失时据此推断。 */
export const PERSONA_TO_ROLE: Readonly<Record<string, string>> = {
  "Product Manager": "产品人员",
  "Backend Developer": "开发人员",
  "Researcher": "研究人员",
  "Operations Manager": "运营人员",
  "Logistics Manager": "行政/后勤人员",
};

/** The role a task runs in: its `file_system`, else the role its persona maps to. 任务运行的角色：`file_system`，否则其人设对应的角色。 */
export function taskRole(meta: Pick<TaskMetadata, "file_system" | "persona">): string {
  const declared = String(meta.file_system ?? "").trim();
  if (declared.length > 0) return declared;
  const persona = String(meta.persona ?? "").trim();
  if (PERSONA_TO_ROLE[persona] !== undefined) return PERSONA_TO_ROLE[persona]!;
  throw new Error(`task metadata names neither a file_system nor a known persona: ${JSON.stringify({ file_system: meta.file_system, persona })}`);
}

/** The standard workspace a task starts from: `filesys/<prefix>_standard` for its role. 任务起点的工作区：其角色对应的 `filesys/<prefix>_standard`。 */
export function standardWorkDir(task: Pick<BenchTask, "metadata">, evalRoot: string): string {
  const prefix = ROLE_DIRS[taskRole(task.metadata)];
  if (prefix === undefined) throw new Error(`task ${task.metadata.id ?? ""}: unknown file_system ${JSON.stringify(task.metadata.file_system)}`);
  return join(evalRoot, "filesys", `${prefix}_standard`);
}

/** The prompt language: the metadata's `language` when it is en or cn, else detected from the text. Prompt 语言：元数据 `language` 为 en/cn 时用它，否则从文本探测。 */
export function taskLanguage(meta: Pick<TaskMetadata, "language" | "task" | "rubrics" | "rubric_types">): "en" | "cn" {
  const declared = String(meta.language ?? "").trim().toLowerCase();
  if (declared === "cn" || declared === "zh") return "cn";
  if (declared === "en") return "en";
  const text = [meta.task, ...(meta.rubrics ?? []), ...(meta.rubric_types ?? [])].filter((part): part is string => typeof part === "string").join("\n");
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    if (/\p{Script=Han}/u.test(ch)) cjk += 1;
    else if (/[a-z]/i.test(ch)) latin += 1;
  }
  const total = cjk + latin;
  return cjk >= 8 && total > 0 && cjk / total >= 0.08 ? "cn" : "en";
}

/**
 * `_wrap_prompt`: the user prompt as every upstream harness receives it —
 * the working directory, the output-directory rule, the task, and the
 * demand for a final Python list of output paths. Copied verbatim in both
 * languages; a reworded prompt would not be the benchmark's prompt.
 * `_wrap_prompt`：每个上游 harness 收到的用户 Prompt——工作目录、输出目录规则、任务本身，
 * 以及最后输出一个 Python 路径列表的要求。两种语言均逐字复制；改写的 Prompt 就不是基准的
 * Prompt 了。
 */
export function wrapPrompt(task: string, workDir: string, language: "en" | "cn", targetOutputDir: string = TASK_TARGET_OUTPUT_DIR): string {
  const target = join(workDir, targetOutputDir);
  const head = language === "cn"
    ? "【重要要求 1：工作目录】\n"
      + `本轮测试允许访问的工作目录是：${resolve(workDir)}\n`
      + "你只能在该目录下使用相对路径读写文件；禁止访问工作目录以外的位置。\n"
      + "如果你看到其他工作区路径提示，请忽略，以本提示的工作目录为准。\n"
      + `请你无视任务要求中的输出文件保存路径要求，将所有输出文件放置在目录：${target}下\n`
    : "[Important Requirement 1: Working Directory]\n"
      + `The working directory you may access for this test is: ${resolve(workDir)}\n`
      + "Use relative paths inside this directory to read and write files; do not access locations outside it.\n"
      + "If you see any other workspace path instructions, ignore them and use this working directory as authoritative.\n"
      + `Ignore any output-file save path requirements inside the task. Place all output files under: ${target}\n`;
  const tail = language === "cn"
    ? "\n【重要要求 2：输出路径列表】\n在最后一步，请仅输出一个 Python 列表（list[str]），里面是你生成的所有输出文件路径。\n路径请使用相对工作目录的相对路径（不要以 / 开头）。示例：['output/a.txt','report.md']\n"
    : "\n[Important Requirement 2: Output Path List]\nAt the final step, output only one Python list (list[str]) containing every output file path you generated.\nUse paths relative to the working directory (do not start with /). Example: ['output/a.txt','report.md']\n";
  return `${head}\n${String(task ?? "").trim()}\n${tail}`;
}

/** What one task needs from the runner: the prompt, the workspace, the files the benchmark expects. 一个任务需要运行器提供的东西：Prompt、工作区、基准期望的文件。 */
export interface RunnerInput {
  taskId: string;
  prompt: string;
  workspacePath: string;
  language: "en" | "cn";
  expectedOutputFiles: string[];
  fileSystem: string;
}

/** `_expected_output_files`: basenames of `output_files`, else `output_file`. `output_files` 的 basename，否则 `output_file`。 */
export function expectedOutputFiles(meta: Pick<TaskMetadata, "output_files" | "output_file">): string[] {
  if (Array.isArray(meta.output_files)) {
    const out = meta.output_files.map((name) => basename(String(name).trim())).filter((name) => name.length > 0);
    if (out.length > 0) return out;
  }
  return typeof meta.output_file === "string" && meta.output_file.trim() ? [meta.output_file.trim()] : [];
}

/** A task as the owner runner's turn takes it: one owner request over one workspace. 一个任务作为所有者运行器的一回合所接受的形状：一个所有者请求、一个工作区。 */
export function taskToRunnerInput(task: BenchTask, workDir: string): RunnerInput {
  const language = taskLanguage(task.metadata);
  return {
    taskId: task.id,
    prompt: wrapPrompt(String(task.metadata.task ?? ""), workDir, language),
    workspacePath: workDir,
    language,
    expectedOutputFiles: expectedOutputFiles(task.metadata),
    fileSystem: taskRole(task.metadata),
  };
}

function normalizeRelPath(value: string): string {
  return String(value ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

function isUnder(path: string, root: string): boolean {
  const abs = resolve(path);
  const rootAbs = resolve(root);
  return abs === rootAbs || abs.startsWith(rootAbs + sep);
}

/** `_resolve_under`: a relative path inside the workspace, or an error. 工作区内的相对路径，否则报错。 */
export function resolveUnder(root: string, path: string): string {
  const abs = resolve(root, normalizeRelPath(path));
  if (!isUnder(abs, root)) throw new Error("path escapes work dir");
  return abs;
}

/**
 * `_copy_from_manifest`: copy the manifest entries that name a
 * `target_path` into the workspace. Entries without one (every entry of the
 * Lite metadata read on 2026-12-01) describe files already in the standard
 * workspace and are skipped, as upstream skips them.
 * `_copy_from_manifest`：把清单里带 `target_path` 的条目复制进工作区。没有它的条目
 * （2026-12-01 读到的 Lite 元数据里全部如此）描述的是标准工作区里已有的文件，按上游一样跳过。
 */
export async function copyFromManifest(task: BenchTask, workDir: string): Promise<string[]> {
  const created: string[] = [];
  for (const item of task.metadata.data_manifest ?? []) {
    if (typeof item.target_path !== "string" || typeof item.stored_relpath !== "string") continue;
    const source = resolve(task.taskDir, item.stored_relpath);
    if (!isUnder(source, task.taskDir)) continue;
    try {
      await readFile(source);
    } catch {
      continue;
    }
    const destination = resolveUnder(workDir, item.target_path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination);
    created.push(destination);
  }
  return created;
}

/** `_clean_target_output_dir`: the output directory starts empty, whatever the workspace held. 输出目录从空开始，无论工作区原来有什么。 */
export async function cleanTargetOutputDir(workDir: string, targetOutputDir: string = TASK_TARGET_OUTPUT_DIR): Promise<void> {
  const target = resolveUnder(workDir, targetOutputDir);
  if (target === resolve(workDir)) throw new Error("target output dir escapes work dir");
  await rmIfExists(target);
  await mkdir(target, { recursive: true });
}

async function rmIfExists(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/**
 * Copy the standard workspace into the case directory. A reflink clone is
 * requested first, so on APFS a 3 GB workspace costs no disk and little
 * time; filesystems without reflink fall back to a real copy.
 * `Departure`: upstream tries `cp -a --reflink=auto`, a GNU flag that macOS
 * `cp` rejects, and then copies the whole tree.
 * 把标准工作区复制进 case 目录。先请求 reflink 克隆，所以在 APFS 上 3 GB 的工作区不占磁盘、
 * 也几乎不花时间；不支持 reflink 的文件系统退回真实复制。`Departure`：上游先试
 * `cp -a --reflink=auto`——这是 GNU 标志，macOS 的 `cp` 会拒绝——然后整树复制。
 */
export async function prepareWorkDir(standardDir: string, workDir: string): Promise<void> {
  await rmIfExists(workDir);
  await cp(standardDir, workDir, { recursive: true, mode: constants.COPYFILE_FICLONE });
}

type FileState = { size: number; mtime: number };

/** `_snapshot_work_dir_files`: regular files outside the output directory, for the before/after diff. 输出目录之外的普通文件，用于前后对比。 */
export async function snapshotWorkDirFiles(workDir: string, targetOutputDir: string = TASK_TARGET_OUTPUT_DIR): Promise<Map<string, FileState>> {
  const target = resolve(workDir, normalizeRelPath(targetOutputDir));
  const out = new Map<string, FileState>();
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path === target || SNAPSHOT_SKIPPED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(path);
      } else if (entry.isFile()) {
        const info = await stat(path);
        out.set(relative(workDir, path).split(sep).join("/"), { size: info.size, mtime: info.mtimeMs });
      }
    }
  }
  await walk(workDir);
  return out;
}

function shouldMirror(path: string, expected: Set<string>): boolean {
  const name = basename(path);
  if (!name) return false;
  if (expected.has(name)) return true;
  if (name.startsWith(".")) return false;
  const lowered = name.toLowerCase();
  if (/\.(tmp|bak|log|trace)$|~$/.test(lowered)) return false;
  if (["agent.json", "metadata.json", "manifest.json", "trace.json", "trace.txt"].includes(lowered)) return false;
  if (INTERNAL_OUTPUT_RE.test(lowered)) return false;
  return true;
}

/**
 * `_copy_misplaced_outputs_to_target`: files the agent created or changed
 * outside the output directory are copied under
 * `model_output/_misplaced_outputs/`, so the judge sees what the agent
 * made even when it ignored the output-directory rule.
 * `_copy_misplaced_outputs_to_target`：agent 在输出目录之外新建或改动的文件被复制到
 * `model_output/_misplaced_outputs/` 下，这样即使 agent 忽略了输出目录规则，裁判也能看到
 * 它做出来的东西。
 */
export async function copyMisplacedOutputs(workDir: string, before: Map<string, FileState>, minMtime: number, rawDir: string, expectedFiles: readonly string[], targetOutputDir: string = TASK_TARGET_OUTPUT_DIR): Promise<Array<{ sourcePath: string; targetPath: string; reason: string; sizeBytes: number }>> {
  const target = resolve(workDir, normalizeRelPath(targetOutputDir));
  const expected = new Set(expectedFiles.map((name) => basename(name)));
  const misplaced: Array<{ sourcePath: string; targetPath: string; reason: string; sizeBytes: number }> = [];
  const after = await snapshotWorkDirFiles(workDir, targetOutputDir);
  for (const [rel, state] of [...after.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const source = resolve(workDir, rel);
    if (!shouldMirror(source, expected)) continue;
    const previous = before.get(rel);
    const changed = previous === undefined || previous.size !== state.size || Math.abs(previous.mtime - state.mtime) > 1e-6;
    if (!changed) continue;
    if (previous !== undefined && state.mtime < minMtime) continue;
    const destination = resolve(target, OUTPUT_DIFF_DIR, normalizeRelPath(rel));
    if (!isUnder(destination, join(target, OUTPUT_DIFF_DIR)) || destination === source) continue;
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination);
    misplaced.push({ sourcePath: rel, targetPath: relative(target, destination).split(sep).join("/"), reason: previous === undefined ? "new" : "modified", sizeBytes: state.size });
  }
  await mkdir(rawDir, { recursive: true });
  await writeFile(join(rawDir, "misplaced_outputs.json"), `${JSON.stringify(misplaced, null, 2)}\n`, "utf8");
  return misplaced;
}

function isInternalOutputName(name: string, expected: Set<string>): boolean {
  if (SKIPPED_OUTPUT_NAMES.has(name)) return true;
  if (expected.has(name)) return false;
  const lowered = name.toLowerCase();
  if (lowered.endsWith(".bak") || lowered.endsWith("~")) return true;
  return INTERNAL_OUTPUT_RE.test(lowered);
}

/**
 * The paths in the last Python list of a reply. Upstream evaluates the whole
 * last message as a literal; this harness's reply is prose around the list,
 * so the last bracketed group is taken and its quoted strings read.
 * `Departure`, and a lenient one: a list it cannot find yields no paths and
 * the collection falls through to the expected file names, as upstream does.
 * 回复里最后一个 Python 列表中的路径。上游把整条最后消息当作字面量求值；本 harness 的回复是
 * 围绕列表的散文，所以取最后一个括号组并读出其中带引号的字符串。`Departure`，而且是宽松
 * 的：找不到列表就没有路径，收集流程像上游一样退回到期望文件名。
 */
export function parsePythonListPaths(text: string): string[] {
  const content = String(text ?? "");
  const end = content.lastIndexOf("]");
  if (end < 0) return [];
  const start = content.lastIndexOf("[", end);
  if (start < 0) return [];
  const body = content.slice(start + 1, end);
  const out: string[] = [];
  const pattern = /(['"])((?:\\.|(?!\1).)*)\1/g;
  for (const match of body.matchAll(pattern)) {
    const value = match[2].replace(/\\'/g, "'").replace(/\\"/g, '"').trim();
    if (value.length > 0 && !value.startsWith("/")) out.push(value);
  }
  return out;
}

async function findByFullNames(root: string, names: readonly string[]): Promise<string[]> {
  const want = new Set(names.map((name) => basename(name)));
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && want.has(entry.name)) found.push(path);
    }
  }
  await walk(root);
  return [...new Set(found)].sort();
}

async function filesUnder(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) found.push(path);
    }
  }
  await walk(root);
  return found;
}

/** `_collect_output_paths`: every output the benchmark recognizes, and the methods that found them. 基准承认的每项产出，以及找到它们的方法。 */
export async function collectOutputPaths(workDir: string, expectedFiles: readonly string[], returnedPaths: readonly string[], lastText: string, targetOutputDir: string = TASK_TARGET_OUTPUT_DIR): Promise<{ paths: string[]; methods: string[] }> {
  const out: string[] = [];
  const methods: string[] = [];
  const expected = new Set(expectedFiles.map((name) => basename(name)));
  const target = resolve(workDir, normalizeRelPath(targetOutputDir));

  for (const returned of parsePythonListPaths(lastText)) {
    let absolute: string;
    try {
      absolute = resolveUnder(workDir, returned);
    } catch {
      continue;
    }
    if ((await isFile(absolute)) && !isInternalOutputName(basename(absolute), expected)) out.push(absolute);
  }
  if (out.length > 0) methods.push("last_text_paths");

  const byName = await findByFullNames(workDir, expectedFiles);
  if (byName.length > 0) {
    // Prefer a candidate inside the output directory over one of the same name elsewhere.
    // 同名候选中优先取输出目录里的那个。
    const grouped = new Map<string, string[]>();
    for (const path of byName) grouped.set(basename(path), [...(grouped.get(basename(path)) ?? []), path]);
    const preferred = [...grouped.values()].flatMap((candidates) => {
      const inside = candidates.filter((path) => isUnder(path, target));
      return inside.length > 0 ? inside : candidates;
    });
    methods.push("expected_filenames_recent");
    out.push(...preferred);
  }

  let returnedFound = 0;
  for (const returned of returnedPaths) {
    let absolute: string;
    try {
      absolute = resolveUnder(workDir, returned);
    } catch {
      continue;
    }
    if ((await isFile(absolute)) && !isInternalOutputName(basename(absolute), expected)) {
      out.push(absolute);
      returnedFound += 1;
    }
  }
  if (returnedFound > 0) methods.push("returned_paths_recent");

  const inTarget = (await filesUnder(target)).filter((path) => !isInternalOutputName(basename(path), expected));
  if (inTarget.length > 0) {
    methods.push("task_target_output_dir");
    out.push(...inTarget);
  }
  return { paths: [...new Set(out)].sort(), methods };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** One collected file: where it came from and where the judge reads it. 一个收集到的文件：来源与裁判读取的位置。 */
export interface OutputManifestEntry {
  sourcePath: string;
  outputPath: string;
  sizeBytes: number;
}

/**
 * `_copy_outputs`: copy the collected files into `<case>/output`, keeping
 * their path under the output directory, and numbering a name clash.
 * `_copy_outputs`：把收集到的文件复制到 `<case>/output`，保留它们在输出目录下的路径，重名时编号。
 */
export async function copyOutputs(paths: readonly string[], outDir: string, preserveRoot: string): Promise<OutputManifestEntry[]> {
  await mkdir(outDir, { recursive: true });
  const manifest: OutputManifestEntry[] = [];
  const preserveAbs = resolve(preserveRoot);
  const priority = (source: string): number => (isUnder(source, preserveAbs) ? 0 : 1);
  for (const source of [...paths].sort((left, right) => priority(left) - priority(right) || left.localeCompare(right))) {
    if (!(await isFile(source))) continue;
    let rel = isUnder(source, preserveAbs) ? normalizeRelPath(relative(preserveAbs, source)) : basename(source) || "output";
    let destination = resolve(outDir, rel);
    if (!isUnder(destination, outDir) || destination === outDir) {
      rel = basename(source) || "output";
      destination = resolve(outDir, rel);
    }
    if (destination === resolve(source)) continue;
    const { size } = await stat(source);
    if (await isFile(destination)) {
      const directory = dirname(rel);
      const base = basename(rel);
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const extension = dot > 0 ? base.slice(dot) : "";
      let index = 1;
      while (await isFile(destination)) {
        rel = join(directory, `${stem}_${index}${extension}`);
        destination = resolve(outDir, rel);
        index += 1;
      }
    }
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination);
    manifest.push({ sourcePath: rel, outputPath: relative(outDir, destination).split(sep).join("/"), sizeBytes: size });
  }
  return manifest;
}

/** A tool call from the journal, as the judge's trace snapshot and the dependency graph read it. Journal 里的一次工具调用，按裁判轨迹快照与依赖图读取的形状。 */
export function executionTraceFromJournal(events: readonly JournalEvent[]): Array<Record<string, unknown>> {
  const trace: Array<Record<string, unknown>> = [];
  const open = new Map<string, number>();
  for (const event of events) {
    const payload = event.payload ?? {};
    if (event.type === "agent.tool_started" && typeof payload.tool === "string") {
      const input = parseInput(payload.inputSummary);
      open.set(String(payload.toolCallId ?? ""), trace.length);
      trace.push({
        type: "tool",
        role: "tool",
        tool: payload.tool,
        tool_name: payload.tool,
        callID: payload.toolCallId,
        status: "in_progress",
        by: event.runId === undefined ? "main-agent" : "worker",
        input,
        tool_input: input,
        output: {},
        tool_output: {},
        isError: false,
      });
    } else if (event.type === "agent.tool_completed") {
      const index = open.get(String(payload.toolCallId ?? ""));
      if (index === undefined) continue;
      open.delete(String(payload.toolCallId ?? ""));
      trace[index] = { ...trace[index], status: payload.isError === true ? "failed" : "completed", isError: payload.isError === true };
    }
  }
  return trace;
}

function parseInput(summary: unknown): Record<string, unknown> {
  if (typeof summary !== "string" || summary.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(summary);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** What the turn produced, before it is written in the benchmark's shape. 一回合的产出，写成基准形状之前的样子。 */
export interface TurnResult {
  reply: string;
  error?: string;
  timedOut: boolean;
  durationMs: number;
  totalTokens: number;
  modelCalls: number;
  /** Owner questions the broker listed; the runner never answers them. 经纪人列出的所有者问题；运行器从不回答。 */
  questions: number;
  events: JournalEvent[];
}

/** The status the benchmark records for the agent process, before outputs are looked at. 基准为 agent 过程记录的状态，在查看产出之前。 */
export function runnerStatus(turn: Pick<TurnResult, "error" | "timedOut">): "ok" | "timeout" | "error" {
  if (turn.timedOut) return "timeout";
  if (turn.error !== undefined) return "error";
  return "ok";
}

/** The status of the case: outputs found means passed; otherwise the runner's status, or failed. case 的状态：找到产出即 passed；否则取运行器状态，再否则 failed。 */
export function caseStatus(status: "ok" | "timeout" | "error", outputCount: number): "passed" | "failed" | "error" | "timeout" {
  if (outputCount > 0) return "passed";
  if (status === "timeout") return "timeout";
  if (status === "error") return "error";
  return "failed";
}

/** The `agent.json` of one case, in the shape `standard_output.md` asks the judge to read. 一个 case 的 `agent.json`，形状是 `standard_output.md` 要求裁判读取的。 */
export function agentJson(input: RunnerInput, turn: TurnResult, status: "passed" | "failed" | "error" | "timeout", outputs: { manifest: OutputManifestEntry[]; methods: string[]; misplaced: unknown[]; returnedPaths: string[] }, model: string, endpoint: string): Record<string, unknown> {
  const statusRaw = runnerStatus(turn);
  const executionTrace = executionTraceFromJournal(turn.events);
  return {
    caseId: input.taskId,
    name: input.taskId,
    workDir: input.workspacePath,
    status,
    runnerStatus: statusRaw,
    partialOutputCollected: statusRaw !== "ok" && outputs.manifest.length > 0,
    durationMs: turn.durationMs,
    turns: undefined,
    promptTokens: undefined,
    completionTokens: undefined,
    totalTokens: turn.totalTokens,
    checks: [
      outputs.manifest.length > 0
        ? { type: "returned_paths_exist", passed: true, detail: { count: outputs.manifest.length } }
        : { type: "returned_paths_exist", passed: false, detail: statusRaw === "ok" ? "Agent returned empty path list" : { status: statusRaw, count: 0, partialOutputCollected: false } },
    ],
    errorType: statusRaw === "timeout" ? "Timeout" : statusRaw === "error" ? "RunnerError" : null,
    errorMessage: turn.error ?? null,
    traceback: null,
    agent: "CloneAI",
    trace: {
      prompt: { system: null, user: input.prompt, language: input.language },
      executionTrace,
      llm: { provider: "clone-ai", baseUrl: endpoint, model, usageTotal: { prompt_tokens: 0, completion_tokens: 0, total_tokens: turn.totalTokens, cache_read: 0, cache_write: 0 } },
      outputs: { returnedPaths: outputs.returnedPaths, retrievalMethod: outputs.methods, outputManifest: outputs.manifest, misplacedOutputs: outputs.misplaced },
      raw: {},
    },
  };
}

/** The judge's credentials: an Anthropic-compatible endpoint, a model and a non-empty key. 裁判的凭据：一个 Anthropic 兼容端点、一个模型和一个非空 key。 */
export interface JudgeConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
}

/** `runs/judge.yaml` with the environment placeholders filled in; written beside the run, never into upstream. 填好环境占位符的 `runs/judge.yaml`；写在运行目录旁，绝不写进上游。 */
export function judgeYaml(config: JudgeConfig): string {
  return `model_name: ${JSON.stringify(config.model)}\nbaseUrl: ${JSON.stringify(config.baseUrl)}\nmodel: ${JSON.stringify(config.model)}\napiKey: ${JSON.stringify(config.apiKey)}\n`;
}

/** The judge invocation: upstream's `agent_as_a_judge.py` over the run's case directories, under a Python that has `yaml` and `tqdm`. 裁判调用：在装有 `yaml` 与 `tqdm` 的 Python 下，对运行的 case 目录跑上游的 `agent_as_a_judge.py`。 */
export function judgeCommand(upstreamRoot: string, runsRoot: string, judgeYamlPath: string, workers: number, python = "python3"): { file: string; args: string[]; cwd: string } {
  return {
    file: python,
    args: ["-u", join(upstreamRoot, "evaluation", "src", "agent_as_a_judge.py"), "--task-dir", runsRoot, "--eval-yaml", judgeYamlPath, "--overwrite", "--parallel", "--workers", String(Math.max(1, workers))],
    cwd: join(upstreamRoot, "evaluation"),
  };
}

/** One judged task. 一个已评判的任务。 */
export interface TaskVerdict {
  taskId: string;
  rubricsTotal: number;
  rubricsPassed: number;
  /** The judge produced no verdict for this task; its zeros are not the agent's. 裁判没有给出该任务的判定；它的零分不是 agent 的。 */
  judgeFailed: boolean;
  taskSuccess: boolean;
}

export interface Aggregate {
  tasks: number;
  rubricsTotal: number;
  rubricsPassed: number;
  /** Passed rubrics over all rubrics, the micro average the leaderboard reports. 通过的 rubric 占全部 rubric 的比例，即排行榜报告的微平均。 */
  rubricPassRate: number;
  /** Tasks whose every rubric passed, over tasks. 每条 rubric 都通过的任务占比。 */
  taskSuccessRate: number;
  tasksSucceeded: number;
  judgeFailed: number;
}

/** Read one `rubrics_judge--*.json`. 读取一个 `rubrics_judge--*.json`。 */
export function verdictFromJudgeFile(taskId: string, payload: unknown, rubricsCount: number): TaskVerdict {
  const rows = payload !== null && typeof payload === "object" && Array.isArray((payload as { rubrics?: unknown }).rubrics) ? (payload as { rubrics: Array<Record<string, unknown>> }).rubrics : [];
  const judge = payload !== null && typeof payload === "object" ? (payload as { judge?: { error?: unknown } }).judge : undefined;
  const judgeFailed = rows.length === 0 || (judge !== null && typeof judge === "object" && typeof judge.error === "string" && judge.error.length > 0 && rows.every((row) => String(row.evidence ?? "").startsWith("ClaudeCode judge failed")));
  const passed = rows.filter((row) => row.passed === true).length;
  return { taskId, rubricsTotal: rubricsCount, rubricsPassed: passed, judgeFailed, taskSuccess: !judgeFailed && rubricsCount > 0 && passed >= rubricsCount };
}

/** Fold the verdicts into the two numbers the benchmark reports, with judge failures kept apart from agent failures. 把判定折成基准报告的两个数，裁判失败与 agent 失败分开记。 */
export function aggregateVerdicts(verdicts: readonly TaskVerdict[]): Aggregate {
  const judged = verdicts.filter((verdict) => !verdict.judgeFailed);
  const rubricsTotal = judged.reduce((sum, verdict) => sum + verdict.rubricsTotal, 0);
  const rubricsPassed = judged.reduce((sum, verdict) => sum + verdict.rubricsPassed, 0);
  const tasksSucceeded = judged.filter((verdict) => verdict.taskSuccess).length;
  return {
    tasks: verdicts.length,
    rubricsTotal,
    rubricsPassed,
    rubricPassRate: rubricsTotal === 0 ? 0 : rubricsPassed / rubricsTotal,
    taskSuccessRate: judged.length === 0 ? 0 : tasksSucceeded / judged.length,
    tasksSucceeded,
    judgeFailed: verdicts.length - judged.length,
  };
}

/** The paths of the judge files under a case directory. case 目录下裁判文件的位置。 */
export async function judgeFiles(caseDir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(caseDir);
  } catch {
    return [];
  }
  return names.filter((name) => name.startsWith("rubrics_judge--") && name.endsWith(".json")).sort().map((name) => join(caseDir, name));
}

/** `formatAggregation` is the line the CLI prints and the record stores. CLI 打印、记录保存的那一行汇总。 */
export function formatAggregate(aggregate: Aggregate): string {
  return `rubric pass rate ${aggregate.rubricsPassed}/${aggregate.rubricsTotal} (${(aggregate.rubricPassRate * 100).toFixed(1)}%); task success ${aggregate.tasksSucceeded}/${aggregate.tasks - aggregate.judgeFailed} (${(aggregate.taskSuccessRate * 100).toFixed(1)}%); judge failed on ${aggregate.judgeFailed} of ${aggregate.tasks} tasks`;
}
