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

test("window lines resolve relative time and never trim the source turn first when over budget", async (t) => {
  const { buildEvidenceWindows } = await import("../src/memory/window-recall.ts");
  const { pinEnv } = await import("./helpers/pinned-env.ts");
  pinEnv(t, {});
  const slices = [{
    memoryId: "m-rel",
    sessionKey: "s1",
    turns: [
      { turnId: "D1:1", speaker: "John", at: "2023-07-31T12:00:00.000Z", text: "How is training going?", isSource: false },
      { turnId: "D1:2", speaker: "John", at: "2023-07-31T12:00:00.000Z", text: "Padding neighbour sentence that is rather long indeed to test trimming order.", isSource: false },
      { turnId: "D1:3", speaker: "John", at: "2023-07-31T12:00:00.000Z", text: "Last Sunday we had our first call-out, and it was intense.", isSource: true },
      { turnId: "D1:4", speaker: "Maria", at: "2023-07-31T12:00:00.000Z", text: "Glad you made it back safe.", isSource: false },
    ],
  }];
  const wins = buildEvidenceWindows(slices, [{ id: "m-rel", score: 1 }], { prev: 2, next: 1, maxWindowChars: 105 });
  assert.equal(wins.length, 1);
  assert.ok(wins[0]!.textForRerank.includes("Last Sunday we had our first call-out"), "source evidence turn is kept when trimming non-source padding");
  assert.ok(wins[0]!.textForRerank.includes('time ref: "Last Sunday"=2023-07-30'), "relative time resolved against message date (2023-07-30)");
});

test("compileMainAgentPrompt wires window prefetch into memoryContext when enabled, isolated from push failures and default OFF", async (t) => {
  const dir = await tempDir(t);
  const { pinEnv } = await import("./helpers/pinned-env.ts");
  const { compileMainAgentPrompt, windowPrefetchEnabled } = await import("../src/main-agent/prompt.ts");
  pinEnv(t, { CLONE_AI_WINDOW_PREFETCH: "0" });
  assert.equal(windowPrefetchEnabled(process.env), false);
  pinEnv(t, { CLONE_AI_WINDOW_PREFETCH: "1" });
  assert.equal(windowPrefetchEnabled(process.env), true);
  pinEnv(t, { CLONE_AI_WINDOW_PREFETCH: undefined });
  assert.equal(windowPrefetchEnabled(process.env), true, "default window prefetch is ON after passing R10 pre-registered gate");

  let called = 0;
  const fakeBuild = async () => {
    called += 1;
    return { text: "[2023-05-01] Mon Melanie: exact verbatim evidence line", windowCount: 1, memoryIds: ["m1"], rerankApplied: true, elapsedMs: 5 };
  };
  const off = await compileMainAgentPrompt({ dataDirectory: dir, query: "hiking", environment: { ...process.env, CLONE_AI_WINDOW_PREFETCH: "0" }, windowPrefetchBuild: fakeBuild });
  assert.equal(off.windowPrefetch, undefined);
  assert.equal(called, 0);

  const on = await compileMainAgentPrompt({ dataDirectory: dir, query: "hiking", environment: { ...process.env, CLONE_AI_WINDOW_PREFETCH: "1" }, windowPrefetchBuild: fakeBuild });
  const defaultOn = await compileMainAgentPrompt({
    dataDirectory: dir, query: "hiking",
    environment: (() => { const e = { ...process.env }; delete e.CLONE_AI_WINDOW_PREFETCH; return e; })(),
    windowPrefetchBuild: fakeBuild,
  });
  assert.ok(defaultOn.windowPrefetch?.includes("exact verbatim evidence line"), "prefetch runs by default when env flag is unset");
  assert.ok(on.windowPrefetch?.includes("exact verbatim evidence line"));
  assert.ok(on.systemPrompt.includes("exact verbatim evidence line"), "systemPrompt carries the prefetched window block");
  assert.ok(on.memoryContext?.includes("exact verbatim evidence line"));
  assert.equal(called, 2);

  const failing = await compileMainAgentPrompt({
    dataDirectory: dir, query: "hiking", environment: { ...process.env, CLONE_AI_WINDOW_PREFETCH: "1" },
    windowPrefetchBuild: async () => { throw new Error("rerank endpoint timeout"); },
  });
  assert.equal(failing.windowPrefetch, undefined);
  assert.ok(failing.systemPrompt.length > 0, "prefetch failure never breaks the turn prompt");
});

test("rerank usage tracker accumulates tokens across nested calls and restores scope afterwards", async (t) => {
  const { runWithRerankUsageTracking, emptyRerankUsage } = await import("../src/memory/semantic-rerank.ts");
  const { pinEnv } = await import("./helpers/pinned-env.ts");
  pinEnv(t, {});
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    calls.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"ranked":[1]}' } }],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const acc = emptyRerankUsage();
  const p = { system: "sys", user: "usr", model: "my-provider/moonshotai/kimi-k3.2-flash", temperature: 1 };
  await runWithRerankUsageTracking(acc, async () => {
    const { completeRerankPrompt } = await import("../src/memory/semantic-rerank.ts");
    await Promise.all([
      completeRerankPrompt(p, { baseUrl: "http://rerank.local" }),
      completeRerankPrompt(p, { baseUrl: "http://rerank.local" }),
    ]);
  });
  assert.equal(acc.modelCalls, 2);
  assert.equal(acc.totalTokens, 300);
  assert.equal(calls.length, 2);

  // Outside the scope, tokens must not leak into acc. 作用域外调用绝不能污染已收集的累加器。
  const { completeRerankPrompt } = await import("../src/memory/semantic-rerank.ts");
  await completeRerankPrompt(p, { baseUrl: "http://rerank.local" });
  assert.equal(acc.totalTokens, 300);
});
