import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  acquireMainAgentSlot,
  MainAgentCapacityError,
  mainAgentSlotsDirectory,
  withMainAgentSlot,
} from "../src/main-agent/main-agent-slots.ts";
import type { MainAgentCapacitySnapshot } from "../src/main-agent/main-agent-capacity.ts";
import type { MainAgentSlotOptions } from "../src/main-agent/main-agent-slots.ts";

function snapshot(limit: number): MainAgentCapacitySnapshot {
  return {
    cpuCount: 8,
    loadAverage1m: 0,
    freeMemoryMb: 8_192,
    totalMemoryMb: 16_384,
    limit,
    pinned: false,
    reason: "test",
  };
}

/**
 * Every acquisition through this helper carries a bound of thirty seconds.
 * A queued turn waits until a slot frees, and nothing would end that wait if
 * a released slot were never removed. The bound's timer keeps the event loop
 * alive on purpose: when it fires, the wait rejects with
 * MainAgentCapacityError and the test fails; a bound that lets the loop drain
 * only gets the test cancelled as "still pending", which says nothing about
 * the code.
 * 经由这个 helper 的每次获取都带三十秒的期限。排队的回合等到有槽位释放，如果释放的槽位
 * 从未被移除，没有什么能结束这次等待。期限的计时器刻意让事件循环保持存活：到期时等待以
 * MainAgentCapacityError 拒绝，测试失败；让循环空掉的期限只会让测试被当作"仍在等待"取消，
 * 那说明不了代码的任何问题。
 */
const SLOT_WAIT_MS = 30_000;
function acquireSlot(directory: string, options: MainAgentSlotOptions = {}): Promise<() => Promise<void>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SLOT_WAIT_MS);
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal]);
  return acquireMainAgentSlot(directory, { ...options, signal }).finally(() => clearTimeout(timer));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("a third turn waits for a slot and starts when one is released", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-slots-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));

  const first = await acquireSlot(directory, { sample: () => snapshot(2), pollMs: 20 });
  const second = await acquireSlot(directory, { sample: () => snapshot(2), pollMs: 20 });
  let thirdStarted = false;
  let waits = 0;
  const third = acquireSlot(directory, {
    sample: () => snapshot(2),
    pollMs: 20,
    onWait: () => { waits += 1; },
  }).then((release) => {
    thirdStarted = true;
    return release;
  });
  await delay(120);
  assert.equal(thirdStarted, false, "the third turn must not start above the limit");
  assert.ok(waits > 0, "a queued turn reports that it is waiting");
  await first();
  const thirdRelease = await third;
  assert.equal(thirdStarted, true);
  await second();
  await thirdRelease();

  const fourth = await acquireSlot(directory, { sample: () => snapshot(2), pollMs: 20 });
  await fourth();
});

test("aborting the wait rejects without taking a slot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-slots-abort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const held = await acquireSlot(directory, { sample: () => snapshot(1), pollMs: 20 });
  const controller = new AbortController();
  const waiting = acquireSlot(directory, {
    sample: () => snapshot(1),
    signal: controller.signal,
    pollMs: 20,
  });
  controller.abort();
  await assert.rejects(waiting, MainAgentCapacityError);
  await held();
  const after = await acquireSlot(directory, { sample: () => snapshot(1), pollMs: 20 });
  await after();
});

test("a queued turn with a live signal waits for the slot instead of failing", async (t) => {
  // The early reject in waitBeforeRetry is for an ABORTED signal. Firing it
  // on a signal that is merely present (`aborted === false`) fails every queued
  // request the moment the pool is full, although the owner cancelled nothing.
  // waitBeforeRetry 里的提前拒绝针对的是已中止的 signal。若它在 signal 仅仅存在
  // （`aborted === false`）时触发，槽位池一满，每个排队的请求都会立即失败，而所有者并没有取消任何东西。
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-slots-live-signal-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const held = await acquireSlot(directory, { sample: () => snapshot(1), pollMs: 20 });
  const controller = new AbortController();
  let settled: "pending" | "admitted" | "rejected" = "pending";
  let failure: unknown;
  const waiting = acquireSlot(directory, { sample: () => snapshot(1), pollMs: 20, signal: controller.signal }).then(
    (release) => { settled = "admitted"; return release; },
    (error: unknown) => { settled = "rejected"; failure = error; return undefined; },
  );
  await delay(60);
  assert.equal(settled, "pending", "a signal nobody aborted must not be read as a cancellation");
  await held();
  const release = await waiting;
  assert.equal(settled, "admitted", `the queued turn must take the freed slot, saw ${String(failure)}`);
  assert.ok(release !== undefined, "an admitted turn gets a release function");
  await release();
});

test("a slot whose owner is gone is reclaimed instead of shrinking the pool", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-slots-stale-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const slots = mainAgentSlotsDirectory(directory);
  await mkdir(slots, { recursive: true });
  const stale = join(slots, "slot-0");
  await writeFile(stale, "99999999\n", "utf8");

  const release = await acquireSlot(directory, { sample: () => snapshot(1), pollMs: 20 });
  // The stale file is replaced by the current directory form with our pid.
  // 陈旧文件被替换成当前目录形式，属主是我们的 pid。
  const owner = JSON.parse(await readFile(join(stale, "owner"), "utf8")) as { pid: number; token: string };
  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.token, "string");
  await release();
});

test("a shrinking limit stops admitting new turns into freed low indices", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-slots-shrink-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let limit = 3;
  const sample = (): MainAgentCapacitySnapshot => snapshot(limit);
  const first = await acquireSlot(directory, { sample, pollMs: 20 });
  const second = await acquireSlot(directory, { sample, pollMs: 20 });
  const third = await acquireSlot(directory, { sample, pollMs: 20 });

  limit = 2;
  await first();
  let admitted = false;
  const waiting = acquireSlot(directory, { sample, pollMs: 20 }).then((release) => {
    admitted = true;
    return release;
  });
  await delay(120);
  // Two slots are still live, so the freed low index must not be reused.
  // 仍有两个存活槽位，因此刚释放的低编号不能被复用。
  assert.equal(admitted, false, "a shrink must count every live slot, not only indices below the limit");
  await second();
  const release = await waiting;
  assert.equal(admitted, true);
  await release();
  await third();
});

test("withMainAgentSlot frees the slot when the turn throws", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-slots-throw-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    withMainAgentSlot(directory, async () => {
      throw new Error("boom");
    }, { sample: () => snapshot(1), pollMs: 20 }),
    /boom/,
  );
  const release = await acquireSlot(directory, { sample: () => snapshot(1), pollMs: 20 });
  await release();
});
