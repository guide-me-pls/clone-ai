import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fileTools } from "../../src/workers/native-worker-factory.ts";

// Invalid Python syntax must be refused before touching the file on disk so a
// broken write_file never leaves tests/ uncollectable.
// 非法 Python 语法必须在触碰磁盘文件之前被拒绝，避免一次写坏的 `write_file` 让 tests/ 无法收集。

test("write_file and edit_file refuse syntactically invalid Python without writing to disk", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-py-syntax-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const goodFile = join(dir, "good.py");
  await writeFile(goodFile, "value = 30\n", "utf8");

  const write = fileTools().find((tool) => tool.name === "write_file")!;
  const edit = fileTools().find((tool) => tool.name === "edit_file")!;

  const badWrite = await write.run(
    { name: "write_file", input: { path: join(dir, "bad.py"), content: "from pkg import A if False else B\n" } },
    { workspace: dir },
  );
  assert.equal(badWrite.isError, true);
  assert.match(badWrite.output, /Python syntax error/);
  await assert.rejects(readFile(join(dir, "bad.py"), "utf8"), { code: "ENOENT" });

  const badEdit = await edit.run(
    { name: "edit_file", input: { path: "good.py", old_text: "30", new_text: "if:" } },
    { workspace: dir },
  );
  assert.equal(badEdit.isError, true);
  assert.equal(await readFile(goodFile, "utf8"), "value = 30\n", "existing file stays intact on refused syntax");

  const okEdit = await edit.run(
    { name: "edit_file", input: { path: "good.py", old_text: "30", new_text: "31" } },
    { workspace: dir },
  );
  assert.notEqual(okEdit.isError, true);
  assert.equal(await readFile(goodFile, "utf8"), "value = 31\n");
});
