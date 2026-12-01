/**
 * The pure parts of the Workspace-Bench adapter against a tiny fake upstream
 * tree and a fake workspace: the pin check, task listing and the seeded
 * slice, the wrapped prompt, the per-task workspace, output collection, the
 * judge command and its environment, result mapping with judge failures kept
 * apart, and the token cap. No network, no model, no Docker.
 *
 * 用一个小型假上游树与假工作区测试 Workspace-Bench 适配器的纯函数部分：pin 检查、任务列举
 * 与带种子切片、包装后的 Prompt、每个任务的工作区、产出收集、裁判命令及其环境、把裁判失败
 * 单独分开的结果映射，以及 token 上限。无网络、无模型、无 Docker。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  JUDGE_IMAGE_NODE_MODULES,
  JUDGE_IMAGE_PYTHON_MODULES,
  JUDGE_IMAGE_TOOLS,
  JUDGE_PYTHON_REQUIRED,
  JUDGE_SKILLS,
  PINNED_UPSTREAM_COMMIT,
  aggregateVerdicts,
  caseStatus,
  checkPin,
  cleanTargetOutputDir,
  collectOutputPaths,
  collectVerdicts,
  copyFromManifest,
  copyMisplacedOutputs,
  copyOutputs,
  executionTraceFromJournal,
  expectedOutputFiles,
  judgeCommand,
  judgeEnvironmentMissing,
  judgeFiles,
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
  resolveUnder,
  runnerStatus,
  safeName,
  selectByIds,
  selectSlice,
  snapshotWorkDirFiles,
  standardWorkDir,
  taskToRunnerInput,
  taskLanguage,
  UpstreamPinError,
  verdictFromJudgeFile,
  type BenchTask,
} from "../benchmark/external/workspace-bench/adapter.ts";
import { capReached, reservedForNext, type CapState } from "../benchmark/owner/run.ts";
import type { JournalEvent } from "../benchmark/owner/checks.ts";

async function temporaryDirectory(t: { after: (fn: () => unknown) => void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-workspace-bench-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const EN_TASK = {
  id: "100",
  language: "en",
  persona: "Logistics Manager",
  file_system: "行政/后勤人员",
  task: "Integrate four files into one manual.",
  output_files: ["onsite_hosting_execution_manual.doc"],
  rubrics: ["Is the opening complete?", "Are transitions natural?"],
  rubric_types: ["Process Evaluation", "Outcome Evaluation"],
  data_manifest: [{ filename: "host_script_1.docx", stored_relpath: "data/abc_host_script_1.docx" }],
};

const CN_TASK = {
  id: "101",
  language: "cn",
  persona: "产品经理",
  file_system: "产品人员",
  task: "把四个文件整合成一份手册。",
  output_files: ["manual.docx"],
  rubrics: ["开头是否完整？", "衔接是否自然？"],
  data_manifest: [{ filename: "brief.docx", stored_relpath: "data/brief.docx", target_path: "项目/简报/brief.docx" }],
};

/**
 * A fake upstream tree in the layout the real checkout has after its
 * download and workdir scripts: `tasks_lite/<id>/metadata.json` with a
 * `data/` directory, and `filesys/<role>_standard/`.
 * 一个与真实检出在下载与工作区脚本跑完后同样布局的假上游树：
 * `tasks_lite/<id>/metadata.json` 带 `data/` 目录，以及 `filesys/<role>_standard/`。
 */
async function fakeUpstream(t: { after: (fn: () => unknown) => void }, extraTasks: Array<Record<string, unknown>> = []): Promise<{ root: string; evalRoot: string }> {
  const root = await temporaryDirectory(t);
  const evalRoot = join(root, "evaluation");
  const tasks = [EN_TASK, CN_TASK, ...extraTasks];
  for (const metadata of tasks) {
    const dir = join(evalRoot, "tasks_lite", String(metadata.id));
    await mkdir(join(dir, "data"), { recursive: true });
    await writeFile(join(dir, "metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    for (const item of (metadata.data_manifest as Array<{ stored_relpath: string }>) ?? []) await writeFile(join(dir, item.stored_relpath), "input bytes", "utf8");
  }
  // A directory without rubrics: the judge would refuse it, so the adapter skips it.
  // 一个没有 rubrics 的目录：裁判会拒绝它，所以适配器跳过它。
  await mkdir(join(evalRoot, "tasks_lite", "102"), { recursive: true });
  await writeFile(join(evalRoot, "tasks_lite", "102", "metadata.json"), JSON.stringify({ id: "102", task: "x" }), "utf8");
  for (const role of ["houqin", "chanpin"]) {
    const standard = join(evalRoot, "filesys", `${role}_standard`);
    await mkdir(join(standard, "资料"), { recursive: true });
    await writeFile(join(standard, "host_script_1.docx"), "script one", "utf8");
    await writeFile(join(standard, "资料", "notes.md"), "notes", "utf8");
    await mkdir(join(standard, "model_output"), { recursive: true });
    await writeFile(join(standard, "model_output", "leftover.txt"), "left over from a previous run", "utf8");
  }
  return { root, evalRoot };
}

test("the pin accepts the built-against commit and refuses another", () => {
  checkPin(PINNED_UPSTREAM_COMMIT);
  checkPin(`  ${PINNED_UPSTREAM_COMMIT.toUpperCase()}\n`);
  assert.throws(() => checkPin("1111111111111111111111111111111111111111"), (error: unknown) => error instanceof UpstreamPinError && error.message.includes("1111111111111111111111111111111111111111") && error.message.includes(PINNED_UPSTREAM_COMMIT));
  // The explicit override is what the flag passes, not a silent pass.
  // 显式覆盖正是标志传入的值，而不是悄悄放行。
  checkPin("1111111111111111111111111111111111111111", "1111111111111111111111111111111111111111");
  assert.notEqual(PINNED_UPSTREAM_COMMIT.length, 0);
  assert.equal(safeName("行政/后勤人员:a"), "行政_后勤人员_a");
});

test("tasks are listed in sorted order without the ones the judge would refuse, and a slice is the same twice and changes with the seed", async (t) => {
  const { evalRoot } = await fakeUpstream(t, [3, 4, 5, 6, 7, 8].map((n) => ({ id: String(100 + n), language: "en", file_system: "行政/后勤人员", task: `task ${n}`, output_files: ["out.md"], rubrics: ["r"] })));
  const tasks = await listTasks(join(evalRoot, "tasks_lite"));
  assert.deepEqual(tasks.map((task) => task.id), ["100", "101", "103", "104", "105", "106", "107", "108"]);
  assert.equal(tasks[0]!.metadataPath, join(evalRoot, "tasks_lite", "100", "metadata.json"));
  assert.deepEqual(await listTasks(join(evalRoot, "no_such_split")), []);
  const twice = [selectSlice(tasks, "pilot", 4), selectSlice([...tasks].reverse(), "pilot", 4)];
  assert.deepEqual(twice[0], twice[1]);
  assert.equal(twice[0]!.length, 4);
  assert.equal(new Set(twice[0]).size, 4);
  const other = selectSlice(tasks, "other", 4);
  assert.notDeepEqual(other, twice[0]);
  // A size at or above the set is the whole set, in hash order.
  // size 大于等于集合时就是整个集合，按哈希顺序。
  assert.deepEqual(selectSlice(tasks, "pilot", 99).sort(), tasks.map((task) => task.id).sort());
  assert.deepEqual(selectSlice(tasks, "pilot", 0), []);
  assert.throws(() => selectByIds(tasks, ["100", "999"]), /task id\(s\) not found: 999/);
  assert.deepEqual(selectByIds(tasks, ["101", "100"]).map((task) => task.id), ["101", "100"]);
  assert.equal(await readFile(tasks[0]!.taskDir + "/data/abc_host_script_1.docx", "utf8"), "input bytes");
});

test("a task becomes the runner's input with the benchmark's wrapped prompt", async (t) => {
  const { evalRoot } = await fakeUpstream(t);
  const tasks = await listTasks(join(evalRoot, "tasks_lite"));
  const workDir = "/tmp/ws-100";
  const input = taskToRunnerInput(tasks[0]!, workDir);
  assert.equal(input.taskId, "100");
  assert.equal(input.language, "en");
  assert.equal(input.workspacePath, workDir);
  assert.deepEqual(input.expectedOutputFiles, ["onsite_hosting_execution_manual.doc"]);
  assert.ok(input.prompt.includes(EN_TASK.task));
  assert.ok(input.prompt.startsWith("[Important Requirement 1: Working Directory]"));
  assert.ok(input.prompt.includes(join(workDir, "model_output")));
  assert.ok(input.prompt.trimEnd().endsWith("Example: ['output/a.txt','report.md']"));
  const chinese = taskToRunnerInput(tasks[1]!, workDir);
  assert.equal(chinese.language, "cn");
  assert.ok(chinese.prompt.startsWith("【重要要求 1：工作目录】"));
  assert.ok(chinese.prompt.includes(join(workDir, "model_output")));
  // Language is detected from the text when the metadata does not say.
  // 元数据没说时，从文本探测语言。
  assert.equal(taskLanguage({ task: "请把四个文件整合成一份完整的手册并统一格式", rubrics: [] }), "cn");
  assert.equal(taskLanguage({ task: "Merge the files.", rubrics: [] }), "en");
  assert.equal(taskLanguage({ language: "zh", task: "Merge.", rubrics: [] }), "cn");
  assert.deepEqual(expectedOutputFiles({ output_file: "report.md" }), ["report.md"]);
  assert.deepEqual(expectedOutputFiles({ output_files: ["a/b/c.xlsx"] }), ["c.xlsx"]);
  assert.deepEqual(expectedOutputFiles({}), []);
  assert.equal(standardWorkDir(tasks[0]!, evalRoot), join(evalRoot, "filesys", "houqin_standard"));
  assert.equal(standardWorkDir(tasks[1]!, evalRoot), join(evalRoot, "filesys", "chanpin_standard"));
  assert.throws(() => standardWorkDir({ metadata: { id: "x", file_system: "unknown", task: "", rubrics: [] } }, evalRoot), /unknown file_system/);
  // Raw Hub metadata names a persona but no file_system: the download script's mapping applies.
  // Hub 上的原始元数据只写人设、不写 file_system：套用下载脚本的映射。
  assert.equal(standardWorkDir({ metadata: { id: "y", persona: "Logistics Manager", task: "", rubrics: [] } }, evalRoot), join(evalRoot, "filesys", "houqin_standard"));
  assert.throws(() => standardWorkDir({ metadata: { id: "z", task: "", rubrics: [] } }, evalRoot), /neither a file_system nor a known persona/);
});

test("the task workspace is the standard tree with manifest entries copied in and the output directory emptied", async (t) => {
  const { evalRoot } = await fakeUpstream(t);
  const tasks = await listTasks(join(evalRoot, "tasks_lite"));
  const caseDir = join(await temporaryDirectory(t), "case");
  const workDir = join(caseDir, "workdir");
  await prepareWorkDir(standardWorkDir(tasks[1]!, evalRoot), workDir);
  assert.equal(await readFile(join(workDir, "资料", "notes.md"), "utf8"), "notes");
  await cleanTargetOutputDir(workDir);
  assert.deepEqual(await readdir(join(workDir, "model_output")), []);
  const created = await copyFromManifest(tasks[1]!, workDir);
  assert.deepEqual(created, [join(workDir, "项目", "简报", "brief.docx")]);
  assert.equal(await readFile(join(workDir, "项目", "简报", "brief.docx"), "utf8"), "input bytes");
  // An entry without target_path names a file the standard workspace already holds; upstream copies nothing.
  // 没有 target_path 的条目指的是标准工作区里已有的文件；上游不复制任何东西。
  const caseDir2 = join(await temporaryDirectory(t), "case");
  const workDir2 = join(caseDir2, "workdir");
  await prepareWorkDir(standardWorkDir(tasks[0]!, evalRoot), workDir2);
  await copyFromManifest(tasks[0]!, workDir2);
  assert.deepEqual(await readdir(workDir2).then((names) => names.sort()), ["host_script_1.docx", "model_output", "资料"].sort());
  // Preparing again replaces the tree: a second task never inherits the first one's edits.
  // 再次搭建会替换整棵树：第二个任务绝不继承第一个任务的修改。
  await writeFile(join(workDir2, "host_script_1.docx"), "edited", "utf8");
  await prepareWorkDir(standardWorkDir(tasks[0]!, evalRoot), workDir2);
  assert.equal(await readFile(join(workDir2, "host_script_1.docx"), "utf8"), "script one");
});

test("outputs are collected from the reply's list, the expected names and the output directory, and misplaced files are mirrored", async (t) => {
  const { evalRoot } = await fakeUpstream(t);
  const tasks = await listTasks(join(evalRoot, "tasks_lite"));
  const workDir = join(await temporaryDirectory(t), "workdir");
  await prepareWorkDir(standardWorkDir(tasks[0]!, evalRoot), workDir);
  await cleanTargetOutputDir(workDir);
  const before = await snapshotWorkDirFiles(workDir);
  assert.deepEqual([...before.keys()].sort(), ["host_script_1.docx", "资料/notes.md"]);
  const started = Date.now();
  await new Promise((done) => setTimeout(done, 15));
  // The agent obeyed: one deliverable in model_output, plus a stray build script the benchmark ignores.
  // agent 遵守了规则：model_output 里一份交付物，外加一个基准忽略的临时脚本。
  await mkdir(join(workDir, "model_output", "sub"), { recursive: true });
  await writeFile(join(workDir, "model_output", "sub", "appendix.md"), "appendix", "utf8");
  await writeFile(join(workDir, "model_output", "gen_build.py"), "print('x')", "utf8");
  // The agent also edited a workspace file outside model_output and left an expected-named file at the root.
  // agent 还改了 model_output 之外的一个工作区文件，并在根目录留了一个期望文件名的文件。
  await writeFile(join(workDir, "资料", "notes.md"), "notes, edited", "utf8");
  await writeFile(join(workDir, "onsite_hosting_execution_manual.doc"), "the manual", "utf8");
  const misplaced = await copyMisplacedOutputs(workDir, before, started / 1000 - 1, join(workDir, "..", "raw"), tasks[0]!.metadata.output_files ?? []);
  // Both are mirrored: the edited note as a change, the root-level manual because its name is an expected one.
  // 两者都被镜像：改过的笔记作为改动，根目录的手册因为它的名字是期望文件名。
  assert.deepEqual(misplaced.map((entry) => [entry.sourcePath, entry.reason]).sort(), [["onsite_hosting_execution_manual.doc", "new"], ["资料/notes.md", "modified"]]);
  const reply = "Here is what I produced.\n\n['model_output/sub/appendix.md', 'model_output/onsite_hosting_execution_manual.doc', '/etc/passwd', 'missing.md']";
  await writeFile(join(workDir, "model_output", "onsite_hosting_execution_manual.doc"), "the manual, in place", "utf8");
  const collected = await collectOutputPaths(workDir, tasks[0]!.metadata.output_files ?? [], [], reply);
  const relativePaths = collected.paths.map((path) => path.slice(workDir.length + 1)).sort();
  // The root-level copy is dropped by name in favour of the one in model_output, but its mirror under
  // _misplaced_outputs is collected, so the judge still sees a deliverable written in the wrong place.
  // 根目录那份因同名让位给 model_output 里的，但它在 _misplaced_outputs 下的镜像会被收集，
  // 所以裁判仍能看到一份放错位置的交付物。
  assert.deepEqual(relativePaths, ["model_output/_misplaced_outputs/onsite_hosting_execution_manual.doc", "model_output/_misplaced_outputs/资料/notes.md", "model_output/onsite_hosting_execution_manual.doc", "model_output/sub/appendix.md"]);
  assert.deepEqual(collected.methods, ["last_text_paths", "expected_filenames_recent", "task_target_output_dir"]);
  const manifest = await copyOutputs(collected.paths, join(workDir, "..", "output"), join(workDir, "model_output"));
  // Manifest paths are relative to the output directory, as upstream's preserve_root does.
  // 清单里的路径相对输出目录，与上游 preserve_root 的做法一致。
  assert.deepEqual(manifest.map((entry) => [entry.sourcePath, entry.outputPath, entry.sizeBytes]).sort(), [
    ["_misplaced_outputs/onsite_hosting_execution_manual.doc", "_misplaced_outputs/onsite_hosting_execution_manual.doc", 10],
    ["_misplaced_outputs/资料/notes.md", "_misplaced_outputs/资料/notes.md", 13],
    ["onsite_hosting_execution_manual.doc", "onsite_hosting_execution_manual.doc", Buffer.byteLength("the manual, in place")],
    ["sub/appendix.md", "sub/appendix.md", 8],
  ].sort());
  assert.equal(await readFile(join(workDir, "..", "output", "sub", "appendix.md"), "utf8"), "appendix");
  // The stray script is internal and never collected; the mirrored copy sits under _misplaced_outputs.
  // 临时脚本是内部文件，从不被收集；镜像副本位于 _misplaced_outputs 下。
  assert.equal(collected.paths.some((path) => path.endsWith("gen_build.py")), false);
  assert.ok((await stat(join(workDir, "model_output", "_misplaced_outputs", "资料", "notes.md"))).isFile());
  // Without a list in the reply, the expected names and the output directory still find the deliverable.
  // 回复里没有列表时，期望文件名与输出目录仍能找到交付物。
  const fallback = await collectOutputPaths(workDir, tasks[0]!.metadata.output_files ?? [], [], "Done.");
  assert.ok(fallback.paths.length > 0);
  assert.equal(fallback.methods.includes("last_text_paths"), false);
  // A path that escapes the workspace is refused, not resolved.
  // 逃出工作区的路径被拒绝，而不是被解析。
  assert.throws(() => resolveUnder(workDir, "../elsewhere.md"), /path escapes work dir/);
  assert.equal(resolveUnder(workDir, "/资料/notes.md"), join(workDir, "资料", "notes.md"));
});

test("the reply's last Python list is read, and nothing else is", () => {
  assert.deepEqual(parsePythonListPaths("I wrote ['a.txt', \"b/c.md\"] and then ['d.txt']"), ["d.txt"]);
  assert.deepEqual(parsePythonListPaths("['model_output/x.md', '/abs/y.md', '']"), ["model_output/x.md"]);
  assert.deepEqual(parsePythonListPaths("['it\\'s.md']"), ["it's.md"]);
  assert.deepEqual(parsePythonListPaths("no list here"), []);
  assert.deepEqual(parsePythonListPaths(""), []);
});

test("judge output maps to verdicts, and a judge failure is not the agent's zero", () => {
  const judgeFile = { rubrics: [{ index: 0, rubric: "a", passed: true, confidence: 0.9, evidence: "seen" }, { index: 1, rubric: "b", passed: false, confidence: 0.8, evidence: "missing" }], summary: { total: 2, passed: 1, failed: 1 }, judge: { error: null } };
  const verdict = verdictFromJudgeFile("100", judgeFile, 2);
  assert.deepEqual(verdict, { taskId: "100", rubricsTotal: 2, rubricsPassed: 1, judgeFailed: false, taskSuccess: false });
  const failedJudge = verdictFromJudgeFile("101", { rubrics: [{ index: 0, rubric: "a", passed: false, evidence: "ClaudeCode judge failed: HTTP 500" }], judge: { error: "HTTP 500" } }, 1);
  assert.equal(failedJudge.judgeFailed, true);
  assert.equal(failedJudge.taskSuccess, false);
  assert.equal(verdictFromJudgeFile("103", { rubrics: [] }, 1).judgeFailed, true);
  const aggregate = aggregateVerdicts([verdict, failedJudge, { taskId: "102", rubricsTotal: 3, rubricsPassed: 3, judgeFailed: false, taskSuccess: true }]);
  assert.deepEqual(aggregate, { tasks: 3, rubricsTotal: 5, rubricsPassed: 4, rubricPassRate: 0.8, taskSuccessRate: 0.5, tasksSucceeded: 1, judgeFailed: 1 });
  assert.deepEqual(aggregateVerdicts([]), { tasks: 0, rubricsTotal: 0, rubricsPassed: 0, rubricPassRate: 0, taskSuccessRate: 0, tasksSucceeded: 0, judgeFailed: 0 });
  const command = judgeCommand("/up", "/up/evaluation/out/CloneAI--m--run", "/out/judge.yaml", 3, { configDir: "/tmp/judge-claude-config" });
  assert.equal(command.file, "python3");
  assert.deepEqual(command.args, ["-u", "/up/evaluation/src/agent_as_a_judge.py", "--task-dir", "/up/evaluation/out/CloneAI--m--run", "--eval-yaml", "/out/judge.yaml", "--overwrite", "--parallel", "--workers", "3"]);
  assert.equal(command.cwd, "/up/evaluation");
  // The judge process is told where its Claude Code config is, which is the only way ClaudeCode.js finds the skills outside the image.
  // 裁判进程被告知它的 Claude Code 配置在哪，这是 ClaudeCode.js 在镜像之外找到技能的唯一途径。
  assert.deepEqual(command.env, { WORKSPACE_BENCH_CLAUDE_CONFIG_DIR: "/tmp/judge-claude-config" });
  assert.equal(judgeCommand("/up", "/run", "/out/judge.yaml", 0, { configDir: "/c", python: "/venv/bin/python" }).file, "/venv/bin/python");
  assert.equal(judgeCommand("/up", "/run", "/out/judge.yaml", 0, { configDir: "/c" }).args.at(-1), "1");
  assert.equal(judgeYaml({ model: "m", baseUrl: "http://127.0.0.1:3425", apiKey: "k" }), 'model_name: "m"\nbaseUrl: "http://127.0.0.1:3425"\nmodel: "m"\napiKey: "k"\n');
});

test("a judge model with a slash names a flat verdict file, and a verdict the judge put under a directory is still found", async (t) => {
  // Upstream builds the verdict path from model_name and its writer creates parent directories, so the
  // slash-free model_name is what keeps the verdict where judgeFiles looks; `model` keeps the real id.
  // 上游用 model_name 拼裁判文件路径，而它的写入函数会创建父目录，所以无斜杠的 model_name
  // 才能把判定留在 judgeFiles 找的地方；`model` 保留真实 id。
  const yaml = judgeYaml({ model: "deepseek/deepseek-v4.1-flash", baseUrl: "http://127.0.0.1:3425", apiKey: "k" });
  assert.equal(yaml, 'model_name: "deepseek_deepseek-v4.1-flash"\nbaseUrl: "http://127.0.0.1:3425"\nmodel: "deepseek/deepseek-v4.1-flash"\napiKey: "k"\n');
  assert.equal(yaml.includes("rubrics_judge--"), false);
  const runsRoot = await temporaryDirectory(t);
  const judged = { rubrics: EN_TASK.rubrics.map((_, index) => ({ index, rubric: EN_TASK.rubrics[index], passed: true, confidence: 0.9, evidence: "seen" })), judge: { error: null } };
  // The shape a judge yaml with the raw id produces: <case>/rubrics_judge--deepseek/deepseek-v4.1-flash.json.
  // 用原始 id 的裁判 yaml 会产出的形状：<case>/rubrics_judge--deepseek/deepseek-v4.1-flash.json。
  const nestedCase = join(runsRoot, "100");
  await mkdir(join(nestedCase, "output"), { recursive: true });
  await writeFile(join(nestedCase, "metadata.json"), JSON.stringify(EN_TASK), "utf8");
  const nested = join(nestedCase, "rubrics_judge--deepseek", "deepseek-v4.1-flash.json");
  await mkdir(dirname(nested), { recursive: true });
  await writeFile(nested, JSON.stringify(judged), "utf8");
  // Two levels deep, for an id with two slashes; and files that are not verdicts, which are ignored.
  // 两层深，对应带两个斜杠的 id；另外放几个不是判定的文件，它们应被忽略。
  await mkdir(join(nestedCase, "rubrics_judge--a", "b"), { recursive: true });
  await writeFile(join(nestedCase, "rubrics_judge--a", "b", "c.json"), JSON.stringify(judged), "utf8");
  await writeFile(join(nestedCase, "rubrics_judge--notes.txt"), "not json", "utf8");
  await mkdir(join(nestedCase, "dependency_graph--deepseek"), { recursive: true });
  await writeFile(join(nestedCase, "dependency_graph--deepseek", "deepseek-v4.1-flash.json"), "{}", "utf8");
  assert.deepEqual(await judgeFiles(nestedCase), [join(nestedCase, "rubrics_judge--a", "b", "c.json"), nested]);
  // The shape the adapter writes now: <case>/rubrics_judge--deepseek_deepseek-v4.1-flash.json.
  // 适配器现在写出的形状：<case>/rubrics_judge--deepseek_deepseek-v4.1-flash.json。
  const flatCase = join(runsRoot, "101");
  await mkdir(join(flatCase, "output"), { recursive: true });
  await writeFile(join(flatCase, "metadata.json"), JSON.stringify(CN_TASK), "utf8");
  const flat = join(flatCase, `rubrics_judge--${safeName("deepseek/deepseek-v4.1-flash")}.json`);
  await writeFile(flat, JSON.stringify(judged), "utf8");
  assert.deepEqual(await judgeFiles(flatCase), [flat]);
  // Both fold in as judged, not as judge failures: the slash never reaches the count.
  // 两者都作为已评判折算，而不是裁判失败：斜杠再也不会影响计数。
  const verdicts = await collectVerdicts(runsRoot);
  assert.deepEqual([...verdicts.keys()], ["100", "101"]);
  assert.equal(verdicts.get("100")!.judgeFailed, false);
  assert.equal(verdicts.get("101")!.judgeFailed, false);
  assert.equal(verdicts.get("101")!.taskSuccess, true);
  assert.deepEqual(aggregateVerdicts([...verdicts.values()]), { tasks: 2, rubricsTotal: 4, rubricsPassed: 4, rubricPassRate: 1, taskSuccessRate: 1, tasksSucceeded: 2, judgeFailed: 0 });
  assert.deepEqual(await judgeFiles(join(runsRoot, "no-such-case")), []);
});

test("a case without a verdict file is a judge failure with a reason, never a drop, and the count of tasks comes from the cases", async (t) => {
  const runsRoot = await temporaryDirectory(t);
  // 100 was judged; 101 ran but the judge returned without writing anything; 102 has no rubrics;
  // 103 has a verdict file that is not JSON; the rest of the entries are not cases.
  // 100 已评判；101 跑了但裁判没写任何东西就返回；102 没有 rubrics；103 的判定文件不是 JSON；其余条目不是 case。
  const judgedCase = join(runsRoot, "100");
  await mkdir(join(judgedCase, "output"), { recursive: true });
  await writeFile(join(judgedCase, "metadata.json"), JSON.stringify(EN_TASK), "utf8");
  await writeFile(join(judgedCase, "rubrics_judge--m.json"), JSON.stringify({ rubrics: [{ index: 0, passed: true, evidence: "seen" }, { index: 1, passed: false, evidence: "missing" }], judge: { error: null } }), "utf8");
  const silentCase = join(runsRoot, "101");
  await mkdir(join(silentCase, "output"), { recursive: true });
  await writeFile(join(silentCase, "metadata.json"), JSON.stringify(CN_TASK), "utf8");
  const noRubrics = join(runsRoot, "102");
  await mkdir(noRubrics, { recursive: true });
  await writeFile(join(noRubrics, "metadata.json"), JSON.stringify({ id: "102", task: "x" }), "utf8");
  const corrupt = join(runsRoot, "103");
  await mkdir(corrupt, { recursive: true });
  await writeFile(join(corrupt, "metadata.json"), JSON.stringify({ id: "103", task: "y", rubrics: ["r"] }), "utf8");
  await writeFile(join(corrupt, "rubrics_judge--m.json"), "{not json", "utf8");
  await writeFile(join(runsRoot, "agent_runner_report.json"), "{}", "utf8");
  await mkdir(join(runsRoot, "raw"), { recursive: true });
  const verdicts = await collectVerdicts(runsRoot);
  assert.deepEqual([...verdicts.keys()], ["100", "101", "102", "103"]);
  assert.equal(verdicts.get("100")!.judgeFailed, false);
  assert.deepEqual(verdicts.get("100"), { taskId: "100", rubricsTotal: 2, rubricsPassed: 1, judgeFailed: false, taskSuccess: false });
  const silent = verdicts.get("101")!;
  assert.equal(silent.judgeFailed, true);
  assert.equal(silent.rubricsTotal, 2);
  assert.match(silent.judgeFailureReason!, /no rubrics_judge--\*\.json under .*\/101$/);
  assert.match(verdicts.get("102")!.judgeFailureReason!, /no rubrics/);
  assert.match(verdicts.get("103")!.judgeFailureReason!, /verdict file unreadable/);
  // Before the fix the three were dropped and the run looked like one task, judged, exit 0.
  // 修复之前这三个会被丢弃，运行看起来像一个任务、已评判、退出码 0。
  assert.deepEqual(aggregateVerdicts([...verdicts.values()]), { tasks: 4, rubricsTotal: 2, rubricsPassed: 1, rubricPassRate: 0.5, taskSuccessRate: 0, tasksSucceeded: 0, judgeFailed: 3 });
  assert.deepEqual(await collectVerdicts(join(runsRoot, "no-such-root")), new Map());
});

test("the judge's Claude config is built from the pinned checkout's office skills, and the host is probed against the image's lists", async (t) => {
  const { root } = await fakeUpstream(t);
  // skills/office holds seven skills; the image gives Claude Code four of them.
  // skills/office 有七个技能；镜像给 Claude Code 其中四个。
  for (const skill of ["docx", "pdf", "pdfs", "pptx", "slides", "spreadsheets", "xlsx"]) {
    await mkdir(join(root, "evaluation", "skills", "office", skill), { recursive: true });
    await writeFile(join(root, "evaluation", "skills", "office", skill, "SKILL.md"), `---\nname: ${skill}\n---\n`, "utf8");
  }
  const configDir = join(await temporaryDirectory(t), "claude-config");
  assert.deepEqual(await prepareJudgeConfig(root, configDir), ["docx", "pdf", "pptx", "xlsx"]);
  assert.deepEqual((await readdir(join(configDir, "skills"))).sort(), ["docx", "pdf", "pptx", "xlsx"]);
  assert.equal(await readFile(join(configDir, "skills", "docx", "SKILL.md"), "utf8"), "---\nname: docx\n---\n");
  assert.deepEqual(await judgeSkillsPresent(configDir), ["docx", "pdf", "pptx", "xlsx"]);
  assert.deepEqual(await judgeSkillsPresent(join(configDir, "empty")), []);
  // Preparing again over a directory that holds an edited copy replaces it, as the image's cp -a would.
  // 在一个已有被改过副本的目录上再次搭建会替换它，与镜像的 cp -a 一样。
  await writeFile(join(configDir, "skills", "docx", "SKILL.md"), "edited", "utf8");
  await prepareJudgeConfig(root, configDir);
  assert.equal(await readFile(join(configDir, "skills", "docx", "SKILL.md"), "utf8"), "---\nname: docx\n---\n");
  // A checkout without one of the skills is refused before any judge token is spent.
  // 缺一个技能的检出会被拒绝，发生在花任何裁判 token 之前。
  await rm(join(root, "evaluation", "skills", "office", "xlsx"), { recursive: true });
  await assert.rejects(prepareJudgeConfig(root, configDir), /ENOENT/);
  // Executables: a regular file with an execute bit in a PATH entry. A file of the right name without
  // the bit, a directory of that name, or an empty PATH is not a tool.
  // 可执行文件：PATH 条目下带执行位的普通文件。同名但没有执行位的文件、同名目录、空 PATH 都不算。
  const bin = join(await temporaryDirectory(t), "bin");
  await mkdir(bin);
  await writeFile(join(bin, "pandoc"), "#!/bin/sh\n", "utf8");
  await chmod(join(bin, "pandoc"), 0o755);
  await writeFile(join(bin, "qpdf"), "not executable", "utf8");
  await mkdir(join(bin, "dot"));
  assert.deepEqual(await probeExecutables(["pandoc", "qpdf", "dot", "soffice"], [join(bin, "missing"), bin].join(delimiter)), { pandoc: true, qpdf: false, dot: false, soffice: false });
  assert.deepEqual(await probeExecutables(["pandoc"], undefined), { pandoc: false });
  // The Python probe runs under a real interpreter: the answer is one JSON object naming every module.
  // Python 探测在真实解释器下运行：答案是一个点名每个模块的 JSON 对象。
  const probe = pythonModuleProbe("python3", ["yaml", "tqdm"]);
  assert.deepEqual(probe.args.slice(0, 2), ["-I", "-c"]);
  assert.match(probe.args[2]!, /importlib\.import_module\(name\)/);
  const { stdout } = await promisify(execFile)(probe.file, probe.args);
  const probed = parseModuleProbe(stdout, ["yaml", "tqdm"]);
  assert.deepEqual(Object.keys(probed), ["yaml", "tqdm"]);
  assert.equal(typeof probed.yaml, "boolean");
  assert.equal(typeof probed.tqdm, "boolean");
  assert.deepEqual(parseModuleProbe('warning: something\n{"yaml": true, "tqdm": false}\n', ["yaml", "tqdm"]), { yaml: true, tqdm: false });
  assert.deepEqual(parseModuleProbe("not json", ["yaml"]), { yaml: false });
  assert.deepEqual(parseModuleProbe('{"yaml": "true"}', ["yaml"]), { yaml: false });
  // Node packages resolve the way `require` does from a directory: its node_modules, then those of its
  // parents, which is how the image's NODE_PATH entries and a judge script under the runs root both work.
  // Node 包按 `require` 从某个目录解析的方式判断：它的 node_modules，再往上各级的——镜像的
  // NODE_PATH 条目与 runs 根目录下的裁判脚本都是这样工作的。
  const runtime = join(await temporaryDirectory(t), "office-runtime");
  await mkdir(join(runtime, "node_modules", "pptxgenjs"), { recursive: true });
  await writeFile(join(runtime, "node_modules", "pptxgenjs", "package.json"), JSON.stringify({ name: "pptxgenjs", main: "index.js" }), "utf8");
  await writeFile(join(runtime, "node_modules", "pptxgenjs", "index.js"), "", "utf8");
  assert.deepEqual(resolveNodeModules(["pptxgenjs", "docx"], [runtime]), { pptxgenjs: true, docx: false });
  assert.deepEqual(resolveNodeModules(["pptxgenjs"], [join(runtime, "elsewhere")]), { pptxgenjs: true });
  assert.deepEqual(resolveNodeModules(["pptxgenjs"], [join(runtime, "..", "elsewhere")]), { pptxgenjs: false });
  // What is missing is named, each kind with its prefix; the lists are the Dockerfile's.
  // 缺的东西按种类加前缀点名；清单抄自 Dockerfile。
  const partial = { configDir, skills: ["docx", "pdf", "pptx"], tools: { soffice: true, pandoc: false }, pythonModules: { yaml: true, tqdm: false, docx: false }, nodeModules: { pptxgenjs: false } };
  assert.deepEqual(judgeEnvironmentMissing(partial), ["skill xlsx", "pandoc", "python:tqdm", "python:docx", "node:pptxgenjs"]);
  const complete = {
    configDir,
    skills: [...JUDGE_SKILLS],
    tools: Object.fromEntries(JUDGE_IMAGE_TOOLS.map((name) => [name, true])),
    pythonModules: Object.fromEntries([...JUDGE_PYTHON_REQUIRED, ...JUDGE_IMAGE_PYTHON_MODULES].map((name) => [name, true])),
    nodeModules: Object.fromEntries(JUDGE_IMAGE_NODE_MODULES.map((name) => [name, true])),
  };
  assert.deepEqual(judgeEnvironmentMissing(complete), []);
  assert.deepEqual([...JUDGE_IMAGE_TOOLS], ["soffice", "pandoc", "pdfinfo", "pdftoppm", "qpdf", "tesseract", "dot"]);
  assert.deepEqual([...JUDGE_PYTHON_REQUIRED], ["yaml", "tqdm"]);
});

test("the journal becomes the trace the judge and the dependency graph read, and the status follows the outputs", () => {
  const events: JournalEvent[] = [
    { type: "agent.tool_started", payload: { toolCallId: "c1", tool: "read_file", inputSummary: JSON.stringify({ path: "/ws/host_script_1.docx" }) } },
    { type: "agent.tool_completed", payload: { toolCallId: "c1", isError: false } },
    { type: "agent.tool_started", runId: "r1", payload: { toolCallId: "c2", tool: "write_file", inputSummary: JSON.stringify({ path: "/ws/model_output/manual.doc" }) } },
    { type: "agent.tool_completed", payload: { toolCallId: "c2", isError: true } },
    { type: "usage.recorded", payload: { totalTokens: 1200, modelCalls: 3 } },
  ];
  const trace = executionTraceFromJournal(events);
  assert.equal(trace.length, 2);
  assert.deepEqual(trace[0], { type: "tool", role: "tool", tool: "read_file", tool_name: "read_file", callID: "c1", status: "completed", by: "main-agent", input: { path: "/ws/host_script_1.docx" }, tool_input: { path: "/ws/host_script_1.docx" }, output: {}, tool_output: {}, isError: false });
  assert.equal(trace[1]!.status, "failed");
  assert.equal(trace[1]!.by, "worker");
  assert.equal(runnerStatus({ error: undefined, timedOut: false }), "ok");
  assert.equal(runnerStatus({ error: undefined, timedOut: true }), "timeout");
  assert.equal(runnerStatus({ error: "boom", timedOut: false }), "error");
  assert.equal(caseStatus("ok", 0), "failed");
  assert.equal(caseStatus("timeout", 0), "timeout");
  assert.equal(caseStatus("error", 0), "error");
  assert.equal(caseStatus("timeout", 2), "passed");
});

test("the token cap stops the slice before the budget is passed, and a cheaper task does not pay for the dearest one", () => {
  const cap: CapState = { maxSamples: 99, maxTokens: 3_500_000, samples: 0, tokens: 0, largestSample: 0, largestByTask: {} };
  assert.equal(capReached(cap, "100"), false);
  cap.samples = 1;
  cap.tokens = 2_000_000;
  cap.largestSample = 2_000_000;
  cap.largestByTask["100"] = 2_000_000;
  // The next task is a new one: the run's largest sample is held back for it, and the budget cannot cover that.
  // 下一个是新任务：为它预留整次运行最大的样本，预算不够。
  assert.equal(reservedForNext(cap, "101"), 2_000_000);
  assert.equal(capReached(cap, "101"), true);
  // The same task again is charged one and a half times its own largest, which is even more.
  // 再跑同一个任务，按它自己最大样本的一点五倍计，更多。
  assert.equal(reservedForNext(cap, "100"), 3_000_000);
  assert.equal(capReached(cap, "100"), true);
  // With a budget that covers the reservation the slice goes on, and the sample cap still binds.
  // 预算够支付预留时切片继续，样本上限仍然生效。
  cap.maxTokens = 5_000_000;
  assert.equal(capReached(cap, "101"), false);
  cap.maxSamples = 1;
  assert.equal(capReached(cap, "101"), true);
  cap.maxSamples = 99;
  cap.tokens = 0;
  cap.largestSample = 0;
  cap.largestByTask = {};
  assert.equal(reservedForNext(cap, "101"), 20_000);
  assert.equal(capReached(cap, "101"), false);
});

test("a case under the record's directory is named relative to it, and one outside keeps its absolute path", () => {
  const out = join(sep === "/" ? "/records" : "C:\\records", "workspace-bench");
  const caseDir = join(out, "CloneAI--m--2026-12-01T00-00-00-000Z", "100");
  // No machine path in a committed record: the case is the run directory and the id.
  // 提交的记录里没有机器路径：case 就是运行目录加 id。
  assert.equal(portableCaseDir(out, caseDir), join("CloneAI--m--2026-12-01T00-00-00-000Z", "100"));
  assert.equal(portableCaseDir(out, out), ".");
  // A case elsewhere (a --judge-only pass over another tree) is not hidden behind a `..` trail.
  // 在别处的 case（对另一棵树的 --judge-only）不用一串 `..` 掩盖。
  const elsewhere = join(sep === "/" ? "/elsewhere" : "C:\\elsewhere", "100");
  assert.equal(portableCaseDir(out, elsewhere), elsewhere);
});
