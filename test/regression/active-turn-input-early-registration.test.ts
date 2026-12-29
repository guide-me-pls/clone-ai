/**
 * Regression reproduction: active-turn-input-early-registration
 *
 * The follow-up queue used to be registered only after the turn's slow
 * preparation (persisted route, hooks, prompt compilation, skills, MCP tools,
 * prompt snapshot, history, turn ledger). The desktop composer already shows
 * the turn as running when the stream request is accepted, so a follow-up
 * sent immediately after sending hit `POST /api/main-agent/queue` ->
 * `enqueueActiveTurnInput` -> "No turn is running for this conversation."
 *
 * `runNativeMainAgentTurn` now registers the queue before its first await.
 * This test pauses the turn inside preparation (`beforeTurnPreparation`),
 * enqueues a follow-up through the same function the queue endpoint calls,
 * and proves the follow-up reaches the model loop's first request.
 *
 * 回归复现：active-turn-input-early-registration
 *
 * 过去跟进队列要等回合的慢准备（持久化路由、hooks、提示词编译、技能、MCP 工具、提示词快照、
 * 历史、回合台账）完成后才注册。但桌面输入框在流请求被接受时就已把回合显示为运行中，
 * 因此刚发出消息就补充会走到 `POST /api/main-agent/queue` -> `enqueueActiveTurnInput` ->
 * “No turn is running for this conversation.”。
 *
 * 现在 `runNativeMainAgentTurn` 在第一个 await 之前就注册队列。本用例用
 * `beforeTurnPreparation` 把回合暂停在准备阶段，经由队列端点调用的同一函数排入跟进，
 * 并证明该补充进入模型循环的第一次请求。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { activeTurnInput, enqueueActiveTurnInput } from "../../src/main-agent/active-turn-input.ts";
import { runNativeMainAgentTurn } from "../../src/main-agent/native-runtime.ts";
import {
  OWNER_FOLLOW_UP_CLOSE,
  OWNER_FOLLOW_UP_OPEN,
} from "../../src/main-agent/turn-input-queue.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-early-turn-input-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("a follow-up sent while the turn is still preparing is queued and reaches the model", async (t) => {
  const directory = await tempDir(t);
  let preparationEntered!: () => void;
  const entered = new Promise<void>((resolve) => { preparationEntered = resolve; });
  let releasePreparation!: () => void;
  const gate = new Promise<void>((resolve) => { releasePreparation = resolve; });
  const requestBodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    requestBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return sseResponse([
      { choices: [{ delta: { content: "已收到补充。" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const pending = runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "整理发布清单",
    source: "companion",
    conversationId: "conversation-early-queue",
    turnId: "turn-early-queue",
    endpoint: { baseUrl: "http://gateway.invalid", model: "test-model" },
    environment: {},
    contextWindow: 100_000,
    fetchImpl,
    beforeTurnPreparation: async () => {
      preparationEntered();
      await gate;
    },
  });

  await entered;
  // This is the call POST /api/main-agent/queue makes. While the turn is still
  // preparing (prompt, skills, MCP tools, history, ledger), it must already be
  // accepted instead of refused with "No turn is running".
  // 这是 POST /api/main-agent/queue 发起的调用。回合仍在准备（提示词、技能、MCP 工具、
  // 历史与台账）时，就必须接受排队，而不是以“No turn is running”拒绝。
  const queued = enqueueActiveTurnInput(directory, "conversation-early-queue", "先别发版，把 staging 的回归跑完");
  assert.equal(queued.ok, true, "a follow-up during preparation must be queued");
  assert.equal(activeTurnInput(directory, "conversation-early-queue")?.turnId, "turn-early-queue");

  releasePreparation();
  const result = await pending;
  assert.equal(result.error, undefined);
  assert.equal(result.reply, "已收到补充。");

  assert.equal(requestBodies.length, 1);
  const serialized = JSON.stringify(requestBodies[0]?.messages ?? []);
  assert.ok(serialized.includes(OWNER_FOLLOW_UP_OPEN), "the model must see the owner follow-up marker");
  assert.ok(serialized.includes("先别发版，把 staging 的回归跑完"), "the queued follow-up must reach the model");
  assert.ok(serialized.includes(OWNER_FOLLOW_UP_CLOSE), "the follow-up must be closed as owner words");

  assert.deepEqual(
    enqueueActiveTurnInput(directory, "conversation-early-queue", "回答结束后再说的话"),
    { ok: false, reason: "no-active-turn" },
    "the queue must be released after the turn ends",
  );
});

test("a preparation failure releases the follow-up registration", async (t) => {
  const directory = await tempDir(t);
  await assert.rejects(
    runNativeMainAgentTurn({
      dataDirectory: directory,
      text: "hello",
      source: "companion",
      conversationId: "conversation-bad-config",
      turnId: "turn-bad-config",
      endpoint: { baseUrl: "http://gateway.invalid", model: "test-model" },
      environment: { CLONE_AI_BENCH_TEMPERATURE: "not-a-number" },
    }),
    /CLONE_AI_BENCH_TEMPERATURE/,
  );
  assert.equal(activeTurnInput(directory, "conversation-bad-config"), undefined);
  assert.deepEqual(
    enqueueActiveTurnInput(directory, "conversation-bad-config", "too late"),
    { ok: false, reason: "no-active-turn" },
  );
});
