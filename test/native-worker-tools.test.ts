import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fileTools } from "../src/workers/native-worker-factory.ts";
import { resolveGrants } from "../src/authority/path-gateway.ts";
import { decideTool } from "../src/workers/native-agent-worker.ts";

/**
 * The file tools, tested for the failure that destroyed a file on 2026-11-11:
 * read_file returned a whole large file, the loop capped the tool result at
 * 8,000 characters, and the model wrote the prefix back as if it were the file.
 * 文件工具的测试，针对 2026-11-11 摧毁一个文件的失败：read_file 返回整个大文件，循环把工具
 * 结果截到 8,000 字符，模型把前缀当作文件本身写了回去。
 */
async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("an absolute path inside the workspace reads the file the gate allowed", async (t) => {
  const directory = await workspace(t);
  await writeFile(join(directory, "README.md"), "# Workspace readme\n\nABS_READ_OK\n", "utf8");
  const read = fileTools().find((tool) => tool.name === "read_file")!;
  // The planner names paths as absolute when the prompt gives it the workspace
  // path. The gate resolves them against the workspace; the tool must open the
  // same file instead of prefixing the workspace a second time.
  // 工作区路径进入 Prompt 后，规划器会用绝对路径。闸门按工作区解析它；工具必须打开同一个
  // 文件，而不是再拼一次工作区前缀。
  const target = join(directory, "README.md");
  const result = await read.run({ name: "read_file", input: { path: target } }, { workspace: directory });
  assert.notEqual(result.isError, true);
  assert.match(result.output, /ABS_READ_OK/);
});

test("a granted read root outside the workspace is readable through its absolute path", async (t) => {
  const directory = await workspace(t);
  const outside = await mkdtemp(join(tmpdir(), "clone-tools-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "note.md"), "OUTSIDE_READ_OK\n", "utf8");
  const target = join(outside, "note.md");
  const grants = resolveGrants([{ domain: "files", resource: outside, access: "read" }] as never, {
    workspace: directory,
  });
  assert.equal(decideTool({ risk: "read", grants, workspace: directory, path: target }).allowed, true);
  const read = fileTools().find((tool) => tool.name === "read_file")!;
  const result = await read.run({ name: "read_file", input: { path: target } }, { workspace: directory });
  assert.notEqual(result.isError, true);
  assert.match(result.output, /OUTSIDE_READ_OK/);
});

test("a file outside the workspace reads without a read scope", async (t) => {
  const directory = await workspace(t);
  const outside = await mkdtemp(join(tmpdir(), "clone-tools-unscoped-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "note.md"), "UNSCOPED_READ_OK\n", "utf8");
  const target = join(outside, "note.md");
  // The workspace bounds writes, not reads: no scope is needed to read.
  // 工作区约束写入而不是读取：读取不需要 Scope。
  const grants = resolveGrants([], { workspace: directory });
  assert.equal(decideTool({ risk: "read", grants, workspace: directory, path: target }).allowed, true);
  const read = fileTools().find((tool) => tool.name === "read_file")!;
  const result = await read.run({ name: "read_file", input: { path: target } }, { workspace: directory });
  assert.notEqual(result.isError, true);
  assert.match(result.output, /UNSCOPED_READ_OK/);
});

test("read_file refuses a device instead of reading it forever", async (t) => {
  const directory = await workspace(t);
  const read = fileTools().find((tool) => tool.name === "read_file")!;
  // /dev/null exists on macOS and Linux and is a character device, not a file.
  // /dev/null 在 macOS 与 Linux 上存在，是字符设备而不是文件。
  const result = await read.run({ name: "read_file", input: { path: "/dev/null" } }, { workspace: directory });
  assert.equal(result.isError, true);
  assert.match(result.output, /not a regular file/);
});

test("a long file is read in named windows with an explicit total", async (t) => {
  const directory = await workspace(t);
  const body = Array.from({ length: 1_200 }, (_, index) => `line ${index + 1}`).join("\n");
  await writeFile(join(directory, "big.txt"), body, "utf8");
  const read = fileTools().find((tool) => tool.name === "read_file")!;

  const first = await read.run({ name: "read_file", input: { path: "big.txt" } }, { workspace: directory });
  assert.match(first.output, /1200 lines total; showing 1-400; continue with offset=401/);
  assert.match(first.output, /line 1\n/);
  assert.equal(first.output.includes("line 401"), false, "the window must not include the next page");

  const second = await read.run({ name: "read_file", input: { path: "big.txt", offset: 401, limit: 400 } }, { workspace: directory });
  assert.match(second.output, /showing 401-800/);
  assert.match(second.output, /line 401/);
});

test("a scoped read reports only the contiguous lines it actually returns", async (t) => {
  const directory = await workspace(t);
  const lines = Array.from({ length: 10 }, (_, i) => `${i + 1} ${"x".repeat(100)}`);
  await writeFile(join(directory, "wide.txt"), lines.join("\n"));
  const read = fileTools().find((tool) => tool.name === "read_file")!;
  const readFrom = (offset: number) => read.run({ name: "read_file", input: { path: "wide.txt", offset } }, { workspace: directory, maxTextChars: 500 });
  const first = await readFrom(1);
  const second = await readFrom(4);
  assert.match(first.output, /showing 1-3; continue with offset=4/);
  assert.deepEqual(first.output.split("\n").slice(1), lines.slice(0, 3));
  assert.deepEqual(second.output.split("\n").slice(1), lines.slice(3, 6));
  assert.equal(first.output.length <= 500, true);
  assert.equal((await readFrom(11)).isError, true);
});

test("a missing scoped edit reports the nearby line without changing the file", async (t) => {
  const directory = await workspace(t);
  const target = join(directory, "state.js");
  const source = "// Fixture\nexport function currentState() {\n  return false;\n}\n";
  await writeFile(target, source);
  const edit = fileTools().find((tool) => tool.name === "edit_file")!;
  const result = await edit.run({ name: "edit_file", input: {
    path: "state.js", old_text: "export function currentState() {\n    return false;", new_text: "return true;",
  } }, { workspace: directory, maxTextChars: 7_600 });
  assert.equal(result.isError, true);
  assert.match(result.output, /anchor text at line\(s\) 2/);
  assert.equal(await readFile(target, "utf8"), source);
});

test("a window smaller than the loop's cap is what makes the read honest", async (t) => {
  const directory = await workspace(t);
  // 400 lines of 100 characters is ~40 KB; the loop keeps 8,000.
  // 400 行、每行 100 字符约 40 KB；循环只保留 8,000。
  await writeFile(join(directory, "wide.txt"), Array.from({ length: 400 }, () => "x".repeat(100)).join("\n"), "utf8");
  const read = fileTools().find((tool) => tool.name === "read_file")!;
  const result = await read.run({ name: "read_file", input: { path: "wide.txt" } }, { workspace: directory });
  assert.ok(result.output.length > 8_000, "a single window may still exceed the cap; the model is told the range");
  assert.match(result.output, /400 lines total/);
});

test("write_file refuses content that would discard most of an existing file", async (t) => {
  const directory = await workspace(t);
  const body = Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n");
  await writeFile(join(directory, "existing.ts"), body, "utf8");
  const write = fileTools().find((tool) => tool.name === "write_file")!;
  const fragment = "// __HEADER_IMPORTS__\nexport interface X { a: string }\n";

  const refused = await write.run({ name: "write_file", input: { path: "existing.ts", content: fragment } }, { workspace: directory });
  assert.equal(refused.isError, true, "a fragment must not replace the file");
  assert.match(refused.output, /would discard most of the file/);
  assert.equal(await readFile(join(directory, "existing.ts"), "utf8"), body, "the file is untouched");

  // A genuinely small replacement of a small file is still allowed. 对一个小文件做真正的小幅替换仍然允许。
  await writeFile(join(directory, "tiny.txt"), "one line", "utf8");
  const allowed = await write.run({ name: "write_file", input: { path: "tiny.txt", content: "another line" } }, { workspace: directory });
  assert.equal(allowed.isError, undefined);
});

test("the repair lane's refuse-existing mode still blocks every overwrite", async (t) => {
  const directory = await workspace(t);
  await writeFile(join(directory, "existing.ts"), "line", "utf8");
  const write = fileTools({ writeFileMode: "refuse-existing" }).find((tool) => tool.name === "write_file")!;
  const result = await write.run({ name: "write_file", input: { path: "existing.ts", content: "line" } }, { workspace: directory });
  assert.equal(result.isError, true);
  assert.match(result.output, /already exists/);
});
