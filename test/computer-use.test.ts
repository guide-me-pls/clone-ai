import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { acceptanceGuidance } from "../src/integrations/acceptance-guidance.ts";
import { MCP_CONFIG_FILE } from "../src/workers/mcp-client.ts";

async function temporary(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("the computer-use installer lists the visual and takeover tools for multiple apps", { skip: process.platform !== "darwin" }, () => {
  const output = execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/install-computer-use.mjs",
    "--app-id", "com.apple.Calculator", "--app-id", "com.apple.TextEdit",
    "--helper", "/usr/bin/true", "--print",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const server = JSON.parse(output) as { args: string[]; tools: Array<{ name: string; risk: string }> };
  assert.deepEqual(server.args, ["com.apple.Calculator,com.apple.TextEdit"]);
  assert.deepEqual(server.tools.map((tool) => tool.name).sort(), [
    "act", "click", "highlight", "press", "press_key", "screenshot", "scroll", "set_text", "snapshot",
  ]);
  assert.equal(server.tools.find((tool) => tool.name === "screenshot")?.risk, "read");
  assert.equal(server.tools.find((tool) => tool.name === "click")?.risk, "write");
  assert.equal(server.tools.find((tool) => tool.name === "act")?.risk, "write");
});

test("computer-use guidance names screenshots, coordinates, keys and takeover priority", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-guidance-");
  await writeFile(join(directory, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "computer-use", enabled: true, transport: "stdio", command: "/bin/true", args: ["com.apple.Calculator"],
      tools: [
        { name: "snapshot", risk: "read" }, { name: "screenshot", risk: "read" },
        { name: "press", risk: "write" }, { name: "set_text", risk: "write" },
        { name: "click", risk: "write" }, { name: "scroll", risk: "write" },
        { name: "press_key", risk: "write" }, { name: "highlight", risk: "read" },
        { name: "act", risk: "write" },
      ],
    }],
  }));
  const text = (await acceptanceGuidance(directory, directory)).join("\n");
  assert.match(text, /computer-use\.snapshot, computer-use\.screenshot/);
  assert.match(text, /computer-use\.click/);
  assert.match(text, /computer-use\.press_key/);
  assert.match(text, /computer-use\.highlight/);
  assert.match(text, /computer-use\.act call instead of one call per action/);
  assert.match(text, /takes priority/);
});

test("the batch tool is declared with its cap and stop-at-first-failure rule", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-batch-");
  await writeFile(join(directory, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "computer-use", enabled: true, transport: "stdio", command: "/bin/true", args: ["com.apple.Calculator"],
      tools: [{ name: "snapshot", risk: "read" }, { name: "act", risk: "write" }],
    }],
  }));
  const text = (await acceptanceGuidance(directory, directory)).join("\n");
  assert.match(text, /one model round covers the whole sequence/);
});

test("a global Playwright server exposes read-only visual observation guidance", async (t) => {
  const directory = await temporary(t, "clone-ai-browser-guidance-");
  await writeFile(join(directory, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "playwright", enabled: true, transport: "stdio", command: "/bin/true",
      tools: [
        { name: "browser_navigate", risk: "read" },
        { name: "browser_snapshot", risk: "read" },
        { name: "browser_console_messages", risk: "read" },
        { name: "browser_take_screenshot", risk: "read" },
        { name: "browser_click", risk: "write" },
      ],
    }],
  }));
  const text = (await acceptanceGuidance(directory, directory)).join("\n");
  assert.match(text, /Local browser observation: playwright\.browser_navigate, playwright\.browser_snapshot/);
  assert.match(text, /playwright\.browser_take_screenshot/);
  assert.match(text, /playwright\.browser_click/);
});
