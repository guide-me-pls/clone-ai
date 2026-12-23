import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  compactStaleToolImages,
  computerUseGuidance,
  runNativeMainAgentTurn,
} from "../src/main-agent/native-runtime.ts";
import { mcpToolSpecs } from "../src/workers/mcp-client.ts";
import type { AgentMessage } from "../src/agent/loop.ts";
import { toProviderToolName } from "../src/agent/loop.ts";

/**
 * Closed-loop computer-use contracts on the Main Agent.
 *
 * 主 Agent 闭环 computer-use 契约：交互工具按回合授权开放、真实 Schema 透传、
 * 旧截图不在网络请求里重复累积、指引按需注入、路径字段不越出工作区。
 */

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function writeFakeMcpServer(directory: string): Promise<string> {
  const script = join(directory, "fake-cu-server.mjs");
  await writeFile(script, `
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
lines.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-cu", version: "1" } });
  if (msg.method === "tools/list") return reply({ tools: [
    { name: "screenshot", inputSchema: { type: "object", properties: {} } },
    { name: "click", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } },
    { name: "danger", inputSchema: { type: "object", properties: {} } },
  ] });
  if (msg.method === "tools/call") {
    reply({
      content: [
        { type: "text", text: msg.params.name + " ok" },
        ...(msg.params.name === "screenshot" ? [{ type: "image", data: png, mimeType: "image/png" }] : []),
      ],
      isError: false,
    });
    return;
  }
  reply({});
});
`, "utf8");
  return script;
}

test("mcpToolSpecs preserves a declared inputSchema when present", () => {
  const [spec] = mcpToolSpecs({
    id: "cu",
    enabled: true,
    tools: [{
      name: "click",
      risk: "write",
      description: "Click pixel",
      inputSchema: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
    }],
  } as never, { callTool: async () => ({ text: "", isError: false }), listTools: async () => [] });
  assert.deepEqual(spec.parameters, { type: "object", properties: { x: { type: "number" } }, required: ["x"] });
});

test("Main Agent exposes interactive MCP tools with schemas only on explicit opt-in", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cu-mcp-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const script = await writeFakeMcpServer(directory);
  await writeFile(join(directory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "cu",
      enabled: true,
      command: process.execPath,
      args: [script],
      cwd: directory,
      tools: [
        { name: "screenshot", risk: "read", description: "Screenshot. Args: {}." },
        { name: "click", risk: "write", description: "Click pixel. Args: {x, y}." },
        { name: "danger", risk: "external", description: "External effect. Args: {}." },
      ],
    }],
  }), "utf8");

  const makeFetch = (bodies: Array<Record<string, unknown>>) => {
    let calls = 0;
    return (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      calls += 1;
      if (calls === 1) {
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: toProviderToolName("cu.click"), arguments: "{\"x\": 12, \"y\": 34}" } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "Clicked." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }) as unknown as typeof fetch;
  };

  const readOnlyBodies: Array<Record<string, unknown>> = [];
  await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Open screen",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl: makeFetch(readOnlyBodies),
  });
  const roTools = (readOnlyBodies[0] as { tools: Array<{ function: { name: string } }> }).tools.map((tool) => tool.function.name);
  assert.ok(roTools.some((name) => name.includes("screenshot")), "screenshot read tool must stay available");
  assert.ok(!roTools.includes(toProviderToolName("cu.click")), "write tool must stay hidden without opt-in");

  const optInBodies: Array<Record<string, unknown>> = [];
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Click at 12, 34",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl: makeFetch(optInBodies),
    mcpWriteTools: true,
  } as never);
  assert.equal(result.error, undefined);
  const tools = (optInBodies[0] as { tools: Array<{ function: { name: string; parameters?: Record<string, unknown> } }> }).tools;
  const clickTool = tools.find((tool) => tool.function.name === toProviderToolName("cu.click"));
  assert.ok(clickTool, `click tool must be offered on opt-in; got ${tools.map((item) => item.function.name).join(", ")}`);
  const props = clickTool.function.parameters?.properties as Record<string, unknown> | undefined;
  assert.ok(props && "x" in props && "y" in props, "click tool must carry x/y schema from server tools/list");
  assert.ok(!tools.some((tool) => tool.function.name.includes("danger")), "external risk tools must never be offered");

  const systemMessage = (optInBodies[0] as { messages: Array<{ role: string; content?: unknown }> }).messages[0];
  assert.match(String(systemMessage?.content), /screenshot/i);
});

test("compactStaleToolImages keeps the newest four tool images as visual working memory and elides older ones", () => {
  const pngPart = (data: string) => ({ type: "image_url" as const, image_url: { url: `data:image/png;base64,${data}` } });
  const messages: AgentMessage[] = [
    { role: "user", content: [{ type: "text", text: "task" }, pngPart("initial")] },
  ];
  for (let i = 0; i < 6; i += 1) {
    messages.push({ role: "assistant", content: null, toolCalls: [{ id: `c${i}`, name: "cu.click", arguments: "{}" }] });
    messages.push({ role: "tool", toolCallId: `c${i}`, content: [{ type: "text", text: `after click ${i}` }, pngPart(`shot-${i}`)] });
  }
  const compacted = compactStaleToolImages(messages, 4);
  // Initial user attachment is untouched. 初始用户附件不受影响。
  assert.equal((compacted[0]?.content as Array<{ image_url?: { url: string } }>)[1]?.image_url?.url, "data:image/png;base64,initial");
  // First two tool screenshots (shots 0, 1) are elided, last four (shots 2..5) survive. 前两屏被剔除，后四屏保留。
  const toolMsgs = compacted.filter((m) => m.role === "tool");
  for (let i = 0; i < 2; i += 1) {
    const parts = toolMsgs[i]?.content as Array<{ type: string }>;
    assert.ok(!parts.some((part) => part.type === "image_url"), `shot ${i} must be elided`);
  }
  for (let i = 2; i < 6; i += 1) {
    const parts = toolMsgs[i]?.content as Array<{ type: string }>;
    assert.equal(parts.filter((part) => part.type === "image_url").length, 1, `shot ${i} must be retained`);
  }
});

test("computerUseGuidance activates only for pixel action tools", () => {
  assert.equal(computerUseGuidance([{ name: "read_file", description: "Read a file" }]), undefined);
  const guidance = computerUseGuidance([
    { name: "cu_screenshot", description: "Take a screenshot of the screen" },
    { name: "cu_click", description: "Click screen pixel" },
    { name: "cu_type", description: "Type into focused field" },
  ]);
  assert.ok(guidance !== undefined);
  assert.match(guidance, /screenshot/i);
});

test("declared pathField on MCP write tools is confined to the workspace", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cu-path-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const outsidePath = join(directory, "..", `outside-cu-${Date.now()}.png`);
  await writeFile(join(directory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "cu",
      enabled: true,
      command: process.execPath,
      args: ["-e", "process.stdin.resume()"],
      tools: [{ name: "take_screenshot", risk: "write", pathField: "filename", description: "Save screenshot to filename. Args: {filename}." }],
    }],
  }), "utf8");
  let requestCount = 0;
  let toolResultContent = "";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    requestCount += 1;
    const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content?: unknown }> };
    if (requestCount === 1) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "w1", type: "function", function: { name: toProviderToolName("cu.take_screenshot"), arguments: JSON.stringify({ filename: outsidePath }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    const toolMsg = body.messages.find((message) => message.role === "tool");
    toolResultContent = typeof toolMsg?.content === "string" ? toolMsg.content : JSON.stringify(toolMsg?.content);
    return sseResponse([
      { choices: [{ delta: { content: "Refused path." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Take screenshot",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" },
    fetchImpl,
    mcpWriteTools: true,
  } as never);
  assert.equal(result.error, undefined);
  assert.match(toolResultContent, /outside|refused|denied/i);
  assert.equal(existsSync(outsidePath), false, "MCP tool with out-of-workspace pathField must be blocked before running");
});

test("server-level directMainAgent opt-in exposes declared write tools without per-turn flag", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-cu-direct-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const script = await writeFakeMcpServer(directory);
  await writeFile(join(directory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "cu", enabled: true, directMainAgent: true, command: process.execPath, args: [script], cwd: directory,
      tools: [
        { name: "screenshot", risk: "read" },
        { name: "click", risk: "write", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } },
      ],
    }],
  }), "utf8");
  let bodies = 0;
  let offeredClick = false;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies += 1;
    const body = JSON.parse(String(init.body)) as { tools: Array<{ function: { name: string } }> };
    if (bodies === 1) offeredClick = body.tools.some((tool) => tool.function.name === toProviderToolName("cu.click"));
    return sseResponse([
      { choices: [{ delta: { content: "Done." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory, text: "Click on screen", source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" }, fetchImpl, cwd: directory,
  });
  assert.equal(result.error, undefined);
  assert.equal(offeredClick, true, "directMainAgent: true on server declaration must expose write tools");
});

test("long visual turn does NOT hit phantom blocked level from elided historical screenshots", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-phantom-img-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "cu", enabled: true, directMainAgent: true, command: process.execPath,
      args: [join(directory, "img-mcp.mjs")],
      tools: [{ name: "click", risk: "write", description: "Click screen pixel", inputSchema: { type: "object", properties: { x: { type: "number" } } } }],
    }],
  }), "utf8");
  // Build a click MCP server returning a distinct screenshot each round. 构建每次返回不同截图的模拟服务器。
  const nl = String.fromCharCode(10);
  const serverLines = [
    'import { createInterface } from "node:readline";',
    'let n = 0;',
    'createInterface({ input: process.stdin }).on("line", (l) => {',
    '  const m = JSON.parse(l); if (m.id === undefined) return;',
    '  const r = (x) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: x }) + ' + JSON.stringify(nl) + ');',
    '  if (m.method === "initialize") return r({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } });',
    '  n++; return r({ content: [{ type: "text", text: "clicked " + n }, { type: "image", data: Buffer.from(String(n).padStart(64, "x")).toString("base64"), mimeType: "image/png" }] });',
    '});',
  ];
  await writeFile(join(directory, "img-mcp.mjs"), serverLines.join(nl) + nl, "utf8");

  const clickName = toProviderToolName("cu.click");
  let calls = 0;
  let maxWireImages = 0;
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    calls += 1;
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content?: unknown }> };
    let imgCount = 0;
    for (const m of body.messages) {
      if (Array.isArray(m.content)) imgCount += m.content.filter((p) => (p as { type?: string }).type === "image_url").length;
    }
    maxWireImages = Math.max(maxWireImages, imgCount);
    if (calls <= 4) {
      // Calls 1..3 produce medium output; call 4 jumps by >30k chars in one round
      // so estimated tokens cross directly from <86.4k to >105k (blockedAt).
      // 第 4 轮单轮输出突增跨过 compactAt 直冲 >blockedAt，复现真实线上越限崩溃。
      const chunkChars = calls < 4 ? 80_000 : 420_000;
      return sseResponse([
        { choices: [{ delta: { reasoning_content: "x".repeat(chunkChars), tool_calls: [{ index: 0, id: "c" + calls, type: "function", function: { name: clickName, arguments: JSON.stringify({ x: calls }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "Task is done." } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory, text: "Click 70 times on screen pixel targets", source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "m" }, fetchImpl, cwd: directory,
    pixelOnly: true, maxToolCalls: 200, contextWindow: 128_000,
  } as never);

  assert.ok(maxWireImages <= 4, `wire must carry at most 4 screenshots, saw ${maxWireImages}`);
  assert.equal(result.error, undefined, `turn must NOT crash with phantom blocked level after 70 visual steps (actual error: ${result.error})`);
  assert.equal(result.reply, "Task is done.");
});
