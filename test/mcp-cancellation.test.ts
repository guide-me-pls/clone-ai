import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { McpClient, mcpToolSpecs } from "../src/workers/mcp-client.ts";

/**
 * MCP cancellation contracts: aborting a tool call must stop the in-flight
 * action at the server and must NOT kill the shared server connection.
 *
 * MCP 取消契约：中止工具调用必须让服务端停止正在执行的动作，且不能杀掉共享服务器连接。
 */

async function writeSimulatedDesktopServer(directory: string): Promise<string> {
  const path = join(directory, "sim-desktop.mjs");
  await writeFile(path, `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const log = ${JSON.stringify(join(directory, "events.jsonl"))};
const cancelled = new Set();
const inflight = new Map();

function record(type, data = {}) {
  appendFileSync(log, JSON.stringify({ type, ...data, at: Date.now() }) + "\\n");
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "notifications/cancelled") {
    const rid = Number(msg.params?.requestId);
    cancelled.add(rid);
    record("cancel-received", { requestId: rid });
    const timer = inflight.get(rid);
    if (timer) clearTimeout(timer);
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "sim", version: "1" } } }) + "\\n");
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "act") {
    const steps = msg.params.arguments.steps ?? 10;
    let done = 0;
    const runStep = () => {
      if (cancelled.has(msg.id)) {
        record("batch-stopped", { requestId: msg.id, done });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "cancelled" }], isError: true } }) + "\\n");
        return;
      }
      if (done >= steps) {
        record("batch-completed", { requestId: msg.id, done });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done all" }] } }) + "\\n");
        return;
      }
      done += 1;
      record("action", { requestId: msg.id, step: done });
      inflight.set(msg.id, setTimeout(runStep, 120));
    };
    runStep();
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "snapshot") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "snapshot ok" }] } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
});
`, "utf8");
  return path;
}

test("mcpToolSpecs passes AbortSignal and a cancelled MCP call stops server actions quickly", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-mcp-cancel-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const script = await writeSimulatedDesktopServer(directory);
  const server = {
    id: "cu",
    enabled: true,
    command: process.execPath,
    args: [script],
    timeoutMs: 20_000,
    tools: [
      { name: "act", risk: "write" as const, description: "Run batch" },
      { name: "snapshot", risk: "read" as const, description: "Read state" },
    ],
  };
  const client = new McpClient({ servers: [server] });
  t.after(async () => client.close());

  const specs = mcpToolSpecs(server, client);
  const act = specs.find((s) => s.name === "cu.act")!;
  const snapshot = specs.find((s) => s.name === "cu.snapshot")!;

  const controller = new AbortController();
  const startedAt = Date.now();
  const callPromise = act.run(
    { name: "cu.act", input: { steps: 10 } },
    { workspace: directory, signal: controller.signal },
  );
  setTimeout(() => controller.abort(new Error("user pressed Stop")), 250);

  const outcome = await callPromise;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(outcome.isError, true, "aborted call reports error/cancellation");
  assert.ok(elapsedMs < 1200, `cancelled call must settle quickly, took ${elapsedMs} ms`);
  await new Promise((resolve) => setTimeout(resolve, 350));

  const lines = (await readFile(join(directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.some((entry) => entry.type === "cancel-received"), "server must receive MCP notifications/cancelled");
  const lastActionAt = Math.max(...lines.filter((entry) => entry.type === "action").map((entry) => entry.at));
  const cancelAt = lines.find((entry) => entry.type === "cancel-received")!.at;
  assert.ok(!lines.some((entry) => entry.type === "action" && entry.at > cancelAt + 10), "no actions after cancellation");
  assert.ok(lastActionAt <= cancelAt + 10);

  // The shared connection survives: a later read still succeeds on the same server. 共享连接仍然存活：后续读取在同一服务器上正常返回。
  const after = await snapshot.run({ name: "cu.snapshot", input: {} }, { workspace: directory });
  assert.equal(after.isError, undefined);
  assert.match(after.output, /snapshot ok/);
});

test("pre-aborted signal rejects without executing the MCP tool", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-mcp-preabort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const script = await writeSimulatedDesktopServer(directory);
  const server = {
    id: "cu",
    enabled: true,
    command: process.execPath,
    args: [script],
    tools: [{ name: "act", risk: "write" as const }],
  };
  const client = new McpClient({ servers: [server] });
  t.after(async () => client.close());
  const act = mcpToolSpecs(server, client)[0]!;
  const controller = new AbortController();
  controller.abort();
  const res = await act.run({ name: "cu.act", input: { steps: 3 } }, { workspace: directory, signal: controller.signal });
  assert.equal(res.isError, true);
});
