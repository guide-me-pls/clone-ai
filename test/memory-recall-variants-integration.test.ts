/**
 * Deterministic contract tests for explicit recall_memory variant expansion, typo recovery,
 * speaker filter, maxResults and adjacent-turn context — plus tokenizer possessive cleanup.
 * 针对显式 recall_memory 词形/拼写扩展、拼写纠错、说话人过滤、maxResults 与相邻上下文的确定性契约测试（修复前必挂）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MdMemoryStore, tokenize } from "../src/memory/md-memory-store.ts";
import { kernelToolDefinitions, recallMemories } from "../src/main-agent/tools/kernel-tools.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clone-r5-recall-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("tokenize strips possessive 's so it never becomes a standalone s token", () => {
  const tokens = tokenize("What were Deborah's mother's hobbies?");
  assert.ok(!tokens.includes("s"), `possessive s leaked into tokens: ${tokens.join(",")}`);
  assert.ok(tokens.includes("deborah") && tokens.includes("mother") && tokens.includes("hobbies"));
});

test("explicit recall search with expandVariants matches US/UK spelling and verb inflections without lowering minRatio", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "James: I've been playing my favourite game called Apex Legends with my team",
      content: "James: I've been playing my favourite game called Apex Legends with my team",
      type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
      speaker: "James", occurredAt: "2023-02-10T12:00:00.000Z",
    });
    await store.commit({
      summary: "Jolene is developing a virtual world game inspired by fantasy novels",
      content: "Jolene is developing a virtual world game inspired by fantasy novels",
      type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
      speaker: "Jolene", occurredAt: "2023-03-01T12:00:00.000Z",
    });
    const fav = await store.recall("favourite", { maxResults: 5, expandVariants: true });
    assert.equal(fav[0]?.entry.summary.includes("Apex Legends"), true);
    const favUs = await store.recall("favorite", { maxResults: 5, expandVariants: true });
    assert.equal(favUs.some((h) => h.entry.summary.includes("Apex Legends")), true);
    const dev = await store.recall("developed", { maxResults: 5, expandVariants: true });
    assert.equal(dev[0]?.entry.summary.includes("virtual world game"), true);
  } finally {
    await store.close();
  }
});

test("explicit recall recovers zero-count typo terms only when expandVariants is enabled", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "Nate recommended Xenoblade Chronicles to Joanna",
      content: "Nate recommended Xenoblade Chronicles to Joanna",
      type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
      speaker: "Nate", occurredAt: "2023-04-01T12:00:00.000Z",
    });
    const off = await store.recall("reccomended", { maxResults: 5 });
    assert.equal(off.length, 0, "default recall must remain exact-only for absent words");
    const on = await store.recall("reccomended", { maxResults: 5, expandVariants: true });
    assert.ok(on.some((h) => h.entry.summary.includes("Xenoblade")), "explicit expandVariants must recover typo reccomended");
  } finally {
    await store.close();
  }
});

test("recallMemories honours speaker filter and maxResults via kernelToolDefinitions", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    for (let i = 0; i < 10; i += 1) {
      await store.commit({
        summary: `James hiking mountain trail number ${i}`,
        content: `James hiking mountain trail number ${i}`,
        type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
        speaker: "James", occurredAt: "2023-06-01T12:00:00.000Z",
      });
    }
    await store.commit({
      summary: "James hiking gear review by Melanie",
      content: "James hiking gear review by Melanie",
      type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
      speaker: "Melanie", occurredAt: "2023-06-02T12:00:00.000Z",
    });
  } finally {
    await store.close();
  }
  const text = await recallMemories(dir, "hiking", "main-agent", { speaker: "James", maxResults: 12 });
  const ids = [...text.matchAll(/\[mem-[^\]]+\]/g)].map((m) => m[0]);
  assert.ok(ids.length >= 10, `expected at least 10 James hits with maxResults=12, got ${ids.length}`);
  assert.ok(!text.includes("Melanie"), "speaker filter must exclude Melanie's statement");

  const tool = kernelToolDefinitions({ dataDirectory: dir }).find((x) => x.name === "recall_memory")!;
  const res = await tool.execute("tc-1", { query: "hiking", speaker: "James", maxResults: 6 });
  const out = res.content[0]!.text!;
  const outIds = [...out.matchAll(/\[mem-[^\]]+\]/g)].map((m) => m[0]);
  assert.ok(outIds.length <= 6, "maxResults must cap lines");
  assert.ok(!out.includes("Melanie"));
});
