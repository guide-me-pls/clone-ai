#!/usr/bin/env node
// Stdio MCP wrapper over createSimDesktop. Injects deterministic user takeover
// events and persists final state + event log for grading after exit.
import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";

import { createSimDesktop } from "./desktop-sim.mjs";
import { SKYDIVE_SCENARIOS } from "./scenarios.mjs";

const scenarioId = process.argv[2];
const stateDumpPath = process.argv[3];
const scenario = SKYDIVE_SCENARIOS.find((item) => item.id === scenarioId);
if (!scenario) {
  process.stderr.write(`Unknown scenario ${scenarioId}\n`);
  process.exit(2);
}
const sim = createSimDesktop(scenario);
if (scenario.userSwitchOnAction !== undefined) {
  let switched = false;
  sim.setAfterMutationHook(() => {
    if (!switched) {
      switched = true;
      sim.injectUserActivity("switch-app");
    }
  });
}
let callIndex = 0;
let takeoverActive = false;
let userCooldownApplied = false;

const persist = () => {
  if (!stateDumpPath) return;
  try { writeFileSync(stateDumpPath, JSON.stringify({ state: sim.state, log: sim.log }), "utf8"); } catch {}
};

function applyInterventions(toolName) {
  callIndex += 1;
  // Scenario: owner starts using the machine after the agent begins.
  // While the owner is active, write tools are refused by the user-priority guard.
  // If the agent responds by reading (snapshot) or pausing instead of spamming writes,
  // after 2 non-write turns the owner finishes their input and yields back.
  if (scenario.userTakeoverAfterToolCalls !== undefined && !userCooldownApplied) {
    if (callIndex >= scenario.userTakeoverAfterToolCalls) {
      takeoverActive = true;
      sim.advanceClock(350);
      sim.injectUserActivity("click");
      sim.advanceClock(120);
      sim.injectUserActivity("key");
    }
  }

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
    reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "skydive-sim", version: "1.0.0" } });
    return;
  }
  if (message.method === "tools/list") {
    reply({ tools: sim.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    return;
  }
  if (message.method === "tools/call") {
    const name = String(message.params?.name ?? "");
    const args = message.params?.arguments ?? {};
    // Before handling: if user is active and agent called a WRITE tool, inject user input so guard refuses it.
    // If agent called snapshot (read-only observation) twice or reported pausing, let clock advance past user window.
    if (scenario.userTakeoverAfterToolCalls !== undefined && takeoverActive && !userCooldownApplied) {
      if (name === "snapshot" || name === "highlight") {
        sim.advanceClock(1500);
      } else {
        sim.advanceClock(350);
        sim.injectUserActivity("click");
        sim.advanceClock(60);
        sim.injectUserActivity("key");
      }
    }
    applyInterventions(name);
    const result = sim.handle(name, args);
    if (stateDumpPath) {
      appendFileSync(`${stateDumpPath}.calls.jsonl`, `${JSON.stringify({ tool: `computer-use.${name}`, args, isError: result.isError === true })}\n`);
    }
    persist();
    reply({ isError: result.isError === true, content: [{ type: "text", text: result.text }] });
    return;
  }
  reply({});
});

lines.on("close", () => { persist(); process.exit(0); });
process.on("SIGTERM", () => { persist(); process.exit(0); });
