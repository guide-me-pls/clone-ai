#!/usr/bin/env node
// Stateless stdio MCP <-> HTTP bridge to the benchmark's single browser session.
// The browser lives in the runner so Main Agent, Workers, or any number of MCP
// clients all act on the SAME screen and the grader reads THAT screen's state.
import { createInterface } from "node:readline";

const execUrl = process.argv[2];
if (!execUrl || !execUrl.startsWith("http://127.0.0.1:")) {
  process.stderr.write("Usage: node server.mjs http://127.0.0.1:<port>/exec\n");
  process.exit(2);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const reply = (result) => {
    try { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`); } catch {}
  };
  if (message.method === "initialize") {
    reply({
      protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "clone-ai-pixel-bench", version: "1.0.0" },
    });
    return;
  }
  if (message.method === "ping") { reply({}); return; }
  if (message.method === "tools/list") {
    void fetch(execUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "list" }),
    }).then((response) => response.json()).then((data) => reply({ tools: data.tools ?? [] })).catch(() => reply({ tools: [] }));
    return;
  }
  if (message.method === "tools/call") {
    const name = String(message.params?.name ?? "");
    const args = message.params?.arguments ?? {};
    void fetch(execUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "call", name, args }),
    }).then((response) => response.json()).then(reply).catch((error) => {
      reply({ isError: true, content: [{ type: "text", text: `Bridge error: ${String(error)}` }] });
    });
    return;
  }
  reply({});
});

lines.on("close", () => { process.exit(0); });
process.on("SIGTERM", () => { process.exit(0); });
process.on("SIGINT", () => { process.exit(0); });
