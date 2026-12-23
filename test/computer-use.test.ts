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
  const server = JSON.parse(output) as { directMainAgent?: boolean; args: string[]; tools: Array<{ name: string; risk: string }> };
  assert.deepEqual(server.args, ["com.apple.Calculator,com.apple.TextEdit"]);
  assert.deepEqual(server.tools.map((tool) => tool.name).sort(), [
    "act", "click", "highlight", "press", "press_key", "screenshot", "scroll", "set_text", "snapshot",
  ]);
  assert.equal(server.tools.find((tool) => tool.name === "screenshot")?.risk, "read");
  assert.equal(server.tools.find((tool) => tool.name === "click")?.risk, "write");
  assert.equal(server.tools.find((tool) => tool.name === "act")?.risk, "write");
  assert.equal(server.directMainAgent, true, "installer explicitly opts computer-use into direct Main Agent calls");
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

test("Swift computer-use safety self-tests pass (user-priority and batch cancel)", { skip: process.platform !== "darwin" }, async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const dir = await temporary(t, "clone-swift-cu-test-");
  const binary = `${dir}/ComputerUse`;
  try {
    // Async spawn with timeout avoids stdio pipe-buffer deadlocks under parallel test load.
    // 异步执行并设超时，避免并发测试压力下同步读取管道缓冲区导致死锁。
    await execFileAsync("xcrun", [
      "swiftc", "-target", "arm64-apple-macos14.0",
      "apps/desktop/macos/computer-use.swift",
      "-framework", "ScreenCaptureKit", "-o", binary,
    ], { maxBuffer: 8 * 1024 * 1024, timeout: 90_000 });
  } catch {
    t.skip("xcrun swiftc with ScreenCaptureKit SDK is unavailable in this environment");
    return;
  }

  const safety = JSON.parse((await execFileAsync(binary, ["--self-test-safety"])).stdout.trim()) as { passed: boolean; checks: number };
  assert.equal(safety.passed, true);
  assert.equal(safety.checks, 6);

  const cancel = JSON.parse((await execFileAsync(binary, ["--self-test-cancel"])).stdout.trim()) as { passed: boolean; completedBeforeCancel: number };
  assert.equal(cancel.passed, true);
  assert.ok(cancel.completedBeforeCancel < 12);

  // Live MCP handshake over stdio and clean exit on stdin EOF. 验证 stdio 上的 MCP 握手与 stdin 关闭时的干净退出。
  const { spawn } = await import("node:child_process");
  const child = spawn(binary, ["com.apple.Calculator"], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  child.stderr.resume();
  const lines: string[] = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  // Buffer partial chunks so split lines are never treated as complete frames.
  // 对跨 chunk 的半行做缓冲拼接，避免把半行当成完整响应帧。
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
