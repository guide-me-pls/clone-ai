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
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { startCompanionServer } from "../src/companion-server.ts";
import { SqliteJournalStore } from "../src/core/sqlite-journal.ts";

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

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
  await mkdir(join(workspacePath, "src", "features"), { recursive: true });
  await writeFile(join(workspacePath, "src", "features", "MentionPicker.ts"), "export const mentionPicker = false;\n");
  await writeFile(join(workspacePath, "README.md"), "# Browser check workspace\n");
  execFileSync("git", ["init", "-q"], { cwd: workspacePath });
  execFileSync("git", ["add", "src/features/MentionPicker.ts", "README.md"], { cwd: workspacePath });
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
  } finally {
    seededJournal.close();
  }
  await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), `${JSON.stringify({
    id: "turn-browser-nav",
    text: "巡检浏览器导航",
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
    server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
    const chromeArgs = [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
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
      const canvas = assertRegionColor(image, { x: 1220, y: 100, width: 180, height: 160 }, [21, 24, 20], 8, "dark canvas");
      const sidebar = assertRegionColor(image, { x: 20, y: 500, width: 180, height: 160 }, [27, 31, 26], 8, "dark sidebar");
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
      await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
      await waitFor(connection, 'document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "true"', 3000);
      await waitFor(connection, 'document.activeElement?.id === "query"', 3000);
      return `${count} results; Escape closed the palette and returned focus`;
    });

    await runCheck("settings-focus-trap", "settings keep Tab inside the dialog and restore the opener", async () => {
      try {
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        const startedInside = await connection.evaluate('document.querySelector(".settings-dialog")?.contains(document.activeElement) === true');
        assert.equal(startedInside, true);
        const startFocus = await connection.evaluate('document.activeElement?.id || document.activeElement?.tagName || "none"');
        for (let index = 0; index < 24; index += 1) {
          await pressKey(connection, "Tab", { windowsVirtualKeyCode: 9 });
          await sleep(25);
          const focus = await connection.evaluate(`(() => {
            const dialog = document.querySelector(".settings-dialog");
            const active = document.activeElement;
            return {
              inside: dialog?.contains(active) === true,
              active: active === null ? "none" : (active.id || active.tagName) + "." + (typeof active.className === "string" ? active.className.split(/\\s+/)[0] : ""),
              focusables: [...dialog.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")]
                .filter((element) => !element.hidden && !(("disabled" in element) && element.disabled === true) && element.getAttribute("aria-hidden") !== "true" && element.closest("[hidden], [inert]") === null)
                .map((element) => {
                  const rect = element.getBoundingClientRect();
                  return (element.id || element.tagName)
                    + "[ti=" + element.getAttribute("tabindex")
                    + ",propTi=" + element.tabIndex
                    + ",vis=" + getComputedStyle(element).visibility
                    + ",w=" + Math.round(rect.width)
                    + ",h=" + Math.round(rect.height)
                    + ",panelHidden=" + (element.closest("[data-settings-panel]")?.hidden === true)
                    + "]";
                }),
            };
          })()`);
          assert.equal(focus.inside, true, `Tab escaped the settings dialog after ${index + 1} presses (start: ${startFocus}; focus: ${focus.active}; focusables: ${focus.focusables.join(", ")})`);
        }
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        await waitFor(connection, 'document.activeElement?.id === "query"', 3000);
        return "24 Tab presses stayed inside; Escape restored focus to the composer";
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"').catch(() => false);
        if (stillOpen) {
          await connection.evaluate('document.querySelector("#settings-close")?.click()').catch(() => undefined);
          await sleep(100);
        }
      }
    });

    await runCheck("workbench", "the right-side workbench lists files, changes and traces", async () => {
      try {
        await focusComposer(connection);
        await connection.evaluate('document.querySelector("#workbench-dev-toggle").click()');
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "true"', 3000);
        await waitFor(connection, 'document.querySelectorAll("#workbench-file-list .workbench-item").length > 0', 5000);
        const names = await connection.evaluate(`[...document.querySelectorAll("#workbench-file-list .workbench-item span")].map((node) => node.textContent.trim())`);
        assert.ok(names.some((name) => name.includes("src/features/MentionPicker.ts")), `workbench files: ${JSON.stringify(names)}`);
        const overflow = await connection.evaluate("document.documentElement.scrollWidth - window.innerWidth");
        assert.ok(overflow <= 1, `workbench added horizontal overflow: ${overflow}px`);
        const accessible = await connection.evaluate(accessibleNamesExpression());
        assert.equal(accessible.count, 0, `unnamed workbench controls: ${accessible.unnamed.join(", ")}`);
        await connection.evaluate(`(() => {
          const button = [...document.querySelectorAll("#workbench-file-list .workbench-item")].find((node) => node.textContent.includes("src/features/MentionPicker.ts"));
          button?.click();
        })()`);
        await waitFor(connection, 'document.querySelector("#workbench-file-viewer")?.hidden === false && (document.querySelector("#workbench-file-content")?.textContent ?? "").includes("export const mentionPicker = true;")', 5000);
        const workbenchShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench.png", baseline);
        const workbenchPanel = assertRegionColor(decodePng(workbenchShot.buffer), { x: 1200, y: 650, width: 180, height: 100 }, [255, 254, 250], 4, "workbench surface");
        await connection.evaluate('document.querySelector("#workbench-file-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-file-list")?.hidden === false', 3000);
        await connection.evaluate(`document.querySelector('[data-workbench-dev-tab="changes"]').click()`);
        await waitFor(connection, 'document.querySelector("#workbench-panel-changes")?.hidden === false && (document.querySelector("#workbench-changes")?.textContent ?? "").trim().length > 0 && !(document.querySelector("#workbench-changes")?.textContent ?? "").includes("正在读取")', 5000);
        const changesText = await connection.evaluate('document.querySelector("#workbench-changes").textContent.trim()');
        assert.match(changesText, /MentionPicker\.ts/);
        await connection.evaluate(`document.querySelector('[data-workbench-dev-tab="trace"]').click()`);
        await waitFor(connection, 'document.querySelector("#workbench-panel-trace")?.hidden === false && document.querySelectorAll("#workbench-trace-list .workbench-item").length > 0', 5000);
        await waitFor(connection, 'document.querySelectorAll("#workbench-trace-list .workbench-item").length > 0', 3000);
        await connection.evaluate('document.querySelector("#workbench-trace-list .workbench-item").click()');
        await waitFor(connection, 'document.querySelector("#workbench-trace-viewer")?.hidden === false && (document.querySelector("#workbench-trace-diff")?.textContent ?? "").includes("本次运行的改动") && (document.querySelector("#workbench-trace-diff")?.textContent ?? "").includes("MentionPicker.ts")', 5000);
        const traceDiffText = await connection.evaluate('document.querySelector("#workbench-trace-diff").textContent.replace(/\\s+/g, " ").trim()');
        const traceItems = await connection.evaluate('document.querySelectorAll("#workbench-trace-items .workbench-trace-item").length');
        assert.ok(traceItems > 0, "the selected run has no trace items");
        const diffShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench-diff.png", baseline);
        await connection.evaluate('document.querySelector("#workbench-trace-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-trace-list")?.hidden === false', 3000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === true && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "false"', 3000);
        await waitFor(connection, 'document.activeElement?.id === "workbench-dev-toggle"', 3000);
        return `${names.length} files listed, snapshot viewer (${workbenchShot.bytes} bytes, panel ${workbenchPanel}), git changes, run trace with diff (${traceDiffText.slice(0, 80)}), Escape restored focus${assertBaselineDifference(workbenchShot, "desktop-workbench.png")}`;
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#workbench-dev")?.hidden === false').catch(() => false);
        if (stillOpen) {
          await connection.evaluate('document.querySelector("#workbench-dev-close")?.click()').catch(() => undefined);
          await sleep(100);
        }
      }
    });

    await runCheck("settings-sections", "every settings section renders named controls without contrast violations", async () => {
      try {
        await focusComposer(connection);
        await pressKey(connection, ",", { code: "Comma", windowsVirtualKeyCode: 188, modifiers: 2 });
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "false"', 5000);
        let checkedText = 0;
        for (const section of ["audit", "agents", "tools", "mobile", "memory", "context", "safety", "situation"]) {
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
        }
        await connection.evaluate('document.querySelector("#settings-close").click()');
        await waitFor(connection, 'document.querySelector("#settings-modal")?.getAttribute("aria-hidden") === "true"', 3000);
        return `8 sections audited (${checkedText} text nodes checked), no overflow, unnamed controls or contrast violations`;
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
        for (const section of ["audit", "agents", "tools", "mobile", "memory", "context", "safety", "situation"]) {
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
          logEntries: document.querySelectorAll("#conversation-inner .log-entry").length,
          inert: document.querySelector(".app-shell")?.inert === true,
          paletteOpen: document.querySelector("#command-palette")?.getAttribute("aria-hidden") === "false",
        })`);
        assert.equal(conversation.logEntries, 1);
        assert.equal(conversation.inert, false);
        assert.equal(conversation.paletteOpen, false);
        const conversationDark = await auditAccessibility(connection);
        assert.deepEqual(conversationDark.violations, [], `conversation dark accessibility: ${conversationDark.violations.join(" | ")}`);
        const conversationDarkShot = await captureScreenshot(connection, outputDirectory, screenshots, "navigation-conversation-dark.png", baseline);

        await clickSelector(connection, "#workbench-dev-toggle");
        await waitFor(connection, 'document.querySelector("#workbench-dev")?.hidden === false && document.querySelector("#workbench-dev-toggle")?.getAttribute("aria-expanded") === "true"', 3000);
        await clickSelector(connection, '[data-workbench-dev-tab="files"]');
        await waitFor(connection, 'document.querySelector("#workbench-tab-files")?.getAttribute("aria-selected") === "true" && document.activeElement?.id === "workbench-tab-files" && document.querySelector("#workbench-panel-files")?.hidden === false && document.querySelectorAll("#workbench-file-list .workbench-item").length > 0', 5000);
        await pressKey(connection, "ArrowRight", { code: "ArrowRight", windowsVirtualKeyCode: 39 });
        await waitFor(connection, 'document.querySelector("#workbench-panel-changes")?.hidden === false && document.activeElement?.id === "workbench-tab-changes" && (document.querySelector("#workbench-changes")?.textContent ?? "").includes("MentionPicker.ts") && !(document.querySelector("#workbench-changes")?.textContent ?? "").includes("正在读取")', 5000);
        await pressKey(connection, "ArrowRight", { code: "ArrowRight", windowsVirtualKeyCode: 39 });
        await waitFor(connection, 'document.querySelector("#workbench-panel-trace")?.hidden === false && document.activeElement?.id === "workbench-tab-trace" && document.querySelectorAll("#workbench-trace-list .workbench-item").length > 0', 5000);
        const workbench = await connection.evaluate(`({
          selected: document.querySelector('.workbench-dev-tabs [role="tab"][aria-selected="true"]')?.id ?? "",
          files: document.querySelectorAll("#workbench-file-list .workbench-item").length,
          changes: (document.querySelector("#workbench-changes")?.textContent ?? "").includes("MentionPicker.ts"),
          traces: document.querySelectorAll("#workbench-trace-list .workbench-item").length,
        })`);
        assert.equal(workbench.selected, "workbench-tab-trace");
        assert.ok(workbench.files > 0);
        assert.equal(workbench.changes, true);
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

    await runCheck("mobile-layout", "the mobile viewport has no overflow and a working sidebar toggle", async () => {
      await connection.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await sleep(300);
      const before = await connection.evaluate(`(() => {
        const button = document.querySelector("#menu-open");
        const rect = button.getBoundingClientRect();
        const composer = document.querySelector(".composer").getBoundingClientRect();
        const optionLabels = [...document.querySelectorAll(".composer-option > span")].map((span) => span.getBoundingClientRect().height);
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          menuVisible: rect.width > 0 && rect.height > 0,
          expanded: button.getAttribute("aria-expanded"),
          bodyOpen: document.body.classList.contains("sidebar-open"),
          composerBottom: composer.bottom,
          viewportHeight: window.innerHeight,
          optionLabels,
        };
      })()`);
      assert.ok(before.overflow <= 1, `horizontal overflow: ${before.overflow}px`);
      assert.ok(before.composerBottom <= before.viewportHeight + 1, `composer bottom ${before.composerBottom} exceeds viewport ${before.viewportHeight}`);
      assert.ok(before.optionLabels.every((height) => height <= 24), `composer option labels wrapped: ${JSON.stringify(before.optionLabels)}`);
      assert.equal(before.menuVisible, true);
      assert.equal(before.expanded, "false");
      assert.equal(before.bodyOpen, false);
      await connection.evaluate('document.querySelector("#menu-open").click()');
      await waitFor(connection, 'document.body.classList.contains("sidebar-open") === true && document.querySelector("#menu-open").getAttribute("aria-expanded") === "true"', 3000);
      await connection.evaluate('document.querySelector("#sidebar-backdrop").click()');
      await waitFor(connection, 'document.body.classList.contains("sidebar-open") === false && document.querySelector("#menu-open").getAttribute("aria-expanded") === "false"', 3000);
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
      const mobileCanvas = assertRegionColor(mobileImage, { x: 140, y: 120, width: 120, height: 80 }, [255, 255, 255], 6, "mobile canvas");
      return `no overflow; sidebar and workbench drawers toggled open and closed; mobile-light.png (${mobileShot.bytes} bytes, canvas ${mobileCanvas})${assertBaselineDifference(mobileShot, "mobile-light.png")}`;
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
        const longShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-long-conversation.png", baseline);
        const longImage = decodePng(longShot.buffer);
        const longCanvas = assertRegionColor(longImage, { x: 1180, y: 560, width: 180, height: 100 }, [255, 255, 255], 6, "long-conversation canvas");
        return `api ${apiMs.toFixed(0)}ms (60 turns, 160 omitted); initial ${initialMs}ms; switch ${switchMs}ms; ${graph.nodes} DOM nodes; screenshot ${longShot.bytes} bytes (canvas ${longCanvas})${assertBaselineDifference(longShot, "desktop-long-conversation.png")}`;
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
