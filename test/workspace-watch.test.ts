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

const exec = promisify(execFile);

async function sandbox(t: TestContext): Promise<{ home: string; dataDirectory: string; work: string }> {
  const home = await mkdtemp(join(tmpdir(), "clone-watch-home-"));
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-watch-data-"));
  const work = join(home, "work");
  await mkdir(work, { recursive: true });
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { home, dataDirectory, work };
}

/**
 * The shortest wait for an event, and the largest. An event is a few short
 * system calls and, in a repository, one git read; on 2026-12-01 the slowest
 * read seen took 16.6 launches and the nightly script took 204, which is
 * where the multiple comes from. No loaded pair of one launch and one event
 * has been measured for this file.
 * 等待一个事件的最短时间与最长时间。一次事件只是几个很短的系统调用，在仓库里再加一次 git
 * 读取；2026-12-01 见过的最慢一次读取花掉 16.6 次启动，夜间脚本花掉 204 次，倍数由此而来。
 * 这个文件还没有在负载下量过"一次启动与一个事件"的成对数据。
 */
const WAIT_FLOOR_MS = 3_000;
const WAIT_CEILING_MS = 600_000;
const WAIT_LAUNCHES = 1_000;

/**
 * The primer and how often it is written again while no event of its has
 * appeared. The interval can only change how many times the primer is
 * written; the limit alone can fail a test.
 * 引子文件，以及在没有出现它的事件时重写它的间隔。这个间隔只会改变引子被写多少次；能让测试
 * 失败的只有上限。
 */
const PRIMER = "ready.md";
const PRIMER_INTERVAL_MS = 500;
const POLL_MS = 50;

interface EventLimit {
  ms: number;
  launchMs: number;
}

/** How long an event may take, from what one launch cost right before. 一次事件最多可以多久，来自紧接着之前一次启动的开销。 */
function eventLimitMs(oneLaunchMs: number): number {
  // Rounded up: `performance.now()` has fractions, and a limit that is not
  // a whole number of milliseconds has no meaning to compare a clock with.
  // 向上取整：`performance.now()` 带小数，而不是整数毫秒的上限拿来与时钟比较没有意义。
  const scaled = Math.max(WAIT_FLOOR_MS, Math.ceil(oneLaunchMs * WAIT_LAUNCHES));
  return Math.min(WAIT_CEILING_MS, scaled);
}

/** The time one cheap child needs right now. 此刻启动一个廉价子进程需要的时间。 */
function launchMs(): Promise<number> {
  const started = performance.now();
  return exec(process.execPath, ["-e", ""]).then(() => performance.now() - started);
}

let measured: Promise<EventLimit> | undefined;

/** The wait limit of this file, measured once and shared by every wait. 本文件的等待上限，只量一次，每次等待共用。 */
function eventLimit(): Promise<EventLimit> {
  measured ??= launchMs().then((launch) => ({ ms: eventLimitMs(launch), launchMs: launch }));
  return measured;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dayEvents(dataDirectory: string, folder: string): Promise<WorkspaceOperationEvent[]> {
  return readWorkspaceEvents(dataDirectory, folder, localDayWindow("today", new Date()).dayKey).then((day) => day.events);
}

/**
 * Writes the primer again and again until the day's events hold one for it.
 * `fs.watch` returns before its stream delivers, and a change made in that
 * window is never delivered: on 2026-12-01 the first write of "a created
 * file becomes one operation record" was lost in 9 of 80 runs of the test
 * alone at a load average of 29-32, and in 37 of 94 runs of its steps
 * looped, while a second stream on the folder saw nothing either. So a test
 * writes what it asserts on only after this returns. No assertion reads the
 * primer, which is why writing it again is always harmless.
 * 屡次写入引子，直到当天的事件里有一条是它的。`fs.watch` 在它的流开始送达之前就返回，而在这个
 * 窗口里做的改动永远不会被送达：2026-12-01，"a created file becomes one operation record" 的
 * 第一次写入在该测试单独运行的 80 次里丢了 9 次（负载均值 29–32），把它的步骤循环运行则丢了
 * 94 次中的 37 次，同时文件夹上的第二条流也什么都没看到。所以测试只有在这之后才写它要断言的
 * 内容。没有断言读引子，所以重写它永远无害。
 */
async function awaitLiveStream(dataDirectory: string, folder: string): Promise<void> {
  const limit = await eventLimit();
  const deadline = Date.now() + limit.ms;
  for (;;) {
    await writeFile(join(folder, PRIMER), `${Date.now()}\n`, "utf8");
    const nextPrimer = Date.now() + PRIMER_INTERVAL_MS;
    for (;;) {
      const events = await dayEvents(dataDirectory, folder);
      if (events.some((event) => event.path === PRIMER)) return;
      if (Date.now() > deadline) {
        throw new Error(`the watcher delivered no event for ${PRIMER} within ${limit.ms} ms, the limit derived from a launch of ${limit.launchMs.toFixed(0)} ms; the day holds ${JSON.stringify(events)}`);
      }
      if (Date.now() >= nextPrimer) break;
      await pause(POLL_MS);
    }
  }
}

/**
 * Waits until the day's events satisfy the predicate, or until the limit
 * that follows one launch has passed. An event that does not arrive in time
 * is an error that names the launch and the limit, not a count for the
 * caller to assert on.
 * 等到当天的事件满足断言条件，或者跟随一次启动的上限过去。没有按时到来的事件是一条点明启动
 * 与上限的错误，而不是留给调用方去断言的计数。
 */
async function waitForEvents(
  dataDirectory: string,
  folder: string,
  predicate: (events: WorkspaceOperationEvent[]) => boolean,
): Promise<WorkspaceOperationEvent[]> {
  const limit = await eventLimit();
  const deadline = Date.now() + limit.ms;
  for (;;) {
    const events = await dayEvents(dataDirectory, folder);
    if (predicate(events)) return events;
    if (Date.now() > deadline) {
      throw new Error(`no event this test waits for within ${limit.ms} ms, the limit derived from a launch of ${limit.launchMs.toFixed(0)} ms; the day holds ${JSON.stringify(events)}`);
    }
    await pause(POLL_MS);
  }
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
  const { home, dataDirectory, work } = await sandbox(t);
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
  t.after(() => watcher.close());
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
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const watcher = new WorkspaceWatcher({ dataDirectory, home, folders: [canonical] });
  t.after(() => watcher.close());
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
  const { home, dataDirectory, work } = await sandbox(t);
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
  t.after(() => watcher.close());
  await watcher.start();
  await awaitLiveStream(dataDirectory, canonical);

  await writeFile(join(canonical, "draft.md"), "draft changed\n", "utf8");
  await writeFile(join(canonical, "notes.md"), "notes changed\n", "utf8");
  const events = await waitForEvents(dataDirectory, canonical, (list) => list.some((event) => event.path === "notes.md"));
  assert.equal(events.some((event) => event.path === "draft.md"), false);
  assert.equal(events.some((event) => event.path === "notes.md"), true);
});
