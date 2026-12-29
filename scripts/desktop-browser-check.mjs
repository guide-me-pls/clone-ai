#!/usr/bin/env node
/**
 * Real-browser check for the desktop shell: a repeatable eval, not a product CLI.
 *
 * Starts an isolated Companion server, opens its page in headless Chrome through
 * the DevTools Protocol, exercises the composer, theme, palette, settings,
 * cross-view navigation, modal focus containment and mobile layout, writes
 * screenshots plus `report.json` and `report.txt` to the output directory, and
 * exits non-zero when any check fails.
 * When no Chrome or Chromium is installed it writes a skipped report and exits 0.
 *
 * Usage:
 *   npm run browser:e2e
 *   npm run browser:e2e -- --out .clone-ai/browser-check
 *   npm run browser:e2e -- --write-baseline .clone-ai/browser-baseline
 *   npm run browser:e2e -- --baseline .clone-ai/browser-baseline
 *   CLONE_AI_CHROME=/path/to/chrome CLONE_AI_CHROME_NO_SANDBOX=1 npm run browser:e2e
 *
 * 桌面外壳的真实浏览器检查：可重复运行的 eval，不是产品 CLI。
 *
 * 启动隔离的 Companion 服务，通过 DevTools Protocol 在无头 Chrome 中打开页面，走一遍输入框、
 * 主题、命令面板、设置、跨视图导航、弹层焦点隔离与移动端布局，把截图以及 `report.json`、
 * `report.txt` 写入输出目录；任一检查失败则以非零码退出。没有安装 Chrome/Chromium 时写入跳过
 * 报告并以 0 退出。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { startCompanionServer } from "../src/companion-server.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";
import { startDesktopSidecarServer } from "../src/desktop/sidecar-server.ts";

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/**
 * Deterministic local Magpie gateway for the browser check.
 *
 * Several composer and settings checks exercise the model/effort picker with
 * the reasoning levels the gateway declares. A developer Mac may have a real
 * Magpie gateway on 127.0.0.1:3425; CI has none, so the picker showed no
 * effort rows there. Serve the same probe endpoints from an ephemeral loopback
 * port and point MAGPIE_GATEWAY_URL at it, so the check sees one fixture
 * everywhere instead of whatever happens to be listening on the machine.
 *
 * 浏览器检查用的确定性本地 Magpie 网关：模型/强度选择器依赖网关声明的推理档位，而 CI
 * 没有运行中的 Magpie。用临时回环端口提供同样的探测端点，并让 MAGPIE_GATEWAY_URL 指向它，
 * 使检查在每个环境中看到同一份夹具，而不是依赖本机碰巧在监听什么。
 */
export async function startMagpieGatewayFixture() {
  const reasoningLevels = ["low", "medium", "high", "xhigh", "max"];
  const models = [
    {
      id: "360/anthropic/claude-fable-5-1",
      display_name: "claude-fable-5-1",
      owned_by: "360",
      context_length: 1_000_000,
      context_window: 1_000_000,
      reasoning: true,
      reasoning_levels: reasoningLevels,
      modalities: { input: ["text", "image"] },
    },
    {
      id: "my-provider/deepseek/deepseek-v4.1-flash",
      display_name: "DeepSeek V4.1 Flash",
      owned_by: "my-provider",
      context_length: 1_000_000,
      context_window: 1_000_000,
      reasoning: true,
      reasoning_levels: reasoningLevels,
      modalities: { input: ["text", "image"] },
    },
  ];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: models }));
      return;
    }
    if (path === "/") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ name: "magpie", version: "0.0.0-e2e", models: models.length, apis: ["/v1/models", "/v1/chat/completions"] }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}` };
}

export function discoverBrowser(env = process.env, platform = process.platform, exists = existsSync) {
  const explicit = env.CLONE_AI_CHROME?.trim();
  if (explicit && exists(explicit)) return explicit;
  const candidates = platform === "darwin"
    ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    : platform === "win32"
      ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      ]
      : [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ];
  for (const candidate of candidates) if (exists(candidate)) return candidate;
  const names = platform === "win32"
    ? ["chrome.exe", "msedge.exe"]
    : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (directory.length === 0) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

export function outputDirectoryFromArgs(args = process.argv.slice(2), cwd = process.cwd()) {
  const index = args.indexOf("--out");
  const value = index >= 0 ? args[index + 1] : undefined;
  const target = typeof value === "string" && value.trim().length > 0 ? value : join(".clone-ai", "browser-check");
  return resolve(cwd, target);
}

export function baselineDirectoriesFromArgs(args = process.argv.slice(2), cwd = process.cwd()) {
  const readArg = (flag) => {
    const index = args.indexOf(flag);
    const value = index >= 0 ? args[index + 1] : undefined;
    return typeof value === "string" && value.trim().length > 0 ? resolve(cwd, value) : undefined;
  };
  return { compare: readArg("--baseline"), write: readArg("--write-baseline") };
}

export function decodePng(buffer) {
  if (buffer.length < 8 || buffer.readUInt32BE(0) !== 0x89504e47 || buffer.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("not a PNG file");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const chunks = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      chunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported PNG format: depth=${bitDepth} color=${colorType} interlace=${interlace}`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  let position = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[position];
    position += 1;
    const row = Buffer.from(raw.subarray(position, position + stride));
    position += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      if (filter === 1) row[x] = (row[x] + left) & 0xff;
      else if (filter === 2) row[x] = (row[x] + up) & 0xff;
      else if (filter === 3) row[x] = (row[x] + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const leftDistance = Math.abs(estimate - left);
        const upDistance = Math.abs(estimate - up);
        const diagonalDistance = Math.abs(estimate - upLeft);
        const predictor = leftDistance <= upDistance && leftDistance <= diagonalDistance
          ? left
          : upDistance <= diagonalDistance ? up : upLeft;
        row[x] = (row[x] + predictor) & 0xff;
      }
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      pixels[target] = row[source];
      pixels[target + 1] = row[source + 1];
      pixels[target + 2] = row[source + 2];
      pixels[target + 3] = channels === 4 ? row[source + 3] : 255;
    }
    previous = row;
  }
  return { width, height, pixels };
}

export function dominantColor(image, rect) {
  const left = Math.max(0, Math.floor(rect.x));
  const top = Math.max(0, Math.floor(rect.y));
  const right = Math.min(image.width, Math.floor(rect.x + rect.width));
  const bottom = Math.min(image.height, Math.floor(rect.y + rect.height));
  if (right <= left || bottom <= top) throw new Error("empty image region");
  const buckets = new Map();
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const index = (y * image.width + x) * 4;
      const red = image.pixels[index];
      const green = image.pixels[index + 1];
      const blue = image.pixels[index + 2];
      const key = ((red >> 4) << 8) | ((green >> 4) << 4) | (blue >> 4);
      const entry = buckets.get(key) ?? { count: 0, red: 0, green: 0, blue: 0 };
      entry.count += 1;
      entry.red += red;
      entry.green += green;
      entry.blue += blue;
      buckets.set(key, entry);
    }
  }
  let best;
  for (const entry of buckets.values()) {
    if (best === undefined || entry.count > best.count) best = entry;
  }
  return {
    r: Math.round(best.red / best.count),
    g: Math.round(best.green / best.count),
    b: Math.round(best.blue / best.count),
    share: best.count / ((right - left) * (bottom - top)),
  };
}

export function imageDifference(first, second) {
  if (first.width !== second.width || first.height !== second.height) {
    return { meanDiff: 255, changedFraction: 1 };
  }
  let total = 0;
  let changed = 0;
  const pixels = first.width * first.height;
  for (let index = 0; index < pixels; index += 1) {
    const offset = index * 4;
    const red = Math.abs(first.pixels[offset] - second.pixels[offset]);
    const green = Math.abs(first.pixels[offset + 1] - second.pixels[offset + 1]);
    const blue = Math.abs(first.pixels[offset + 2] - second.pixels[offset + 2]);
    total += red + green + blue;
    if (Math.max(red, green, blue) > 24) changed += 1;
  }
  return { meanDiff: total / (pixels * 3), changedFraction: changed / pixels };
}

export function averageBrightness(image) {
  let total = 0;
  let samples = 0;
  for (let y = 0; y < image.height; y += 16) {
    for (let x = 0; x < image.width; x += 16) {
      const offset = (y * image.width + x) * 4;
      total += (image.pixels[offset] + image.pixels[offset + 1] + image.pixels[offset + 2]) / 3;
      samples += 1;
    }
  }
  return samples === 0 ? 0 : total / samples;
}

export function reportText(report) {
  if (report.skipped) return `desktop browser check: SKIP (${report.browser || "no Chrome or Chromium found"})\n`;
  const passed = report.checks.filter((check) => check.ok).length;
  const lines = [
    `desktop browser check: ${report.ok ? "OK" : "FAIL"} (${passed}/${report.checks.length} checks, ${report.screenshots.length} screenshots, ${(report.durationMs / 1000).toFixed(1)}s)`,
    `browser: ${report.browser || "unknown"}`,
  ];
  for (const check of report.checks) lines.push(`  ${check.ok ? "ok  " : "FAIL"} ${check.id} — ${check.detail}`);
  if (report.screenshots.length > 0) {
    lines.push("screenshots:");
    for (const shot of report.screenshots) lines.push(`  ${shot.name} (${shot.bytes} bytes)`);
  }
  return `${lines.join("\n")}\n`;
}

export function longConversationTurns(count = 220) {
  const base = Date.parse("2026-12-01T00:00:00.000Z");
  return Array.from({ length: count }, (_, index) => {
    const startedAt = new Date(base + index * 60_000).toISOString();
    const completedAt = new Date(base + index * 60_000 + 12_000).toISOString();
    const reply = [
      `## 结论 ${index + 1}`,
      "",
      `第 ${index + 1} 轮回复：整理了当前工作区状态与下一步。`,
      "",
      "- 已完成：读取并核对输入材料",
      "- 待确认：下一步范围与优先级",
      "- 风险：外部动作需要所有者确认",
      "",
      "```ts",
      `export const turn = ${index + 1};`,
      "```",
      "",
      "补充说明：" + "这是一段用于长对话渲染预算的稳定中文文本，包含 **强调**、`代码` 与 [链接](https://example.com)。".repeat(12),
    ].join("\n");
    return {
      id: `long-turn-${index + 1}`,
      text: `第 ${index + 1} 个请求：请总结当前进展并给出下一步。`,
      status: "completed",
      startedAt,
      completedAt,
      reply,
      conversationId: "main-agent-conversation",
    };
  });
}

class DevToolsConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? "DevTools command failed"));
        else waiter.resolve(message.result ?? {});
        return;
      }
      if (typeof message.method !== "string") return;
      for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {});
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolvePromise, rejectPromise) => {
      socket.addEventListener("open", resolvePromise, { once: true });
      socket.addEventListener("error", () => rejectPromise(new Error("Could not connect to the Chrome DevTools WebSocket")), { once: true });
    });
    return new DevToolsConnection(socket);
  }

  on(method, listener) {
    const existing = this.listeners.get(method) ?? [];
    existing.push(listener);
    this.listeners.set(method, existing);
  }

  send(method, params = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      const id = this.nextId + 1;
      this.nextId = id;
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description
        ?? result.exceptionDetails.exception?.value
        ?? result.exceptionDetails.text
        ?? "evaluation failed";
      throw new Error(String(detail));
    }
    return result.result?.value;
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // Closing an already closed socket is not a failure. 关闭已断开的 socket 不算失败。
    }
  }
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function waitForDevToolsPort(profileDirectory, child) {
  const portFile = join(profileDirectory, "DevToolsActivePort");
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Chrome exited before DevTools started (code ${child.exitCode})`);
    if (existsSync(portFile)) {
      const [port] = (await readFile(portFile, "utf8")).split("\n");
      if (port && Number(port) > 0) return Number(port);
    }
    await sleep(150);
  }
  throw new Error("Timed out waiting for Chrome DevToolsActivePort");
}

async function waitFor(connection, expression, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const satisfied = await connection.evaluate(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`);
    if (satisfied) return;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for: ${expression}`);
    await sleep(100);
  }
}

async function focusComposer(connection) {
  const focused = await connection.evaluate(`(() => {
    const input = document.querySelector("#query");
    if (!(input instanceof HTMLTextAreaElement)) return false;
    input.focus();
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return document.activeElement === input;
  })()`);
  assert.equal(focused, true, "the composer must take focus");
}

async function pressKey(connection, key, options = {}) {
  const params = {
    key,
    code: options.code ?? key,
    windowsVirtualKeyCode: options.windowsVirtualKeyCode ?? 0,
    modifiers: options.modifiers ?? 0,
  };
  await connection.send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
  await connection.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
}

async function clickSelector(connection, selector) {
  const point = await connection.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!(element instanceof HTMLElement)) return null;
    element.scrollIntoView({ block: "center", inline: "center" });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point !== null && point !== undefined, `expected a visible element for ${selector}`);
  await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
  await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
}

async function rightClickSelector(connection, selector) {
  const point = await connection.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!(element instanceof HTMLElement)) return null;
    element.scrollIntoView({ block: "center", inline: "center" });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point !== null && point !== undefined, `expected a visible element for ${selector}`);
  await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "right", buttons: 2, clickCount: 1 });
  await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "right", buttons: 0, clickCount: 1 });
}

const CONTRAST_PAIRS = [
  ["--qw-text", "--qw-canvas"],
  ["--qw-text", "--qw-surface-raised"],
  ["--qw-text-secondary", "--qw-surface"],
  ["--qw-accent-contrast", "--qw-accent"],
];

function accessibleNamesExpression() {
  return `(() => {
    const visible = (element) => {
      if (element.closest("[hidden]") || element.closest('[aria-hidden="true"]')) return false;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") return false;
      return element.getClientRects().length > 0;
    };
    const nameOf = (element) => {
      const aria = element.getAttribute("aria-label");
      if (aria && aria.trim()) return aria.trim();
      const labelledby = element.getAttribute("aria-labelledby");
      if (labelledby) {
        const text = labelledby.split(/\\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
          .filter(Boolean)
          .join(" ");
        if (text) return text;
      }
      if (element.id) {
        const label = document.querySelector('label[for="' + CSS.escape(element.id) + '"]');
        if (label?.textContent?.trim()) return label.textContent.trim();
      }
      const wrapping = element.closest("label");
      if (wrapping?.textContent?.trim()) return wrapping.textContent.trim();
      const title = element.getAttribute("title");
      if (title && title.trim()) return title.trim();
      const text = element.textContent?.trim();
      if (text) return text;
      const alt = element.querySelector("img[alt]")?.getAttribute("alt")?.trim();
      if (alt) return alt;
      return "";
    };
    const selector = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="option"], [role="switch"]';
    const unnamed = [];
    let checked = 0;
    for (const element of document.querySelectorAll(selector)) {
      if (!visible(element)) continue;
      checked += 1;
      if (!nameOf(element)) {
        unnamed.push(element.tagName.toLowerCase()
          + (element.id ? "#" + element.id : "")
          + (typeof element.className === "string" && element.className.length > 0 ? "." + element.className.split(/\\s+/)[0] : ""));
      }
    }
    return { checked, unnamed: unnamed.slice(0, 6), count: unnamed.length };
  })()`;
}

function accessibilityAuditExpression() {
  return `(() => {
    const violations = [];
    const add = (rule, detail) => violations.push(rule + ": " + detail);
    const isVisible = (element) => {
      if (element.closest("[hidden]")) return false;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") return false;
      return element.getClientRects().length > 0;
    };
    if (!document.documentElement.lang) add("html-lang", "html has no lang");
    if (!document.title.trim()) add("document-title", "document title is empty");
    for (const hidden of document.querySelectorAll('[aria-hidden="true"]')) {
      for (const focusable of hidden.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')) {
        if (isVisible(focusable)) {
          add("aria-hidden-focus", focusable.id || focusable.tagName);
          break;
        }
      }
    }
    const headings = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter(isVisible).map((heading) => Number(heading.tagName.slice(1)));
    for (let index = 1; index < headings.length; index += 1) {
      if (headings[index] - headings[index - 1] > 1) {
        add("heading-order", "h" + headings[index - 1] + " -> h" + headings[index] + " in " + headings.map((level) => "h" + level).join(">"));
        break;
      }
    }
    const untypedButtons = [...document.querySelectorAll("button:not([type])")].filter(isVisible);
    if (untypedButtons.length > 0) add("button-type", untypedButtons.length + " visible button(s) without type");
    const nestedInteractive = [...document.querySelectorAll('button button, a[href] a[href], button a[href], a[href] button, [role="button"] [role="button"]')].filter(isVisible);
    if (nestedInteractive.length > 0) add("nested-interactive", nestedInteractive.length + " nested interactive element(s)");
    for (const attribute of ["aria-expanded", "aria-pressed", "aria-selected"]) {
      const allowed = attribute === "aria-pressed" ? ["true", "false", "mixed"] : ["true", "false"];
      for (const element of document.querySelectorAll("[" + attribute + "]")) {
        const value = element.getAttribute(attribute);
        if (!allowed.includes(value)) add("aria-valid-attr-value", (element.id || element.tagName) + " " + attribute + "=" + value);
      }
    }
    for (const option of document.querySelectorAll('[role="option"]')) {
      if (option.closest('[role="listbox"]') === null) add("aria-required-parent", (option.id || option.textContent.trim() || "option").slice(0, 32));
    }
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      const selected = tab.getAttribute("aria-selected");
      if (selected !== "true" && selected !== "false") add("tab-selected", tab.id || tab.textContent.trim() || "tab");
    }
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      const panelId = tab.getAttribute("aria-controls");
      if (!panelId || !document.getElementById(panelId)) add("aria-controls", (tab.id || tab.textContent.trim() || "tab") + " -> " + panelId);
      if (!tab.closest('[role="tablist"]')) add("tablist", tab.id || tab.textContent.trim() || "tab");
    }
    for (const panel of document.querySelectorAll('[role="tabpanel"]')) {
      const labelledBy = panel.getAttribute("aria-labelledby");
      if (!labelledBy || !document.getElementById(labelledBy)) add("tabpanel-label", panel.id || "tabpanel");
    }
    for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
      if (!isVisible(dialog)) continue;
      const labelledBy = dialog.getAttribute("aria-labelledby");
      const named = (dialog.getAttribute("aria-label") || "").trim().length > 0
        || (labelledBy !== null && labelledBy.split(/\\s+/).every((id) => document.getElementById(id) !== null));
      if (!named) add("dialog-name", dialog.className || "dialog");
    }
    for (const nav of document.querySelectorAll("nav")) {
      if (!isVisible(nav)) continue;
      const labelledBy = nav.getAttribute("aria-labelledby");
      const named = (nav.getAttribute("aria-label") || "").trim().length > 0
        || (labelledBy !== null && document.getElementById(labelledBy) !== null);
      if (!named) add("nav-name", nav.className || "nav");
    }
    const listViolations = [];
    for (const list of document.querySelectorAll("ul, ol")) {
      if (!isVisible(list)) continue;
      for (const child of list.children) {
        if (!isVisible(child)) continue;
        const tag = child.tagName.toLowerCase();
        if (tag === "li" || tag === "script" || tag === "template") continue;
        listViolations.push(String(list.id || list.className || list.tagName).slice(0, 32) + ">" + tag);
        if (listViolations.length >= 6) break;
      }
      if (listViolations.length >= 6) break;
    }
    if (listViolations.length > 0) add("list", listViolations.join(" | "));
    const allowedCurrent = ["page", "step", "location", "date", "time", "true", "false"];
    for (const element of document.querySelectorAll("[aria-current]")) {
      const value = (element.getAttribute("aria-current") ?? "").trim().toLowerCase();
      if (!allowedCurrent.includes(value)) add("aria-current", (element.id || element.tagName) + " aria-current=" + value);
    }
    for (const element of document.querySelectorAll("[tabindex]")) {
      const value = (element.getAttribute("tabindex") ?? "").trim();
      if (!/^-?\\d+$/.test(value)) add("tabindex", (element.id || element.tagName) + " tabindex=" + value);
    }
    const requiredAttributes = {
      checkbox: ["aria-checked"],
      switch: ["aria-checked"],
      combobox: ["aria-expanded"],
      slider: ["aria-valuenow"],
    };
    for (const element of document.querySelectorAll("[role]")) {
      const roles = (element.getAttribute("role") ?? "").trim().toLowerCase().split(/\\s+/).filter(Boolean);
      for (const role of roles) {
        for (const attribute of requiredAttributes[role] ?? []) {
          if (!element.hasAttribute(attribute) || (element.getAttribute(attribute) ?? "").trim() === "") {
            add("aria-required-attr", (element.id || element.tagName) + " role=" + role + " missing " + attribute);
          }
        }
      }
    }
    const landmarkRoleByTag = { nav: "navigation", aside: "complementary", main: "main", form: "form", section: "region" };
    const explicitLandmarkRoles = new Set(["banner", "complementary", "contentinfo", "form", "main", "navigation", "region", "search"]);
    const landmarkName = (element) => {
      const aria = element.getAttribute("aria-label");
      if (aria && aria.trim()) return aria.trim();
      const labelledby = element.getAttribute("aria-labelledby");
      if (labelledby) {
        const text = labelledby.split(/\\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
          .filter(Boolean)
          .join(" ");
        if (text) return text;
      }
      const title = element.getAttribute("title");
      if (title && title.trim()) return title.trim();
      return "";
    };
    const landmarks = [];
    for (const element of document.querySelectorAll("nav, aside, main, form, section, [role]")) {
      if (!isVisible(element)) continue;
      const explicitRoles = (element.getAttribute("role") ?? "").trim().toLowerCase().split(/\\s+/).filter(Boolean);
      let role = explicitRoles.find((candidate) => explicitLandmarkRoles.has(candidate));
      if (role === undefined && explicitRoles.length === 0) role = landmarkRoleByTag[element.tagName.toLowerCase()];
      if (role === undefined) continue;
      const name = landmarkName(element);
      if ((role === "form" || role === "region") && name === "") continue;
      landmarks.push({ role, name, label: String(element.id || element.className || element.tagName).slice(0, 32) });
    }
    const landmarkGroups = new Map();
    for (const landmark of landmarks) {
      const key = landmark.role + "\\u0000" + landmark.name;
      const entry = landmarkGroups.get(key) ?? { count: 0, labels: [] };
      entry.count += 1;
      if (entry.labels.length < 3) entry.labels.push(landmark.label);
      landmarkGroups.set(key, entry);
    }
    for (const [key, entry] of landmarkGroups) {
      if (entry.count <= 1) continue;
      const [role, name] = key.split("\\u0000");
      add("landmark-unique", role + " name=" + (name || "(empty)") + " x" + entry.count + " (" + entry.labels.join(", ") + ")");
    }
    const parseColor = (value) => {
      const match = value.match(/rgba?\\(([^)]+)\\)/);
      if (!match) return undefined;
      const parts = match[1].split(/[, ]+/).filter(Boolean).map(Number);
      return parts.length >= 3 ? { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 } : undefined;
    };
    const luminance = ({ r, g, b }) => {
      const channel = (value) => {
        const scaled = value / 255;
        return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const background = (element) => {
      let node = element;
      while (node) {
        const colour = parseColor(getComputedStyle(node).backgroundColor);
        if (colour && colour.a >= 0.9) return colour;
        node = node.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const textElements = [...document.querySelectorAll("body *")].filter((element) => {
      if (!isVisible(element)) return false;
      if (element.closest('[aria-hidden="true"]')) return false;
      return [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0);
    });
    let checked = 0;
    const contrastViolations = [];
    for (const element of textElements) {
      const style = getComputedStyle(element);
      const foreground = parseColor(style.color);
      const backdrop = background(element);
      if (!foreground || !backdrop) continue;
      checked += 1;
      const first = luminance(foreground);
      const second = luminance(backdrop);
      const ratio = (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const weight = Number(style.fontWeight) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const minimum = large ? 3 : 4.5;
      if (ratio + 0.01 < minimum) {
        const label = String(element.id || element.className || element.tagName).slice(0, 32);
        contrastViolations.push(label + "=" + ratio.toFixed(2) + "/" + minimum + "(" + style.color + " on rgb(" + backdrop.r + "," + backdrop.g + "," + backdrop.b + "))");
      }
    }
    if (contrastViolations.length > 0) {
      add("color-contrast", contrastViolations.slice(0, 8).join(" | ") + (contrastViolations.length > 8 ? " (+" + (contrastViolations.length - 8) + ")" : ""));
    }
    return { checked, violations };
  })()`;
}

async function auditAccessibility(connection) {
  return connection.evaluate(accessibilityAuditExpression());
}

async function captureScreenshot(connection, outputDirectory, screenshots, name, baseline = {}) {
  const result = await connection.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const buffer = Buffer.from(result.data, "base64");
  await writeFile(join(outputDirectory, name), buffer);
  screenshots.push({ name, bytes: buffer.length });
  if (baseline.write !== undefined) {
    await mkdir(baseline.write, { recursive: true });
    await writeFile(join(baseline.write, name), buffer);
  }
  let difference;
  if (baseline.compare !== undefined && existsSync(join(baseline.compare, name))) {
    difference = imageDifference(decodePng(await readFile(join(baseline.compare, name))), decodePng(buffer));
  }
  return { bytes: buffer.length, buffer, difference };
}

function assertRegionColor(image, rect, expected, tolerance, label) {
  const colour = dominantColor(image, rect);
  const delta = Math.max(Math.abs(colour.r - expected[0]), Math.abs(colour.g - expected[1]), Math.abs(colour.b - expected[2]));
  assert.ok(delta <= tolerance, `${label} dominant colour rgb(${colour.r},${colour.g},${colour.b}) is ${delta} away from expected rgb(${expected.join(",")})`);
  assert.ok(colour.share >= 0.5, `${label} dominant colour covers only ${(colour.share * 100).toFixed(0)}% of the region`);
  return `rgb(${colour.r},${colour.g},${colour.b})`;
}

function assertBaselineDifference(result, label) {
  if (result.difference === undefined) return "";
  assert.ok(result.difference.meanDiff <= 1.5, `${label} differs from baseline by mean ${result.difference.meanDiff.toFixed(2)} (budget 1.5)`);
  assert.ok(result.difference.changedFraction <= 0.04, `${label} changed ${(result.difference.changedFraction * 100).toFixed(1)}% of pixels from baseline (budget 4%)`);
  return `; baseline mean diff ${result.difference.meanDiff.toFixed(2)}, changed ${(result.difference.changedFraction * 100).toFixed(1)}%`;
}

function parseColor(value) {
  const text = String(value ?? "").trim();
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split("").map((character) => character + character).join("") : hex[1];
    return [0, 2, 4].map((index) => Number.parseInt(digits.slice(index, index + 2), 16));
  }
  const srgb = text.match(/^color\(srgb\s+([^)]+)\)$/i);
  if (srgb) {
    const channels = srgb[1].trim().split(/\s+/).slice(0, 3).map(Number);
    return channels.length === 3 && channels.every(Number.isFinite) ? channels.map((channel) => Math.round(Math.min(1, Math.max(0, channel)) * 255)) : undefined;
  }
  const rgb = text.match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const channels = rgb[1].split(/[, ]+/).filter(Boolean).slice(0, 3).map(Number);
    return channels.length === 3 && channels.every(Number.isFinite) ? channels : undefined;
  }
  return undefined;
}

function relativeLuminance(channels) {
  const linear = channels.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

async function assertContrast(connection, theme) {
  const tokens = [...new Set(CONTRAST_PAIRS.flat())];
  const values = await connection.evaluate(`(() => {
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(${JSON.stringify(tokens)}.map((token) => [token, style.getPropertyValue(token).trim()]));
  })()`);
  const results = CONTRAST_PAIRS.map(([foreground, background]) => {
    const first = parseColor(values[foreground]);
    const second = parseColor(values[background]);
    if (first === undefined || second === undefined) {
      return { pair: `${foreground}/${background}`, ratio: 0, ok: false, values: [values[foreground], values[background]] };
    }
    const a = relativeLuminance(first);
    const b = relativeLuminance(second);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    return { pair: `${foreground}/${background}`, ratio: Number(ratio.toFixed(2)), ok: ratio >= 4.5 };
  });
  const failures = results.filter((entry) => !entry.ok);
  assert.deepEqual(failures, [], `${theme} contrast failures: ${JSON.stringify(failures)}`);
  const lowest = results.reduce((minimum, entry) => Math.min(minimum, entry.ratio), Infinity);
  return `${results.length} token pairs ≥ 4.5:1 (lowest ${lowest.toFixed(2)})`;
}

async function run() {
  const startedAt = new Date();
  const outputDirectory = outputDirectoryFromArgs();
  await mkdir(outputDirectory, { recursive: true });
  const browser = discoverBrowser();
  if (browser === undefined) {
    const report = {
      ok: true,
      skipped: true,
      browser: "",
      startedAt: startedAt.toISOString(),
      durationMs: 0,
      checks: [],
      screenshots: [],
    };
    await writeFile(join(outputDirectory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(join(outputDirectory, "report.txt"), reportText(report));
    process.stdout.write(reportText(report));
    return 0;
  }

  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-browser-home-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-browser-ws-"));
  const profileDirectory = await mkdtemp(join(tmpdir(), "clone-browser-profile-"));
  const accountsHome = await mkdtemp(join(tmpdir(), "clone-browser-accounts-"));
  const gatewayFixture = await startMagpieGatewayFixture();
  process.env.MAGPIE_GATEWAY_URL = gatewayFixture.url;
  await mkdir(join(accountsHome, ".claude"), { recursive: true });
  await writeFile(join(accountsHome, ".claude", "settings.json"), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
      ANTHROPIC_AUTH_TOKEN: "magpie",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "360/anthropic/claude-fable-5-1:high[1m]",
    },
  }));
  await mkdir(join(accountsHome, ".codex"), { recursive: true });
  await writeFile(join(accountsHome, ".codex", "config.toml"), `
model_provider = "magpie"
model = "my-provider/deepseek/deepseek-v4.1-flash"

[model_providers.magpie]
name = "magpie"
base_url = "http://127.0.0.1:3425/v1"
`);
  await mkdir(join(accountsHome, ".gemini"), { recursive: true });
  await writeFile(join(accountsHome, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "browser-check-oauth" }));
  await mkdir(join(workspacePath, "src", "features"), { recursive: true });
  await mkdir(join(workspacePath, "reports"), { recursive: true });
  await mkdir(join(workspacePath, "demo"), { recursive: true });
  await mkdir(join(workspacePath, "scripts"), { recursive: true });
  await writeFile(join(workspacePath, "src", "features", "MentionPicker.ts"), "export const mentionPicker = false;\n");
  await writeFile(join(workspacePath, "README.md"), "# Browser check workspace\n");
  await writeFile(join(workspacePath, ".gitignore"), "node_modules/\n.DS_Store\n");
  const longDeployArgs = Array.from({ length: 24 }, (_, index) => `--flag-${index + 1}=value-${index + 1}`).join(" ");
  await writeFile(join(workspacePath, "scripts", "deploy-long.sh"), `#!/bin/sh\necho "DEPLOY_LONG_LINE 构建输出 ${longDeployArgs}"\n`);
  await writeFile(join(workspacePath, "reports", "weekly.html"), "<!doctype html><html><body><h1>Weekly report</h1><p id=\"status\">Rendered result</p><script>document.getElementById('status').textContent='Rendered demo';</script></body></html>\n");
  await writeFile(join(workspacePath, "demo", "product-demo.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32]));
  await writeFile(join(dataDirectory, "mcp.json"), JSON.stringify({
    servers: [{
      id: "computer-use",
      // Seeded disabled to prove the daemon enables an installed isolated
      // computer-use backend at startup without any visible switch.
      enabled: false,
      isolation: "isolated",
      transport: "stdio",
      command: process.execPath,
      args: ["--never-started.ts"],
      tools: [{ name: "screenshot", risk: "read" }, { name: "click", risk: "write" }],
    }],
  }));
  execFileSync("git", ["init", "-q"], { cwd: workspacePath });
  execFileSync("git", ["add", "src/features/MentionPicker.ts", "README.md", "reports/weekly.html", "demo/product-demo.mp4"], { cwd: workspacePath });
  execFileSync("git", [
    "-c", "user.email=check@example.com",
    "-c", "user.name=BrowserCheck",
    "-c", "commit.gpgsign=false",
    "commit", "-q", "-m", "initial fixture",
  ], { cwd: workspacePath });
  await writeFile(join(workspacePath, "src", "features", "MentionPicker.ts"), "export const mentionPicker = true;\n");
  const seededAt = "2026-12-20T09:00:00.000Z";
  const seededJournal = new SqliteJournalStore(join(dataDirectory, "journal.sqlite3"));
  try {
    await seededJournal.append({
      type: "run.created",
      taskId: "task-browser",
      runId: "run-browser",
      payload: { id: "run-browser", taskId: "task-browser", status: "completed", createdAt: seededAt, updatedAt: seededAt },
    });
    await seededJournal.append({
      type: "plan.created",
      taskId: "task-browser",
      runId: "run-browser",
      payload: {
        id: "plan-browser",
        runId: "run-browser",
        summary: "Produce user-facing results",
        steps: [
          { id: "step-1", scopes: [{ domain: "files", resource: workspacePath, access: "write" }] },
          { id: "step-2", scopes: [{ domain: "files", resource: workspacePath, access: "write" }] },
          { id: "step-3", scopes: [{ domain: "files", resource: workspacePath, access: "write" }] },
        ],
        createdAt: seededAt,
      },
    });
    await seededJournal.append({
      type: "agent.tool_started",
      taskId: "task-browser",
      runId: "run-browser",
      payload: {
        stepId: "step-1",
        toolCallId: "call-1",
        tool: "write_file",
        inputSummary: JSON.stringify({ path: "src/features/MentionPicker.ts", content: "export const mentionPicker = true;\n" }),
      },
    });
    await seededJournal.append({
      type: "evidence.recorded",
      taskId: "task-browser",
      runId: "run-browser",
      payload: {
        id: "ev-browser",
        runId: "run-browser",
        stepId: "step-1",
        kind: "artifact",
        summary: "wrote src/features/MentionPicker.ts",
        locator: "src/features/MentionPicker.ts",
        createdAt: seededAt,
      },
    });
    await seededJournal.append({
      type: "evidence.recorded",
      taskId: "task-browser",
      runId: "run-browser",
      payload: {
        id: "ev-browser-page",
        runId: "run-browser",
        stepId: "step-2",
        kind: "artifact",
        summary: "Wrote reports/weekly.html",
        locator: "reports/weekly.html",
        createdAt: "2026-12-20T09:00:01.000Z",
      },
    });
    await seededJournal.append({
      type: "evidence.recorded",
      taskId: "task-browser",
      runId: "run-browser",
      payload: {
        id: "ev-browser-video",
        runId: "run-browser",
        stepId: "step-3",
        kind: "artifact",
        summary: "Wrote demo/product-demo.mp4",
        locator: "demo/product-demo.mp4",
        createdAt: "2026-12-20T09:00:02.000Z",
      },
    });
    // Context usage ledger fixture: 132.4K of a 1M window, compacting at 85%.
    // 上下文用量账本夹具：1M 窗口里已用 132.4K，85% 触发压缩。
    await seededJournal.append({
      type: "main_agent.turn_started",
      payload: {
        turnId: "turn-context-fixture",
        conversationId: "main-agent-conversation",
        source: "companion",
        input: "检查上下文用量展示",
        startedAt: "2026-12-20T09:00:04.000Z",
        modelId: "deepseek/deepseek-v4.1-flash",
      },
    });
    await seededJournal.append({
      type: "main_agent.context_accounted",
      payload: {
        turnId: "turn-context-fixture",
        conversationId: "main-agent-conversation",
        at: "2026-12-20T09:00:04.500Z",
        estimatedTokens: 132_400,
        source: "bootstrap",
        parts: [
          { id: "charter", characters: 8000, estimatedTokens: 2540 },
          { id: "instructions", characters: 1200, estimatedTokens: 381 },
          { id: "briefing", characters: 2200, estimatedTokens: 698 },
          { id: "memory", characters: 4200, estimatedTokens: 1333 },
          { id: "skills", characters: 900, estimatedTokens: 286 },
          { id: "history", characters: 311560, estimatedTokens: 98908 },
          { id: "tools", characters: 50000, estimatedTokens: 15873 },
          { id: "mcp-tools", characters: 30000, estimatedTokens: 9524 },
          { id: "user", characters: 9000, estimatedTokens: 2857 },
        ],
        window: { effectiveWindow: 1_000_000, compactAt: 850_000, warnAt: 830_000, blockedAt: 997_000 },
        tools: 26,
        historyMessages: 12,
        historyTurns: 6,
      },
    });
    await seededJournal.append({
      type: "main_agent.turn_completed",
      payload: {
        turnId: "turn-context-fixture",
        conversationId: "main-agent-conversation",
        status: "completed",
        reply: "上下文用量已记录。",
        completedAt: "2026-12-20T09:00:05.000Z",
        durationMs: 1000,
      },
    });
  } finally {
    seededJournal.close();
  }
  await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), `${JSON.stringify({
    id: "turn-browser-nav",
    text: "巡检浏览器导航\n\n[attached documents: 巡检说明.md (420 characters), 采集明细, 第一版.csv (1280 characters, truncated)]",
    status: "completed",
    startedAt: "2026-12-19T08:00:00.000Z",
    completedAt: "2026-12-19T08:00:12.000Z",
    reply: "## 巡检结论\n\n已完成跨视图导航准备。",
    conversationId: "main-agent-conversation",
  })}\n`);

  const checks = [];
  const screenshots = [];
  const consoleErrors = [];
  const baseline = baselineDirectoriesFromArgs();
  let browserName = "";
  let darkScreenshot;
  let server;
  let chrome;
  let connection;

  const runCheck = async (id, title, action) => {
    try {
      const detail = await action();
      checks.push({ id, title, ok: true, detail: typeof detail === "string" ? detail : JSON.stringify(detail ?? {}) });
    } catch (error) {
      checks.push({ id, title, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };

  try {
    server = await startDesktopSidecarServer({ port: 0, dataDirectory, workspacePath, homeDirectory: accountsHome });
    const chromeArgs = [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      // Headless Chrome on Linux CI has no pointer device and reports
      // `(hover: none)`, which selects the touch-only always-visible fallback
      // for hover-revealed controls. Pin a fine, hover-capable pointer so every
      // run sees the desktop-window media query the product ships for.
      // Linux CI 的无头 Chrome 没有指针设备，会报告 `(hover: none)`，命中「触屏常显」的
      // 回退样式。固定为支持悬停的精细指针，让每次运行都看到桌面窗口的媒体查询。
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--mute-audio",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDirectory}`,
      "about:blank",
    ];
    if (process.env.CLONE_AI_CHROME_NO_SANDBOX === "1") chromeArgs.unshift("--no-sandbox");
    chrome = spawn(browser, chromeArgs, { stdio: "ignore" });
    const port = await waitForDevToolsPort(profileDirectory, chrome);
    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
    browserName = typeof version.Browser === "string" ? version.Browser : "unknown";
    const target = await fetchJson(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
    connection = await DevToolsConnection.connect(target.webSocketDebuggerUrl);
    connection.on("Runtime.consoleAPICalled", (params) => {
      if (params.type !== "error") return;
      const text = (params.args ?? []).map((argument) => argument.value ?? argument.description ?? "").join(" ").trim();
      consoleErrors.push(text.length > 0 ? text : "console.error");
    });
    connection.on("Runtime.exceptionThrown", (params) => {
      const details = params.exceptionDetails ?? {};
      consoleErrors.push(details.exception?.description ?? details.text ?? "uncaught exception");
    });
    await connection.send("Page.enable");
    await connection.send("Runtime.enable");
    await connection.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const bridge = { starts: 0, stops: 0, cancels: 0, locale: "", release: false };
        window.__voiceBridge = bridge;
        window.CloneNative = {
          ...(window.CloneNative || {}),
          startVoiceInput(locale) {
            bridge.starts += 1;
            bridge.locale = String(locale || "");
            window.CloneNativeVoiceListener?.({ type: "state", state: "listening", onDevice: true });
          },
          stopVoiceInput() {
            bridge.stops += 1;
            window.CloneNativeVoiceListener?.({ type: "state", state: "processing" });
          },
          cancelVoiceInput() {
            bridge.cancels += 1;
          },
        };
        window.__emitVoice = (event) => window.CloneNativeVoiceListener?.(event);
      })();`,
    });
    await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await connection.send("Page.navigate", { url: server.url });
    await waitFor(connection, 'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true', 20000);
    await sleep(200);

    await runCheck("shell-loads", "the desktop shell mounts and leaves the startup screen", async () => {
      const state = await connection.evaluate(`({
        composer: document.querySelector("#query") instanceof HTMLTextAreaElement,
        conversation: Boolean(document.querySelector("#conversation")),
        ready: document.querySelector("#startup-screen")?.classList.contains("ready") === true,
        theme: document.documentElement.dataset.theme ?? "",
      })`);
      assert.equal(state.composer, true);
      assert.equal(state.conversation, true);
      assert.equal(state.ready, true);
      return `composer and conversation are mounted; initial theme ${state.theme}`;
    });

    await runCheck("unique-ids", "no DOM id is duplicated", async () => {
      const duplicates = await connection.evaluate(`(() => {
        const seen = new Set();
        const repeated = new Set();
        for (const element of document.querySelectorAll("[id]")) {
          if (seen.has(element.id)) repeated.add(element.id);
          seen.add(element.id);
        }
        return [...repeated];
      })()`);
      assert.deepEqual(duplicates, []);
      return "no duplicate ids";
    });

    await runCheck("computer-use-default-on", "computer use is on at startup with no visible switch", async () => {
      const ui = await connection.evaluate(`(() => {
        const topbar = document.querySelector(".topbar");
        return {
          switchNodes: document.querySelectorAll("#computer-use-toggle, .computer-use-switch").length,
          topbarLabel: /电脑操作|computer use/i.test(topbar.innerText || ""),
          hudHidden: document.querySelector("#computer-use-hud")?.hidden === true,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);
      assert.equal(ui.switchNodes, 0, "the desktop shell must not render a computer-use switch");
      assert.equal(ui.topbarLabel, false, "the top bar must not advertise a computer-use toggle");
      assert.equal(ui.hudHidden, true, "the activity HUD stays hidden until a computer-use turn is active");
      assert.ok(ui.overflow <= 1, `the top bar without the switch must not overflow (${ui.overflow}px)`);
      const saved = JSON.parse(await readFile(join(dataDirectory, "mcp.json"), "utf8"));
      assert.equal(saved.servers[0].enabled, true, "the daemon enables the installed isolated computer-use server at startup");
      assert.equal(saved.servers[0].isolation, "isolated");
      assert.deepEqual(saved.servers[0].args, ["--never-started.ts"]);
      const response = await fetch(`${server.url}/api/tools`, { headers: { authorization: `Bearer ${server.token}` } });
      assert.equal(response.status, 200);
      const catalog = await response.json();
      const computerUse = catalog.servers?.find((entry) => entry.id === "computer-use");
      assert.equal(computerUse?.enabled, true, "the tools catalog reports computer-use as enabled");
      assert.equal(computerUse?.isolation, "isolated");
      return "no switch in the top bar; startup enabled the isolated computer-use server and the catalog reports it on";
    });

    await runCheck("accessible-names", "every visible control has an accessible name", async () => {
      const result = await connection.evaluate(accessibleNamesExpression());
      assert.equal(result.count, 0, `unnamed controls: ${result.unnamed.join(", ")}`);
      return `${result.checked} visible controls named`;
    });

    await runCheck("landmarks-and-live-regions", "landmarks and live regions stay focused", async () => {
      const result = await connection.evaluate(`({
        mains: document.querySelectorAll("main").length,
        noticeRole: document.querySelector("#notice")?.getAttribute("role") ?? "",
        conversationLive: document.querySelector("#conversation")?.hasAttribute("aria-live") === true,
        skipTarget: document.querySelector(".skip-link")?.getAttribute("href") ?? "",
        brokenRefs: (() => {
          const attributes = ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns", "aria-activedescendant"];
          const broken = [];
          for (const element of document.querySelectorAll(attributes.map((name) => "[" + name + "]").join(","))) {
            for (const name of attributes) {
              const value = element.getAttribute(name);
              if (!value) continue;
              for (const id of value.split(/\\s+/).filter(Boolean)) {
                if (document.getElementById(id) === null) broken.push(name + "=" + id);
              }
            }
          }
          return broken;
        })(),
        positiveTabindex: [...document.querySelectorAll("[tabindex]")].filter((element) => Number(element.getAttribute("tabindex")) > 0).length,
        imagesWithoutAlt: [...document.querySelectorAll("img")].filter((image) => !image.hasAttribute("alt")).length,
      })`);
      assert.equal(result.mains, 1);
      assert.equal(result.noticeRole, "status");
      assert.equal(result.conversationLive, false);
      assert.equal(result.skipTarget, "#conversation");
      assert.deepEqual(result.brokenRefs, [], `broken ARIA references: ${result.brokenRefs.join(", ")}`);
      assert.equal(result.positiveTabindex, 0);
      assert.equal(result.imagesWithoutAlt, 0);
      return "one main landmark, status notice, no conversation-level live region, ARIA references resolve";
    });

    await runCheck("rich-shell-restored", "the full product shell keeps its rich controls, settings tabs and readable layout", async () => {
      const shell = await connection.evaluate(`(() => {
        const visible = (selector) => {
          const element = document.querySelector(selector);
          if (!(element instanceof HTMLElement)) return false;
          if (element.closest("[hidden]")) return false;
          const style = getComputedStyle(element);
          if (style.display === "none" || style.visibility === "hidden") return false;
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && element.getClientRects().length > 0;
        };
        const voice = document.querySelector("#voice-input")?.getBoundingClientRect();
        const controls = ["#attach", "#query", "#composer-choice-trigger", ".composer-choice", ".composer-toolbar", ".composer-hint", "#submit", "#voice-input"];
        const rail = Object.fromEntries(["#attach", "#voice-input", "#composer-choice-trigger", "#submit"].map((selector) => {
          const rect = document.querySelector(selector)?.getBoundingClientRect();
          return [selector, rect ? { width: rect.width, height: rect.height, cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 } : null];
        }));
        return {
          consumerShell: document.body.classList.contains("consumer-shell"),
          scheduleVisible: visible("#schedule-open"),
          workbenchVisible: visible("#workbench-open"),
          workbenchToggleVisible: visible("#workbench-dev-toggle"),
          mobileHidden: document.querySelector("#mobile-open") === null || !visible("#mobile-open"),
          mobileEntry: document.querySelector("#mobile-open") === null ? "absent" : document.querySelector("#mobile-open")?.hidden === true ? "hidden" : "visible",
          simpleSettingsEntry: document.querySelector("#settings-open-simple") === null ? "absent" : "present",
          controls: Object.fromEntries(controls.map((selector) => [selector, visible(selector)])),
          rail,
          oldSelects: document.querySelector("#composer-model") === null && document.querySelector("#composer-effort") === null,
          voiceWidth: Math.round(voice?.width ?? 0),
          voiceHeight: Math.round(voice?.height ?? 0),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);
      assert.equal(shell.consumerShell, false, "consumer-shell class must not be applied");
      assert.equal(shell.scheduleVisible, true, "schedule entry must stay visible");
      assert.equal(shell.workbenchVisible, true, "workbench entry must stay visible");
      assert.equal(shell.workbenchToggleVisible, true, "workbench topbar toggle must stay visible");
      assert.equal(shell.mobileHidden, true, "mobile connection must not be visible");
      assert.notEqual(shell.mobileEntry, "visible", "mobile entry must be absent or hidden");
      assert.equal(shell.simpleSettingsEntry, "absent", "simple settings entry must not exist");
      for (const [selector, isVisible] of Object.entries(shell.controls)) {
        assert.equal(isVisible, true, `${selector} should be visible in the rich shell`);
      }
      assert.equal(shell.oldSelects, true, "the old separate model/effort selects must be gone");
      for (const selector of ["#attach", "#voice-input", "#submit"]) {
        const box = shell.rail[selector];
        assert.ok(box && Math.abs(box.width - 36) <= 1 && Math.abs(box.height - 36) <= 1, `${selector} should share the 36px rail box, got ${JSON.stringify(box)}`);
      }
      const actionCenters = ["#attach", "#voice-input", "#composer-choice-trigger", "#submit"].map((selector) => shell.rail[selector]?.cy ?? Number.NaN);
      assert.ok(Math.max(...actionCenters) - Math.min(...actionCenters) <= 1.5, `composer rail controls are not centered on one line: ${JSON.stringify(shell.rail)}`);
      assert.ok(shell.overflow <= 1, `rich shell overflows by ${shell.overflow}px`);
      const names = await connection.evaluate(accessibleNamesExpression());
      assert.equal(names.count, 0, `rich shell unnamed controls: ${names.unnamed.join(", ")}`);
      const shot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-rich-shell.png", baseline);
      const image = decodePng(shot.buffer);
      assert.equal(image.width, 1440);
      assert.equal(image.height, 900);

      await connection.evaluate('window.openSettings(); window.selectSettingsSection("agents");');
      await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-agents")?.hidden === false', 5000);
      const settings = await connection.evaluate(`(() => {
        const visibleTab = (tab) => {
          if (tab.closest("[hidden]")) return false;
          const style = getComputedStyle(tab);
          const rect = tab.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        };
        return {
          simplePanel: document.querySelector("#settings-panel-simple") === null ? "absent" : "present",
          mobileTab: document.querySelector("#settings-tab-mobile") === null ? "absent" : "present",
          visibleTabs: [...document.querySelectorAll("[data-settings-section]")].filter(visibleTab).map((tab) => tab.dataset.settingsSection),
          localeInSituation: document.querySelector("#settings-panel-situation #config-locale") !== null,
          themeInSituation: document.querySelector("#settings-panel-situation #config-theme") !== null,
        };
      })()`);
      assert.equal(settings.simplePanel, "absent");
      assert.equal(settings.mobileTab, "absent");
      assert.deepEqual(settings.visibleTabs, ["models", "audit", "agents", "tools", "memory", "context", "safety", "situation"]);
      assert.equal(settings.localeInSituation, true, "language selector belongs to Situation settings");
      assert.equal(settings.themeInSituation, true, "theme selector belongs to Situation settings");
      await connection.evaluate("window.closeSettings()");
      await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
      return `rich shell restored: schedule/workbench entries visible, mobile hidden, ${Object.keys(shell.controls).length} composer controls in one aligned 36px rail (voice ${shell.voiceWidth}×${shell.voiceHeight}px), combined model/effort trigger, old selects absent, ${settings.visibleTabs.length} settings tabs, no simple panel or overflow; desktop-rich-shell.png (${shot.bytes} bytes)`;
    });

    await runCheck("chrome-selection-locked", "the whole shell including settings content cannot be selected; editable inputs stay selectable", async () => {
      const state = await connection.evaluate(`(() => {
        const style = (selector) => getComputedStyle(document.querySelector(selector)).userSelect;
        const sidebar = document.querySelector(".sidebar").getBoundingClientRect();
        return {
          sidebar: style(".sidebar"),
          newRequest: style("#new-session"),
          nav: style("#nav-settings"),
          topbar: style(".topbar"),
          conversation: style(".conversation"),
          conversationText: style("#conversation-inner"),
          settingsContent: style(".settings-content"),
          settingsHeading: style("#settings-panel-agents h2"),
          composer: style("#query"),
          box: { left: sidebar.left, top: sidebar.top, width: sidebar.width, height: sidebar.height },
        };
      })()`);
      assert.equal(state.sidebar, "none");
      assert.equal(state.newRequest, "none");
      assert.equal(state.nav, "none");
      assert.equal(state.topbar, "none");
      assert.equal(state.conversation, "none", "conversation chrome must not be drag-selectable");
      assert.equal(state.conversationText, "none", "conversation text must rely on copy buttons, not selection");
      assert.equal(state.settingsContent, "none", "settings content must not be selectable");
      assert.equal(state.settingsHeading, "none", "settings headings must not be selectable");
      assert.equal(state.composer, "text", "composer textarea must stay selectable and editable");

      await connection.evaluate('window.openSettings(); window.selectSettingsSection("agents");');
      await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-agents")?.hidden === false', 5000);
      const settingsBox = await connection.evaluate(`(() => {
        const panel = document.querySelector("#settings-panel-agents");
        const rect = panel.getBoundingClientRect();
        return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      })()`);
      const settingsStartX = settingsBox.left + 24;
      const settingsStartY = settingsBox.top + 18;
      const settingsEndX = settingsBox.left + Math.min(settingsBox.width - 24, 420);
      const settingsEndY = settingsBox.top + Math.min(settingsBox.height - 20, 220);
      await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: settingsStartX, y: settingsStartY });
      await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x: settingsStartX, y: settingsStartY, button: "left", clickCount: 1 });
      for (let step = 1; step <= 6; step += 1) {
        await connection.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: settingsStartX + (settingsEndX - settingsStartX) * step / 6,
          y: settingsStartY + (settingsEndY - settingsStartY) * step / 6,
          button: "left",
          buttons: 1,
        });
      }
      await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: settingsEndX, y: settingsEndY, button: "left", clickCount: 1 });
      const settingsSelected = await connection.evaluate(`window.getSelection()?.toString().trim() ?? ""`);
      await connection.evaluate(`window.getSelection()?.removeAllRanges()`);
      assert.equal(settingsSelected, "", `dragging settings content selected text: ${JSON.stringify(settingsSelected)}`);
      await connection.evaluate("window.closeSettings()");
      await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);

      const startX = state.box.left + state.box.width * 0.4;
      const startY = state.box.top + 40;
      const endX = state.box.left + state.box.width * 0.7;
      const endY = state.box.top + Math.min(state.box.height - 40, 520);
      await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: startX, y: startY });
      await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x: startX, y: startY, button: "left", clickCount: 1 });
      for (let step = 1; step <= 8; step += 1) {
        await connection.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: startX + (endX - startX) * step / 8,
          y: startY + (endY - startY) * step / 8,
          button: "left",
          buttons: 1,
        });
      }
      await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: endX, y: endY, button: "left", clickCount: 1 });
      const selected = await connection.evaluate(`window.getSelection()?.toString().trim() ?? ""`);
      await connection.evaluate(`window.getSelection()?.removeAllRanges()`);
      assert.equal(selected, "", `dragging the sidebar selected text: ${JSON.stringify(selected)}`);
      return "sidebar, topbar, conversation and settings content resolve user-select:none; dragging settings or sidebar produces no selection; composer textarea stays user-select:text";
    });

    await runCheck("conversation-outcome-first", "a cancelled turn pauses quietly and completed internal work stays out of the conversation", async () => {
      const previous = await connection.evaluate(`({
        selectedId: state.selectedId,
        composingNew: state.composingNew,
        newConversationId: state.newConversationId,
      })`);
      try {
        await connection.evaluate(`(() => {
          const now = new Date().toISOString();
          renderSession({
            id: "conversation-outcome-first-browser-check",
            title: "修复标题过长的问题",
            kind: "conversation",
            status: "completed",
            updatedAt: now,
            messages: [{
              id: "work-browser-check",
              role: "clone",
              text: "任务「修复标题过长的问题」已完成。",
              occurredAt: now,
              workStatus: "completed",
            }],
            turns: [{
              id: "turn-cancelled-browser-check",
              kind: "turn",
              input: "修复标题过长的问题",
              status: "interrupted",
              startedAt: now,
              journaled: true,
              compactions: [],
              toolCalls: [],
              spawnedRuns: [],
              priorTurns: 0,
              priorTurnsOmitted: 0,
              error: "The turn was cancelled.",
              errorSummary: "Worker 执行失败。",
              errorGuidance: "查看下方“本地执行轨迹”中的原始错误和最后一次动作。",
            }],
            subagents: [{
              id: "agent-browser-check",
              runId: "run-browser-check",
              agentId: "worker",
              role: "maker",
              providerId: "native",
              title: "完成本地交付",
              status: "completed",
              summary: "## 实际改动\\n\\n执行了单元测试和构建检查，详见 /Users/qihoo/study/clone-ai。",
              evidence: [{ kind: "artifact", summary: "wrote app.js", locator: "apps/desktop/ui/app.js" }],
              updatedAt: now,
            }],
            deliverables: [{ id: "doc-browser-check", kind: "document", path: "reports/final.docx", title: "修复标题过长的问题", exists: true }],
            recalledMemories: [{ summary: "只供审计的召回记忆", matchedTerms: ["标题"], score: 0.9 }],
            plan: { summary: "内部执行计划", steps: [{ id: "step-1", title: "整理文档", risk: "read_only", delegated: false }] },
            evidenceCount: 1,
            evidence: [{ id: "ev-browser-check", kind: "artifact", locator: "reports/final.docx", summary: "write_file wrote reports/final.docx", createdAt: now }],
            verification: {
              runId: "run-browser-check",
              passed: true,
              needsReview: false,
              reviewedBy: "owner",
              summary: "核验已通过。",
              unverifiedCriteria: [],
              checkedEvidenceIds: ["ev-browser-check"],
              createdAt: now,
            },
            approvals: [],
            reviews: [],
            activity: [{ sequence: 1, label: "记录证据", detail: "write_file", occurredAt: now }],
            trace: [{ sequence: 1, type: "run.created", label: "创建任务运行", detail: "1 个步骤", occurredAt: now }],
          });
        })()`);
        await waitFor(connection, 'document.querySelector(".log-paused") !== null', 4000);
        const result = await connection.evaluate(`(() => {
          const bodyText = document.body.textContent ?? "";
          return {
            pauseText: document.querySelector(".log-paused")?.textContent ?? "",
            pauseCount: document.querySelectorAll(".log-paused").length,
            errorCards: document.querySelectorAll(".log-error, .response-error").length,
            outcomeCards: document.querySelectorAll(".outcome-result").length,
            outcomeText: document.querySelector(".outcome-cards")?.textContent ?? "",
            rawErrorVisible: bodyText.includes("The turn was cancelled.") || bodyText.includes("原始错误"),
            workerDetailVisible: bodyText.includes("Agent 协作") || bodyText.includes("完成本地交付") || bodyText.includes("已提交可验证证据") || bodyText.includes("实际改动"),
            workRows: document.querySelectorAll(".log-entry--work").length,
            activityCards: document.querySelectorAll("#conversation-inner .activity-card").length,
            processVisible: ["任务更新", "执行计划", "本次任务使用的 Memory", "证据与产物", "核验结果", "本地执行轨迹", "记录证据", "内部执行计划", "只供审计的召回记忆"].filter((text) => bodyText.includes(text)),
          };
        })()`);
        assert.equal(result.pauseCount, 1, "the cancelled turn shows one calm pause notice");
        assert.match(result.pauseText, /直接说“继续”/, "the pause notice explains the simple continuation");
        assert.equal(result.errorCards, 0, "cancellation must not render an error card");
        assert.equal(result.rawErrorVisible, false, "the raw cancellation text stays out of the conversation");
        assert.equal(result.workerDetailVisible, false, "completed worker titles, claims and summaries stay out of the conversation");
        assert.equal(result.workRows, 0, "work updates must stay out of the conversation");
        assert.equal(result.activityCards, 0, "tool, plan, evidence, verification and trace cards must stay out of the conversation");
        assert.deepEqual(result.processVisible, [], "no tool activity labels or details may appear in the conversation");
        assert.equal(result.outcomeCards, 1, "the final deliverable remains clickable");
        assert.match(result.outcomeText, /修复标题过长的问题/);
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "conversation-outcome-first.png", baseline);
        return `cancelled turn paused without error chrome, completed worker details absent, final result card present; conversation-outcome-first.png (${shot.bytes} bytes)`;
      } finally {
        if (typeof previous.selectedId === "string" && previous.selectedId.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previous.selectedId)}, { quiet: true })`).catch(() => undefined);
          await waitFor(connection, `state.currentSession?.id === ${JSON.stringify(previous.selectedId)}`, 4000).catch(() => undefined);
        } else {
          await connection.evaluate(`(() => {
            state.selectedId = null;
            state.composingNew = ${JSON.stringify(previous.composingNew)};
            state.newConversationId = ${JSON.stringify(previous.newConversationId)};
            renderSession(null);
          })()`).catch(() => undefined);
        }
      }
    });

    await runCheck("conversation-live-activity-readable", "a running turn loaded from the dashboard shows only elapsed progress, never tool activity", async () => {
      const previous = await connection.evaluate(`({
        selectedId: state.selectedId,
        composingNew: state.composingNew,
        newConversationId: state.newConversationId,
      })`);
      try {
        await connection.evaluate(`(() => {
          const now = new Date().toISOString();
          renderSession({
            id: "conversation-live-activity-browser-check",
            title: "验证登录环境",
            kind: "conversation",
            status: "running",
            updatedAt: now,
            messages: [],
            turns: [{
              id: "turn-live-activity-browser-check",
              kind: "turn",
              input: "验证登录环境",
              status: "started",
              startedAt: new Date(Date.now() - 65000).toISOString(),
              journaled: true,
              compactions: [],
              toolCalls: [{
                toolCallId: "call-ask",
                name: "ask_owner",
                inputSummary: JSON.stringify({
                  allowOther: true,
                  choices: [{ label: "账号密码（点 Other 填写）", description: "在输入框里写下账号和密码，我用它在页面上登录" }],
                  question: "能否把该环境可用的登录账号和密码告诉我？",
                }),
                isError: false,
              }],
              spawnedRuns: [],
              priorTurns: 0,
              priorTurnsOmitted: 0,
            }],
            subagents: [],
            deliverables: [],
            recalledMemories: [],
            evidenceCount: 0,
            evidence: [],
            approvals: [],
            reviews: [],
            activity: [],
            trace: [],
          });
        })()`);
        await waitFor(connection, 'document.querySelector(".log-live") !== null', 4000);
        const result = await connection.evaluate(`(() => {
          const live = document.querySelector(".log-live");
          return {
            liveText: live?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
            hasStep: document.querySelector(".log-live-step") !== null,
            hasTimeline: document.querySelector("[data-tool-timeline]") !== null,
            factsText: document.querySelector(".log-live-facts")?.textContent?.trim() ?? "",
          };
        })()`);
        assert.equal(result.hasStep, false, "the live line must not render tool activity text");
        assert.equal(result.hasTimeline, false, "the live card must not mount a tool timeline");
        assert.match(result.factsText, /已运行 1 分 5 秒/, "the elapsed time remains visible");
        assert.doesNotMatch(result.liveText, /次工具调用|工具调用|ask_owner|allowOther|choices|question|\{|\}/, "tool details must not appear in the running-turn line");
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "conversation-live-activity-readable.png", baseline);
        return `dashboard-rendered running turn shows only elapsed progress without tool activity; conversation-live-activity-readable.png (${shot.bytes} bytes)`;
      } finally {
        if (typeof previous.selectedId === "string" && previous.selectedId.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previous.selectedId)}, { quiet: true })`).catch(() => undefined);
          await waitFor(connection, `state.currentSession?.id === ${JSON.stringify(previous.selectedId)}`, 4000).catch(() => undefined);
        } else {
          await connection.evaluate(`(() => {
            state.selectedId = null;
            state.composingNew = ${JSON.stringify(previous.composingNew)};
            state.newConversationId = ${JSON.stringify(previous.newConversationId)};
            renderSession(null);
          })()`).catch(() => undefined);
        }
      }
    });

    await runCheck("conversation-copy-buttons", "conversation query and reply copy buttons copy raw text with markdown", async () => {
      const previous = await connection.evaluate(`({
        selectedId: state.selectedId,
        composingNew: state.composingNew,
        newConversationId: state.newConversationId,
      })`);
      try {
        await connection.evaluate('selectSession("main-agent-conversation", { quiet: true })');
        await waitFor(connection, 'state.currentSession?.id === "main-agent-conversation" && document.querySelector(".log-reply") !== null', 5000);
        await connection.evaluate(`(() => {
          window.__copiedText = [];
          window.__originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard") ?? null;
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => { window.__copiedText.push(String(text)); } },
          });
        })()`);
        const buttons = await connection.evaluate(`({
          query: document.querySelectorAll('[data-copy-turn][data-copy-role="query"]').length,
          reply: document.querySelectorAll('[data-copy-turn][data-copy-role="reply"]').length,
        })`);
        assert.ok(buttons.query >= 1, "the conversation must show a copy button on the owner request");
        assert.ok(buttons.reply >= 1, "the conversation must show a copy button on the assistant reply");
        await connection.evaluate(`document.querySelector('[data-copy-turn][data-copy-role="query"]').click()`);
        await waitFor(connection, 'window.__copiedText?.length === 1', 2000);
        await connection.evaluate(`document.querySelector('[data-copy-turn][data-copy-role="reply"]').click()`);
        await waitFor(connection, 'window.__copiedText?.length === 2', 2000);
        const copied = await connection.evaluate(`({
          values: window.__copiedText,
          queryLabel: document.querySelector('[data-copy-turn][data-copy-role="query"]')?.textContent ?? "",
          replyLabel: document.querySelector('[data-copy-turn][data-copy-role="reply"]')?.textContent ?? "",
        })`);
        assert.equal(copied.values[0], "巡检浏览器导航", "query copy must strip the attachment manifest and copy the typed text");
        assert.equal(copied.values[1], "## 巡检结论\n\n已完成跨视图导航准备。", "reply copy must preserve raw Markdown instead of rendered textContent");
        assert.equal(copied.queryLabel, "已复制");
        assert.equal(copied.replyLabel, "已复制");
        return "request and reply copy buttons copy raw text (markdown preserved) and briefly show 已复制";
      } finally {
        await connection.evaluate(`(() => {
          if (window.__originalClipboardDescriptor) Object.defineProperty(navigator, "clipboard", window.__originalClipboardDescriptor);
          else delete navigator.clipboard;
          window.__originalClipboardDescriptor = null;
        })()`).catch(() => undefined);
        if (typeof previous.selectedId === "string" && previous.selectedId.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previous.selectedId)}, { quiet: true })`).catch(() => undefined);
          await waitFor(connection, `state.currentSession?.id === ${JSON.stringify(previous.selectedId)}`, 4000).catch(() => undefined);
        } else {
          await connection.evaluate(`(() => {
            state.selectedId = null;
            state.composingNew = ${JSON.stringify(previous.composingNew)};
            state.newConversationId = ${JSON.stringify(previous.newConversationId)};
            renderSession(null);
          })()`).catch(() => undefined);
        }
      }
    });

    await runCheck("code-block-copy-icon", "fenced code copy is a quiet icon button with check feedback", async () => {
      const previous = await connection.evaluate(`({
        selectedId: state.selectedId,
        composingNew: state.composingNew,
        newConversationId: state.newConversationId,
      })`);
      try {
        await connection.evaluate('selectSession("main-agent-conversation", { quiet: true })');
        await waitFor(connection, 'state.currentSession?.id === "main-agent-conversation" && document.querySelector("#conversation-inner .log-reply") !== null', 5000);
        await connection.evaluate(`(() => {
          const reply = document.querySelector("#conversation-inner .log-reply");
          window.__codeCopyOriginalHtml = reply.innerHTML;
          reply.innerHTML = window.cloneMarkdownForPreview(${JSON.stringify("```sh\necho ready\n```")});
          window.__copiedText = [];
          window.__originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard") ?? null;
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => { window.__copiedText.push(String(text)); } },
          });
        })()`);
        // The pointer may still rest where the previous check clicked a copy
        // button. Scrolling the code block under it would apply `:hover` and
        // reveal the control before its hidden state is measured, so park the
        // pointer in a neutral corner first.
        // 上一步点击复制按钮后指针可能仍停在原处；把代码块滚到它下面会触发 :hover，
        // 在测量隐藏态之前就显示控件。先把指针停到中性角落。
        await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        await sleep(40);
        const before = await connection.evaluate(`(() => {
          const button = document.querySelector(".md-copy");
          const code = document.querySelector(".md-code");
          button.scrollIntoView({ block: "center", inline: "center" });
          const style = getComputedStyle(button);
          const codeStyle = getComputedStyle(code);
          const rect = button.getBoundingClientRect();
          return {
            opacity: style.opacity,
            pointerEvents: style.pointerEvents,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            borderWidth: style.borderTopWidth,
            iconCount: button.querySelectorAll("svg").length,
            text: button.textContent.trim(),
            label: button.getAttribute("aria-label"),
            title: button.getAttribute("title"),
            paddingRight: parseFloat(codeStyle.paddingRight),
            status: button.parentElement?.querySelector(".md-copy-status")?.textContent ?? "",
          };
        })()`);
        assert.equal(before.opacity, "0", "the copy control should start hidden");
        assert.equal(before.pointerEvents, "none", "the hidden control should not intercept code clicks");
        assert.equal(before.width, 28);
        assert.equal(before.height, 28);
        assert.equal(before.borderWidth, "0px");
        assert.equal(before.iconCount, 1);
        assert.equal(before.text, "", "the control should be icon-only");
        assert.equal(before.label, "复制代码");
        assert.equal(before.title, "复制代码");
        assert.ok(before.paddingRight >= 44, `code must reserve a right gutter, got ${before.paddingRight}`);
        assert.equal(before.status, "");

        const point = await connection.evaluate(`(() => {
          const rect = document.querySelector(".md-code").getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`);
        await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
        await waitFor(connection, 'parseFloat(getComputedStyle(document.querySelector(".md-copy")).opacity) > 0.99', 2000);
        await captureScreenshot(connection, outputDirectory, screenshots, "code-copy-hover.png");
        await clickSelector(connection, ".md-copy");
        await waitFor(connection, "window.__copiedText?.length === 1", 2000);
        const success = await connection.evaluate(`(() => {
          const button = document.querySelector(".md-copy");
          return {
            copiedText: window.__copiedText[0],
            copied: button?.dataset.copied ?? "",
            label: button?.getAttribute("aria-label") ?? "",
            title: button?.getAttribute("title") ?? "",
            status: button?.parentElement?.querySelector(".md-copy-status")?.textContent ?? "",
            checkPath: button?.querySelector("path")?.getAttribute("d") ?? "",
          };
        })()`);
        assert.equal(success.copiedText, "echo ready");
        assert.equal(success.copied, "true");
        assert.equal(success.label, "已复制");
        assert.equal(success.title, "已复制");
        assert.equal(success.status, "已复制");
        assert.equal(success.checkPath, "M20 6 9 17l-5-5");

        await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 4, y: 4 });
        await sleep(1700);
        await waitFor(connection, 'document.querySelector(".md-copy")?.getAttribute("aria-label") === "复制代码"', 2000);
        const restored = await connection.evaluate(`(() => {
          const button = document.querySelector(".md-copy");
          return {
            copied: button?.dataset.copied ?? "",
            label: button?.getAttribute("aria-label") ?? "",
            status: button?.parentElement?.querySelector(".md-copy-status")?.textContent ?? "",
            copyPath: button?.querySelector("path")?.getAttribute("d") ?? "",
          };
        })()`);
        assert.equal(restored.copied, "");
        assert.equal(restored.label, "复制代码");
        assert.equal(restored.status, "");
        assert.match(restored.copyPath, /^M5 15H4a2 2 0 0 1-2-2V4/);
        return "icon-only copy hides until hover, reserves 44px, switches to a check, and restores after 1.5s";
      } finally {
        await connection.evaluate(`(() => {
          if (window.__codeCopyOriginalHtml !== undefined) {
            const reply = document.querySelector("#conversation-inner .log-reply");
            if (reply) reply.innerHTML = window.__codeCopyOriginalHtml;
            delete window.__codeCopyOriginalHtml;
          }
          if (window.__originalClipboardDescriptor) Object.defineProperty(navigator, "clipboard", window.__originalClipboardDescriptor);
          else delete navigator.clipboard;
          window.__originalClipboardDescriptor = null;
        })()`).catch(() => undefined);
        if (typeof previous.selectedId === "string" && previous.selectedId.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previous.selectedId)}, { quiet: true })`).catch(() => undefined);
          await waitFor(connection, `state.currentSession?.id === ${JSON.stringify(previous.selectedId)}`, 4000).catch(() => undefined);
        } else {
          await connection.evaluate(`(() => {
            state.selectedId = null;
            state.composingNew = ${JSON.stringify(previous.composingNew)};
            state.newConversationId = ${JSON.stringify(previous.newConversationId)};
            renderSession(null);
          })()`).catch(() => undefined);
        }
      }
    });

    await runCheck("voice-button-autosend", "one tap starts listening, partial text fills the composer and the final transcript submits once", async () => {
      await focusComposer(connection);
      await connection.evaluate(`(() => {
        window.__submitted = 0;
        window.__voiceBridge.starts = 0;
        window.__originalRequestSubmit = HTMLFormElement.prototype.requestSubmit;
        HTMLFormElement.prototype.requestSubmit = function () { window.__submitted += 1; };
      })()`);
      try {
        await clickSelector(connection, "#voice-input");
        await waitFor(connection, 'document.querySelector("#voice-input")?.classList.contains("is-listening") === true', 3000);
        const listening = await connection.evaluate(`(() => {
          const button = document.querySelector("#voice-input");
          const rect = button?.getBoundingClientRect();
          return {
            width: Math.round(rect?.width ?? 0),
            height: Math.round(rect?.height ?? 0),
            pressed: button?.getAttribute("aria-pressed") ?? "",
            starts: window.__voiceBridge.starts,
            stops: window.__voiceBridge.stops,
            locale: window.__voiceBridge.locale,
          };
        })()`);
        assert.ok(listening.width >= 36 && listening.height >= 36, `voice button should share the 36px desktop rail box, got ${listening.width}×${listening.height}`);
        assert.equal(listening.pressed, "true");
        assert.equal(listening.starts, 1);
        assert.equal(listening.stops, 0);
        assert.ok(listening.locale.length > 0, "the native bridge should receive a locale");
        await connection.evaluate('window.__emitVoice({ type: "partial", text: "帮我写一段生日祝福" })');
        assert.equal(await connection.evaluate('document.querySelector("#query").value'), "帮我写一段生日祝福");
        await connection.evaluate('window.__emitVoice({ type: "final", text: "帮我写一段生日祝福" })');
        await waitFor(connection, 'document.querySelector("#voice-input")?.classList.contains("is-listening") === false', 3000);
        const finalState = await connection.evaluate(`({
          submitted: window.__submitted,
          pressed: document.querySelector("#voice-input")?.getAttribute("aria-pressed") ?? "",
          value: document.querySelector("#query").value,
        })`);
        assert.equal(finalState.submitted, 1, "empty-draft final should auto-submit exactly once");
        assert.equal(finalState.pressed, "false");
        assert.equal(finalState.value, "帮我写一段生日祝福");
        await connection.evaluate('window.__emitVoice({ type: "final", text: "帮我写一段生日祝福" })');
        assert.equal(await connection.evaluate("window.__submitted"), 1, "duplicate final events must not submit twice");
        return `voice ${listening.width}×${listening.height}px starts listening once, partial fills the composer, final auto-submits once and duplicate final is ignored`;
      } finally {
        await connection.evaluate(`(() => {
          if (window.__originalRequestSubmit) HTMLFormElement.prototype.requestSubmit = window.__originalRequestSubmit;
          window.__originalRequestSubmit = null;
          window.__emitVoice?.({ type: "state", state: "idle" });
          const notice = document.querySelector("#notice");
          if (notice) { clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; }
        })()`).catch(() => undefined);
        await focusComposer(connection).catch(() => undefined);
        await sleep(120);
      }
    });

    await runCheck("composer-picker-column", "model and effort share one trigger and open as a single column above the composer", async () => {
      try {
        await focusComposer(connection);
        await clickSelector(connection, "#composer-choice-trigger");
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === false && document.querySelector("#composer-choice-trigger")?.getAttribute("aria-expanded") === "true"', 3000);
        const picker = await connection.evaluate(`(() => {
          const trigger = document.querySelector("#composer-choice-trigger");
          const menu = document.querySelector("#composer-choice-menu");
          const modelSection = document.querySelector("#composer-choice-models")?.closest(".composer-choice-section");
          const effortSection = document.querySelector("#composer-choice-efforts")?.closest(".composer-choice-section");
          const triggerRect = trigger.getBoundingClientRect();
          const menuRect = menu.getBoundingClientRect();
          const modelRect = modelSection.getBoundingClientRect();
          const effortRect = effortSection.getBoundingClientRect();
          const triggerText = (trigger?.textContent || "").replace(/\\s+/g, " ").trim();
          const menuText = (menu?.textContent || "").replace(/\\s+/g, " ").trim();
          return {
            menuAboveTrigger: menuRect.bottom <= triggerRect.top + 1,
            sameColumn: Math.abs(menuRect.width - modelRect.width) <= 24 && Math.abs(modelRect.left - effortRect.left) <= 1 && effortRect.top >= modelRect.bottom - 1,
            menuWidth: Math.round(menuRect.width),
            modelCount: document.querySelectorAll("#composer-choice-models .composer-choice-item").length,
            effortCount: document.querySelectorAll("#composer-choice-efforts .composer-choice-item").length,
            emptyModelItems: document.querySelectorAll('[data-composer-choice-model=""]').length,
            emptyEffortItems: document.querySelectorAll('[data-composer-choice-effort=""]').length,
            defaultWording: /默认模型|使用模型默认/.test(triggerText + " " + menuText),
            triggerText,
            insideViewport: menuRect.left >= 0 && menuRect.right <= window.innerWidth && menuRect.top >= 0 && menuRect.bottom <= window.innerHeight,
            activeIsItem: document.activeElement?.classList.contains("composer-choice-item") === true,
            sections: [...menu.querySelectorAll(".composer-choice-heading")].map((heading) => heading.textContent.trim()),
          };
        })()`);
        assert.equal(picker.menuAboveTrigger, true, "the picker column should open above the composer trigger");
        assert.equal(picker.sameColumn, true, "model and effort sections must stack in one column");
        assert.equal(picker.insideViewport, true, "the picker column must stay inside the viewport");
        assert.equal(picker.activeIsItem, true, "opening the picker should focus the selected item");
        assert.equal(picker.emptyModelItems, 0, "the model section must not render an empty-value default row");
        assert.equal(picker.emptyEffortItems, 0, "the effort section must not render an empty-value default row");
        assert.equal(picker.defaultWording, false, `the picker must not show default wording: ${picker.triggerText}`);
        const expectedModels = await connection.evaluate("typeof selectableModels === 'function' ? selectableModels().length : 0");
        const expectedEfforts = await connection.evaluate("(() => { const c = effectiveComposerChoice(readTurnChoice(activeConversationId())); return declaredReasoningLevelsFor(c.model).length; })()");
        assert.ok(picker.modelCount >= expectedModels, `the model section should render every selectable model, got ${picker.modelCount} for ${expectedModels} selectable`);
        assert.ok(expectedEfforts > 0, "the gateway should declare effort levels for the current model");
        assert.equal(picker.effortCount, expectedEfforts, `the effort section must render exactly the gateway-declared levels, got ${picker.effortCount} for ${expectedEfforts} declared`);
        assert.deepEqual(picker.sections, ["模型", "推理强度"]);
        assert.ok(picker.menuWidth >= 240 && picker.menuWidth <= 300, `picker column width ${picker.menuWidth} should stay compact`);
        const pickerShot = await captureScreenshot(connection, outputDirectory, screenshots, "composer-choice-open.png", baseline);
        await clickSelector(connection, '[data-composer-choice-effort="max"]');
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === true && document.querySelector("#composer-choice-effort-label")?.textContent === "最高"', 3000);
        const selected = await connection.evaluate(`({
          expanded: document.querySelector("#composer-choice-trigger")?.getAttribute("aria-expanded") ?? "",
          model: document.querySelector("#composer-choice-model-label")?.textContent ?? "",
          effort: document.querySelector("#composer-choice-effort-label")?.textContent ?? "",
          focused: document.activeElement?.id ?? "",
        })`);
        assert.equal(selected.expanded, "false");
        assert.equal(selected.effort, "最高");
        assert.equal(selected.focused, "composer-choice-trigger");
        await clickSelector(connection, "#composer-choice-trigger");
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === false', 3000);
        const checkedAfterMax = await connection.evaluate('document.querySelector(\'[data-composer-choice-effort="max"]\')?.getAttribute("aria-checked") ?? ""');
        assert.equal(checkedAfterMax, "true", "the saved concrete effort must be checked when the picker reopens");
        await clickSelector(connection, '[data-composer-choice-effort="low"]');
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === true && document.querySelector("#composer-choice-effort-label")?.textContent === "低"', 3000);
        const persisted = await connection.evaluate(`(() => {
          renderComposerChoice();
          const stored = readTurnChoice(activeConversationId());
          return {
            effortLabel: document.querySelector("#composer-choice-effort-label")?.textContent ?? "",
            storedEffort: stored.effort ?? "",
            checkedLow: document.querySelector('#composer-choice-efforts [data-composer-choice-effort="low"]')?.getAttribute("aria-checked") ?? "",
            defaultWording: /默认模型|使用模型默认/.test(document.querySelector("#composer-choice-trigger")?.textContent || ""),
          };
        })()`);
        assert.equal(persisted.effortLabel, "低", "the trigger must keep the chosen concrete effort after re-render");
        assert.equal(persisted.storedEffort, "low", "the chosen concrete effort must persist for the conversation");
        assert.equal(persisted.checkedLow, "true", "the persisted concrete effort stays checked");
        assert.equal(persisted.defaultWording, false);
        await clickSelector(connection, "#composer-choice-trigger");
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === false', 3000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === true && document.activeElement?.id === "composer-choice-trigger"', 3000);
        return `combined column ${picker.menuWidth}px: ${picker.modelCount} model row(s), ${picker.effortCount} effort rows, no empty default rows or default wording, stacked in order, selects and persists concrete effort and closes on Escape; composer-choice-open.png (${pickerShot.bytes} bytes)`;
      } finally {
        await connection.evaluate("window.closeComposerChoice?.({ focus: false }); window.setComposerChoiceOpen?.(false, { focus: false });").catch(() => undefined);
        await connection.evaluate("try { writeTurnChoice(activeConversationId(), { model: '', effort: '' }); renderComposerChoice(); } catch {}").catch(() => undefined);
        await focusComposer(connection).catch(() => undefined);
        await sleep(80);
      }
    });

    await runCheck("composer-running-followup", "one action button switches between stop and send while a turn runs and queues follow-ups instead of stopping the turn", async () => {
      let conversationId = "";
      try {
        await connection.evaluate('window.__previousSelectedForComposerTest = state.selectedId ?? null');
        conversationId = await connection.evaluate(`(() => {
          const active = typeof activeConversationId === "function" ? activeConversationId() : "";
          if (active) return active;
          const sessions = state.dashboard?.sessions || [];
          const conversation = sessions.find((session) => session.kind === "conversation");
          return conversation?.id || "";
        })()`);
        assert.ok(conversationId.length > 0, "the fixture must expose a conversation for the running-turn check");
        await connection.evaluate(`selectSession(${JSON.stringify(conversationId)}, { quiet: true })`);
        await waitFor(connection, `activeConversationId() === ${JSON.stringify(conversationId)}`, 5000);
        await connection.evaluate(`(() => {
          window.__composerTest = { queueCalls: [], streamController: null, dashboardCalls: 0, originalFetch: window.fetch };
          window.fetch = async function(url, options = {}) {
            const target = String(url);
            if (target.includes("/api/dashboard")) window.__composerTest.dashboardCalls += 1;
            if (target.includes("/api/main-agent/queue")) {
              const body = JSON.parse(String(options.body || "{}"));
              window.__composerTest.queueCalls.push({ text: body.text, conversationId: body.conversationId });
              return new Response(JSON.stringify({
                queued: true,
                id: "queued-" + window.__composerTest.queueCalls.length,
                conversationId: body.conversationId,
                at: new Date().toISOString(),
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (target.includes("/api/main-agent/stream")) {
              return new Response(new ReadableStream({
                start(controller) { window.__composerTest.streamController = controller; },
              }), { status: 200, headers: { "content-type": "text/event-stream" } });
            }
            return window.__composerTest.originalFetch.call(this, url, options);
          };
        })()`);
        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "先让任务跑起来" });
        await waitFor(connection, 'document.querySelector("#submit")?.disabled === false', 3000);
        await clickSelector(connection, "#submit");
        await waitFor(connection, 'state.streams.size > 0 && document.querySelector("#submit")?.dataset.action === "stop" && document.querySelector("#query")?.value === ""', 5000);
        const runningState = await connection.evaluate(`(() => {
          const voice = document.querySelector("#voice-input");
          const submit = document.querySelector("#submit");
          return {
            voiceDisabled: voice?.disabled === true,
            submitHidden: submit?.hidden === true,
            submitDisabled: submit?.disabled === true,
            action: submit?.dataset.action ?? "",
            type: submit?.type ?? "",
            stopClass: submit?.classList.contains("stop") === true,
            sendClass: submit?.classList.contains("send") === true,
            ariaLabel: submit?.getAttribute("aria-label") ?? "",
            stopButtonExists: document.querySelector("#stop-turn") !== null,
            hint: document.querySelector(".composer-hint")?.textContent ?? "",
            focusInsideComposer: Boolean(document.activeElement?.closest?.(".composer")),
          };
        })()`);
        assert.equal(runningState.voiceDisabled, false, "voice must not be disabled while a turn is running");
        assert.equal(runningState.submitHidden, false, "the single action button must stay visible while a turn is running");
        assert.equal(runningState.stopButtonExists, false, "there must be no separate stop button beside the action button");
        assert.equal(runningState.action, "stop", "the single action button becomes stop while running with an empty draft");
        assert.equal(runningState.type, "button", "stop mode must not submit the form");
        assert.equal(runningState.stopClass, true);
        assert.equal(runningState.sendClass, false);
        assert.equal(runningState.submitDisabled, false, "stop must stay clickable while running");
        assert.match(runningState.ariaLabel, /停止/);
        assert.match(runningState.hint, /立即补充/, "the hint should explain that Enter adds guidance for the next step");
        const runningShot = await captureScreenshot(connection, outputDirectory, screenshots, "composer-running-stop.png", baseline);
        const dashboardCallsBefore = await connection.evaluate("window.__composerTest.dashboardCalls");
        await waitFor(connection, `window.__composerTest.dashboardCalls > ${dashboardCallsBefore}`, 5000);
        const liveSidebarRefresh = await connection.evaluate(`(() => {
          const liveCard = document.querySelector(".log-entry--live");
          const liveQuery = liveCard?.previousElementSibling?.classList.contains("turn-query")
            ? liveCard.previousElementSibling
            : null;
          return {
          liveCardStillPresent: liveCard !== null,
          liveTurnText: liveQuery?.querySelector(".turn-query-text")?.textContent ?? "",
          streamStillActive: state.streams.size > 0,
          stopStillVisible: document.querySelector("#submit")?.dataset.action === "stop",
          };
        })()`);
        assert.equal(liveSidebarRefresh.liveCardStillPresent, true, "dashboard refresh must not wipe the live response card");
        assert.equal(liveSidebarRefresh.liveTurnText, "先让任务跑起来");
        assert.equal(liveSidebarRefresh.streamStillActive, true, "the running stream must stay registered");
        assert.equal(liveSidebarRefresh.stopStillVisible, true, "stop must stay visible after a background sidebar refresh");

        await connection.evaluate(`(() => {
          const input = document.querySelector("#query");
          input.value = "补充一句文字";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await waitFor(connection, 'document.querySelector("#submit")?.dataset.action === "send" && document.querySelector("#submit")?.disabled === false', 3000);
        const typedDraftState = await connection.evaluate(`({
          action: document.querySelector("#submit")?.dataset.action ?? "",
          type: document.querySelector("#submit")?.type ?? "",
          sendClass: document.querySelector("#submit")?.classList.contains("send") === true,
          ariaLabel: document.querySelector("#submit")?.getAttribute("aria-label") ?? "",
        })`);
        assert.equal(typedDraftState.action, "send", "typing while running turns the single button back into send");
        assert.equal(typedDraftState.type, "submit");
        assert.equal(typedDraftState.sendClass, true);
        assert.match(typedDraftState.ariaLabel, /发送/);
        await clickSelector(connection, "#submit");
        await waitFor(connection, 'window.__composerTest.queueCalls.length === 1 && document.querySelector("#query")?.value === ""', 4000);
        const typedQueue = await connection.evaluate(`({
          calls: window.__composerTest.queueCalls.slice(),
          action: document.querySelector("#submit")?.dataset.action ?? "",
          voiceDisabled: document.querySelector("#voice-input")?.disabled === true,
        })`);
        assert.deepEqual(typedQueue.calls, [{ text: "补充一句文字", conversationId }]);
        assert.equal(typedQueue.action, "stop", "queueing typed guidance restores the stop button without stopping the turn");
        assert.equal(typedQueue.voiceDisabled, false, "voice stays usable after a queued note");

        await clickSelector(connection, "#voice-input");
        await waitFor(connection, 'document.querySelector("#voice-input")?.classList.contains("is-listening") === true', 3000);
        await connection.evaluate('window.__emitVoice({ type: "partial", text: "语音补充" })');
        assert.equal(await connection.evaluate('document.querySelector("#query").value'), "语音补充");
        await connection.evaluate('window.__emitVoice({ type: "final", text: "语音补充" })');
        await waitFor(connection, 'window.__composerTest.queueCalls.length === 2 && document.querySelector("#query")?.value === ""', 4000);
        const voiceQueue = await connection.evaluate(`({
          calls: window.__composerTest.queueCalls.slice(),
          action: document.querySelector("#submit")?.dataset.action ?? "",
          listening: document.querySelector("#voice-input")?.classList.contains("is-listening") === true,
        })`);
        assert.deepEqual(voiceQueue.calls[1], { text: "语音补充", conversationId });
        assert.equal(voiceQueue.action, "stop", "spoken guidance queues without stopping the running turn");
        assert.equal(voiceQueue.listening, false);

        await connection.evaluate(`(() => {
          const controller = window.__composerTest.streamController;
          controller.enqueue(new TextEncoder().encode('event: done\\ndata: {"reply":"运行中的补充已处理","newRuns":[],"stopped":false}\\n\\n'));
          controller.close();
        })()`);
        await waitFor(connection, 'state.streams.size === 0 && document.querySelector("#submit")?.dataset.action === "send" && document.querySelector("#submit")?.hidden === false', 6000);
        const idleAfterDone = await connection.evaluate(`({
          action: document.querySelector("#submit")?.dataset.action ?? "",
          type: document.querySelector("#submit")?.type ?? "",
          disabled: document.querySelector("#submit")?.disabled === true,
        })`);
        assert.equal(idleAfterDone.action, "send");
        assert.equal(idleAfterDone.type, "submit");
        assert.equal(idleAfterDone.disabled, false);
        return `running turn: one action button switches send→stop→send (and back to stop after each queued follow-up), voice stays enabled, typed and spoken follow-ups each queue once, and the button returns to send after done; composer-running-stop.png (${runningShot.bytes} bytes)`;
      } finally {
        await connection.evaluate(`(() => {
          try {
            const controller = window.__composerTest?.streamController;
            if (controller) {
              controller.enqueue(new TextEncoder().encode('event: done\\ndata: {"reply":"cleanup","newRuns":[],"stopped":false}\\n\\n'));
              controller.close();
            }
          } catch {}
          if (window.__composerTest?.originalFetch) window.fetch = window.__composerTest.originalFetch;
          window.__composerTest = null;
          window.__emitVoice?.({ type: "state", state: "idle" });
          const notice = document.querySelector("#notice");
          if (notice) { clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; }
        })()`).catch(() => undefined);
        await waitFor(connection, 'state.streams.size === 0 && document.querySelector("#submit")?.dataset.action === "send"', 4000).catch(() => undefined);
        const previousSelected = await connection.evaluate("window.__previousSelectedForComposerTest ?? null").catch(() => null);
        if (typeof previousSelected === "string" && previousSelected.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previousSelected)}, { quiet: true })`).catch(() => undefined);
          await waitFor(connection, `state.selectedId === ${JSON.stringify(previousSelected)}`, 3000).catch(() => undefined);
        }
        await connection.evaluate("window.__previousSelectedForComposerTest = null").catch(() => undefined);
        await focusComposer(connection).catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("cancelled-first-send-continues", "a cancelled first send pauses quietly and 继续 reuses the same conversation", async () => {
      const previous = await connection.evaluate(`({
        selectedId: state.selectedId,
        composingNew: state.composingNew,
        newConversationId: state.newConversationId,
      })`);
      try {
        await connection.evaluate(`(() => {
          window.__cancelTest = { routeCalls: 0, streamBodies: [], controller: null, originalFetch: window.fetch };
          window.fetch = async function(url, options = {}) {
            const target = String(url);
            if (target.includes("/api/main-agent/route")) {
              window.__cancelTest.routeCalls += 1;
              return new Response(JSON.stringify({
                turnId: "turn-cancel-browser-check",
                conversationId: "conversation-cancel-browser-check",
                decision: "new",
                source: "rule",
                reason: "first request",
              }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (target.includes("/api/main-agent/stream")) {
              window.__cancelTest.streamBodies.push(JSON.parse(String(options.body || "{}")));
              if (window.__cancelTest.streamBodies.length === 1) {
                return new Response(
                  'event: failed\\ndata: {"error":"The turn was cancelled.","errorSummary":"Worker 执行失败。","errorGuidance":"查看下方原始错误。","errorCancelled":true}\\n\\n',
                  { status: 200, headers: { "content-type": "text/event-stream" } },
                );
              }
              return new Response(new ReadableStream({
                start(controller) { window.__cancelTest.controller = controller; },
              }), { status: 200, headers: { "content-type": "text/event-stream" } });
            }
            if (target.includes("/api/main-agent/interruptions")) {
              return new Response(JSON.stringify({ recorded: false }), {
                status: 202,
                headers: { "content-type": "application/json" },
              });
            }
            return window.__cancelTest.originalFetch.call(this, url, options);
          };
          document.querySelector("#new-session").click();
        })()`);
        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "修复标题过长的问题" });
        await waitFor(connection, 'document.querySelector("#submit")?.disabled === false', 3000);
        await clickSelector(connection, "#submit");
        await waitFor(connection, 'document.querySelector(".log-paused") !== null', 4000);
        const paused = await connection.evaluate(`(() => {
          const bodyText = document.body.textContent ?? "";
          return {
            pauseCount: document.querySelectorAll(".log-paused").length,
            errorCards: document.querySelectorAll(".log-error, .response-error").length,
            rawVisible: bodyText.includes("The turn was cancelled.") || bodyText.includes("原始错误"),
            restoredInput: document.querySelector("#query")?.value ?? "",
            firstConversation: window.__cancelTest.streamBodies[0]?.conversationId ?? "",
          };
        })()`);
        assert.equal(paused.pauseCount, 1, "the first-send cancellation shows one pause notice");
        assert.equal(paused.errorCards, 0, "the first-send cancellation is not an error card");
        assert.equal(paused.rawVisible, false, "the raw first-send cancellation stays out of the conversation");
        assert.equal(paused.restoredInput, "修复标题过长的问题", "the original request is restored for the owner");
        assert.equal(paused.firstConversation, "conversation-cancel-browser-check");

        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "继续" });
        await waitFor(connection, 'document.querySelector("#submit")?.disabled === false', 3000);
        await clickSelector(connection, "#submit");
        await waitFor(connection, "window.__cancelTest.streamBodies.length === 2", 4000);
        const continued = await connection.evaluate(`({
          routeCalls: window.__cancelTest.routeCalls,
          bodies: window.__cancelTest.streamBodies.slice(),
        })`);
        assert.equal(continued.routeCalls, 1, "say 继续 must not re-route the paused conversation");
        assert.equal(continued.bodies[1]?.text, "继续");
        assert.equal(continued.bodies[1]?.conversationId, continued.bodies[0]?.conversationId);
        return "first-send cancellation paused without error chrome, restored the request, and 继续 reused conversation-cancel-browser-check without another route call";
      } finally {
        await connection.evaluate(`(() => {
          try {
            window.__cancelTest?.controller?.enqueue(new TextEncoder().encode('event: done\\ndata: {"reply":"cleanup","newRuns":[],"stopped":false}\\n\\n'));
            window.__cancelTest?.controller?.close();
          } catch {}
          if (window.__cancelTest?.originalFetch) window.fetch = window.__cancelTest.originalFetch;
          window.__cancelTest = null;
        })()`).catch(() => undefined);
        await waitFor(connection, 'state.streams.size === 0 && document.querySelector("#submit")?.dataset.action === "send"', 4000).catch(() => undefined);
        if (typeof previous.selectedId === "string" && previous.selectedId.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previous.selectedId)}, { quiet: true })`).catch(() => undefined);
          await waitFor(connection, `state.currentSession?.id === ${JSON.stringify(previous.selectedId)}`, 4000).catch(() => undefined);
        } else {
          await connection.evaluate(`document.querySelector("#new-session")?.click()`).catch(() => undefined);
          await waitFor(connection, 'state.selectedId === null && document.querySelector("#query")?.value === ""', 3000).catch(() => undefined);
        }
      }
    });

    await runCheck("streaming-live-view-protection", "streaming keeps the same live card across session switches, shows ask_owner decisions, and handles queued-input as queued", async () => {
      let conversationId = "";
      let otherId = "";
      try {
        await connection.evaluate('window.__streamProtectionPrevious = state.selectedId ?? null');
        const fixture = await connection.evaluate(`(() => {
          const sessions = state.dashboard?.sessions || [];
          const conversation = sessions.find((session) => session.kind === "conversation");
          const other = sessions.find((session) => session.id !== conversation?.id);
          return {
            conversationId: conversation?.id || "",
            otherId: other?.id || (conversation?.id === "run-browser" ? "" : "run-browser"),
          };
        })()`);
        conversationId = fixture.conversationId;
        otherId = fixture.otherId;
        assert.ok(conversationId.length > 0, "the fixture must expose a conversation");
        assert.ok(otherId.length > 0, "the fixture must expose another session for the switch-away check");
        await connection.evaluate(`selectSession(${JSON.stringify(conversationId)}, { quiet: true })`);
        await waitFor(connection, `state.selectedId === ${JSON.stringify(conversationId)}`, 5000);
        await connection.evaluate(`(() => {
          window.__streamProtection = {
            originalFetch: window.fetch,
            question: null,
            queuedMode: false,
            controllers: [],
            queuedCardSeen: false,
            queuedText: "",
            emptyFallbackSeen: false,
            observer: null,
          };
          const test = window.__streamProtection;
          test.observer = new MutationObserver(() => {
            const queuedCard = document.querySelector('.log-entry--live[data-log-status="queued"]');
            if (queuedCard) {
              test.queuedCardSeen = true;
              test.queuedText = queuedCard.textContent || "";
            }
            const fallback = document.querySelector("#conversation-inner .response-fallback");
            const fallbackText = fallback?.textContent || "";
            if (fallbackText.includes("本轮已完成") || fallbackText.includes("云舟已回复")) {
              test.emptyFallbackSeen = true;
            }
          });
          test.observer.observe(document.querySelector("#conversation-inner"), {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-log-status"],
          });
          window.fetch = async function(url, options = {}) {
            const target = String(url);
            if (target.includes("/api/dashboard") && test.question) {
              const response = await test.originalFetch.call(this, url, options);
              const body = await response.json();
              body.questions = [test.question];
              return new Response(JSON.stringify(body), {
                status: response.status,
                headers: { "content-type": "application/json" },
              });
            }
            if (target.includes("/api/main-agent/stream")) {
              if (test.queuedMode) {
                const payload = {
                  queued: true,
                  id: "queued-stream-1",
                  at: new Date().toISOString(),
                  conversationId: ${JSON.stringify(conversationId)},
                };
                const body = "event: queued-input\\ndata: " + JSON.stringify(payload)
                  + "\\n\\nevent: done\\ndata: " + JSON.stringify(payload) + "\\n\\n";
                return new Response(body, {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                });
              }
              return new Response(new ReadableStream({
                start(controller) { test.controllers.push(controller); },
              }), { status: 200, headers: { "content-type": "text/event-stream" } });
            }
            return test.originalFetch.call(this, url, options);
          };
        })()`);

        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "保持实时卡片不丢" });
        await waitFor(connection, 'document.querySelector("#submit")?.disabled === false', 3000);
        await clickSelector(connection, "#submit");
        await waitFor(connection, 'state.streams.size > 0 && document.querySelector(".log-entry--live") !== null', 5000);
        await connection.evaluate(`(() => {
          const test = window.__streamProtection;
          window.__streamLiveNode = document.querySelector(".log-entry--live");
          window.__streamQueryNode = document.querySelector(".turn-query");
          test.question = {
            id: "question-live",
            conversationId: ${JSON.stringify(conversationId)},
            question: "流式期间选哪条？",
            allowOther: false,
            choices: [
              { id: "choice-a", label: "方案 A" },
              { id: "choice-b", label: "方案 B" },
            ],
          };
          const controller = test.controllers[0];
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('event: tool\\ndata: {"tool":"ask_owner","phase":"started","toolCallId":"call-ask"}\\n\\nevent: delta\\ndata: {"delta":"实时文本一"}\\n\\n'));
        })()`);
        await waitFor(connection, 'document.querySelector(".question-card [data-answer-question=\\"question-live\\"]") !== null', 5000);
        await waitFor(connection, 'document.querySelector(".log-entry--live .clone-text")?.textContent?.includes("实时文本一") === true', 3000);
        const streamedQuestion = await connection.evaluate(`({
          sameCard: document.querySelector(".log-entry--live") === window.__streamLiveNode,
          sameQuery: document.querySelector(".turn-query") === window.__streamQueryNode,
          questionVisible: document.querySelector(".question-card [data-answer-question=\\"question-live\\"]") !== null,
          toolVisible: document.querySelector(".log-entry--live [data-tool-call-id=\\"call-ask\\"]") !== null,
          stopVisible: document.querySelector("#submit")?.dataset.action === "stop",
        })`);
        assert.deepEqual(streamedQuestion, {
          sameCard: true,
          sameQuery: true,
          questionVisible: true,
          toolVisible: false,
          stopVisible: true,
        });

        await connection.evaluate(`selectSession(${JSON.stringify(conversationId)})`);
        await waitFor(connection, `document.querySelector(".log-entry--live") === window.__streamLiveNode`, 3000);
        await connection.evaluate(`(() => {
          window.__liveCopied = [];
          window.__liveClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard") ?? null;
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => { window.__liveCopied.push(String(text)); } },
          });
        })()`);
        await connection.evaluate(`document.querySelector(".log-entry--live [data-copy-live-reply]").click()`);
        await waitFor(connection, 'window.__liveCopied?.length === 1', 2000);
        assert.equal(await connection.evaluate(`window.__liveCopied[0]`), "实时文本一", "the live reply copy button must copy the current raw streamed text");
        assert.ok(await connection.evaluate(`document.querySelectorAll(".turn-query [data-copy-live-query]").length >= 1`), "the live request must also expose a copy button");
        const afterCurrentClick = await connection.evaluate(`({
          sameCard: document.querySelector(".log-entry--live") === window.__streamLiveNode,
          text: document.querySelector(".log-entry--live .clone-text")?.textContent || "",
          stopVisible: document.querySelector("#submit")?.dataset.action === "stop",
        })`);
        assert.equal(afterCurrentClick.sameCard, true, "clicking the current conversation must not replace the live card");
        assert.match(afterCurrentClick.text, /实时文本一/);
        assert.equal(afterCurrentClick.stopVisible, true);

        await connection.evaluate(`selectSession(${JSON.stringify(otherId)})`);
        await waitFor(connection, `state.selectedId === ${JSON.stringify(otherId)}`, 5000);
        await connection.evaluate(`(() => {
          const encoder = new TextEncoder();
          window.__streamProtection.controllers[0].enqueue(encoder.encode('event: delta\\ndata: {"delta":"切走期间的文本"}\\n\\n'));
        })()`);
        await sleep(100);
        await connection.evaluate(`selectSession(${JSON.stringify(conversationId)})`);
        await waitFor(connection, `state.selectedId === ${JSON.stringify(conversationId)} && document.querySelector(".log-entry--live") === window.__streamLiveNode`, 5000);
        const afterSwitchBack = await connection.evaluate(`({
          sameCard: document.querySelector(".log-entry--live") === window.__streamLiveNode,
          sameQuery: document.querySelector(".turn-query") === window.__streamQueryNode,
          text: document.querySelector(".log-entry--live .clone-text")?.textContent || "",
          questionVisible: document.querySelector(".question-card [data-answer-question=\\"question-live\\"]") !== null,
          toolVisible: document.querySelector(".log-entry--live [data-tool-call-id=\\"call-ask\\"]") !== null,
          stopVisible: document.querySelector("#submit")?.dataset.action === "stop",
        })`);
        assert.equal(afterSwitchBack.sameCard, true, "switching away and back must restore the same live card node");
        assert.equal(afterSwitchBack.sameQuery, true);
        assert.match(afterSwitchBack.text, /实时文本一/);
        assert.match(afterSwitchBack.text, /切走期间的文本/);
        assert.equal(afterSwitchBack.questionVisible, true);
        assert.equal(afterSwitchBack.toolVisible, false, "tool rows must stay out of the conversation");
        assert.equal(afterSwitchBack.stopVisible, true);

        await connection.evaluate(`(() => {
          const test = window.__streamProtection;
          test.question = null;
          const encoder = new TextEncoder();
          const controller = test.controllers[0];
          controller.enqueue(encoder.encode('event: done\\ndata: {"reply":"运行中的回答已完成","newRuns":[],"stopped":false}\\n\\n'));
          controller.close();
        })()`);
        await waitFor(connection, 'state.streams.size === 0 && document.querySelector("#submit")?.dataset.action === "send" && state.refreshing === false', 6000);
        await sleep(80);

        await connection.evaluate('window.__streamProtection.queuedMode = true');
        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "迟到并被排队的补充" });
        await waitFor(connection, 'document.querySelector("#submit")?.disabled === false', 3000);
        await clickSelector(connection, "#submit");
        await waitFor(connection, 'document.querySelector("#notice")?.textContent?.includes("已排入当前回合") === true', 5000);
        await waitFor(connection, 'state.streams.size === 0 && state.refreshing === false', 6000);
        const queuedResult = await connection.evaluate(`({
          queuedCardSeen: window.__streamProtection.queuedCardSeen,
          queuedText: window.__streamProtection.queuedText,
          emptyFallbackSeen: window.__streamProtection.emptyFallbackSeen,
          notice: document.querySelector("#notice")?.textContent || "",
        })`);
        assert.equal(queuedResult.queuedCardSeen, true, "queued-input must mark the live card as queued");
        assert.match(queuedResult.queuedText, /已排队/);
        assert.equal(queuedResult.emptyFallbackSeen, false, "queued-input must not show the empty-reply or completed fallback");
        assert.match(queuedResult.notice, /已排入当前回合/);
        return "streaming live card kept node identity across current-click and switch-away/back, ask_owner choices appeared in the decision dock during the stream, and queued-input/done{queued:true} reported queued without an empty-reply completion";
      } finally {
        await connection.evaluate(`(() => {
          const test = window.__streamProtection;
          if (!test) return;
          try { test.observer?.disconnect(); } catch {}
          try {
            const controller = test.controllers?.[0];
            if (controller) {
              const encoder = new TextEncoder();
              controller.enqueue(encoder.encode('event: done\\ndata: {"reply":"cleanup","newRuns":[],"stopped":false}\\n\\n'));
              controller.close();
            }
          } catch {}
          if (test.originalFetch) window.fetch = test.originalFetch;
          if (window.__liveClipboardDescriptor) Object.defineProperty(navigator, "clipboard", window.__liveClipboardDescriptor);
          else delete navigator.clipboard;
          window.__liveClipboardDescriptor = null;
          window.__streamProtection = null;
          window.__streamLiveNode = null;
          window.__streamQueryNode = null;
          const notice = document.querySelector("#notice");
          if (notice) { clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; }
        })()`).catch(() => undefined);
        await waitFor(connection, 'state.streams.size === 0 && document.querySelector("#submit")?.dataset.action === "send"', 4000).catch(() => undefined);
        const previousSelected = await connection.evaluate("window.__streamProtectionPrevious ?? null").catch(() => null);
        if (typeof previousSelected === "string" && previousSelected.length > 0) {
          await connection.evaluate(`selectSession(${JSON.stringify(previousSelected)}, { quiet: true })`).catch(() => undefined);
        }
        await connection.evaluate("window.__streamProtectionPrevious = null").catch(() => undefined);
        await focusComposer(connection).catch(() => undefined);
        await sleep(80);
      }
    });

    await runCheck("autonomy-hidden", "the unattended autonomy panel stays hidden from the main shell even when enabled", async () => {
      try {
        const response = await fetch(`${server.url}/api/autonomy`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(response.status, 200, `PATCH /api/autonomy failed with ${response.status}: ${await response.text()}`);
        await waitFor(connection, 'document.querySelector("#autonomy-banner")?.classList.contains("is-on") === true && document.querySelector("#autonomy-details-toggle")?.getAttribute("aria-expanded") === "true"', 12000);
        const state = await connection.evaluate(`(() => {
          const visible = (element) => {
            if (!(element instanceof HTMLElement)) return false;
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return element.hidden !== true && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
          };
          const banner = document.querySelector("#autonomy-banner");
          const budgetInputsGone = ["#autonomy-input-cost", "#autonomy-input-hours", "#autonomy-input-tokens"].every((selector) => document.querySelector(selector) === null);
          return {
            bannerVisible: visible(banner),
            display: banner instanceof HTMLElement ? getComputedStyle(banner).display : "",
            ariaHidden: banner?.getAttribute("aria-hidden") ?? "",
            detailsVisible: visible(document.querySelector("#autonomy-details-panel")),
            budgetInputsGone,
            visibleText: document.querySelector(".workspace")?.innerText ?? "",
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        assert.equal(state.bannerVisible, false, "autonomy banner must stay hidden even when enabled");
        assert.equal(state.display, "none", "autonomy banner should be removed from layout");
        assert.equal(state.ariaHidden, "true");
        assert.equal(state.detailsVisible, false);
        assert.equal(state.budgetInputsGone, true, "all budget inputs are removed from the panel");
        assert.doesNotMatch(state.visibleText, /无人值守|预算设置|开启无人值守/);
        assert.ok(state.overflow <= 1, `hidden autonomy banner overflows by ${state.overflow}px`);
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-autonomy-hidden.png", baseline);
        assert.equal(decodePng(shot.buffer).width, 1440);
        return `autonomy enabled via PATCH 200 and still display:none + aria-hidden, budget inputs removed, no visible autonomy text or overflow; desktop-autonomy-hidden.png (${shot.bytes} bytes)`;
      } finally {
        let resetStatus = 0;
        try {
          const reset = await fetch(`${server.url}/api/autonomy`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
            body: JSON.stringify({ enabled: false }),
          });
          resetStatus = reset.status;
        } catch {
          resetStatus = -1;
        }
        await waitFor(connection, 'document.querySelector("#autonomy-banner")?.classList.contains("is-on") !== true', 12000).catch(() => undefined);
        await connection.evaluate(`(() => {
          const notice = document.querySelector("#notice");
          if (notice) { clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; }
        })()`).catch(() => undefined);
        if (resetStatus !== 200) throw new Error(`could not disable autonomy after the check: status ${resetStatus}`);
      }
    });

    await runCheck("models-page", "Models & accounts lists platforms, imports a detected account, shows API tutorials and switches models", async () => {
      try {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await connection.evaluate('window.openSettings(); window.selectSettingsSection("models");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-models")?.hidden === false', 5000);
        await waitFor(connection, 'document.querySelectorAll("#models-page .models-table tbody tr.models-row").length >= 6 && document.querySelectorAll("#models-page .models-guide").length >= 5', 8000);
        await sleep(160);
        const initial = await connection.evaluate(`(() => {
          const page = document.querySelector("#models-page");
          const rows = [...page.querySelectorAll(".models-table tbody tr.models-row")];
          const visible = (element) => {
            if (!(element instanceof HTMLElement)) return false;
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
          };
          return {
            title: page.querySelector("#models-title")?.textContent?.trim() ?? "",
            eyebrow: page.querySelector("#models-page .models-header .c-eyebrow")?.textContent?.trim() ?? "",
            lead: page.querySelector(".models-lead") !== null,
            currentName: page.querySelector(".models-current__name")?.textContent?.trim() ?? "",
            currentMeta: page.querySelector(".models-current__meta") !== null,
            headers: [...page.querySelectorAll(".models-table thead th")].map((cell) => cell.textContent.trim()),
            platforms: rows.map((row) => row.dataset.platform ?? ""),
            platformNames: rows.map((row) => row.querySelector(".models-platform__copy strong")?.textContent?.trim() ?? ""),
            apiButtons: rows.filter((row) => row.querySelector("[data-api-platform]")).length,
            tutorialLinks: rows.filter((row) => row.querySelector("[data-api-tutorial]")).length,
            officialLoginButtons: rows.filter((row) => row.querySelector("[data-official-login]")).length,
            officialLoginUrls: rows.filter((row) => row.dataset.platform !== "magpie").map((row) => row.querySelector("[data-official-login]")?.dataset.loginUrl ?? ""),
            codexSubscription: page.querySelector('tr[data-platform="codex"] .models-account-line')?.textContent?.trim() ?? "",
            codexApiConfig: page.querySelector('tr[data-platform="codex"] .models-api-config')?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
            claudeSubscription: page.querySelector('tr[data-platform="claude"] .models-account-line')?.textContent?.trim() ?? "",
            geminiSubscription: page.querySelector('tr[data-platform="gemini"] .models-account-line')?.textContent?.trim() ?? "",
            geminiSubscriptionImport: visible(page.querySelector('[data-subscription-import="gemini"]')),
            claudeImport: visible(page.querySelector('[data-account-import="claude"]')),
            claudeStatus: page.querySelector('tr[data-platform="claude"] .models-status__line')?.textContent?.trim() ?? "",
            codexLogin: page.querySelector('tr[data-platform="codex"] .models-code')?.textContent?.trim() ?? "",
            guides: [...page.querySelectorAll(".models-guide")].map((guide) => guide.querySelector("h4")?.textContent?.trim() ?? ""),
            tutorialSteps: page.querySelectorAll(".models-guide .models-steps li").length,
            magpieButton: visible(page.querySelector("[data-magpie-import]")),
            magpieToggle: visible(page.querySelector("[data-magpie-toggle]")),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        assert.equal(initial.title, "模型接入");
        assert.equal(initial.eyebrow, "订阅 · API · 本机");
        assert.equal(initial.lead, false, `models page must not render the long lead copy: ${JSON.stringify(initial)}`);
        assert.equal(initial.currentMeta, false, `current-model card must not render a source line: ${JSON.stringify(initial)}`);
        assert.deepEqual(initial.headers, ["平台", "订阅登录", "API 导入", "状态"]);
        assert.deepEqual(initial.platforms, ["codex", "claude", "gemini", "kimi", "glm", "magpie"]);
        for (const name of ["Codex", "Claude", "Gemini", "Kimi", "GLM", "Magpie"]) {
          assert.ok(initial.platformNames.includes(name), `missing platform ${name}: ${JSON.stringify(initial.platformNames)}`);
        }
        assert.equal(initial.apiButtons, 5, `API Key buttons: ${JSON.stringify(initial)}`);
        assert.equal(initial.tutorialLinks, 5, `tutorial links: ${JSON.stringify(initial)}`);
        assert.equal(initial.officialLoginButtons, 5, `official login buttons: ${JSON.stringify(initial)}`);
        assert.deepEqual(initial.officialLoginUrls, [
          "https://chatgpt.com/auth/login",
          "https://claude.ai/login",
          "https://gemini.google.com/",
          "https://www.kimi.com/",
          "https://bigmodel.cn/",
        ]);
        assert.equal(initial.codexSubscription, "未登录官方账号", `Codex Magpie config must not read as a subscription login: ${JSON.stringify(initial)}`);
        assert.match(initial.codexApiConfig, /本机配置：magpie/, `Codex Magpie config belongs in the API column: ${JSON.stringify(initial)}`);
        assert.equal(initial.claudeSubscription, "未登录官方账号", `Claude custom endpoint must not read as a subscription login: ${JSON.stringify(initial)}`);
        assert.equal(initial.geminiSubscription, "已登录官方账号", `Gemini OAuth fixture should read as a subscription login: ${JSON.stringify(initial)}`);
        assert.equal(initial.geminiSubscriptionImport, true, `detected Gemini OAuth login should offer subscription import: ${JSON.stringify(initial)}`);
        assert.equal(initial.claudeImport, true, `detected Claude API config should offer import: ${JSON.stringify(initial)}`);
        assert.equal(initial.claudeStatus, "未连接");
        assert.equal(initial.codexLogin, "codex login", `undetected Codex row should show its login command: ${JSON.stringify(initial)}`);
        assert.equal(initial.guides.length, 5, `tutorial guides: ${JSON.stringify(initial.guides)}`);
        assert.equal(initial.tutorialSteps, 15, `tutorial steps: ${JSON.stringify(initial.tutorialSteps)}`);
        assert.equal(initial.magpieButton, true);
        assert.equal(initial.magpieToggle, true);
        assert.ok(initial.overflow <= 1, `models page overflows by ${initial.overflow}px`);

        await connection.evaluate('window.__officialLoginOpened = []; window.__originalOpen = window.open; window.open = (url) => { window.__officialLoginOpened.push(String(url)); return null; };');
        await clickSelector(connection, '[data-official-login="codex"]');
        await clickSelector(connection, '[data-official-login="claude"]');
        const opened = await connection.evaluate('window.__officialLoginOpened');
        assert.deepEqual(opened, ["https://chatgpt.com/auth/login", "https://claude.ai/login"], `official login buttons should open the official pages: ${JSON.stringify(opened)}`);
        await connection.evaluate('window.open = window.__originalOpen; delete window.__originalOpen; delete window.__officialLoginOpened;');

        await clickSelector(connection, '[data-subscription-import="gemini"]');
        await waitFor(connection, 'document.querySelector(\'.models-source[data-switch-model^="profile::gemini::"]\') !== null', 15000);
        await sleep(160);
        const subscriptionImport = await connection.evaluate(`({
          current: document.querySelector(".models-current__name")?.textContent?.trim() ?? "",
          meta: document.querySelector(".models-current__meta") !== null,
          geminiStatus: document.querySelector('tr[data-platform="gemini"] .models-status__line')?.textContent?.trim() ?? "",
          notice: document.querySelector(".models-alert")?.textContent?.trim() ?? "",
        })`);
        assert.equal(subscriptionImport.current, "gemini-2.5-pro", `subscription import should become current: ${JSON.stringify(subscriptionImport)}`);
        assert.equal(subscriptionImport.meta, false, `current-model card must not render a source line: ${JSON.stringify(subscriptionImport)}`);
        assert.match(subscriptionImport.geminiStatus, /当前使用/);
        assert.match(subscriptionImport.notice, /已导入 Gemini/);
        const subscriptionConfig = await connection.evaluate(`fetch("/api/config", { headers: { "x-clone-ai-token": window.CLONE_AI_TOKEN } }).then((response) => response.json()).then((body) => ({ model: body.config?.mainAgentModel ?? "", profile: (body.config?.modelProfiles ?? [])[0] ?? null }))`);
        assert.equal(subscriptionConfig.model, "gemini-2.5-pro");
        assert.equal(subscriptionConfig.profile?.oauth, "gemini");
        assert.equal(subscriptionConfig.profile?.baseUrl, "https://cloudcode-pa.googleapis.com");
        assert.equal(subscriptionConfig.profile?.hasApiKey, undefined, "the subscription profile stores no copied token");

        await clickSelector(connection, '[data-api-platform="kimi"]');
        await waitFor(connection, 'document.querySelector("#provider-connect-form") !== null && document.querySelector("#provider-api-key") !== null', 3000);
        const form = await connection.evaluate(`({
          provider: document.querySelector("#provider-connect-form")?.dataset.providerForm ?? "",
          baseUrl: document.querySelector("#provider-base-url")?.value ?? "",
          apiKeyType: document.querySelector("#provider-api-key")?.type ?? "",
          submitVisible: (document.querySelector("#provider-connect-submit")?.getBoundingClientRect().height ?? 0) > 20,
          discoverVisible: (document.querySelector("[data-provider-discover]")?.getBoundingClientRect().height ?? 0) > 20,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        })`);
        assert.equal(form.provider, "kimi");
        assert.equal(form.baseUrl, "https://api.moonshot.cn");
        assert.equal(form.apiKeyType, "password");
        assert.equal(form.submitVisible, true);
        assert.equal(form.discoverVisible, true);
        assert.ok(form.overflow <= 1, `API form overflows by ${form.overflow}px`);
        await clickSelector(connection, "[data-api-close]");
        await waitFor(connection, 'document.querySelector("#provider-connect-form") === null', 3000);

        await clickSelector(connection, "[data-magpie-toggle]");
        await waitFor(connection, 'document.querySelector("#magpie-api-url") !== null', 3000);
        const magpieUrl = await connection.evaluate('document.querySelector("#magpie-api-url")?.value ?? ""');
        assert.equal(magpieUrl, gatewayFixture.url, `the Magpie endpoint input should name the detected gateway: ${magpieUrl}`);
        await clickSelector(connection, "[data-magpie-toggle]");
        await waitFor(connection, 'document.querySelector("#magpie-api-url") === null', 3000);

        await clickSelector(connection, '[data-account-import="claude"]');
        await waitFor(connection, 'document.querySelector(\'.models-source[data-switch-model^="profile::claude::"]\') !== null', 8000);
        await sleep(160);
        const imported = await connection.evaluate(`({
          current: document.querySelector(".models-current__name")?.textContent?.trim() ?? "",
          meta: document.querySelector(".models-current__meta") !== null,
          claudeStatus: document.querySelector('tr[data-platform="claude"] .models-status__line')?.textContent?.trim() ?? "",
          notice: document.querySelector(".models-alert")?.textContent?.trim() ?? "",
          sources: [...document.querySelectorAll(".models-source")].map((row) => row.textContent.replace(/\\s+/g, " ").trim()),
        })`);
        assert.equal(imported.current, "claude-fable-5-1", `imported model should become current with its short name: ${JSON.stringify(imported)}`);
        assert.equal(imported.meta, false, `current-model card must not render a source line: ${JSON.stringify(imported)}`);
        assert.match(imported.claudeStatus, /当前使用/);
        assert.match(imported.notice, /已导入 Claude/);
        assert.ok(imported.sources.some((row) => row.includes("Claude")), `connected sources: ${JSON.stringify(imported.sources)}`);
        const config = await connection.evaluate(`fetch("/api/config", { headers: { "x-clone-ai-token": window.CLONE_AI_TOKEN } }).then((response) => response.json()).then((body) => ({ model: body.config?.mainAgentModel ?? "", profiles: (body.config?.modelProfiles ?? []).map((profile) => profile.id) }))`);
        assert.equal(config.model, "360/anthropic/claude-fable-5-1");
        assert.deepEqual(config.profiles.slice(0, 1), ["claude"]);

        // The Magpie gateway picker row is a source of its own: applying one of
        // its models must move the 当前 highlight from the Claude row to it and
        // persist the gateway profile first. Skipped when no gateway is running.
        // Magpie 网关选择行本身也是来源：应用它的模型后，「当前」高亮必须从 Claude 行移过去，
        // 并把网关 Profile 持久化到首位。没有运行中的网关时跳过。
        const gatewaySource = await connection.evaluate('document.querySelector(".models-source--magpie") !== null');
        let gatewayNote = "gateway not running";
        if (gatewaySource) {
          const beforeGateway = await connection.evaluate(`(() => {
            const row = document.querySelector(".models-source--magpie");
            const select = document.querySelector("#models-magpie-select");
            return {
              current: [...document.querySelectorAll("#models-page .models-source.is-current")].map((entry) => entry.textContent.replace(/\\s+/g, " ").trim()),
              isCurrent: row?.classList.contains("is-current") ?? false,
              options: [...(select?.options ?? [])].map((option) => option.value),
              labels: [...(select?.options ?? [])].map((option) => option.textContent.trim()),
              apply: document.querySelector("[data-magpie-select-apply]") !== null,
            };
          })()`);
          assert.equal(beforeGateway.isCurrent, false, `gateway row starts unselected: ${JSON.stringify(beforeGateway)}`);
          assert.equal(beforeGateway.current.length, 1, `one current source before applying: ${JSON.stringify(beforeGateway)}`);
          assert.match(beforeGateway.current[0], /Claude/, `Claude row is current before the gateway apply: ${JSON.stringify(beforeGateway)}`);
          assert.ok(beforeGateway.options.length >= 2, `gateway options: ${JSON.stringify(beforeGateway)}`);
          assert.equal(beforeGateway.apply, true, `the gateway row offers 设为当前 before it is current: ${JSON.stringify(beforeGateway)}`);
          const picked = beforeGateway.options[1];
          const pickedText = beforeGateway.labels[1];
          const pickedHeader = pickedText === picked ? picked.split("/").filter(Boolean).pop() || picked : pickedText;
          await connection.evaluate(`(() => {
            const select = document.querySelector("#models-magpie-select");
            select.value = ${JSON.stringify(picked)};
            select.dispatchEvent(new Event("change", { bubbles: true }));
          })()`);
          await sleep(120);
          await clickSelector(connection, "[data-magpie-select-apply]");
          await waitFor(connection, 'document.querySelector(".models-source--magpie.is-current") !== null', 10000);
          await sleep(160);
          const afterGateway = await connection.evaluate(`(() => {
            const row = document.querySelector(".models-source--magpie");
            const current = [...document.querySelectorAll("#models-page .models-source.is-current")];
            return {
              gatewayCurrent: row?.classList.contains("is-current") ?? false,
              gatewayState: row?.querySelector(".models-source__state")?.textContent?.trim() ?? "",
              currentCount: current.length,
              claudeCurrent: document.querySelector('.models-source[data-switch-model^="profile::claude::"]')?.classList.contains("is-current") ?? false,
              applyButton: document.querySelector("[data-magpie-select-apply]") !== null,
              header: document.querySelector(".models-current__name")?.textContent?.trim() ?? "",
              headerMeta: document.querySelector(".models-current__meta") !== null,
              sourceRows: [...document.querySelectorAll("#models-page .models-source")].map((entry) => entry.textContent.replace(/\\s+/g, " ").trim()),
            };
          })()`);
          assert.equal(afterGateway.gatewayCurrent, true, `gateway row should be current after 设为当前: ${JSON.stringify(afterGateway)}`);
          assert.equal(afterGateway.gatewayState, "当前", `gateway row should say 当前: ${JSON.stringify(afterGateway)}`);
          assert.equal(afterGateway.currentCount, 1, `exactly one current source: ${JSON.stringify(afterGateway)}`);
          assert.equal(afterGateway.claudeCurrent, false, `the Claude row must lose the highlight: ${JSON.stringify(afterGateway)}`);
          assert.equal(afterGateway.applyButton, false, `the applied row shows 当前 instead of the button: ${JSON.stringify(afterGateway)}`);
          assert.equal(afterGateway.headerMeta, false, `current-model card must not render a source line: ${JSON.stringify(afterGateway)}`);
          assert.equal(afterGateway.header, pickedHeader, `header model: ${JSON.stringify(afterGateway)}`);
          const afterConfig = await connection.evaluate(`fetch("/api/config", { headers: { "x-clone-ai-token": window.CLONE_AI_TOKEN } }).then((response) => response.json()).then((body) => ({ model: body.config?.mainAgentModel ?? "", profiles: (body.config?.modelProfiles ?? []).map((profile) => [profile.id, profile.model]) }))`);
          assert.equal(afterConfig.model, picked, `current model persisted: ${JSON.stringify(afterConfig)}`);
          assert.deepEqual(afterConfig.profiles[0], ["magpie", picked], `gateway profile first: ${JSON.stringify(afterConfig)}`);
          gatewayNote = `gateway picker ${picked} became the highlighted current source`;
        }

        const names = await connection.evaluate(accessibleNamesExpression());
        assert.equal(names.count, 0, `models page unnamed controls: ${names.unnamed.join(", ")}`);
        await connection.evaluate('document.querySelector(".settings-content")?.scrollTo(0, 0)');
        await sleep(80);
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-models-page.png", baseline);

        await connection.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await sleep(220);
        await connection.evaluate('document.querySelector(".settings-content")?.scrollTo(0, 0)');
        await sleep(80);
        const mobile = await connection.evaluate(`(() => {
          const page = document.querySelector("#models-page");
          const table = page.querySelector(".models-table");
          const firstRow = page.querySelector(".models-table tbody tr.models-row");
          return {
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            tableDisplay: getComputedStyle(table).display,
            headerDisplay: getComputedStyle(page.querySelector(".models-table thead")).display,
            rowDisplay: firstRow ? getComputedStyle(firstRow).display : "",
          };
        })()`);
        assert.ok(mobile.overflow <= 1, `mobile models page overflows by ${mobile.overflow}px`);
        assert.equal(mobile.tableDisplay, "block");
        assert.equal(mobile.headerDisplay, "none");
        assert.equal(mobile.rowDisplay, "grid");
        const mobileShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-models-page-390.png", baseline);
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(120);

        await connection.evaluate("window.closeSettings()");
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        return `models page: ${initial.platforms.length} platform rows, ${initial.guides.length} API guides, Claude account imported as current model, API form and Magpie endpoint verified, ${gatewayNote}, mobile rows collapse to grid, no overflow or unnamed controls; screenshots ${shot.bytes}/${mobileShot.bytes} bytes`;
      } finally {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
        const open = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (open) await connection.evaluate('window.closeSettings?.()').catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("slash-theme-dark", "typed /theme dar filters to dark and applies it", async () => {
      await focusComposer(connection);
      await connection.send("Input.insertText", { text: "/theme dar" });
      await waitFor(connection, 'document.querySelector("#slash-menu")?.hidden === false && (document.querySelector("#slash-menu")?.textContent ?? "").includes("/theme dark")', 5000);
      await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
      await waitFor(connection, 'document.documentElement.dataset.theme === "dark"', 5000);
      const result = await connection.evaluate(`({
        value: document.querySelector("#query").value,
        theme: document.documentElement.dataset.theme,
        preference: document.documentElement.dataset.themePreference,
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content") ?? "",
      })`);
      assert.equal(result.value, "");
      assert.equal(result.theme, "dark");
      assert.equal(result.preference, "dark");
      return `theme=${result.theme}, theme-color=${result.themeColor}`;
    });

    await runCheck("contrast-dark", "dark semantic tokens resolve to readable contrast", async () =>
      assertContrast(connection, "dark"));

    await runCheck("screenshot-desktop-dark", "desktop dark screenshot has dark canvas and sidebar pixels", async () => {
      darkScreenshot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-dark.png", baseline);
      const image = decodePng(darkScreenshot.buffer);
      assert.equal(image.width, 1440);
      assert.equal(image.height, 900);
      const canvas = assertRegionColor(image, { x: 1220, y: 100, width: 180, height: 160 }, [15, 17, 21], 8, "dark canvas");
      const sidebar = assertRegionColor(image, { x: 20, y: 500, width: 180, height: 160 }, [22, 24, 29], 8, "dark sidebar");
      const brightness = averageBrightness(image);
      assert.ok(brightness < 90, `dark screenshot is unexpectedly bright (${brightness.toFixed(1)})`);
      return `desktop-dark.png (${darkScreenshot.bytes} bytes), canvas ${canvas}, sidebar ${sidebar}, brightness ${brightness.toFixed(1)}${assertBaselineDifference(darkScreenshot, "desktop-dark.png")}`;
    });

    await runCheck("slash-theme-light", "typed /theme light returns to the light tokens", async () => {
      await focusComposer(connection);
      await connection.send("Input.insertText", { text: "/theme light" });
      await waitFor(connection, 'document.querySelector("#slash-menu")?.hidden === false && (document.querySelector("#slash-menu")?.textContent ?? "").includes("/theme light")', 5000);
      await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
      await waitFor(connection, 'document.documentElement.dataset.theme === "light"', 5000);
      const result = await connection.evaluate(`({
        value: document.querySelector("#query").value,
        theme: document.documentElement.dataset.theme,
        preference: document.documentElement.dataset.themePreference,
      })`);
      assert.equal(result.value, "");
      assert.equal(result.theme, "light");
      assert.equal(result.preference, "light");
      return `theme=${result.theme}`;
    });

    await runCheck("contrast-light", "light semantic tokens resolve to readable contrast", async () =>
      assertContrast(connection, "light"));

    await runCheck("screenshot-desktop-light", "desktop light screenshot has light canvas pixels and differs from dark", async () => {
      const shot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-light.png", baseline);
      const image = decodePng(shot.buffer);
      const canvas = assertRegionColor(image, { x: 1220, y: 100, width: 180, height: 160 }, [255, 255, 255], 6, "light canvas");
      const brightness = averageBrightness(image);
      assert.ok(brightness > 190, `light screenshot is unexpectedly dark (${brightness.toFixed(1)})`);
      assert.ok(darkScreenshot !== undefined, "dark screenshot must be captured first");
      const themeDelta = imageDifference(decodePng(darkScreenshot.buffer), image).meanDiff;
      assert.ok(themeDelta > 60, `light and dark screenshots differ by only ${themeDelta.toFixed(1)} mean levels`);
      return `desktop-light.png (${shot.bytes} bytes), canvas ${canvas}, brightness ${brightness.toFixed(1)}, theme delta ${themeDelta.toFixed(1)}${assertBaselineDifference(shot, "desktop-light.png")}`;
    });

    await runCheck("slash-invalid-argument", "invalid slash arguments are refused inline and keep the draft", async () => {
      await focusComposer(connection);
      await connection.send("Input.insertText", { text: "/dark extra" });
      await waitFor(connection, 'document.querySelector("#slash-menu")?.hidden === false && (document.querySelector("#slash-menu")?.textContent ?? "").includes("不接受参数")', 5000);
      await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
      await sleep(150);
      const result = await connection.evaluate(`({
        value: document.querySelector("#query").value,
        theme: document.documentElement.dataset.theme,
        notice: document.querySelector("#notice")?.textContent ?? "",
      })`);
      assert.equal(result.value, "/dark extra");
      assert.equal(result.theme, "light");
      assert.match(result.notice, /不接受参数/);
      await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
      await focusComposer(connection);
      return "draft retained, theme unchanged, notice names the invalid argument";
    });

    await runCheck("mention-snapshot", "a text mention inserts the path and attaches its snapshot", async () => {
      await focusComposer(connection);
      await connection.send("Input.insertText", { text: "@Mention" });
      await waitFor(connection, 'document.querySelector("#mention-menu")?.hidden === false && (document.querySelector("#mention-menu")?.textContent ?? "").includes("src/features/MentionPicker.ts")', 5000);
      await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
      await waitFor(connection, 'document.querySelectorAll("#attachment-preview .attachment-chip").length === 1', 5000);
      const result = await connection.evaluate(`({
        value: document.querySelector("#query").value,
        chip: document.querySelector("#attachment-preview .attachment-chip")?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
        notice: document.querySelector("#notice")?.textContent ?? "",
      })`);
      assert.equal(result.value, "@src/features/MentionPicker.ts ");
      assert.match(result.chip, /MentionPicker\.ts/);
      assert.match(result.chip, /35 B/);
      assert.match(result.notice, /已附加 src\/features\/MentionPicker\.ts 的内容快照/);
      await connection.evaluate('document.querySelector("[data-remove-attachment]")?.click()');
      await waitFor(connection, 'document.querySelectorAll("#attachment-preview .attachment-chip").length === 0', 3000);
      return "path inserted, 35 B snapshot chip shown and removable";
    });

    await runCheck("command-palette", "Ctrl+K opens the palette, searches and restores focus on Escape", async () => {
      await focusComposer(connection);
      await pressKey(connection, "k", { code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 2 });
      await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false"', 5000);
      await waitFor(connection, 'document.activeElement?.id === "command-palette-input"', 3000);
      await connection.send("Input.insertText", { text: "设置" });
      await waitFor(connection, 'document.querySelector("#command-palette-list")?.children.length > 0', 3000);
      const count = await connection.evaluate('document.querySelector("#command-palette-list").children.length');
      const firstMatch = await connection.evaluate('document.querySelector("#command-palette-list [data-command-id]")?.getAttribute("data-command-id") ?? ""');
      assert.equal(firstMatch, "settings-agents", `query 设置 should rank Settings first, got ${firstMatch}`);
      await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
      await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "true"', 3000);
      await waitFor(connection, 'document.activeElement?.id === "query"', 3000);
      return `${count} results with Settings ranked first; Escape closed the palette and returned focus`;
    });

    await runCheck("settings-sidebar-access", "settings cover the workspace but keep the sidebar interactive and restore the opener", async () => {
      try {
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        const startedInside = await connection.evaluate('document.querySelector(".settings-dialog")?.contains(document.activeElement) === true');
        assert.equal(startedInside, true);
        const startFocus = await connection.evaluate('document.activeElement?.id || document.activeElement?.tagName || "none"');
        const layerState = await connection.evaluate(`(() => {
          const workspace = document.querySelector(".workspace");
          const sidebar = document.querySelector(".sidebar");
          return {
            workspaceInert: workspace?.inert === true,
            shellInert: document.querySelector(".app-shell")?.inert === true,
            sidebarBlocked: sidebar?.closest("[inert]") !== null,
          };
        })()`);
        assert.deepEqual(layerState, { workspaceInert: true, shellInert: false, sidebarBlocked: false });
        for (let index = 0; index < 16; index += 1) {
          await pressKey(connection, "Tab", { windowsVirtualKeyCode: 9 });
          await sleep(25);
          const focus = await connection.evaluate(`(() => {
            const workspace = document.querySelector(".workspace");
            const active = document.activeElement;
            return {
              inWorkspace: workspace?.contains(active) === true,
              blocked: active?.closest?.("[inert]") !== null,
              active: active === null ? "none" : (active.id || active.tagName) + "." + (typeof active.className === "string" ? active.className.split(/\\s+/)[0] : ""),
            };
          })()`);
          assert.equal(focus.inWorkspace, false, `Tab entered the inert workspace after ${index + 1} presses (start: ${startFocus}; focus: ${focus.active})`);
          assert.equal(focus.blocked, false, `Tab entered an inert node after ${index + 1} presses (start: ${startFocus}; focus: ${focus.active})`);
        }
        await clickSelector(connection, "#schedule-open");
        await waitFor(connection, 'document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 5000);
        const switched = await connection.evaluate(`({
          workspaceInert: document.querySelector(".workspace")?.inert === true,
          shellInert: document.querySelector(".app-shell")?.inert === true,
          sidebarBlocked: document.querySelector(".sidebar")?.closest("[inert]") !== null,
        })`);
        assert.deepEqual(switched, { workspaceInert: true, shellInert: false, sidebarBlocked: false });
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        await waitFor(connection, 'document.activeElement?.id === "query"', 3000);
        return "settings page inerted only the workspace; 16 Tab presses never entered inert content; sidebar switched to Schedule; Escape restored focus to the composer";
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (stillOpen) {
          await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
          await sleep(100);
        }
      }
    });

    await runCheck("persistent-sidebar", "the sidebar works across Workbench, Settings and Schedule and New request is accented", async () => {
      const originalSelected = await connection.evaluate('localStorage.getItem("clone-ai:selected-session") ?? ""').catch(() => "");
      try {
        await connection.evaluate('window.closeWorkbench?.(); window.closeSchedules?.(); window.closeSettings?.(); window.applyTheme("light");');
        await sleep(180);
        await clickSelector(connection, "#workbench-open");
        await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        const workbenchState = await connection.evaluate(`(() => {
          const sidebar = document.querySelector(".sidebar");
          const button = document.querySelector("#workbench-open");
          const rect = button.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const modal = document.querySelector("#workbench-modal");
          return {
            workspaceInert: document.querySelector(".workspace")?.inert === true,
            sidebarBlocked: sidebar?.closest("[inert]") !== null,
            workbenchClickable: Boolean(hit && button.contains(hit)),
            modalStartsAfterSidebar: modal.getBoundingClientRect().left >= sidebar.getBoundingClientRect().right - 1,
          };
        })()`);
        assert.deepEqual(workbenchState, {
          workspaceInert: true,
          sidebarBlocked: false,
          workbenchClickable: true,
          modalStartsAfterSidebar: true,
        });
        const sidebarShot = await captureScreenshot(connection, outputDirectory, screenshots, "persistent-sidebar-workbench.png", baseline);

        const rowSession = await connection.evaluate(`(() => {
          const rows = [...document.querySelectorAll("#session-list [data-session]")];
          return rows.find((row) => row.dataset.session !== localStorage.getItem("clone-ai:selected-session"))?.dataset.session ?? rows[0]?.dataset.session ?? "";
        })()`);
        assert.ok(rowSession.length > 0, "the sidebar must list at least one session");
        await clickSelector(connection, `#session-list [data-session="${rowSession}"]`);
        await waitFor(connection, `document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true" && localStorage.getItem("clone-ai:selected-session") === ${JSON.stringify(rowSession)}`, 5000);
        const afterSession = await connection.evaluate(`({
          workbenchHidden: document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true",
          sidebarBlocked: document.querySelector(".sidebar")?.closest("[inert]") !== null,
          selected: localStorage.getItem("clone-ai:selected-session") ?? "",
        })`);
        assert.deepEqual(afterSession, { workbenchHidden: true, sidebarBlocked: false, selected: rowSession });

        await clickSelector(connection, "#workbench-open");
        await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        await clickSelector(connection, "#new-session");
        await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true" && document.activeElement?.id === "query"', 5000);
        const readNewRequestColors = () => connection.evaluate(`(() => {
          const toRgb = (value) => {
            const canvas = document.createElement("canvas");
            canvas.width = 1;
            canvas.height = 1;
            const context = canvas.getContext("2d", { willReadFrequently: true });
            context.fillStyle = "#000000";
            context.fillStyle = value;
            context.fillRect(0, 0, 1, 1);
            return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
          };
          const button = document.querySelector("#new-session");
          const icon = button?.querySelector("svg");
          const style = getComputedStyle(button);
          const iconStyle = getComputedStyle(icon);
          return {
            background: toRgb(style.backgroundColor),
            color: toRgb(style.color),
            border: toRgb(style.borderTopColor),
            icon: toRgb(iconStyle.color),
            sidebar: toRgb(getComputedStyle(document.querySelector(".sidebar")).backgroundColor),
          };
        })()`);
        const lightColors = await readNewRequestColors();
        const lightBackground = lightColors.background;
        const lightForeground = lightColors.color;
        const lightBorder = lightColors.border;
        const lightIcon = lightColors.icon;
        assert.ok(lightBackground && lightForeground && lightBorder && lightIcon, `new-session colors did not parse: ${JSON.stringify(lightColors)}`);
        assert.ok(lightBackground[2] > lightBackground[0] + 8, `light New request should carry an accent hue: ${JSON.stringify(lightColors)}`);
        assert.ok(lightBorder[2] > lightBorder[0] + 8, `light New request border should carry an accent hue: ${JSON.stringify(lightColors)}`);
        assert.ok(lightIcon[2] > lightIcon[0] + 20, `light New request icon should use the blue accent: ${JSON.stringify(lightColors)}`);
        const lightContrast = contrastRatio(lightForeground, lightBackground);
        assert.ok(lightContrast >= 4.5, `light New request contrast is ${lightContrast.toFixed(2)}:1`);

        await connection.evaluate('window.applyTheme("dark")');
        await sleep(260);
        const darkColors = await readNewRequestColors();
        const darkBackground = darkColors.background;
        const darkForeground = darkColors.color;
        const darkIcon = darkColors.icon;
        assert.ok(darkBackground && darkForeground && darkIcon, `dark new-session colors did not parse: ${JSON.stringify(darkColors)}`);
        assert.ok(darkBackground[2] > darkBackground[0] + 6, `dark New request should keep an accent hue: ${JSON.stringify(darkColors)}`);
        assert.ok(darkIcon[2] > darkIcon[0] + 20, `dark New request icon should stay blue: ${JSON.stringify(darkColors)}`);
        const darkContrast = contrastRatio(darkForeground, darkBackground);
        assert.ok(darkContrast >= 4.5, `dark New request contrast is ${darkContrast.toFixed(2)}:1`);
        await connection.evaluate('window.applyTheme("light")');
        await sleep(200);

        await connection.evaluate('window.openSettings(); window.selectSettingsSection("agents");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        const settingsState = await connection.evaluate(`({
          workspaceInert: document.querySelector(".workspace")?.inert === true,
          shellInert: document.querySelector(".app-shell")?.inert === true,
          sidebarBlocked: document.querySelector(".sidebar")?.closest("[inert]") !== null,
        })`);
        assert.deepEqual(settingsState, { workspaceInert: true, shellInert: false, sidebarBlocked: false });
        await clickSelector(connection, "#schedule-open");
        await waitFor(connection, 'document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 5000);
        const scheduleState = await connection.evaluate(`({
          workspaceInert: document.querySelector(".workspace")?.inert === true,
          shellInert: document.querySelector(".app-shell")?.inert === true,
          sidebarBlocked: document.querySelector(".sidebar")?.closest("[inert]") !== null,
        })`);
        assert.deepEqual(scheduleState, { workspaceInert: true, shellInert: false, sidebarBlocked: false });
        await clickSelector(connection, "#workbench-open");
        await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "true"', 5000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        return `workbench sidebar clickable, session row closed Workbench, New request closed Workbench and focused query; light accent rgb(${lightColors.background.join(",")}) contrast ${lightContrast.toFixed(2)}:1, dark rgb(${darkColors.background.join(",")}) contrast ${darkContrast.toFixed(2)}:1; settings/schedule/workbench switch via sidebar; ${sidebarShot.bytes} byte screenshot`;
      } finally {
        await connection.evaluate('window.closeWorkbench?.(); window.closeSchedules?.(); window.closeSettings?.(); window.applyTheme?.("light");').catch(() => undefined);
        if (originalSelected.length > 0) {
          await connection.evaluate(`(() => {
            const target = [...document.querySelectorAll("#session-list [data-session]")].find((row) => row.dataset.session === ${JSON.stringify(originalSelected)});
            target?.click();
          })()`).catch(() => undefined);
        } else {
          await connection.evaluate('document.querySelector("#new-session")?.click()').catch(() => undefined);
        }
        await sleep(120);
      }
    });

    await runCheck("workbench", "the right-side workbench opens readable files and outcome-first traces", async () => {
      try {
        await focusComposer(connection);
        await connection.evaluate('document.querySelector("#workbench-dev-toggle").click()');
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "true"', 3000);
        await waitFor(connection, 'document.querySelectorAll("#workbench-file-list .workbench-item").length > 0', 5000);
        const files = await connection.evaluate(`[...document.querySelectorAll("#workbench-file-list .workbench-item")].map((node) => ({ path: node.dataset.workbenchPath ?? "", text: node.textContent.trim() }))`);
        assert.ok(files.some((file) => file.path === "src/features/MentionPicker.ts" && file.text.includes("MentionPicker.ts") && file.text.includes("src/features/")), `workbench files: ${JSON.stringify(files)}`);
        const groupLabels = await connection.evaluate(`[...document.querySelectorAll("#workbench-file-list .workbench-group-label")].map((node) => node.textContent.trim())`);
        assert.ok(groupLabels.includes("当前工作区"), `workbench groups: ${JSON.stringify(groupLabels)}`);
        await connection.evaluate(`(() => { const notice = document.querySelector("#notice"); if (notice) { clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; } })()`);
        await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench-files.png", baseline);
        const overflow = await connection.evaluate("document.documentElement.scrollWidth - window.innerWidth");
        assert.ok(overflow <= 1, `workbench added horizontal overflow: ${overflow}px`);
        const accessible = await connection.evaluate(accessibleNamesExpression());
        assert.equal(accessible.count, 0, `unnamed workbench controls: ${accessible.unnamed.join(", ")}`);
        await connection.evaluate(`(() => {
          const button = document.querySelector('#workbench-file-list .workbench-item[data-workbench-path="src/features/MentionPicker.ts"]');
          button?.click();
        })()`);
        await waitFor(connection, 'document.querySelector("#workbench-file-viewer")?.hidden === false && (document.querySelector("#workbench-file-content")?.textContent ?? "").includes("export const mentionPicker = true;")', 5000);
        const codeView = await connection.evaluate(`({
          name: document.querySelector("#workbench-file-name")?.textContent ?? "",
          path: document.querySelector("#workbench-file-path")?.textContent ?? "",
          state: document.querySelector("#workbench-file-content")?.dataset.state ?? "",
        })`);
        assert.equal(codeView.name, "MentionPicker.ts");
        assert.equal(codeView.path, "src/features/MentionPicker.ts");
        assert.equal(codeView.state, "ready");
        const workbenchShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench.png", baseline);
        const workbenchPanel = assertRegionColor(decodePng(workbenchShot.buffer), { x: 1200, y: 650, width: 180, height: 100 }, [251, 251, 252], 4, "workbench surface");
        await connection.evaluate('document.querySelector("#workbench-file-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-file-list")?.hidden === false', 3000);
        await connection.evaluate(`(() => {
          const button = document.querySelector('#workbench-file-list .workbench-item[data-workbench-path=".gitignore"]');
          button?.click();
        })()`);
        await waitFor(connection, 'document.querySelector("#workbench-file-viewer")?.hidden === false && document.querySelector("#workbench-file-content")?.dataset.state === "ready"', 5000);
        const dotfileView = await connection.evaluate(`({
          name: document.querySelector("#workbench-file-name")?.textContent ?? "",
          path: document.querySelector("#workbench-file-path")?.textContent ?? "",
          text: document.querySelector("#workbench-file-content")?.textContent ?? "",
        })`);
        assert.equal(dotfileView.name, ".gitignore");
        assert.equal(dotfileView.path, ".gitignore");
        assert.match(dotfileView.text, /node_modules\//);
        assert.doesNotMatch(dotfileView.text, /not a supported text document/i);
        await connection.evaluate('document.querySelector("#workbench-file-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-file-list")?.hidden === false', 3000);
        await connection.evaluate(`(() => {
          const button = document.querySelector('#workbench-file-list .workbench-item[data-workbench-path="scripts/deploy-long.sh"]');
          button?.click();
        })()`);
        await waitFor(connection, 'document.querySelector("#workbench-file-viewer")?.hidden === false && document.querySelector("#workbench-file-content")?.dataset.state === "ready"', 5000);
        const longView = await connection.evaluate(`(() => {
          const content = document.querySelector("#workbench-file-content");
          const path = document.querySelector("#workbench-file-path");
          const contentStyle = getComputedStyle(content);
          const pathStyle = getComputedStyle(path);
          return {
            name: document.querySelector("#workbench-file-name")?.textContent ?? "",
            path: path?.textContent ?? "",
            whiteSpace: contentStyle.whiteSpace,
            overflowWrap: contentStyle.overflowWrap,
            clipped: content.scrollWidth > content.clientWidth + 1,
            pathClipped: path.scrollWidth > path.clientWidth + 1,
            pathWhiteSpace: pathStyle.whiteSpace,
            hasMarker: (content.textContent ?? "").includes("DEPLOY_LONG_LINE"),
          };
        })()`);
        assert.equal(longView.name, "deploy-long.sh");
        assert.equal(longView.path, "scripts/deploy-long.sh");
        assert.equal(longView.hasMarker, true);
        assert.equal(longView.whiteSpace, "pre-wrap");
        assert.equal(longView.overflowWrap, "anywhere");
        assert.equal(longView.clipped, false, "long shell lines must wrap instead of clipping");
        assert.equal(longView.pathClipped, false, "the relative path must wrap instead of clipping");
        assert.equal(longView.pathWhiteSpace, "normal");
        const longFileShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench-file.png", baseline);
        await connection.evaluate('document.querySelector("#workbench-file-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-file-list")?.hidden === false', 3000);
        await clickSelector(connection, '[data-workbench-dev-tab="trace"]');
        await waitFor(connection, 'document.querySelector("#workbench-panel-trace")?.hidden === false && document.querySelectorAll("#workbench-trace-list .workbench-item").length > 0', 5000);
        await connection.evaluate('document.querySelector("#workbench-trace-list .workbench-item").click()');
        await waitFor(connection, 'document.querySelector("#workbench-trace-viewer")?.hidden === false && (document.querySelector("#workbench-trace-outcome")?.textContent ?? "").includes("最终效果") && !(document.querySelector("#workbench-trace-outcome")?.textContent ?? "").includes("正在读取")', 5000);
        const trace = await connection.evaluate(`({
          heading: document.querySelector("#workbench-trace-outcome .workbench-outcome-head b")?.textContent ?? "",
          rows: [...document.querySelectorAll("#workbench-trace-outcome .workbench-outcome-row")].map((row) => ({
            kind: row.dataset.outcomeKind ?? "",
            title: row.querySelector(".workbench-outcome-copy b")?.textContent ?? "",
            path: row.querySelector("code")?.textContent ?? "",
            copy: row.querySelector("[data-outcome-copy]")?.textContent ?? "",
            primary: row.querySelector(".workbench-outcome-btn--primary")?.textContent ?? "",
          })),
          hasWorkspace: document.querySelector('#workbench-trace-outcome [data-open-local-workspace]') !== null,
          processOpen: document.querySelector("#workbench-trace-process")?.open === true,
          processSummary: document.querySelector("#workbench-trace-process > summary")?.textContent ?? "",
          hasDiff: document.querySelector("#workbench-trace-diff") !== null,
          viewerText: document.querySelector("#workbench-trace-viewer")?.textContent ?? "",
        })`);
        assert.equal(trace.hasDiff, false, "the trace viewer must not render a diff panel");
        assert.equal(trace.heading, "最终效果");
        assert.deepEqual(trace.rows.map((row) => row.kind), ["video", "page", "code"], `trace outcomes: ${JSON.stringify(trace.rows)}`);
        assert.deepEqual(trace.rows.map((row) => row.title), ["product-demo.mp4", "weekly.html", "MentionPicker.ts"]);
        assert.match(trace.rows[0].path, /demo\/product-demo\.mp4$/);
        assert.equal(trace.rows[0].primary, "播放视频");
        assert.equal(trace.rows[0].copy, "复制链接");
        assert.match(trace.rows[1].path, /reports\/weekly\.html$/);
        assert.equal(trace.rows[1].primary, "本地预览");
        assert.match(trace.rows[2].path, /src\/features\/MentionPicker\.ts$/);
        assert.equal(trace.rows[2].primary, "本地打开");
        assert.equal(trace.hasWorkspace, true);
        assert.equal(trace.processOpen, false, "raw process stays folded by default");
        assert.match(trace.processSummary, /执行过程/);
        assert.doesNotMatch(trace.viewerText, /本次运行的改动|查看差异|撤销|收到请求|创建任务|Fix composer dictation/i);
        const traceOutcomeShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench-trace-outcome.png", baseline);
        await connection.evaluate('document.querySelector("#workbench-trace-process > summary").click()');
        await waitFor(connection, 'document.querySelector("#workbench-trace-process")?.open === true && document.querySelectorAll("#workbench-trace-items .workbench-trace-item").length > 0', 3000);
        const traceCopy = await connection.evaluate(`({
          list: document.querySelector("#workbench-trace-list")?.textContent ?? "",
          meta: document.querySelector("#workbench-trace-meta")?.textContent ?? "",
          items: document.querySelector("#workbench-trace-items")?.textContent ?? "",
          outcome: document.querySelector("#workbench-trace-outcome")?.textContent ?? "",
          count: document.querySelector("#workbench-trace-count")?.textContent ?? "",
        })`);
        assert.match(traceCopy.items, /创建执行计划|记录证据/, `trace process steps: ${traceCopy.items}`);
        assert.doesNotMatch(traceCopy.items, /收到请求|创建任务|Fix composer dictation/i, "raw prompt echoes must stay out of the process list");
        assert.match(traceCopy.count, /\d+ 步/);
        assert.doesNotMatch(`${traceCopy.list}\n${traceCopy.meta}\n${traceCopy.items}\n${traceCopy.outcome}`, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, "the developer drawer must format timestamps instead of exposing ISO strings");
        const traceShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench-trace.png", baseline);
        await connection.evaluate('document.querySelector("#workbench-trace-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-trace-list")?.hidden === false', 3000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "false"', 3000);
        await waitFor(connection, 'document.activeElement?.id === "workbench-dev-toggle"', 3000);
        return `${files.length} files listed in ${groupLabels.length} group(s); MentionPicker, .gitignore and wrapped long script opened (${longFileShot.bytes} bytes); ${trace.rows.length} outcome rows with folded process ${traceCopy.count}; snapshot ${workbenchShot.bytes} bytes, panel ${workbenchPanel}; trace ${traceOutcomeShot.bytes}/${traceShot.bytes} bytes; Escape restored focus${assertBaselineDifference(workbenchShot, "desktop-workbench.png")}`;
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#workbench-dev")?.hidden === false').catch(() => false);
        if (stillOpen) {
          await connection.evaluate('document.querySelector("#workbench-dev-close")?.click()').catch(() => undefined);
          await sleep(100);
        }
      }
    });

    await runCheck("context-popover", "the composer ring opens the Claude Code-style context usage popover", async () => {
      try {
        await connection.evaluate('window.selectSession("main-agent-conversation")');
        await waitFor(connection, 'document.querySelector("#session-title")?.textContent?.includes("巡检") === true && document.querySelector("#context-trigger-label")?.textContent?.includes("13%") === true', 5000);
        await focusComposer(connection);
        const trigger = await connection.evaluate(`(() => {
          const button = document.querySelector("#context-trigger");
          const rect = button?.getBoundingClientRect();
          return {
            label: document.querySelector("#context-trigger-label")?.textContent?.trim() ?? "",
            visible: Boolean(rect && rect.width > 0 && rect.height > 0),
            expanded: button?.getAttribute("aria-expanded") ?? "",
            ringDash: document.querySelector("#context-ring-fill")?.style.strokeDasharray ?? "",
          };
        })()`);
        assert.equal(trigger.visible, true, "context trigger must be visible in the composer rail");
        assert.match(trigger.label, /上下文 13%/, `context trigger label: ${trigger.label}`);
        assert.notEqual(trigger.ringDash, "", "context ring must render a progress arc");
        await clickSelector(connection, "#context-trigger");
        await waitFor(connection, 'document.querySelector("#context-popover")?.hidden === false && document.querySelectorAll("#context-popover .context-row").length > 0', 5000);
        const popover = await connection.evaluate(`(() => {
          const root = document.querySelector("#context-popover");
          const rect = root.getBoundingClientRect();
          const triggerRect = document.querySelector("#context-trigger").getBoundingClientRect();
          const button = document.querySelector("#context-compact");
          const buttonRect = button?.getBoundingClientRect();
          return {
            pct: root.querySelector(".context-summary-pct")?.textContent?.trim() ?? "",
            count: root.querySelector(".context-summary-count")?.textContent?.trim() ?? "",
            rows: [...root.querySelectorAll(".context-row")].map((row) => ({ key: row.dataset.contextRow ?? "", text: row.textContent.trim() })),
            segments: root.querySelectorAll(".context-seg").length,
            threshold: root.querySelector(".context-threshold")?.textContent?.trim() ?? "",
            until: root.querySelector(".context-until")?.textContent?.trim() ?? "",
            updated: root.querySelector(".context-updated")?.textContent?.trim() ?? "",
            compactVisible: Boolean(buttonRect && buttonRect.width > 0 && buttonRect.height > 0),
            compactLabel: button?.textContent?.trim() ?? "",
            withinViewport: rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight,
            aboveTrigger: rect.bottom <= triggerRect.top,
            width: Math.round(rect.width),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        assert.match(popover.pct, /^13% /, `context percent heading: ${popover.pct}`);
        assert.match(popover.count, /132\.4K \/ 1M/);
        assert.ok(popover.rows.some((row) => row.key === "messages" && row.text.includes("98.9K")), `context rows: ${JSON.stringify(popover.rows)}`);
        assert.ok(popover.rows.some((row) => row.key === "mcp" && row.text.includes("9.5K")), "MCP tool schemas need their own row");
        assert.ok(popover.rows.some((row) => row.key === "memory") && popover.rows.some((row) => row.key === "skills"), "memory and skills rows must render");
        assert.ok(popover.segments >= 8, `context bar segments: ${popover.segments}`);
        assert.match(popover.threshold, /85%/, `auto-compact threshold: ${popover.threshold}`);
        assert.match(popover.until, /距离自动压缩/);
        assert.match(popover.updated, /最后更新/);
        assert.equal(popover.compactVisible, true);
        assert.equal(popover.compactLabel, "压缩会话");
        assert.equal(popover.withinViewport, true, "context popover must stay inside the viewport");
        assert.equal(popover.aboveTrigger, true, "context popover must open above the composer");
        assert.ok(popover.overflow <= 1, `context popover added horizontal overflow: ${popover.overflow}px`);
        const accessible = await connection.evaluate(accessibleNamesExpression());
        assert.equal(accessible.count, 0, `unnamed context controls: ${accessible.unnamed.join(", ")}`);
        await connection.evaluate(`(() => { const notice = document.querySelector("#notice"); if (notice) { clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; } })()`);
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "context-popover.png", baseline);
        await connection.evaluate(`(() => {
          window.__compactCalls = [];
          window.__originalFetchForCompact = window.fetch;
          window.fetch = (input, init) => {
            const target = typeof input === "string" ? input : input?.url ?? "";
            if (target.includes("/api/context/compact")) {
              window.__compactCalls.push(JSON.parse(String(init?.body ?? "{}")));
              return Promise.resolve(new Response(JSON.stringify({ ok: true, conversationId: "main-agent-conversation", droppedTurns: 3, keptTurns: 2, beforeTokens: 90000, afterTokens: 40000, savedTokens: 50000 }), { status: 200, headers: { "content-type": "application/json" } }));
            }
            return window.__originalFetchForCompact(input, init);
          };
        })()`);
        await clickSelector(connection, "#context-compact");
        await waitFor(connection, 'document.querySelector("#context-popover .context-notice")?.textContent?.includes("已压缩较早的 3 个回合") === true', 3000);
        const compact = await connection.evaluate(`({
          calls: window.__compactCalls,
          notice: document.querySelector("#context-popover .context-notice")?.textContent?.trim() ?? "",
        })`);
        assert.equal(compact.calls.length, 1);
        assert.equal(compact.calls[0].conversationId, "main-agent-conversation");
        await connection.evaluate(`(() => {
          if (window.__originalFetchForCompact) window.fetch = window.__originalFetchForCompact;
          window.__originalFetchForCompact = null;
        })()`);
        await pressKey(connection, "Escape");
        await waitFor(connection, 'document.querySelector("#context-popover")?.hidden === true', 3000);
        const closed = await connection.evaluate(`({ expanded: document.querySelector("#context-trigger")?.getAttribute("aria-expanded") ?? "", focus: document.activeElement?.id ?? "" })`);
        assert.equal(closed.expanded, "false");
        assert.equal(closed.focus, "context-trigger");
        return `ring ${trigger.label}, popover ${popover.width}px with ${popover.rows.length} rows / ${popover.segments} segments, ${popover.count}, ${popover.threshold}, ${popover.until}, compact request wired once and notice shown, Escape closed and restored focus; context-popover.png (${shot.bytes} bytes)${assertBaselineDifference(shot, "context-popover.png")}`;
      } finally {
        await connection.evaluate(`(() => {
          if (window.__originalFetchForCompact) window.fetch = window.__originalFetchForCompact;
          window.__originalFetchForCompact = null;
          if (window.__compactCalls) window.__compactCalls = [];
          if (document.querySelector("#context-popover")?.hidden === false) document.querySelector("#context-popover-close")?.click();
        })()`).catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("settings-sections", "every settings section renders named controls without contrast violations", async () => {
      try {
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        let checkedText = 0;
        let safetyShotBytes = 0;
        for (const section of ["models", "audit", "agents", "tools", "memory", "context", "safety", "situation"]) {
          await connection.evaluate(`document.querySelector('[data-settings-section="${section}"]').click()`);
          await waitFor(connection, `document.querySelector('[data-settings-panel="${section}"]')?.hidden === false`, 3000);
          await sleep(160);
          const panel = await connection.evaluate(`(() => {
            const node = document.querySelector('[data-settings-panel="${section}"]');
            return { text: (node?.textContent ?? "").trim().length, overflow: document.documentElement.scrollWidth - window.innerWidth };
          })()`);
          assert.ok(panel.text > 10, `settings panel ${section} is empty`);
          assert.ok(panel.overflow <= 1, `settings panel ${section} overflows by ${panel.overflow}px`);
          const names = await connection.evaluate(accessibleNamesExpression());
          assert.equal(names.count, 0, `settings ${section} has unnamed controls: ${names.unnamed.join(", ")}`);
          const audit = await auditAccessibility(connection);
          assert.deepEqual(audit.violations, [], `settings ${section} accessibility: ${audit.violations.join(" | ")}`);
          checkedText += audit.checked;
          if (section === "safety") {
            const safety = await connection.evaluate(`(() => {
              const panel = document.querySelector("#settings-panel-safety");
              return {
                lead: panel?.querySelector('[data-i18n="safety-lead"]')?.textContent?.trim() ?? "",
                defaults: panel?.querySelector('[data-i18n="authority-defaults-note"]')?.textContent?.trim() ?? "",
                rowHints: panel?.querySelectorAll("#authority-root .agent-setting small").length ?? 0,
                summary: panel?.querySelector(".authority-summary b")?.textContent?.trim() ?? "",
              };
            })()`);
            assert.equal(safety.lead, "默认 Auto；按域调整执行边界，修改写入 Journal。");
            assert.equal(safety.defaults, "", "the boxed authority defaults paragraph must be gone");
            assert.equal(safety.rowHints, 0, "each authority row must not repeat a long hint");
            assert.equal(safety.summary, "所有域均为 Auto");
            safetyShotBytes = (await captureScreenshot(connection, outputDirectory, screenshots, "settings-safety.png", baseline)).bytes;
          }
        }
        await connection.evaluate('document.querySelector("#settings-close").click()');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        return `8 sections audited (${checkedText} text nodes checked), no overflow, unnamed controls or contrast violations; safety screenshot ${safetyShotBytes} bytes`;
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (stillOpen) {
          await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
          await sleep(100);
        }
      }
    });

    await runCheck("a11y-dark", "dark theme keeps the page, settings and workbench above contrast and ARIA rules", async () => {
      try {
        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "/theme dark" });
        await waitFor(connection, 'document.querySelector("#slash-menu")?.hidden === false && (document.querySelector("#slash-menu")?.textContent ?? "").includes("/theme dark")', 5000);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, 'document.documentElement.dataset.theme === "dark"', 5000);
        const pageAudit = await auditAccessibility(connection);
        assert.deepEqual(pageAudit.violations, [], `dark page accessibility: ${pageAudit.violations.join(" | ")}`);
        await connection.evaluate('document.querySelector("#workbench-dev-toggle").click()');
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false', 3000);
        await waitFor(connection, 'document.querySelectorAll("#workbench-file-list .workbench-item").length > 0', 5000);
        const workbenchAudit = await auditAccessibility(connection);
        assert.deepEqual(workbenchAudit.violations, [], `dark workbench accessibility: ${workbenchAudit.violations.join(" | ")}`);
        await connection.evaluate('document.querySelector("#workbench-dev-close").click()');
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true', 3000);
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        let checkedText = pageAudit.checked + workbenchAudit.checked;
        for (const section of ["models", "audit", "agents", "tools", "memory", "context", "safety", "situation"]) {
          await connection.evaluate(`document.querySelector('[data-settings-section="${section}"]').click()`);
          await waitFor(connection, `document.querySelector('[data-settings-panel="${section}"]')?.hidden === false`, 3000);
          await sleep(140);
          const audit = await auditAccessibility(connection);
          assert.deepEqual(audit.violations, [], `dark settings ${section} accessibility: ${audit.violations.join(" | ")}`);
          checkedText += audit.checked;
        }
        await connection.evaluate('document.querySelector("#settings-close").click()');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "/theme light" });
        await waitFor(connection, 'document.querySelector("#slash-menu")?.hidden === false && (document.querySelector("#slash-menu")?.textContent ?? "").includes("/theme light")', 5000);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, 'document.documentElement.dataset.theme === "light"', 5000);
        return `dark page, workbench and 8 settings sections audited (${checkedText} text nodes checked); theme restored to light`;
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (stillOpen) await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
        const stillDark = await connection.evaluate('document.documentElement.dataset.theme === "dark"').catch(() => false);
        if (stillDark) await connection.evaluate('window.applyTheme("light")').catch(() => undefined);
      }
    });

    await runCheck("overlay-layers", "dialogs and confirmations stay above the developer drawer and restore page inertness", async () => {
      try {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
        await sleep(220);
        await clickSelector(connection, "#workbench-dev-toggle");
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "true"', 3000);
        await pressKey(connection, "k", { code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false" && document.activeElement?.id === "command-palette-input"', 5000);
        const paletteLayers = await connection.evaluate(`(() => {
          const zIndex = (selector) => Number.parseInt(getComputedStyle(document.querySelector(selector)).zIndex, 10) || 0;
          const input = document.querySelector("#command-palette-input");
          const box = input.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return { palette: zIndex("#command-palette"), drawer: zIndex("#workbench-dev"), inputOnTop: Boolean(hit && input.contains(hit)) };
        })()`);
        assert.ok(paletteLayers.palette > paletteLayers.drawer, `palette z-index ${paletteLayers.palette} must beat drawer ${paletteLayers.drawer}`);
        assert.equal(paletteLayers.inputOnTop, true, `a drawer layer covers the command palette: ${JSON.stringify(paletteLayers)}`);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "true"', 3000);

        await connection.evaluate('window.openSettings(); window.selectSettingsSection("agents");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-agents")?.hidden === false', 5000);
        const settingsLayers = await connection.evaluate(`(() => {
          const zIndex = (selector) => Number.parseInt(getComputedStyle(document.querySelector(selector)).zIndex, 10) || 0;
          const tab = document.querySelector("#settings-tab-agents");
          const box = tab.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {
            settings: zIndex("#settings-modal"),
            drawer: zIndex("#workbench-dev"),
            tabOnTop: Boolean(hit && tab.contains(hit)),
            workspaceInert: document.querySelector(".workspace")?.inert === true,
            shellInert: document.querySelector(".app-shell")?.inert === true,
            sidebarBlocked: document.querySelector(".sidebar")?.closest("[inert]") !== null,
          };
        })()`);
        assert.ok(settingsLayers.settings > settingsLayers.drawer, `settings z-index ${settingsLayers.settings} must beat drawer ${settingsLayers.drawer}`);
        assert.equal(settingsLayers.tabOnTop, true, `settings are covered by the drawer: ${JSON.stringify(settingsLayers)}`);
        assert.equal(settingsLayers.workspaceInert, true);
        assert.equal(settingsLayers.shellInert, false, "settings must leave the sidebar interactive");
        assert.equal(settingsLayers.sidebarBlocked, false);

        await connection.evaluate('(window.__confirmPromise = window.confirmDialog("测试确认框", "确认"), true)');
        await waitFor(connection, 'document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "false"', 3000);
        const confirmLayers = await connection.evaluate(`(() => {
          const zIndex = (selector) => Number.parseInt(getComputedStyle(document.querySelector(selector)).zIndex, 10) || 0;
          const cancel = document.querySelector("#confirm-cancel");
          const box = cancel.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {
            confirm: zIndex("#confirm-modal"),
            settings: zIndex("#settings-modal"),
            cancelOnTop: Boolean(hit && cancel.contains(hit)),
            shellInert: document.querySelector(".app-shell")?.inert === true,
          };
        })()`);
        assert.ok(confirmLayers.confirm > confirmLayers.settings, `confirmation z-index ${confirmLayers.confirm} must beat settings ${confirmLayers.settings}`);
        assert.equal(confirmLayers.cancelOnTop, true, `the confirmation is buried behind settings: ${JSON.stringify(confirmLayers)}`);
        assert.equal(confirmLayers.shellInert, true, "blocking confirmations must inert the whole shell");
        await connection.evaluate('document.querySelector("#confirm-cancel").click()');
        await waitFor(connection, 'document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        const afterConfirm = await connection.evaluate(`({
          settingsOpen: document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false",
          shellInert: document.querySelector(".app-shell")?.inert === true,
          workspaceInert: document.querySelector(".workspace")?.inert === true,
          sidebarBlocked: document.querySelector(".sidebar")?.closest("[inert]") !== null,
          drawerOpen: document.querySelector("#workbench-dev")?.hidden === false,
        })`);
        assert.deepEqual(afterConfirm, { settingsOpen: true, shellInert: false, workspaceInert: true, sidebarBlocked: false, drawerOpen: true });
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        assert.equal(await connection.evaluate('document.querySelector(".app-shell")?.inert === false'), true);
        assert.equal(await connection.evaluate('document.querySelector(".workspace")?.inert === false'), true);
        await clickSelector(connection, "#workbench-dev-close");
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true', 3000);
        return `palette ${paletteLayers.palette} > drawer ${paletteLayers.drawer}, settings ${settingsLayers.settings} > drawer, confirm ${confirmLayers.confirm} > settings; controls hit-test on top, confirmation inerts the shell, cancel restores page-only inertness`;
      } finally {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
        const state = await connection.evaluate(`({
          confirm: document.querySelector("#confirm-modal")?.getAttribute("aria-hidden") === "false",
          settings: document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false",
          drawer: document.querySelector("#workbench-dev")?.hidden === false,
        })`).catch(() => ({}));
        if (state.confirm === true) await connection.evaluate('document.querySelector("#confirm-cancel")?.click()').catch(() => undefined);
        if (state.settings === true) await connection.evaluate('window.closeSettings?.()').catch(() => undefined);
        if (state.drawer === true) await connection.evaluate('document.querySelector("#workbench-dev-close")?.click()').catch(() => undefined);
        await sleep(120);
      }
    });

    await runCheck("settings-agent-layout", "Agent settings and shared layouts keep controls unclipped and rows filled", async () => {
      try {
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        await clickSelector(connection, "#settings-tab-agents");
        await waitFor(connection, 'document.querySelector("#settings-panel-agents")?.hidden === false && document.querySelector("#agent-page .agent-overview") !== null', 5000);
        await connection.evaluate(`window.renderGateways([{
          id: "magpie",
          running: true,
          installed: true,
          modelCount: 2,
          models: [
            { id: "my-provider/deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "my-provider", compatible: true, maxWindow: 1000000 },
            { id: "my-provider/openai/kimi-k3.2-flash", name: "Kimi K3.2 Flash", provider: "my-provider", compatible: true, maxWindow: 1048576 }
          ]
        }])`);
        await waitFor(connection, 'document.querySelector("#gateway-model") !== null && document.querySelector(".context-window-badge-row") !== null', 5000);
        await sleep(120);
        const measureAgent = async () => connection.evaluate(`(() => {
          const panel = document.querySelector('[data-settings-panel="agents"]');
          const overview = panel.querySelector(".agent-overview");
          const gateway = panel.querySelector(".gateway-layout");
          const controls = panel.querySelector(".gateway-controls");
          const model = panel.querySelector("#gateway-model");
          const apply = panel.querySelector("[data-gateway-apply]");
          const columns = (element) => {
            const value = getComputedStyle(element).gridTemplateColumns.trim();
            return value.length === 0 ? [] : value.split(/\\s+/).map((item) => Number.parseFloat(item));
          };
          const rectangle = (element) => {
            const box = element.getBoundingClientRect();
            return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
          };
          const overlaps = (first, second) => {
            const a = rectangle(first);
            const b = rectangle(second);
            return Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
              && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          };
          const clipped = [...panel.querySelectorAll("button, select, .context-window-fact")]
            .filter((element) => element.getClientRects().length > 0 && element.scrollWidth > element.clientWidth + 1)
            .map((element) => (element.id || element.textContent || element.tagName).trim().replace(/\\s+/g, " ").slice(0, 40));
          return {
            modelsNav: document.querySelector("#settings-tab-models")?.textContent?.trim() ?? "",
            modelsCardCount: panel.querySelectorAll(".agent-models-link, [data-open-models-settings]").length,
            modelsMentionInAgent: (panel.textContent ?? "").includes("模型与账号"),
            agentEyebrow: panel.querySelector(".c-page-header .c-eyebrow")?.textContent?.trim() ?? "",
            agentDescription: panel.querySelector(".c-page-header p")?.textContent?.trim() ?? "",
            overviewColumns: columns(overview).length,
            gatewayColumns: columns(gateway).length,
            gatewayWidths: columns(gateway),
            gatewayFits: rectangle(controls).right <= rectangle(panel.querySelector(".agent-gateway")).right + 1,
            modelApplyOverlap: model && apply ? overlaps(model, apply) : false,
            clipped,
            refreshActions: panel.querySelectorAll("[data-gateway-refresh]").length,
            headerRefreshActions: panel.querySelectorAll("[data-settings-refresh]").length,
            segmentedHeader: panel.querySelectorAll(".agent-section-head .c-segmented").length,
            statusBadges: panel.querySelectorAll(".agent-section-status .c-badge").length,
          };
        })()`);

        const wide = await measureAgent();
        assert.equal(wide.modelsNav, "模型与账号", `left settings navigation keeps the models entry: ${JSON.stringify(wide)}`);
        assert.equal(wide.modelsCardCount, 0, `Agent page must not repeat the models card: ${JSON.stringify(wide)}`);
        assert.equal(wide.modelsMentionInAgent, false, `Agent copy must not mention models & accounts: ${JSON.stringify(wide)}`);
        assert.equal(wide.agentEyebrow, "运行时", `Agent eyebrow should not repeat the title: ${JSON.stringify(wide)}`);
        assert.equal(wide.agentDescription, "云舟、Magpie 与 Worker 的连接。", `Agent description should stay short: ${JSON.stringify(wide)}`);
        assert.equal(wide.overviewColumns, 2, `Agent overview columns: ${JSON.stringify(wide)}`);
        assert.equal(wide.gatewayColumns, 2, `desktop gateway columns: ${JSON.stringify(wide)}`);
        assert.ok(Math.min(...wide.gatewayWidths) >= 300, `gateway columns are too narrow: ${JSON.stringify(wide)}`);
        assert.equal(wide.gatewayFits, true, `gateway controls escaped the card: ${JSON.stringify(wide)}`);
        assert.equal(wide.modelApplyOverlap, false);
        assert.deepEqual(wide.clipped, []);
        assert.equal(wide.refreshActions, 1);
        assert.equal(wide.headerRefreshActions, 0);
        assert.equal(wide.segmentedHeader, 0);
        assert.equal(wide.statusBadges, 1);
        const wideShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-agent-1440.png", baseline);

        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1240, height: 820, deviceScaleFactor: 1, mobile: false });
        await sleep(160);
        const compact = await measureAgent();
        assert.equal(compact.modelsCardCount, 0, `compact Agent page must not repeat the models card: ${JSON.stringify(compact)}`);
        assert.equal(compact.modelsMentionInAgent, false, `compact Agent copy must not mention models & accounts: ${JSON.stringify(compact)}`);
        assert.equal(compact.overviewColumns, 2, `compact Agent overview columns: ${JSON.stringify(compact)}`);
        assert.equal(compact.gatewayColumns, 1, `compact gateway should stack: ${JSON.stringify(compact)}`);
        assert.equal(compact.gatewayFits, true, `compact gateway controls escaped the card: ${JSON.stringify(compact)}`);
        assert.equal(compact.modelApplyOverlap, false);
        assert.deepEqual(compact.clipped, []);
        const compactShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-agent-1240.png", baseline);
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(120);

        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        await clickSelector(connection, "#schedule-open");
        await waitFor(connection, 'document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "false"', 3000);
        const timeField = await connection.evaluate(`(() => {
          const input = document.querySelector("#schedule-time");
          const rect = input.getBoundingClientRect();
          return { width: rect.width, scrollWidth: input.scrollWidth, clientWidth: input.clientWidth, value: input.value };
        })()`);
        assert.ok(timeField.width >= 110, `schedule time field is too narrow: ${JSON.stringify(timeField)}`);
        assert.ok(timeField.scrollWidth <= timeField.clientWidth + 1, `schedule time content is clipped: ${JSON.stringify(timeField)}`);
        await clickSelector(connection, "#schedule-close");
        await waitFor(connection, 'document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "true"', 3000);

        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        await clickSelector(connection, "#settings-tab-audit");
        await waitFor(connection, 'document.querySelector("#settings-panel-audit")?.hidden === false && document.querySelectorAll("#audit-root .au-stat").length >= 7', 8000);
        const auditRows = await connection.evaluate(`(() => {
          const stats = document.querySelector("#audit-root .au-stats");
          const statsBox = stats.getBoundingClientRect();
          const rows = new Map();
          for (const child of stats.children) {
            const box = child.getBoundingClientRect();
            const key = Math.round(box.top);
            const row = rows.get(key) ?? { left: box.left, right: box.right };
            row.left = Math.min(row.left, box.left);
            row.right = Math.max(row.right, box.right);
            rows.set(key, row);
          }
          return [...rows.values()].map((row) => ({ width: row.right - row.left, container: statsBox.width }));
        })()`);
        assert.ok(auditRows.length >= 2, `expected audit stats to wrap, got ${JSON.stringify(auditRows)}`);
        for (const row of auditRows) {
          assert.ok(row.width >= row.container - 2, `audit stat row leaves dead space: ${JSON.stringify(row)}`);
        }
        const auditShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-audit-stats.png", baseline);
        return `Agent wide ${wide.overviewColumns}/${wide.gatewayColumns} cols, compact ${compact.overviewColumns}/${compact.gatewayColumns} cols, no clipped controls; schedule time ${Math.round(timeField.width)}px unclipped; audit ${auditRows.length} rows fill width; screenshots ${wideShot.bytes}/${compactShot.bytes}/${auditShot.bytes} bytes`;
      } finally {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
        const open = await connection.evaluate(`({
          settings: document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false",
          schedule: document.querySelector("#schedule-modal")?.getAttribute("aria-hidden") === "false",
        })`).catch(() => ({}));
        if (open.schedule === true) await connection.evaluate('document.querySelector("#schedule-close")?.click()').catch(() => undefined);
        if (open.settings === true) await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
        await connection.evaluate("typeof window.refreshGateways === 'function' ? window.refreshGateways() : null").catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("workbench-polish", "workbench is a starter-only picker with usable blocked starters in both themes", async () => {
      const fixture = {
        generatedAt: "2026-12-26T08:00:00.000Z",
        deliverables: { total: 0, items: [] },
        starters: [
          { id: "deep-research", category: "research", title: "调研一个主题", description: "先收集来源，再汇总关键结论。", safety: "只读外部来源", available: false, blockedBy: ["模型网关", "联网搜索"] },
          { id: "weekly-plan", category: "planning", title: "整理本周计划", description: "把目标、承诺与待办收拢成清单。", safety: "只读取本地记录", available: false, blockedBy: ["模型网关"] },
          { id: "write-note", category: "document", title: "写一份本地简报", description: "整理当前工作区已有的文件。", safety: "只写本地工作区", available: true, blockedBy: [] },
        ],
        health: {
          view: {
            status: "degraded",
            headline: "运行时可用，但有降级项",
            generatedAt: "2026-12-26T08:00:00.000Z",
            metrics: [
              { id: "journal", label: "Journal", value: "可读", detail: "持久化状态可读取", tone: "ok" },
              { id: "first-token", label: "首字延迟", value: "1.2 s / 6.8 s", detail: "p50 / p95 · 42 个样本", tone: "warn" },
              { id: "tokens", label: "Token 总量", value: "12,345", detail: "42 次模型调用", tone: "ok" },
              { id: "cost", label: "网关成本", value: "$0.12", detail: "来自 usage.recorded 的累计值", tone: "ok" },
              { id: "queue", label: "并发队列", value: "1 / 3", detail: "等待 0 个回合", tone: "ok" },
              { id: "recovery", label: "恢复成功率", value: "75%", detail: "8 次决策 · 重跑 2", tone: "warn" },
              { id: "runs", label: "已结束 Run", value: "12", detail: "平均耗时 2.1 s", tone: "ok" },
              { id: "readiness", label: "产品就绪", value: "READY", detail: "检查于 2026-12-26T08:00:00.000Z", tone: "ok" },
            ],
            checks: Array.from({ length: 12 }, (_, index) => ({
              id: `check-${index}`,
              label: `检查项 ${index + 1}`,
              status: index < 10 ? "pass" : "degraded",
              tone: index < 10 ? "ok" : "warn",
              detail: `实测值 ${index + 1}`,
            })),
          },
        },
      };
      try {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(160);
        await connection.evaluate('window.openWorkbench()');
        await waitFor(connection, 'document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false" && state.workbenchLoading !== true && !(document.querySelector("#workbench-status")?.textContent ?? "").includes("正在读取")', 8000);
        await connection.evaluate(`window.renderWorkbench(${JSON.stringify(fixture)})`);
        await waitFor(connection, 'document.querySelector(".workbench-starter-banner") !== null && document.querySelectorAll("#workbench-starter-grid .workbench-starter").length === 3', 3000);
        const surface = await connection.evaluate(`({
          tabs: document.querySelectorAll("#workbench-modal [data-workbench-tab]").length,
          panels: document.querySelectorAll("#workbench-modal [data-workbench-panel]").length,
          deliverables: document.querySelector("#workbench-deliverable-list") !== null,
          health: document.querySelector("#workbench-health-summary") !== null,
          grid: document.querySelectorAll("#workbench-starter-grid .workbench-starter").length,
        })`);
        assert.equal(surface.tabs, 0, "the workbench page must not expose product tabs");
        assert.equal(surface.panels, 0);
        assert.equal(surface.deliverables, false, "the workbench no longer owns a deliverables gallery");
        assert.equal(surface.health, false, "the workbench no longer owns a health dashboard");
        assert.equal(surface.grid, 3, "the workbench directly shows its starter cards");

        await connection.evaluate('window.applyTheme("dark")');
        await waitFor(connection, 'document.documentElement.dataset.theme === "dark" && document.querySelector(".workbench-starter.is-blocked") !== null', 3000);
        const starterState = await connection.evaluate(`(() => {
          const blocked = document.querySelector(".workbench-starter.is-blocked");
          const cardStyle = getComputedStyle(blocked);
          const banner = document.querySelector(".workbench-starter-banner");
          const grid = document.querySelector("#workbench-starter-grid");
          const bannerBox = banner.getBoundingClientRect();
          const gridBox = grid.getBoundingClientRect();
          return {
            opacity: cardStyle.opacity,
            background: cardStyle.backgroundColor,
            bannerText: banner.textContent.replace(/\\s+/g, " ").trim(),
            bannerWidth: bannerBox.width,
            gridWidth: gridBox.width,
            button: banner.querySelector("button")?.textContent?.trim() ?? "",
            buttonDisabled: banner.querySelector("button")?.disabled === true,
          };
        })()`);
        const blockedLuminance = relativeLuminance(parseColor(starterState.background) ?? [255, 255, 255]);
        assert.equal(starterState.opacity, "1", "blocked starter cards should not become unreadable via whole-card opacity");
        assert.ok(blockedLuminance < 0.08, `blocked starter card is too light in dark mode: ${JSON.stringify(starterState)} luminance=${blockedLuminance.toFixed(3)}`);
        assert.equal(starterState.button, "打开设置");
        assert.equal(starterState.buttonDisabled, false);
        assert.match(starterState.bannerText, /模型网关/);
        assert.match(starterState.bannerText, /联网搜索/);
        assert.equal((starterState.bannerText.match(/模型网关/g) ?? []).length, 1, `prerequisite banner repeats shared requirements: ${starterState.bannerText}`);
        assert.ok(starterState.bannerWidth >= starterState.gridWidth - 16, `prerequisite banner is not full-width: ${JSON.stringify(starterState)}`);
        const starterAudit = await auditAccessibility(connection);
        assert.deepEqual(starterAudit.violations, [], `dark blocked starters accessibility: ${starterAudit.violations.join(" | ")}`);
        const starterShot = await captureScreenshot(connection, outputDirectory, screenshots, "workbench-starters-dark.png", baseline);

        await connection.evaluate('window.applyTheme("light")');
        await waitFor(connection, 'document.querySelector(".workbench-starter-banner button") !== null', 3000);
        await connection.evaluate('document.querySelector(".workbench-starter-banner button").click()');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-agents")?.hidden === false && document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "true"', 5000);
        return `starter-only workbench (${surface.grid} cards, 0 tabs/panels), dark blocked starters opacity 1 luminance ${blockedLuminance.toFixed(3)}, unique banner prerequisites, button opens Agent settings; screenshot ${starterShot.bytes} bytes`;
      } finally {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
        const state = await connection.evaluate(`({
          settings: document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false",
          workbench: document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false",
          dark: document.documentElement.dataset.theme === "dark",
        })`).catch(() => ({}));
        if (state.settings === true) await connection.evaluate('window.closeSettings?.()').catch(() => undefined);
        if (state.workbench === true) await connection.evaluate('window.closeWorkbench?.()').catch(() => undefined);
        if (state.dark === true) await connection.evaluate('window.applyTheme?.("light")').catch(() => undefined);
        await sleep(120);
      }
    });

    await runCheck("conversation-outcomes", "conversation renders video and HTML result effects inline without file diffs", async () => {
      try {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await connection.evaluate('window.closeSettings?.(); window.closeWorkbench?.(); selectSession("run-browser")');
        await waitFor(connection, 'localStorage.getItem("clone-ai:selected-session") === "run-browser" && document.querySelectorAll("#conversation-inner .outcome-result").length >= 2 && document.querySelector("#conversation-inner video.outcome-inline-video") !== null && document.querySelector("#conversation-inner iframe.outcome-inline-page") !== null', 10000);
        const outcomes = await connection.evaluate(`(() => {
          const root = document.querySelector("#conversation-inner");
          const cards = [...root.querySelectorAll(".outcome-result")].map((node) => ({
            kind: node.dataset.outcomeKind ?? "",
            text: (node.textContent || "").replace(/\\s+/g, " ").trim(),
            rect: node.getBoundingClientRect().toJSON(),
          }));
          const video = root.querySelector("video.outcome-inline-video");
          const frame = root.querySelector("iframe.outcome-inline-page");
          return {
            cards,
            video: video ? { controls: video.controls === true, src: video.getAttribute("src") || "" } : null,
            frame: frame ? {
              sandbox: frame.getAttribute("sandbox") || "",
              srcdoc: frame.getAttribute("srcdoc") || "",
              srcAttribute: frame.getAttribute("src"),
              height: Math.round(frame.getBoundingClientRect().height),
            } : null,
            workbenchOpen: document.querySelector("#workbench-modal")?.getAttribute("aria-hidden") === "false",
            runChangeCards: root.querySelectorAll(".run-change-card").length,
            changeChrome: [...root.querySelectorAll("button")].filter((button) => /查看差异|撤销本次/.test(button.textContent || "")).length,
            cardsText: cards.map((card) => card.text).join(" "),
            cardsInsideViewport: cards.every((card) => card.rect.left >= 0 && card.rect.right <= window.innerWidth && card.rect.width > 0),
          };
        })()`);
        assert.equal(outcomes.runChangeCards, 0, "conversation must not render file-change cards");
        assert.equal(outcomes.changeChrome, 0, "conversation must not show diff/undo file actions");
        assert.deepEqual(outcomes.cards.map((card) => card.kind).sort(), ["page", "video"], `only user-facing results belong in the conversation: ${JSON.stringify(outcomes.cards)}`);
        assert.match(outcomes.cardsText, /演示视频/);
        assert.match(outcomes.cardsText, /网页/);
        assert.doesNotMatch(outcomes.cardsText, /MentionPicker|weekly\.html|product-demo\.mp4|已修改|查看差异|撤销本次|\+[0-9]+|-?[0-9]+\s*行/);
        assert.equal(outcomes.cardsInsideViewport, true, "outcome cards must fit inside the viewport");
        assert.equal(outcomes.workbenchOpen, false, "structured results must render in place without opening the workbench");
        assert.equal(outcomes.video.controls, true, "video outcomes must use a native controls player");
        assert.ok(outcomes.video.src.startsWith("data:video/mp4;base64,"), `video outcome should render an inline video source: ${outcomes.video.src.slice(0, 32)}`);
        assert.equal(outcomes.frame.sandbox, "allow-scripts", "HTML outcomes must render in an opaque-origin sandbox");
        assert.equal(outcomes.frame.srcAttribute, null, "HTML previews should render from bounded srcdoc, not a file URL");
        assert.match(outcomes.frame.srcdoc, /Weekly report/);
        assert.ok(outcomes.frame.height >= 320, `page preview should be tall enough to show the result, got ${outcomes.frame.height}px`);
        const outcomeShot = await captureScreenshot(connection, outputDirectory, screenshots, "conversation-outcomes.png", baseline);

        await connection.evaluate('document.querySelector("#query")?.focus(); window.closeComposerChoice?.({ focus: false })');
        await clickSelector(connection, "#composer-choice-trigger");
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === false && document.querySelector("#composer-choice-trigger")?.getAttribute("aria-expanded") === "true"', 3000);
        const picker = await connection.evaluate(`(() => {
          const trigger = document.querySelector("#composer-choice-trigger");
          const menu = document.querySelector("#composer-choice-menu");
          const text = ((trigger?.textContent || " ") + " " + (menu?.textContent || " ")).replace(/\\s+/g, " ").trim();
          return {
            text,
            defaultWording: /默认模型|使用模型默认/.test(text),
            emptyModels: document.querySelectorAll('[data-composer-choice-model=""]').length,
            emptyEfforts: document.querySelectorAll('[data-composer-choice-effort=""]').length,
            modelRows: document.querySelectorAll("#composer-choice-models .composer-choice-item").length,
            effortRows: document.querySelectorAll("#composer-choice-efforts .composer-choice-item").length,
            triggerText: (trigger?.textContent || "").replace(/\\s+/g, " ").trim(),
          };
        })()`);
        assert.equal(picker.defaultWording, false, `composer picker leaked default wording: ${picker.text}`);
        assert.equal(picker.emptyModels, 0, "model picker must not offer an empty default row");
        assert.equal(picker.emptyEfforts, 0, "effort picker must not offer an empty default row");
        assert.ok(picker.modelRows > 0 && picker.effortRows > 0, `composer picker should show explicit choices: ${JSON.stringify(picker)}`);
        assert.ok(picker.triggerText.length > 0 && !/选择模型|选择强度/.test(picker.triggerText), `available model should resolve to a concrete trigger label: ${picker.triggerText}`);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === true', 3000);
        return `2 inline results (video + page, code filtered, no file-diff chrome), <video controls> ${outcomes.video.src.length} char data URL, sandboxed iframe ${outcomes.frame.height}px without opening the workbench; composer picker ${picker.modelRows}/${picker.effortRows} explicit rows with no empty default option or default wording; screenshot ${outcomeShot.bytes} bytes`;
      } finally {
        await connection.evaluate('window.closeWorkbench?.(); window.closeComposerChoice?.({ focus: false });').catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("navigation-journey", "settings, audit trace, palette jump and workbench tabs work across views", async () => {
      const errorsBefore = consoleErrors.length;
      try {
        const initial = await connection.evaluate(`({
          title: document.querySelector("#session-title")?.textContent?.trim() ?? "",
          selected: localStorage.getItem("clone-ai:selected-session") ?? "",
          theme: document.documentElement.dataset.theme ?? "",
          conversation: document.querySelector("#conversation-inner") instanceof HTMLElement,
        })`);
        assert.equal(initial.theme, "light");
        assert.equal(initial.selected, "run-browser", `expected the seeded run session, got ${initial.selected}`);
        assert.ok(initial.title.length > 0, "the initial session title is empty");
        assert.equal(initial.conversation, true);

        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        await waitFor(connection, 'document.querySelector(".settings-dialog")?.contains(document.activeElement) === true', 3000);
        await clickSelector(connection, "#settings-tab-audit");
        await waitFor(connection, 'document.querySelector("#settings-panel-audit")?.hidden === false && document.querySelector("#settings-tab-audit")?.getAttribute("aria-selected") === "true" && document.activeElement?.id === "settings-tab-audit"', 5000);
        await waitFor(connection, `document.querySelector('[data-au-view="runs"]') !== null`, 8000);
        await clickSelector(connection, '[data-au-view="runs"]');
        await waitFor(connection, `document.querySelector('[data-au-run="run-browser"]') !== null`, 8000);
        await clickSelector(connection, '[data-au-run="run-browser"]');
        await waitFor(connection, 'document.querySelector(".au-detail")?.textContent?.includes("run-browser") === true && document.querySelector(".au-detail")?.textContent?.includes("src/features/MentionPicker.ts") === true', 5000);
        const detailText = await connection.evaluate('document.querySelector(".au-detail").textContent.replace(/\\s+/g, " ").trim()');
        assert.match(detailText, /wrote src\/features\/MentionPicker\.ts/);
        await clickSelector(connection, '[data-au-trace="run-browser"]');
        await waitFor(connection, 'document.querySelectorAll("#audit-root .au-trace .au-trace-item").length >= 3 && (document.querySelector("#audit-root .au-trace")?.textContent ?? "").includes("Agent 调用工具") && (document.querySelector("#audit-root .au-trace")?.textContent ?? "").includes("记录证据")', 8000);
        const traceCount = await connection.evaluate('document.querySelectorAll("#audit-root .au-trace .au-trace-item").length');
        const auditLight = await auditAccessibility(connection);
        assert.deepEqual(auditLight.violations, [], `audit detail light accessibility: ${auditLight.violations.join(" | ")}`);
        const auditLightShot = await captureScreenshot(connection, outputDirectory, screenshots, "navigation-audit-light.png", baseline);

        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true" && document.activeElement?.id === "query"', 3000);
        await pressKey(connection, "k", { code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false" && document.activeElement?.id === "command-palette-input"', 5000);
        await connection.send("Input.insertText", { text: "暗色" });
        await waitFor(connection, `document.querySelector('[data-command-id="theme-dark"]') !== null`, 3000);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, 'document.documentElement.dataset.theme === "dark" && document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "true"', 5000);
        await sleep(200);
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        await waitFor(connection, 'document.querySelector("#settings-panel-audit")?.hidden === false && document.querySelector(".au-detail")?.textContent?.includes("run-browser") === true && document.querySelectorAll("#audit-root .au-trace .au-trace-item").length >= 3', 8000);
        const auditDark = await auditAccessibility(connection);
        assert.deepEqual(auditDark.violations, [], `audit detail dark accessibility: ${auditDark.violations.join(" | ")}`);
        const auditDarkShot = await captureScreenshot(connection, outputDirectory, screenshots, "navigation-audit-dark.png", baseline);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true" && document.activeElement?.id === "query"', 3000);

        await pressKey(connection, "k", { code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false" && document.activeElement?.id === "command-palette-input"', 5000);
        await connection.send("Input.insertText", { text: "main-agent-conversation" });
        await waitFor(connection, `document.querySelector('[data-command-id="session-main-agent-conversation"]') !== null`, 3000);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "true" && document.querySelector(\'[data-session="main-agent-conversation"]\')?.getAttribute("aria-current") === "true"', 5000);
        await waitFor(connection, 'document.querySelectorAll("#conversation-inner .log-entry").length === 1 && (document.querySelector("#conversation-inner")?.textContent ?? "").includes("巡检结论")', 8000);
        const conversation = await connection.evaluate(`({
          title: document.querySelector("#session-title")?.textContent?.trim() ?? "",
          sidebarTitle: document.querySelector('[data-session="main-agent-conversation"] .session-title')?.textContent?.trim() ?? "",
          logEntries: document.querySelectorAll("#conversation-inner .log-entry").length,
          inert: document.querySelector(".app-shell")?.inert === true,
          paletteOpen: document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false",
        })`);
        assert.equal(conversation.logEntries, 1);
        assert.equal(conversation.title, "巡检浏览器导航", `topbar leaked the attachment manifest: ${conversation.title}`);
        assert.equal(conversation.sidebarTitle, "巡检浏览器导航", `sidebar leaked the attachment manifest: ${conversation.sidebarTitle}`);
        assert.equal(conversation.inert, false);
        assert.equal(conversation.paletteOpen, false);
        const settledAttachments = await connection.evaluate(`({
          chips: [...document.querySelectorAll("#conversation-inner .turn-query-attachments .message-attachment-doc")].map((node) => node.textContent.replace(/\\s+/g, " ").trim()),
          raw: (document.querySelector("#conversation-inner")?.textContent ?? "").includes("attached documents"),
        })`);
        assert.equal(settledAttachments.raw, false, "settled turn leaked the raw English attachment manifest");
        assert.equal(settledAttachments.chips.length, 2, `settled attachments: ${JSON.stringify(settledAttachments)}`);
        assert.match(settledAttachments.chips.join(" "), /巡检说明\.md/);
        assert.match(settledAttachments.chips.join(" "), /420 字符/);
        assert.match(settledAttachments.chips.join(" "), /采集明细, 第一版\.csv/);
        assert.match(settledAttachments.chips.join(" "), /1,280 字符 · 已截断/);
        const conversationDark = await auditAccessibility(connection);
        assert.deepEqual(conversationDark.violations, [], `conversation dark accessibility: ${conversationDark.violations.join(" | ")}`);
        assert.equal(await connection.evaluate('getComputedStyle(document.querySelector("#conversation-inner .log-entry")).backgroundColor'), "rgba(0, 0, 0, 0)", "dark conversation entries must stay in the transparent reading flow");
        const conversationDarkShot = await captureScreenshot(connection, outputDirectory, screenshots, "navigation-conversation-dark.png", baseline);

        await clickSelector(connection, "#workbench-dev-toggle");
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "true"', 3000);
        await clickSelector(connection, '[data-workbench-dev-tab="files"]');
        await waitFor(connection, 'document.querySelector("#workbench-tab-files")?.getAttribute("aria-selected") === "true" && document.activeElement?.id === "workbench-tab-files" && document.querySelector("#workbench-panel-files")?.hidden === false && document.querySelectorAll("#workbench-file-list .workbench-item").length > 0', 5000);
        await pressKey(connection, "ArrowRight", { code: "ArrowRight", windowsVirtualKeyCode: 39 });
        await waitFor(connection, 'document.querySelector("#workbench-panel-trace")?.hidden === false && document.activeElement?.id === "workbench-tab-trace" && document.querySelectorAll("#workbench-trace-list .workbench-item").length > 0', 5000);
        const workbench = await connection.evaluate(`({
          selected: document.querySelector('.workbench-dev-tabs [role="tab"][aria-selected="true"]')?.id ?? "",
          tabs: [...document.querySelectorAll('.workbench-dev-tabs [role="tab"]')].map((tab) => tab.dataset.workbenchDevTab ?? ""),
          files: document.querySelectorAll("#workbench-file-list .workbench-item").length,
          changesPanel: document.querySelector("#workbench-panel-changes") !== null,
          traces: document.querySelectorAll("#workbench-trace-list .workbench-item").length,
        })`);
        assert.equal(workbench.selected, "workbench-tab-trace");
        assert.deepEqual(workbench.tabs, ["files", "trace", "commands"]);
        assert.ok(workbench.files > 0);
        assert.equal(workbench.changesPanel, false);
        assert.ok(workbench.traces > 0);
        await pressKey(connection, "ArrowRight", { code: "ArrowRight", windowsVirtualKeyCode: 39 });
        await waitFor(connection, 'document.querySelector("#workbench-panel-commands")?.hidden === false && document.activeElement?.id === "workbench-tab-commands" && (document.querySelector("#workbench-commands")?.textContent ?? "").includes("白名单命令") && !(document.querySelector("#workbench-commands")?.textContent ?? "").includes("正在读取")', 5000);
        const commandsAudit = await auditAccessibility(connection);
        assert.deepEqual(commandsAudit.violations, [], `workbench commands accessibility: ${commandsAudit.violations.join(" | ")}`);
        const commandsTab = await connection.evaluate(`({
          selected: document.querySelector('.workbench-dev-tabs [role="tab"][aria-selected="true"]')?.id ?? "",
          text: (document.querySelector("#workbench-commands")?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 120),
        })`);
        assert.equal(commandsTab.selected, "workbench-tab-commands");
        assert.match(commandsTab.text, /白名单命令/);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true && document.activeElement?.id === "workbench-dev-toggle"', 3000);

        await focusComposer(connection);
        await connection.send("Input.insertText", { text: "/theme light" });
        await waitFor(connection, 'document.querySelector("#slash-menu")?.hidden === false && (document.querySelector("#slash-menu")?.textContent ?? "").includes("/theme light")', 5000);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, 'document.documentElement.dataset.theme === "light"', 5000);
        await sleep(220);
        const conversationLight = await auditAccessibility(connection);
        assert.deepEqual(conversationLight.violations, [], `conversation light accessibility: ${conversationLight.violations.join(" | ")}`);
        const conversationLightShot = await captureScreenshot(connection, outputDirectory, screenshots, "navigation-conversation-light.png", baseline);
        await focusComposer(connection);
        const final = await connection.evaluate(`({
          focus: document.activeElement?.id ?? "",
          settingsOpen: document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false",
          paletteOpen: document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false",
          workbenchOpen: document.querySelector("#workbench-dev")?.hidden === false,
          theme: document.documentElement.dataset.theme ?? "",
        })`);
        assert.equal(final.focus, "query");
        assert.equal(final.settingsOpen, false);
        assert.equal(final.paletteOpen, false);
        assert.equal(final.workbenchOpen, false);
        assert.equal(final.theme, "light");
        assert.equal(consoleErrors.length, errorsBefore, `runtime errors during navigation: ${consoleErrors.slice(errorsBefore).join(" | ")}`);
        return `settings shortcut + audit tab focus, run-browser detail (${traceCount} trace items), dark theme via palette, palette jump to main-agent-conversation (${conversation.logEntries} log entry), workbench tabs ${workbench.files} files/${workbench.traces} traces/${commandsAudit.checked} commands text nodes via click and arrow keys, audits: audit light ${auditLight.checked}, audit dark ${auditDark.checked}, conversation dark ${conversationDark.checked}, conversation light ${conversationLight.checked}; screenshots ${auditLightShot.bytes}/${auditDarkShot.bytes}/${conversationDarkShot.bytes}/${conversationLightShot.bytes} bytes${assertBaselineDifference(auditLightShot, "navigation-audit-light.png")}${assertBaselineDifference(auditDarkShot, "navigation-audit-dark.png")}${assertBaselineDifference(conversationDarkShot, "navigation-conversation-dark.png")}${assertBaselineDifference(conversationLightShot, "navigation-conversation-light.png")}`;
      } finally {
        const openState = await connection.evaluate(`({
          palette: document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false",
          settings: document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false",
          workbench: document.querySelector("#workbench-dev")?.hidden === false,
          dark: document.documentElement.dataset.theme === "dark",
        })`).catch(() => ({}));
        if (openState.palette === true) await connection.evaluate("window.closeCommandPalette?.()").catch(() => undefined);
        if (openState.settings === true) await connection.evaluate("window.closeSettings?.()").catch(() => undefined);
        if (openState.workbench === true) await connection.evaluate('document.querySelector("#workbench-dev-close")?.click()').catch(() => undefined);
        if (openState.dark === true) await connection.evaluate('window.applyTheme?.("light")').catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("session-title-actions", "topbar edits the title inline and the Codex-style sidebar menu copies, forks, marks unread and pins", async () => {
      const originalTitle = "巡检浏览器导航";
      const fetchJson = async (path) => {
        const response = await fetch(`${server.url}${path}`, { headers: { authorization: `Bearer ${server.token}` } });
        assert.equal(response.status, 200, `${path} should answer 200`);
        return response.json();
      };
      try {
        await connection.evaluate('window.closeSessionContextMenu?.({ restoreFocus: false }); window.applyTheme("light");');
        await clickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, `document.querySelector("#session-title")?.textContent === ${JSON.stringify(originalTitle)}`, 5000);

        await clickSelector(connection, "#session-title-button");
        await waitFor(connection, 'document.querySelector("#session-title-input")?.hidden === false && document.activeElement?.id === "session-title-input"', 3000);
        await connection.evaluate(`(() => {
          const input = document.querySelector("#session-title-input");
          input.value = "顶部手动标题";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, `document.querySelector("#session-title")?.textContent === "顶部手动标题" && document.querySelector('[data-session="main-agent-conversation"] .session-title')?.textContent === "顶部手动标题"`, 5000);
        assert.equal((await fetchJson("/api/sessions/main-agent-conversation")).title, "顶部手动标题");

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false && document.querySelectorAll("#session-context-menu > .session-context-menu-entry > .session-context-menu-item").length === 6', 3000);
        const initialItems = await connection.evaluate(`([...document.querySelectorAll("#session-context-menu > .session-context-menu-entry > .session-context-menu-item")].map((item) => ({
          label: item.querySelector(".session-context-menu-label")?.textContent?.trim() ?? "",
          key: item.querySelector(".session-context-menu-key")?.textContent?.trim() ?? "",
          icon: Boolean(item.querySelector(".session-context-menu-icon svg")),
          submenu: item.getAttribute("aria-haspopup") === "menu",
        })))`);
        assert.deepEqual(initialItems.map((item) => item.label), ["置顶", "重命名", "复制", "标记为未读", "分叉", "从列表隐藏"]);
        assert.deepEqual(initialItems.map((item) => item.key), ["P", "R", "C", "U", "F", "A"]);
        assert.equal(initialItems.every((item) => item.icon), true, "every context menu item must have a leading icon");
        assert.deepEqual(initialItems.map((item) => item.submenu), [false, false, true, false, true, false]);
        assert.equal(await connection.evaluate('document.querySelectorAll("#session-context-menu .session-context-menu-divider").length'), 2);
        const initialMenu = initialItems.map((item) => item.label);
        await pressKey(connection, "ArrowDown", { code: "ArrowDown", windowsVirtualKeyCode: 40 });
        await pressKey(connection, "ArrowDown", { code: "ArrowDown", windowsVirtualKeyCode: 40 });
        assert.equal(await connection.evaluate('document.activeElement?.dataset?.sessionMenuAction === "copy"'), true, "arrow keys must reach the Copy submenu trigger");
        await pressKey(connection, "ArrowRight", { code: "ArrowRight", windowsVirtualKeyCode: 39 });
        await waitFor(connection, 'document.querySelector(".session-context-submenu:not([hidden])") !== null && document.activeElement?.dataset?.sessionMenuAction === "copy-markdown"', 3000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector(".session-context-submenu:not([hidden])") === null && document.activeElement?.dataset?.sessionMenuAction === "copy"', 3000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === true', 3000);
        assert.equal(
          await connection.evaluate('document.activeElement?.dataset?.session === "main-agent-conversation"'),
          true,
          "closing the context menu with Escape must restore focus to the session row",
        );

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        await clickSelector(connection, '[data-session-menu-action="unread"]');
        await waitFor(connection, 'document.querySelector(\'.session-item.is-unread[data-session-row="main-agent-conversation"] .session-unread-dot\') !== null && JSON.parse(localStorage.getItem("clone-ai:unread-sessions") || "[]").includes("main-agent-conversation")', 3000);
        await clickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector(\'.session-item[data-session-row="main-agent-conversation"]\')?.classList.contains("is-unread") === false', 3000);

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        assert.equal(await connection.evaluate('document.activeElement?.dataset?.sessionMenuAction === "pin" && document.activeElement?.dataset?.sessionMenuKey === "P"'), true, "the first menu item must expose the P shortcut");
        await pressKey(connection, "p", { code: "KeyP", windowsVirtualKeyCode: 80 });
        await waitFor(connection, 'document.querySelector(".session-group-pinned")?.textContent?.trim() === "已置顶" && document.querySelector(\'.session-item.is-pinned[data-session-row="main-agent-conversation"]\') !== null', 5000);
        const pinnedDashboard = await fetchJson("/api/dashboard");
        assert.equal(pinnedDashboard.sessions.find((session) => session.id === "main-agent-conversation")?.pinned, true);

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        const pinnedMenu = await connection.evaluate('[...document.querySelectorAll("#session-context-menu > .session-context-menu-entry > .session-context-menu-item .session-context-menu-label")].map((item) => item.textContent.trim())');
        assert.deepEqual(pinnedMenu, ["取消置顶", "重命名", "复制", "标记为未读", "分叉", "从列表隐藏"]);
        await clickSelector(connection, '[data-session-menu-action="copy"]');
        await waitFor(connection, 'document.querySelector(".session-context-menu-entry.is-submenu-open .session-context-submenu:not([hidden])") !== null && document.querySelector(\'[data-session-menu-action="copy"]\')?.getAttribute("aria-expanded") === "true"', 3000);
        const copyMenu = await connection.evaluate('[...document.querySelectorAll(".session-context-submenu:not([hidden]) .session-context-menu-label")].map((item) => item.textContent.trim())');
        assert.deepEqual(copyMenu, ["复制为 Markdown", "复制最后一条回复", "复制会话 ID"]);
        const copyKeys = await connection.evaluate('[...document.querySelectorAll(".session-context-submenu:not([hidden]) .session-context-menu-key")].map((item) => item.textContent.trim())');
        assert.deepEqual(copyKeys, ["M", "L", "I"]);
        const submenuAudit = await auditAccessibility(connection);
        assert.deepEqual(submenuAudit.violations, [], `session submenu accessibility: ${submenuAudit.violations.join(" | ")}`);
        const menuShot = await captureScreenshot(connection, outputDirectory, screenshots, "session-title-actions.png", baseline);
        await connection.evaluate(`(() => {
          window.__copiedText = [];
          window.__originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard") ?? null;
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => { window.__copiedText.push(String(text)); } },
          });
        })()`);
        await clickSelector(connection, '[data-session-menu-action="copy-markdown"]');
        await waitFor(connection, 'window.__copiedText?.length === 1', 3000);
        const copiedMarkdown = await connection.evaluate('window.__copiedText[0]');
        assert.match(copiedMarkdown, /^# 顶部手动标题/);
        assert.match(copiedMarkdown, /## Clone AI/);
        assert.match(copiedMarkdown, /## 巡检结论/);

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        await clickSelector(connection, '[data-session-menu-action="copy"]');
        await waitFor(connection, 'document.querySelector(".session-context-submenu:not([hidden])") !== null', 3000);
        await clickSelector(connection, '[data-session-menu-action="copy-last-reply"]');
        await waitFor(connection, 'window.__copiedText?.length === 2', 3000);
        assert.equal(await connection.evaluate('window.__copiedText[1]'), "## 巡检结论\n\n已完成跨视图导航准备。");

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        await clickSelector(connection, '[data-session-menu-action="rename"]');
        await waitFor(connection, 'document.querySelector(\'[data-session-title-input="main-agent-conversation"]\') instanceof HTMLInputElement && document.activeElement?.matches("[data-session-title-input]") === true', 3000);
        await connection.evaluate(`(() => {
          const input = document.querySelector('[data-session-title-input="main-agent-conversation"]');
          input.value = "侧栏重命名";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, `document.querySelector("#session-title")?.textContent === "侧栏重命名" && document.querySelector('[data-session="main-agent-conversation"] .session-title')?.textContent === "侧栏重命名"`, 5000);
        assert.equal((await fetchJson("/api/sessions/main-agent-conversation")).title, "侧栏重命名");

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        await clickSelector(connection, '[data-session-menu-action="pin"]');
        await waitFor(connection, 'document.querySelector(".session-group-pinned") === null && document.querySelector(".session-item.is-pinned") === null', 5000);
        assert.equal((await fetchJson("/api/dashboard")).sessions.find((session) => session.id === "main-agent-conversation")?.pinned, undefined);

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        await clickSelector(connection, '[data-session-menu-action="fork"]');
        await waitFor(connection, 'document.querySelector(".session-context-submenu:not([hidden])") !== null', 3000);
        const forkMenu = await connection.evaluate('[...document.querySelectorAll(".session-context-submenu:not([hidden]) .session-context-menu-label")].map((item) => item.textContent.trim())');
        assert.deepEqual(forkMenu, ["从最新回合分叉", "从首个回合分叉"]);
        const forkKeys = await connection.evaluate('[...document.querySelectorAll(".session-context-submenu:not([hidden]) .session-context-menu-key")].map((item) => item.textContent.trim())');
        assert.deepEqual(forkKeys, ["F", "S"]);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false && document.querySelector(".session-context-submenu:not([hidden])") === null && document.activeElement?.dataset?.sessionMenuAction === "fork"', 3000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === true && document.activeElement?.dataset?.session === "main-agent-conversation"', 3000);

        await rightClickSelector(connection, '[data-session="main-agent-conversation"]');
        await waitFor(connection, 'document.querySelector("#session-context-menu")?.hidden === false', 3000);
        await clickSelector(connection, '[data-session-menu-action="rename"]');
        await waitFor(connection, 'document.activeElement?.matches("[data-session-title-input]") === true', 3000);
        await connection.evaluate(`(() => {
          const input = document.querySelector('[data-session-title-input="main-agent-conversation"]');
          input.value = ${JSON.stringify(originalTitle)};
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await pressKey(connection, "Enter", { windowsVirtualKeyCode: 13 });
        await waitFor(connection, `document.querySelector("#session-title")?.textContent === ${JSON.stringify(originalTitle)} && document.querySelector('[data-session="main-agent-conversation"] .session-title')?.textContent === ${JSON.stringify(originalTitle)}`, 5000);
        assert.equal((await fetchJson("/api/sessions/main-agent-conversation")).title, originalTitle);
        return `inline topbar edit persisted; grouped menu [${initialMenu.join(" / ")}] with icons, shortcuts, Copy/Fork submenus, unread state and P shortcut verified; copy actions preserved Markdown and last reply; Escape restored submenu and row focus; screenshot ${menuShot.bytes} bytes`;
      } finally {
        await connection.evaluate(`(() => {
          window.closeSessionContextMenu?.({ restoreFocus: false });
          window.setSessionUnread?.("main-agent-conversation", false, { announceChange: false });
          if (window.__originalClipboardDescriptor) Object.defineProperty(navigator, "clipboard", window.__originalClipboardDescriptor);
          else delete navigator.clipboard;
          window.__originalClipboardDescriptor = null;
        })()`).catch(() => undefined);
        await fetch(`${server.url}/api/sessions/main-agent-conversation`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
          body: JSON.stringify({ title: originalTitle, pinned: false }),
        }).catch(() => undefined);
        await connection.evaluate('window.refresh?.({ preserveScroll: false })').catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("mobile-layout", "the mobile viewport has no overflow and a working sidebar toggle", async () => {
      await connection.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await connection.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await connection.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }] });
      await sleep(300);
      const before = await connection.evaluate(`(() => {
        const button = document.querySelector("#menu-open");
        const rect = button.getBoundingClientRect();
        const composer = document.querySelector(".composer").getBoundingClientRect();
        const composerWrap = document.querySelector(".composer-wrap").getBoundingClientRect();
        const scrollBottom = document.querySelector("#scroll-bottom").getBoundingClientRect();
        const sessionDelete = document.querySelector(".session-delete");
        const voice = document.querySelector("#voice-input");
        const voiceRect = voice ? voice.getBoundingClientRect() : { width: 0, height: 0 };
        const voiceStyle = voice ? getComputedStyle(voice) : null;
        const choice = document.querySelector(".composer-choice-trigger");
        const choiceRect = choice ? choice.getBoundingClientRect() : { width: 0, height: 0 };
        const choiceLabel = document.querySelector("#composer-choice-model-label");
        const choiceLabelRect = choiceLabel ? choiceLabel.getBoundingClientRect() : { height: 0 };
        const actionWidths = ["#attach", "#voice-input", "#submit"].map((selector) => Math.round(document.querySelector(selector)?.getBoundingClientRect().width ?? 0));
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          menuVisible: rect.width > 0 && rect.height > 0,
          expanded: button.getAttribute("aria-expanded"),
          bodyOpen: document.body.classList.contains("sidebar-open"),
          composerBottom: composer.bottom,
          composerTop: composerWrap.top,
          scrollBottomBottom: scrollBottom.bottom,
          composerOffset: Number.parseFloat(getComputedStyle(document.querySelector(".workspace")).getPropertyValue("--composer-offset")) || 0,
          composerHintDisplay: getComputedStyle(document.querySelector(".composer-hint")).display,
          newKeyDisplay: getComputedStyle(document.querySelector(".new-session kbd")).display,
          hoverNone: matchMedia("(hover: none)").matches,
          sessionDeleteOpacity: sessionDelete ? getComputedStyle(sessionDelete).opacity : "missing",
          viewportHeight: window.innerHeight,
          choiceVisible: Boolean(choice && choiceRect.width > 0 && choiceRect.height > 0),
          choiceWidth: Math.round(choiceRect.width),
          choiceHeight: Math.round(choiceRect.height),
          choiceLabelHeight: Math.round(choiceLabelRect.height),
          actionWidths,
          voiceVisible: Boolean(voice && voiceRect.width > 0 && voiceRect.height > 0 && voiceStyle?.display !== "none" && voiceStyle?.visibility !== "hidden" && !voice.closest("[hidden]")),
          voiceWidth: Math.round(voiceRect.width),
          voiceHeight: Math.round(voiceRect.height),
        };
      })()`);
      assert.ok(before.overflow <= 1, `horizontal overflow: ${before.overflow}px`);
      assert.ok(before.composerBottom <= before.viewportHeight + 1, `composer bottom ${before.composerBottom} exceeds viewport ${before.viewportHeight}`);
      assert.ok(before.composerOffset >= 80, `composer offset was not measured: ${before.composerOffset}`);
      assert.ok(before.scrollBottomBottom <= before.composerTop - 8, `scroll-to-bottom button overlaps composer: ${JSON.stringify(before)}`);
      assert.equal(before.composerHintDisplay, "none");
      assert.equal(before.newKeyDisplay, "none");
      assert.equal(before.hoverNone, true, "mobile emulation should expose touch-style hover: none");
      assert.equal(before.sessionDeleteOpacity, "1", "touch-only session delete must be visible without hover");
      assert.equal(before.choiceVisible, true, "combined model/effort trigger should stay visible on mobile");
      assert.ok(before.choiceWidth > 80 && before.choiceWidth < 230, `mobile model/effort trigger width ${before.choiceWidth} should stay compact`);
      assert.ok(before.choiceLabelHeight > 0 && before.choiceLabelHeight <= 24, `mobile model label wrapped: ${before.choiceLabelHeight}`);
      assert.deepEqual(before.actionWidths, [44, 44, 44], "coarse-pointer composer actions should share 44px hit targets");
      assert.equal(before.voiceVisible, true, "voice button should stay visible on mobile");
      assert.ok(before.voiceWidth >= 44 && before.voiceHeight >= 44, `mobile voice button should be at least 44×44, got ${before.voiceWidth}×${before.voiceHeight}`);
      assert.equal(before.menuVisible, true);
      assert.equal(before.expanded, "false");
      assert.equal(before.bodyOpen, false);
      await connection.evaluate('window.announce("移动端提示测试")');
      await sleep(80);
      const mobileToast = await connection.evaluate(`(() => {
        const notice = document.querySelector("#notice").getBoundingClientRect();
        const wrap = document.querySelector(".composer-wrap").getBoundingClientRect();
        const overlaps = Math.min(notice.right, wrap.right) - Math.max(notice.left, wrap.left) > 1
          && Math.min(notice.bottom, wrap.bottom) - Math.max(notice.top, wrap.top) > 1;
        return { top: notice.top, bottom: notice.bottom, composerTop: wrap.top, overlaps, visible: document.querySelector("#notice").classList.contains("visible") };
      })()`);
      assert.equal(mobileToast.visible, true);
      assert.equal(mobileToast.overlaps, false, `mobile toast overlaps composer: ${JSON.stringify(mobileToast)}`);
      await connection.evaluate('(() => { const notice = document.querySelector("#notice"); clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; })()');
      await connection.evaluate('document.querySelector("#menu-open").click()');
      await waitFor(connection, 'document.body.classList.contains("sidebar-open") === true && document.querySelector("#menu-open").getAttribute("aria-expanded") === "true"', 3000);
      await connection.evaluate('document.querySelector("#sidebar-backdrop").click()');
      await waitFor(connection, 'document.body.classList.contains("sidebar-open") === false && document.querySelector("#menu-open").getAttribute("aria-expanded") === "false"', 3000);
      await clickSelector(connection, "#composer-choice-trigger");
      await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === false', 3000);
      const mobilePicker = await connection.evaluate(`(() => {
        const menu = document.querySelector("#composer-choice-menu").getBoundingClientRect();
        const trigger = document.querySelector("#composer-choice-trigger").getBoundingClientRect();
        return {
          left: menu.left,
          right: menu.right,
          bottom: menu.bottom,
          triggerTop: trigger.top,
          width: window.innerWidth,
        };
      })()`);
      assert.ok(mobilePicker.left >= 0 && mobilePicker.right <= mobilePicker.width, `mobile picker column overflows viewport: ${JSON.stringify(mobilePicker)}`);
      assert.ok(mobilePicker.bottom <= mobilePicker.triggerTop + 1, "mobile picker column should open above the composer");
      await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
      await waitFor(connection, 'document.querySelector("#composer-choice-menu")?.hidden === true', 3000);
      await connection.evaluate('document.querySelector("#workbench-dev-toggle").click()');
      await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false && document.querySelector("#workbench-dev-backdrop")?.hidden === false', 3000);
      const drawer = await connection.evaluate(`(() => {
        const rect = document.querySelector("#workbench-dev").getBoundingClientRect();
        return { width: Math.round(rect.width), viewport: window.innerWidth };
      })()`);
      assert.ok(drawer.width <= drawer.viewport && drawer.width >= 360, `workbench drawer width ${drawer.width} in viewport ${drawer.viewport}`);
      await connection.evaluate('document.querySelector("#workbench-dev-backdrop").click()');
      await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "false"', 3000);
      const mobileShot = await captureScreenshot(connection, outputDirectory, screenshots, "mobile-light.png", baseline);
      const mobileImage = decodePng(mobileShot.buffer);
      assert.equal(mobileImage.width, 390);
      assert.equal(mobileImage.height, 844);
      const mobileCanvas = assertRegionColor(mobileImage, { x: 240, y: 500, width: 100, height: 100 }, [255, 255, 255], 6, "mobile canvas");
      return `no overflow; toast clears composer; composer offset ${Math.round(before.composerOffset)}px; hint and keycap hidden; touch delete visible; sidebar and workbench drawers toggled open and closed; mobile-light.png (${mobileShot.bytes} bytes, canvas ${mobileCanvas})${assertBaselineDifference(mobileShot, "mobile-light.png")}`;
    });

    await runCheck("settings-mobile-layout", "mobile settings collapse navigation and keep the Agent page readable", async () => {
      try {
        await connection.evaluate('window.openSettings(); window.selectSettingsSection("agents");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-agents")?.hidden === false', 5000);
        await connection.evaluate(`window.renderGateways([{
          id: "magpie",
          running: true,
          installed: true,
          modelCount: 1,
          models: [{ id: "my-provider/deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "my-provider", compatible: true, maxWindow: 1000000 }]
        }])`);
        await waitFor(connection, 'document.querySelector("#gateway-model") !== null && document.querySelector(".context-window-badge-row") !== null', 5000);
        await sleep(120);
        const mobileSettings = await connection.evaluate(`(() => {
          const panel = document.querySelector('[data-settings-panel="agents"]');
          const shell = document.querySelector(".settings-shell");
          const nav = document.querySelector(".settings-nav");
          const content = document.querySelector(".settings-content");
          const columns = (element) => {
            const value = getComputedStyle(element).gridTemplateColumns.trim();
            return value.length === 0 ? [] : value.split(/\\s+/).map((item) => Number.parseFloat(item));
          };
          const box = (element) => element.getBoundingClientRect();
          const model = panel.querySelector("#gateway-model");
          const apply = panel.querySelector("[data-gateway-apply]");
          const a = box(model);
          const b = box(apply);
          const overlaps = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1
            && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          const clipped = [...panel.querySelectorAll("button, select, .context-window-fact")]
            .filter((element) => element.getClientRects().length > 0 && element.scrollWidth > element.clientWidth + 1)
            .map((element) => (element.id || element.textContent || element.tagName).trim().replace(/\\s+/g, " ").slice(0, 40));
          const title = panel.querySelector(".agent-gateway .c-card__header h3");
          return {
            viewport: window.innerWidth,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            shellColumns: columns(shell).length,
            navColumns: columns(nav).length,
            overviewColumns: columns(panel.querySelector(".agent-overview")).length,
            gatewayColumns: columns(panel.querySelector(".gateway-layout")).length,
            contentLeft: box(content).left,
            contentWidth: box(content).width,
            cardTitleSize: Number.parseFloat(getComputedStyle(title).fontSize),
            modelApplyOverlap: overlaps,
            clipped,
          };
        })()`);
        assert.equal(mobileSettings.viewport, 390);
        assert.ok(mobileSettings.overflow <= 1, `mobile settings overflow: ${JSON.stringify(mobileSettings)}`);
        assert.equal(mobileSettings.shellColumns, 1, `mobile settings shell columns: ${JSON.stringify(mobileSettings)}`);
        assert.equal(mobileSettings.navColumns, 4, `mobile settings nav columns: ${JSON.stringify(mobileSettings)}`);
        assert.equal(mobileSettings.overviewColumns, 1, `mobile Agent overview columns: ${JSON.stringify(mobileSettings)}`);
        assert.equal(mobileSettings.gatewayColumns, 1, `mobile gateway columns: ${JSON.stringify(mobileSettings)}`);
        assert.ok(mobileSettings.contentLeft <= 1 && mobileSettings.contentWidth >= 388, `mobile settings content is squeezed: ${JSON.stringify(mobileSettings)}`);
        assert.ok(mobileSettings.cardTitleSize <= 16, `mobile gateway title is oversized: ${JSON.stringify(mobileSettings)}`);
        assert.equal(mobileSettings.modelApplyOverlap, false);
        assert.deepEqual(mobileSettings.clipped, []);
        await connection.evaluate('window.announce("设置页提示测试")');
        await sleep(80);
        const mobileSettingsToast = await connection.evaluate(`(() => {
          const notice = document.querySelector("#notice").getBoundingClientRect();
          const nav = document.querySelector(".settings-nav").getBoundingClientRect();
          const overlaps = Math.min(notice.right, nav.right) - Math.max(notice.left, nav.left) > 1
            && Math.min(notice.bottom, nav.bottom) - Math.max(notice.top, nav.top) > 1;
          return { top: notice.top, bottom: notice.bottom, navTop: nav.top, navBottom: nav.bottom, overlaps, position: getComputedStyle(document.querySelector("#notice")).position };
        })()`);
        assert.equal(mobileSettingsToast.overlaps, false, `mobile settings toast covers navigation: ${JSON.stringify(mobileSettingsToast)}`);
        await connection.evaluate('(() => { const notice = document.querySelector("#notice"); clearTimeout(notice.timer); notice.className = "notice"; notice.textContent = ""; })()');
        const mobileSettingsShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-agent-390.png", baseline);
        return `390px settings: ${mobileSettings.shellColumns} shell col, ${mobileSettings.navColumns} nav cols, ${mobileSettings.overviewColumns}/${mobileSettings.gatewayColumns} Agent cols, no overflow, clipped controls or toast-over-nav; screenshot ${mobileSettingsShot.bytes} bytes`;
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (stillOpen) await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
        await connection.evaluate("typeof window.refreshGateways === 'function' ? window.refreshGateways() : null").catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("mobile-audit-layout", "mobile audit tabs scroll horizontally and KPI cards settle two per row", async () => {
      try {
        await connection.evaluate('window.openSettings(); window.selectSettingsSection("audit");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-audit")?.hidden === false && document.querySelector(\'#audit-root [data-au-view="overview"]\') !== null', 8000);
        await connection.evaluate('document.querySelector(\'#audit-root [data-au-view="overview"]\').click()');
        await waitFor(connection, 'document.querySelectorAll("#audit-root .au-stat").length >= 7', 5000);
        await sleep(160);
        const auditMobile = await connection.evaluate(`(() => {
          const tabs = document.querySelector("#audit-root .au-tabs");
          const stats = [...document.querySelectorAll("#audit-root .au-stat")];
          const panel = document.querySelector("#settings-panel-audit");
          const panelBox = panel.getBoundingClientRect();
          const rows = new Map();
          for (const stat of stats) {
            const box = stat.getBoundingClientRect();
            const key = Math.round(box.top);
            rows.set(key, (rows.get(key) ?? 0) + 1);
          }
          return {
            viewport: window.innerWidth,
            focusedTab: document.activeElement?.id ?? "",
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            tabOverflowX: getComputedStyle(tabs).overflowX,
            tabClientWidth: tabs.clientWidth,
            tabScrollWidth: tabs.scrollWidth,
            rowCounts: [...rows.values()],
            statsOutside: stats.filter((stat) => stat.getBoundingClientRect().right > panelBox.right + 1 || stat.getBoundingClientRect().left < panelBox.left - 1).length,
          };
        })()`);
        assert.equal(auditMobile.viewport, 390);
        assert.equal(auditMobile.focusedTab, "settings-tab-audit", `programmatic Settings navigation should focus the selected tab: ${JSON.stringify(auditMobile)}`);
        assert.ok(auditMobile.overflow <= 1, `mobile audit adds page overflow: ${JSON.stringify(auditMobile)}`);
        assert.equal(auditMobile.tabOverflowX, "auto");
        assert.ok(auditMobile.tabScrollWidth >= auditMobile.tabClientWidth, `mobile audit tabs should scroll inside their strip: ${JSON.stringify(auditMobile)}`);
        assert.equal(auditMobile.rowCounts[0], 2, `mobile audit KPI first row: ${JSON.stringify(auditMobile)}`);
        assert.ok(auditMobile.rowCounts.every((count) => count <= 2), `mobile audit KPI rows overflow: ${JSON.stringify(auditMobile)}`);
        assert.equal(auditMobile.statsOutside, 0, `mobile audit KPI cards escape the panel: ${JSON.stringify(auditMobile)}`);
        const auditMobileShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-audit-390.png", baseline);
        return `390px audit: ${auditMobile.rowCounts.length} KPI rows (${auditMobile.rowCounts.join("+")}), scrollable tabs ${auditMobile.tabClientWidth}/${auditMobile.tabScrollWidth}px, no page overflow; screenshot ${auditMobileShot.bytes} bytes`;
      } finally {
        const open = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (open) await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
        await connection.send("Emulation.setEmulatedMedia", { media: "", features: [] }).catch(() => undefined);
        await sleep(100);
      }
    });

    await runCheck("settings-secondary-layout", "memory, context and situation panels stay readable on desktop and mobile", async () => {
      try {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await connection.evaluate('window.openSettings(); window.selectSettingsSection("memory");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-memory")?.hidden === false', 5000);
        const measured = [];
        for (const section of ["memory", "context", "situation"]) {
          await connection.evaluate(`document.querySelector('[data-settings-section="${section}"]').click()`);
          await waitFor(connection, `document.querySelector('[data-settings-panel="${section}"]')?.hidden === false`, 4000);
          await sleep(220);
          const layout = await connection.evaluate(`(() => {
            const panel = document.querySelector('[data-settings-panel="${section}"]');
            const selectStyle = panel.querySelector("#config-locale") ? getComputedStyle(panel.querySelector("#config-locale")) : null;
            const clipped = [...panel.querySelectorAll("button, input, select, textarea, textarea, .settings-value, .memory-stat span")]
              .filter((element) => element.getClientRects().length > 0 && element.scrollWidth > element.clientWidth + 1)
              .map((element) => (element.id || element.textContent || element.tagName).trim().replace(/\\s+/g, " ").slice(0, 40));
            return {
              section: ${JSON.stringify(section)},
              pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
              clipped,
              visibleSearchInputs: [...panel.querySelectorAll('input[type="search"], #memory-search-query')].filter((element) => element.getClientRects().length > 0 && element.getBoundingClientRect().height > 0 && element.closest("details:not([open])") === null).length,
              situationPreferences: panel.querySelectorAll(".situation-preference-row").length,
              connectorHeader: panel.querySelector(".situation-section-head #connector-add") !== null,
              selectAppearance: selectStyle?.appearance ?? "",
              selectPaddingRight: selectStyle?.paddingRight ?? "",
              selectChevron: (selectStyle?.backgroundImage ?? "").includes("data:image/svg+xml"),
            };
          })()`);
          assert.ok(layout.pageOverflow <= 1, `${section} adds page overflow: ${JSON.stringify(layout)}`);
          await captureScreenshot(connection, outputDirectory, screenshots, `settings-${section}.png`, baseline);
          measured.push(layout);
        }
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await sleep(220);
        let mobileContextRows = 0;
        for (const section of ["memory", "context"]) {
          await connection.evaluate(`document.querySelector('[data-settings-section="${section}"]').click()`);
          await waitFor(connection, `document.querySelector('[data-settings-panel="${section}"]')?.hidden === false`, 4000);
          await sleep(180);
          const mobilePanel = await connection.evaluate(`(() => {
            const wrapper = document.querySelector("#context-window-models > div");
            const table = document.querySelector(".context-window-table");
            return {
              overflow: document.documentElement.scrollWidth - window.innerWidth,
              tableDisplay: table ? getComputedStyle(table).display : "",
              tableWrapperOverflow: wrapper ? wrapper.scrollWidth - wrapper.clientWidth : 0,
              rows: document.querySelectorAll(".context-window-table tbody tr").length,
            };
          })()`);
          assert.ok(mobilePanel.overflow <= 1, `mobile ${section} adds page overflow: ${mobilePanel.overflow}`);
          if (section === "context") {
            assert.equal(mobilePanel.tableDisplay, "block", `mobile context table should become cards: ${JSON.stringify(mobilePanel)}`);
            assert.ok(mobilePanel.tableWrapperOverflow <= 1, `mobile context table still scrolls horizontally: ${JSON.stringify(mobilePanel)}`);
            assert.ok(mobilePanel.rows > 0, "mobile context table has no model rows");
            mobileContextRows = mobilePanel.rows;
          }
          await captureScreenshot(connection, outputDirectory, screenshots, `settings-${section}-390.png`, baseline);
        }
        const memoryLayout = measured.find((entry) => entry.section === "memory");
        const situationLayout = measured.find((entry) => entry.section === "situation");
        assert.equal(memoryLayout?.visibleSearchInputs, 1, `memory should expose one search box until recall test is opened: ${JSON.stringify(memoryLayout)}`);
        assert.equal(situationLayout?.situationPreferences, 2, `situation should group language and appearance preferences: ${JSON.stringify(situationLayout)}`);
        assert.equal(situationLayout?.connectorHeader, false, `observation sources should no longer be shown: ${JSON.stringify(situationLayout)}`);
        assert.equal(situationLayout?.selectAppearance, "none", `settings selects should use the shared custom control: ${JSON.stringify(situationLayout)}`);
        assert.equal(situationLayout?.selectPaddingRight, "34px", `settings selects should reserve room for the chevron: ${JSON.stringify(situationLayout)}`);
        assert.equal(situationLayout?.selectChevron, true, `settings selects should draw the custom chevron: ${JSON.stringify(situationLayout)}`);
        return `memory has one visible search box; situation groups language and appearance with custom selects and no observation sources; context cards ${mobileContextRows} rows with no horizontal scroll`;
      } finally {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
        const open = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (open) await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
        await sleep(120);
      }
    });

    await runCheck("context-window-settings", "the context-window summary stays on one line and saving returns to the previous settings section", async () => {
      try {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1240, height: 820, deviceScaleFactor: 1, mobile: false });
        await connection.evaluate(`(() => {
          window.__cloneNav = [];
          window.webkit = { messageHandlers: { cloneNavigation: { postMessage: (section) => window.__cloneNav.push(section) } } };
        })()`);
        await connection.evaluate('window.openSettings(); window.selectSettingsSection("agents");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-agents")?.hidden === false', 5000);
        await connection.evaluate(`window.renderGateways([{
          id: "magpie",
          running: true,
          installed: true,
          modelCount: 1,
          models: [{ id: "my-provider/deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "my-provider", compatible: true, contextWindow: 1000000 }]
        }])`);
        await waitFor(connection, 'document.querySelector("[data-open-context-window-settings]") !== null && document.querySelector("#gateway-model") !== null', 5000);
        await sleep(120);
        await clickSelector(connection, "[data-open-context-window-settings]");
        await waitFor(connection, 'document.querySelector("#settings-panel-context")?.hidden === false && document.querySelector("#context-window-summary")?.textContent === "按模型最大窗口"', 5000);
        await sleep(180);
        const badge = await connection.evaluate(`(() => {
          const summary = document.querySelector("#context-window-summary");
          const heading = summary.closest(".mobile-binding-heading");
          const paragraph = heading.querySelector("p");
          const summaryBox = summary.getBoundingClientRect();
          const paragraphBox = paragraph.getBoundingClientRect();
          const style = getComputedStyle(summary);
          return {
            text: summary.textContent,
            whiteSpace: style.whiteSpace,
            rects: summary.getClientRects().length,
            height: summaryBox.height,
            width: summaryBox.width,
            clientWidth: summary.clientWidth,
            scrollWidth: summary.scrollWidth,
            overlapsParagraph: Math.min(summaryBox.right, paragraphBox.right) - Math.max(summaryBox.left, paragraphBox.left) > 1
              && Math.min(summaryBox.bottom, paragraphBox.bottom) - Math.max(summaryBox.top, paragraphBox.top) > 1,
            insideCard: summaryBox.right <= summary.closest(".settings-card").getBoundingClientRect().right + 1,
            nav: [...window.__cloneNav],
          };
        })()`);
        assert.equal(badge.text, "按模型最大窗口");
        assert.equal(badge.whiteSpace, "nowrap", `summary badge may wrap: ${JSON.stringify(badge)}`);
        assert.equal(badge.rects, 1, `summary badge wraps onto multiple lines: ${JSON.stringify(badge)}`);
        assert.ok(badge.height <= 30, `summary badge grew taller than one line: ${JSON.stringify(badge)}`);
        assert.ok(badge.scrollWidth <= badge.clientWidth + 1, `summary badge text is clipped: ${JSON.stringify(badge)}`);
        assert.equal(badge.overlapsParagraph, false, `summary badge overlaps the heading copy: ${JSON.stringify(badge)}`);
        assert.equal(badge.insideCard, true, `summary badge escaped the card: ${JSON.stringify(badge)}`);
        assert.equal(badge.nav.at(-1), "settings", `switching to Context should notify the shell: ${JSON.stringify(badge.nav)}`);
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-context-1240.png", baseline);

        await connection.evaluate(`(() => {
          const input = document.querySelector("#context-window-global");
          input.value = "300000";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await sleep(80);
        const preview = await connection.evaluate('document.querySelector("#context-window-summary")?.textContent ?? ""');
        assert.equal(preview, "300,000 tokens", "the live preview should update before saving");
        await clickSelector(connection, '#context-window-form button[type="submit"]');
        await waitFor(connection, 'document.querySelector("#settings-panel-agents")?.hidden === false && document.querySelector("#settings-tab-agents")?.getAttribute("aria-selected") === "true"', 5000);
        await sleep(160);
        const returned = await connection.evaluate(`(() => ({
          section: document.querySelector('[data-settings-section][aria-selected="true"]')?.dataset.settingsSection ?? "",
          nav: [...window.__cloneNav],
          fact: document.querySelector('[data-settings-panel="agents"] .context-window-fact')?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
          summary: document.querySelector("#context-window-summary")?.textContent ?? "",
        }))()`);
        assert.equal(returned.section, "agents", `saving should return to Settings → Agent: ${JSON.stringify(returned)}`);
        assert.equal(returned.nav.at(-1), "agents", `the desktop shell should switch back to Agent: ${JSON.stringify(returned.nav)}`);
        assert.match(returned.fact, /300,000/, `the Agent badge should show the saved window: ${JSON.stringify(returned)}`);
        assert.equal(returned.summary, "300,000 tokens");
        const saved = await connection.evaluate(`fetch("/api/config", { headers: { "x-clone-ai-token": window.CLONE_AI_TOKEN } }).then((response) => response.json()).then((body) => body.config?.contextWindow ?? 0)`);
        assert.equal(saved, 300000, "the saved window must persist through /api/config");

        await clickSelector(connection, "#settings-tab-context");
        await waitFor(connection, 'document.querySelector("#settings-panel-context")?.hidden === false', 4000);
        await connection.evaluate(`(() => {
          const input = document.querySelector("#context-window-global");
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await clickSelector(connection, '#context-window-form button[type="submit"]');
        try {
          await waitFor(connection, 'document.querySelector("#settings-panel-agents")?.hidden === false', 2500);
        } catch {
          // A background re-render can replace the form between the pointer
          // sample and the click. Submit the same form natively once before
          // treating the save as failed.
          // 后台重绘可能在采样指针与点击之间替换表单；原生提交同一表单一次再判定失败。
          await connection.evaluate('document.querySelector("#context-window-form")?.requestSubmit()');
          await waitFor(connection, 'document.querySelector("#settings-panel-agents")?.hidden === false', 5000);
        }
        const restored = await connection.evaluate(`fetch("/api/config", { headers: { "x-clone-ai-token": window.CLONE_AI_TOKEN } }).then((response) => response.json()).then((body) => body.config?.contextWindow ?? 0)`);
        assert.equal(restored, 0, "restoring the blank default should clear the saved global window");
        return `badge ${badge.width.toFixed(0)}px on one line; save returned to ${returned.section} and updated the Agent badge; screenshot ${shot.bytes} bytes`;
      } finally {
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
        await connection.evaluate("window.closeSettings?.(); delete window.webkit; delete window.__cloneNav;").catch(() => undefined);
        await sleep(120);
      }
    });

    await runCheck("audit-empty-overview", "an audit with no runs explains the first step instead of painting empty charts", async () => {
      const emptyData = await mkdtemp(join(tmpdir(), "clone-browser-empty-audit-"));
      let emptyServer;
      try {
        emptyServer = await startCompanionServer({ port: 0, dataDirectory: emptyData, workspacePath });
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await connection.send("Page.navigate", { url: emptyServer.url });
        await waitFor(connection, 'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true', 20000);
        await connection.evaluate('window.openSettings(); window.selectSettingsSection("audit");');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false" && document.querySelector("#settings-panel-audit")?.hidden === false && document.querySelector("#audit-root .au-empty-panel") !== null', 10000);
        const auditEmpty = await connection.evaluate(`(() => {
          const root = document.querySelector("#audit-root");
          const panel = root.querySelector(".au-empty-panel");
          const style = getComputedStyle(panel);
          return {
            stats: root.querySelectorAll(".au-stat").length,
            cards: root.querySelectorAll(".au-card").length,
            text: panel.textContent.replace(/\\s+/g, " ").trim(),
            centered: style.textAlign === "center",
            button: panel.querySelector("button")?.textContent?.trim() ?? "",
            buttonVisible: (() => { const box = panel.querySelector("button")?.getBoundingClientRect(); return Boolean(box && box.width > 40 && box.height > 20); })(),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        assert.equal(auditEmpty.stats, 0, "an empty audit should not paint zero-value KPI cards");
        assert.equal(auditEmpty.cards, 0, "an empty audit should not paint empty charts");
        assert.match(auditEmpty.text, /还没有运行记录/);
        assert.match(auditEmpty.text, /查看云舟回合/);
        assert.equal(auditEmpty.centered, true);
        assert.equal(auditEmpty.button, "查看云舟回合");
        assert.equal(auditEmpty.buttonVisible, true);
        assert.ok(auditEmpty.overflow <= 1, `empty audit overflows by ${auditEmpty.overflow}px`);
        const emptyAuditShot = await captureScreenshot(connection, outputDirectory, screenshots, "settings-audit-empty.png", baseline);
        await connection.evaluate('document.querySelector(\'#audit-root [data-au-view="turns"]\').click()');
        await waitFor(connection, 'document.querySelector("#audit-root .au-tab.is-on")?.textContent?.trim() === "云舟回合"', 3000);
        return `zero-run audit: 0 KPI cards, 0 empty charts, centered guidance with working "${auditEmpty.button}" action; screenshot ${emptyAuditShot.bytes} bytes`;
      } finally {
        await connection.send("Page.navigate", { url: server.url }).catch(() => undefined);
        await waitFor(connection, 'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true', 20000).catch(() => undefined);
        try {
          await emptyServer?.close();
        } catch {
          // The empty server may already be closed. 空服务器可能已经关闭。
        }
        await rm(emptyData, { recursive: true, force: true }).catch(() => undefined);
        await sleep(120);
      }
    });

    await runCheck("conversation-hides-tool-activity", "a long live tool run stays out of the conversation while the audit entry remains", async () => {
      await connection.send("Page.navigate", { url: server.url });
      await waitFor(connection, 'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true', 20000);
      try {
        await connection.evaluate(`(() => {
          window.__realFetch = window.fetch.bind(window);
          window.__toolStreamPush = null;
          const encoder = new TextEncoder();
          window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith("/api/main-agent/route")) {
              return Promise.resolve(new Response(JSON.stringify({ conversationId: "conversation-tool-timeline", decision: "new" }), { status: 200, headers: { "content-type": "application/json" } }));
            }
            if (url.endsWith("/api/main-agent/stream")) {
              const stream = new ReadableStream({
                start(controller) {
                  window.__toolStreamPush = (eventName, payload) => {
                    controller.enqueue(encoder.encode("event: " + eventName + "\\ndata: " + JSON.stringify(payload) + "\\n\\n"));
                  };
                  init?.signal?.addEventListener("abort", () => {
                    try { controller.error(new DOMException("Aborted", "AbortError")); } catch {}
                  });
                },
              });
              return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
            }
            return window.__realFetch(input, init);
          };
          document.querySelector("#new-session").click();
          const query = document.querySelector("#query");
          query.value = "检查长工具链的折叠展示";
          query.dispatchEvent(new Event("input", { bubbles: true }));
          document.querySelector("#request-form").requestSubmit();
        })()`);
        await waitFor(connection, 'typeof window.__toolStreamPush === "function"', 5000);
        await connection.evaluate(`(() => {
          const push = window.__toolStreamPush;
          const names = ["read_file", "search_text", "find_files", "agent-tools.current_time"];
          for (let index = 0; index < 18; index += 1) {
            const tool = names[index % names.length];
            const toolCallId = "timeline-call-" + index;
            push("tool", { toolCallId, tool, phase: "started" });
            push("tool", { toolCallId, tool, phase: "completed", durationMs: index % 3 === 0 ? 0 : 120 + index, isError: index === 7 || index === 15, denied: index === 11 });
          }
        })()`);
        await sleep(250);
        const state = await connection.evaluate(`(() => {
          const live = document.querySelector(".log-entry--live");
          return {
            liveText: live?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
            hasTimeline: document.querySelector("[data-tool-timeline]") !== null,
            toolRows: document.querySelectorAll(".log-entry--live .tool-row").length,
            hasStop: document.querySelector("#submit")?.dataset.action === "stop",
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        assert.equal(state.hasTimeline, false, "the conversation must not mount a live tool timeline");
        assert.equal(state.toolRows, 0, "the conversation must not render tool rows");
        assert.equal(state.hasStop, true, "the running turn remains stoppable");
        assert.doesNotMatch(state.liveText, /read_file|search_text|find_files|agent-tools|工具调用|失败|被拒绝/);
        assert.ok(state.overflow <= 1, `conversation overflows horizontally: ${state.overflow}px`);
        const shot = await captureScreenshot(connection, outputDirectory, screenshots, "conversation-hides-tool-activity.png", baseline);
        const audit = await auditAccessibility(connection);
        assert.deepEqual(audit.violations, [], `live conversation accessibility: ${audit.violations.join(" | ")}`);
        return `18 live tool events render no tool timeline or tool names in the conversation; screenshot ${shot.bytes} bytes, accessibility clean (${audit.checked} text nodes)`;
      } finally {
        await connection.evaluate(`(() => {
          if (typeof window.__realFetch === "function") window.fetch = window.__realFetch;
          document.querySelector("#submit")?.click();
        })()`).catch(() => undefined);
        await sleep(250);
        await connection.send("Page.navigate", { url: server.url }).catch(() => undefined);
        await waitFor(connection, 'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true', 20000).catch(() => undefined);
      }
    });

    await runCheck("long-conversation-budget", "a 220-turn thread loads within the server and browser budget", async () => {
      const longData = await mkdtemp(join(tmpdir(), "clone-browser-long-home-"));
      const longWorkspace = await mkdtemp(join(tmpdir(), "clone-browser-long-ws-"));
      let longServer;
      try {
        await writeFile(join(longData, "main-agent-turns.jsonl"), `${longConversationTurns().map((turn) => JSON.stringify(turn)).join("\n")}\n`);
        longServer = await startCompanionServer({ port: 0, dataDirectory: longData, workspacePath: longWorkspace });
        const apiStarted = performance.now();
        const response = await fetch(`${longServer.url}/api/sessions/main-agent-conversation`, {
          headers: { authorization: `Bearer ${longServer.token}`, "x-clone-ai-token": longServer.token },
        });
        assert.equal(response.status, 200);
        const session = await response.json();
        const apiMs = performance.now() - apiStarted;
        assert.equal(session.turns?.length, 60);
        assert.equal(session.turnsOmitted, 160);
        assert.ok(apiMs < 1000, `session API took ${apiMs.toFixed(0)}ms (budget 1000ms)`);

        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        const navStarted = Date.now();
        await connection.send("Page.navigate", { url: longServer.url });
        await waitFor(connection, 'document.readyState === "complete" && document.querySelector("#startup-screen")?.classList.contains("ready") === true', 20000);
        await waitFor(connection, 'document.querySelectorAll("#conversation-inner .log-entry").length === 60', 15000);
        const initialMs = Date.now() - navStarted;
        const graph = await connection.evaluate(`({
          entries: document.querySelectorAll("#conversation-inner .log-entry").length,
          nodes: document.querySelectorAll("*").length,
          omitted: document.querySelector(".log-omitted")?.textContent?.trim() ?? "",
          overflow: document.documentElement.scrollWidth - window.innerWidth,
        })`);
        assert.match(graph.omitted, /160/);
        assert.ok(graph.nodes < 40_000, `long conversation DOM has ${graph.nodes} nodes (budget 40000)`);
        assert.ok(graph.overflow <= 1, `long conversation has ${graph.overflow}px horizontal overflow`);
        assert.ok(initialMs < 6000, `initial long-conversation load took ${initialMs}ms (budget 6000ms)`);

        await connection.evaluate('document.querySelector("#new-session").click()');
        await waitFor(connection, 'document.querySelectorAll("#conversation-inner .log-entry").length === 0', 5000);
        const switchStarted = Date.now();
        await connection.evaluate(`document.querySelector('[data-session="main-agent-conversation"]').click()`);
        await waitFor(connection, 'document.querySelectorAll("#conversation-inner .log-entry").length === 60', 10000);
        const switchMs = Date.now() - switchStarted;
        assert.ok(switchMs < 4000, `switching back took ${switchMs}ms (budget 4000ms)`);
        await waitFor(connection, 'getComputedStyle(document.querySelector("#startup-screen")).visibility === "hidden"', 3000);

        const measureConversation = () => connection.evaluate(`(() => {
          const viewport = document.querySelector("#conversation");
          const inner = document.querySelector("#conversation-inner");
          const scrollBottom = document.querySelector("#scroll-bottom");
          const outline = document.querySelector("#conversation-outline-toggle");
          const composerWrap = document.querySelector(".composer-wrap");
          const innerRect = inner.getBoundingClientRect();
          const scrollRect = scrollBottom.getBoundingClientRect();
          const outlineRect = outline.getBoundingClientRect();
          const last = inner.lastElementChild;
          const viewportRect = viewport.getBoundingClientRect();
          const rect = (box) => ({ left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height });
          return {
            scrollTop: viewport.scrollTop,
            maxTop: Math.max(0, viewport.scrollHeight - viewport.clientHeight),
            gap: Math.max(0, viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop),
            scrollVisible: scrollBottom.classList.contains("visible"),
            scrollRect: rect(scrollRect),
            outlineRect: rect(outlineRect),
            innerRight: innerRect.right,
            viewportBottom: viewportRect.bottom,
            lastBottom: last ? last.getBoundingClientRect().bottom : viewportRect.bottom,
            composerHeight: composerWrap.getBoundingClientRect().height,
            containerType: getComputedStyle(document.querySelector(".workspace")).containerType,
          };
        })()`);

        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1240, height: 820, deviceScaleFactor: 1, mobile: false });
        await sleep(260);
        const reflowBefore = await measureConversation();
        assert.ok(reflowBefore.gap <= 1, `conversation lost bottom anchor after viewport resize: ${JSON.stringify(reflowBefore)}`);
        await connection.evaluate('document.querySelector("#workbench-dev-toggle").click()');
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false', 3000);
        await sleep(260);
        const reflowOpen = await measureConversation();
        assert.ok(reflowOpen.gap <= 1, `conversation lost bottom anchor after Workbench opened: ${JSON.stringify(reflowOpen)}`);
        assert.ok(reflowOpen.lastBottom <= reflowOpen.viewportBottom + 1, `last message clipped after Workbench opened: ${JSON.stringify(reflowOpen)}`);
        assert.equal(reflowOpen.scrollVisible, false, `scroll-to-bottom stayed visible at the bottom: ${JSON.stringify(reflowOpen)}`);
        assert.ok(reflowOpen.outlineRect.left >= reflowOpen.innerRight + 2, `outline toggle paints over the reading column: ${JSON.stringify(reflowOpen)}`);
        await connection.evaluate('document.querySelector("#conversation").scrollTop = 500');
        await waitFor(connection, 'document.querySelector("#scroll-bottom").classList.contains("visible") === true', 2000);
        const reflowScrolled = await measureConversation();
        assert.ok(reflowScrolled.scrollRect.left >= reflowScrolled.innerRight + 2, `scroll-to-bottom paints over the reading column: ${JSON.stringify(reflowScrolled)}`);
        assert.ok(reflowScrolled.scrollRect.width <= 36, `scroll-to-bottom did not compact to an icon in the narrow workspace: ${JSON.stringify(reflowScrolled)}`);
        await connection.evaluate('document.querySelector("#workbench-dev-close").click()');
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true', 3000);
        await sleep(260);
        const reflowOffset = await measureConversation();
        assert.ok(reflowOffset.scrollTop < reflowOffset.maxTop - 100, `closing the Workbench yanked a scrolled-up reader to the bottom: ${JSON.stringify(reflowOffset)}`);
        await connection.evaluate('document.querySelector("#conversation").scrollTop = document.querySelector("#conversation").scrollHeight');
        await sleep(180);
        const bottomBeforeGrow = await measureConversation();
        await connection.evaluate(`(() => {
          const query = document.querySelector("#query");
          query.value = Array.from({ length: 12 }, (_, index) => "line " + (index + 1)).join("\\n");
          query.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await sleep(260);
        const bottomAfterGrow = await measureConversation();
        assert.ok(bottomAfterGrow.composerHeight > bottomBeforeGrow.composerHeight + 20, `composer did not grow: ${JSON.stringify({ before: bottomBeforeGrow.composerHeight, after: bottomAfterGrow.composerHeight })}`);
        assert.ok(bottomAfterGrow.gap <= 1, `conversation lost bottom anchor after composer growth: ${JSON.stringify(bottomAfterGrow)}`);
        assert.ok(bottomAfterGrow.lastBottom <= bottomAfterGrow.viewportBottom + 1, `last message clipped after composer growth: ${JSON.stringify(bottomAfterGrow)}`);
        await connection.evaluate(`(() => {
          const query = document.querySelector("#query");
          query.value = "";
          query.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        await connection.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await sleep(220);

        const longShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-long-conversation.png", baseline);
        const longImage = decodePng(longShot.buffer);
        const longCanvas = assertRegionColor(longImage, { x: 1180, y: 560, width: 180, height: 100 }, [255, 255, 255], 6, "long-conversation canvas");
        return `api ${apiMs.toFixed(0)}ms (60 turns, 160 omitted); initial ${initialMs}ms; switch ${switchMs}ms; ${graph.nodes} DOM nodes; bottom reflow gap ${reflowOpen.gap}px with 34px gutter controls; composer growth kept bottom; screenshot ${longShot.bytes} bytes (canvas ${longCanvas})${assertBaselineDifference(longShot, "desktop-long-conversation.png")}`;
      } finally {
        try {
          await longServer?.close();
        } catch {
          // The long-conversation preview may already be closed. 长对话预览可能已经关闭。
        }
        await Promise.all([
          rm(longData, { recursive: true, force: true }),
          rm(longWorkspace, { recursive: true, force: true }),
        ]).catch(() => undefined);
      }
    });

    await runCheck("no-console-errors", "no uncaught exceptions or console errors were emitted", async () => {
      assert.deepEqual(consoleErrors, []);
      return "0 runtime errors";
    });
  } catch (error) {
    checks.push({
      id: "harness",
      title: "the browser harness reached its final check",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    connection?.close();
    chrome?.kill("SIGTERM");
    await sleep(200);
    try {
      await server?.close();
    } catch {
      // The preview server may already be closed. 预览服务可能已经关闭。
    }
    gatewayFixture.server.close();
    await Promise.all([
      rm(dataDirectory, { recursive: true, force: true }),
      rm(workspacePath, { recursive: true, force: true }),
      rm(profileDirectory, { recursive: true, force: true }),
    ]).catch(() => undefined);
  }

  const report = {
    ok: checks.length > 0 && checks.every((check) => check.ok),
    skipped: false,
    browser: browserName,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    checks,
    screenshots,
  };
  await writeFile(join(outputDirectory, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outputDirectory, "report.txt"), reportText(report));
  process.stdout.write(reportText(report));
  return report.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await run();
  process.exit(code);
}
