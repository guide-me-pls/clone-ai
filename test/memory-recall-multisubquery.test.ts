/**
 * Regression tests for multi-sub-query grouping/pool starvation bugs in recall_memory.
 * 针对 `recall_memory` 多子查询候选池与分组污染 Bug 的回归测试（修复前必挂、修复后通过）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { recallMemoriesWithMeta } from "../src/main-agent/tools/kernel-tools.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clone-multisub-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("4 sub-queries each get their own candidate pool and group label (never drops q4 or mislabels pool-0 under q1)", async (t) => {
  pinEnv(t, { CLONE_AI_FORCE_RECALL_MODE: "", CLONE_AI_WINDOW_RECALL: "0" });
  delete process.env.CLONE_AI_FORCE_RECALL_MODE;
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  const seenByReranker: string[] = [];
  try {
    // Seed 4 disjoint memories, one per sub-query. 预置 4 条关键词互不重叠的记忆，每个子查询对应一条。
    const facts = [
      { tag: "alpha", text: "Zelda alpha trail map" },
      { tag: "bravo", text: "Bravo orchid gardening" },
      { tag: "charlie", text: "Charlie telescope astronomy" },
      { tag: "delta", text: "Delta violin concerto" },
    ];
    for (const f of facts) {
      await store.commit({
        summary: f.text, content: f.text, type: "fact", confidence: "high", sensitivity: "public",
        sourceRunId: "r-ms", speaker: "James", occurredAt: "2023-03-01T12:00:00.000Z",
      });
    }

    const out = await recallMemoriesWithMeta(dir, ["alpha trail", "bravo orchid", "charlie telescope", "delta violin"], "ms-4q", {
      mode: "semantic",
      maxResults: 8,
      rerankComplete: async (p) => {
        seenByReranker.push(p.user);
        // Reranker picks only the 4th sub-query item to expose misgrouping. 重排器只选中第 4 个子查询的条目，以检验分组是否错位。
        const promptText = p.user;
        const m = promptText.match(/\[(\d+)\][^\n]*Delta violin concerto/);
        const idx = m ? Number(m[1]) : 1;
        return JSON.stringify({ ranked: [idx] });
      },
    });

    assert.equal(out.semanticApplied, true, "reranker must succeed and return delta");
    assert.ok(out.text.includes("Delta violin concerto"), `4th sub-query evidence must appear in output; got:\n${out.text}`);
    assert.ok(seenByReranker[0]?.includes("Delta violin concerto"), "reranker candidate list must include sub-query 4 candidates");
    const sections = out.text.split(/^Results for "/m).slice(1).map((sec) => {
      const quoteEnd = sec.indexOf('"');
      return { label: sec.slice(0, quoteEnd), body: sec.slice(quoteEnd) };
    });
    const deltaSec = sections.find((sec) => sec.label === "delta violin");
    const alphaSec = sections.find((sec) => sec.label === "alpha trail");
    assert.ok(deltaSec && deltaSec.body.includes("Delta violin concerto"), `delta item MUST be listed inside its own "delta violin" section, not mislabelled under queries[0]; got sections: ${JSON.stringify(sections.map((x) => ({ label: x.label, hasDelta: x.body.includes("Delta violin") })))}`);
    assert.ok(alphaSec && !alphaSec.body.includes("Delta violin concerto"), "alpha section must not contain mislabelled delta-only results");
  } finally {
    await store.close();
  }
});

test("speaker filter over-fetches wide pool before filtering so target speaker is not crowded out", async (t) => {
  pinEnv(t, { CLONE_AI_FORCE_RECALL_MODE: "", CLONE_AI_WINDOW_RECALL: "0" });
  delete process.env.CLONE_AI_FORCE_RECALL_MODE;
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    // 75 high-score distractors (more than the 60 pool cap before speaker filtering) from John with keyword "recipe cooking food", plus 3 from Melanie with same keyword.（测试场景构造）
    for (let i = 0; i < 75; i += 1) {
      await store.commit({
        summary: `recipe cooking food tips number ${i} from John kitchen`,
        content: `recipe cooking food tips number ${i} from John kitchen`,
        type: "fact", confidence: "high", sensitivity: "public",
        sourceRunId: "r-sp", speaker: "John", occurredAt: `2023-04-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      await store.commit({
        summary: `Melanie special recipe cooking food technique variant ${i}`,
        content: `Melanie special recipe cooking food technique variant ${i}`,
        type: "fact", confidence: "high", sensitivity: "public",
        sourceRunId: "r-sp", speaker: "Melanie", occurredAt: "2023-05-10T12:00:00.000Z",
      });
    }

    let poolSentToModel = 0;
    const out = await recallMemoriesWithMeta(dir, "recipe cooking food", "ms-sp", {
      mode: "semantic",
      speaker: "Melanie",
      maxResults: 8,
      rerankComplete: async (p) => {
        poolSentToModel = (p.user.match(/^\[\d+\]/gm) ?? []).length;
        // Select all candidates offered to the reranker. 选中传给重排器的全部候选。
        const idxs = Array.from({ length: poolSentToModel }, (_, i) => i + 1);
        return JSON.stringify({ ranked: idxs });
      },
    });
    assert.ok(poolSentToModel >= 3, `expected at least 3 Melanie candidates in rerank pool despite 75 John distractors, got ${poolSentToModel}`);
    assert.ok(out.text.includes("Melanie special recipe"), "Melanie's recipe items must be returned");
  } finally {
    await store.close();
  }
});

test("recall_memory defaults to lexical when mode is omitted (no rerank model call), while semantic opts in", async (t) => {
  pinEnv(t, { CLONE_AI_FORCE_RECALL_MODE: undefined, CLONE_AI_RECALL_SEMANTIC_DEFAULT: undefined });
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "Caroline likes hiking", content: "Caroline likes hiking in the mountains",
      type: "fact", confidence: "high", sensitivity: "public", sourceRunId: "r-def", speaker: "Caroline",
      occurredAt: "2023-05-01T12:00:00.000Z",
    });
  } finally {
    await store.close();
  }
  let rerankCalls = 0;
  const fakeRerank = async () => { rerankCalls += 1; return '{"ranked":[1]}'; };
  const dflt = await recallMemoriesWithMeta(dir, "Caroline hiking", "ms-def-1", { rerankComplete: fakeRerank });
  assert.equal(rerankCalls, 0, "default recall must not invoke rerank model when mode is omitted");
  assert.equal(dflt.semanticApplied, false);
  assert.ok(dflt.text.includes("Caroline likes hiking"));

  const sem = await recallMemoriesWithMeta(dir, "Caroline hiking", "ms-def-2", { mode: "semantic", rerankComplete: fakeRerank });
  assert.equal(rerankCalls, 1, "explicit semantic mode invokes the rerank model");
  assert.ok(sem.semanticRequested);
});
