#!/usr/bin/env node
/**
 * Real-browser check for the desktop shell: a repeatable eval, not a product CLI.
 *
 * Starts an isolated Companion server, opens its page in headless Chrome through
 * the DevTools Protocol, exercises the composer, theme, palette, modal focus
 * containment and mobile layout, writes screenshots plus `report.json` and
 * `report.txt` to the output directory, and exits non-zero when any check fails.
 * When no Chrome or Chromium is installed it writes a skipped report and exits 0.
 *
 * Usage:
 *   npm run browser:e2e
 *   npm run browser:e2e -- --out .clone-ai/browser-check
 *   CLONE_AI_CHROME=/path/to/chrome CLONE_AI_CHROME_NO_SANDBOX=1 npm run browser:e2e
 *
 * 桌面外壳的真实浏览器检查：可重复运行的 eval，不是产品 CLI。
 *
 * 启动隔离的 Companion 服务，通过 DevTools Protocol 在无头 Chrome 中打开页面，走一遍输入框、
 * 主题、命令面板、弹层焦点隔离与移动端布局，把截图以及 `report.json`、`report.txt` 写入输出
 * 目录；任一检查失败则以非零码退出。没有安装 Chrome/Chromium 时写入跳过报告并以 0 退出。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startCompanionServer } from "../src/companion-server.ts";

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

async function captureScreenshot(connection, outputDirectory, screenshots, name) {
  const result = await connection.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const bytes = Buffer.from(result.data, "base64");
  await writeFile(join(outputDirectory, name), bytes);
  screenshots.push({ name, bytes: bytes.length });
  return bytes.length;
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
  await writeFile(join(workspacePath, "src", "features", "MentionPicker.ts"), "export const mentionPicker = true;\n");
  await writeFile(join(workspacePath, "README.md"), "# Browser check workspace\n");

  const checks = [];
  const screenshots = [];
  const consoleErrors = [];
  let browserName = "";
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

    await runCheck("screenshot-desktop-dark", "desktop dark screenshot is written", async () =>
      `desktop-dark.png (${await captureScreenshot(connection, outputDirectory, screenshots, "desktop-dark.png")} bytes)`);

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

    await runCheck("screenshot-desktop-light", "desktop light screenshot is written", async () =>
      `desktop-light.png (${await captureScreenshot(connection, outputDirectory, screenshots, "desktop-light.png")} bytes)`);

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
        await connection.evaluate('document.querySelector("#workbench-toggle").click()');
        await waitFor(connection, 'document.querySelector("#workbench")?.hidden === false && document.querySelector("#workbench-toggle")?.getAttribute("aria-expanded") === "true"', 3000);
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
        const workbenchShot = await captureScreenshot(connection, outputDirectory, screenshots, "desktop-workbench.png");
        await connection.evaluate('document.querySelector("#workbench-file-back").click()');
        await waitFor(connection, 'document.querySelector("#workbench-file-list")?.hidden === false', 3000);
        await connection.evaluate(`document.querySelector('[data-workbench-tab="changes"]').click()`);
        await waitFor(connection, 'document.querySelector("#workbench-panel-changes")?.hidden === false && (document.querySelector("#workbench-changes")?.textContent ?? "").trim().length > 0 && !(document.querySelector("#workbench-changes")?.textContent ?? "").includes("正在读取")', 5000);
        const changesText = await connection.evaluate('document.querySelector("#workbench-changes").textContent.trim()');
        assert.match(changesText, /not a git repository|不是 Git 仓库|工作区干净/);
        await connection.evaluate(`document.querySelector('[data-workbench-tab="trace"]').click()`);
        await waitFor(connection, 'document.querySelector("#workbench-panel-trace")?.hidden === false && (document.querySelector("#workbench-trace-list")?.textContent ?? "").includes("运行") && !(document.querySelector("#workbench-trace-list")?.textContent ?? "").includes("正在读取")', 5000);
        await pressKey(connection, "Escape", { windowsVirtualKeyCode: 27 });
        await waitFor(connection, 'document.querySelector("#workbench")?.hidden === true && document.querySelector("#workbench-toggle")?.getAttribute("aria-expanded") === "false"', 3000);
        await waitFor(connection, 'document.activeElement?.id === "workbench-toggle"', 3000);
        return `${names.length} files listed, snapshot viewer (${workbenchShot} bytes), changes and trace tabs, Escape restored focus`;
      } finally {
        const stillOpen = await connection.evaluate('document.querySelector("#workbench")?.hidden === false').catch(() => false);
        if (stillOpen) {
          await connection.evaluate('document.querySelector("#workbench-close")?.click()').catch(() => undefined);
          await sleep(100);
        }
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
      await connection.evaluate('document.querySelector("#workbench-toggle").click()');
      await waitFor(connection, 'document.querySelector("#workbench")?.hidden === false && document.querySelector("#workbench-backdrop")?.hidden === false', 3000);
      const drawer = await connection.evaluate(`(() => {
        const rect = document.querySelector("#workbench").getBoundingClientRect();
        return { width: Math.round(rect.width), viewport: window.innerWidth };
      })()`);
      assert.ok(drawer.width <= drawer.viewport && drawer.width >= 360, `workbench drawer width ${drawer.width} in viewport ${drawer.viewport}`);
      await connection.evaluate('document.querySelector("#workbench-backdrop").click()');
      await waitFor(connection, 'document.querySelector("#workbench")?.hidden === true && document.querySelector("#workbench-toggle")?.getAttribute("aria-expanded") === "false"', 3000);
      const bytes = await captureScreenshot(connection, outputDirectory, screenshots, "mobile-light.png");
      return `no overflow; sidebar and workbench drawers toggled open and closed; mobile-light.png (${bytes} bytes)`;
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
