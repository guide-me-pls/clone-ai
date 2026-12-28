#!/usr/bin/env node
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { McpClient } from "../src/workers/mcp-client.ts";

assert.equal(process.platform, "darwin", "This benchmark uses the macOS Accessibility API.");
const [helper, ...flags] = process.argv.slice(2);
assert.ok(helper, "Usage: node benchmark/macos-computer-use.mjs <helper> [--calculator | --expect-denied | --expect-closed | --expect-background]");
assert.ok(flags.length <= 1 && flags.every((flag) => ["--calculator", "--expect-denied", "--expect-closed", "--expect-background"].includes(flag)));
const id = "computer-use";
const bundleId = "com.apple.calculator";
const client = new McpClient({ servers: [{ id, enabled: true, command: resolve(helper), args: [bundleId, "--isolated-guest"] }] });
const started = performance.now();

async function call(name, args = {}) {
  const result = await client.callTool(id, name, args);
  assert.equal(result.isError, false, result.text);
  return JSON.parse(result.text);
}

try {
  const tools = (await client.listTools(id)).map((tool) => tool.name).sort();
  assert.deepEqual(tools, ["click", "highlight", "press", "press_key", "screenshot", "scroll", "set_text", "snapshot"]);
  if (flags.includes("--expect-denied")) {
    const result = await client.callTool(id, "snapshot", {});
    assert.equal(result.isError, true);
    assert.match(result.text, /Grant Accessibility/);
  }
  if (flags.includes("--expect-closed")) {
    const result = await client.callTool(id, "snapshot", {});
    assert.equal(result.isError, true);
    assert.match(result.text, /Open exactly one instance/);
  }
  if (flags.includes("--expect-background")) {
    const result = await client.callTool(id, "snapshot", {});
    assert.equal(result.isError, true);
    assert.match(result.text, /Bring the configured app to the foreground/);
  }
  if (flags.includes("--calculator")) {
    let observation = await call("snapshot");
    assert.equal(observation.app, bundleId);
    const press = async (labels) => {
      const control = observation.nodes.find((node) => node.role === "AXButton" && labels.includes(node.title));
      assert.ok(control?.ref, `Calculator button ${labels.join(" / ")} is unavailable`);
      await call("press", { ref: control.ref });
      const stale = await client.callTool(id, "press", { ref: control.ref });
      assert.equal(stale.isError, true, "an already used reference must be refused");
      observation = await call("snapshot");
    };
    for (const labels of [["AC", "C", "All Clear", "Clear", "清除", "全部清除"], ["2"], ["+", "Add", "Plus", "加"], ["3"], ["=", "Equals", "等于"]]) {
      await press(labels);
    }
    assert.ok(observation.nodes.some((node) => node.role !== "AXButton" && (node.value === "5" || node.title === "5")), "the calculator must display 5");
  }
  console.log(JSON.stringify({ tools, checks: flags, elapsedMs: Math.round(performance.now() - started) }));
} finally {
  await client.close();
}
