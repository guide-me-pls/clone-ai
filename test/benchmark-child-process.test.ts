import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { runChildToEnd } from "../benchmark/child-process.mjs";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed: NodeJS.Signals | undefined;
  unrefCalled = false;

  kill(signal: NodeJS.Signals): boolean {
    this.killed = signal;
    return true;
  }

  unref(): void {
    this.unrefCalled = true;
  }
}

test("a benchmark child resolves normally and keeps its output tail", async () => {
  const child = new FakeChild();
  const result = runChildToEnd(child, { timeoutMs: 1_000, tailChars: 8 });
  child.stdout.write("long output");
  child.stderr.write("!");
  child.emit("close", 0);
  assert.deepEqual(await result, {
    code: 0,
    output: " output!",
    timedOut: false,
  });
});

test("a hard timeout resolves before close, kills and unrefs the child exactly once", async () => {
  const child = new FakeChild();
  const result = await runChildToEnd(child, { timeoutMs: 10 });
  assert.equal(result.code, null);
  assert.equal(result.timedOut, true);
  assert.match(result.error ?? "", /exceeded 10 ms/);
  assert.equal(child.killed, "SIGKILL");
  assert.equal(child.unrefCalled, true);

  child.stdout.write("late output");
  child.emit("close", 1);
  assert.equal(result.timedOut, true);
});
