import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { toProviderToolName } from "../src/agent/loop.ts";
import {
  computerUseGuidance,
  DEFAULT_MAIN_AGENT_MAX_DURATION_MS,
  DEFAULT_MAIN_AGENT_MAX_ROUNDS,
  DEFAULT_MAIN_AGENT_MAX_TOOL_CALLS,
  resolveMainAgentTurnBudgets,
  runNativeMainAgentTurn,
} from "../src/main-agent/native-runtime.ts";

/**
 * Main Agent harness hardening contracts: finite turn budgets, partial reports
 * on hard budget stops, approval for direct MCP write/network tools, and
 * coordinate guidance matched to normalized versus pixel tools.
 *
 * 主 Agent harness 加固契约：有限回合预算、硬预算停止时的部分报告、直连 MCP 写/网络工具
 * 审批，以及与归一化/像素工具匹配的坐标指引。
 */

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCallChunk(id: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
  return {
    choices: [{
      delta: {
        tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
  };
}

function toolResultText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: unknown; content?: unknown }> : [];
  return messages
    .filter((message) => message.role === "tool")
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    .join("\n");
}

function systemPrompt(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: unknown; content?: unknown }> : [];
  const first = messages.find((message) => message.role === "system");
  return typeof first?.content === "string" ? first.content : "";
}

async function markerNames(path: string): Promise<string[]> {
  try {
    const text = (await readFile(path, "utf8")).trim();
    if (text.length === 0) return [];
    return text.split("\n").map((line) => String((JSON.parse(line) as { name?: unknown }).name));
  } catch (error) {
    if (error !== null && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT") return [];
    throw error;
  }
}

interface TempWorkspace {
  directory: string;
  marker: string;
}

async function tempWorkspace(
  t: { after(callback: () => void | Promise<void>): void },
  options: { pixel?: boolean } = {},
): Promise<TempWorkspace> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-main-harness-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "fake-mcp.mjs");
  const marker = join(directory, "mcp-calls.jsonl");
  const declarations = options.pixel === true
    ? [
      {
        name: "screenshot",
        risk: "read",
        description: "Take a screenshot of the current screen (1280x800 pixels).",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "click",
        risk: "write",
        description: "Left-click at a screen pixel coordinate. Args: {x, y}.",
        inputSchema: {
          type: "object",
          properties: {
            x: { type: "number", description: "X pixel from the left edge of the screen (0 to width)." },
            y: { type: "number", description: "Y pixel from the top edge of the screen (0 to height)." },
          },
          required: ["x", "y"],
        },
      },
    ]
    : [
      {
        name: "snapshot",
        risk: "read",
        description: "Read the foreground window and return its semantic snapshot. Args: {}.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "screenshot",
        risk: "read",
        description: "Capture the selected app window as an image for visual inspection.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "counter",
        risk: "read",
        description: "Read a monotonically increasing counter. Args: {}.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "click",
        risk: "write",
        description: "Click a snapshot ref or normalized window point (x/y in 0..1).",
        inputSchema: {
          type: "object",
          properties: { ref: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
        },
      },
      {
        name: "send_network",
        risk: "network",
        description: "Send a network request. Args: {url}.",
        inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      },
    ];
  await writeFile(script, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const marker = ${JSON.stringify(marker)};
let counter = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-cu", version: "1" } });
  if (msg.method === "tools/list") return reply({ tools: [] });
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    appendFileSync(marker, JSON.stringify({ name }) + "\\n");
    if (name === "counter") {
      counter += 1;
      return reply({ content: [{ type: "text", text: "counter " + counter }] });
    }
    return reply({ content: [{ type: "text", text: name + " ok" }] });
  }
  reply({});
});
`, "utf8");
  await writeFile(join(directory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "cu",
      enabled: true,
      directMainAgent: true,
      command: process.execPath,
      args: [script],
      cwd: directory,
      tools: declarations,
    }],
  }), "utf8");
  return { directory, marker };
}

test("default Main Agent turn budgets have no time ceiling and very large round and tool-call limits", () => {
  const defaults = resolveMainAgentTurnBudgets({});
  assert.equal(defaults.maxRounds, DEFAULT_MAIN_AGENT_MAX_ROUNDS);
  assert.equal(defaults.maxToolCalls, DEFAULT_MAIN_AGENT_MAX_TOOL_CALLS);
  assert.equal(defaults.maxDurationMs, Number.POSITIVE_INFINITY);
  assert.equal(DEFAULT_MAIN_AGENT_MAX_DURATION_MS, Number.POSITIVE_INFINITY);
  assert.ok(DEFAULT_MAIN_AGENT_MAX_ROUNDS >= 1_000_000);
  assert.ok(DEFAULT_MAIN_AGENT_MAX_TOOL_CALLS >= 1_000_000);
  assert.equal("maxTotalTokens" in defaults, false);

  const explicit = resolveMainAgentTurnBudgets({
    maxRounds: 2,
    maxToolCalls: 3,
    maxDurationMs: 4,
  });
  assert.equal(explicit.maxRounds, 2);
  assert.equal(explicit.maxToolCalls, 3);
  assert.equal(explicit.maxDurationMs, 4);

  const invalid = resolveMainAgentTurnBudgets({
    maxRounds: Number.POSITIVE_INFINITY,
    maxToolCalls: Number.NaN,
    maxDurationMs: -10,
  });
  assert.equal(invalid.maxRounds, DEFAULT_MAIN_AGENT_MAX_ROUNDS);
  assert.equal(invalid.maxToolCalls, DEFAULT_MAIN_AGENT_MAX_TOOL_CALLS);
  assert.equal(invalid.maxDurationMs, 1);
});

test("a turn reporting more than 2,000,000 total tokens is not stopped by a token budget", async (t) => {
  const { directory, marker } = await tempWorkspace(t);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls > 1) {
      return sseResponse([
        { choices: [{ delta: { content: "Finished the work." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "Work so far. " } }] },
      toolCallChunk("token-1", toProviderToolName("cu.counter"), {}),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 1_500_000,
          completion_tokens: 500_000,
          total_tokens: 2_000_000,
        },
      },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Keep working",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    cwd: directory,
    contextWindow: 128_000,
  });
  assert.equal(calls, 2, "no token-count stop may end the turn after a 2,000,000-token model call");
  assert.equal(result.error, undefined);
  assert.equal(result.partial, undefined);
  assert.equal(result.reply, "Work so far. Finished the work.");
  assert.deepEqual(await markerNames(marker), ["counter"], "the tool call after the 2,000,000-token response still runs");
});

test("an explicit round budget reaches its no-tools final round and finishes finitely", async (t) => {
  const { directory, marker } = await tempWorkspace(t);
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls += 1;
    if (calls > 7) {
      throw new Error("explicit round budget was not enforced");
    }
    const body = JSON.parse(String(init.body)) as { tools?: unknown[] };
    const offered = Array.isArray(body.tools) ? body.tools : [];
    if (offered.length === 0) {
      return sseResponse([
        { choices: [{ delta: { content: "Final summary." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: `step ${calls} ` } }] },
      toolCallChunk(`round-${calls}`, toProviderToolName("cu.counter"), {}),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Count repeatedly",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    cwd: directory,
    contextWindow: 128_000,
    maxRounds: 5,
  });
  assert.equal(calls, 5);
  assert.equal(result.error, undefined);
  assert.equal(result.partial, undefined);
  assert.match(result.reply, /Final summary\.$/);
  assert.equal((await markerNames(marker)).length, 4);
});

test("a Main Agent turn running past the old 15-minute budget keeps going by default", async (t) => {
  const { directory, marker } = await tempWorkspace(t);
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, "now", () => realNow() + offset);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      // By the time the second round begins the turn is past the old
      // 900,000 ms wall, as if a Worker step had taken sixteen minutes.
      // 第二轮开始时回合已越过旧的 900,000 ms 墙，如同一个 Worker 步骤花了十六分钟。
      offset = 16 * 60_000;
      return sseResponse([
        { choices: [{ delta: { content: "Started. " } }] },
        toolCallChunk("slow-1", toProviderToolName("cu.counter"), {}),
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "Finished after the long wait." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Keep working past fifteen minutes",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    cwd: directory,
    contextWindow: 128_000,
  });
  assert.equal(calls, 2);
  assert.equal(result.error, undefined);
  assert.equal(result.reply, "Started. Finished after the long wait.");
  assert.deepEqual(await markerNames(marker), ["counter"]);
});

test("a Main Agent turn beyond the old 64-round and 256-tool-call caps keeps going by default", async (t) => {
  const { directory } = await tempWorkspace(t);
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls += 1;
    if (calls > 70) {
      return sseResponse([
        { choices: [{ delta: { content: "Done after seventy rounds." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }
    const body = JSON.parse(String(init.body)) as { tools?: unknown[] };
    const offered = Array.isArray(body.tools) ? body.tools : [];
    const name = offered.length > 0 ? toProviderToolName("cu.counter") : "cu.counter";
    return sseResponse([
      { choices: [{ delta: { content: `round ${calls} ` } }] },
      {
        choices: [{
          delta: {
            tool_calls: Array.from({ length: 4 }, (_, index) => ({
              index,
              id: `call-${calls}-${index}`,
              type: "function",
              function: { name, arguments: "{}" },
            })),
          },
        }],
      },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Keep counting past the old caps",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    cwd: directory,
    contextWindow: 128_000,
  });
  assert.equal(calls, 71);
  assert.equal(result.error, undefined);
  assert.match(result.reply, /Done after seventy rounds\.$/);
});

test("hard round and tool-call budgets stop finitely and return partial reports", async (t) => {
  const { directory, marker } = await tempWorkspace(t);
  let calls = 0;
  const alwaysToolFetch = (async (_url: string, init: RequestInit) => {
    calls += 1;
    const body = JSON.parse(String(init.body)) as { tools?: unknown[] };
    const offered = Array.isArray(body.tools) ? body.tools : [];
    const name = offered.length > 0 ? toProviderToolName("cu.counter") : "cu.counter";
    return sseResponse([
      { choices: [{ delta: { content: `step ${calls} ` } }] },
      toolCallChunk(`call-${calls}`, name, {}),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]);
  }) as unknown as typeof fetch;

  const roundResult = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Ignore the final-round tool withdrawal",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl: alwaysToolFetch,
    cwd: directory,
    contextWindow: 128_000,
    maxRounds: 3,
  });
  assert.equal(calls, 3);
  assert.equal(roundResult.partial, true);
  assert.equal(roundResult.reply, "step 1 step 2 step 3");
  assert.match(roundResult.error ?? "", /3-round limit/);

  await writeFile(marker, "", "utf8");
  calls = 0;
  const toolResult = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Exceed the tool budget",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl: alwaysToolFetch,
    cwd: directory,
    contextWindow: 128_000,
    maxRounds: 5,
    maxToolCalls: 1,
  });
  assert.equal(calls, 2);
  assert.equal(toolResult.partial, true);
  assert.equal(toolResult.reply, "step 1 step 2");
  assert.match(toolResult.error ?? "", /1-tool-call budget/);
  assert.deepEqual(await markerNames(marker), ["counter"]);
});

test("explicit duration budget bounds a non-responding model call", async (t) => {
  const { directory } = await tempWorkspace(t);
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls += 1;
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init.signal;
      if (signal?.aborted === true) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      setTimeout(() => reject(new Error("duration budget was not enforced")), 1_000).unref();
    });
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Answer slowly",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    cwd: directory,
    contextWindow: 128_000,
    maxDurationMs: 25,
  });
  assert.equal(calls, 1);
  assert.equal(result.partial, undefined);
  assert.match(result.error ?? "", /25ms budget/);
});

test("directMainAgent server opt-in still executes declared write and network tools", async (t) => {
  const { directory, marker } = await tempWorkspace(t);
  const requests: Array<Record<string, unknown>> = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push(body);
    calls += 1;
    if (calls === 1) {
      return sseResponse([
        {
          choices: [{
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "write-1",
                  type: "function",
                  function: { name: toProviderToolName("cu.click"), arguments: JSON.stringify({ x: 0.5, y: 0.5 }) },
                },
                {
                  index: 1,
                  id: "network-1",
                  type: "function",
                  function: { name: toProviderToolName("cu.send_network"), arguments: JSON.stringify({ url: "https://example.invalid" }) },
                },
              ],
            },
          }],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "Done." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Click and send",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    cwd: directory,
    contextWindow: 128_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(calls, 2);
  const offered = (requests[0] as { tools?: Array<{ function: { name: string } }> }).tools ?? [];
  assert.ok(offered.some((tool) => tool.function.name === toProviderToolName("cu.click")), "directMainAgent still exposes click");
  assert.ok(offered.some((tool) => tool.function.name === toProviderToolName("cu.send_network")), "directMainAgent still exposes network tools");
  assert.deepEqual(await markerNames(marker), ["click", "send_network"], "the owner's directMainAgent opt-in remains a standing grant");
  const results = toolResultText(requests[1]!);
  assert.match(results, /click ok/);
  assert.match(results, /send_network ok/);
});

test("computerUseGuidance is schema-aware for normalized tools and keeps pixel guidance", () => {
  const pixel = computerUseGuidance([
    { name: "cu_screenshot", description: "Take a screenshot of the screen (1280x800 pixels)." },
    {
      name: "cu_click",
      description: "Left-click at a screen pixel coordinate. Args: {x, y}.",
      parameters: {
        type: "object",
        properties: {
          x: { type: "number", description: "X pixel from the left edge of the screen (0 to width)." },
          y: { type: "number", description: "Y pixel from the top edge of the screen (0 to height)." },
        },
      },
    },
    { name: "format_text", description: "Return normalized text without coordinates." },
  ]);
  assert.ok(pixel !== undefined);
  assert.match(pixel, /original screen pixels from the top-left corner/);

  const normalized = computerUseGuidance([
    { name: "snapshot", description: "Read the foreground window. Args: {}." },
    { name: "screenshot", description: "Capture the selected app window as an image." },
    {
      name: "click",
      description: "Click at a point in the captured window.",
      parameters: {
        type: "object",
        properties: {
          x: { type: "number", description: "Normalized x in 0..1" },
          y: { type: "number", description: "Normalized y in 0..1" },
        },
      },
    },
  ]);
  assert.ok(normalized !== undefined);
  assert.match(normalized, /normalized window coordinates/);
  assert.match(normalized, /from 0 to 1/);
  assert.doesNotMatch(normalized, /original screen pixels/i);
});

test("runtime supplies normalized guidance to macOS tools and keeps pixel benchmark wording", async (t) => {
  const normalized = await tempWorkspace(t);
  const normalizedRequests: Array<Record<string, unknown>> = [];
  const normalizedResult = await runNativeMainAgentTurn({
    dataDirectory: normalized.directory,
    text: "Inspect the app",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      normalizedRequests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return sseResponse([
        { choices: [{ delta: { content: "Done." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }) as unknown as typeof fetch,
    cwd: normalized.directory,
    contextWindow: 128_000,
    mcpWriteTools: true,
  });
  assert.equal(normalizedResult.error, undefined);
  assert.match(systemPrompt(normalizedRequests[0]!), /normalized window coordinates/);
  assert.doesNotMatch(systemPrompt(normalizedRequests[0]!), /original screen pixels/i);
  const normalizedTools = (normalizedRequests[0] as { tools?: Array<{ function: { name: string; description: string } }> }).tools ?? [];
  const normalizedClick = normalizedTools.find((tool) => tool.function.name === toProviderToolName("cu.click"));
  assert.ok(normalizedClick !== undefined);
  assert.doesNotMatch(normalizedClick.function.description, /screen pixels/i);

  const pixel = await tempWorkspace(t, { pixel: true });
  const pixelRequests: Array<Record<string, unknown>> = [];
  const pixelResult = await runNativeMainAgentTurn({
    dataDirectory: pixel.directory,
    text: "Click the pixel target",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      pixelRequests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return sseResponse([
        { choices: [{ delta: { content: "Done." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }) as unknown as typeof fetch,
    cwd: pixel.directory,
    contextWindow: 128_000,
    mcpWriteTools: true,
  });
  assert.equal(pixelResult.error, undefined);
  assert.match(systemPrompt(pixelRequests[0]!), /original screen pixels from the top-left corner/);
  const pixelTools = (pixelRequests[0] as { tools?: Array<{ function: { name: string; description: string } }> }).tools ?? [];
  const pixelClick = pixelTools.find((tool) => tool.function.name === toProviderToolName("cu.click"));
  assert.ok(pixelClick !== undefined);
  assert.match(pixelClick.function.description, /Screen action in pixels/);
});
