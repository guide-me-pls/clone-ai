/**
 * Contract tests for dated recall lines, wider explicit recall, and long-query overlap floor.
 * 针对带日期召回行、放宽显式召回条数与长查询重叠下限的契约测试（先验证修复前必挂，再验证修复后通过）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { kernelToolDefinitions, recallMemories, readMemory } from "../src/main-agent/tools/kernel-tools.ts";
import { buildMemoryContextFromCandidates } from "../src/main-agent/memory-context-builder.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clone-recall-dates-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("recallMemories renders occurrence dates, keeps type tags and returns up to 8 hits", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    for (let i = 0; i < 10; i += 1) {
      await store.commit({
        summary: `James mentioned guitar practice session number ${i}`,
        content: `James mentioned guitar practice session number ${i}`,
        type: "fact",
        confidence: "medium",
        sensitivity: "private",
        sourceRunId: "owner",
        speaker: "James",
        occurredAt: `2023-03-${String(10 + i).padStart(2, "0")}T12:00:00.000Z`,
      });
    }
  } finally {
    await store.close();
  }
  const text = await recallMemories(dir, "guitar practice");
  assert.notEqual(text, "No matching memories.");
  const itemLines = text.split("\n").filter((line) => line.startsWith("["));
  assert.equal(itemLines.length, 8, "explicit recall_memory returns up to 8 items instead of 4");
  assert.match(itemLines[0]!, /^\[0\.\d+\] \[mem-[^\]]+\] \(fact, speaker: James\) \[2023-03-1\d\] /);
});

test("explicit recall_memory keeps the precision overlap floor and renders dates on matched hits", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "Jolene finished an electrical engineering prototype at her workshop",
      content: "Jolene finished an electrical engineering prototype at her workshop",
      type: "fact",
      confidence: "high",
      sensitivity: "private",
      sourceRunId: "owner",
      occurredAt: "2023-01-22T12:00:00.000Z",
    });
  } finally {
    await store.close();
  }
  // Two-word keyword query overlaps strongly and clears the default 0.2 floor.
  // 两词关键词查询重叠度高，能通过默认 0.2 精度下限。
  const matched = await recallMemories(dir, "Jolene workshop");
  assert.match(matched, /electrical engineering prototype/);
  assert.match(matched, /\[2023-01-22\]/);
  // A long diluted question sharing only a tiny fraction of words must NOT bypass the 0.2 floor.
  // 只沾几个词的超长稀释问题绝不能绕过 0.2 精度下限（保护对抗拒答不被弱相关事实误导）。
  const diluted = "Could you remind me what specific creative workshop project Jolene was personally building and testing during those quiet winter months after she finished renovating her spacious country garage studio with her three cousins and their neighbours from the valley?";
  const broad = await recallMemories(dir, diluted);
  assert.equal(broad, "No matching memories.", "diluted long query stays at default precision floor");
});

test("readMemory includes recordedAt and memoryLine dates never exceed line cap", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    const entry = await store.commit({
      summary: "Owner prefers concise standup notes",
      content: "Owner prefers concise standup notes",
      type: "preference",
      confidence: "high",
      sensitivity: "private",
      sourceRunId: "owner",
      occurredAt: "2023-05-04T08:00:00.000Z",
      recordedAt: "2026-12-01T09:00:00.000Z",
    });
    const full = JSON.parse(await readMemory(dir, entry.id));
    assert.equal(full.recordedAt, "2026-12-01T09:00:00.000Z");
  } finally {
    await store.close();
  }
  const ctx = buildMemoryContextFromCandidates([
    { id: "m-long", summary: "Detailed preference note ".repeat(60), score: 0.9, type: "preference", createdAt: "2023-05-04T08:00:00.000Z" },
  ], { maxCharacters: 1200 });
  assert.ok(ctx !== undefined);
  assert.ok(ctx.summary.split("\n").filter((l) => l.startsWith("- ")).every((l) => l.length <= 420));
  assert.match(ctx.summary, /\[2023-05-04\]/);
});

test("recall_memory with queries fans out concurrently, deduplicates across groups and keeps date tags", async (t) => {
  const dir = await tempDir(t);
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "James plans to meet at VR Club on Saturday",
      content: "James plans to meet at VR Club on Saturday",
      type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
      speaker: "James", occurredAt: "2023-03-17T12:00:00.000Z",
    });
    await store.commit({
      summary: "John suggested McGee's bar for craft stout tasting",
      content: "John suggested McGee's bar for craft stout tasting",
      type: "fact", confidence: "high", sensitivity: "private", sourceRunId: "owner",
      speaker: "John", occurredAt: "2023-08-26T12:00:00.000Z",
    });
  } finally {
    await store.close();
  }
  const text = await recallMemories(dir, ["VR Club Saturday meeting", "McGee's craft stout tasting"]);
  assert.match(text, /Results for "VR Club Saturday meeting":/);
  assert.match(text, /Results for "McGee's craft stout tasting":/);
  assert.match(text, /VR Club/);
  assert.match(text, /McGee's/);
  assert.match(text, /\[2023-03-17\]/);
  assert.match(text, /\[2023-08-26\]/);
  const ids = [...text.matchAll(/\[mem-[^\]]+\]/g)].map((m) => m[0]);
  assert.equal(new Set(ids).size, ids.length, "a memory id never repeats across sub-query groups");

  // Exercise registered tool wiring for queries-only and missing-both error paths. 验证已注册工具的 queries 参数与缺参报错路径。
  const tools = kernelToolDefinitions({ dataDirectory: dir });
  const tool = tools.find((item) => item.name === "recall_memory")!;
  const viaTool = await tool.execute("tc-multi", { queries: ["VR Club", "McGee's"] });
  assert.notEqual((viaTool.details as { isError?: boolean }).isError, true);
  assert.match(viaTool.content[0]!.text!, /McGee's/);
  const empty = await tool.execute("tc-empty", {});
  assert.equal((empty.details as { isError?: boolean }).isError, true);
});
