/**
 * Regression contracts for the agent-tools discovery fast path: a canonical
 * walk root is checked with folded string prefixes (no per-directory realpath),
 * and search_text reads candidates with bounded read-ahead — while protected
 * directories, symlinks into them, output order and the result cap stay the
 * same as the sequential walk.
 *
 * agent-tools 检索快路径的回归契约：canonical 遍历起点改用折叠字符串前缀判断
 * （不再逐目录 realpath），search_text 用有界预读读取候选文件——但受保护目录、指向
 * 它们的符号链接、输出顺序与结果上限仍与串行遍历完全一致。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { nextSearchReadWindow, runTool, searchReadCap } from "../../src/mcp/agent-tools-server.ts";

test("read-ahead is capped by machine cores, load and memory", () => {
  const GB = 1024 ** 3;
  assert.equal(searchReadCap({ cores: 2, loadAverage1m: 0, totalMemoryBytes: 8 * GB }), 1);
  assert.equal(searchReadCap({ cores: 8, loadAverage1m: 8, totalMemoryBytes: 16 * GB }), 1);
  assert.equal(searchReadCap({ cores: 8, loadAverage1m: 4.5, totalMemoryBytes: 16 * GB }), 2);
  assert.equal(searchReadCap({ cores: 4, loadAverage1m: 0.2, totalMemoryBytes: 8 * GB }), 2);
  assert.equal(searchReadCap({ cores: 8, loadAverage1m: 0.5, totalMemoryBytes: 16 * GB }), 4);
  assert.equal(searchReadCap({ cores: 8, loadAverage1m: 0.5, totalMemoryBytes: 2 * GB }), 2);
  assert.equal(searchReadCap({ cores: 32, loadAverage1m: 1, totalMemoryBytes: 64 * GB }), 8);
});

test("the read window starts serial, grows only on fast reads and backs off on slow reads", () => {
  assert.equal(nextSearchReadWindow(1, 8, 0.5), 2);
  assert.equal(nextSearchReadWindow(4, 8, 10), 4);
  assert.equal(nextSearchReadWindow(4, 8, 25), 2);
  assert.equal(nextSearchReadWindow(3, 8, 30), 1);
  assert.equal(nextSearchReadWindow(1, 8, 30), 1);
  assert.equal(nextSearchReadWindow(8, 8, 1), 8);
  assert.equal(nextSearchReadWindow(2, 2, 1), 2);
});

test("a canonical walk root still excludes protected dirs and symlinks into them", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agent-tools-fast-home-")));
  t.after(async () => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_rsa"), "needle secret\n");
  await mkdir(join(home, "project"), { recursive: true });
  await writeFile(join(home, "project", "a.txt"), "needle visible\n");
  await symlink(join(home, ".ssh"), join(home, "project", "ssh-link"));

  const searched = await runTool("search_text", { query: "needle", path: home }, { home });
  assert.match(searched.text, /project\/a\.txt/);
  assert.doesNotMatch(searched.text, /id_rsa|ssh-link/);

  const found = await runTool("find_files", { pattern: "**/*", path: home }, { home });
  assert.match(found.text, /project\/a\.txt/);
  assert.doesNotMatch(found.text, /id_rsa|ssh-link|\.ssh/);

  // A named symlink into the protected directory is still refused. 点名指向受保护目录的符号链接仍会被拒绝。
  const direct = await runTool("search_text", { query: "needle", path: join(home, "project", "ssh-link") }, { home });
  assert.equal(direct.isError, true);
  assert.match(direct.text, /protected/);
});

test("read-ahead keeps deterministic walk order and the maxResults cap", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-tools-fast-search-")));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const names: string[] = [];
  for (let index = 0; index < 40; index += 1) {
    const name = `f${String(index).padStart(2, "0")}.txt`;
    names.push(name);
    await writeFile(join(root, name), `line\nneedle ${index}\n`);
  }

  const first = await runTool("search_text", { query: "needle", path: root, maxResults: 100 }, { home: root });
  const second = await runTool("search_text", { query: "needle", path: root, maxResults: 100 }, { home: root });
  assert.equal(first.text, second.text);
  assert.deepEqual(
    first.text.split("\n").map((line) => line.split(":")[0]),
    names,
  );

  const capped = await runTool("search_text", { query: "needle", path: root, maxResults: 3 }, { home: root });
  assert.deepEqual(
    capped.text.split("\n").slice(0, 3).map((line) => line.split(":")[0]),
    names.slice(0, 3),
  );
  assert.match(capped.text, /stopped at 3 matches/);
  assert.equal(capped.text.split("\n").filter((line) => line.startsWith("f")).length, 3);
});
