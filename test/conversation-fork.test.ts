import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { JournalEvent } from "../src/core/contracts.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { forkConversation } from "../src/main-agent/conversation-fork.ts";
import { appendMainAgentTurnRecord, readMainAgentTurnRecords, type MainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-fork-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

interface TurnInput {
  id: string;
  text?: string;
  status?: MainAgentTurnRecord["status"];
  startedAt?: string;
  reply?: string;
  conversationId?: string;
}

async function turn(directory: string, input: TurnInput): Promise<void> {
  const startedAt = input.startedAt ?? "2026-11-19T08:00:00.000Z";
  await appendMainAgentTurnRecord(directory, {
    id: input.id,
    text: input.text ?? `问题 ${input.id}`,
    status: input.status ?? "completed",
    startedAt,
    completedAt: startedAt,
    ownerPid: 4242,
    conversationId: input.conversationId ?? "conversation-source",
    ...(input.reply === undefined ? {} : { reply: input.reply }),
  });
}

async function rowsOf(directory: string, conversationId: string): Promise<MainAgentTurnRecord[]> {
  const records = await readMainAgentTurnRecords(directory);
  return records.filter((record) => record.conversationId === conversationId);
}

async function forkedEvents(directory: string): Promise<JournalEvent[]> {
  const journal = createJournalStore(directory);
  try {
    return (await journal.list()).filter((event) => event.type === "conversation.forked");
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

test("a fork at turn two copies exactly the two settled turns and leaves the source untouched", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
  await turn(directory, { id: "turn-2", startedAt: "2026-11-19T08:01:00.000Z", reply: "回答二" });
  await turn(directory, { id: "turn-3", startedAt: "2026-11-19T08:02:00.000Z", reply: "回答三" });

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork",
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.result.conversationId, "conversation-fork");
  assert.equal(outcome.result.sourceConversationId, "conversation-source");
  assert.equal(outcome.result.turnId, "turn-2");
  assert.equal(outcome.result.copiedTurns, 2);

  const copied = await rowsOf(directory, "conversation-fork");
  assert.deepEqual(copied.map((record) => record.id), ["turn-1", "turn-2"]);
  assert.deepEqual(copied.map((record) => record.startedAt), ["2026-11-19T08:00:00.000Z", "2026-11-19T08:01:00.000Z"]);
  assert.deepEqual(copied.map((record) => record.reply), ["回答一", "回答二"]);
  assert.deepEqual(copied.map((record) => record.status), ["completed", "completed"]);
  assert.deepEqual(copied.map((record) => record.ownerPid), [4242, 4242]);

  const source = await rowsOf(directory, "conversation-source");
  assert.deepEqual(source.map((record) => record.id), ["turn-1", "turn-2", "turn-3"]);
  assert.deepEqual(source.map((record) => record.reply), ["回答一", "回答二", "回答三"]);
});

test("copied rows keep the source's startedAt order even when the ledger was appended out of order", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-late", startedAt: "2026-11-19T09:00:00.000Z", reply: "晚的回答" });
  await turn(directory, { id: "turn-early", startedAt: "2026-11-19T07:00:00.000Z", reply: "早的回答" });

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-late",
    newConversationId: "conversation-fork",
  });

  assert.equal(outcome.ok, true);
  const copied = await rowsOf(directory, "conversation-fork");
  assert.deepEqual(copied.map((record) => record.id), ["turn-early", "turn-late"]);
  const startedAt = copied.map((record) => Date.parse(record.startedAt));
  assert.ok(startedAt[0]! < startedAt[1]!);
});

for (const status of ["started", "failed", "interrupted"] as const) {
  test(`a fork at a ${status} turn is refused and writes nothing`, async (t) => {
    const directory = await tempDir(t);
    await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
    await turn(directory, { id: "turn-2", status, startedAt: "2026-11-19T08:01:00.000Z" });

    const outcome = await forkConversation(directory, {
      conversationId: "conversation-source",
      turnId: "turn-2",
      newConversationId: "conversation-fork",
    });

    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /turn-2/);
    assert.match(outcome.error, new RegExp(status));
    assert.equal((await rowsOf(directory, "conversation-fork")).length, 0);
    assert.equal((await rowsOf(directory, "conversation-source")).length, 2);
    assert.equal((await forkedEvents(directory)).length, 0);
  });
}

test("an unknown turn and an unknown conversation are both refused", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", reply: "回答一" });

  const unknownTurn = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-missing",
    newConversationId: "conversation-fork",
  });
  assert.equal(unknownTurn.ok, false);
  if (!unknownTurn.ok) assert.match(unknownTurn.error, /turn-missing/);

  const unknownConversation = await forkConversation(directory, {
    conversationId: "conversation-elsewhere",
    turnId: "turn-1",
    newConversationId: "conversation-fork",
  });
  assert.equal(unknownConversation.ok, false);
  if (!unknownConversation.ok) assert.match(unknownConversation.error, /conversation-elsewhere/);

  assert.equal((await rowsOf(directory, "conversation-fork")).length, 0);
});

test("an invalid new conversation id and the source id itself are refused", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", reply: "回答一" });

  const invalid = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-1",
    newConversationId: "../escape",
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.error, /conversationId/);

  const sameId = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-1",
    newConversationId: "conversation-source",
  });
  assert.equal(sameId.ok, false);
  if (!sameId.ok) assert.match(sameId.error, /differ/);

  assert.equal((await rowsOf(directory, "conversation-source")).length, 1);
  assert.equal((await forkedEvents(directory)).length, 0);
});

test("an existing conversation id cannot be used as the destination of a fork", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", reply: "回答一", conversationId: "conversation-existing" });

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-1",
    newConversationId: "conversation-existing",
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.match(outcome.error, /new conversation/);
  assert.equal((await rowsOf(directory, "conversation-existing")).length, 1);
});

test("a completed turn without a visible reply is neither copied nor accepted as the fork point", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
  await turn(directory, { id: "turn-blank", startedAt: "2026-11-19T08:01:00.000Z", reply: "   " });

  const blankForkPoint = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-blank",
    newConversationId: "conversation-blank-fork",
  });
  assert.equal(blankForkPoint.ok, false);
  if (!blankForkPoint.ok) assert.match(blankForkPoint.error, /turn-blank/);
  assert.equal((await rowsOf(directory, "conversation-blank-fork")).length, 0);

  const laterFork = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-1",
    newConversationId: "conversation-fork",
  });
  assert.equal(laterFork.ok, true);
  if (!laterFork.ok) return;
  assert.equal(laterFork.result.copiedTurns, 1);
  assert.deepEqual((await rowsOf(directory, "conversation-fork")).map((record) => record.id), ["turn-1"]);
});

test("a completed turn without a reply is skipped by a fork that ends after it", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-silent", startedAt: "2026-11-19T08:00:00.000Z" });
  await turn(directory, { id: "turn-2", startedAt: "2026-11-19T08:01:00.000Z", reply: "回答二" });

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork",
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.result.copiedTurns, 1);
  assert.deepEqual((await rowsOf(directory, "conversation-fork")).map((record) => record.id), ["turn-2"]);
});

test("one conversation.forked journal event records the source, turn, new id and copied rows", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
  await turn(directory, { id: "turn-2", startedAt: "2026-11-19T08:01:00.000Z", reply: "回答二" });

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork",
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.result.journalError, undefined);
  const events = await forkedEvents(directory);
  assert.equal(events.length, 1);
  const payload = events[0]!.payload as {
    schemaVersion: number;
    sourceConversationId: string;
    turnId: string;
    conversationId: string;
    copiedTurns: number;
    at: string;
  };
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.sourceConversationId, "conversation-source");
  assert.equal(payload.turnId, "turn-2");
  assert.equal(payload.conversationId, "conversation-fork");
  assert.equal(payload.copiedTurns, 2);
  assert.equal(Number.isNaN(Date.parse(payload.at)), false);
});

test("rows from another conversation are never copied into the fork", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
  await turn(directory, { id: "turn-2", startedAt: "2026-11-19T08:01:00.000Z", reply: "回答二" });
  await turn(directory, {
    id: "turn-other",
    startedAt: "2026-11-19T08:01:30.000Z",
    reply: "另一个对话的回答",
    conversationId: "conversation-other",
  });

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork",
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.result.copiedTurns, 2);
  const copied = await rowsOf(directory, "conversation-fork");
  assert.deepEqual(copied.map((record) => record.id), ["turn-1", "turn-2"]);
  assert.equal(copied.some((record) => record.reply === "另一个对话的回答"), false);
});

test("a fork whose journal append fails still copies the rows and reports journalError", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
  await turn(directory, { id: "turn-2", startedAt: "2026-11-19T08:01:00.000Z", reply: "回答二" });
  await writeFile(join(directory, "journal.sqlite3"), "not a database", "utf8");

  const outcome = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork",
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.result.copiedTurns, 2);
  assert.equal(typeof outcome.result.journalError, "string");
  assert.deepEqual((await rowsOf(directory, "conversation-fork")).map((record) => record.id), ["turn-1", "turn-2"]);
});

test("two forks from the same turn produce two independent conversations", async (t) => {
  const directory = await tempDir(t);
  await turn(directory, { id: "turn-1", startedAt: "2026-11-19T08:00:00.000Z", reply: "回答一" });
  await turn(directory, { id: "turn-2", startedAt: "2026-11-19T08:01:00.000Z", reply: "回答二" });

  const first = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork-a",
  });
  const second = await forkConversation(directory, {
    conversationId: "conversation-source",
    turnId: "turn-2",
    newConversationId: "conversation-fork-b",
  });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  await turn(directory, {
    id: "turn-3",
    startedAt: "2026-11-19T08:05:00.000Z",
    reply: "只在分叉 A 里的回答",
    conversationId: "conversation-fork-a",
  });

  assert.deepEqual((await rowsOf(directory, "conversation-fork-a")).map((record) => record.id), ["turn-1", "turn-2", "turn-3"]);
  assert.deepEqual((await rowsOf(directory, "conversation-fork-b")).map((record) => record.id), ["turn-1", "turn-2"]);
  assert.deepEqual((await rowsOf(directory, "conversation-source")).map((record) => record.id), ["turn-1", "turn-2"]);
});
