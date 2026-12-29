/**
 * Contract tests for evidence-window recall and window-level LLM reranking.
 * 证据小窗口检索与窗口级 LLM 重排的契约测试：跨窗口去重不重复句、日期与说话人标签、secret 屏蔽、原话不改写。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { buildEvidenceWindows, parseWindowRerankOutput, runWindowRecall } from "../src/memory/window-recall.ts";
import { recallMemories } from "../src/main-agent/tools/kernel-tools.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clone-win-recall-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("parseWindowRerankOutput handles ranked indices and explicit empty selection", () => {
  assert.deepEqual(parseWindowRerankOutput('{"ranked":[3,1,3,99]}', 4), { ok: true, indices: [2, 0] });
  assert.deepEqual(parseWindowRerankOutput('{"ranked":[]}', 4), { ok: true, indices: [] });
  assert.equal(parseWindowRerankOutput("sorry not json", 4).ok, false);
});

test("buildEvidenceWindows merges nearby anchors and never repeats a turn across windows", () => {
  const slices = [
    {
      memoryId: "m-a", sessionKey: "s1",
      turns: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ({ turnId: `t-${i}`, speaker: i % 2 === 0 ? "John" : "Melanie", at: `2023-05-01T10:0${i}:00Z`, text: `Turn number ${i}`, isSource: i === 3 })),
    },
    {
      memoryId: "m-b", sessionKey: "s1",
      turns: [2, 3, 4, 5, 6].map((i) => ({ turnId: `t-${i}`, speaker: i % 2 === 0 ? "John" : "Melanie", at: `2023-05-01T10:0${i}:00Z`, text: `Turn number ${i}`, isSource: i === 4 })),
    },
  ];
  const wins = buildEvidenceWindows(slices, [{ id: "m-a", score: 0.9 }, { id: "m-b", score: 0.8 }], { prev: 1, next: 1 });
  assert.equal(wins.length, 1, "overlapping windows around adjacent anchors merge into one window");
  assert.match(wins[0]!.textForRerank, /Turn number 2/);
  assert.match(wins[0]!.textForRerank, /Turn number 4/);
  assert.ok(!wins[0]!.textForRerank.includes("John: John:"), "no duplicated speaker prefixes");
  assert.match(wins[0]!.textForRerank, /\[2023-05-01\] Mon/);
});

test("runWindowRecall builds context windows and LLM selects windows; secret never enters windows", async (t) => {
  const dir = await tempDir(t);
  const journal = createJournalStore(dir);
  const store = new MdMemoryStore({ dataDirectory: dir });
  const runId = "r-win";
  const lines = [
    { sp: "John", txt: "Did you decide on the venue for the workshop?", id: "ev-w-0" },
    { sp: "Melanie", txt: "I booked the sunny rooftop garden downtown for Saturday.", id: "ev-w-1" },
    { sp: "John", txt: "How much deposit did they ask for?", id: "ev-w-2" },
    { sp: "Melanie", txt: "The deposit was three hundred dollars.", id: "ev-w-3" },
    { sp: "John", txt: "Sounds good to me!", id: "ev-w-4" },
  ];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    await journal.append({
      type: "evidence.recorded", runId,
      payload: { id: l.id, runId, stepId: "s", producedBy: l.sp, kind: "observation", summary: `${l.sp}: ${l.txt}`, locator: `conv-test-session_1#${i}`, createdAt: "2023-05-10T12:00:00.000Z" },
    });
  }
  const mainMem = await store.commit({
    summary: "Melanie booked sunny rooftop garden downtown", content: "I booked the sunny rooftop garden downtown for Saturday.",
    type: "fact", confidence: "high", sensitivity: "public", sourceRunId: runId, sourceEvidenceIds: ["ev-w-1"], speaker: "Melanie",
    occurredAt: "2023-05-10T12:00:00.000Z",
  });
  await store.commit({
    summary: "Workshop secret password", content: "TOP_SECRET_WORKSHOP_KEYCARD_4455",
    type: "fact", confidence: "high", sensitivity: "secret", sourceRunId: runId, sourceEvidenceIds: ["ev-w-2"], speaker: "John",
    occurredAt: "2023-05-10T12:00:00.000Z",
  });
  await store.close();

    // Pure window without rerank
  // 不开重排的纯窗口模式。
  const plain = await runWindowRecall(dir, "rooftop garden workshop", [{ memory: { id: mainMem.id, sensitivity: "public" }, score: 0.8 }], {
    rerank: false, prev: 1, next: 2,
  });
  assert.equal(plain.selected.length, 1);
  const wText = plain.selected[0]!.textForRerank;
  assert.match(wText, /Melanie:/);
  assert.match(wText, /three hundred dollars/, "answer in later neighbour turn is inside the window");

    // With LLM rerank selection via recallMemories mode=window
  // 通过 recallMemories mode=window 调用带 LLM 重排的窗口选择。
  process.env.CLONE_AI_FORCE_RECALL_MODE = "window";
  t.after(() => { delete process.env.CLONE_AI_FORCE_RECALL_MODE; });
  const out = await recallMemories(dir, "rooftop garden downtown booked", runId, {
    mode: "window" as any,
    rerankComplete: async () => '{"ranked":[1]}',
  });
  assert.match(out, /evidence window/);
  assert.match(out, /three hundred dollars/, "full context window served to main model, not isolated fragment");
  assert.ok(!out.includes("TOP_SECRET_WORKSHOP_KEYCARD_4455"), "secret memory text never leaks into windows");

  const j2 = createJournalStore(dir);
  const pushed = await pushRelevantMemories({ dataDirectory: dir, query: "rooftop garden", journal: j2 });
  (j2 as { close?: () => void }).close?.();
  assert.ok(pushed !== undefined && !pushed!.text.includes("three hundred dollars"), "default push remains summary-only");
});
