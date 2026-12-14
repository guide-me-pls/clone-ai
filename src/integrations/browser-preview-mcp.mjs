#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createInterface } from "node:readline";

import { browserMcpTools, isLocalPreviewUrl } from "./browser-mcp.ts";

const [portValue, ...playwrightArgs] = process.argv.slice(2);
const port = Number(portValue);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("A valid preview port is required.");

const declared = new Set(browserMcpTools(port, true).map((tool) => tool.name));
const interactions = new Set(["browser_click", "browser_type", "browser_select_option"]);
const reference = /^(?:f[0-9]+)*e[0-9]+$/;
const denyProxy = createServer((socket) => socket.destroy());
await new Promise((resolve, reject) => {
  denyProxy.once("error", reject);
  denyProxy.listen(0, "127.0.0.1", resolve);
});

// Chromium's implicit loopback bypass is removed first. Only the chosen
// preview then bypasses this rejecting proxy, even across HTTP redirects.
// 先移除 Chromium 隐式的回环例外，只允许指定预览绕过拒绝代理。HTTP 重定向也受此限制。
const origin = `http://127.0.0.1:${port}`;
const child = spawn("npx", [
  ...playwrightArgs,
  "--proxy-server", `http://127.0.0.1:${denyProxy.address().port}`,
  "--proxy-bypass", `<-loopback>,${origin}`,
], { stdio: ["pipe", "inherit", "inherit"] });
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

function refuse(name, input) {
  if (!declared.has(name)) return "This tool is outside the local preview configuration.";
  if (name === "browser_navigate" && (typeof input.url !== "string" || !isLocalPreviewUrl(input.url, port))) {
    return `Select a page under ${origin}/.`;
  }
  if (name === "browser_snapshot" && Object.hasOwn(input, "filename")) return "Capture the accessibility snapshot inline.";
  if (name === "browser_take_screenshot" && (typeof input.filename !== "string" || input.filename.trim() === "")) {
    return "Give the screenshot an approved workspace filename.";
  }
  if (interactions.has(name) && (typeof input.target !== "string" || !reference.test(input.target))) {
    return "Use a control reference from the most recent browser snapshot.";
  }
  if (name === "browser_type" && input.submit === true) return "Fill the field, then click the form's button separately.";
  return undefined;
}

lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    child.stdin.write(`${line}\n`);
    return;
  }
  if (message?.method === "tools/call") {
    const input = message.params?.arguments ?? {};
    const error = refuse(message.params?.name, input);
    if (error !== undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: error }] } })}\n`);
      return;
    }
  }
  child.stdin.write(`${line}\n`);
});
lines.on("close", () => child.stdin.end());
child.stdin.on("error", (error) => {
  if (error.code !== "EPIPE") process.stderr.write(`${error.message}\n`);
});
child.once("error", (error) => { process.stderr.write(`${error.message}\n`); });
child.once("close", (code) => {
  lines.close();
  process.stdin.unref?.();
  denyProxy.close();
  process.exitCode = code ?? 1;
});
