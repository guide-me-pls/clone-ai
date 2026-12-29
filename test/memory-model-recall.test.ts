/**
 * Contract tests for model-assisted recall rerank and deterministic recall context fixes.
 * 针对模型辅助召回重排与确定性召回上下文修复的契约测试（修复前必挂，修复后通过）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { kernelToolDefinitions, recallMemories } from "../src/main-agent/tools/kernel-tools.ts";
import {
  formatRecallDateTag,
  parseRerankIndices,
  rerankCandidatesWithModel,
} from "../src/memory/semantic-rerank.ts";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clone-model-recall-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("parseRerankIndices keeps valid unique in-range indices and rejects garbage", () => {
  assert.deepEqual(parseRerankIndices('{"ranked":[3,1,1,9,0,-2,"x",2]}', 6), [2, 0, 1]);
  assert.deepEqual(parseRerankIndices('Here is the order:\n{"ranked": [4, 2]}', 5), [3, 1]);
  assert.deepEqual(parseRerankIndices("[5,3,2]", 6), [4, 2, 1]);
  assert.deepEqual(parseRerankIndices("not json at all", 5), []);
  assert.deepEqual(parseRerankIndices('{"ranked":"oops"}', 5), []);
});

test("rerankCandidatesWithModel never sends secret entries and falls back to pool order on failure", async () => {
  const mk = (id: string, sensitivity: "public" | "secret") => ({
    memory: {
      id, summary: `summary ${id}`, content: `content ${id}`, type: "fact", status: "active",
      confidence: "medium", sensitivity, sourceRunId: "r", sourceEvidenceIds: [],
      createdAt: "2023-05-05T12:00:00.000Z", updatedAt: "2023-05-05T12:00:00.000Z",
      accessCount: 0, speaker: "James",
    },
    score: 0.5,
    matchedTerms: [],
  });
  const pool = [mk("m1", "public"), mk("m2", "secret"), mk("m3", "public")] as any;
  let seenPrompt: string = "";
  const ordered = await rerankCandidatesWithModel("q", pool, {
    complete: async (prompt) => {
      seenPrompt = `${prompt.system}\n${prompt.user}`;
      return '{"ranked":[2,1]}';
    },
  });
  assert.equal(seenPrompt.includes("m2"), false, "secret memory id must never enter rerank prompt");
  assert.equal(seenPrompt.includes("content m2"), false, "secret content must never enter rerank prompt");
  assert.deepEqual(ordered.map((m: any) => m.memory.id), ["m3", "m1"], "public pool items ordered by model picks");

  const fallback = await rerankCandidatesWithModel("q", pool, {
    complete: async () => { throw new Error("provider down"); },
  });
  assert.deepEqual(fallback.map((m: any) => m.memory.id), ["m1", "m3"], "provider failure falls back to original pool order");
});

test("MemoryGovernance.recall forwards minRatio so semantic candidate pools can widen", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  const journal = createJournalStore(dir);
  const gov = new MemoryGovernance({ store, journal });
  try {
    await store.commit({
      summary: "Jolene finished an electrical engineering prototype at her workshop",
      content: "Jolene finished an electrical engineering prototype at her workshop",
      type: "fact", confidence: "high", sensitivity: "public", sourceRunId: "owner",
      speaker: "Jolene", occurredAt: "2023-01-22T12:00:00.000Z",
    });
    const q = "Could you remind me what specific creative workshop project Jolene was personally building and testing during those quiet winter months after she finished renovating her spacious country garage studio with her three cousins and their neighbours from the valley?";
    const strict = await gov.recall(q, { maxResults: 10, minRatio: 0.2 });
    const wide = await gov.recall(q, { maxResults: 10, minRatio: 0.05 });
    assert.equal(strict.length, 0, "0.2 floor filters diluted query");
    assert.ok(wide.length >= 1, "0.05 minRatio passed through governance returns candidate for pool");
  } finally {
    await gov.close();
    (journal as unknown as { close?: () => void }).close?.();
  }
});

test("recallMemories companion lines include AFTER-source answer, not only before-source setup", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  const journal: any = createJournalStore(dir);
  const runId = "locomo-test";
  await journal.append({ type: "run.created", runId, payload: { id: runId } });
  const turns = [
    { speaker: "James", text: "I want to get better at football video games this year.", id: "ev-t-0" },
    { speaker: "John", text: "FIFA 23 is awesome. You need to practice a little first, and then we can play together.", id: "ev-t-1" },
    { speaker: "James", text: "Great idea! I hope it's easy to control.", id: "ev-t-2" },
    { speaker: "John", text: "Not at all, all you need is a gamepad and a sense of timing.", id: "ev-t-3" },
    { speaker: "James", text: "Great! Well, I'll go train!", id: "ev-t-4" },
  ];
  for (let i = 0; i < turns.length; i += 1) {
    const r = turns[i]!;
    await journal.append({
      type: "evidence.recorded", runId,
      payload: {
        id: r.id, runId, stepId: "s", producedBy: r.speaker, kind: "observation",
        summary: `${r.speaker}: ${r.text}`, locator: `test-session_1#${i}`, createdAt: "2022-11-05T12:00:00.000Z",
      },
    });
  }
  await store.commit({
    summary: "John: You need to practice a little first, and then we can play together.",
    content: "John: You need to practice a little first, and then we can play together.",
    type: "fact", confidence: "medium", sensitivity: "public", sourceRunId: runId,
    sourceEvidenceIds: ["ev-t-1"], speaker: "John", occurredAt: "2022-11-05T12:00:00.000Z",
  });
  await store.close();
  journal.close?.();

  const text = await recallMemories(dir, "practice together", "main-agent", { maxResults: 4, attachCompanion: true } as any);
  assert.match(text, /Adjacent turns/, "strong hit should attach adjacent lines");
  assert.match(text, /gamepad and a sense of timing/, "after-source answer must appear in adjacent lines");
  assert.match(formatRecallDateTag("2022-11-07T12:00:00.000Z"), /^\[2022-11-07\] Mon$/);
});

test("recall_memory semantic mode uses injected reranker or cleanly falls back to strict lexical on failure", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "Melanie: Just got some new shoes, too! Pink sneakers from the shop.",
      content: "Melanie: Just got some new shoes, too! Pink sneakers from the shop.",
      type: "fact", confidence: "medium", sensitivity: "public", sourceRunId: "owner",
      speaker: "Melanie", occurredAt: "2023-03-01T12:00:00.000Z",
    });
  } finally {
    await store.close();
  }
  const tool = kernelToolDefinitions({
    dataDirectory: dir,
    recallRerankComplete: async () => '{"ranked":[1]}',
  } as any).find((x) => x.name === "recall_memory")!;
  const sem = await tool.execute("tc-sem", { query: "What shoes did Melanie buy recently?", mode: "semantic" });
  const text = sem.content[0]!.text!;
  assert.match(text, /Pink sneakers/, "semantic rerank mode surfaces paraphrased evidence with 1 valid pick");

  const fallbackTool = kernelToolDefinitions({
    dataDirectory: dir,
    recallRerankComplete: async () => { throw new Error("gateway unreachable"); },
  } as any).find((x) => x.name === "recall_memory")!;
  const fb = await fallbackTool.execute("tc-fb", { query: "What shoes did Melanie buy recently?", mode: "semantic" });
  assert.equal((fb.details as { isError?: boolean })?.isError, undefined, "semantic fallback is never a tool error");
});
