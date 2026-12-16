import assert from "node:assert/strict";
import test from "node:test";

import { CapacityGate, computeCapacity, parseVmStatReclaimableBytes, type CapacitySnapshot } from "../src/core/capacity.ts";

test("capacity is bound by CPU first on a small, idle machine", () => {
  const snapshot = computeCapacity({
    cpuCount: 4,
    loadAverage1m: 0.1,
    freeMemoryBytes: 16 * 1024 * 1024 * 1024,
    totalMemoryBytes: 16 * 1024 * 1024 * 1024,
  });
  assert.equal(snapshot.limit, 3);
  assert.match(snapshot.reason, /CPU/);
  assert.equal(snapshot.pinned, false);
});

test("capacity is bound by free memory when memory is scarce", () => {
  const snapshot = computeCapacity({
    cpuCount: 16,
    loadAverage1m: 0.2,
    freeMemoryBytes: 2 * 1024 * 1024 * 1024,
    totalMemoryBytes: 32 * 1024 * 1024 * 1024,
  });
  // (2048 - 1024) / 768 = 1
  assert.equal(snapshot.limit, 1);
  assert.match(snapshot.reason, /memory/);
});

test("reclaimable macOS pages count toward worker memory without hiding real scarcity", () => {
  const base = {
    cpuCount: 18,
    loadAverage1m: 0,
    freeMemoryBytes: 100 * 1024 * 1024,
    totalMemoryBytes: 24 * 1024 * 1024 * 1024,
  };
  const scarce = computeCapacity(base);
  assert.equal(scarce.limit, 1);
  const reclaimable = computeCapacity({ ...base, reclaimableMemoryBytes: 4 * 1024 * 1024 * 1024 });
  assert.equal(reclaimable.limit, 4);
  assert.equal(reclaimable.availableMemoryMb, 4_196);
});

test("vm_stat parsing reads inactive and speculative pages", () => {
  const sample = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                     6057.",
    "Pages active:                                 222542.",
    "Pages inactive:                               218485.",
    "Pages speculative:                              1679.",
  ].join("\n");
  assert.equal(parseVmStatReclaimableBytes(sample), (218485 + 1679) * 16384);
  assert.equal(parseVmStatReclaimableBytes("not vm_stat"), 0);
});

test("a loaded machine allows fewer slots than an idle one", () => {
  const base = { cpuCount: 8, freeMemoryBytes: 32 * 1024 * 1024 * 1024, totalMemoryBytes: 32 * 1024 * 1024 * 1024 };
  const idle = computeCapacity({ ...base, loadAverage1m: 0 });
  const busy = computeCapacity({ ...base, loadAverage1m: 7 });
  assert.equal(idle.limit, 6);
  assert.equal(busy.limit, 2);
  assert.ok(busy.limit < idle.limit);
});

test("an owner pin wins, capped by the core count", () => {
  const base = { cpuCount: 4, loadAverage1m: 0, freeMemoryBytes: 32 * 1024 * 1024 * 1024, totalMemoryBytes: 32 * 1024 * 1024 * 1024 };
  const pinned = computeCapacity({ ...base, pinnedLimit: 2 });
  assert.equal(pinned.limit, 2);
  assert.equal(pinned.pinned, true);
  const tooHigh = computeCapacity({ ...base, pinnedLimit: 64 });
  assert.equal(tooHigh.limit, 4);
});

test("the gate never exceeds the limit and releases waiters in order", async () => {
  const gate = new CapacityGate(() => computeCapacity({
    cpuCount: 8,
    loadAverage1m: 0,
    freeMemoryBytes: 64 * 1024 * 1024 * 1024,
    totalMemoryBytes: 64 * 1024 * 1024 * 1024,
    pinnedLimit: 2,
  }));
  assert.equal(gate.snapshot().limit, 2);

  const first = await gate.acquire();
  const second = await gate.acquire();
  assert.equal(gate.active, 2);

  let thirdAcquired = false;
  const third = gate.acquire().then((release) => { thirdAcquired = true; return release; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(thirdAcquired, false);
  assert.equal(gate.waiting, 1);

  first();
  const thirdRelease = await third;
  assert.equal(thirdAcquired, true);
  assert.equal(gate.active, 2);
  second();
  thirdRelease();
  assert.equal(gate.active, 0);
});

test("a cancelled wait releases the queue slot", async () => {
  const gate = new CapacityGate(() => computeCapacity({
    cpuCount: 2, loadAverage1m: 0,
    freeMemoryBytes: 64 * 1024 * 1024 * 1024,
    totalMemoryBytes: 64 * 1024 * 1024 * 1024,
    pinnedLimit: 1,
  }));
  const held = await gate.acquire();
  const controller = new AbortController();
  const waiting = gate.acquire(controller.signal);
  controller.abort();
  await assert.rejects(waiting, /cancelled/);
  assert.equal(gate.waiting, 0);
  held();
  assert.equal(gate.active, 0);
});

test("a released slot is transferred, not free for a synchronous re-acquire", async () => {
  // The old implementation decremented in #release and incremented in the
  // waiter's microtask; an acquire() in that window made `limit + 1` run.
  // 旧实现把减一放在 #release、加一放在等待者的微任务里；其间一次 acquire() 会让
  // `limit + 1` 个执行同时在跑。
  const gate = new CapacityGate(() => ({ limit: 1 } as unknown as CapacitySnapshot));
  const first = await gate.acquire();
  let waiterAdmitted = false;
  const waiter = gate.acquire().then((release) => { waiterAdmitted = true; return release; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  first();
  const third = await Promise.race([
    gate.acquire().then(() => "admitted"),
    new Promise((resolve) => setTimeout(() => resolve("queued"), 30)),
  ]);
  assert.equal(third, "queued", "a synchronous acquire must not take the slot promised to the waiter");
  assert.equal(waiterAdmitted, true, "the woken waiter owns the slot");
  assert.equal(gate.active, 1, "the limit counts the transferred slot");
  (await waiter)();
});
