/**
 * The pure parts of the Workspace-Bench adapter against a tiny fake upstream
 * tree and a fake workspace: the pin check, task listing and the seeded
 * slice, the wrapped prompt, the per-task workspace, output collection, the
 * judge command, result mapping with judge failures kept apart, and the
 * token cap. No network, no model, no Docker.
 *
 * 用一个小型假上游树与假工作区测试 Workspace-Bench 适配器的纯函数部分：pin 检查、任务列举
 * 与带种子切片、包装后的 Prompt、每个任务的工作区、产出收集、裁判命令、把裁判失败单独分开的
 * 结果映射，以及 token 上限。无网络、无模型、无 Docker。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  PINNED_UPSTREAM_COMMIT,
  aggregateVerdicts,
  caseStatus,
  checkPin,
  cleanTargetOutputDir,
  collectOutputPaths,
  copyFromManifest,
  copyMisplacedOutputs,
  copyOutputs,
  executionTraceFromJournal,
  expectedOutputFiles,
  judgeCommand,
  judgeYaml,
  listTasks,
  parsePythonListPaths,
  prepareWorkDir,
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
  const command = judgeCommand("/up", "/up/evaluation/out/CloneAI--m--run", "/out/judge.yaml", 3);
  assert.equal(command.file, "python3");
  assert.deepEqual(command.args, ["-u", "/up/evaluation/src/agent_as_a_judge.py", "--task-dir", "/up/evaluation/out/CloneAI--m--run", "--eval-yaml", "/out/judge.yaml", "--overwrite", "--parallel", "--workers", "3"]);
  assert.equal(command.cwd, "/up/evaluation");
  assert.equal(judgeCommand("/up", "/run", "/out/judge.yaml", 0, "/venv/bin/python").file, "/venv/bin/python");
  assert.equal(judgeCommand("/up", "/run", "/out/judge.yaml", 0).args.at(-1), "1");
  assert.equal(judgeYaml({ model: "m", baseUrl: "http://127.0.0.1:3425", apiKey: "k" }), 'model_name: "m"\nbaseUrl: "http://127.0.0.1:3425"\nmodel: "m"\napiKey: "k"\n');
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
