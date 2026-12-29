import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  activeTurnInput,
  enqueueActiveTurnInput,
  registerActiveTurnInput,
} from "../src/main-agent/active-turn-input.ts";
import { TurnInputQueue } from "../src/main-agent/turn-input-queue.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-active-input-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a conversation with no running turn refuses a queued follow-up", async (t) => {
  const directory = await tempDir(t);
  assert.deepEqual(enqueueActiveTurnInput(directory, "conversation-a", "change course"), {
    ok: false,
    reason: "no-active-turn",
  });
});

test("a registered turn receives the follow-up and exposes it to its drain", async (t) => {
  const directory = await tempDir(t);
  const active = registerActiveTurnInput(directory, "conversation-a", "turn-1");
  const queued = enqueueActiveTurnInput(directory, "conversation-a", "  use the staging bucket  ");
  assert.equal(queued.ok, true);
  if (!queued.ok) return;
  assert.equal(queued.input.text, "use the staging bucket");
  assert.equal(active.queue.size, 1);
  assert.deepEqual(active.queue.drain().map((input) => input.text), ["use the staging bucket"]);
  active.unregister();
});

test("unregistering makes the conversation idle again", async (t) => {
  const directory = await tempDir(t);
  const active = registerActiveTurnInput(directory, "conversation-a", "turn-1");
  active.unregister();
  assert.equal(activeTurnInput(directory, "conversation-a"), undefined);
  assert.equal(enqueueActiveTurnInput(directory, "conversation-a", "too late").ok, false);
});

test("a full queue reports queue-full instead of dropping an earlier correction", async (t) => {
  const directory = await tempDir(t);
  const active = registerActiveTurnInput(
    directory,
    "conversation-a",
    "turn-1",
    new TurnInputQueue({ limit: 1 }),
  );
  assert.equal(enqueueActiveTurnInput(directory, "conversation-a", "first").ok, true);
  assert.deepEqual(enqueueActiveTurnInput(directory, "conversation-a", "second"), {
    ok: false,
    reason: "queue-full",
  });
  assert.deepEqual(active.queue.drain().map((input) => input.text), ["first"]);
  active.unregister();
});

test("two conversations in one home have independent queues", async (t) => {
  const directory = await tempDir(t);
  const first = registerActiveTurnInput(directory, "conversation-a", "turn-a");
  const second = registerActiveTurnInput(directory, "conversation-b", "turn-b");
  assert.equal(enqueueActiveTurnInput(directory, "conversation-a", "for a").ok, true);
  assert.equal(enqueueActiveTurnInput(directory, "conversation-b", "for b").ok, true);
  assert.deepEqual(first.queue.drain().map((input) => input.text), ["for a"]);
  assert.deepEqual(second.queue.drain().map((input) => input.text), ["for b"]);
  first.unregister();
  second.unregister();
});

test("registering the same conversation twice is refused rather than silently replacing the queue", async (t) => {
  const directory = await tempDir(t);
  const active = registerActiveTurnInput(directory, "conversation-a", "turn-1");
  assert.throws(
    () => registerActiveTurnInput(directory, "conversation-a", "turn-2"),
    /already running/,
  );
  active.unregister();
});

test("unregister is idempotent and an old handle cannot release a newer turn for the same conversation", async (t) => {
  const directory = await tempDir(t);
  const first = registerActiveTurnInput(directory, "conversation-a", "turn-1");
  first.unregister();
  first.unregister();
  assert.equal(activeTurnInput(directory, "conversation-a"), undefined);
  const second = registerActiveTurnInput(directory, "conversation-a", "turn-2");
  first.unregister();
  assert.equal(activeTurnInput(directory, "conversation-a")?.turnId, "turn-2");
  assert.equal(enqueueActiveTurnInput(directory, "conversation-a", "for the new turn").ok, true);
  second.unregister();
});
