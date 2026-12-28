import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startCompanionServer } from "../src/companion-server.ts";
import { toProviderToolName } from "../src/agent/loop.ts";
import { companionFetch } from "./helpers/companion-api.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

/**
 * End-to-end Skydive HUD Stop test:
 * Real companion server + real Main Agent loop + real MCP child process.
 *
 * 端到端桌面 HUD Stop 测试：真实 Companion 服务 + 真实主 Agent 循环 + 真实 MCP 子进程。
 */

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("server failed to bind");
  return addr.port;
}

function sse(chunks: unknown[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

test("HUD active endpoint exposes a running desktop turn and Stop halts its MCP actions", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-hud-e2e-"));
  const workspace = join(dataDirectory, "ws");
  await writeFile(join(dataDirectory, "marker-init"), "1");

  // 1. Fake MCP server with slow batch actions. 模拟带慢速批次动作的 MCP 服务器。
  const mcpScript = join(dataDirectory, "slow-mcp.mjs");
  const mcpLog = join(dataDirectory, "mcp-events.jsonl");
  await writeFile(mcpScript, `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const log = (o) => appendFileSync(${JSON.stringify(mcpLog)}, JSON.stringify({ ...o, at: Date.now() }) + "\\n");
const cancelled = new Set();
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "notifications/cancelled") { cancelled.add(Number(m.params?.requestId)); log({ type: "cancel" }); return; }
  if (m.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } });
  if (m.method === "tools/call" && m.params?.name === "act") {
    log({ type: "act-start" });
    let step = 0;
    const tick = () => {
      if (cancelled.has(m.id)) { log({ type: "stopped-at", step }); return reply({ isError: true, content: [{ type: "text", text: "Cancelled mid-batch." }] }); }
      if (step >= 20) { log({ type: "finished-all" }); return reply({ content: [{ type: "text", text: "All 20 done" }] }); }
      step += 1;
      log({ type: "step", step });
      setTimeout(tick, 150);
    };
    return tick();
  }
  reply({ content: [{ type: "text", text: "ok" }] });
});
`, "utf8");
  await writeFile(join(dataDirectory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "computer-use", enabled: true, directMainAgent: true, isolation: "isolated", command: process.execPath, args: [mcpScript],
      timeoutMs: 20_000,
      tools: [{ name: "act", risk: "write", description: "Run desktop batch actions. Args: {steps}." }],
    }],
  }), "utf8");

  // 2. Fake model: turn 1 calls computer-use.act; turn 2 returns a reply. 模拟模型：首轮调用桌面批次工具，第二轮回复文本。
  let modelCalls = 0;
  const toolName = toProviderToolName("computer-use.act");
  const modelServer = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    let reqBody = "";
    request.on("data", (c) => { reqBody += c; });
    request.on("end", () => {
      modelCalls += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (modelCalls === 1) {
        response.end(sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "act-1", type: "function", function: { name: toolName, arguments: "{}" } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]));
      } else {
        response.end(sse([
          { choices: [{ delta: { content: "Finished batch normally." } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ]));
      }
    });
  });
  const modelPort = await listen(modelServer);

  pinEnv(t, { CLONE_AI_NATIVE_MODEL: "test-model", CLONE_AI_NATIVE_BASE_URL: `http://127.0.0.1:${modelPort}` });
  const server = await startCompanionServer({ port: 0, dataDirectory, workspacePath: workspace });
  t.after(async () => {
    await server.close();
    modelServer.closeAllConnections?.();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  const conversationId = "conversation-hud-stop-e2e";
  const streamPromise = companionFetch(server.url, server.token, "/api/main-agent/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Run desktop actions", conversationId }),
  }).then(async (response) => ({ status: response.status, text: await response.text() })).catch((error) => ({ status: 0, text: String(error) }));

  // Wait until HUD active endpoint reports this conversation's desktop tool. 等待 HUD 活动接口报告本对话的桌面工具调用。
  let activeSeen: { items: Array<{ conversationId: string; currentTool: string }> } | undefined;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const res = await companionFetch(server.url, server.token, "/api/computer-use/active");
    assert.equal(res.status, 200);
    const body = await res.json() as { items: Array<{ conversationId: string; currentTool: string }> };
    if (body.items.some((item) => item.conversationId === conversationId)) {
      activeSeen = body;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(activeSeen !== undefined, "active desktop HUD endpoint must report the running Main Agent desktop turn");
  assert.match(activeSeen.items.find((item) => item.conversationId === conversationId)!.currentTool, /computer-use/i);

  // Press Stop! 触发停止。
  const stopStart = Date.now();
  const stopRes = await companionFetch(server.url, server.token, "/api/main-agent/stop", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId }),
  });
  assert.equal(stopRes.status, 200);
  assert.equal((await stopRes.json() as { stopped: boolean }).stopped, true);

  const streamed = await streamPromise;
  const stopToEndMs = Date.now() - stopStart;
  assert.equal(streamed.status, 200);
  assert.ok(!streamed.text.includes("event: failed"), `stopped turn must not emit failed SSE event: ${streamed.text.slice(-400)}`);

  // Verify MCP actions stopped after cancellation and did not run to completion. 验证 MCP 动作已在取消后停止且未执行完整批次。
  await new Promise((resolve) => setTimeout(resolve, 500));
  const events = (await readFile(mcpLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(events.some((entry) => entry.type === "cancel"), "MCP server must receive cancellation, got: " + JSON.stringify(events));
  assert.equal(events.some((entry) => entry.type === "finished-all"), false, "batch must NOT finish all 20 steps after Stop");
  const cancelAt = events.find((entry) => entry.type === "cancel")!.at;
  assert.ok(!events.some((entry) => entry.type === "step" && entry.at > cancelAt + 30), "no desktop steps after cancellation");
  assert.ok(stopToEndMs < 2500, `HUD Stop to turn end must be fast, took ${stopToEndMs} ms`);
  if (process.env.HUD_BENCH) console.log(JSON.stringify({ hudStopToEndMs: stopToEndMs }));

  const afterStop = await (await companionFetch(server.url, server.token, "/api/computer-use/active")).json() as { items: unknown[] };
  assert.equal(afterStop.items.length, 0, "desktop HUD active list must be empty after Stop");
});

test("frontend HUD renders Main Agent turns and Stop calls main-agent/stop", async () => {
  const source = await readFile(join(process.cwd(), "apps/desktop/ui/app.js"), "utf8");
  assert.match(source, /\/api\/computer-use\/active/);
  assert.match(source, /\/api\/main-agent\/stop/);
  assert.match(source, /startComputerUseHudPolling\(\)/);
  assert.match(source, /window\.setInterval\(tick, 800\)/);
});
