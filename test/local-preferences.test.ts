import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionStore } from "../src/sessions/session-store.ts";

test("deleted sessions disappear from the companion list while their runtime journal can remain intact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-sessions-"));
  try {
    const sessions = new SessionStore(join(directory, "sessions.json"));
    await sessions.delete("run-1");

    assert.equal(await sessions.isDeleted("run-1"), true);
    assert.equal(await sessions.isDeleted("run-2"), false);
    assert.deepEqual([...await sessions.deletedRunIds()], ["run-1"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a deleted session can be restored without touching the journal", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-restore-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const sessions = new SessionStore(join(directory, "sessions.json"));
  await sessions.delete("run-1");
  await sessions.delete("run-2");
  await sessions.restore("run-1");
  await sessions.restore("never-deleted");
  assert.deepEqual([...await sessions.deletedRunIds()], ["run-2"]);
});

test("restoring a hidden conversation keeps runs hidden separately beforehand", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-restore-prehidden-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const sessions = new SessionStore(join(directory, "sessions.json"));
  await sessions.delete("run-hidden-first");
  await sessions.deleteConversation("conversation-1", ["run-hidden-first", "run-hidden-with-chat"]);

  assert.equal(await sessions.isConversationDeleted("conversation-1"), true);
  assert.deepEqual(
    [...await sessions.deletedRunIds()].sort(),
    ["run-hidden-first", "run-hidden-with-chat"],
  );

  await sessions.restoreConversation("conversation-1");

  assert.equal(await sessions.isConversationDeleted("conversation-1"), false);
  assert.equal(await sessions.isDeleted("run-hidden-first"), true, "a separately hidden run must stay hidden");
  assert.equal(await sessions.isDeleted("run-hidden-with-chat"), false, "the run hidden with the chat is restored");
});

test("session hide and restore operations serialize concurrent read-modify-write updates", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-restore-concurrent-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const sessions = new SessionStore(join(directory, "sessions.json"));

  await Promise.all([
    sessions.delete("run-a"),
    sessions.delete("run-b"),
    sessions.delete("run-c"),
  ]);
  assert.deepEqual([...await sessions.deletedRunIds()].sort(), ["run-a", "run-b", "run-c"]);

  await Promise.all([
    sessions.deleteConversation("conversation-d", ["run-d"]),
    sessions.deleteConversation("conversation-e", ["run-e"]),
  ]);
  assert.deepEqual((await sessions.deletedConversations()).map((entry) => entry.id).sort(), ["conversation-d", "conversation-e"]);
  assert.equal(await sessions.isDeleted("run-d"), true);
  assert.equal(await sessions.isDeleted("run-e"), true);

  await Promise.all([
    sessions.restore("run-c"),
    sessions.restoreConversation("conversation-d"),
  ]);
  assert.equal(await sessions.isDeleted("run-c"), false);
  assert.equal(await sessions.isConversationDeleted("conversation-d"), false);
  assert.equal(await sessions.isDeleted("run-d"), false);
  assert.equal(await sessions.isConversationDeleted("conversation-e"), true);
  assert.equal(await sessions.isDeleted("run-e"), true);
  assert.equal(await sessions.isDeleted("run-a"), true);
});
