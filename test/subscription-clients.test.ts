/**
 * Official subscription protocol clients: request shape and SSE parsing for
 * ChatGPT Responses, Claude Messages, Gemini Cloud Code Assist and Kimi OAuth.
 *
 * 官方订阅协议客户端：ChatGPT Responses、Claude Messages、Gemini Cloud Code Assist 与
 * Kimi OAuth 的请求形状与 SSE 解析。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentMessage, AgentModelRequest, AgentToolSpec } from "../src/agent/loop.ts";
import { AnthropicMessagesClient } from "../src/workers/anthropic-messages-client.ts";
import { GoogleGenAiClient } from "../src/workers/google-genai-client.ts";
import { resolveMainAgentEndpoints, resolveWorkerEndpoints } from "../src/workers/model-routing.ts";
import { ResponsesApiClient } from "../src/workers/responses-api-client.ts";
import { createSubscriptionModel } from "../src/workers/subscription-model.ts";

async function tempHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "clone-subscription-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function writeFixture(home: string, relativePath: string, content: string): Promise<void> {
  const target = join(home, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

function sseResponse(events: unknown[], status = 200): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function toolSpec(name: string): AgentToolSpec {
  return {
    name,
    description: "Read a file.",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    run: async () => ({ content: "ok" }),
  };
}

function baseRequest(messages: AgentMessage[], onDelta?: (delta: string) => void): AgentModelRequest {
  return {
    messages,
    tools: [toolSpec("read_file")],
    signal: new AbortController().signal,
    ...(onDelta === undefined ? {} : { onDelta }),
  };
}

test("ResponsesApiClient sends the Codex Responses request and parses text, tool calls and usage", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".codex/auth.json", JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "codex-access-token", refresh_token: "codex-refresh-token", account_id: "acct-9" },
  }));
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return sseResponse([
      { type: "response.output_text.delta", delta: "Hello " },
      { type: "response.output_text.delta", delta: "world" },
      { type: "response.output_item.done", item: { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a\"}" } },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 2 } } } },
    ]);
  }) as typeof fetch;
  const deltas: string[] = [];
  const client = new ResponsesApiClient({ model: "gpt-5.6-terra", effort: "high", fetchImpl, home, env: {} });
  const response = await client.complete(baseRequest([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ], (delta) => deltas.push(delta)));

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer codex-access-token");
  assert.equal(requests[0]?.headers.get("chatgpt-account-id"), "acct-9");
  assert.equal(requests[0]?.headers.get("originator"), "codex_cli_rs");
  assert.equal(requests[0]?.headers.get("openai-beta"), "responses=experimental");
  const body = requests[0]?.body as {
    model: string;
    instructions: string;
    input: Array<{ type: string; role?: string; content?: Array<{ type: string; text?: string }> }>;
    tools: Array<{ type: string; name: string }>;
    stream: boolean;
    reasoning?: { effort: string };
  };
  assert.equal(body.model, "gpt-5.6-terra");
  assert.equal(body.instructions, "sys");
  assert.equal(body.input[0]?.type, "message");
  assert.equal(body.input[0]?.role, "user");
  assert.equal(body.input[0]?.content?.[0]?.type, "input_text");
  assert.equal(body.input[0]?.content?.[0]?.text, "hi");
  assert.equal(body.tools[0]?.type, "function");
  assert.equal(body.tools[0]?.name, "read_file");
  assert.equal(body.stream, true);
  assert.equal(body.reasoning?.effort, "high");

  assert.equal(response.content, "Hello world");
  assert.deepEqual(deltas, ["Hello ", "world"]);
  assert.deepEqual(response.toolCalls, [{ id: "call_1", name: "read_file", arguments: "{\"path\":\"a\"}" }]);
  assert.deepEqual(response.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 2 });
  assert.equal(response.finishReason, "tool_calls");
});

test("ResponsesApiClient refreshes the Codex token once after a 401 and retries", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".codex/auth.json", JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "expired-token", refresh_token: "codex-refresh-token", account_id: "acct-1" },
  }));
  let calls = 0;
  const seenTokens: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://auth.openai.com/oauth/token") {
      return jsonResponse({ access_token: "renewed-token", refresh_token: "codex-refresh-token-2" });
    }
    calls += 1;
    seenTokens.push(new Headers(init?.headers).get("authorization") ?? "");
    if (calls === 1) return jsonResponse({ detail: "unauthorized" }, 401);
    return sseResponse([
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { status: "completed" } },
    ]);
  }) as typeof fetch;
  const client = new ResponsesApiClient({ model: "gpt-5.6-terra", fetchImpl, home, env: {} });
  const response = await client.complete(baseRequest([{ role: "user", content: "hi" }]));
  assert.equal(response.content, "ok");
  assert.deepEqual(seenTokens, ["Bearer expired-token", "Bearer renewed-token"]);
});

test("AnthropicMessagesClient sends the Messages request and parses text, tool use and usage", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".claude/.credentials.json", JSON.stringify({
    claudeAiOauth: { accessToken: "claude-access-token", refreshToken: "claude-refresh-token", expiresAt: 9_000_000_000_000 },
  }));
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return sseResponse([
      { type: "message_start", message: { usage: { input_tokens: 12, cache_read_input_tokens: 3 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"path\":" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"a\"}" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    ]);
  }) as typeof fetch;
  const deltas: string[] = [];
  const client = new AnthropicMessagesClient({ model: "claude-sonnet-4-5", fetchImpl, home, env: {} });
  const response = await client.complete(baseRequest([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ], (delta) => deltas.push(delta)));

  assert.equal(requests[0]?.url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer claude-access-token");
  assert.equal(requests[0]?.headers.get("anthropic-beta"), "oauth-2025-04-20");
  assert.equal(requests[0]?.headers.get("anthropic-version"), "2023-06-01");
  const body = requests[0]?.body as {
    model: string;
    system: string;
    max_tokens: number;
    messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
    tools: Array<{ name: string; input_schema: Record<string, unknown> }>;
    stream: boolean;
  };
  assert.equal(body.model, "claude-sonnet-4-5");
  assert.equal(body.system, "sys");
  assert.equal(body.messages[0]?.role, "user");
  assert.equal(body.messages[0]?.content[0]?.type, "text");
  assert.equal(body.tools[0]?.name, "read_file");
  assert.equal(body.tools[0]?.input_schema.type, "object");
  assert.equal(body.stream, true);

  assert.equal(response.content, "Hi");
  assert.deepEqual(deltas, ["Hi"]);
  assert.deepEqual(response.toolCalls, [{ id: "toolu_1", name: "read_file", arguments: "{\"path\":\"a\"}" }]);
  assert.equal(response.usage?.inputTokens, 12);
  assert.equal(response.usage?.outputTokens, 7);
  assert.equal(response.usage?.cachedInputTokens, 3);
  assert.equal(response.finishReason, "tool_use");
});

test("AnthropicMessagesClient turns tool results and images into Anthropic content blocks", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".claude/.credentials.json", JSON.stringify({
    claudeAiOauth: { accessToken: "claude-access-token", refreshToken: "claude-refresh-token", expiresAt: 9_000_000_000_000 },
  }));
  let sent: Record<string, unknown> | undefined;
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return sseResponse([
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    ]);
  }) as typeof fetch;
  const client = new AnthropicMessagesClient({ model: "claude-sonnet-4-5", fetchImpl, home, env: {} });
  await client.complete({
    messages: [
      { role: "user", content: "look" },
      { role: "assistant", content: null, toolCalls: [{ id: "toolu_1", name: "read_file", arguments: "{\"path\":\"a\"}" }] },
      { role: "tool", toolCallId: "toolu_1", content: "file text" },
    ],
    tools: [],
    signal: new AbortController().signal,
  });
  const messages = (sent as { messages: Array<{ role: string; content: Array<{ type: string; tool_use_id?: string; content?: unknown }> }> }).messages;
  assert.equal(messages[1]?.role, "assistant");
  assert.equal(messages[1]?.content[0]?.type, "tool_use");
  assert.equal(messages[2]?.role, "user");
  assert.equal(messages[2]?.content[0]?.type, "tool_result");
  assert.equal(messages[2]?.content[0]?.tool_use_id, "toolu_1");
  assert.equal(messages[2]?.content[0]?.content, "file text");
});

test("GoogleGenAiClient resolves the Code Assist project and parses streamed candidates", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".gemini/oauth_creds.json", JSON.stringify({
    access_token: "gemini-access-token",
    refresh_token: "gemini-refresh-token",
    expiry_date: 9_000_000_000_000,
  }));
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    if (url.endsWith("/v1internal:loadCodeAssist")) {
      return jsonResponse({ cloudaicompanionProject: "proj-1" });
    }
    return sseResponse([
      { response: { candidates: [{ content: { parts: [{ text: "Hello" }] } }] } },
      { response: {
        candidates: [{ content: { parts: [{ text: " world" }, { functionCall: { name: "read_file", args: { path: "a" } } }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
      } },
    ]);
  }) as typeof fetch;
  const deltas: string[] = [];
  const client = new GoogleGenAiClient({ model: "gemini-2.5-pro", fetchImpl, home, env: {} });
  const response = await client.complete(baseRequest([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ], (delta) => deltas.push(delta)));

  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
  assert.equal(requests[1]?.url, "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
  assert.equal(requests[1]?.headers.get("authorization"), "Bearer gemini-access-token");
  const body = requests[1]?.body as {
    model: string;
    project: string;
    request: {
      contents: Array<{ role: string; parts: Array<{ text?: string }> }>;
      systemInstruction: { parts: Array<{ text: string }> };
      tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
    };
  };
  assert.equal(body.model, "gemini-2.5-pro");
  assert.equal(body.project, "proj-1");
  assert.equal(body.request.contents[0]?.role, "user");
  assert.equal(body.request.contents[0]?.parts[0]?.text, "hi");
  assert.equal(body.request.systemInstruction.parts[0]?.text, "sys");
  assert.equal(body.request.tools[0]?.functionDeclarations[0]?.name, "read_file");

  assert.equal(response.content, "Hello world");
  assert.deepEqual(deltas, ["Hello", " world"]);
  assert.deepEqual(response.toolCalls, [{ id: "call-1", name: "read_file", arguments: "{\"path\":\"a\"}" }]);
  assert.deepEqual(response.usage, { inputTokens: 9, outputTokens: 4, totalTokens: 13 });
  assert.equal(response.finishReason, "stop");
});

test("createSubscriptionModel uses the Kimi OAuth token against the OpenAI-compatible endpoint", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".kimi-code/credentials/kimi-code.json", JSON.stringify({
    access_token: "kimi-access-token",
    refresh_token: "kimi-refresh-token",
    expires_at: 9_000_000_000,
  }));
  const requests: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers) });
    return jsonResponse({
      choices: [{ message: { content: "kimi ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  }) as typeof fetch;
  const model = createSubscriptionModel("kimi", { model: "kimi-for-coding", fetchImpl, home, env: {} });
  const response = await model.complete(baseRequest([{ role: "user", content: "hi" }]));
  assert.equal(requests[0]?.url, "https://api.kimi.com/coding/v1/chat/completions");
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer kimi-access-token");
  assert.equal(response.content, "kimi ok");
});

test("createSubscriptionModel picks the protocol client for each provider", () => {
  const codex = createSubscriptionModel("codex", { model: "gpt-5.6-terra" });
  const claude = createSubscriptionModel("claude", { model: "claude-sonnet-4-5" });
  const gemini = createSubscriptionModel("gemini", { model: "gemini-2.5-pro" });
  assert.ok(codex instanceof ResponsesApiClient);
  assert.ok(claude instanceof AnthropicMessagesClient);
  assert.ok(gemini instanceof GoogleGenAiClient);
});

test("oauth profiles keep their provider through main and worker routing", () => {
  const profile = {
    id: "codex",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    model: "gpt-5.6-terra",
    oauth: "codex" as const,
    uses: ["main", "worker"] as Array<"main" | "worker">,
  };
  const main = resolveMainAgentEndpoints({ environment: {}, persisted: {}, profiles: [profile] });
  assert.equal(main.endpoints[0]?.oauth, "codex");
  const worker = resolveWorkerEndpoints({ environment: {}, persisted: {}, profiles: [profile] });
  assert.equal(worker[0]?.oauth, "codex");
  assert.equal(worker[0]?.baseUrl, "https://chatgpt.com/backend-api/codex");
});
