/**
 * Tests for keyword-centered excerpts and substantive/stem-aware scoring in search_history.
 * 针对 search_history 命中居中摘录与实词/词形加权评分的测试（修复前必挂）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { searchOwnerHistory } from "../src/main-agent/history-search.ts";

async function dir(t: TestContext): Promise<string> {
  const p = await mkdtemp(join(tmpdir(), "clone-hist-win-"));
  t.after(async () => rm(p, { recursive: true, force: true }));
  return p;
}

test("search_history excerpt centers on the matched detail beyond character 600", async (t) => {
  const path = await dir(t);
  const filler = "We discussed general weekend plans and ordinary errands without specifics. ".repeat(20);
  await appendMainAgentTurnRecord(path, {
    id: "turn-late-hit", conversationId: "conv-a", startedAt: "2023-05-08T10:00:00.000Z", completedAt: "2023-05-08T10:00:05.000Z",
    status: "completed",
    text: filler.slice(0, 900),
    reply: "The exact keyboard model you bought was the Keychron Q1 Pro in navy blue.",
  });
  const res = await searchOwnerHistory(path, "Keychron navy", { conversationId: "conv-a" });
  assert.equal(res.hits.length, 1);
  assert.ok(res.hits[0]!.excerpt.includes("Keychron Q1 Pro"), res.hits[0]!.excerpt);
});

test("search_history weights rare substantive terms above stopword-only matches and supports inflections", async (t) => {
  const path = await dir(t);
// Turn A matches only function words and is newer, while turn B holds the inflected topic word. Turn A 只命中虚词但时间更晚，Turn B 含词形变形后的主题实词。
  await appendMainAgentTurnRecord(path, {
    id: "turn-stop", conversationId: "conv-a", startedAt: "2023-05-09T10:00:00.000Z", completedAt: "2023-05-09T10:00:05.000Z",
    status: "completed", text: "the and or but", reply: "The and and.",
  });
  await appendMainAgentTurnRecord(path, {
    id: "turn-real", conversationId: "conv-a", startedAt: "2023-05-02T10:00:00.000Z", completedAt: "2023-05-02T10:00:05.000Z",
    status: "completed", text: "I ran two marathons last spring.", reply: "Training took months.",
  });
  const res = await searchOwnerHistory(path, "the and marathon", { conversationId: "conv-a" });
  assert.ok(res.hits.some((h) => h.turnId === "turn-real"), "inflected marathons must be found");
  assert.equal(res.hits[0]!.turnId, "turn-real", "substantive match must outrank stopword-only match");
});
