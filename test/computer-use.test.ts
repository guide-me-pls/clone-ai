import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { acceptanceGuidance } from "../src/integrations/acceptance-guidance.ts";
import { readToolCatalog, setMcpServerEnabled } from "../src/mcp/mcp-catalog.ts";
import { enabledServers, loadMcpConfig, MCP_CONFIG_FILE } from "../src/workers/mcp-client.ts";

async function temporary(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("the computer-use installer defaults to an explicitly isolated browser workspace", () => {
  const output = execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/install-computer-use.mjs",
    "--url", "http://127.0.0.1:8135/", "--print",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const server = JSON.parse(output) as {
    id: string;
    directMainAgent?: boolean;
    isolation?: string;
    command?: string;
    args?: string[];
    tools: Array<{ name: string; risk: string }>;
  };
  assert.equal(server.id, "computer-use");
  assert.equal(server.isolation, "isolated");
  assert.equal(server.directMainAgent, true);
  assert.equal(server.command, process.execPath);
  assert.match(server.args?.[1] ?? "", /isolated-browser-computer-use\.ts$/);
  assert.ok(server.args?.includes("--allowed-origin"));
  assert.ok(server.args?.includes("http://127.0.0.1:8135"));
  assert.deepEqual(server.tools.map((tool) => tool.name).sort(), [
    "act", "click", "drag", "fill", "key", "navigate", "screenshot", "scroll", "snapshot", "timeline", "type", "wait", "wait_for",
  ]);
  assert.equal(server.tools.find((tool) => tool.name === "screenshot")?.risk, "read");
  assert.equal(server.tools.find((tool) => tool.name === "snapshot")?.risk, "read");
  assert.equal(server.tools.find((tool) => tool.name === "timeline")?.risk, "read");
  assert.equal(server.tools.find((tool) => tool.name === "fill")?.risk, "write");
  assert.equal(server.tools.find((tool) => tool.name === "wait_for")?.risk, "read");
  assert.equal(server.tools.find((tool) => tool.name === "click")?.risk, "write");
  assert.equal(server.tools.find((tool) => tool.name === "navigate")?.risk, "write");
});

test("installing the browser backend copies a self-contained MCP server and writes an admissible config", async (t) => {
  const cloneHome = await temporary(t, "clone-ai-isolated-install-");
  execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/install-computer-use.mjs",
    "--url", "http://127.0.0.1:8135/", "--clone-home", cloneHome,
  ], { cwd: process.cwd(), encoding: "utf8" });
  const serverPath = join(cloneHome, "mcp-servers", "isolated-browser-computer-use.ts");
  assert.equal(existsSync(serverPath), true);
  assert.equal(existsSync(join(cloneHome, "mcp-servers", "png-overlay.ts")), true);
  const loaded = await loadMcpConfig(join(cloneHome, MCP_CONFIG_FILE));
  assert.deepEqual(loaded.errors, []);
  const server = enabledServers(loaded).find((entry) => entry.id === "computer-use");
  assert.equal(server?.isolation, "isolated");
  assert.deepEqual(server?.args?.slice(0, 2), ["--experimental-strip-types", serverPath]);
});

test("the MCP catalog exposes computer-use isolation and toggles it without dropping the backend", async (t) => {
  const cloneHome = await temporary(t, "clone-ai-computer-catalog-");
  await writeFile(join(cloneHome, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "computer-use",
      enabled: true,
      isolation: "isolated",
      transport: "stdio",
      command: process.execPath,
      args: ["unused-helper.ts"],
      env: { SECRET_TOKEN: "do-not-expose" },
      tools: [{ name: "screenshot", risk: "read" }, { name: "click", risk: "write" }],
    }],
  }));
  const catalog = await readToolCatalog(cloneHome, cloneHome);
  const server = catalog.servers.find((entry) => entry.id === "computer-use");
  assert.equal(server?.isolation, "isolated");
  assert.equal(server?.enabled, true);
  assert.doesNotMatch(JSON.stringify(catalog), /do-not-expose|unused-helper/);
  const off = await setMcpServerEnabled(cloneHome, cloneHome, "computer-use", false);
  assert.equal(off.servers.find((entry) => entry.id === "computer-use")?.enabled, false);
  assert.equal(off.servers.find((entry) => entry.id === "computer-use")?.isolation, "isolated");
  const on = await setMcpServerEnabled(cloneHome, cloneHome, "computer-use", true);
  assert.equal(on.servers.find((entry) => entry.id === "computer-use")?.enabled, true);
  assert.equal(on.servers.find((entry) => entry.id === "computer-use")?.isolation, "isolated");
});

test("the installer can configure a remote macOS guest but refuses local shared-desktop control", () => {
  const remoteOutput = execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/install-computer-use.mjs",
    "--remote-host", "clone@mac-vm.local",
    "--remote-helper", "/opt/clone/CloneAIComputerUse",
    "--app-id", "com.apple.Calculator", "--app-id", "com.apple.TextEdit",
    "--print",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const remote = JSON.parse(remoteOutput) as {
    isolation?: string;
    command?: string;
    args?: string[];
    tools: Array<{ name: string }>;
  };
  assert.equal(remote.isolation, "isolated");
  assert.equal(remote.command, "/usr/bin/ssh");
  assert.ok(remote.args?.includes("clone@mac-vm.local"));
  assert.match(remote.args?.[remote.args.length - 1] ?? "", /--isolated-guest/);
  assert.ok(remote.tools.some((tool) => tool.name === "snapshot"));
  assert.ok(remote.tools.some((tool) => tool.name === "act"));

  const local = spawnSync(process.execPath, [
    "--experimental-strip-types", "scripts/install-computer-use.mjs",
    "--app-id", "com.apple.Calculator", "--print",
  ], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(local.status, 2);
  assert.match(local.stderr, /Shared-desktop computer-use is no longer supported|isolated browser|remote-host/);
});

test("computer-use guidance describes an isolated workspace rather than foreground takeover", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-guidance-");
  await writeFile(join(directory, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "computer-use",
      enabled: true,
      isolation: "isolated",
      transport: "stdio",
      command: "/bin/true",
      args: ["http://127.0.0.1:8135/"],
      tools: [
        { name: "snapshot", risk: "read" }, { name: "screenshot", risk: "read" },
        { name: "click", risk: "write" }, { name: "type", risk: "write" },
        { name: "key", risk: "write" }, { name: "scroll", risk: "write" },
        { name: "drag", risk: "write" }, { name: "navigate", risk: "write" },
        { name: "wait", risk: "read" }, { name: "wait_for", risk: "read" }, { name: "timeline", risk: "read" },
        { name: "act", risk: "write" },
      ],
    }],
  }));
  const text = (await acceptanceGuidance(directory, directory)).join("\n");
  assert.match(text, /isolated workspace/i);
  assert.match(text, /computer-use\.screenshot/);
  assert.match(text, /computer-use\.click/);
  assert.match(text, /computer-use\.navigate/);
  assert.match(text, /never controls the user's live desktop/i);
  assert.match(text, /computer-use\.act call instead of one call per action/);
  assert.match(text, /computer-use\.wait_for/);
  assert.match(text, /computer-use\.timeline/);
  assert.match(text, /red crosshair/);
  assert.doesNotMatch(text, /foreground macOS app/);
  assert.doesNotMatch(text, /takes priority/);
});

test("a legacy computer-use server without the isolation declaration is ignored", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-legacy-");
  await writeFile(join(directory, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "computer-use",
      enabled: true,
      transport: "stdio",
      command: "/bin/true",
      args: ["com.google.Chrome"],
      tools: [{ name: "snapshot", risk: "read" }, { name: "click", risk: "write" }],
    }],
  }));
  const text = (await acceptanceGuidance(directory, directory)).join("\n");
  assert.doesNotMatch(text, /computer-use\./);
});

test("the batch tool is declared with its cap and stop-at-first-failure rule", async (t) => {
  const directory = await temporary(t, "clone-ai-computer-batch-");
  await writeFile(join(directory, MCP_CONFIG_FILE), JSON.stringify({
    servers: [{
      id: "computer-use", enabled: true, isolation: "isolated", transport: "stdio", command: "/bin/true",
      tools: [{ name: "screenshot", risk: "read" }, { name: "act", risk: "write" }],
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

test("Swift computer-use requires the isolated-guest flag and self-tests pass", { skip: process.platform !== "darwin" }, async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const dir = await temporary(t, "clone-swift-cu-test-");
  const binary = `${dir}/ComputerUse`;
  try {
    await execFileAsync("xcrun", [
      "swiftc", "-target", "arm64-apple-macos14.0",
      "apps/desktop/macos/computer-use.swift",
      "-framework", "ScreenCaptureKit", "-o", binary,
    ], { maxBuffer: 8 * 1024 * 1024, timeout: 90_000 });
  } catch {
    t.skip("xcrun swiftc with ScreenCaptureKit SDK is unavailable in this environment");
    return;
  }

  const sharedHost = spawnSync(binary, ["com.apple.Calculator"], { encoding: "utf8" });
  assert.equal(sharedHost.status, 2);
  assert.match(sharedHost.stderr, /--isolated-guest/);

  const safety = JSON.parse((await execFileAsync(binary, ["--self-test-safety"])).stdout.trim()) as { passed: boolean; checks: number };
  assert.equal(safety.passed, true);
  assert.equal(safety.checks, 6);

  const cancel = JSON.parse((await execFileAsync(binary, ["--self-test-cancel"])).stdout.trim()) as { passed: boolean; completedBeforeCancel: number };
  assert.equal(cancel.passed, true);
  assert.ok(cancel.completedBeforeCancel < 12);

  const { spawn } = await import("node:child_process");
  const child = spawn(binary, ["com.apple.Calculator", "--isolated-guest"], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  child.stderr.resume();
  const lines: string[] = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      if (line) lines.push(line);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !lines.some((line) => line.includes('"id":2'))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(lines.some((line) => line.includes('"id":1') && line.includes('"protocolVersion"')), `initialize response missing: ${JSON.stringify(lines)}`);
  assert.ok(lines.some((line) => line.includes('"id":2') && line.includes('"snapshot"') && line.includes('"act"')), `tools/list response missing: ${JSON.stringify(lines)}`);
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(-999); }, 5_000);
    child.once("close", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  assert.equal(code, 0, "stdin EOF should close the helper cleanly with exit code 0");
});
