/**
 * The idle-sleep guard holds one macOS power assertion for overlapping turns
 * and releases it exactly when the last turn ends.
 * 空闲休眠守卫为重叠回合持有唯一一个 macOS 电源断言，并在最后一个回合结束时精确释放。
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import test from "node:test";

import { createIdleSleepGuard } from "../src/desktop/idle-sleep-guard.ts";

function fakeProcess(onKill: () => void): ChildProcess {
  return {
    kill: () => {
      onKill();
      return true;
    },
    on: () => undefined,
    unref: () => undefined,
  } as unknown as ChildProcess;
}

test("one caffeinate child is spawned for overlapping turns and stopped after the last release", () => {
  const spawned: Array<{ command: string; args: readonly string[] }> = [];
  let killed = 0;
  const guard = createIdleSleepGuard({
    enabled: true,
    spawnImpl: (command, args) => {
      spawned.push({ command, args });
      return fakeProcess(() => { killed += 1; });
    },
  });
  const releaseFirst = guard.acquire();
  const releaseSecond = guard.acquire();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]?.command, "caffeinate");
  assert.deepEqual([...(spawned[0]?.args ?? [])], ["-i", "-w", String(process.pid)]);
  releaseFirst();
  releaseFirst();
  assert.equal(killed, 0, "a second release must not drop the other turn's assertion");
  releaseSecond();
  assert.equal(killed, 1);
  guard.acquire()();
  assert.equal(spawned.length, 2, "a new turn after idle spawns a fresh assertion");
  guard.dispose();
});

test("dispose stops a held assertion and the disabled guard never spawns", () => {
  let killed = 0;
  const enabled = createIdleSleepGuard({
    enabled: true,
    spawnImpl: () => fakeProcess(() => { killed += 1; }),
  });
  enabled.acquire();
  enabled.dispose();
  assert.equal(killed, 1);
  let spawned = 0;
  const disabled = createIdleSleepGuard({
    enabled: false,
    spawnImpl: () => {
      spawned += 1;
      return fakeProcess(() => undefined);
    },
  });
  const release = disabled.acquire();
  release();
  disabled.dispose();
  assert.equal(spawned, 0);
});
