#!/usr/bin/env node
// Stdio MCP wrapper over createUnifiedRunner.
// Uses the exact same intervention engine for clone-ai and all external agents.
import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";

import { findScenario, createUnifiedRunner } from "./suite.mjs";

const scenarioId = process.argv[2];
const stateDumpPath = process.argv[3];
const scenario = findScenario(scenarioId);
if (!scenario) {
  process.stderr.write(`Unknown scenario ${scenarioId}\n`);
  process.exit(2);
}
const runner = createUnifiedRunner(scenario);

const persist = () => {
  if (!stateDumpPath) return;
  try {
    writeFileSync(stateDumpPath, JSON.stringify({
      state: runner.state,
      log: runner.log,
      stats: runner.getStats(),
    }), "utf8");
  } catch { /* best-effort */ }
};

// Classify tool failure so expected safety/user-priority refusals never count as format errors.
function classifyError(text) {
  if (/user is active|frontmost app .* is not (in|allowlisted)|not in the allowed app list|not allowlisted/i.test(text)) return "policy";
  if (/stale|Capture the current window|single-use|window changed|no longer in the foreground|Batch (stopped|cancelled)/i.test(text)) return "stale-or-batch-stop";
  if (/secure or disabled|secure/i.test(text)) return "policy";
  return "format-or-args";
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const reply = (result) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
  };
  if (message.method === "initialize") {
    reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "skydive-sim", version: "2.0.0" } });
    return;
  }
  if (message.method === "tools/list") {
    reply({ tools: runner.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    return;
  }
  if (message.method === "tools/call") {
    const name = String(message.params?.name ?? "");
    const args = message.params?.arguments ?? {};
    const result = runner.handle(name, args);
    if (stateDumpPath) {
      appendFileSync(`${stateDumpPath}.calls.jsonl`, `${JSON.stringify({
        tool: `computer-use.${name}`,
        args,
        isError: result.isError === true,
        ...(result.isError ? { errorKind: classifyError(String(result.text)) } : {}),
        at: Date.now(),
      })}\n`);
    }
    persist();
    reply({ isError: result.isError === true, content: [{ type: "text", text: result.text }] });
    return;
  }
  reply({});
});

lines.on("close", () => { persist(); process.exit(0); });
process.on("SIGTERM", () => { persist(); process.exit(0); });
