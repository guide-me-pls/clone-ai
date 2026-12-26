import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import { parseUsageWindow, summarizeUpstreamMix, upstreamMixWarning } from "../benchmark/upstream-audit.mjs";

/**
 * Toolset parity for pixel benchmarks and upstream model drift auditing.
 *
 * 像素基准工具面对齐与上游模型渠道漂移审计测试。
 */

function sse(chunks: unknown[]): Response {
  return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("pixelOnly exposes only MCP screen tools to the model and omits coding tools", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-pixel-only-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const mcp = join(dir, "fake-screen.mjs");
  await writeFile(mcp, `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l); if (m.id === undefined) return;
  const r = (x) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: x }) + "\\n");
  if (m.method === "initialize") return r({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } });
  if (m.method === "tools/list") return r({ tools: [
    { name: "screenshot", inputSchema: { type: "object", properties: {} } },
    { name: "click", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } } },
  ] });
  if (m.method === "tools/call") return r({ content: [{ type: "text", text: "ok" }] });
  r({});
});
`, "utf8");
  await writeFile(join(dir, "mcp.json"), JSON.stringify({
    servers: [{
      id: "cu", enabled: true, directMainAgent: true, command: process.execPath, args: [mcp], cwd: dir,
      tools: [
        { name: "screenshot", risk: "read", description: "Take a screenshot of the screen" },
        { name: "click", risk: "write", description: "Click screen pixel coordinates" },
      ],
    }],
  }), "utf8");

  const runTurn = async (pixelOnly: boolean) => {
    let offered: string[] = [];
    let fetchCalls = 0;
    const fetchImpl = (async (u: string, init?: RequestInit) => {
      if (u.endsWith("/models") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { tools?: Array<{ function: { name: string } }> };
      if (body.tools === undefined) return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
      offered = body.tools.map((tool) => tool.function.name);
      return sse([{ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }]);
    }) as unknown as typeof fetch;
    await runNativeMainAgentTurn({
      dataDirectory: dir, text: "Drive the screen", source: "cli",
      endpoint: { baseUrl: "http://gw", model: "m" }, fetchImpl, cwd: dir, pixelOnly,
    } as never);
    return offered;
  };

  const fullTools = await runTurn(false);
  assert.ok(fullTools.length > 10, "normal mode offers kernel tools");
  assert.ok(fullTools.some((n) => n.includes("read_file") || n.includes("propose_work_plan")));

  const pixelTools = await runTurn(true);
  assert.equal(pixelTools.length, 2, `pixelOnly must offer exactly the 2 screen tools, got ${pixelTools.join(", ")}`);
  assert.ok(pixelTools.some((n) => n.includes("screenshot")));
  assert.ok(pixelTools.some((n) => n.includes("click")));
  assert.ok(!pixelTools.some((n) => n.includes("read_file") || n.includes("search_history") || n.includes("propose_work_plan")));
});

test("parseUsageWindow counts only timestamp and served fields inside the run window", () => {
  const t0 = Date.parse("2026-12-23T15:00:00+08:00");
  const t1 = t0 + 10 * 60 * 1000;
  const lines = [
    JSON.stringify({ t: new Date(t0 - 60_000).toISOString(), served: "outside-before", messages: "SHOULD NOT BE READ" }),
    JSON.stringify({ t: new Date(t0 + 60_000).toISOString(), served: "deepseek-v4.1-flash-1214", body: "secret body" }),
    JSON.stringify({ t: new Date(t0 + 120_000).toISOString(), served: "deepseek-v4.1-flash-1214" }),
    JSON.stringify({ t: new Date(t0 + 180_000).toISOString(), served: "deepseek-v4-1-flash-economy-261017" }),
    JSON.stringify({ t: new Date(t0 + 240_000).toISOString() }), // missing served
    "not json at all",
    JSON.stringify({ t: new Date(t1 + 60_000).toISOString(), served: "outside-after" }),
  ].join("\n");

  const rows = parseUsageWindow(lines, t0, t1);
  assert.equal(rows.length, 4, "only the 4 rows with timestamps inside [start, end] count");
  assert.ok(rows.every((row) => !("body" in row) && !("messages" in row)), "parser must drop content fields");

  const mix = summarizeUpstreamMix(rows);
  assert.deepEqual(mix.servedCounts, {
    "deepseek-v4.1-flash-1214": 2,
    "deepseek-v4-1-flash-economy-261017": 1,
    "<unspecified>": 1,
  });
  assert.equal(mix.totalRequests, 4);

  const warning = upstreamMixWarning(mix, summarizeUpstreamMix(parseUsageWindow(
    [JSON.stringify({ t: new Date(t0).toISOString(), served: "deepseek-v4.1-flash-1214" })].join("\n"), t0, t1,
  )));
  assert.ok(warning !== null, "drift between economy/unspecified and pure 1214 must emit a warning");
});
