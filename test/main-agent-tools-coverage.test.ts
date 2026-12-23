/**
 * The Main Agent's file tools, read as a module: the wiring of the tool table,
 * the file walker's honesty flags, the digest's coverage lines, the read-file
 * resolver's miss and the document helper's size guard. Each test was written
 * from one mutation survivor and fails when that single token is swapped.
 *
 * 把主 Agent 的文件工具当作一个整体来读：工具表的接线、文件遍历的诚实标记、摘要的覆盖
 * 说明、read_file 解析器的未命中，以及文档助手的大小守卫。每个测试都来自一个变异存活者，
 * 在那个 token 被替换时失败。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { CloneConfigStore } from "../src/config/clone-config.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { DOC_MIME_TYPE } from "../src/main-agent/attachments.ts";
import { extractBinaryDocuments } from "../src/main-agent/document-extract.ts";
import { dispatchTaskTool } from "../src/main-agent/tools/dispatch-task.ts";
import { readMemory } from "../src/main-agent/tools/kernel-tools.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { collectDailyDigest } from "../src/main-agent/tools/daily-digest.ts";
import { readFileTool } from "../src/main-agent/tools/read-file.ts";
import { createKernelRuntime, kernelToolDefinitions, type PlainKernelTool } from "../src/main-agent/tools/kernel-tools.ts";
import { resolveFileInput } from "../src/main-agent/tools/read-file.ts";
import { scanFiles, walkFiles } from "../src/main-agent/tools/recent-changes.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function sandbox(t: TestContext): Promise<{ home: string; dataDirectory: string; work: string }> {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-tool-coverage-home-"));
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-tool-coverage-data-"));
  const work = join(home, "work");
  await mkdir(work);
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { home, dataDirectory, work };
}

function toolNamed(dataDirectory: string, workspacePath: string, name: string): PlainKernelTool {
  const tool = kernelToolDefinitions({ dataDirectory, workspacePath }).find((candidate) => candidate.name === name);
  assert.ok(tool, `the tool table must offer ${name}`);
  return tool;
}

async function textOf(tool: PlainKernelTool, params: Record<string, unknown>): Promise<string> {
  const result = await tool.execute(`call-${tool.name}`, params);
  return result.content.map((part) => part.text ?? "").join("\n");
}

test("the tool table passes the turn's workspace to the three file tools", async (t) => {
  // The tools are registered with the turn's workspace. A fresh install has
  // learned no folder and the owner named none, so that workspace is what
  // they read; dropping it would leave each tool with nothing to answer from.
  // 工具注册时拿到本回合的工作区。全新的安装还没有学会任何文件夹，所有者也没有点名，
  // 所以它们读的就是这个工作区；丢掉它，每个工具都没有可依据的内容。
  const { dataDirectory, work } = await sandbox(t);
  await writeFile(join(work, "notes.md"), "hello from the workspace\n", "utf8");

  const digest = await textOf(toolNamed(dataDirectory, work, "daily_workspace_digest"), { date: "today" });
  assert.match(digest, /the current workspace; no folder has been learned yet/);
  assert.match(digest, /notes\.md/);

  const changes = await textOf(toolNamed(dataDirectory, work, "recent_file_changes"), {});
  assert.match(changes, /the current workspace; no folder has been learned yet/);
  assert.match(changes, /- notes\.md — /);

  const read = await textOf(toolNamed(dataDirectory, work, "read_file"), { path: "notes.md" });
  assert.match(read, /hello from the workspace/);
});

test("the Kernel a tool opens is rooted at the turn's workspace", async (t) => {
  const { dataDirectory, work } = await sandbox(t);

  const runtime = await createKernelRuntime(dataDirectory, work);

  assert.equal(runtime.workspacePath, resolve(work));
  (runtime as unknown as { close?: () => void }).close?.();
});

test("the capacity tool says whether the owner pinned the worker limit", async (t) => {
  // The model sizes its plan by this line. A limit the owner chose and one
  // the machine worked out are different facts, and the owner is the only
  // one who can change the first.
  // 模型按这一行为计划定量。所有者选定的上限与机器算出的上限是不同的事实，
  // 而只有所有者能改第一个。
  const { dataDirectory, work } = await sandbox(t);
  const line = async (): Promise<string> => (await textOf(toolNamed(dataDirectory, work, "get_capacity"), {})).split("\n")[0] ?? "";

  assert.match(await line(), /^Concurrent worker slots: \d+ \(auto\)$/);
  await new CloneConfigStore(resolveClonePaths({ dataDirectory })).update({ maxConcurrentWorkers: 1 });
  assert.equal(await line(), "Concurrent worker slots: 1 (pinned by the owner)");
});

test("a file that is nowhere is a clean miss, not a search that ran out of time", async (t) => {
  // The miss text says whether a deep file may have been missed. With no
  // root to walk and Spotlight empty, nothing was cut short.
  // 未命中的文字说明是否可能漏掉更深处的文件。没有可遍历的根目录、Spotlight 也没有结果时，
  // 没有什么是被截断的。
  const { home, dataDirectory } = await sandbox(t);

  const missing = await resolveFileInput("nowhere-to-be-found.md", { dataDirectory, home, spotlight: async () => [] }, []);

  assert.deepEqual(missing, { kind: "missing", searched: [], truncated: false });
});

test("the digest reports skipped noise only when something was skipped", async (t) => {
  const { home, dataDirectory, work } = await sandbox(t);
  await writeFile(join(work, "plan.md"), "the plan", "utf8");

  const clean = await collectDailyDigest({ dataDirectory, home }, { date: "today", path: work });
  assert.match(clean, /plan\.md/);
  assert.doesNotMatch(clean, /were skipped by the noise filter/, "a folder with nothing skipped has no line about skipping");
  // A folder that does not exist says so and invents no skip count either.
  // 不存在的文件夹如实说明，也不会编造跳过数量。
  const absent = await collectDailyDigest({ dataDirectory, home }, { date: "today", path: join(home, "no-such-folder") });
  assert.doesNotMatch(absent, /were skipped by the noise filter/);
});

test("the file walk says when it stopped early, and finds nothing once it is aborted", async (t) => {
  // The walk's flag is kept in the ledger and shown in the digest as the
  // line that says files may be missing. A walk cut by the directory cap,
  // a deadline or an abort must set it; a complete one must not.
  // 遍历的标记会存进台账，并在摘要里作为"可能有文件缺失"的那一行显示。被目录上限、时限或
  // 中止截断的遍历必须设置它；完整完成的遍历不能设置。
  const { work } = await sandbox(t);
  const now = Date.now();
  const fourHundredDaysAgo = new Date(now - 400 * 86_400_000);
  await writeFile(join(work, "fresh.md"), "fresh", "utf8");
  await writeFile(join(work, "stale.md"), "stale", "utf8");
  await utimes(join(work, "stale.md"), fourHundredDaysAgo, fourHundredDaysAgo);
  await mkdir(join(work, "nested"));
  await writeFile(join(work, "nested", "deep.md"), "deep", "utf8");

  // A complete walk finds what changed since the cutoff and nothing else.
  // 完整的遍历找到截止时间之后改动过的文件，别的没有。
  const complete = await walkFiles(work, now - 3_600_000, 100);
  // Newest first is the walk's own order; the order between two files
  // written in the same millisecond is not a rule, so the paths are compared
  // as a set.
  // 从新到旧是遍历自己的顺序；同一毫秒内写入的两个文件之间的顺序不是规则，因此路径按集合比较。
  assert.deepEqual({ ...complete, files: complete.files.map((file) => file.path).sort() }, {
    files: [join(work, "fresh.md"), join(work, "nested", "deep.md")].sort(),
    total: 2,
    filtered: 0,
    truncated: false,
    source: "walk",
  });
  assert.ok(complete.files.every((file) => Number.isFinite(Date.parse(file.modifiedAt))));
  // No directory may be visited at all.
  // 一个目录都不许访问。
  assert.deepEqual(await walkFiles(work, 0, 100, { maxDirectories: 0 }), { files: [], total: 0, filtered: 0, truncated: true, source: "walk" });
  // One directory: the files at the top are found and the nested one is not visited.
  // 一个目录：顶层文件被找到，嵌套的那个没有被访问。
  const capped = await walkFiles(work, 0, 100, { maxDirectories: 1 });
  assert.equal(capped.total, 2, "the two top-level files were visited");
  assert.equal(capped.truncated, true, "the nested directory was not");
  // An aborted signal stops the walk before it starts.
  // 已中止的 signal 让遍历在开始之前就停下。
  assert.deepEqual(await walkFiles(work, 0, 100, { signal: AbortSignal.abort() }), { files: [], total: 0, filtered: 0, truncated: true, source: "walk" });
});

test("a walk that runs out of time inside its only folder still says it was cut", async (t) => {
  // The deadline is usually noticed again between folders. A flat folder
  // has no "between": the check after each file is the only one that can
  // see the deadline, and it must set the flag.
  // 时限通常在文件夹之间被再次注意到。一个没有子目录的文件夹没有"之间"：每个文件之后的那次
  // 检查是唯一能看见时限的地方，它必须设置标记。
  const { home } = await sandbox(t);
  const flat = join(home, "flat");
  await mkdir(flat);
  // Far more files than can be stat'ed in a millisecond.
  // 文件数量远多到不可能在一毫秒内 stat 完。
  await Promise.all(Array.from({ length: 1_500 }, (_, index) => writeFile(join(flat, `file-${index}.md`), "x", "utf8")));

  const walk = await walkFiles(flat, 0, 5_000, { deadlineMs: 1 });

  assert.ok(walk.total > 0 && walk.total < 1_500, `the walk stopped part way: ${walk.total} of 1,500 files`);
  assert.equal(walk.truncated, true, "a walk stopped by its deadline must say so");
});

test("the document helper may produce four million bytes, and not one more", async (t) => {
  // The helper's output is capped so a runaway converter cannot fill memory.
  // The cap is inclusive: exactly the limit is kept (and cut to the document
  // budget with a marker); one byte past it is refused.
  // 助手的输出有上限，失控的转换器填不满内存。上限是包含边界的：恰好到上限的输出被保留
  // （并按文档预算裁剪、带上标记）；多出一个字节就被拒绝。
  const { home } = await sandbox(t);
  const helperFor = async (bytes: number): Promise<string> => {
    const path = join(home, `document-tool-${bytes}`);
    await writeFile(path, `#!/bin/sh\nhead -c ${bytes} /dev/zero | tr '\\0' a\n`, { mode: 0o755 });
    return path;
  };
  const setTool = pinEnv(t, { CLONE_AI_DOCUMENT_TOOL: await helperFor(4_000_000) });
  const document = { type: "binary-document" as const, name: "report.doc", mimeType: DOC_MIME_TYPE, data: Buffer.from("legacy").toString("base64") };

  const atLimit = await extractBinaryDocuments([document]);
  assert.equal(atLimit.ok, true);
  assert.equal(atLimit.ok && atLimit.reports[0]?.truncated, true, "four million characters are longer than the document budget, so the text is cut and says so");

  setTool({ CLONE_AI_DOCUMENT_TOOL: await helperFor(4_000_001) });
  const over = await extractBinaryDocuments([document]);
  assert.deepEqual(over, { ok: false, error: "report.doc: the document tool produced too much text" });
});

test("a blank path is no path: the digest falls back to the turn's workspace", async (t) => {
  // A model may send a path made of spaces. That is the same as sending
  // none: the digest reads the learned folders, or the turn's workspace when
  // there are none. It must never fall back to the daemon's own working
  // directory and present it as the day's folder.
  // 模型可能发来一个只有空格的路径。这等于没有发：摘要读已学会的文件夹，一个都没学会时读
  // 本回合的工作区。它绝不能退回守护进程自己的工作目录，还把它当作这一天的文件夹。
  const { home, dataDirectory, work } = await sandbox(t);
  await writeFile(join(work, "notes.md"), "hello", "utf8");

  const digest = await collectDailyDigest({ dataDirectory, home, workspacePath: work }, { date: "today", path: "   " });

  assert.match(digest, /the current workspace; no folder has been learned yet/);
  assert.match(digest, /notes\.md/);
});

test("a folder the owner named in a dispatched task counts as learned", async (t) => {
  // Folders are learned from the turn ledger and from the tasks the owner
  // dispatched. The digest reads the journal once and hands the task events
  // on; handing on every other event instead loses those folders.
  // 文件夹从回合台账以及所有者派发的任务里学来。摘要只读一次 Journal，并把任务事件传下去；
  // 传下去的若是其余所有事件，这些文件夹就丢了。
  const { home, dataDirectory, work } = await sandbox(t);
  await writeFile(join(work, "notes.md"), "hello", "utf8");
  const journal = createJournalStore(dataDirectory);
  try {
    await journal.append({ type: "task.created", payload: { title: `读取 ${work} 里的文档` } });
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  const digest = await collectDailyDigest({ dataDirectory, home }, { date: "today" });

  assert.match(digest, /learned from 1 past request\(s\)/);
  assert.match(digest, /notes\.md/);
});

test("a verification that waits for the owner says so when it carries no summary", async (t) => {
  // A verification that stopped for the owner has a reason to show even when
  // the record has no text of its own; one that passed has none to borrow.
  // 为所有者停下的验证即使记录自己没有文字，也有要显示的理由；通过了的验证没有可借的理由。
  const { home, dataDirectory, work } = await sandbox(t);
  const journal = createJournalStore(dataDirectory);
  try {
    await journal.append({ type: "verification.completed", payload: { passed: false, needsReview: true } });
    await journal.append({ type: "verification.completed", payload: { passed: true } });
  } finally {
    (journal as { close?: () => void }).close?.();
  }

  const digest = await collectDailyDigest({ dataDirectory, home }, { date: "today", path: work });

  assert.match(digest, /not passed — waiting for the owner's review/);
  // The stamp separates a passed line from a "not passed" one.
  // 时间戳把"通过"的一行与"未通过"的一行区分开。
  assert.doesNotMatch(digest, /\d\d:\d\d passed — waiting/);
});

test("a line too long for the read budget is shortened, and the tool says so", async (t) => {
  // The model must be able to tell a shortened line from the whole line:
  // the note and the truncated flag are how it knows to look closer.
  // 模型必须能分得清被缩短的行与完整的行：这条说明和 truncated 标志是它知道要细看的原因。
  const { home, dataDirectory, work } = await sandbox(t);
  const file = join(work, "long.txt");
  await writeFile(file, `${"a".repeat(3_000)} end of the line\n`, "utf8");

  const result = await readFileTool({ dataDirectory, home, spotlight: async () => [] }).execute("call-read", { path: file });
  const text = result.content.map((part) => part.text ?? "").join("\n");

  assert.match(text, /\[A line in this window was shortened to fit the read budget\.\]/);
  assert.equal((result.details as { truncated?: boolean } | undefined)?.truncated, true);
  // The shortened line is the first 2,000 characters and the marker.
  // 被缩短的行是前 2000 个字符加那个标记。
  assert.match(text, /^a{2000} …$/m);
});

test("on macOS a folder Spotlight knows is answered from Spotlight", { skip: process.platform === "darwin" ? false : "Spotlight exists only on macOS" }, async (t) => {
  // Spotlight answers in milliseconds what a walk answers in seconds, and
  // the report names its source. A live scan must keep what Spotlight found
  // instead of throwing it away and walking.
  // Spotlight 用毫秒回答遍历要用秒回答的问题，报告会写明来源。没有中止的扫描必须保留
  // Spotlight 找到的结果，而不是丢掉它再去遍历。
  const { home, dataDirectory, work } = await sandbox(t);
  const file = join(work, "changed.md");
  await writeFile(file, "changed today\n", "utf8");
  // A stand-in for mdfind, first on PATH for this test only: it answers with
  // the one changed file.
  // 一个 mdfind 的替身，仅在本测试中排在 PATH 最前：它回答那一个改动过的文件。
  const bin = join(home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "mdfind"), `#!/bin/sh\nprintf '%s\\n' '${file}'\n`, { mode: 0o755 });
  pinEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
  const now = new Date();
  const localMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  const scan = await scanFiles(work, localMidnight, 100, now);

  assert.deepEqual({ ...scan, files: scan.files.map((item) => item.path) }, { files: [file], total: 1, filtered: 0, truncated: false, source: "spotlight" });
});

/** A small text file in the sandbox workspace. 在沙盒工作区里写一个小文本文件。 */
async function textFile(work: string, name: string, content: string): Promise<string> {
  const path = join(work, name);
  await writeFile(path, content, "utf8");
  return path;
}

/** One read of a text file through the tool. 通过工具读取一次文本文件。 */
async function read(dataDirectory: string, home: string, path: string, params: Record<string, unknown> = {}): Promise<{ text: string; details: Record<string, unknown> }> {
  const result = await readFileTool({ dataDirectory, home, spotlight: async () => [] }).execute("call-read", { path, ...params });
  return { text: result.content.map((part) => part.text ?? "").join("\n"), details: (result.details ?? {}) as Record<string, unknown> };
}

test("the size cap is exclusive: a file of exactly the cap is still opened", async (t) => {
  // A file at the cap is read like any other and gets the answer its content
  // deserves; only past the cap is it refused for its size. A sparse file
  // gives the size without writing 256 MiB.
  // 恰好到上限的文件照常读取，得到的回答取决于它的内容；只有超过上限才因大小被拒。
  // 稀疏文件不必写入 256 MiB 就有这个大小。
  const { home, dataDirectory, work } = await sandbox(t);
  const path = join(work, "cap.txt");
  await writeFile(path, "text\n", "utf8");
  const cap = 256 * 1024 * 1024;

  await truncate(path, cap);
  const atCap = await read(dataDirectory, home, path);
  assert.match(atCap.text, /is binary \(256\.0 MB\), not text/);
  assert.doesNotMatch(atCap.text, /reads at most/);

  await truncate(path, cap + 1);
  const over = await read(dataDirectory, home, path);
  assert.match(over.text, /read_file reads at most 256\.0 MB/);
  assert.deepEqual(over.details, { error: "too_large", bytes: cap + 1, source: "path" });
});

test("a short line is never reported as shortened", async (t) => {
  // The note is for a line that had to be cut. On every ordinary read it
  // would be a false alarm the model has no way to check.
  // 这条说明针对的是不得不裁的行。在每一次普通的读取上都出现，就是模型无从核实的误报。
  const { home, dataDirectory, work } = await sandbox(t);
  const path = await textFile(work, "short.txt", "first line\nsecond line\n");

  const result = await read(dataDirectory, home, path);

  assert.doesNotMatch(result.text, /shortened to fit the read budget/);
  assert.equal(result.details.truncated, false);
});

test("a window that stops because the next line would not fit says more follows", async (t) => {
  // The read budget is a character count. When the next line would exceed
  // it with lines already shown, the tool must say the file continues:
  // reporting the end of the file would make the model believe it read all.
  // 读取预算是字符数。下一行放不下、而已经显示了若干行时，工具必须说明文件还有后续：
  // 报告文件结束会让模型以为已经读完了。
  const { home, dataDirectory, work } = await sandbox(t);
  const path = await textFile(work, "wide.txt", `${"a".repeat(2_000)}\n${"b".repeat(2_000)}\n${"c".repeat(2_000)}\n${"d".repeat(1_000)}\n`);

  const result = await read(dataDirectory, home, path);

  assert.match(result.text, /^Showing lines 1-3 of 4\./m);
  assert.match(result.text, /\[More follows\. Call read_file with offset=4 to continue\.\]/);
  assert.doesNotMatch(result.text, /\[End of file\.\]/);
  assert.equal(result.details.truncated, true);

  const rest = await read(dataDirectory, home, path, { offset: 4 });
  assert.match(rest.text, /^Showing lines 4-4 of 4\./m);
  assert.match(rest.text, /\[End of file\.\]/);
  assert.equal(rest.details.truncated, false);
});

test("a folder that Spotlight lists among today's changes is not a changed file", { skip: process.platform === "darwin" ? false : "Spotlight exists only on macOS" }, async (t) => {
  // Spotlight answers with folders too, whenever something inside them
  // changed. A folder is not a file that changed; counting it inflates the
  // report and the ledger.
  // 只要文件夹里有东西变了，Spotlight 也会把它们列出来。文件夹不是改动过的文件；
  // 把它算进去会让报告和台账虚高。
  const { home, dataDirectory, work } = await sandbox(t);
  await mkdir(join(work, "sub"));
  const changed = await textFile(work, "changed.md", "changed today\n");
  const bin = join(home, "bin");
  await mkdir(bin);
  // The stand-in lists the folder and the file, as the real one does.
  // 替身像真的 mdfind 一样把文件夹和文件都列出来。
  await writeFile(join(bin, "mdfind"), `#!/bin/sh\nprintf '%s\\n' '${join(work, "sub")}' '${changed}'\n`, { mode: 0o755 });
  pinEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
  const now = new Date();
  const localMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  const scan = await scanFiles(work, localMidnight, 100, now);

  assert.equal(scan.total, 1);
  assert.deepEqual(scan.files.map((file) => file.path), [changed]);
  void dataDirectory;
});

test("a file changed at the very instant of the cutoff still counts as changed", async (t) => {
  // The cutoff is exclusive only on the past: a file written in the same
  // millisecond as the previous capture was changed, and once the cutoff
  // moves past it the change can never be seen again.
  // 截止时刻只排除更早的改动：与上一次采集在同一毫秒写入的文件确实改了，
  // 而截止时刻一旦越过它，这次改动就再也看不见了。
  const { work } = await sandbox(t);
  const since = new Date("2026-11-30T10:00:00.000Z");
  const edge = await textFile(work, "edge.md", "edge\n");
  await utimes(edge, since, since);
  await textFile(work, "later.md", "later\n");

  const scan = await walkFiles(work, since.getTime(), 100, { untilMs: new Date("2026-11-30T12:00:00.000Z").getTime() });

  assert.deepEqual(scan.files.map((file) => file.path), [join(work, "edge.md")]);
  assert.equal(scan.truncated, false);
});

test("a dispatched task carries the Main Agent's brief to the worker", async (t) => {
  // The brief is the worker's whole task prompt. The plan the Kernel
  // journals is where the worker reads it from, so the plan must hold it.
  // 简报就是 Worker 的完整任务提示词。Worker 从 Kernel 写入 Journal 的计划里读它，
  // 所以计划里必须有它。
  const { home, dataDirectory, work } = await sandbox(t);
  await textFile(work, "notes.md", "hello\n");
  // Without an endpoint the dispatch stops after planning, which is all this
  // test needs: the plan is journaled before any worker starts.
  // 没有端点时派发在规划之后停下，这已足够：计划在任何 Worker 启动之前写入 Journal。
  pinEnv(t, { CLONE_AI_NATIVE_MODEL: undefined, CLONE_AI_NATIVE_BASE_URL: undefined, CLONE_AI_NATIVE_API_KEY: undefined });
  const tool = dispatchTaskTool({ dataDirectory, workspacePath: work });
  const brief = "Write out/report.md with the three decisions and stop.";

  await tool.execute("call-dispatch", { objective: "Write a short report.", acceptanceCriteria: ["the report exists"], responsibility: "write", workerBrief: brief });

  const journal = createJournalStore(dataDirectory);
  try {
    const plan = (await journal.list()).find((event) => event.type === "plan.created");
    const steps = (plan?.payload as { steps?: Array<{ subagents?: Array<{ workerBrief?: string }> }> })?.steps ?? [];
    assert.deepEqual(steps.map((step) => step.subagents?.map((order) => order.workerBrief)), [[brief]]);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("reading a memory shows when it expires", async (t) => {
  // Recall returns summaries only; read_memory is how the model opens one
  // memory. A memory that expires in five days and one that lasts ninety
  // days read the same unless the expiry is shown.
  // 召回只返回摘要；read_memory 是模型打开一条记忆的方式。五天后过期的记忆与九十天的
  // 记忆读起来一模一样，除非显示出过期时间。
  const { dataDirectory } = await sandbox(t);
  const journal = createJournalStore(dataDirectory);
  const store = new MdMemoryStore({ dataDirectory });
  const governance = new MemoryGovernance({ journal, store });
  try {
    await journal.append({ type: "evidence.recorded", runId: "run-1", payload: { id: "ev-1", runId: "run-1", stepId: "s", kind: "artifact", summary: "evidence", createdAt: new Date().toISOString() } });
    const candidate = { id: "c-1", runId: "run-1", sourceEvidenceIds: ["ev-1"], summary: "所有者喜欢先写取舍", confidence: "high" as const, status: "proposed" as const, createdAt: new Date().toISOString(), type: "preference" as const };
    await journal.append({ type: "memory.candidate.proposed", runId: "run-1", payload: candidate });
    const promoted = await governance.promote(candidate);
    const memory = JSON.parse(await readMemory(dataDirectory, promoted.id)) as Record<string, unknown>;

    assert.equal(memory.id, promoted.id);
    assert.equal(memory.summary, "所有者喜欢先写取舍");
    // A standing preference does not expire on a fixed 90-day clock; an explicit or time-bound fact expiry is still shown when present.
    // 长期偏好不按固定 90 天过期；显式或时效性事实的过期时间仍在存在时展示。
    assert.equal(memory.expiresAt, undefined);

    const factCandidate = { ...candidate, id: "c-2", summary: "这周发布分支冻结到周五", type: "fact" as const };
    await journal.append({ type: "memory.candidate.proposed", runId: "run-1", payload: factCandidate });
    const factPromoted = await governance.promote(factCandidate);
    const factMemory = JSON.parse(await readMemory(dataDirectory, factPromoted.id)) as Record<string, unknown>;
    assert.equal(typeof factMemory.expiresAt, "string");
    assert.ok(Date.parse(String(factMemory.expiresAt)) > Date.now(), "the expiry is in the future");
  } finally {
    await governance.close();
    (journal as { close?: () => void }).close?.();
  }
});

test("the digest of a folder it may not read invents no truncation, and a folder without a ledger has no change counts", async (t) => {
  // Two coverage lines are statements about what was read: "at most 20,000
  // files are tracked" and "N added, M modified, K deleted". A folder that
  // was refused was never read, and a folder listed by mtime alone has no
  // record of what kind of change each file was.
  // 有两条覆盖说明是关于"读到了什么"的："每个文件夹最多跟踪 20,000 个文件"与
  // "新增 N、修改 M、删除 K"。被拒绝的文件夹从未被读取；只按 mtime 列出的文件夹没有记录
  // 每个文件是哪一种改动。
  const { home, dataDirectory, work } = await sandbox(t);
  const secret = join(home, ".ssh");
  await mkdir(secret);
  await writeFile(join(secret, "config"), "Host *\n", "utf8");
  await textFile(work, "today.md", "written today\n");

  const refused = await collectDailyDigest({ dataDirectory, home }, { path: secret });
  assert.match(refused, /protected location/);
  assert.doesNotMatch(refused, /at most 20,000 files/);

  const byMtime = await collectDailyDigest({ dataDirectory, home }, { date: "today", path: work });
  assert.match(byMtime, /today\.md/);
  assert.doesNotMatch(byMtime, /\d+ added, \d+ modified, \d+ deleted/);
});

test("no budget left refuses another document, and a helper that dies silently is named with its exit code", async (t) => {
  // A spent budget is a refusal before any work: the native helper must not
  // even run. When the helper runs and exits non-zero without a word, the
  // exit code is the only thing the owner can act on.
  // 用完的预算是在任何工作之前的拒绝：原生助手根本不该运行。助手运行后以非零退出却一言不发时，
  // 退出码是所有者唯一能据以行动的信息。
  const { home } = await sandbox(t);
  const document = { type: "binary-document" as const, name: "report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: Buffer.from("not read").toString("base64") };
  assert.deepEqual(await extractBinaryDocuments([document], { remainingCharacters: 0 }), {
    ok: false,
    error: "The attachments together exceed 100000 characters.",
  });

  const tool = join(home, "document-tool-silent");
  await writeFile(tool, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  pinEnv(t, { CLONE_AI_DOCUMENT_TOOL: tool });
  const legacy = { ...document, name: "legacy.doc", mimeType: DOC_MIME_TYPE };
  assert.deepEqual(await extractBinaryDocuments([legacy]), { ok: false, error: "legacy.doc: the document tool exited with 3" });
});

/** A small valid PDF: the first page carries one line of text, the rest are blank. 一份小巧的合法 PDF：第一页有一行文字，其余为空白页。 */
function manyPagePdf(pages: number): Buffer {
  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const catalog = add("");
  const pagesId = add("");
  const firstPage = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const stream = "BT /F1 18 Tf 20 100 Td (First page of the report) Tj ET";
  const contents = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  const kids = [`${firstPage} 0 R`];
  for (let index = 2; index <= pages; index += 1) {
    kids.push(`${add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] >>")} 0 R`);
  }
  objects[catalog - 1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`;
  objects[firstPage - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents ${contents} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`;
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, text] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${text}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

test("a PDF longer than the page cap is reported as truncated, even when its text is short", async (t) => {
  // Only the first 300 pages are read. A sparse document yields little text,
  // so nothing in the text itself says that pages were left; the truncation
  // flag is the only honest signal, and the marker tells the owner.
  // 只读前 300 页。内容稀疏的文档文本很少，文本本身没有任何地方说明还有页没读；
  // 截断标志是唯一诚实的信号，标记则告诉所有者。
  const { home } = await sandbox(t);
  const pdf = { type: "binary-document" as const, name: "big.pdf", mimeType: "application/pdf", data: manyPagePdf(301).toString("base64") };

  const result = await extractBinaryDocuments([pdf], { remainingCharacters: 1_000 });

  assert.equal(result.ok, true);
  assert.equal(result.ok && result.reports[0]?.truncated, true);
  assert.match(result.ok ? result.documents[0]?.text ?? "" : "", /First page of the report/);
  assert.match(result.ok ? result.documents[0]?.text ?? "" : "", /document truncated/);
});
