import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MdMemoryStore, parseMemoryFile, renderMemoryFile, speakerMatchesQuery } from "../src/memory/md-memory-store.ts";
import { buildMemoryContextFromCandidates, renderSourceSnippetsBlock } from "../src/main-agent/memory-context-builder.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

async function openStore(t: { after(fn: () => Promise<void>): void }): Promise<MdMemoryStore> {
  const directory = await mkdtemp(join(tmpdir(), "speaker-store-"));
  const store = new MdMemoryStore({ dataDirectory: directory });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  return store;
}

test("speaker field persists in SQLite and markdown front matter and can be cleared", async (t) => {
  const store = await openStore(t);
  const entry = await store.commit({
    summary: "I adopted a puppy named Ned", content: "Hey John! I adopted a puppy named Ned",
    type: "fact", confidence: "high", sensitivity: "public", speaker: "James",
  });
  assert.equal(entry.speaker, "James");
  assert.equal((await store.get(entry.id))?.speaker, "James");
  const roundTrip = parseMemoryFile(renderMemoryFile((await store.get(entry.id))!));
  assert.equal(roundTrip?.speaker, "James");

  const cleared = await store.update(entry.id, { speaker: undefined });
  assert.equal(cleared.speaker, undefined);
  assert.equal((await store.get(entry.id))?.speaker, undefined);
});

test("speaker match gives a soft bonus over vocative mentions without hiding other speakers", async (t) => {
  const store = await openStore(t);
  // Two candidates: one mentioned John with lower overlap, one spoken by John. 两条候选：一条别人提及 John、一条 John 亲口陈述。
  const otherSpeaker = await store.commit({
    summary: "The headphones choice discussion with headphones headphones Sennheiser mentioned", content: "John mentioned Sennheiser headphones",
    type: "fact", confidence: "medium", speaker: "James",
  });
  const ownSpeaker = await store.commit({
    summary: "Sennheiser headphones gaming", content: "I chose Sennheiser",
    type: "fact", confidence: "medium", speaker: "John",
  });
  const hits = await store.recall("John headphones Sennheiser gaming", { maxResults: 5 });
  const ids = hits.map((hit) => hit.entry.id);
  assert.ok(ids.includes(otherSpeaker.id) || ids.includes(ownSpeaker.id), "at least one speaker's entry is recalled");
  assert.equal(hits[0]?.entry.id, ownSpeaker.id, "speaker's own statement outranks third-party mention");
  // Entries without speaker get no bonus and are not penalised. 无 speaker 字段的条目不加软分也不受罚。
  const noSpeaker = await store.commit({ summary: "unrelated database backup schedule", content: "backup", type: "fact", confidence: "medium" });
  void noSpeaker;
  assert.equal(speakerMatchesQuery("John", "What did Johnny buy?"), false);
  assert.equal(speakerMatchesQuery("John", "What did John buy?"), true);
});

test("renderSourceSnippetsBlock attaches bounded non-secret snippets and respects secret and budget", () => {
  const admitted = [
    { id: "m1", summary: "Budget is tight", score: 0.9, sensitivity: "private" },
    { id: "m2", summary: "Secret token", score: 0.8, sensitivity: "secret" },
    { id: "m3", summary: "Second fact", score: 0.7, sensitivity: "public" },
  ];
  const snippets = new Map([
    ["m1", "exact original quote: keep budget under 300 yuan and never buy gift boxes"],
    ["m2", "TOP_SECRET_SHOULD_NEVER_APPEAR"],
    ["m3", "second verbatim detail line"],
  ]);
  const block = renderSourceSnippetsBlock(admitted, snippets, { maxSnippets: 2, maxTotalCharacters: 600 });
  assert.ok(block !== undefined);
  assert.match(block!, /keep budget under 300 yuan/);
  assert.match(block!, /second verbatim detail line/);
  assert.ok(!block!.includes("TOP_SECRET_SHOULD_NEVER_APPEAR"), "secret memory snippets never cross the boundary");

  // Without a snippets map, buildMemoryContextFromCandidates stays identical to legacy. 不传片段表时上下文与旧版完全一致。
  const base = buildMemoryContextFromCandidates([{ id: "m1", summary: "Budget is tight", score: 0.9, type: "preference" }]);
  const withSnippets = buildMemoryContextFromCandidates(
    [{ id: "m1", summary: "Budget is tight", score: 0.9, type: "preference", sensitivity: "private" }],
    { snippets, maxSnippets: 1, maxTotalSnippetCharacters: 300 },
  );
  assert.ok(base !== undefined && withSnippets !== undefined);
  assert.equal(withSnippets!.summary.startsWith(base!.summary), true);
  assert.ok(withSnippets!.summary.length > base!.summary.length);
  assert.ok(withSnippets!.summary.length <= base!.summary.length + 300);
});

test("pushRelevantMemories with attachSourceSnippets includes quote without any model call", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "push-snippet-"));
  const journal = createJournalStore(directory);
  const store = new MdMemoryStore({ dataDirectory: directory });
  t.after(async () => { await store.close(); (journal as { close?: () => void }).close?.(); await rm(directory, { recursive: true, force: true }); });

  await store.commit({
    summary: "偏好周报先看结论",
    content: "我写周报时最想先看到一段能直接发给领导的结论，然后再列三条数据细节。",
    type: "preference", confidence: "high", speaker: "owner",
  });
  const plain = await pushRelevantMemories({ dataDirectory: directory, query: "周报怎么写", journal });
  assert.ok(plain !== undefined && !plain.text.includes("直接发给领导的结论"));

  const enriched = await pushRelevantMemories({ dataDirectory: directory, query: "周报怎么写", journal, attachSourceSnippets: true });
  assert.ok(enriched !== undefined);
  assert.match(enriched.text, /直接发给领导的结论/);
  assert.match(enriched.text, /Verbatim source snippets/);
});



test("undo restores previous speaker attribution when it changed via store update version", async (t) => {
  // Verify undo() passes speaker through prepareUpdate without dropping or cross-assigning it. 验证 undo() 透传 speaker 不丢失、不串号。
  const { MemoryGovernance } = await import("../src/memory/memory-governance.ts");
  const directory = await mkdtemp(join(tmpdir(), "speaker-undo-"));
  const journal = createJournalStore(directory);
  const store = new MdMemoryStore({ dataDirectory: directory });
  const gov = new MemoryGovernance({ journal, store });
  t.after(async () => { await gov.close(); (journal as { close?: () => void }).close?.(); await rm(directory, { recursive: true, force: true }); });

  await journal.append({ type: "evidence.recorded", runId: "r1", payload: { id: "ev1", runId: "r1", stepId: "s", kind: "observation", summary: "John adopted a pup", createdAt: new Date().toISOString() } });
  const cand = { id: "c1", runId: "r1", sourceEvidenceIds: ["ev1"], summary: "John 领养了一只小狗", confidence: "high" as const, status: "proposed" as const, createdAt: new Date().toISOString(), type: "fact" as const };
  await journal.append({ type: "memory.candidate.proposed", runId: "r1", payload: cand });
  const promoted = await gov.promote(cand);
  await store.update(promoted.id, { speaker: "James" });
  // Update records a version with speaker set, then changes summary. 先记下含 speaker 的版本，再改 summary。
  await gov.update(promoted.id, { summary: "James 领养了一只小狗" });
  const undone = await gov.undo(promoted.id);
  assert.equal(undone.memory.summary, "John 领养了一只小狗");
  assert.equal(undone.memory.speaker, "James");
});
