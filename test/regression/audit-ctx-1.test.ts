/**
 * Regression: token-aware compaction must be reachable from a production turn.
 *
 * Trace audit-ctx-1: every product surface calls runNativeMainAgentTurn without
 * `contextWindow`, so the token thresholds never run and a long transcript is
 * silently truncated by the character budget with no compaction recorded.
 *
 * The turn below is invoked exactly the way the product invokes it (no
 * `contextWindow`), with a transcript that is well past the compact level of the
 * runtime's own default window. A token-aware turn journals
 * `main_agent.context_compacted`; the dead path journals nothing.
 
 *
 * 回归：按 token 的压缩必须能从生产回合到达。调用方不传窗口时，压缩也必须运行并留下记录。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import { runNativeMainAgentTurn } from "../../src/main-agent/native-runtime.ts";
import { appendMainAgentTurnRecord } from "../../src/main-agent/turn-audit.ts";

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("a production Main Agent turn records context compaction without an explicit contextWindow", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-audit-ctx-1-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));

  const bodies: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: unknown }> });
    return sseResponse([
      { choices: [{ delta: { content: "Noted." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      // The provider reports what it charged; the calibrator learns from it.
      // Provider 报告它收取的用量；标定器据此学习。
      { choices: [], usage: { prompt_tokens: 91_000, completion_tokens: 2, total_tokens: 91_002 } },
    ]);
  }) as unknown as typeof fetch;

  // A long *history* with a normal current turn must sit in the middle of the
  // compact-to-blocked band (~86,400..105,000), not 291 tokens below blocked:
  // 12 turns x 12k landed at 104,709 estimated tokens on 2d8f1ee, so registering
  // any new Kernel tool pushed the turn over 105,000 and it failed BEFORE the model
  // call instead of testing compaction. 10 turns x 13k lands at ~96,300 tokens
  // (~10k below blocked, ~10k above compact) with headroom for tool-list growth.
  // A current turn that is itself over the window cannot be compacted — the tail
  // is the message — so the case must exercise history.
  // 长「历史」加正常的当前问题必须落在“压缩—阻断”区间中段（约 86,400..105,000），
  // 而不是只比阻断线低 291 token：原先 12 轮 × 12k 在基线已达 104,709 估算 token，
  // 只要新注册任何 Kernel 工具就越过 105,000，导致在调用模型前就阻断而不是测压缩。
  // 改为 10 轮 × 13k 后约 96,300 token（距阻断与压缩线各有约 1 万 token 裕度）。
  // 当前一轮本身超窗口无法压缩（尾部就是问题本身），因此必须压历史。
  const filler = "x".repeat(13_000);
  for (let index = 0; index < 10; index += 1) {
    await appendMainAgentTurnRecord(directory, {
      id: `prior-${index}`,
      text: `question ${index} ${filler}`,
      status: "completed",
      startedAt: new Date(Date.now() - (12 - index) * 60_000).toISOString(),
      completedAt: new Date(Date.now() - (12 - index) * 60_000 + 1_000).toISOString(),
      reply: `answer ${index} ${filler}`,
    });
  }
  const longText = "Summarize this log.";

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: longText,
    source: "companion",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
  });

  assert.equal(result.reply, "Noted.");
  assert.equal(bodies.length, 1, "the turn must still reach the model");

  const journal = createJournalStore(directory);
  try {
    const events = await journal.list();
    const compacted = events.filter((event) => event.type === "main_agent.context_compacted");
    assert.equal(
      compacted.length > 0,
      true,
      `a turn past the compact level must journal main_agent.context_compacted, saw: ${events.map((event) => event.type).join(", ")}`,
    );
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});
