/**
 * The workspace ledger and its watcher, read as a module: what the capture
 * and the readers say about a day, and what the lock layer says about a
 * holder. Each test was written from one mutation survivor and fails when
 * that single token is swapped.
 *
 * 把工作区台账与它的监听器当作一个整体来读：采集与读取器对一天怎么说，锁层对持有者怎么说。
 * 每个测试都来自一个变异存活者，在那个 token 被替换时失败。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { inspectLock, isLockLive } from "../src/main-agent/file-lock.ts";
import { pinEnv } from "./helpers/pinned-env.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { scanFiles } from "../src/main-agent/tools/recent-changes.ts";
import {
  captureWorkspaceFolder,
  LEDGER_CAPTURE_INTERVAL_MS,
  ledgerEventsFile,
  ledgerStateFile,
  localDayWindow,
  readLedgerCoverage,
  readWorkspaceBlob,
  readWorkspaceDay,
  readWorkspaceEvents,
  recordWorkspaceEvent,
} from "../src/main-agent/workspace-ledger.ts";
import { cachedGitIgnoreIndex, isNoisePath, resetNoiseCache } from "../src/main-agent/workspace-noise.ts";
import { WorkspaceWatcher } from "../src/main-agent/workspace-watch.ts";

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
  const home = await mkdtemp(join(tmpdir(), "clone-ai-ledger-coverage-home-"));
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-ledger-coverage-data-"));
  const work = join(home, "work");
  await mkdir(work);
  const stopBeforeRemoval: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const stop of stopBeforeRemoval) await stop();
    await rm(home, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { home, dataDirectory, work, stopBeforeRemoval };
}

/** Waits in short steps until the condition holds, or for about three seconds. 分小步等待直到条件成立，或等约三秒。 */
async function until(condition: () => boolean | Promise<boolean>, stepMs = 50): Promise<boolean> {
  for (let waited = 0; waited < 3_000; waited += stepMs) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return condition();
}

const dayKey = (): string => localDayWindow("today", new Date()).dayKey;

test("a capture that drops files to stay within its file cap says it was truncated", async (t) => {
  // The digest shows "at most N files per folder are tracked" from this flag.
  // A map that was already at the cap and then grew is cut back to the
  // newest files, and that cut is a truncation even though the scan itself
  // found fewer files than its own limit.
  // 摘要根据这个标记显示"每个文件夹最多跟踪 N 个文件"。已经到上限的文件表再增长时会被裁到最新的
  // 几个文件；这次裁剪是一次截断，即使扫描本身找到的文件数少于它自己的上限。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  await writeFile(join(canonical, "a.md"), "a\n", "utf8");
  await writeFile(join(canonical, "b.md"), "b\n", "utf8");

  const baseline = await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true, maxFiles: 2 });
  assert.equal(baseline.truncated, false, "two files fit the cap of two");

  await writeFile(join(canonical, "c.md"), "c\n", "utf8");
  const capped = await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true, maxFiles: 2 });
  assert.equal(capped.truncated, true, "a file was dropped to stay within the cap");
  assert.equal((await readLedgerCoverage(dataDirectory, canonical)).truncated, true);
  const state = JSON.parse(await readFile(ledgerStateFile(dataDirectory, canonical), "utf8")) as { truncated: boolean; files: Record<string, unknown> };
  assert.equal(state.truncated, true);
  assert.equal(Object.keys(state.files).length, 2);
});

test("a file saved twice in a day is one modification from its first to its last content", async (t) => {
  // The day's reader merges every save of one path into one record: the
  // first "before" and the last "after". The saves in between are not a
  // deletion, which a later record that has both sides could be mistaken for.
  // 当天的读取器把同一路径的每次保存合并成一条记录：第一个"之前"与最后一个"之后"。
  // 中间的保存不是删除——带有前后两端的后续记录可能被误认成删除。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const file = join(canonical, "a.md");
  const capture = async (content: string): Promise<void> => {
    await writeFile(file, `${content}\n`, "utf8");
    await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true });
  };

  await capture("1");
  await capture("2");
  await capture("3");

  const changes = (await readWorkspaceDay(dataDirectory, canonical, dayKey())).changes.filter((change) => change.path === "a.md");
  assert.equal(changes.length, 1, "three saves are one change");
  assert.equal(changes[0]?.change, "modified");
  assert.equal(await readWorkspaceBlob(dataDirectory, changes[0]?.before?.hash ?? ""), "1\n");
  assert.equal(await readWorkspaceBlob(dataDirectory, changes[0]?.after?.hash ?? ""), "3\n");
});

test("a file edited and put back inside the day is not reported as a change", async (t) => {
  // A save that meant nothing would pad every day; the reader drops a
  // modification whose first and last content are the same.
  // 没有意义的保存会让每一天都塞满；读取器丢掉首尾内容相同的修改。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const file = join(canonical, "b.md");
  const capture = (): Promise<unknown> => captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true });

  await writeFile(file, "same\n", "utf8");
  await capture();
  await writeFile(file, "other\n", "utf8");
  await capture();
  await writeFile(file, "same\n", "utf8");
  const touched = new Date();
  await utimes(file, touched, touched);
  await capture();

  const day = await readWorkspaceDay(dataDirectory, canonical, dayKey());
  assert.equal(day.changes.some((change) => change.path === "b.md"), false, "the file ends the day with the content it started with");
});

test("the day's operation log says when it was capped", async (t) => {
  // Once the log reaches its byte cap the writer leaves one marker and
  // nothing else. The reader must turn that marker into the flag the digest
  // shows as "the operation log for this day is truncated".
  // 日志到达字节上限后，写入方只留下一个标记，别的什么都不写。读取器必须把这个标记变成摘要里
  // 显示为"这一天的操作日志被截断"的那个标志。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const key = "2026-11-30";
  const file = ledgerEventsFile(dataDirectory, canonical, key);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ at: "2026-11-30T10:00:00.000Z", path: "notes.md", kind: "modified" })}\n${JSON.stringify({ truncated: true, at: "2026-11-30T11:00:00.000Z" })}\n`, "utf8");

  assert.deepEqual(await readWorkspaceEvents(dataDirectory, canonical, key), {
    events: [{ at: "2026-11-30T10:00:00.000Z", path: "notes.md", kind: "modified" }],
    truncated: true,
  });
});

test("editing a repository's .gitignore takes effect at once", async (t) => {
  // The ignore index is cached. A write to the repository's top-level
  // .gitignore is what makes the watcher drop the cache, so a path the owner
  // just stopped tracking is no longer recorded.
  // 忽略索引有缓存。对仓库顶层 .gitignore 的一次写入正是让监听器丢掉缓存的原因，
  // 因此所有者刚停止跟踪的路径不会再被记录。
  const { home, dataDirectory, work, stopBeforeRemoval } = await sandbox(t);
  const canonical = await realpath(work);
  try {
    await exec("git", ["init", "-q", canonical]);
  } catch {
    t.skip("git is not available");
    return;
  }
  await writeFile(join(canonical, "notes.md"), "notes\n", "utf8");
  await writeFile(join(canonical, "draft.md"), "draft\n", "utf8");
  resetNoiseCache();
  const watcher = new WorkspaceWatcher({ dataDirectory, home, folders: [canonical], dedupeMs: 100 });
  stopBeforeRemoval.push(() => watcher.close());
  await watcher.start();
  const events = async (): Promise<Array<{ path: string; kind: string }>> => (await readWorkspaceEvents(dataDirectory, canonical, dayKey())).events;
  const waitFor = async (path: string): Promise<void> => {
    await until(async () => (await events()).some((event) => event.path === path));
  };

  // The first change warms the cache: nothing is ignored yet.
  // 第一次变更让缓存变热：此时还没有任何东西被忽略。
  await writeFile(join(canonical, "draft.md"), "draft one\n", "utf8");
  await waitFor("draft.md");
  assert.equal((await events()).filter((event) => event.path === "draft.md").length, 1);

  // The owner now ignores the draft.
  // 所有者现在忽略这个草稿。
  await writeFile(join(canonical, ".gitignore"), "draft.md\n", "utf8");
  const draft = join(canonical, "draft.md");
  const refreshed = await until(async () => (await cachedGitIgnoreIndex([canonical], Date.now())).matches(draft));
  assert.equal(refreshed, true, "a .gitignore write must drop the cached ignore index");

  // A later change to the draft is not an operation any more; a change next
  // to it still is, which shows the watcher was listening all along.
  // 之后对草稿的变更不再是操作；它旁边的变更仍然是，说明监听器一直在听。
  await writeFile(draft, "draft two\n", "utf8");
  await writeFile(join(canonical, "marker.md"), "marker\n", "utf8");
  await waitFor("marker.md");
  // A draft event would be written right after the marker's; give it time to land.
  // 草稿的事件会紧跟 marker 的事件写入；给它落盘的时间。
  await new Promise((resolve) => setTimeout(resolve, 300));
  const log = await events();
  assert.equal(log.filter((event) => event.path === "draft.md").length, 1, "the draft is ignored from the .gitignore write on");
  assert.equal(log.some((event) => event.path === "marker.md"), true, "the watcher was listening the whole time");
});

test("a watcher with no folders of its own watches what the owner's turns taught, under the given home", async (t) => {
  // The daemon builds the watcher without folders: they are learned from the
  // turn ledger, where the owner's `~` means the home the daemon was given.
  // 守护进程创建监听器时不给文件夹：文件夹从回合台账里学来，所有者的 `~` 指守护进程拿到的 home。
  const { home, dataDirectory, stopBeforeRemoval } = await sandbox(t);
  const canonical = await realpath(home);
  await mkdir(join(home, "work", "proj"), { recursive: true });
  await writeFile(join(home, "work", "proj", "main.py"), "print(1)\n", "utf8");
  await appendMainAgentTurnRecord(dataDirectory, {
    id: "turn-1", text: "只读 ~/work/proj，说明项目。", status: "completed",
    startedAt: "2026-12-01T09:00:00.000Z", completedAt: "2026-12-01T09:00:05.000Z",
  });

  const watcher = new WorkspaceWatcher({ dataDirectory, home });
  stopBeforeRemoval.push(() => watcher.close());
  await watcher.start();

  const watched = watcher.watchedFolders();
  assert.equal(watched.length, 1, `one folder was learned, got: ${watched.join(", ")}`);
  assert.equal(watched[0]?.startsWith(`${canonical}/`), true, "it lies under the home the watcher was given");
});

test("a lock that is already gone is no lock, and one held by another user's process is live", async (t) => {
  // Slots are listed and then inspected one by one, and a holder may release
  // in between: a path that is no longer there is "no lock", not an error.
  // For a lock that is there, only a process that is gone makes it stale.
  // 槽位先被列出再逐个检查，持有者可能在这之间释放：已经不在的路径是"没有锁"，不是错误。
  // 对仍然存在的锁，只有属主进程已经消失才使它陈旧。
  const { home } = await sandbox(t);
  assert.equal(await inspectLock(join(home, "released-already.lock")), undefined);
  const startedAt = new Date().toISOString();
  const dead = { pid: 99_999_999, token: "token", startedAt };
  assert.equal(isLockLive({ kind: "directory", mtimeMs: Date.now(), owner: dead }), false, "a process that no longer exists leaves a stale lock");
  assert.equal(isLockLive({ kind: "directory", mtimeMs: Date.now(), owner: { ...dead, pid: process.pid } }), true);
  // Process 1 belongs to the system: this user may not signal it, and that
  // must not be read as "gone".
  // 1 号进程属于系统：本用户不能向它发信号，而这不能被读成"已消失"。
  assert.equal(isLockLive({ kind: "file", mtimeMs: Date.now(), owner: { ...dead, pid: 1 } }), true, "a process of another user is alive");
  // Caught between its creation and its owner write: live only while young.
  // 处在创建与写入属主之间：只有在足够年轻时才算存活。
  assert.equal(isLockLive({ kind: "directory", mtimeMs: Date.now() }), true);
  assert.equal(isLockLive({ kind: "directory", mtimeMs: Date.now() - 10_000 }), false);
  assert.equal(isLockLive(undefined), false);
});

test("a tracked file the owner starts ignoring leaves the ledger and is no longer recorded", async (t) => {
  // A path that becomes gitignored is dropped from the folder's map on the
  // next capture and counted as filtered. Keeping it would file every later
  // edit of a file the owner explicitly excluded.
  // 变成被 git 忽略的路径在下一次采集时从文件夹的文件表里移除，并计入过滤数。留着它，
  // 所有者明确排除的文件之后的每次编辑都会被记下来。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  try {
    await exec("git", ["init", "-q", canonical]);
  } catch {
    t.skip("git is not available");
    return;
  }
  await writeFile(join(canonical, "a.md"), "a\n", "utf8");
  await writeFile(join(canonical, "secret.md"), "first\n", "utf8");
  await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true });
  await writeFile(join(canonical, ".gitignore"), "secret.md\n", "utf8");
  resetNoiseCache();
  await writeFile(join(canonical, "secret.md"), "second\n", "utf8");

  const second = await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true });

  assert.ok((second.filtered ?? 0) >= 1, "the edit of an ignored file is counted as filtered");
  assert.equal(second.changes >= 1, true, "the .gitignore the owner just wrote is itself a new file");
  const state = JSON.parse(await readFile(ledgerStateFile(dataDirectory, canonical), "utf8")) as { files: Record<string, unknown> };
  assert.equal("secret.md" in state.files, false, "the ignored file left the map");
  assert.equal("a.md" in state.files, true);
  assert.equal((await readWorkspaceDay(dataDirectory, canonical, dayKey())).changes.some((change) => change.path === "secret.md"), false);
});

test("after the baseline a capture asks Spotlight for what changed instead of walking the folder again", { skip: process.platform === "darwin" ? false : "Spotlight exists only on macOS" }, async (t) => {
  // The baseline walks the whole folder once. Later captures ask Spotlight
  // instead of walking again, so what Spotlight sees and a walk cannot is
  // still recorded: a file reached through a directory link, which the walk
  // never enters.
  // 基线把整个文件夹遍历一次。之后的采集问 Spotlight 而不是再遍历，因此 Spotlight 看得见、
  // 遍历看不见的东西仍会被记录：经由目录链接到达的文件，遍历从不进入它。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const real = join(canonical, "real");
  await mkdir(real);
  await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true });
  await writeFile(join(real, "notes.md"), "added after the baseline\n", "utf8");
  await symlink(real, join(canonical, "link"), "dir");
  const throughLink = join(canonical, "link", "notes.md");
  // A stand-in for mdfind, first on PATH for this test only.
  // 一个 mdfind 的替身，仅在本测试中排在 PATH 最前。
  const bin = join(home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "mdfind"), `#!/bin/sh\nprintf '%s\\n' '${throughLink}'\n`, { mode: 0o755 });
  pinEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });

  const capture = await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, force: true });

  assert.equal(capture.changes, 1, "the file Spotlight reported was recorded");
  assert.deepEqual((await readWorkspaceDay(dataDirectory, canonical, dayKey())).changes.map((change) => change.path), ["link/notes.md"]);
});

test("a capture is due again exactly one interval after the last one", async (t) => {
  // The interval is inclusive: at the interval the folder is captured, not
  // one millisecond later.
  // 间隔是包含边界的：恰好到一个间隔时就采集，而不是再等一毫秒。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  await writeFile(join(work, "notes.md"), "notes\n", "utf8");
  const first = new Date("2026-01-02T08:00:00.000Z");
  await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, now: first, force: true });

  const skipped = await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, now: new Date(first.getTime() + LEDGER_CAPTURE_INTERVAL_MS - 1) });
  assert.equal(skipped.captured, false, "just before the interval the folder is left alone");
  const due = await captureWorkspaceFolder({ dataDirectory, folder: canonical, home, now: new Date(first.getTime() + LEDGER_CAPTURE_INTERVAL_MS) });
  assert.equal(due.captured, true);
});

test("a removal is an operation the ledger keeps", async (t) => {
  // The watcher records that something changed and how: created, modified
  // or removed. A deleted file survives only here, so dropping removals
  // loses every deletion of the day.
  // 监听器记录发生过什么以及方式：创建、修改或移除。被删除的文件只在这里留下痕迹，
  // 丢掉移除就丢了这一天的每一次删除。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const at = new Date().toISOString();
  const record = (path: string, kind: "created" | "modified" | "removed"): Promise<boolean> =>
    recordWorkspaceEvent({ dataDirectory, folder: canonical, event: { at, path, kind } });

  assert.equal(await record("gone.md", "removed"), true);
  assert.equal(await record("new.md", "created"), true);
  assert.equal(await record("same.md", "modified"), true);
  // Within one instant the log is ordered by path.
  // 同一时刻内的日志按路径排序。
  assert.deepEqual(await readWorkspaceEvents(dataDirectory, canonical, localDayWindow("today", new Date()).dayKey), {
    events: [
      { at, path: "gone.md", kind: "removed" },
      { at, path: "new.md", kind: "created" },
      { at, path: "same.md", kind: "modified" },
    ],
    truncated: false,
  });
});

test("the day the operation log reached its byte cap is marked as capped", async (t) => {
  // The writer leaves one marker when the log is already at its size cap.
  // The marker only helps if it says the day was capped.
  // 日志已经到字节上限时，写入方留下一个标记。只有当它说明这一天被截断时才有用。
  const { home, dataDirectory, work } = await sandbox(t);
  const canonical = await realpath(work);
  const key = "2026-11-30";
  const file = ledgerEventsFile(dataDirectory, canonical, key);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ at: "2026-11-30T10:00:00.000Z", path: "notes.md", kind: "modified" })}\n`, "utf8");
  // Two mebibytes of padding, ending in a newline so the marker lands on its own line.
  // 两 MiB 的填充，以换行结尾，使标记落在自己的一行上。
  await truncate(file, 2 * 1024 * 1024);
  await writeFile(file, "\n", { flag: "a" });
  assert.equal(await recordWorkspaceEvent({ dataDirectory, folder: canonical, event: { at: "2026-11-30T11:00:00.000Z", path: "later.md", kind: "created" } }), false);

  const day = await readWorkspaceEvents(dataDirectory, canonical, key);
  assert.deepEqual(day.events, [{ at: "2026-11-30T10:00:00.000Z", path: "notes.md", kind: "modified" }]);
  assert.equal(day.truncated, true);
});

test("a path with an empty segment is noise", () => {
  // A doubled separator or a trailing one names no file the owner wrote.
  // 重复的分隔符或结尾的分隔符指的不是所有者写下的任何文件。
  const root = "/Users/example/work";
  assert.equal(isNoisePath(`${root}/src//main.ts`, root), true);
  assert.equal(isNoisePath(`${root}/`, root), true);
  assert.equal(isNoisePath(`${root}/src/main.ts`, root), false);
});
