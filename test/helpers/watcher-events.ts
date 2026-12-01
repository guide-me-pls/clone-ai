/**
 * What a test needs before it asserts on an event the workspace watcher
 * records.
 *
 * `fs.watch` returns before the FSEvents stream delivers, and a change made
 * in that window is never delivered. On 2026-12-01 the first write of "a
 * created file becomes one operation record" was lost in 9 of 80 runs of the
 * test alone at a load average of 29-32, and in 37 of 94 runs of its steps
 * looped, while a second stream on the folder saw nothing either; "editing a
 * repository's .gitignore takes effect at once" failed the same way in 5 of
 * 70 runs at a load average of 13-19. So a test calls `awaitLiveStream` first
 * and writes what it asserts on only after it returns. The wait for an event
 * follows one measured launch, never a fixed number of seconds.
 *
 * 测试在对工作区监听器记录的事件下断言之前所需要的东西。
 *
 * `fs.watch` 在 FSEvents 流开始送达之前就返回，而在这个窗口里做的改动永远不会被送达。
 * 2026-12-01，"a created file becomes one operation record" 的第一次写入在该测试单独运行的
 * 80 次里丢了 9 次（负载均值 29–32），把它的步骤循环运行则丢了 94 次中的 37 次，同时文件夹上的
 * 第二条流也什么都没看到；"editing a repository's .gitignore takes effect at once" 以同样的
 * 方式在负载均值 13–19 时的 70 次运行里失败了 5 次。所以测试先调用 `awaitLiveStream`，之后才写
 * 它要断言的内容。等待事件的时间跟随一次实测的启动，从不固定为若干秒。
 */
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { localDayWindow, readWorkspaceEvents, type WorkspaceOperationEvent } from "../../src/main-agent/workspace-ledger.ts";

const exec = promisify(execFile);

/**
 * The shortest wait for an event, and the largest. An event is a few short
 * system calls and, in a repository, one git read; on 2026-12-01 the slowest
 * read seen took 16.6 launches and the nightly script took 204, which is
 * where the multiple comes from. No loaded pair of one launch and one event
 * has been measured for a watcher test.
 * 等待一个事件的最短时间与最长时间。一次事件只是几个很短的系统调用，在仓库里再加一次 git
 * 读取；2026-12-01 见过的最慢一次读取花掉 16.6 次启动，夜间脚本花掉 204 次，倍数由此而来。
 * 监听器测试还没有在负载下量过"一次启动与一个事件"的成对数据。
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
export function eventLimitMs(oneLaunchMs: number): number {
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

/** The wait limit, measured once and shared by every wait of this file. 等待上限，只量一次，本文件的每次等待共用。 */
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
 * Only after this returns can a test be sure that the watcher's stream
 * delivers. No assertion may read the primer, which is why writing it again
 * is always harmless.
 * 屡次写入引子，直到当天的事件里有一条是它的。只有在这之后，测试才能确定监听器的流在送达。
 * 没有断言可以读引子，所以重写它永远无害。
 */
export async function awaitLiveStream(dataDirectory: string, folder: string): Promise<void> {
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
 * Waits in short steps until the condition holds, or until the limit that
 * follows one launch has passed; it answers whether the condition held.
 * 分小步等待直到条件成立，或者跟随一次启动的上限过去；返回条件是否成立。
 */
export async function waitUntil(condition: () => boolean | Promise<boolean>): Promise<boolean> {
  const limit = await eventLimit();
  const deadline = Date.now() + limit.ms;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() > deadline) return false;
    await pause(POLL_MS);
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
export async function waitForEvents(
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
