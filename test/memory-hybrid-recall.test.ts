import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MdMemoryStore, SEMANTIC_DENSE_TOP, SEMANTIC_MIN_MEMORIES, type MemoryStoreOptions } from "../src/memory/md-memory-store.ts";
import { LocalWordPieceTokenizer, type SemanticRerankDocument, type SemanticReranker } from "../src/memory/local-semantic-reranker.ts";

class FakeReranker implements SemanticReranker {
  readonly modelId = "fake-hybrid-v1";
  documentEmbedCalls = 0;
  queryEmbedCalls = 0;
  rerankCalls = 0;
  failRerank = false;
  embeddedTexts: string[] = [];
  rerankedTexts: string[] = [];

  async embedDocuments(texts: readonly string[]): Promise<Float32Array[]> {
    this.documentEmbedCalls += 1;
    this.embeddedTexts.push(...texts);
    return texts.map((text) => {
      if (text.includes("silent switches under 30 decibels")) return Float32Array.of(9, 0.5);
      if (text.includes("alpha | beta | gamma")) return Float32Array.of(10, 0.5);
      return Float32Array.of(text.length > 0 ? 1 : 0, 0.5);
    });
  }

  async embedQuery(query: string): Promise<Float32Array> {
    this.queryEmbedCalls += 1;
    if (query.includes("silent switches")) return Float32Array.of(1, 0.5);
    return Float32Array.of(1, 0.5);
  }

  async rerank(_query: string, documents: readonly SemanticRerankDocument[]): Promise<number[]> {
    this.rerankCalls += 1;
    if (this.failRerank) throw new Error("simulated reranker failure");
    this.rerankedTexts.push(...documents.map((document) => document.text));
    return documents.map((document) => {
      if (document.text.includes("silent switches under 30 decibels")) return 8;
      if (document.text.includes("alpha | beta | gamma")) return 9;
      if (document.text.includes("vocative review")) return 5;
      if (document.text.includes("own statement")) return 0;
      if (document.text.includes("new diagnostic meeting")) return 3;
      if (document.text.includes("old diagnostic meeting")) return 2;
      return -20;
    });
  }
}

async function openHybridStore(
  t: { after(fn: () => Promise<void>): void },
  reranker: SemanticReranker,
  existingDirectory?: string,
): Promise<{ store: MdMemoryStore; directory: string }> {
  const directory = existingDirectory ?? await mkdtemp(join(tmpdir(), "memory-hybrid-"));
  const options: MemoryStoreOptions = { dataDirectory: directory, semanticReranker: reranker };
  const store = new MdMemoryStore(options);
  if (existingDirectory === undefined) {
    t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  }
  return { store, directory };
}

async function seedLibrary(store: MdMemoryStore): Promise<{ own: string; vocative: string }> {
  const own = await store.commit({
    summary: "Alice: own statement gaming headphones",
    content: "own statement: I chose the Sennheiser headset for gaming.",
    type: "fact", confidence: "medium", sensitivity: "public", speaker: "Alice",
  });
  const vocative = await store.commit({
    summary: "Bob: vocative review headphones gaming",
    content: "vocative review: Alice, your gaming headphones look great.",
    type: "fact", confidence: "medium", sensitivity: "public", speaker: "Bob",
  });
  for (let i = 0; i < SEMANTIC_MIN_MEMORIES; i += 1) {
    await store.commit({
      summary: `Filler note number ${i} about garden vegetables`,
      content: `Unrelated household record ${i} covering kitchen shelves and garden vegetables.`,
      type: "fact", confidence: "medium", sensitivity: "public",
    });
  }
  return { own: own.id, vocative: vocative.id };
}

test("hybrid recall reranks candidates, penalizes other speakers, and caches one pass", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  const ids = await seedLibrary(store);
  const r6 = await store.recall("What did Alice choose for gaming headphones?", { maxResults: 6 });
  const r10 = await store.recall("What did Alice choose for gaming headphones?", { maxResults: 10 });
  const r16 = await store.recall("What did Alice choose for gaming headphones?", { maxResults: 16 });
  assert.equal(reranker.rerankCalls, 1, "6/10/16 calls for one unchanged query share a single cross-encoder pass");
  assert.equal(r6[0]?.entry.id, ids.own, "named speaker's own statement beats a higher raw cross-encoder score from another speaker");
  assert.ok(r6.some((match) => match.entry.id === ids.vocative), "the other speaker remains retrievable despite the soft penalty");
  assert.equal(r10.length, 10);
  assert.equal(r16.length, 16);
  assert.ok(r6.every((match) => match.score >= 0 && match.score <= 1), "rerank logits are exposed as bounded recall scores");
  assert.ok(r6[0]!.score >= 0.5);
});

test("hybrid recall treats speaker mismatch as a soft penalty, not a filter", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  const ids = await seedLibrary(store);
  const hits = await store.recall("gaming headphones vocative review own statement", { maxResults: 1 });
  assert.equal(hits[0]?.entry.id, ids.vocative, "without a named speaker the higher cross-encoder candidate still wins");
});

test("requirement probes admit new candidates and keep the original question for reranking", async (t) => {
  const question = "What was the final outcome?";
  const probe = "spare indicator location";
  const queryCalls: string[] = [];
  const rerankQueries: string[] = [];
  const backend: SemanticReranker = {
    modelId: "test-requirement-probe",
    async embedDocuments(texts) {
      return texts.map((text) => text.includes("green cabinet") ? Float32Array.of(0, 2) : Float32Array.of(1, 0));
    },
    async embedQuery(query) {
      queryCalls.push(query);
      return query === probe ? Float32Array.of(0, 2) : Float32Array.of(1, 0);
    },
    async rerank(query, documents) {
      rerankQueries.push(query);
      return documents.map((document) => document.text.includes("green cabinet") ? 5 : 0);
    },
  };
  const { store } = await openHybridStore(t, backend);
  for (let index = 0; index < SEMANTIC_DENSE_TOP; index += 1) {
    await store.commit({ summary: `Garden record ${index}`, type: "fact", confidence: "medium" });
  }
  const source = await store.commit({
    summary: "The spare indicator is in the green cabinet",
    type: "fact", confidence: "medium", sourceEvidenceIds: ["indicator-evidence"],
  });
  const control = await store.recall(question, { maxResults: 1 });
  const treatment = await store.recall(question, { maxResults: 1, additionalQueries: [probe, ` ${probe} `] });
  const cached = await store.recall(question, { maxResults: 2, additionalQueries: [probe] });
  assert.notEqual(control[0]?.entry.id, source.id);
  assert.equal(treatment[0]?.entry.id, source.id);
  assert.deepEqual(cached[0]?.entry.sourceEvidenceIds, ["indicator-evidence"]);
  assert.deepEqual(queryCalls, [question, question, probe]);
  assert.deepEqual(rerankQueries, [question, question]);
});

test("hybrid raw recall retains superseded diagnostic matches for downstream governance", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  const older = await store.commit({
    summary: "old diagnostic meeting on Friday afternoon",
    content: "old diagnostic meeting on Friday afternoon",
    type: "fact", confidence: "high", sensitivity: "public", occurredAt: "2026-10-26T09:00:00Z",
  });
  const newer = await store.commit({
    summary: "new diagnostic meeting moved to Thursday",
    content: "new diagnostic meeting moved to Thursday",
    type: "fact", confidence: "high", sensitivity: "public", occurredAt: "2026-11-04T09:00:00Z",
  });
  const hits = await store.recall("Friday afternoon meeting schedule", { maxResults: 10 });
  assert.ok(hits.some((hit) => hit.entry.id === older.id), "hybrid raw recall keeps the superseded diagnostic match");
  assert.ok(hits.some((hit) => hit.entry.id === newer.id), "hybrid raw recall keeps the current truth match");
});

test("context-window key embeds the ±2 window and never returns synthetic neighbour docs", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  await store.commit({
    summary: "pre-alpha", content: "pre-alpha", type: "fact", confidence: "medium", sensitivity: "public",
    sourceRunId: "context-run-1", occurredAt: "2025-05-01T12:00:00Z",
  });
  await store.commit({
    summary: "alpha", content: "alpha", type: "fact", confidence: "medium", sensitivity: "public",
    sourceRunId: "context-run-1", occurredAt: "2025-05-01T12:00:00Z",
  });
  const center = await store.commit({
    summary: "beta", content: "beta", type: "fact", confidence: "medium", sensitivity: "public",
    sourceRunId: "context-run-1", occurredAt: "2025-05-01T12:00:00Z",
  });
  await store.commit({
    summary: "gamma", content: "gamma", type: "fact", confidence: "medium", sensitivity: "public",
    sourceRunId: "context-run-1", occurredAt: "2025-05-01T12:00:00Z",
  });
  await store.commit({
    summary: "epsilon", content: "epsilon", type: "fact", confidence: "medium", sensitivity: "public",
    sourceRunId: "context-run-1", occurredAt: "2025-05-01T12:00:00Z",
  });
  const hits = await store.recall("unrelated query tokens", { maxResults: 6 });
  assert.ok(
    reranker.embeddedTexts.includes("pre-alpha | alpha | beta | gamma | epsilon"),
    "the center key is embedded from two turns on each side of the current turn",
  );
  assert.ok(hits.some((hit) => hit.entry.id === center.id), "a context-key match maps back to an original memory");
  assert.ok(hits.every((hit) => !hit.entry.content.includes(" | ")), "no synthetic context document is returned as a memory");
});

test("derived fact keys retrieve their source memory without changing returned content", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  const target = await store.commit({
    summary: "Household note about the green drawer",
    content: "Household note about the green drawer",
    type: "fact", confidence: "medium", sensitivity: "public",
    semanticFactKeys: [
      "Alice keeps spare silent switches under 30 decibels in the green drawer",
      "Alice keeps spare silent switches under 30 decibels in the green drawer",
      "x",
    ],
  });
  const hits = await store.recall("Where does Alice keep silent switches?", { maxResults: 6 });
  assert.equal(hits[0]?.entry.id, target.id, "a derived key can retrieve the source memory even when raw text has no match");
  assert.equal(hits[0]?.entry.summary, "Household note about the green drawer", "generated fact text never replaces returned memory content");
  assert.ok(reranker.embeddedTexts.filter((text) => text.includes("silent switches under 30 decibels")).length >= 1);
});

test("fact-key dense similarity breaks equal cross-encoder ties without another model call", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  const plain = await store.commit({
    summary: "Plain note for the tie",
    content: "own statement: plain note for the tie",
    type: "fact", confidence: "medium", sensitivity: "public",
  });
  const factBacked = await store.commit({
    summary: "Fact-backed note for the tie",
    content: "own statement: fact-backed note for the tie",
    type: "fact", confidence: "medium", sensitivity: "public",
    semanticFactKeys: ["silent switches under 30 decibels"],
  });
  const hits = await store.recall("own statement tie question", { maxResults: 6 });
  const plainRank = hits.findIndex((hit) => hit.entry.id === plain.id);
  const factRank = hits.findIndex((hit) => hit.entry.id === factBacked.id);
  assert.notEqual(plainRank, -1);
  assert.notEqual(factRank, -1);
  assert.ok(factRank < plainRank, "equal raw cross-encoder scores are ordered by the already-computed fact cosine");
  assert.ok(hits[factRank]!.score > hits[plainRank]!.score);
});

test("derived fact keys are cleared when a memory is rewritten without replacement keys", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  const target = await store.commit({
    summary: "Household note about the green drawer",
    content: "Household note about the green drawer",
    type: "fact", confidence: "medium", sensitivity: "public",
    semanticFactKeys: ["Alice keeps spare silent switches under 30 decibels in the green drawer"],
  });
  const first = await store.recall("Where does Alice keep silent switches?", { maxResults: 6 });
  assert.equal(first[0]?.entry.id, target.id);
  await store.update(target.id, { content: "Unrelated replacement content about garden tools" });
  const rerankedBeforeSecond = reranker.rerankedTexts.length;
  const second = await store.recall("Where does Alice keep silent switches?", { maxResults: 6 });
  assert.equal(second.length, 6);
  assert.equal(
    reranker.rerankedTexts.slice(rerankedBeforeSecond).some((text) => text.includes("silent switches under 30 decibels")),
    false,
    "rewriting without keys drops the stale fact sidecar before cross-encoder scoring",
  );
});

test("replaceSemanticFactKeys attaches derived keys to an existing memory", async (t) => {
  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  const target = await store.commit({
    summary: "Household note about the green drawer",
    content: "Household note about the green drawer",
    type: "fact", confidence: "medium", sensitivity: "public",
  });
  await store.replaceSemanticFactKeys(target.id, ["Alice keeps spare silent switches under 30 decibels in the green drawer"]);
  const hits = await store.recall("Where does Alice keep silent switches?", { maxResults: 6 });
  assert.equal(hits[0]?.entry.id, target.id);
});

test("hybrid vectors persist across store instances while query encoding stays live", async (t) => {
  const reranker = new FakeReranker();
  const directory = await mkdtemp(join(tmpdir(), "memory-hybrid-reuse-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const firstStore = new MdMemoryStore({ dataDirectory: directory, semanticReranker: reranker });
  await seedLibrary(firstStore);
  await firstStore.recall("gaming headphones", { maxResults: 6 });
  assert.equal(reranker.documentEmbedCalls, 1, "first store embeds missing document vectors once");
  await firstStore.close();
  const secondReranker = new FakeReranker();
  const second = new MdMemoryStore({ dataDirectory: directory, semanticReranker: secondReranker });
  try {
    await second.recall("gaming headphones", { maxResults: 6 });
    assert.equal(secondReranker.documentEmbedCalls, 0, "reopened store reuses persisted vectors");
    assert.equal(secondReranker.queryEmbedCalls, 1, "query is embedded per recall");
  } finally {
    await second.close();
  }
});

test("semantic stage falls back for small libraries, Chinese queries, and reranker errors", async (t) => {
  const smallDir = await mkdtemp(join(tmpdir(), "memory-hybrid-small-"));
  const smallReranker = new FakeReranker();
  const small = new MdMemoryStore({ dataDirectory: smallDir, semanticReranker: smallReranker });
  t.after(async () => { await small.close(); await rm(smallDir, { recursive: true, force: true }); });
  await small.commit({
    summary: "Alice chose Sennheiser headphones for gaming",
    content: "Alice chose Sennheiser headphones for gaming",
    type: "fact", confidence: "medium", sensitivity: "public", speaker: "Alice",
  });
  const smallHits = await small.recall("What did Alice choose for gaming headphones?", { maxResults: 4 });
  assert.equal(smallHits.length, 1);
  assert.equal(smallReranker.rerankCalls, 0, "libraries below the minimum size skip semantic reranking");

  const reranker = new FakeReranker();
  const { store } = await openHybridStore(t, reranker);
  await seedLibrary(store);
  await store.recall("爱丽丝 游戏 耳机", { maxResults: 4 });
  assert.equal(reranker.rerankCalls, 0, "Chinese queries keep the lexical path");
  reranker.failRerank = true;
  const fallback = await store.recall("What did Alice choose for gaming headphones?", { maxResults: 6 });
  assert.ok(fallback.length > 0, "a reranker failure still returns lexical hits");
  assert.equal(reranker.queryEmbedCalls, 1, "failed rerank does not retry a second semantic pass on the same call");
});

test("local WordPiece tokenizer matches the cached BGE tokenizer contract", (t) => {
  const tokenizerPath = join(homedir(), ".cache", "clone-ai", "models", "bge-small-en-v1.5", "tokenizer.json");
  if (!existsSync(tokenizerPath)) {
    t.skip("local BGE tokenizer cache is not installed on this machine");
    return;
  }
  const tokenizer = LocalWordPieceTokenizer.fromFile(tokenizerPath);
  assert.deepEqual(tokenizer.encode("What activities does Melanie partake in?", 192), [101, 2054, 3450, 2515, 13286, 2112, 13808, 1999, 1029, 102]);
  assert.deepEqual(tokenizer.encode("café résumé naïve", 16), [101, 7668, 13746, 15743, 102]);
  const pair = tokenizer.encodePair("Where was James?", "He was at the park.", 32);
  assert.deepEqual([pair.types[0], pair.types[pair.types.length - 1]], [0, 1]);
  assert.equal(pair.ids.length, pair.types.length);
});
