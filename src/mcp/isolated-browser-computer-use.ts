#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "computer-use-isolated-browser";
const SERVER_VERSION = "1.0.0";
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const SETTLE_MS = 150;
const BATCH_LIMIT = 12;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const KEY_CODES: Record<string, { key: string; code: string; virtualKey: number }> = {
  enter: { key: "Enter", code: "Enter", virtualKey: 13 },
  tab: { key: "Tab", code: "Tab", virtualKey: 9 },
  escape: { key: "Escape", code: "Escape", virtualKey: 27 },
  backspace: { key: "Backspace", code: "Backspace", virtualKey: 8 },
  delete: { key: "Delete", code: "Delete", virtualKey: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", virtualKey: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", virtualKey: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", virtualKey: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", virtualKey: 39 },
  home: { key: "Home", code: "Home", virtualKey: 36 },
  end: { key: "End", code: "End", virtualKey: 35 },
  pageup: { key: "PageUp", code: "PageUp", virtualKey: 33 },
  pagedown: { key: "PageDown", code: "PageDown", virtualKey: 34 },
  space: { key: " ", code: "Space", virtualKey: 32 },
};

const KEY_ALIASES: Record<string, string> = {
  return: "enter",
  esc: "escape",
  " ": "space",
  del: "delete",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
};

export interface IsolatedMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface IsolatedBrowserConfig {
  startUrl?: string;
  allowedOrigins: readonly string[];
  width?: number;
  height?: number;
  chromePath?: string;
  settleMs?: number;
}

export interface IsolatedToolResult {
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  isError: boolean;
}

export interface IsolatedBrowserSession {
  cdp: CdpConnection;
  child: ChildProcess;
  profileDirectory: string;
  width: number;
  height: number;
  allowedOrigins: readonly string[];
  close(): Promise<void>;
}

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

class CdpConnection {
  #socket: WebSocket;
  #nextId = 0;
  #pending = new Map<number, PendingCall>();

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
      try {
        message = JSON.parse(String(event.data)) as typeof message;
      } catch {
        return;
      }
      if (message.id === undefined) return;
      const waiter = this.#pending.get(message.id);
      if (waiter === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new Error(message.error.message ?? "DevTools command failed"));
      else waiter.resolve(message.result ?? {});
    });
    socket.addEventListener("close", () => {
      const error = new Error("The isolated browser connection closed.");
      for (const waiter of this.#pending.values()) waiter.reject(error);
      this.#pending.clear();
    });
  }

  static async connect(url: string): Promise<CdpConnection> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not connect to the isolated browser DevTools endpoint.")), { once: true });
    });
    return new CdpConnection(socket);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.#nextId + 1;
      this.#nextId = id;
      this.#pending.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression: string): Promise<unknown> {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    return (result.result as { value?: unknown } | undefined)?.value;
  }

  close(): void {
    try {
      this.#socket.close();
    } catch {
    }
  }
}

export function discoverIsolatedBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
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
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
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

export function normalizeAllowedOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid allowed origin: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("The isolated browser accepts only http and https origins.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("Allowed origins must not contain embedded credentials.");
  }
  return parsed.origin;
}

export function isAllowedBrowserUrl(raw: string, allowedOrigins: readonly string[]): boolean {
  if (raw === "about:blank") return true;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username.length > 0 || parsed.password.length > 0) {
    return false;
  }
  return allowedOrigins.includes(parsed.origin);
}

export function isolatedBrowserToolDeclarations(width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT): IsolatedMcpTool[] {
  const pointProperties = {
    x: { type: "number", description: "X pixel measured from the left edge of the isolated viewport." },
    y: { type: "number", description: "Y pixel measured from the top edge of the isolated viewport." },
  };
  return [
    {
      name: "screenshot",
      description: `Capture the isolated headless browser viewport (${width}x${height}). This never captures the user's desktop. Returns a PNG plus URL, title and viewport size. No arguments.`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "navigate",
      description: "Open an http(s) URL whose origin is in this isolated workspace's allowed-origin list. Args: {\"url\": string}.",
      inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    },
    {
      name: "click",
      description: "Left/right/middle-click at a viewport pixel coordinate in the isolated browser. Args: {x, y, button?: 'left'|'right'|'middle', count?: 1|2}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: {
          ...pointProperties,
          button: { type: "string", enum: ["left", "right", "middle"] },
          count: { type: "integer", minimum: 1, maximum: 2 },
        },
        required: ["x", "y"],
        additionalProperties: false,
      },
    },
    {
      name: "type",
      description: "Insert text into the focused control in the isolated browser. Click the field first. Args: {\"text\": string}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
    {
      name: "key",
      description: "Press one key in the isolated browser with optional modifiers (alt, ctrl, meta/cmd, shift). Clipboard shortcuts cmd/ctrl+c, v and x are refused. Args: {\"key\": string, \"modifiers\"?: string[]}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string" },
          modifiers: { type: "array", items: { type: "string" } },
        },
        required: ["key"],
        additionalProperties: false,
      },
    },
    {
      name: "scroll",
      description: "Scroll the isolated browser at viewport pixel (x, y). Positive deltaY scrolls down. Args: {x, y, deltaY, deltaX?}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: { ...pointProperties, deltaX: { type: "number" }, deltaY: { type: "number" } },
        required: ["x", "y", "deltaY"],
        additionalProperties: false,
      },
    },
    {
      name: "drag",
      description: "Drag the left mouse button inside the isolated browser viewport. Args: {x1, y1, x2, y2, steps?}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: {
          x1: pointProperties.x,
          y1: pointProperties.y,
          x2: pointProperties.x,
          y2: pointProperties.y,
          steps: { type: "integer", minimum: 2, maximum: 60 },
        },
        required: ["x1", "y1", "x2", "y2"],
        additionalProperties: false,
      },
    },
    {
      name: "wait",
      description: "Wait without input in the isolated browser (0..3000 ms), then return a fresh screenshot. Args: {\"ms\": number}.",
      inputSchema: {
        type: "object",
        properties: { ms: { type: "number", minimum: 0, maximum: 3000 } },
        required: ["ms"],
        additionalProperties: false,
      },
    },
    {
      name: "act",
      description: "Run 1..12 bounded actions in order in the isolated browser (navigate, click, type, key, scroll, drag or wait), then return per-action results and one fresh screenshot. Args: {\"actions\": [{\"name\": string, ...args}]}.",
      inputSchema: {
        type: "object",
        properties: { actions: { type: "array", items: { type: "object" } } },
        required: ["actions"],
        additionalProperties: false,
      },
    },
  ];
}

export async function navigateIsolatedBrowser(session: IsolatedBrowserSession, rawUrl: string): Promise<void> {
  const url = new URL(rawUrl);
  if (!isAllowedBrowserUrl(url.href, session.allowedOrigins)) {
    throw new Error(`URL origin is outside this isolated browser's allowed origins: ${url.origin}`);
  }
  await session.cdp.send("Page.navigate", { url: url.href });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ready = await session.cdp.evaluate("document.readyState").catch(() => "loading");
    if (ready === "complete" || ready === "interactive") break;
    await sleep(50);
  }
  const current = String(await session.cdp.evaluate("location.href").catch(() => ""));
  if (!isAllowedBrowserUrl(current, session.allowedOrigins)) {
    throw new Error(`Navigation left the allowed origins: ${current || url.href}`);
  }
}

export async function launchIsolatedBrowser(config: IsolatedBrowserConfig): Promise<IsolatedBrowserSession> {
  const allowedOrigins = [...new Set(config.allowedOrigins.map(normalizeAllowedOrigin))];
  if (allowedOrigins.length === 0) throw new Error("At least one allowed origin is required for the isolated browser.");
  const width = config.width ?? DEFAULT_WIDTH;
  const height = config.height ?? DEFAULT_HEIGHT;
  if (!Number.isInteger(width) || width < 320 || width > 4096 || !Number.isInteger(height) || height < 240 || height > 4096) {
    throw new Error("Viewport width and height must be integers within 320..4096 and 240..4096.");
  }
  const binary = config.chromePath ?? discoverIsolatedBrowser();
  if (binary === undefined) {
    throw new Error("Chrome/Chromium was not found. Set CLONE_AI_CHROME to a local browser executable.");
  }
  if (config.startUrl !== undefined && !isAllowedBrowserUrl(config.startUrl, allowedOrigins)) {
    throw new Error("The start URL must use an allowed origin.");
  }
  const profileDirectory = await mkdtemp(join(tmpdir(), "clone-ai-computer-use-browser-"));
  await chmod(profileDirectory, 0o700);
  const browserArguments = [
    "--headless=new",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-sync",
    "--disable-translate",
    "--mute-audio",
    "--window-size=" + width + "," + height,
    "--user-data-dir=" + profileDirectory,
    "--remote-debugging-port=0",
    ...(process.env.CLONE_AI_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child = spawn(binary, browserArguments, { stdio: "ignore" });
  let spawnError: Error | undefined;
  child.once("error", (error) => { spawnError = error; });
  const portFile = join(profileDirectory, "DevToolsActivePort");
  let port: number | undefined;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (spawnError !== undefined) break;
    if (child.exitCode !== null) break;
    if (existsSync(portFile)) {
      const line = readFileSync(portFile, "utf8").split("\n")[0]?.trim();
      if (line !== undefined && Number(line) > 0) {
        port = Number(line);
        break;
      }
    }
    await sleep(100);
  }
  if (port === undefined) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(profileDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(spawnError?.message ?? "The isolated headless browser did not expose a DevTools port.");
  }
  let cdp: CdpConnection | undefined;
  try {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((target) => target.type === "page" && typeof target.webSocketDebuggerUrl === "string");
    if (page?.webSocketDebuggerUrl === undefined) throw new Error("The isolated browser did not create a page target.");
    cdp = await CdpConnection.connect(page.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    const session: IsolatedBrowserSession = {
      cdp,
      child,
      profileDirectory,
      width,
      height,
      allowedOrigins,
      async close() {
        cdp?.close();
        if (child.exitCode === null) {
          const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
          child.kill("SIGTERM");
          const timeout = setTimeout(() => {
            if (child.exitCode === null) child.kill("SIGKILL");
          }, 1_000);
          timeout.unref();
          await Promise.race([closed, sleep(1_200)]);
          clearTimeout(timeout);
        }
        await rm(profileDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
      },
    };
    if (config.startUrl !== undefined) await navigateIsolatedBrowser(session, config.startUrl);
    return session;
  } catch (error) {
    cdp?.close();
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(profileDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export interface IsolatedBrowserExecutor {
  execute(name: string, rawArguments?: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<IsolatedToolResult>;
}

export function createIsolatedBrowserExecutor(
  session: IsolatedBrowserSession,
  options: { settleMs?: number } = {},
): IsolatedBrowserExecutor {
  const settleMs = options.settleMs ?? SETTLE_MS;
  const actionNames = new Set(["navigate", "click", "type", "key", "scroll", "drag", "wait"]);

  const numeric = (value: unknown, label: string): number => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error(label + " must be a finite number.");
    return parsed;
  };

  const checkPoint = (x: number, y: number): { x: number; y: number } => {
    if (x < 0 || y < 0 || x > session.width || y > session.height) {
      throw new Error(`Point (${x}, ${y}) is outside the ${session.width}x${session.height} isolated viewport.`);
    }
    return { x: Math.round(x), y: Math.round(y) };
  };

  const checkCancelled = (context?: { isCancelled?: () => boolean }): void => {
    if (context?.isCancelled?.() === true) throw new Error("The action was cancelled.");
  };

  const mouse = async (type: string, x: number, y: number, extra: Record<string, unknown> = {}): Promise<void> => {
    await session.cdp.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: type === "mousePressed" || type === "mouseReleased" ? 1 : 0,
      ...extra,
    });
  };

  const click = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const point = checkPoint(numeric(args.x, "x"), numeric(args.y, "y"));
    const button = args.button === "right" || args.button === "middle" ? args.button : "left";
    const count = args.count === 2 ? 2 : 1;
    checkCancelled(context);
    await mouse("mouseMoved", point.x, point.y);
    for (let index = 0; index < count; index += 1) {
      checkCancelled(context);
      await mouse("mousePressed", point.x, point.y, { button, clickCount: index + 1 });
      await mouse("mouseReleased", point.x, point.y, { button, clickCount: index + 1 });
    }
  };

  const typeText = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const text = String(args.text ?? "");
    if (text.length > 8_000) throw new Error("type accepts at most 8000 characters per call.");
    checkCancelled(context);
    if (text.length > 0) await session.cdp.send("Input.insertText", { text });
  };

  const pressKey = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const rawKey = String(args.key ?? "");
    if (rawKey.length === 0) throw new Error("key requires a key name.");
    const normalizedKey = KEY_ALIASES[rawKey.toLowerCase()] ?? rawKey.toLowerCase();
    const special = KEY_CODES[normalizedKey];
    const modifiers = new Set((Array.isArray(args.modifiers) ? args.modifiers : []).map((item) => {
      const value = String(item).toLowerCase();
      if (value === "command" || value === "cmd" || value === "meta") return "meta";
      if (value === "control") return "ctrl";
      if (value === "option") return "alt";
      return value;
    }));
    if ([...modifiers].some((modifier) => !["alt", "ctrl", "meta", "shift"].includes(modifier))) {
      throw new Error("Modifiers must be alt, ctrl, meta/cmd or shift.");
    }
    const hasClipboardModifier = modifiers.has("meta") || modifiers.has("ctrl");
    if (hasClipboardModifier && ["c", "v", "x"].includes(normalizedKey)) {
      throw new Error("Clipboard shortcuts are disabled in the isolated browser workspace; use type after clicking a field.");
    }
    if (special === undefined && rawKey.length !== 1) throw new Error(`Unsupported key ${JSON.stringify(rawKey)}.`);
    const key = special?.key ?? rawKey;
    const code = special?.code
      ?? (/^[a-z]$/i.test(rawKey) ? "Key" + rawKey.toUpperCase() : /^[0-9]$/.test(rawKey) ? "Digit" + rawKey : rawKey);
    const virtualKey = special?.virtualKey ?? (rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0);
    const modifierBits = (modifiers.has("alt") ? 1 : 0)
      | (modifiers.has("ctrl") ? 2 : 0)
      | (modifiers.has("meta") ? 4 : 0)
      | (modifiers.has("shift") ? 8 : 0);
    const modifierKey = (modifier: string): { key: string; virtualKey: number } => {
      if (modifier === "ctrl") return { key: "Control", virtualKey: 17 };
      if (modifier === "alt") return { key: "Alt", virtualKey: 18 };
      if (modifier === "shift") return { key: "Shift", virtualKey: 16 };
      return { key: "Meta", virtualKey: 91 };
    };
    checkCancelled(context);
    for (const modifier of modifiers) {
      const info = modifierKey(modifier);
      await session.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: info.key, windowsVirtualKeyCode: info.virtualKey, modifiers: modifierBits });
    }
    const rawKeyDown = modifierBits !== 0 || special !== undefined;
    const params = {
      key,
      code,
      windowsVirtualKeyCode: virtualKey,
      nativeVirtualKeyCode: virtualKey,
      modifiers: modifierBits,
      ...(normalizedKey === "a" && hasClipboardModifier ? { commands: ["SelectAll"] } : {}),
    };
    await session.cdp.send("Input.dispatchKeyEvent", { type: rawKeyDown ? "rawKeyDown" : "keyDown", ...params });
    if (!rawKeyDown && rawKey.length === 1 && rawKey !== " ") {
      await session.cdp.send("Input.dispatchKeyEvent", { type: "char", text: rawKey, ...params });
    }
    await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
    for (const modifier of [...modifiers].reverse()) {
      const info = modifierKey(modifier);
      await session.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: info.key, windowsVirtualKeyCode: info.virtualKey, modifiers: 0 });
    }
  };

  const scroll = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const point = checkPoint(numeric(args.x, "x"), numeric(args.y, "y"));
    const deltaX = numeric(args.deltaX ?? 0, "deltaX");
    const deltaY = numeric(args.deltaY, "deltaY");
    if (Math.abs(deltaX) > 5_000 || Math.abs(deltaY) > 5_000) throw new Error("Scroll deltas must be within -5000..5000.");
    if (deltaX === 0 && deltaY === 0) throw new Error("Scroll needs a non-zero deltaX or deltaY.");
    checkCancelled(context);
    await mouse("mouseMoved", point.x, point.y);
    await mouse("mouseWheel", point.x, point.y, { deltaX, deltaY });
  };

  const drag = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const start = checkPoint(numeric(args.x1, "x1"), numeric(args.y1, "y1"));
    const end = checkPoint(numeric(args.x2, "x2"), numeric(args.y2, "y2"));
    const steps = Math.max(2, Math.min(60, Math.round(Number(args.steps ?? 12) || 12)));
    checkCancelled(context);
    await mouse("mouseMoved", start.x, start.y);
    await mouse("mousePressed", start.x, start.y, { button: "left", clickCount: 1 });
    for (let step = 1; step <= steps; step += 1) {
      checkCancelled(context);
      const ratio = step / steps;
      await mouse("mouseMoved", start.x + (end.x - start.x) * ratio, start.y + (end.y - start.y) * ratio, { button: "left", buttons: 1 });
      await sleep(12);
    }
    await mouse("mouseReleased", end.x, end.y, { button: "left", clickCount: 1 });
  };

  const wait = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const ms = Math.max(0, Math.min(3_000, numeric(args.ms ?? 0, "ms")));
    await sleep(ms);
    checkCancelled(context);
  };

  const performAction = async (name: string, args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    if (name === "click") return click(args, context);
    if (name === "type") return typeText(args, context);
    if (name === "key") return pressKey(args, context);
    if (name === "scroll") return scroll(args, context);
    if (name === "drag") return drag(args, context);
    if (name === "wait") return wait(args, context);
    if (name === "navigate") {
      if (typeof args.url !== "string" || args.url.length === 0) throw new Error("navigate needs a URL string.");
      checkCancelled(context);
      await navigateIsolatedBrowser(session, args.url);
      return;
    }
    throw new Error(`Unknown isolated browser action: ${name}.`);
  };

  const finish = async (note: string): Promise<IsolatedToolResult> => {
    const url = String(await session.cdp.evaluate("location.href").catch(() => ""));
    const title = String(await session.cdp.evaluate("document.title").catch(() => ""));
    if (!isAllowedBrowserUrl(url, session.allowedOrigins)) {
      return { isError: true, text: `The page left the allowed origins (${url || "unknown"}). Use navigate to return to an allowed origin.` };
    }
    const shot = await session.cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
    const image = String(shot.data ?? "");
    if (image.length === 0) return { isError: true, text: "The isolated browser screenshot was empty." };
    return {
      isError: false,
      text: `${note}\nURL: ${url}\nTitle: ${title}\nViewport: ${session.width}x${session.height}`,
      images: [{ data: image, mimeType: "image/png" }],
    };
  };

  return {
    async execute(name, rawArguments = {}, context = {}) {
      const args = rawArguments;
      try {
        checkCancelled(context);
        if (name === "screenshot") return await finish("Current isolated browser screenshot.");
        if (name === "act") {
          const actions = args.actions;
          if (!Array.isArray(actions) || actions.length === 0 || actions.length > BATCH_LIMIT) {
            throw new Error(`act needs 1..${BATCH_LIMIT} actions.`);
          }
          const results: Array<Record<string, unknown>> = [];
          let failure: { index: number; message: string } | undefined;
          for (const [index, item] of actions.entries()) {
            if (context.isCancelled?.() === true) {
              failure = { index, message: "The batch was cancelled; remaining actions were not performed." };
              break;
            }
            const action = typeof item === "object" && item !== null && !Array.isArray(item) ? item as Record<string, unknown> : {};
            const actionName = typeof action.name === "string" ? action.name.toLowerCase() : "";
            if (actionName === "act" || actionName === "screenshot" || !actionNames.has(actionName)) {
              failure = { index, message: "Each action needs a name: navigate, click, type, key, scroll, drag or wait." };
              break;
            }
            try {
              await performAction(actionName, action, context);
              await sleep(actionName === "wait" || actionName === "navigate" ? 0 : 60);
              results.push({ index, name: actionName, ok: true });
            } catch (error) {
              failure = { index, message: error instanceof Error ? error.message : String(error) };
              break;
            }
          }
          const payload = { performed: "act", requested: actions.length, completed: results.length, results, ...(failure === undefined ? {} : { failedIndex: failure.index, error: failure.message }) };
          const final = await finish(JSON.stringify(payload));
          if (failure !== undefined) {
            return { isError: true, text: final.text, ...(final.images === undefined ? {} : { images: final.images }) };
          }
          return final;
        }
        if (!actionNames.has(name)) throw new Error(`Unknown computer-use tool: ${name}.`);
        await performAction(name, args, context);
        if (name !== "wait" && name !== "navigate") await sleep(settleMs);
        return await finish(`${name} completed.`);
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export interface ParsedIsolatedServerArgs {
  startUrl?: string;
  allowedOrigins: string[];
  width: number;
  height: number;
  chromePath?: string;
}

export function parseIsolatedServerArgs(argv: readonly string[]): ParsedIsolatedServerArgs {
  const values = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === undefined || !flag.startsWith("--")) continue;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    const existing = values.get(flag) ?? [];
    existing.push(value);
    values.set(flag, existing);
    index += 1;
  }
  const single = (flag: string): string | undefined => values.get(flag)?.[0];
  const startUrl = single("--url");
  const originValues = (values.get("--allowed-origin") ?? []).flatMap((entry) => entry.split(",")).map((entry) => entry.trim()).filter(Boolean);
  const allowedOrigins = [...new Set(originValues.map(normalizeAllowedOrigin))];
  if (startUrl !== undefined && (allowedOrigins.length === 0) && startUrl !== "about:blank") {
    allowedOrigins.push(normalizeAllowedOrigin(startUrl));
  }
  if (startUrl !== undefined && startUrl !== "about:blank" && !isAllowedBrowserUrl(startUrl, allowedOrigins)) {
    throw new Error("--url must belong to an allowed origin.");
  }
  if (allowedOrigins.length === 0) throw new Error("Provide --url or at least one --allowed-origin.");
  const width = Number(single("--width") ?? DEFAULT_WIDTH);
  const height = Number(single("--height") ?? DEFAULT_HEIGHT);
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error("--width and --height must be integers.");
  const chromePath = single("--chrome");
  return {
    ...(startUrl === "about:blank" || startUrl === undefined ? {} : { startUrl }),
    allowedOrigins,
    width,
    height,
    ...(chromePath === undefined ? {} : { chromePath }),
  };
}

function encodeReply(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

export async function runIsolatedBrowserMcpServer(argv: readonly string[]): Promise<void> {
  const config = parseIsolatedServerArgs(argv);
  const declarations = isolatedBrowserToolDeclarations(config.width, config.height);
  let sessionPromise: Promise<{ session: IsolatedBrowserSession; executor: IsolatedBrowserExecutor }> | undefined;
  const cancelled = new Set<string>();
  let executeQueue: Promise<void> = Promise.resolve();
  const outputQueue: Promise<void>[] = [];
  let outputLock = Promise.resolve();

  const ensureSession = (): Promise<{ session: IsolatedBrowserSession; executor: IsolatedBrowserExecutor }> => {
    if (sessionPromise === undefined) {
      sessionPromise = launchIsolatedBrowser(config)
        .then((session) => ({ session, executor: createIsolatedBrowserExecutor(session) }))
        .catch((error) => {
          sessionPromise = undefined;
          throw error;
        });
    }
    return sessionPromise;
  };

  const writeReply = (value: Record<string, unknown>): void => {
    outputLock = outputLock.then(() => {
      process.stdout.write(encodeReply(value) + "\n");
    }).catch(() => undefined);
    outputQueue.push(outputLock);
  };

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const method = typeof message.method === "string" ? message.method : "";
    const id = message.id;
    if (method === "notifications/cancelled") {
      const params = typeof message.params === "object" && message.params !== null ? message.params as Record<string, unknown> : {};
      if (params.requestId !== undefined) cancelled.add(String(params.requestId));
      return;
    }
    if (id === undefined) return;
    if (method === "initialize") {
      writeReply({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } });
      return;
    }
    if (method === "tools/list") {
      writeReply({ jsonrpc: "2.0", id, result: { tools: declarations } });
      return;
    }
    if (method !== "tools/call") {
      writeReply({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    const params = typeof message.params === "object" && message.params !== null ? message.params as Record<string, unknown> : {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArguments = typeof params.arguments === "object" && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
    const requestKey = String(id);
    executeQueue = executeQueue.then(async () => {
      if (cancelled.has(requestKey)) {
        cancelled.delete(requestKey);
        writeReply({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Cancelled before execution." }] } });
        return;
      }
      if (!declarations.some((tool) => tool.name === toolName)) {
        writeReply({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Unknown computer-use tool." }] } });
        return;
      }
      try {
        const { executor } = await ensureSession();
        const result = await executor.execute(toolName, toolArguments, { isCancelled: () => cancelled.has(requestKey) });
        cancelled.delete(requestKey);
        const content: Array<Record<string, unknown>> = [{ type: "text", text: result.text }];
        for (const image of result.images ?? []) content.push({ type: "image", data: image.data, mimeType: image.mimeType });
        writeReply({ jsonrpc: "2.0", id, result: { ...(result.isError ? { isError: true } : {}), content } });
      } catch (error) {
        cancelled.delete(requestKey);
        writeReply({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] } });
      }
    }).catch(() => undefined);
  });

  const shutdown = async (): Promise<void> => {
    lines.close();
    const pending = sessionPromise;
    if (pending !== undefined) {
      sessionPromise = undefined;
      await pending.then(({ session }) => session.close()).catch(() => undefined);
    }
    await Promise.all(outputQueue).catch(() => undefined);
  };
  lines.on("close", () => { void shutdown().then(() => process.exit(0)); });
  process.on("SIGINT", () => { void shutdown().then(() => process.exit(0)); });
  process.on("SIGTERM", () => { void shutdown().then(() => process.exit(0)); });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runIsolatedBrowserMcpServer(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
}
