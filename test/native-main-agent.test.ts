import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createJournalStore } from "../src/core/sqlite-journal.ts";
import {
  isNativeMainAgentSelected,
  readMainAgentRuntime,
  readNativeMainAgentEndpoint,
  runNativeMainAgentTurn,
} from "../src/main-agent/native-runtime.ts";
import { appendMainAgentTurnRecord, readMainAgentTurnRecords } from "../src/main-agent/turn-audit.ts";
import { OwnerQuestionBroker, type PendingOwnerQuestion } from "../src/main-agent/owner-questions.ts";

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("the native main agent runs tools, streams the reply and audits the turn", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-main-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const bodies: Array<Record<string, unknown>> = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    calls += 1;
    if (calls === 1) {
      return sseResponse([
        { choices: [{ delta: { reasoning_content: "synthetic-" } }] },
        { choices: [{ delta: { reasoning_content: "provider-continuation" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_authority", arguments: "{}" } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "All " } }] },
      { choices: [{ delta: { content: "set." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } },
    ]);
  }) as unknown as typeof fetch;

  const deltas: string[] = [];
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "What am I allowed to do?",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(result.error, undefined);
  assert.equal(result.reply, "All set.");
  assert.deepEqual(deltas, ["All ", "set."]);
  assert.equal(bodies.length, 2);
  const first = bodies[0] as { tools?: Array<{ function: { name: string } }> };
  assert.ok(first.tools?.some((tool) => tool.function.name === "get_authority"));
  const second = bodies[1] as { messages: Array<{ role: string; content?: string; reasoning_content?: string }> };
  assert.ok(second.messages.some((message) => message.role === "tool" && String(message.content).length > 0));
  assert.equal(second.messages.findLast((message) => message.role === "assistant")?.reasoning_content, "synthetic-provider-continuation");

  const journal = createJournalStore(directory);
  try {
    const events = await journal.list();
    assert.doesNotMatch(JSON.stringify(events), /synthetic-provider-continuation/);
    const started = events.find((event) => event.type === "main_agent.turn_started");
    const completed = events.find((event) => event.type === "main_agent.turn_completed");
    const toolStarted = events.find((event) => event.type === "agent.tool_started");
    const toolCompleted = events.find((event) => event.type === "agent.tool_completed");
    const usage = events.find((event) => event.type === "usage.recorded");
    const snapshot = events.find((event) => event.type === "main_agent.prompt_snapshot");
    assert.ok(started && completed && toolStarted && toolCompleted && usage && snapshot);
    assert.equal((started.payload as Record<string, unknown>).source, "cli");
    assert.equal((completed.payload as Record<string, unknown>).status, "completed");
    assert.equal((toolStarted.payload as Record<string, unknown>).tool, "get_authority");
    assert.equal((toolCompleted.payload as Record<string, unknown>).isError, false);
    const usagePayload = usage.payload as Record<string, unknown>;
    assert.equal(usagePayload.source, "main-agent");
    assert.equal(usagePayload.totalTokens, 36);
    assert.equal(usagePayload.modelCalls, 2);
    assert.equal((completed.payload as Record<string, unknown>).reply, "All set.");
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

// The Worker client already re-arms its request timeout when the machine
// sleeps past it; the Main Agent's own streaming request used wall-clock
// AbortSignal.timeout and aborted on wake.
// Worker 客户端已在机器休眠超过超时后重新计时；Main Agent 自己的流式请求过去用按墙钟
// 计时的 AbortSignal.timeout，会在唤醒时中止。
test("a main-agent request timeout does not fire across a machine sleep", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-sleep-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  let aborted = false;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    // The turn's context-window lookup is a fast GET; only the streaming chat
    // request is the one that crosses the simulated sleep.
    // 回合的上下文窗口查询是快速 GET；只有流式聊天请求跨过模拟的休眠。
    if (!String(url).endsWith("/chat/completions")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    // The machine sleeps right after the request starts and wakes past the timeout.
    // 请求刚发出机器就休眠，并在超过超时之后唤醒。
    offset = 120_000;
    return await new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(sseResponse([
        { choices: [{ delta: { content: "ok" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ])), 60);
      init.signal?.addEventListener("abort", () => {
        aborted = true;
        clearTimeout(timer);
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    });
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "ping",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m", timeoutMs: 40 },
    fetchImpl,
  });
  assert.equal(aborted, false);
  assert.equal(result.error, undefined);
  assert.equal(result.reply, "ok");
});

test("the native main agent includes prior turns from the ledger", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-history-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  await appendMainAgentTurnRecord(directory, {
    id: "old-turn",
    text: "Remember the blue template.",
    status: "completed",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    completedAt: new Date(Date.now() - 30_000).toISOString(),
    reply: "Noted.",
  });
  let body: { messages: Array<{ role: string; content?: string }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: string }> };
    return sseResponse([
      { choices: [{ delta: { content: "Sure." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Which template?",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "Sure.");
  assert.ok(body?.messages.some((message) => message.role === "user" && String(message.content).includes("blue template")));
  assert.ok(body?.messages.some((message) => message.role === "assistant" && message.content === "Noted."));
});

test("a cancelled turn keeps its request in history so a bare continue has a referent", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-cancelled-history-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  await appendMainAgentTurnRecord(directory, {
    id: "cancelled-turn",
    conversationId: "conversation-cancelled",
    text: "修复标题过长的问题",
    status: "interrupted",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    completedAt: new Date(Date.now() - 30_000).toISOString(),
    error: "The turn was cancelled.",
  });
  let body: { messages: Array<{ role: string; content?: string }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: string }> };
    return sseResponse([
      { choices: [{ delta: { content: "继续处理。" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    conversationId: "conversation-cancelled",
    text: "继续",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "继续处理。");
  assert.ok(body?.messages.some((message) => message.role === "user" && String(message.content).includes("修复标题过长的问题")));
  assert.ok(body?.messages.some((message) => message.role === "assistant" && String(message.content).includes("暂停")));
  assert.ok(body?.messages.some((message) => message.role === "user" && message.content === "继续"));
});

test("a Kernel tool that refuses its domain outcome is audited as an error", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-tool-error-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "refresh", type: "function", function: { name: "refresh_project_knowledge", arguments: JSON.stringify({ projectRoot: "relative/project" }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "The refresh was refused." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Refresh the project knowledge.",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
  });
  assert.equal(result.reply, "The refresh was refused.");

  const journal = createJournalStore(directory);
  try {
    const completed = (await journal.list()).find((event) => event.type === "agent.tool_completed");
    assert.equal((completed?.payload as { tool?: string; isError?: boolean }).tool, "refresh_project_knowledge");
    assert.equal((completed?.payload as { isError?: boolean }).isError, true);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("documents reach the model once while the ledger keeps only the manifest", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-documents-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let body: { messages: Array<{ role: string; content?: unknown }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: unknown }> };
    return sseResponse([
      { choices: [{ delta: { content: "Read it." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Summarize this",
    ledgerText: "Summarize this\n\n[attached documents: notes.md (11 characters)]",
    documents: [{ type: "document", name: "notes.md", mimeType: "text/markdown", text: "hello\nworld" }],
    turnId: "doc-turn",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "Read it.");
  const user = body?.messages.find((message) => message.role === "user");
  const content = typeof user?.content === "string"
    ? user.content
    : Array.isArray(user?.content)
      ? user.content.map((part) => (part as { text?: string }).text ?? "").join("\n")
      : "";
  assert.match(content, /<document name="notes\.md" media-type="text\/markdown">/);
  assert.match(content, /hello\nworld/);
  const record = (await readMainAgentTurnRecords(directory)).find((turn) => turn.id === "doc-turn");
  assert.ok(record);
  assert.match(record!.text, /\[attached documents: notes\.md \(11 characters\)\]/);
  assert.doesNotMatch(record!.text, /hello\nworld/);
});

test("the native runtime is the only Main Agent runtime", () => {
  assert.equal(isNativeMainAgentSelected({ CLONE_AI_MAIN_RUNTIME: "native" }), true);
  assert.equal(isNativeMainAgentSelected({}), true);
  assert.equal(readMainAgentRuntime({}), "native");
  assert.equal(readMainAgentRuntime({ CLONE_AI_NATIVE_MODEL: "m", CLONE_AI_NATIVE_BASE_URL: "http://x" }), "native");
  assert.equal(readMainAgentRuntime({ CLONE_AI_MAIN_RUNTIME: "native" }), "native");
  assert.throws(() => readMainAgentRuntime({ CLONE_AI_MAIN_RUNTIME: "pi" }), /has been removed/);
  assert.throws(() => readMainAgentRuntime({ CLONE_AI_MAIN_RUNTIME: "bogus" }), /Use "native"/);
  const missing = readNativeMainAgentEndpoint({});
  assert.equal(missing.endpoint, undefined);
  assert.deepEqual(missing.missing, ["CLONE_AI_NATIVE_BASE_URL", "CLONE_AI_NATIVE_MODEL"]);
  const configured = readNativeMainAgentEndpoint({ CLONE_AI_NATIVE_MODEL: "m", CLONE_AI_NATIVE_BASE_URL: "http://x/" });
  assert.equal(configured.endpoint?.baseUrl, "http://x");
  assert.equal(configured.endpoint?.model, "m");
});

test("a long transcript is compacted deterministically, keeping the newest turns verbatim", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-compact-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const long = "x".repeat(800);
  for (let index = 0; index < 20; index += 1) {
    await appendMainAgentTurnRecord(directory, {
      id: `turn-${index}`,
      text: `question ${index} ${long}`,
      status: "completed",
      startedAt: new Date(Date.now() - (20 - index) * 60_000).toISOString(),
      completedAt: new Date(Date.now() - (20 - index) * 60_000 + 1_000).toISOString(),
      reply: `answer ${index} ${long}`,
    });
  }
  let body: { messages: Array<{ role: string; content?: string }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: string }> };
    return sseResponse([
      { choices: [{ delta: { content: "OK." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "newest question",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    historyChars: 4_000,
  });
  assert.equal(result.reply, "OK.");
  const messages = body?.messages ?? [];
  assert.ok(messages.some((message) => message.role === "system" && String(message.content).includes("compacted deterministically")));
  const userMessages = messages.filter((message) => message.role === "user");
  assert.ok(userMessages.length < 20);
  assert.ok(userMessages.some((message) => String(message.content).startsWith("question 19 ")));
});

test("image attachments become OpenAI-style data URLs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-image-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let body: { messages: Array<{ role: string; content?: unknown }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: unknown }> };
    return sseResponse([
      { choices: [{ delta: { content: "red" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 } },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "What color is this image?",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
  });
  assert.equal(result.reply, "red");
  const user = body?.messages.find((message) => message.role === "user");
  assert.ok(Array.isArray(user?.content));
  const parts = user!.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
  assert.ok(parts.some((part) => part.type === "text" && part.text === "What color is this image?"));
  assert.ok(parts.some((part) => part.type === "image_url" && part.image_url?.url === "data:image/png;base64,AAAA"));
});

test("a message with no text and no attachment is labelled empty, not as an image", async (t) => {
  // The desktop surface refuses such a request before it starts a turn, but the
  // runtime's own contract still matters: the placeholder is the only user text
  // the model sees, and "(see attached image)" with no image sends it looking
  // for one.
  // 桌面入口会在回合开始前拒绝这种请求，但运行时自身的契约仍然重要：占位文字是模型能看到的
  // 唯一用户内容，而没有图片却说"(see attached image)"会让它去找一张并不存在的图。
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-empty-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let body: { messages: Array<{ role: string; content?: unknown }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: unknown }> };
    return sseResponse([
      { choices: [{ delta: { content: "ok" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  }) as unknown as typeof fetch;
  await runNativeMainAgentTurn({ dataDirectory: directory, text: "", source: "cli", endpoint: { baseUrl: "http://gateway", model: "m" }, fetchImpl });
  const user = body?.messages.find((message) => message.role === "user");
  assert.equal(user?.content, "(empty message)");
});

async function waitForQuestion(broker: OwnerQuestionBroker, timeoutMs = 5_000): Promise<PendingOwnerQuestion> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const question = broker.list()[0];
    if (question !== undefined) return question;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the owner question.");
}

test("ask_owner forwards the model's allowOther choice instead of inverting it", async (t) => {
  // allowOther is optional and defaults to true, so the tool passes it through
  // only when the model sends false. Swapping the comparison hides the owner's
  // free-text answer exactly when the model allowed it and shows it when the
  // model asked to hide it. The pending question is what the chat renders.
  // allowOther 是可选项且默认为 true，因此工具只在模型传 false 时才把它传下去。把比较方向
  // 换掉，会在模型允许自由回答时恰好藏掉所有者的"其他"输入框，而在模型要求隐藏时又显示它。
  // 待回答的问题正是聊天界面渲染的内容。
  for (const [sent, expected] of [[false, false], [true, true]] as const) {
    const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-ask-owner-"));
    const broker = new OwnerQuestionBroker();
    t.after(async () => {
      broker.closeAll();
      await rm(directory, { recursive: true, force: true });
    });
    let calls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "q1", type: "function", function: { name: "ask_owner", arguments: JSON.stringify({ question: "Which template?", choices: [{ label: "Blue" }, { label: "Green" }], allowOther: sent }) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "ok" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ]);
    }) as unknown as typeof fetch;
    const turn = runNativeMainAgentTurn({
      dataDirectory: directory,
      text: "Pick one",
      source: "cli",
      endpoint: { baseUrl: "http://gateway", model: "m" },
      fetchImpl,
      questions: broker,
    });
    const question = await waitForQuestion(broker);
    assert.equal(question.question, "Which template?");
    assert.equal(question.allowOther, expected, `model sent allowOther=${sent}`);
    broker.answer(question.id, { text: "Blue" });
    const result = await turn;
    assert.equal(result.error, undefined);
    assert.equal(result.reply, "ok");
  }
});

test("each conversation sees only its own history and records its id", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-conversations-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const startedAt = new Date(Date.now() - 120_000).toISOString();
  await appendMainAgentTurnRecord(directory, {
    id: "turn-a",
    text: "Remember the blue template.",
    status: "completed",
    startedAt,
    completedAt: startedAt,
    reply: "Noted blue.",
    conversationId: "conversation-a",
  });
  await appendMainAgentTurnRecord(directory, {
    id: "turn-b",
    text: "Remember the red template.",
    status: "completed",
    startedAt,
    completedAt: startedAt,
    reply: "Noted red.",
    conversationId: "conversation-b",
  });
  let body: { messages: Array<{ role: string; content?: string }> } | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: string }> };
    return sseResponse([
      { choices: [{ delta: { content: "Red." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Which template?",
    source: "cli",
    conversationId: "conversation-b",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "Red.");
  const messages = body?.messages ?? [];
  // The other task's history is not this task's context. 另一个任务的历史不是本任务的上下文。
  assert.ok(messages.some((message) => message.role === "user" && String(message.content).includes("red template")));
  assert.ok(!messages.some((message) => String(message.content ?? "").includes("blue template")));

  const completed = (await readMainAgentTurnRecords(directory)).find((record) => record.text === "Which template?");
  assert.equal(completed?.status, "completed");
  assert.equal(completed?.conversationId, "conversation-b");
});

test("search_history retrieves another conversation and the turn records the provenance", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-cross-search-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const at = new Date(Date.now() - 120_000).toISOString();
  await appendMainAgentTurnRecord(directory, {
    id: "blue-turn",
    text: "Remember the blue template.",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "Noted blue.",
    conversationId: "conversation-a",
  });
  await appendMainAgentTurnRecord(directory, {
    id: "red-turn",
    text: "Remember the red template.",
    status: "completed",
    startedAt: at,
    completedAt: at,
    reply: "Noted red.",
    conversationId: "conversation-b",
  });

  let secondBody: { messages: Array<{ role: string; content?: unknown }> } | undefined;
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls += 1;
    if (calls === 1) {
      return sseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "search-1",
                type: "function",
                function: { name: "search_history", arguments: JSON.stringify({ query: "blue" }) },
              }],
            },
          }],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ]);
    }
    secondBody = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: unknown }> };
    return sseResponse([
      { choices: [{ delta: { content: "Found it." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "What was the template?",
    source: "cli",
    conversationId: "conversation-b",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
  });
  assert.equal(result.reply, "Found it.");
  const messages = secondBody?.messages ?? [];
  const system = messages.find((message) => message.role === "system");
  assert.match(String(system?.content), /This task's conversation: conversation-b/);
  assert.match(String(system?.content), /search_history searches all of these conversations/);
  const toolMessage = messages.find((message) => message.role === "tool");
  assert.match(String(toolMessage?.content), /blue template/);
  assert.match(String(toolMessage?.content), /conversation a/);

  const journal = createJournalStore(directory);
  try {
    const search = (await journal.list()).find((event) => event.type === "main_agent.history_searched");
    assert.ok(search, "the search provenance must be journaled");
    const payload = search.payload as { query: string; hits: Array<{ conversationId: string }>; hitCount: number };
    assert.equal(payload.query, "blue");
    assert.equal(payload.hitCount, 1);
    assert.equal(payload.hits[0]?.conversationId, "conversation-a");
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("auto effort escalates the next Main Agent request after repeated tool failures", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-effort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const bodies: Array<{ reasoning_effort?: string }> = [];
  let calls = 0;
  const toolCallResponse = (id: string) => sseResponse([
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id,
            type: "function",
            function: { name: "definitely_not_a_tool", arguments: "{}" },
          }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
  ]);
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as { reasoning_effort?: string });
    calls += 1;
    if (calls <= 2) return toolCallResponse(`missing-${calls}`);
    return sseResponse([
      { choices: [{ delta: { content: "Escalated and finished." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Try to read a missing file.",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    effort: "low",
    effortPolicy: "auto",
    escalationEffort: "high",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.reply, "Escalated and finished.");
  assert.equal(bodies.length, 3);
  assert.equal(bodies[0]?.reasoning_effort, "low");
  assert.equal(bodies[1]?.reasoning_effort, "low");
  assert.equal(bodies[2]?.reasoning_effort, "high");
});
