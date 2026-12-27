import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildMemoryContext } from "../../src/main-agent/memory-context-builder.ts";
import { pushRelevantMemories } from "../../src/main-agent/memory-push.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import { MdMemoryStore } from "../../src/memory/md-memory-store.ts";

const FIXED_NOW_MS = Date.parse("2026-12-26T15:05:18.821Z");
const QUESTION = "我周五下午有空吗？";
const OLD_MEETING = {
  summary: "周五下午三点和产品团队开会",
  occurredAt: "2026-10-26T09:00:00Z",
};
const NEW_MEETING = {
  summary: "周五的会议已经改到周四下午两点",
  occurredAt: "2026-11-04T09:00:00Z",
};

async function seedPair(dataDirectory: string): Promise<{
  oldId: string;
  newId: string;
  store: MdMemoryStore;
}> {
  const store = new MdMemoryStore({ dataDirectory });
  try {
    const older = await store.commit({
      summary: OLD_MEETING.summary,
      type: "fact",
      confidence: "high",
      occurredAt: OLD_MEETING.occurredAt,
    });
    const newer = await store.commit({
      summary: NEW_MEETING.summary,
      type: "fact",
      confidence: "high",
      occurredAt: NEW_MEETING.occurredAt,
    });
    return { oldId: older.id, newId: newer.id, store };
  } catch (error) {
    await store.close().catch(() => undefined);
    throw error;
  }
}

test("aged supersession keeps current truth in context and memory push at the wall clock", async (t) => {
  const originalNow = Date.now;
  Date.now = () => FIXED_NOW_MS;
  t.after(() => {
    Date.now = originalNow;
  });
  const root = await mkdtemp(join(tmpdir(), "clone-aged-supersession-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const diagnosticDirectory = join(root, "diagnostic");
  await mkdir(diagnosticDirectory, { recursive: true });
  const diagnostic = await seedPair(diagnosticDirectory);
  try {
    const matches = await diagnostic.store.recall(QUESTION, { maxResults: 10 });
    const oldMatch = matches.find((match) => match.entry.id === diagnostic.oldId);
    const newMatch = matches.find((match) => match.entry.id === diagnostic.newId);
    assert.ok(oldMatch, "raw recall retains the superseded diagnostic match");
    assert.ok(newMatch, "raw recall retains the current-truth diagnostic match");
    assert.equal(Number.isFinite(oldMatch.score), true);
    assert.equal(Number.isFinite(newMatch.score), true);
  } finally {
    await diagnostic.store.close();
  }

  const contextDirectory = join(root, "context");
  await mkdir(contextDirectory, { recursive: true });
  const contextPair = await seedPair(contextDirectory);
  try {
    const context = await buildMemoryContext(contextPair.store, { summary: QUESTION } as never);
    assert.deepEqual(context?.sourceMemoryIds, [contextPair.newId]);
    assert.match(context?.summary ?? "", /周四下午两点/);
    assert.doesNotMatch(context?.summary ?? "", /周五下午三点/);
  } finally {
    await contextPair.store.close();
  }

  const pushDirectory = join(root, "push");
  await mkdir(pushDirectory, { recursive: true });
  const pushPair = await seedPair(pushDirectory);
  await pushPair.store.close();
  const journal = createJournalStore(pushDirectory);
  try {
    const pushed = await pushRelevantMemories({
      dataDirectory: pushDirectory,
      query: QUESTION,
      journal,
    });
    assert.deepEqual(pushed?.memoryIds, [pushPair.newId]);
    assert.match(pushed?.text ?? "", /周四下午两点/);
    assert.doesNotMatch(pushed?.text ?? "", /周五下午三点/);
  } finally {
    (journal as unknown as { close?: () => void }).close?.();
  }
});
