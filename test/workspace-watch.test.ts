/**
 * The watcher records that an operation happened, skips generated paths, and
 * coalesces the burst a single save produces. It never reads content.
 * 监听器记录"发生过操作"，跳过生成路径，并合并一次保存产生的爆发。它绝不读取内容。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { resetNoiseCache } from "../src/main-agent/workspace-noise.ts";
import { WorkspaceWatcher } from "../src/main-agent/workspace-watch.ts";
import { localDayWindow, readWorkspaceEvents, type WorkspaceOperationEvent } from "../src/main-agent/workspace-ledger.ts";
import { awaitLiveStream, eventLimitMs, waitForEvents } from "./helpers/watcher-events.ts";

const exec = promisify(execFile);

/**
 * The folders a test works in, and the writers it started. A writer is stopped
 * before the folders go: `after` hooks run in the order they were registered,
 * so one a test adds later runs after the removal, and a watcher that is still
 * alive during the removal records the removal of the folder it watches into
 * the directory being removed.
 * 测试工作的文件夹，以及它启动的写者。写者在文件夹被删除之前先停下：`after` 钩子按注册顺序
 * 运行，测试随后添加的钩子会在删除之后才运行，而删除期间仍然活着的监听器会把它所监听的
 * 文件夹被删除这件事，记录进正在被删除的那个目录。
 */
type Sandbox = {
  home: string;
  dataDirectory: string;
  work: string;
  stopBeforeRemoval: Array<() => Promise<void>>;
};

async function sandbox(t: TestContext): Promise<Sandbox> {
  const home = await mkdtemp(join(tmpdir(), "clone-watch-home-"));
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-watch-data-"));
  const work = join(home, "work");
  await mkdir(work, { recursive: true });
  const stopBeforeRemoval: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const stop of stopBeforeRemoval) await stop();
    await rm(home, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { home, dataDirectory, work, stopBeforeRemoval };
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dayEvents(dataDirectory: string, folder: string): Promise<WorkspaceOperationEvent[]> {
  return readWorkspaceEvents(dataDirectory, folder, localDayWindow("today", new Date()).dayKey).then((day) => day.events);
}

test("the limit on an event follows what one launch costs", () => {
  assert.equal(eventLimitMs(1), 3_000, "a launch below the floor keeps the floor");
  assert.equal(eventLimitMs(28), 28_000);
  // A launch measured with fractions, as performance.now() measures it.
  // 一次按 performance.now() 的方式带着小数测出来的启动。
  assert.equal(eventLimitMs(40.976541), 40_977, "a measured launch is rounded up to a whole number of milliseconds");
  // A launch measured in the burst at the start of a suite (1 228, 1 781 and
  // 1 999 ms were seen on 2026-12-01) must not open a wait of many minutes.
  // 在套件启动的突发中测到的一次启动（2026-12-01 见到 1 228、1 781 与 1 999 毫秒）不得打开
  // 好几分钟的等待。
  assert.equal(eventLimitMs(1_228), 600_000, "the ceiling holds on a loaded machine");
  assert.equal(eventLimitMs(599), 599_000, "below the ceiling the multiple applies");
});

test("a created file becomes one operation record, and a save burst stays one", async (t) => {
  const { home, dataDirectory, work, stopBeforeRemoval } = await sandbox(t);
  const canonical = await realpath(work);
  // A window of 1 s left 700 ms between the two writes of the burst, and
  // dedupe compares the moments at which the handler processes them.
  // 1 秒的窗口给连续保存的两次写入只留下 700 毫秒，而去重比较的是处理器处理它们各自的时刻。
  const watcher = new WorkspaceWatcher({
    dataDirectory,
    home,
    folders: [canonical],
    dedupeMs: 10_000,
  });
  stopBeforeRemoval.push(() => watcher.close());
  await watcher.start();
  assert.deepEqual(watcher.watchedFolders(), [canonical]);
  await awaitLiveStream(dataDirectory, canonical);

  await writeFile(join(canonical, "notes.md"), "one\n", "utf8");
  const events = await waitForEvents(dataDirectory, canonical, (list) => list.some((event) => event.path === "notes.md"));
  assert.equal(events.filter((event) => event.path === "notes.md").length, 1);
  assert.equal(events.find((event) => event.path === "notes.md")?.kind, "created");

  // A second write inside the dedupe window is the same operation. 去重窗口内的第二次写入是同一操作。
  await writeFile(join(canonical, "notes.md"), "two\n", "utf8");
  await pause(300);
  const after = await dayEvents(dataDirectory, canonical);
  assert.equal(after.filter((event) => event.path === "notes.md").length, 1);
});

test("generated files and directories never reach the operation log", async (t) => {
  const { home, dataDirectory, work, stopBeforeRemoval } = await sandbox(t);
  const canonical = await realpath(work);
  const watcher = new WorkspaceWatcher({ dataDirectory, home, folders: [canonical] });
  stopBeforeRemoval.push(() => watcher.close());
  await watcher.start();
  await awaitLiveStream(dataDirectory, canonical);

  await writeFile(join(canonical, "notes.md"), "work\n", "utf8");
  await waitForEvents(dataDirectory, canonical, (list) => list.some((event) => event.path === "notes.md"));

  await writeFile(join(canonical, ".DS_Store"), "junk", "utf8");
  await writeFile(join(canonical, "debug.log"), "junk\n", "utf8");
  await writeFile(join(canonical, "state.tmp"), "junk\n", "utf8");
  await mkdir(join(canonical, "node_modules"), { recursive: true });
  await writeFile(join(canonical, "node_modules", "pkg.md"), "junk\n", "utf8");
  await pause(500);

  const paths = (await dayEvents(dataDirectory, canonical)).map((event) => event.path);
  assert.equal(paths.some((path) => path === ".DS_Store"), false);
  assert.equal(paths.some((path) => path === "debug.log"), false);
  assert.equal(paths.some((path) => path === "state.tmp"), false);
  assert.equal(paths.some((path) => path.startsWith("node_modules/")), false);
});

test("a repository's gitignored path is not recorded", async (t) => {
  const { home, dataDirectory, work, stopBeforeRemoval } = await sandbox(t);
  const canonical = await realpath(work);
  try {
    await exec("git", ["init", "-q", canonical]);
    await exec("git", ["-C", canonical, "config", "user.email", "test@example.com"]);
    await exec("git", ["-C", canonical, "config", "user.name", "test"]);
  } catch {
    t.skip("git is not available");
    return;
  }
  await writeFile(join(canonical, ".gitignore"), "draft.md\n", "utf8");
  await writeFile(join(canonical, "notes.md"), "notes\n", "utf8");
  // The index lists the ignored paths that exist when it is loaded, so the
  // ignored file exists before the watcher starts and is only changed after
  // it. Creating it after `start()` passed at idle only because git's first
  // scan came a few milliseconds later.
  // 索引列出的是加载时已存在的被忽略路径，所以被忽略的文件在监听器启动之前就存在，之后只是
  // 修改它。在 `start()` 之后才创建它，在空闲时能通过，只是因为 git 的第一次扫描晚了几毫秒。
  await writeFile(join(canonical, "draft.md"), "draft\n", "utf8");
  resetNoiseCache();
  const watcher = new WorkspaceWatcher({ dataDirectory, home, folders: [canonical], dedupeMs: 1_000 });
  stopBeforeRemoval.push(() => watcher.close());
  await watcher.start();
  await awaitLiveStream(dataDirectory, canonical);

  await writeFile(join(canonical, "draft.md"), "draft changed\n", "utf8");
  await writeFile(join(canonical, "notes.md"), "notes changed\n", "utf8");
  const events = await waitForEvents(dataDirectory, canonical, (list) => list.some((event) => event.path === "notes.md"));
  assert.equal(events.some((event) => event.path === "draft.md"), false);
  assert.equal(events.some((event) => event.path === "notes.md"), true);
});
