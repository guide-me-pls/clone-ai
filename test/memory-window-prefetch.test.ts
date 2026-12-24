/**
 * Contract tests for opt-in turn-start window prefetch bundle and first-pull window mode.
 * 针对可选回合预注入窗口包与首拉窗口模式的契约测试：默认推送不变、secret 不泄漏、原话窗口包含邻句答案。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { buildWindowPrefetchBundle } from "../src/memory/window-recall.ts";
import { recallMemories, recallMemoriesWithMeta } from "../src/main-agent/tools/kernel-tools.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clone-prefetch-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("buildWindowPrefetchBundle returns verbatim coherent windows without touching default push contract", async (t) => {
  const dir = await tempDir(t);
  const journal = createJournalStore(dir);
  const store = new MdMemoryStore({ dataDirectory: dir });
  const runId = "r-pf";
  const lines = [
    { sp: "Caroline", txt: "Where did you go hiking last weekend?", id: "ev-pf-0" },
    { sp: "Melanie", txt: "I went hiking on Mount Tamalpais with my sister.", id: "ev-pf-1" },
    { sp: "Caroline", txt: "How was the view up there?", id: "ev-pf-2" },
    { sp: "Melanie", txt: "The view of the bay was breathtaking at sunrise.", id: "ev-pf-3" },
  ];
  for (let i = 0; i < lines.length; i += 1) {
    await journal.append({
      type: "evidence.recorded", runId,
      payload: { id: lines[i]!.id, runId, stepId: "s", producedBy: lines[i]!.sp, kind: "observation", summary: `${lines[i]!.sp}: ${lines[i]!.txt}`, locator: `conv-test-session_1#${i}`, createdAt: "2023-06-05T12:00:00.000Z" },
    });
  }
  await store.commit({
    summary: "Melanie went hiking on Mount Tamalpais", content: "I went hiking on Mount Tamalpais with my sister.",
    type: "fact", confidence: "high", sensitivity: "public", sourceRunId: runId, sourceEvidenceIds: ["ev-pf-1"], speaker: "Melanie",
    occurredAt: "2023-06-05T12:00:00.000Z",
  });
  await store.commit({
    summary: "Melanie secret vault code", content: "TOP_SECRET_VAULT_CODE_7733",
    type: "fact", confidence: "high", sensitivity: "secret", sourceRunId: runId, sourceEvidenceIds: ["ev-pf-2"], speaker: "Melanie",
    occurredAt: "2023-06-05T12:00:00.000Z",
  });
  await store.close();

  const bundle = await buildWindowPrefetchBundle(dir, "Where did Melanie go hiking and how was the view?", {
    rerankComplete: async () => '{"ranked":[1]}',
  });
  assert.ok(bundle !== undefined);
  assert.ok(bundle!.text.includes("Mount Tamalpais"));
  assert.ok(bundle!.text.includes("breathtaking at sunrise"), "adjacent answer sentence included in prefetch window");
  assert.ok(!bundle!.text.includes("TOP_SECRET_VAULT_CODE_7733"), "secret content never included");

  const defaultPush = await pushRelevantMemories({ dataDirectory: dir, query: "Mount Tamalpais hiking", journal });
  assert.ok(defaultPush !== undefined && !defaultPush!.text.includes("breathtaking at sunrise"), "default pushRelevantMemories still summary-only");
  (journal as { close?: () => void }).close?.();
});

test("first-window-per-run option serves window on first recall of a run and normal recall on subsequent calls", async (t) => {
  const dir = await tempDir(t);
  process.env.CLONE_AI_RECALL_FIRST_WINDOW = "1";
  t.after(() => { delete process.env.CLONE_AI_RECALL_FIRST_WINDOW; });
  const journal = createJournalStore(dir);
  await journal.append({ type: "evidence.recorded", runId: "r-fw", payload: { id: "ev-fw-1", runId: "r-fw", stepId: "s", producedBy: "Melanie", kind: "observation", summary: "Melanie: I bought sturdy hiking boots for mountain trails", locator: "s-test#0", createdAt: "2023-06-01T12:00:00.000Z" } });
  const store = new MdMemoryStore({ dataDirectory: dir });
  await store.commit({ summary: "Melanie bought hiking boots", content: "I bought sturdy hiking boots for mountain trails", type: "fact", confidence: "high", sensitivity: "public", sourceRunId: "r-fw", sourceEvidenceIds: ["ev-fw-1"], speaker: "Melanie", occurredAt: "2023-06-01T12:00:00.000Z" });
  await store.close();
  (journal as { close?: () => void }).close?.();

  const first = await recallMemoriesWithMeta(dir, "hiking boots Melanie", "turn-unique-1", { rerankComplete: async () => '{"ranked":[1]}' });
  assert.match(first.text, /evidence window/, "first recall in a fresh run returns window block when CLONE_AI_RECALL_FIRST_WINDOW=1");

  const second = await recallMemoriesWithMeta(dir, "hiking boots Melanie", "turn-unique-1", { mode: "lexical", rerankComplete: async () => '{"ranked":[1]}' });
  assert.ok(!second.text.includes("evidence window"), "second recall in same run uses normal recall mode");

  const anotherRun = await recallMemories(dir, "hiking boots Melanie", "turn-unique-2", { mode: "lexical" });
  void anotherRun;
});
