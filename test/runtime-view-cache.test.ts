import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { JournalEvent, NewJournalEvent } from "../src/core/contracts.ts";
import type { JournalStore } from "../src/core/journal.ts";
import { RuntimeViewCache } from "../src/core/runtime-view-cache.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";

class MemoryJournal implements JournalStore {
  events: JournalEvent[] = [];
  listCalls = 0;
  listSinceCalls = 0;

  async append(event: NewJournalEvent): Promise<JournalEvent> {
    const stored: JournalEvent = {
      ...event,
      id: `e${this.events.length + 1}`,
      sequence: this.events.length + 1,
      occurredAt: new Date().toISOString(),
    };
    this.events.push(stored);
    return stored;
  }

  async list(): Promise<JournalEvent[]> {
    this.listCalls += 1;
    return this.events.map((event) => ({ ...event }));
  }

  async listSince(sequence: number): Promise<JournalEvent[]> {
    this.listSinceCalls += 1;
    return this.events.filter((event) => event.sequence > sequence).map((event) => ({ ...event }));
  }
}

function task(id: string, title: string) {
  return { id, title, objective: title, status: "queued", acceptanceCriteria: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}

test("the cache reuses the same view object while no events are appended", async () => {
  const journal = new MemoryJournal();
  await journal.append({ type: "task.created", taskId: "t1", payload: task("t1", "First") });
  await journal.append({ type: "run.created", taskId: "t1", runId: "r1", payload: { id: "r1", taskId: "t1", status: "planning", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } });
  const cache = new RuntimeViewCache(journal);
  const first = await cache.get();
  assert.equal(first.events.length, 2);
  assert.equal(first.tasks["t1"]?.title, "First");
  assert.equal(first.runs[0]?.id, "r1");
  assert.equal(journal.listCalls, 1);
  assert.equal(cache.rebuilds, 1);

  const second = await cache.get();
  assert.equal(second, first, "an unchanged poll keeps the same view object");
  assert.equal(journal.listCalls, 1, "full reads are not repeated");
  assert.equal(journal.listSinceCalls, 1, "the unchanged poll asks only for the tail");
  assert.equal(cache.rebuilds, 1, "no replay happens when nothing changed");
});

test("new events are folded in incrementally and reflected in the projection", async () => {
  const journal = new MemoryJournal();
  await journal.append({ type: "task.created", taskId: "t1", payload: task("t1", "First") });
  await journal.append({ type: "run.created", taskId: "t1", runId: "r1", payload: { id: "r1", taskId: "t1", status: "planning", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } });
  const cache = new RuntimeViewCache(journal);
  const first = await cache.get();

  await journal.append({ type: "run.status_changed", taskId: "t1", runId: "r1", payload: { status: "completed" } });
  const second = await cache.get();
  assert.notEqual(second, first);
  assert.equal(second.events.length, 3);
  assert.equal(second.runs[0]?.status, "completed");
  assert.equal(second.tasks["t1"]?.title, "First", "unchanged projection parts survive the incremental fold");
  assert.equal(cache.rebuilds, 2);
});

test("concurrent polls share one refresh", async () => {
  const journal = new MemoryJournal();
  await journal.append({ type: "task.created", taskId: "t1", payload: task("t1", "First") });
  const cache = new RuntimeViewCache(journal);
  await cache.get();
  const before = journal.listSinceCalls;
  const views = await Promise.all(Array.from({ length: 8 }, () => cache.get()));
  assert.ok(views.every((view) => view === views[0]));
  assert.equal(journal.listSinceCalls - before, 1, "eight concurrent polls trigger one tail query");
});

test("a store without listSince still avoids replay when the tip is unchanged", async () => {
  const events: JournalEvent[] = [];
  const journal: JournalStore = {
    async append(event) {
      const stored: JournalEvent = { ...event, id: `e${events.length + 1}`, sequence: events.length + 1, occurredAt: new Date().toISOString() };
      events.push(stored);
      return stored;
    },
    async list() { return events.map((event) => ({ ...event })); },
  };
  await journal.append({ type: "task.created", taskId: "t1", payload: task("t1", "First") });
  const cache = new RuntimeViewCache(journal);
  const first = await cache.get();
  assert.equal(await cache.get(), first);
  await journal.append({ type: "task.created", taskId: "t2", payload: task("t2", "Second") });
  const second = await cache.get();
  assert.equal(second.events.length, 2);
  assert.equal(second.tasks["t2"]?.title, "Second");
});

test("appends from a second connection are visible on the next read", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-view-cache-"));
  const path = join(directory, "journal.sqlite3");
  const reader = new SqliteJournalStore(path);
  const writer = new SqliteJournalStore(path);
  t.after(async () => {
    reader.close();
    writer.close();
    await rm(directory, { recursive: true, force: true });
  });
  await writer.append({ type: "task.created", taskId: "t1", payload: task("t1", "From another process") });
  const cache = new RuntimeViewCache(reader);
  const first = await cache.get();
  assert.equal(first.tasks["t1"]?.title, "From another process");
  await writer.append({ type: "task.created", taskId: "t2", payload: task("t2", "Later") });
  const second = await cache.get();
  assert.equal(second.tasks["t2"]?.title, "Later");
  assert.equal(first.tasks["t2"], undefined, "the earlier view object is not mutated");
});
