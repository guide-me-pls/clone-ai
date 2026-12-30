#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { resolveClonePaths } from "../config/clone-home.ts";
import { annotatePointerCrosshair } from "./png-overlay.ts";

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "computer-use-isolated-browser";
const SERVER_VERSION = "1.4.0";
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const SETTLE_MS = 150;
const BATCH_LIMIT = 12;
const WAIT_FOR_POLL_MS = 60;
const WAIT_FOR_DEFAULT_TIMEOUT_MS = 3_000;
const WAIT_FOR_DEFAULT_STABLE_MS = 200;
const TIMELINE_MAX_EVENTS = 60;
const TIMELINE_MAX_STATES = 24;
const TIMELINE_MAX_IMAGES = 6;
const TIMELINE_MAX_IMAGE_CHARS = 6_000_000;
const STATE_TEXT_MAX_CHARS = 8_000;
const STATE_CONTROL_LIMIT = 220;
/**
 * Production default after the paired architecture trial; callers can still
 * request `observation: "full"`.
 * 配对架构试验后的生产默认值；调用方仍可请求 `observation: "full"`。
 */
export const DEFAULT_ISOLATED_OBSERVATION: "hybrid-delta" = "hybrid-delta";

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
  /** Persistent Chrome profile directory; defaults to the clone home. 持久 Chrome profile 目录；默认在 clone home。 */
  profileDir?: string;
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

export function isolatedBrowserToolDeclarations(
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  options: {
    timeline?: boolean;
    observation?: "full" | "adaptive" | "adaptive-snapshot" | "adaptive-delta" | "hybrid-delta";
    refs?: "element" | "locator";
    snapshotMode?: "full" | "compact";
  } = {},
): IsolatedMcpTool[] {
  const timelineEnabled = options.timeline !== false;
  const adaptiveObservation = (options.observation === "adaptive" || options.observation === "adaptive-snapshot" || options.observation === "adaptive-delta") && timelineEnabled;
  const snapshotReceipt = options.observation === "adaptive-snapshot" && timelineEnabled;
  const hybridDelta = options.observation === "hybrid-delta" && timelineEnabled;
  const deltaReceipt = (options.observation === "adaptive-delta" || hybridDelta) && timelineEnabled;
  const compactSnapshot = options.snapshotMode === "compact";
  const pointProperties = {
    x: { type: "number", description: "X pixel measured from the left edge of the isolated viewport." },
    y: { type: "number", description: "Y pixel measured from the top edge of the isolated viewport." },
  };
  const declarations: IsolatedMcpTool[] = [
    {
      name: "screenshot",
      description: `Capture the isolated headless browser viewport (${width}x${height}). This never captures the user's desktop. Returns a PNG plus URL, title and viewport size. No arguments.`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "snapshot",
      description: "Read a compact semantic snapshot of the current isolated page without taking a screenshot: visible URL, title, page text and interactive controls with stable refs. Prefer this for ordinary forms, dialogs, tabs and reading page text; use screenshot/coordinates for Canvas, visual annotations, drags or final visual verification. Refs are valid only for the current document and go stale after navigation or element removal. Args: {}.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    ...(timelineEnabled
      ? [{
        name: "timeline",
        description: "Read the causal action-state timeline for this isolated browser session without changing the page. With no stateId (optional limit 1..60), returns recent action transitions text-only: before/after state ids, semantic/visual evidence and short deltas. With {stateId}, recalls one retained raw PNG screenshot of that state. The timeline is RAM-only, bounded, never stores typed text arguments or form values, and recall images carry no landing crosshair. Args: {limit?: number, stateId?: string}.",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 60 },
            stateId: { type: "string" },
          },
          additionalProperties: false,
        },
      }]
      : []),
    {
      name: "navigate",
      description: "Open an http(s) URL whose origin is in this isolated workspace's allowed-origin list. Args: {\"url\": string}.",
      inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    },
    {
      name: "click",
      description: "Click a semantic `ref` from the latest snapshot or a viewport pixel point. Args: {ref: string} or {x, y, button?: 'left'|'right'|'middle', count?: 1|2}. A ref is scrolled into view and clicked at its center. Returns a fresh screenshot with a red crosshair at the landing point plus pointer feedback with the real DOM hit target (and the ref when used).",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Control ref from the latest snapshot, e.g. e1." },
          ...pointProperties,
          button: { type: "string", enum: ["left", "right", "middle"] },
          count: { type: "integer", minimum: 1, maximum: 2 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "type",
      description: "Insert text into the focused control, or focus a snapshot `ref` first when provided. Args: {\"text\": string, \"ref\"?: string}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" }, ref: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
    {
      name: "fill",
      description: "Focus a snapshot ref and replace the value of an input, textarea or contenteditable control with the given text, firing normal input/change events. Args: {\"ref\": string, \"text\": string}. Returns a fresh screenshot.",
      inputSchema: {
        type: "object",
        properties: { ref: { type: "string" }, text: { type: "string" } },
        required: ["ref", "text"],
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
      description: "Scroll the isolated browser at viewport pixel (x, y). Positive deltaY scrolls down. Args: {x, y, deltaY, deltaX?}. Returns a fresh screenshot with a red crosshair at the scroll point plus pointer feedback with the DOM hit target.",
      inputSchema: {
        type: "object",
        properties: { ...pointProperties, deltaX: { type: "number" }, deltaY: { type: "number" } },
        required: ["x", "y", "deltaY"],
        additionalProperties: false,
      },
    },
    {
      name: "drag",
      description: "Drag the left mouse button inside the isolated browser viewport. Args: {x1, y1, x2, y2, steps?}. Returns a fresh screenshot with a red crosshair at the destination plus pointer feedback with the DOM hit target there.",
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
      description: "Wait a fixed time without input in the isolated browser (0..3000 ms), then return a fresh screenshot. Use wait_for when the page needs a visible change or a settled frame. Args: {\"ms\": number}.",
      inputSchema: {
        type: "object",
        properties: { ms: { type: "number", minimum: 0, maximum: 3000 } },
        required: ["ms"],
        additionalProperties: false,
      },
    },
    {
      name: "wait_for",
      description: "Wait locally in the isolated browser without input or host capture. Visual conditions: changed (differs from the last returned screenshot; inside act, from the screenshot before the batch), stable (identical for stableMs), settled (changed, then identical for stableMs). DOM conditions: visible/hidden need `selector`; `text` needs `text` (optional `selector`, default body); `url` needs `urlContains`. A timeout is an error and returns a fresh screenshot; inside act it stops later actions. Args: {\"condition\": \"changed\"|\"stable\"|\"settled\"|\"visible\"|\"hidden\"|\"text\"|\"url\", \"timeoutMs\"?: 100..10000, \"stableMs\"?: 0..2000, \"selector\"?: string, \"text\"?: string, \"urlContains\"?: string}.",
      inputSchema: {
        type: "object",
        properties: {
          condition: { type: "string", enum: ["changed", "stable", "settled", "visible", "hidden", "text", "url"] },
          timeoutMs: { type: "number", minimum: 100, maximum: 10_000 },
          stableMs: { type: "number", minimum: 0, maximum: 2_000 },
          selector: { type: "string" },
          text: { type: "string" },
          urlContains: { type: "string" },
        },
        required: ["condition"],
        additionalProperties: false,
      },
    },
    {
      name: "act",
      description: timelineEnabled
        ? "Run 1..12 bounded actions in order in the isolated browser (navigate, click, fill, type, key, scroll, drag, wait or wait_for), then return per-action results, each with a deterministic transition (before/after state ids, changed evidence url/title/text/controls/focus/visual and a short delta), plus one fresh screenshot. Use snapshot refs inside click/fill/type to stay semantic; fall back to coordinates for visual targets or drags. Args: {\"actions\": [{\"name\": string, ...args}]}."
        : "Run 1..12 bounded actions in order in the isolated browser (navigate, click, fill, type, key, scroll, drag, wait or wait_for), then return per-action results and one fresh screenshot. Use snapshot refs inside click/fill/type to stay semantic; fall back to coordinates for visual targets or drags. Args: {\"actions\": [{\"name\": string, ...args}]}.",
      inputSchema: {
        type: "object",
        properties: { actions: { type: "array", items: { type: "object" } } },
        required: ["actions"],
        additionalProperties: false,
      },
    },
  ];
  if (compactSnapshot) {
    const snapshot = declarations.find((tool) => tool.name === "snapshot");
    if (snapshot !== undefined) {
      snapshot.description += " Compact mode caps page text/controls, prefers visible controls and omits form values; take a fresh snapshot after scrolling if needed.";
    }
  }
  if (hybridDelta) {
    const snapshot = declarations.find((tool) => tool.name === "snapshot");
    if (snapshot !== undefined) {
      snapshot.description += " Hybrid delta mode: action responses already include a fresh screenshot and incremental semantic changes with fresh refs; call snapshot only for the initial page or when you need full text or unchanged controls omitted from receipts. Do not call snapshot automatically after each action or at the end merely to verify; the action response already includes the fresh screenshot and incremental changes.";
    }
  }
  if (adaptiveObservation || hybridDelta) {
    const actionNames = new Set(["navigate", "click", "type", "fill", "key", "scroll", "drag", "wait", "wait_for", "act"]);
    for (const tool of declarations) {
      if (!actionNames.has(tool.name)) continue;
      if (tool.name === "act") {
        tool.description += hybridDelta
          ? " Hybrid delta observation mode: keeps the final screenshot and also returns incremental semantic snapshot changes with fresh refs when a snapshot baseline exists."
          : deltaReceipt
          ? " Adaptive observation mode with incremental snapshot receipts: changed page-text lines and added/removed/changed controls with fresh refs are returned without repeating the full page or a screenshot when every action has semantic evidence; the final screenshot is attached only if an action is visual-only/unchanged, fails, or lacks semantic evidence."
          : snapshotReceipt
          ? " Adaptive observation mode with snapshot receipts: an updated semantic snapshot is returned without a screenshot when every action has semantic evidence; the final screenshot is attached only if an action is visual-only/unchanged, fails, or lacks semantic evidence."
          : " Adaptive observation mode: a text transition receipt is returned without a screenshot when every action has semantic evidence; the final screenshot is attached only if an action is visual-only/unchanged, fails, or lacks semantic evidence.";
      } else {
        tool.description += hybridDelta
          ? " Hybrid delta observation mode: keeps the fresh screenshot and also returns incremental semantic snapshot changes with fresh refs when a snapshot baseline exists."
          : deltaReceipt
          ? " Adaptive observation mode with incremental snapshot receipts: changed page-text lines and added/removed/changed controls with fresh refs are returned without repeating the full page or a screenshot; a screenshot is attached for visual-only/unchanged outcomes or errors. Call snapshot for the full page."
          : snapshotReceipt
          ? " Adaptive observation mode with snapshot receipts: semantic evidence returns an updated semantic snapshot without a screenshot; a screenshot is attached for visual-only/unchanged outcomes or errors. Call screenshot explicitly whenever visual confirmation is needed."
          : " Adaptive observation mode: semantic evidence returns a text transition receipt without a screenshot; a screenshot is attached for visual-only/unchanged outcomes or errors. Call screenshot explicitly whenever visual confirmation is needed.";
      }
    }
  }
  return declarations;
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
  // Keep the profile under the clone home instead of a temp directory so a
  // login made in one turn still applies after the MCP server restarts.
  // 把 profile 放在 clone home 下而不是临时目录，因此某一回合的登录态在 MCP 服务器重启后仍然有效。
  const profileDirectory = config.profileDir ?? join(resolveClonePaths().dataDirectory, "browser-profiles", "computer-use");
  await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
  await chmod(profileDirectory, 0o700);
  // A persistent profile keeps the previous run's DevToolsActivePort file; remove
  // only that stale port file so a restart never connects to a dead port.
  // 持久 profile 会残留上次运行的 DevToolsActivePort 文件；只清掉这个过期端口文件，
  // 避免重启时连到一个已经不存在的端口。
  const portFile = join(profileDirectory, "DevToolsActivePort");
  await rm(portFile, { force: true });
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
    // Keep the persistent profile so a later start reuses the same login state.
    // 保留持久 profile，下次启动继续使用同一份登录态。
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
        // The profile directory is persistent and intentionally kept on disk.
        // profile 目录是持久的，刻意保留在磁盘上。
      },
    };
    if (config.startUrl !== undefined) await navigateIsolatedBrowser(session, config.startUrl);
    return session;
  } catch (error) {
    cdp?.close();
    if (child.exitCode === null) child.kill("SIGKILL");
    // Do not delete the profile on failure: it holds the owner's login state.
    // 失败时不删除 profile：它保存着所有者的登录态。
    throw error;
  }
}

export interface IsolatedBrowserExecutor {
  execute(name: string, rawArguments?: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<IsolatedToolResult>;
}

type WaitForCondition = "changed" | "stable" | "settled" | "visible" | "hidden" | "text" | "url";

interface WaitForOutcome {
  performed: "wait_for";
  condition: WaitForCondition;
  met: boolean;
  changed: boolean;
  elapsedMs: number;
  frames: number;
  stableForMs: number;
  timeoutMs: number;
}

interface HitTarget {
  tag: string;
  role?: string;
  name?: string;
}

interface PointerFeedback {
  verb: string;
  x: number;
  y: number;
  hit?: HitTarget;
  ref?: string;
}

interface ActionOutcome {
  waitFor?: WaitForOutcome;
  pointer?: PointerFeedback;
}

type TransitionEvidence = "url" | "title" | "text" | "controls" | "focus" | "visual";

interface SemanticState {
  url: string;
  title: string;
  textLines: string[];
  controls: string[];
  focus: string;
  semanticHash: string;
}

interface CapturedState {
  semantic: SemanticState;
  image: string;
  visualHash: string;
}

interface SnapshotControl {
  ref: string;
  tag: string;
  role: string;
  name: string;
  id: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  visible: boolean;
  context: string;
}

interface RawSnapshot {
  url: string;
  title: string;
  focus: string;
  width: number;
  height: number;
  text: string;
  textLength: number;
  textTruncated: boolean;
  elements: SnapshotControl[];
  truncated: boolean;
}

interface TimelineStateRecord {
  id: string;
  ordinal: number;
  createdAt: number;
  url: string;
  title: string;
  focus: string;
  textLines: string[];
  controls: string[];
  semanticHash: string;
  visualHash: string;
  image?: string;
}

interface TimelineTransition {
  eventId: string;
  beforeStateId: string;
  afterStateId: string;
  changed: boolean;
  evidence: TransitionEvidence[];
  summary: string;
  delta?: Record<string, unknown>;
  hint?: string;
}

interface TimelineEventRecord {
  id: string;
  action: string;
  ok: boolean;
  createdAt: number;
  transition: TimelineTransition;
  waitFor?: WaitForOutcome;
  pointer?: PointerFeedback;
}

interface ObservedState {
  record: TimelineStateRecord;
  captured: CapturedState;
}

export function createIsolatedBrowserExecutor(
  session: IsolatedBrowserSession,
  options: {
    settleMs?: number;
    timeline?: boolean;
    observation?: "full" | "adaptive" | "adaptive-snapshot" | "adaptive-delta" | "hybrid-delta";
    refs?: "element" | "locator";
    snapshotMode?: "full" | "compact";
  } = {},
): IsolatedBrowserExecutor {
  const settleMs = options.settleMs ?? SETTLE_MS;
  const timelineEnabled = options.timeline !== false;
  const adaptiveObservation = (options.observation === "adaptive" || options.observation === "adaptive-snapshot" || options.observation === "adaptive-delta") && timelineEnabled;
  const snapshotReceipt = options.observation === "adaptive-snapshot" && timelineEnabled;
  const hybridDelta = options.observation === "hybrid-delta" && timelineEnabled;
  const deltaReceipt = (options.observation === "adaptive-delta" || hybridDelta) && timelineEnabled;
  const locatorRefs = options.refs === "locator";
  const compactSnapshot = options.snapshotMode === "compact";
  const actionNames = new Set(["navigate", "click", "fill", "type", "key", "scroll", "drag", "wait", "wait_for"]);
  let lastObservedHash: string | undefined;
  let currentObservation: ObservedState | undefined;
  let lastSnapshotRaw: RawSnapshot | undefined;
  let nextStateId = 1;
  let nextEventId = 1;
  const timelineStates: TimelineStateRecord[] = [];
  const timelineEvents: TimelineEventRecord[] = [];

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

  const frameHash = (image: string): string => createHash("sha256").update(Buffer.from(image, "base64")).digest("hex");

  const capturePng = async (): Promise<{ image: string; hash: string }> => {
    const shot = await session.cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
    const image = String(shot.data ?? "");
    if (image.length === 0) throw new Error("The isolated browser screenshot was empty.");
    return { image, hash: frameHash(image) };
  };

  const checkCancelled = (context?: { isCancelled?: () => boolean }): void => {
    if (context?.isCancelled?.() === true) throw new Error("The action was cancelled.");
  };

  const readSemanticState = async (): Promise<SemanticState> => {
    const raw = await session.cdp.evaluate(`(() => {
      const clean = (value) => String(value || "").replace(/\\s+/g, " ").trim();
      const visibility = new WeakMap();
      const isVisible = (el) => {
        if (!(el instanceof Element)) return false;
        const cached = visibility.get(el);
        if (cached !== undefined) return cached;
        let visible = !el.closest("[hidden]");
        if (visible) {
          const style = getComputedStyle(el);
          visible = style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
        }
        visibility.set(el, visible);
        return visible;
      };
      const textLines = [];
      let textChars = 0;
      let visited = 0;
      const skipText = "script, style, noscript, template, input, textarea, select, option, [contenteditable=''], [contenteditable='true']";
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && visited < 2500 && textChars < ${STATE_TEXT_MAX_CHARS}) {
        visited += 1;
        const parent = node.parentElement;
        if (parent && !parent.closest(skipText) && isVisible(parent)) {
          const value = clean(node.nodeValue);
          if (value) {
            const remaining = ${STATE_TEXT_MAX_CHARS} - textChars;
            const line = value.slice(0, remaining);
            if (line) {
              textLines.push(line);
              textChars += line.length + 1;
            }
          }
        }
        node = walker.nextNode();
      }
      const selector = 'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [contenteditable="true"], [data-vendor], [onclick], [tabindex]:not([tabindex="-1"])';
      const controls = [];
      const seen = new Set();
      const addControl = (el) => {
        if (!(el instanceof Element) || seen.has(el) || el.closest("[hidden]")) return;
        seen.add(el);
        const tag = el.tagName.toLowerCase();
        const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
        const inferred = tag === "button" ? "button" : tag === "a" ? "link" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : tag === "input" ? ({ checkbox: "checkbox", radio: "radio", button: "button", submit: "button", file: "file" }[type] || "textbox") : tag;
        const role = el.getAttribute("role") || inferred || tag;
        let name = clean(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || "");
        if (!name && (tag === "input" || tag === "textarea" || tag === "select")) {
          const id = el.id || "";
          const label = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : null;
          if (label) name = clean(label.innerText || label.textContent || "");
        }
        if (!name) name = clean(el.innerText || el.textContent || "");
        name = name.slice(0, 80);
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        const visible = style.display !== "none" && style.visibility !== "hidden" && box.width > 1 && box.height > 1;
        const flags = [];
        if (el.disabled) flags.push("disabled");
        if (el.checked) flags.push("checked");
        if (!visible) flags.push("hidden");
        const idPart = el.id ? " id=" + String(el.id).slice(0, 40) : "";
        const flagPart = flags.length > 0 ? " " + flags.join(" ") : "";
        controls.push(role + " " + JSON.stringify(name) + idPart + flagPart);
      };
      for (const el of document.querySelectorAll(selector)) {
        addControl(el);
        if (controls.length >= ${STATE_CONTROL_LIMIT}) break;
      }
      const active = document.activeElement;
      let focus = "";
      if (active && active !== document.body && active !== document.documentElement) {
        const tag = active.tagName.toLowerCase();
        const type = tag === "input" ? (active.getAttribute("type") || "text").toLowerCase() : "";
        const inferred = tag === "button" ? "button" : tag === "a" ? "link" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : tag === "input" ? ({ checkbox: "checkbox", radio: "radio", button: "button", submit: "button", file: "file" }[type] || "textbox") : tag;
        const role = active.getAttribute("role") || inferred || tag;
        const name = clean(active.getAttribute("aria-label") || active.getAttribute("title") || active.getAttribute("placeholder") || active.id || "");
        focus = role + (name ? " " + JSON.stringify(name) : "");
      }
      return { url: location.href, title: document.title, textLines, controls, focus };
    })()`);
    if (typeof raw !== "object" || raw === null) throw new Error("The semantic state probe returned no result.");
    const value = raw as Record<string, unknown>;
    const url = typeof value.url === "string" ? value.url : "";
    if (!isAllowedBrowserUrl(url, session.allowedOrigins)) {
      throw new Error(`The page left the allowed origins (${url || "unknown"}). Use navigate to return to an allowed origin.`);
    }
    const textLines = Array.isArray(value.textLines)
      ? value.textLines.filter((line): line is string => typeof line === "string").slice(0, 2500)
      : [];
    const controls = Array.isArray(value.controls)
      ? value.controls.filter((line): line is string => typeof line === "string").slice(0, STATE_CONTROL_LIMIT)
      : [];
    const title = typeof value.title === "string" ? value.title : "";
    const focus = typeof value.focus === "string" ? value.focus : "";
    const semanticHash = createHash("sha256")
      .update(JSON.stringify({ url, title, textLines, controls, focus }))
      .digest("hex");
    return { url, title, textLines, controls, focus, semanticHash };
  };

  const captureState = async (): Promise<CapturedState> => {
    const [semantic, shot] = await Promise.all([readSemanticState(), capturePng()]);
    return { semantic, image: shot.image, visualHash: shot.hash };
  };

  const trimTimelineImages = (): void => {
    const withImages = timelineStates.filter((state) => state.image !== undefined);
    let totalChars = withImages.reduce((sum, state) => sum + (state.image?.length ?? 0), 0);
    while (withImages.length > TIMELINE_MAX_IMAGES || totalChars > TIMELINE_MAX_IMAGE_CHARS) {
      const victim = withImages.shift();
      if (victim?.image === undefined) break;
      totalChars -= victim.image.length;
      victim.image = undefined;
    }
  };

  const recordState = (captured: CapturedState): ObservedState => {
    const existing = currentObservation?.record;
    if (existing !== undefined
      && existing.semanticHash === captured.semantic.semanticHash
      && existing.visualHash === captured.visualHash) {
      if (existing.image === undefined) {
        existing.image = captured.image;
        trimTimelineImages();
      }
      const observed = { record: existing, captured };
      currentObservation = observed;
      return observed;
    }
    const record: TimelineStateRecord = {
      id: `s${nextStateId}`,
      ordinal: nextStateId,
      createdAt: Date.now(),
      url: captured.semantic.url,
      title: captured.semantic.title,
      focus: captured.semantic.focus,
      textLines: captured.semantic.textLines,
      controls: captured.semantic.controls,
      semanticHash: captured.semantic.semanticHash,
      visualHash: captured.visualHash,
      image: captured.image,
    };
    nextStateId += 1;
    timelineStates.push(record);
    if (timelineStates.length > TIMELINE_MAX_STATES) {
      timelineStates.splice(0, timelineStates.length - TIMELINE_MAX_STATES);
    }
    const observed = { record, captured };
    currentObservation = observed;
    trimTimelineImages();
    return observed;
  };

  const captureAndRecordState = async (): Promise<ObservedState> => recordState(await captureState());

  const listDiff = (before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } => {
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    return {
      added: [...afterSet].filter((item) => !beforeSet.has(item)),
      removed: [...beforeSet].filter((item) => !afterSet.has(item)),
    };
  };

  const compactDelta = (items: readonly string[]): string[] => items.slice(0, 3).map((item) => (
    item.length > 80 ? `${item.slice(0, 77)}...` : item
  ));

  const buildTransition = (
    eventId: string,
    before: TimelineStateRecord,
    after: TimelineStateRecord,
    actionName: string,
  ): TimelineTransition => {
    const evidence: TransitionEvidence[] = [];
    const delta: Record<string, unknown> = {};
    const parts: string[] = [];
    if (before.url !== after.url) {
      evidence.push("url");
      delta.url = { before: before.url, after: after.url };
      parts.push("url changed");
    }
    if (before.title !== after.title) {
      evidence.push("title");
      delta.title = { before: before.title, after: after.title };
      parts.push("title changed");
    }
    const textDelta = listDiff(before.textLines, after.textLines);
    if (textDelta.added.length > 0 || textDelta.removed.length > 0) {
      evidence.push("text");
      delta.textAdded = compactDelta(textDelta.added);
      delta.textRemoved = compactDelta(textDelta.removed);
      parts.push(`text +${textDelta.added.length}/-${textDelta.removed.length}`);
    }
    const controlDelta = listDiff(before.controls, after.controls);
    if (controlDelta.added.length > 0 || controlDelta.removed.length > 0) {
      evidence.push("controls");
      delta.controlsAdded = compactDelta(controlDelta.added);
      delta.controlsRemoved = compactDelta(controlDelta.removed);
      parts.push(`controls +${controlDelta.added.length}/-${controlDelta.removed.length}`);
    }
    if (before.focus !== after.focus) {
      evidence.push("focus");
      delta.focus = { before: before.focus, after: after.focus };
      parts.push("focus changed");
    }
    if (before.visualHash !== after.visualHash) {
      evidence.push("visual");
      delta.visualChanged = true;
      parts.push("visual changed");
    }
    let summary = "unchanged: no semantic or visual difference";
    if (evidence.length === 1 && evidence[0] === "visual") {
      summary = "visual-only change; page semantics unchanged (input values are intentionally excluded)";
    } else if (evidence.length > 0) {
      summary = parts.join("; ");
    }
    const mutatingActions = new Set(["navigate", "click", "fill", "type", "key", "scroll", "drag"]);
    let hint: string | undefined;
    if (evidence.length === 0 && mutatingActions.has(actionName)) {
      hint = "No state change detected; inspect or wait_for before assuming the action took effect.";
    } else if (evidence.length === 1 && evidence[0] === "visual" && mutatingActions.has(actionName)) {
      hint = "Visual-only change; page semantics unchanged (form/input values are intentionally excluded). Do not treat motion alone as task progress.";
    }
    return {
      eventId,
      beforeStateId: before.id,
      afterStateId: after.id,
      changed: evidence.length > 0,
      evidence,
      summary,
      ...(evidence.length === 0 ? {} : { delta }),
      ...(hint === undefined ? {} : { hint }),
    };
  };

  const recordTransition = (
    actionName: string,
    before: TimelineStateRecord,
    after: TimelineStateRecord,
    options: { ok?: boolean; waitFor?: WaitForOutcome; pointer?: PointerFeedback } = {},
  ): TimelineTransition => {
    const eventId = `a${nextEventId}`;
    nextEventId += 1;
    const transition = buildTransition(eventId, before, after, actionName);
    timelineEvents.push({
      id: eventId,
      action: actionName,
      ok: options.ok ?? true,
      createdAt: Date.now(),
      transition,
      ...(options.waitFor === undefined ? {} : { waitFor: options.waitFor }),
      ...(options.pointer === undefined ? {} : { pointer: options.pointer }),
    });
    if (timelineEvents.length > TIMELINE_MAX_EVENTS) {
      timelineEvents.splice(0, timelineEvents.length - TIMELINE_MAX_EVENTS);
    }
    return transition;
  };

  const hasSemanticEvidence = (transition: TimelineTransition): boolean =>
    transition.evidence.some((evidence) => evidence !== "visual");

  const renderTimeline = (limit: number): string => {
    const retainedImages = timelineStates.filter((state) => state.image !== undefined).length;
    const lines = [
      "Causal action timeline (RAM-only; input values are never recorded; typed text arguments and form values are intentionally excluded).",
      `States: ${timelineStates.length}/${TIMELINE_MAX_STATES} | events: ${timelineEvents.length}/${TIMELINE_MAX_EVENTS} | retained images: ${retainedImages}/${TIMELINE_MAX_IMAGES} | active state: ${currentObservation?.record.id ?? "none"}`,
      "",
    ];
    const recentEvents = timelineEvents.slice(-limit);
    if (recentEvents.length === 0) {
      lines.push("Events: (none; take a screenshot or run an action first)");
    } else {
      lines.push(`Events (last ${recentEvents.length}):`);
      for (const event of recentEvents) {
        const transition = event.transition;
        const evidence = transition.evidence.length > 0 ? transition.evidence.join(",") : "none";
        lines.push(`[${event.id}] ${event.action} ${event.ok ? "ok" : "failed"}: ${transition.changed ? "changed" : "unchanged"} [${evidence}] ${transition.beforeStateId} -> ${transition.afterStateId} | ${transition.summary}`);
        if (transition.delta !== undefined) lines.push(`  delta: ${JSON.stringify(transition.delta)}`);
        if (transition.hint !== undefined) lines.push(`  hint: ${transition.hint}`);
        if (event.pointer !== undefined) lines.push(`  pointer: ${JSON.stringify(event.pointer)}`);
      }
    }
    lines.push("", "States:");
    if (timelineStates.length === 0) {
      lines.push("(none)");
    } else {
      for (const state of timelineStates) {
        const imageLabel = state.image !== undefined ? "image retained" : "image not retained";
        lines.push(`[${state.id}] ${imageLabel} | ${state.url} | ${state.title || "(no title)"}${state.focus.length > 0 ? ` | focus ${state.focus}` : ""}`);
      }
    }
    lines.push("", "Use timeline {stateId} to recall a retained raw PNG without changing the page.");
    return lines.join("\n");
  };

  const resolveRef = async (rawRef: unknown, mode: "click" | "focus" | "fill", text = ""): Promise<{ x?: number; y?: number; tag?: string; handled?: boolean }> => {
    const ref = typeof rawRef === "string" ? rawRef.trim() : "";
    if (ref.length === 0) throw new Error("A non-empty snapshot ref is required.");
    const action = mode === "click"
      ? `el.scrollIntoView({ block: "center", inline: "center" });
         const r = el.getBoundingClientRect();
         if (r.width < 2 || r.height < 2) return { error: "Ref " + ref + " has no clickable box." };
         return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase() };`
      : mode === "fill"
        ? `if (el instanceof HTMLSelectElement) {
             el.value = String(text);
             el.dispatchEvent(new Event("input", { bubbles: true }));
             el.dispatchEvent(new Event("change", { bubbles: true }));
             return { handled: true, tag: "select" };
           }
           const tag = el.tagName.toLowerCase();
           if (el instanceof HTMLInputElement && ["checkbox", "radio", "button", "submit", "file", "hidden"].includes((el.type || "text").toLowerCase())) {
             return { error: "fill only edits text controls; use click for " + el.type + "." };
           }
           if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement) && !el.isContentEditable) {
             return { error: "fill needs an input, textarea, select or contenteditable ref." };
           }
           el.scrollIntoView({ block: "center", inline: "center" });
           el.focus();
           if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
             el.select();
           } else {
             const range = document.createRange();
             range.selectNodeContents(el);
             const selection = window.getSelection();
             selection.removeAllRanges();
             selection.addRange(range);
           }
           return { focused: true, tag };`
        : `el.scrollIntoView({ block: "center", inline: "center" });
           el.focus();
           return { focused: true, tag: el.tagName.toLowerCase() };`;
    const raw = await session.cdp.evaluate(`(() => {
      const ref = ${JSON.stringify(ref)};
      const text = ${JSON.stringify(text)};
      const locatorMode = ${locatorRefs ? "true" : "false"};
      const store = window.__cloneComputerUseRefs;
      let el = store && store.byRef ? store.byRef.get(ref) : null;
      if ((!el || !el.isConnected) && locatorMode && store && store.locators && store.locators.has(ref)) {
        const loc = store.locators.get(ref);
        const selector = 'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [contenteditable="true"], [data-vendor], [onclick], [tabindex]:not([tabindex="-1"])';
        const describe = (node) => {
          const tag = node.tagName.toLowerCase();
          const type = tag === "input" ? (node.getAttribute("type") || "text").toLowerCase() : "";
          const inferred = tag === "button" ? "button" : tag === "a" ? "link" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : tag === "input" ? ({ checkbox: "checkbox", radio: "radio", button: "button", submit: "button" }[type] || "textbox") : "";
          const role = node.getAttribute("role") || inferred || tag;
          let name = (node.getAttribute("aria-label") || node.getAttribute("title") || node.getAttribute("placeholder") || "").trim();
          if (!name && (tag === "input" || tag === "textarea" || tag === "select")) {
            const id = node.id;
            const label = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : null;
            if (label) name = (label.innerText || "").trim();
          }
          if (!name) name = (node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim();
          name = name.slice(0, 100);
          const contextEl = node.closest(".report-row, .vendor-opt, tr, li, [role=\\"listitem\\"], section, article");
          const context = contextEl && contextEl !== node ? (contextEl.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 180) : "";
          return { id: node.id || "", tag, role, name, context };
        };
        const usable = (node) => {
          if (!(node instanceof Element) || !node.isConnected || node.closest("[hidden]")) return false;
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && box.width >= 2 && box.height >= 2;
        };
        let matches = [];
        if (loc.id) {
          const byId = document.getElementById(loc.id);
          if (byId && usable(byId)) {
            const candidate = describe(byId);
            if (candidate.tag === loc.tag && candidate.role === loc.role && candidate.name === loc.name) matches = [byId];
          }
        }
        if (matches.length !== 1) {
          matches = [];
          for (const candidate of document.querySelectorAll(selector)) {
            if (!usable(candidate)) continue;
            const d = describe(candidate);
            if (d.tag !== loc.tag || d.role !== loc.role || d.name !== loc.name) continue;
            if (loc.context && d.context !== loc.context) continue;
            matches.push(candidate);
          }
        }
        if (matches.length === 1) {
          el = matches[0];
          store.byRef.set(ref, el);
          if (store.byEl) store.byEl.set(el, ref);
        } else if (matches.length > 1) {
          return { error: "Ref " + ref + " is stale and matches " + matches.length + " controls after rerender; take a fresh snapshot." };
        } else {
          store.byRef.delete(ref);
          return { error: "Ref " + ref + " is stale after a page change; take a fresh snapshot." };
        }
      }
      if (!el) return { error: "Unknown ref " + ref + "; take a fresh snapshot." };
      if (!el.isConnected) {
        if (store && store.byRef) store.byRef.delete(ref);
        return { error: "Ref " + ref + " is stale after a page change; take a fresh snapshot." };
      }
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || box.width < 2 || box.height < 2 || el.closest("[hidden]")) {
        return { error: "Ref " + ref + " is hidden; use wait_for visible or a fresh snapshot." };
      }
      ${action}
    })()`);
    if (typeof raw !== "object" || raw === null) throw new Error("The ref lookup returned no result.");
    const value = raw as Record<string, unknown>;
    if (typeof value.error === "string") throw new Error(value.error);
    return value as { x?: number; y?: number; tag?: string; handled?: boolean };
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

  const describeHitTarget = async (x: number, y: number): Promise<HitTarget | undefined> => {
    try {
      const raw = await session.cdp.evaluate(`(() => {
        const selector = 'a[href],button,input,select,textarea,label,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[contenteditable="true"]';
        const point = document.elementFromPoint(${x}, ${y});
        if (!point) return null;
        const ancestor = typeof point.closest === "function" ? point.closest(selector) : null;
        const element = ancestor || point;
        const tag = String(element.tagName || "").toLowerCase();
        if (!tag) return null;
        const role = element.getAttribute("role") || "";
        const explicit = element.getAttribute("aria-label") || element.getAttribute("title") || "";
        const inputLike = tag === "input" || tag === "select" || tag === "textarea";
        const text = explicit || (ancestor ? (inputLike ? element.getAttribute("placeholder") || element.getAttribute("name") || "" : element.innerText || "") : "");
        const name = String(text || "").replace(/\\s+/g, " ").trim().slice(0, 80);
        return { tag, role, name };
      })()`);
      if (typeof raw !== "object" || raw === null) return undefined;
      const value = raw as Record<string, unknown>;
      if (typeof value.tag !== "string" || value.tag.length === 0) return undefined;
      return {
        tag: value.tag.slice(0, 32),
        ...(typeof value.role === "string" && value.role.length > 0 ? { role: value.role.slice(0, 40) } : {}),
        ...(typeof value.name === "string" && value.name.length > 0 ? { name: value.name } : {}),
      };
    } catch {
      return undefined;
    }
  };

  const click = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<PointerFeedback> => {
    const ref = typeof args.ref === "string" ? args.ref.trim() : "";
    const point = ref.length > 0
      ? await resolveRef(ref, "click").then((target) => checkPoint(numeric(target.x, "x"), numeric(target.y, "y")))
      : checkPoint(numeric(args.x, "x"), numeric(args.y, "y"));
    const button = args.button === "right" || args.button === "middle" ? args.button : "left";
    const count = args.count === 2 ? 2 : 1;
    checkCancelled(context);
    const hit = await describeHitTarget(point.x, point.y);
    await mouse("mouseMoved", point.x, point.y);
    for (let index = 0; index < count; index += 1) {
      checkCancelled(context);
      await mouse("mousePressed", point.x, point.y, { button, clickCount: index + 1 });
      await mouse("mouseReleased", point.x, point.y, { button, clickCount: index + 1 });
    }
    return { verb: "click", x: point.x, y: point.y, ...(hit === undefined ? {} : { hit }), ...(ref.length > 0 ? { ref } : {}) };
  };

  const typeText = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const text = String(args.text ?? "");
    if (text.length > 8_000) throw new Error("type accepts at most 8000 characters per call.");
    checkCancelled(context);
    if (typeof args.ref === "string" && args.ref.trim().length > 0) await resolveRef(args.ref, "focus");
    if (text.length > 0) await session.cdp.send("Input.insertText", { text });
  };

  const fillText = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const text = String(args.text ?? "");
    if (text.length > 8_000) throw new Error("fill accepts at most 8000 characters per call.");
    checkCancelled(context);
    const target = await resolveRef(args.ref, "fill", text);
    if (target.handled === true) return;
    if (text.length > 0) {
      await session.cdp.send("Input.insertText", { text });
      return;
    }
    await session.cdp.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    await session.cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
  };

  const readSnapshotRaw = async (): Promise<RawSnapshot> => {
    const textCap = compactSnapshot ? 4000 : 12000;
    const controlCap = compactSnapshot ? 100 : 220;
    const contextCap = compactSnapshot ? 100 : 180;
    const includeValues = compactSnapshot ? "false" : "true";
    const raw = await session.cdp.evaluate(`(() => {
      const textCap = ${textCap};
      const controlCap = ${controlCap};
      const contextCap = ${contextCap};
      const includeValues = ${includeValues};
      const KEY = "__cloneComputerUseRefs";
      const store = window[KEY] || (window[KEY] = {
        prefix: Math.random().toString(36).slice(2, 6),
        next: 1,
        byRef: new Map(),
        byEl: new WeakMap(),
        locators: new Map()
      });
      const selector = 'button, a[href], input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [contenteditable="true"], [data-vendor], [onclick], [tabindex]:not([tabindex="-1"])';
      const seen = new Set();
      const candidates = [];
      const add = (el) => {
        if (!(el instanceof Element) || seen.has(el)) return;
        seen.add(el);
        candidates.push(el);
      };
      for (const el of document.querySelectorAll(selector)) add(el);
      for (const el of document.querySelectorAll("*")) {
        if (!el.closest || el.closest(selector)) continue;
        if (getComputedStyle(el).cursor === "pointer") add(el);
      }
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 1 && r.height > 1 && s.display !== "none" && s.visibility !== "hidden" && !el.closest("[hidden]");
      };
      const elements = candidates.slice(0, controlCap).map((el) => {
        let ref = store.byEl.get(el);
        if (!ref) {
          ref = "e" + store.prefix + (store.next++);
          store.byEl.set(el, ref);
          store.byRef.set(ref, el);
        }
        const tag = el.tagName.toLowerCase();
        const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
        const inferredRole = tag === "button" ? "button"
          : tag === "a" ? "link"
            : tag === "select" ? "combobox"
              : tag === "textarea" ? "textbox"
                : tag === "input" ? ({ checkbox: "checkbox", radio: "radio", button: "button", submit: "button" }[type] || "textbox")
                  : "";
        const role = el.getAttribute("role") || inferredRole || tag;
        let name = (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || "").trim();
        if (!name && (tag === "input" || tag === "textarea" || tag === "select")) {
          const id = el.id;
          const label = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : null;
          if (label) name = (label.innerText || "").trim();
        }
        if (!name) name = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        name = name.slice(0, 100);
        const value = includeValues && (tag === "input" || tag === "textarea" || tag === "select") ? String(el.value ?? "").slice(0, 160) : "";
        const contextEl = el.closest(".report-row, .vendor-opt, tr, li, [role=\\"listitem\\"], section, article");
        let context = contextEl && contextEl !== el ? (contextEl.innerText || "").replace(/\\s+/g, " ").trim() : "";
        const locatorContext = context.slice(0, 180);
        context = context.slice(0, contextCap);
        if (store.locators) {
          store.locators.set(ref, { id: el.id || "", tag, role, name, context: locatorContext });
        }
        return {
          ref,
          tag,
          role,
          name,
          id: el.id || "",
          value,
          checked: Boolean(el.checked),
          disabled: Boolean(el.disabled),
          visible: isVisible(el),
          context
        };
      });
      const pageText = (document.body && document.body.innerText ? document.body.innerText : "").replace(/\\r/g, "").replace(/\\n{3,}/g, "\\n\\n").trim();
      const active = document.activeElement;
      let focus = "";
      if (active && active !== document.body && active !== document.documentElement) {
        const tag = active.tagName.toLowerCase();
        const type = tag === "input" ? (active.getAttribute("type") || "text").toLowerCase() : "";
        const inferred = tag === "button" ? "button" : tag === "a" ? "link" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : tag === "input" ? ({ checkbox: "checkbox", radio: "radio", button: "button", submit: "button", file: "file" }[type] || "textbox") : tag;
        const role = active.getAttribute("role") || inferred || tag;
        const name = (active.getAttribute("aria-label") || active.getAttribute("title") || active.getAttribute("placeholder") || active.id || active.innerText || active.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
        focus = role + (name ? " " + JSON.stringify(name) : "");
      }
      return {
        url: location.href,
        title: document.title,
        focus,
        width: innerWidth,
        height: innerHeight,
        text: pageText.slice(0, textCap),
        textLength: pageText.length,
        elements,
        truncated: candidates.length > controlCap
      };
    })()`);
    if (typeof raw !== "object" || raw === null) throw new Error("The semantic snapshot was empty.");
    const snapshot = raw as {
      url?: unknown;
      title?: unknown;
      focus?: unknown;
      width?: unknown;
      height?: unknown;
      text?: unknown;
      textLength?: unknown;
      truncated?: unknown;
      elements?: unknown;
    };
    const url = typeof snapshot.url === "string" ? snapshot.url : "";
    if (!isAllowedBrowserUrl(url, session.allowedOrigins)) {
      throw new Error(`The page left the allowed origins (${url || "unknown"}). Use navigate to return to an allowed origin.`);
    }
    const elements: SnapshotControl[] = [];
    if (Array.isArray(snapshot.elements)) {
      for (const item of snapshot.elements) {
        if (typeof item !== "object" || item === null) continue;
        const part = item as Record<string, unknown>;
        elements.push({
          ref: String(part.ref ?? ""),
          tag: String(part.tag ?? ""),
          role: String(part.role ?? ""),
          name: String(part.name ?? ""),
          id: String(part.id ?? ""),
          value: String(part.value ?? ""),
          checked: part.checked === true,
          disabled: part.disabled === true,
          visible: part.visible === true,
          context: String(part.context ?? ""),
        });
      }
    }
    return {
      url,
      title: typeof snapshot.title === "string" ? snapshot.title : "",
      focus: typeof snapshot.focus === "string" ? snapshot.focus : "",
      width: typeof snapshot.width === "number" ? snapshot.width : 0,
      height: typeof snapshot.height === "number" ? snapshot.height : 0,
      text: typeof snapshot.text === "string" ? snapshot.text : "",
      textLength: typeof snapshot.textLength === "number" ? snapshot.textLength : 0,
      textTruncated: typeof snapshot.text === "string" && typeof snapshot.textLength === "number" && snapshot.textLength > snapshot.text.length,
      elements,
      truncated: snapshot.truncated === true,
    };
  };

  const formatControlLine = (part: SnapshotControl): string => {
    const attrs: string[] = [];
    if (part.id.length > 0) attrs.push(`id=${part.id}`);
    if (part.value.length > 0) attrs.push(`value=${JSON.stringify(part.value)}`);
    if (part.checked) attrs.push("checked");
    if (part.disabled) attrs.push("disabled");
    if (!part.visible) attrs.push("hidden");
    const suffix = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
    const context = part.context.length > 0 ? ` context=${JSON.stringify(part.context)}` : "";
    return `[${part.ref}] ${part.role || part.tag || "control"} ${JSON.stringify(part.name || "")}${suffix}${context}`;
  };

  const formatSnapshot = (snapshot: RawSnapshot, includeFocus = false): string => {
    const textCap = compactSnapshot ? 4000 : 12000;
    const controlCap = compactSnapshot ? 100 : 220;
    const lines = [
      "Semantic snapshot (no image; refs stay valid until navigation or element removal).",
      `URL: ${snapshot.url}`,
      `Title: ${snapshot.title}`,
      `Viewport: ${snapshot.width}x${snapshot.height}`,
      ...(includeFocus ? [`Focus: ${snapshot.focus || "(none)"}`] : []),
      "",
      "Page text:",
      snapshot.text.length > 0 ? snapshot.text : "(empty)",
    ];
    if (snapshot.textLength > textCap) {
      lines.push(`[page text truncated: ${snapshot.textLength} characters total; showing ${textCap}]`);
    }
    lines.push("", "Interactive controls:");
    if (snapshot.elements.length === 0) lines.push("(none)");
    for (const part of snapshot.elements) {
      lines.push(formatControlLine(part));
    }
    if (snapshot.truncated) lines.push(`[control list truncated at ${controlCap} items]`);
    return lines.join("\n");
  };

  const orderedDelta = (before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } => {
    const afterCounts = new Map<string, number>();
    for (const item of after) afterCounts.set(item, (afterCounts.get(item) ?? 0) + 1);
    const removed: string[] = [];
    for (const item of before) {
      const remaining = afterCounts.get(item) ?? 0;
      if (remaining > 0) afterCounts.set(item, remaining - 1);
      else removed.push(item);
    }
    const beforeCounts = new Map<string, number>();
    for (const item of before) beforeCounts.set(item, (beforeCounts.get(item) ?? 0) + 1);
    const added: string[] = [];
    for (const item of after) {
      const remaining = beforeCounts.get(item) ?? 0;
      if (remaining > 0) beforeCounts.set(item, remaining - 1);
      else added.push(item);
    }
    return { added, removed };
  };

  const snapshotDeltaText = async (): Promise<string> => {
    const current = await readSnapshotRaw();
    const previous = lastSnapshotRaw;
    lastSnapshotRaw = current;
    if (previous === undefined) {
      return `Updated semantic snapshot:\n${formatSnapshot(current, true)}`;
    }
    if (previous.textTruncated || current.textTruncated || previous.truncated || current.truncated) {
      return `Updated semantic snapshot:\n${formatSnapshot(current, true)}`;
    }
    const lines = [
      "Incremental semantic snapshot (text-only; unchanged content omitted; fresh refs stay valid until navigation or element removal; use this receipt and the attached screenshot to verify; call snapshot only if you need unchanged full-page context).",
      previous.url === current.url ? `URL: ${current.url}` : `URL changed: ${previous.url} -> ${current.url}`,
      previous.title === current.title ? `Title: ${current.title}` : `Title changed: ${previous.title} -> ${current.title}`,
      previous.focus === current.focus
        ? `Focus: ${current.focus || "(none)"}`
        : `Focus changed: ${previous.focus || "(none)"} -> ${current.focus || "(none)"}`,
    ];
    const beforeLines = previous.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const afterLines = current.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const textDelta = orderedDelta(beforeLines, afterLines);
    let deltaTruncated = false;
    if (textDelta.added.length === 0 && textDelta.removed.length === 0) {
      if (previous.text !== current.text) {
        lines.push("Page text changed (line order or whitespace); full snapshot returned.");
        deltaTruncated = true;
      } else {
        lines.push("Page text: unchanged");
      }
    } else {
      if (textDelta.added.length > 0) {
        lines.push(`Page text added (${textDelta.added.length}):`);
        for (const line of textDelta.added.slice(0, 12)) {
          if (line.length > 240) deltaTruncated = true;
          lines.push(`+ ${line.length > 240 ? `${line.slice(0, 237)}...` : line}`);
        }
        if (textDelta.added.length > 12) {
          lines.push(`[page text additions truncated: ${textDelta.added.length - 12} more]`);
          deltaTruncated = true;
        }
      }
      if (textDelta.removed.length > 0) {
        lines.push(`Page text removed (${textDelta.removed.length}):`);
        for (const line of textDelta.removed.slice(0, 8)) {
          if (line.length > 240) deltaTruncated = true;
          lines.push(`- ${line.length > 240 ? `${line.slice(0, 237)}...` : line}`);
        }
        if (textDelta.removed.length > 8) {
          lines.push(`[page text removals truncated: ${textDelta.removed.length - 8} more]`);
          deltaTruncated = true;
        }
      }
    }
    const previousByRef = new Map(previous.elements.map((part) => [part.ref, part]));
    const currentRefs = new Set(current.elements.map((part) => part.ref));
    const addedOrChanged: SnapshotControl[] = [];
    for (const part of current.elements) {
      const earlier = previousByRef.get(part.ref);
      if (earlier === undefined || formatControlLine(earlier) !== formatControlLine(part)) addedOrChanged.push(part);
    }
    const removed = previous.elements.filter((part) => !currentRefs.has(part.ref));
    if (addedOrChanged.length === 0 && removed.length === 0) {
      lines.push("Controls: unchanged");
    } else {
      if (addedOrChanged.length > 0) {
        lines.push(`Controls added or changed (${addedOrChanged.length}):`);
        for (const part of addedOrChanged.slice(0, 16)) lines.push(formatControlLine(part));
        if (addedOrChanged.length > 16) {
          lines.push(`[control changes truncated: ${addedOrChanged.length - 16} more]`);
          deltaTruncated = true;
        }
      }
      if (removed.length > 0) {
        lines.push(`Controls no longer present (${removed.length}):`);
        for (const part of removed.slice(0, 8)) lines.push(`- [${part.ref}] ${part.role || part.tag || "control"} ${JSON.stringify(part.name || "")}`);
        if (removed.length > 8) {
          lines.push(`[removed controls truncated: ${removed.length - 8} more]`);
          deltaTruncated = true;
        }
      }
    }
    if (current.truncated !== previous.truncated) {
      lines.push(`Controls truncated: ${current.truncated ? "yes" : "no"} (previously ${previous.truncated ? "yes" : "no"})`);
    }
    return deltaTruncated ? `Updated semantic snapshot:\n${formatSnapshot(current, true)}` : lines.join("\n");
  };

  const snapshotText = async (): Promise<string> => {
    const snapshot = await readSnapshotRaw();
    lastSnapshotRaw = snapshot;
    return formatSnapshot(snapshot);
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

  const scroll = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<PointerFeedback> => {
    const point = checkPoint(numeric(args.x, "x"), numeric(args.y, "y"));
    const deltaX = numeric(args.deltaX ?? 0, "deltaX");
    const deltaY = numeric(args.deltaY, "deltaY");
    if (Math.abs(deltaX) > 5_000 || Math.abs(deltaY) > 5_000) throw new Error("Scroll deltas must be within -5000..5000.");
    if (deltaX === 0 && deltaY === 0) throw new Error("Scroll needs a non-zero deltaX or deltaY.");
    checkCancelled(context);
    const hit = await describeHitTarget(point.x, point.y);
    await mouse("mouseMoved", point.x, point.y);
    await mouse("mouseWheel", point.x, point.y, { deltaX, deltaY });
    return { verb: "scroll", x: point.x, y: point.y, ...(hit === undefined ? {} : { hit }) };
  };

  const drag = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<PointerFeedback> => {
    const start = checkPoint(numeric(args.x1, "x1"), numeric(args.y1, "y1"));
    const end = checkPoint(numeric(args.x2, "x2"), numeric(args.y2, "y2"));
    const steps = Math.max(2, Math.min(60, Math.round(Number(args.steps ?? 12) || 12)));
    checkCancelled(context);
    const hit = await describeHitTarget(end.x, end.y);
    await mouse("mouseMoved", start.x, start.y);
    await mouse("mousePressed", start.x, start.y, { button: "left", clickCount: 1 });
    for (let step = 1; step <= steps; step += 1) {
      checkCancelled(context);
      const ratio = step / steps;
      await mouse("mouseMoved", start.x + (end.x - start.x) * ratio, start.y + (end.y - start.y) * ratio, { button: "left", buttons: 1 });
      await sleep(12);
    }
    await mouse("mouseReleased", end.x, end.y, { button: "left", clickCount: 1 });
    return { verb: "drag", x: end.x, y: end.y, ...(hit === undefined ? {} : { hit }) };
  };

  const wait = async (args: Record<string, unknown>, context?: { isCancelled?: () => boolean }): Promise<void> => {
    const ms = Math.max(0, Math.min(3_000, numeric(args.ms ?? 0, "ms")));
    await sleep(ms);
    checkCancelled(context);
  };

  const waitFor = async (
    args: Record<string, unknown>,
    context: { isCancelled?: () => boolean } | undefined,
    baselineHash: string | undefined,
  ): Promise<WaitForOutcome> => {
    const condition = String(args.condition ?? "") as WaitForCondition;
    if (!["changed", "stable", "settled", "visible", "hidden", "text", "url"].includes(condition)) {
      throw new Error('wait_for condition must be "changed", "stable", "settled", "visible", "hidden", "text" or "url".');
    }
    const timeoutMs = Math.round(numeric(args.timeoutMs ?? WAIT_FOR_DEFAULT_TIMEOUT_MS, "timeoutMs"));
    if (timeoutMs < 100 || timeoutMs > 10_000) throw new Error("wait_for timeoutMs must be within 100..10000.");
    const stableForMs = Math.round(numeric(args.stableMs ?? WAIT_FOR_DEFAULT_STABLE_MS, "stableMs"));
    if (stableForMs < 0 || stableForMs > 2_000) throw new Error("wait_for stableMs must be within 0..2000.");
    if ((condition === "stable" || condition === "settled") && stableForMs > timeoutMs) {
      throw new Error("wait_for stableMs must not exceed timeoutMs.");
    }
    checkCancelled(context);
    if (condition === "visible" || condition === "hidden" || condition === "text" || condition === "url") {
      const selector = typeof args.selector === "string" ? args.selector.trim() : "";
      const text = typeof args.text === "string" ? args.text : "";
      const urlContains = typeof args.urlContains === "string" ? args.urlContains : "";
      if ((condition === "visible" || condition === "hidden") && selector.length === 0) {
        throw new Error(`wait_for ${condition} requires selector.`);
      }
      if (condition === "text" && text.length === 0) throw new Error("wait_for text requires text.");
      if (condition === "url" && urlContains.length === 0) throw new Error("wait_for url requires urlContains.");
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      let frames = 0;
      const probeExpression = condition === "url"
        ? `location.href.includes(${JSON.stringify(urlContains)})`
        : condition === "text"
          ? `(() => {
              const root = ${selector.length > 0 ? `document.querySelector(${JSON.stringify(selector)})` : "document.body"};
              return Boolean(root && (root.innerText || root.textContent || "").includes(${JSON.stringify(text)}));
            })()`
          : `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return ${condition === "hidden" ? "true" : "false"};
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              const drawn = s.display !== "none" && s.visibility !== "hidden" && r.width > 1 && r.height > 1 && !el.closest("[hidden]");
              return ${condition === "visible" ? "drawn" : "!drawn"};
            })()`;
      while (true) {
        checkCancelled(context);
        frames += 1;
        let met = false;
        try {
          met = (await session.cdp.evaluate(probeExpression)) === true;
        } catch (error) {
          throw new Error(`wait_for invalid selector: ${error instanceof Error ? error.message : String(error)}`);
        }
        const now = Date.now();
        if (met || now >= deadline) {
          return { performed: "wait_for", condition, met, changed: met, elapsedMs: Math.max(0, now - startedAt), frames, stableForMs: 0, timeoutMs };
        }
        await sleep(Math.min(WAIT_FOR_POLL_MS, Math.max(1, deadline - now)));
      }
    }
    const baseline = baselineHash ?? lastObservedHash ?? (condition === "stable" ? undefined : (await capturePng()).hash);
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let previousHash: string | undefined;
    let firstFrame = true;
    let stableSince = startedAt;
    let changed = false;
    let frames = 0;
    while (true) {
      checkCancelled(context);
      const frame = await capturePng();
      frames += 1;
      const now = Date.now();
      if (baseline !== undefined && frame.hash !== baseline) changed = true;
      if (firstFrame) {
        firstFrame = false;
        stableSince = now;
      } else if (frame.hash !== previousHash) {
        stableSince = now;
      }
      previousHash = frame.hash;
      const stable = now - stableSince >= stableForMs;
      const met = condition === "changed" ? changed : condition === "stable" ? stable : changed && stable;
      if (met || now >= deadline) {
        return { performed: "wait_for", condition, met, changed, elapsedMs: Math.max(0, now - startedAt), frames, stableForMs, timeoutMs };
      }
      await sleep(Math.min(WAIT_FOR_POLL_MS, Math.max(1, deadline - now)));
    }
  };

  const performAction = async (
    name: string,
    args: Record<string, unknown>,
    context?: { isCancelled?: () => boolean },
    baselineHash?: string,
  ): Promise<ActionOutcome> => {
    if (name === "click") return { pointer: await click(args, context) };
    if (name === "fill") { await fillText(args, context); return {}; }
    if (name === "type") { await typeText(args, context); return {}; }
    if (name === "key") { await pressKey(args, context); return {}; }
    if (name === "scroll") return { pointer: await scroll(args, context) };
    if (name === "drag") return { pointer: await drag(args, context) };
    if (name === "wait") { await wait(args, context); return {}; }
    if (name === "wait_for") return { waitFor: await waitFor(args, context, baselineHash) };
    if (name === "navigate") {
      if (typeof args.url !== "string" || args.url.length === 0) throw new Error("navigate needs a URL string.");
      checkCancelled(context);
      await navigateIsolatedBrowser(session, args.url);
      return {};
    }
    throw new Error(`Unknown isolated browser action: ${name}.`);
  };

  const noteForObservation = async (note: string, includeImage: boolean, includeDelta = true): Promise<string> => {
    if (hybridDelta && includeImage && includeDelta && lastSnapshotRaw !== undefined) return `${note}\n${await snapshotDeltaText()}`;
    if (includeImage || (!snapshotReceipt && !deltaReceipt)) return note;
    if (deltaReceipt) return `${note}\n${await snapshotDeltaText()}`;
    return `${note}\nUpdated semantic snapshot:\n${await snapshotText()}`;
  };

  const finishWithState = async (
    note: string,
    observed: ObservedState,
    pointer?: PointerFeedback,
    includeImage = true,
  ): Promise<IsolatedToolResult> => {
    const url = observed.record.url;
    const title = observed.record.title;
    if (!isAllowedBrowserUrl(url, session.allowedOrigins)) {
      return { isError: true, text: `The page left the allowed origins (${url || "unknown"}). Use navigate to return to an allowed origin.` };
    }
    const rawImage = observed.captured.image;
    lastObservedHash = observed.captured.visualHash;
    let image = rawImage;
    let marked = false;
    if (includeImage && pointer !== undefined) {
      try {
        image = annotatePointerCrosshair(rawImage, pointer.x, pointer.y);
        marked = true;
      } catch {
        marked = false;
      }
    }
    const feedback = pointer === undefined
      ? ""
      : `\nPointer feedback: ${JSON.stringify(pointer)}${includeImage && marked ? `\nRed crosshair on this screenshot marks the last pointer action at viewport point (${pointer.x}, ${pointer.y}).` : ""}`;
    const observationNote = includeImage
      ? ""
      : "\nObservation: text-only semantic receipt; no screenshot attached. Call screenshot if visual confirmation is needed.";
    return {
      isError: false,
      text: `${note}${feedback}${observationNote}\nActive state: ${observed.record.id}\nURL: ${url}\nTitle: ${title}\nViewport: ${session.width}x${session.height}`,
      ...(includeImage ? { images: [{ data: image, mimeType: "image/png" }] } : {}),
    };
  };

  const finishBaseline = async (note: string, pointer?: PointerFeedback): Promise<IsolatedToolResult> => {
    const url = String(await session.cdp.evaluate("location.href").catch(() => ""));
    const title = String(await session.cdp.evaluate("document.title").catch(() => ""));
    if (!isAllowedBrowserUrl(url, session.allowedOrigins)) {
      return { isError: true, text: `The page left the allowed origins (${url || "unknown"}). Use navigate to return to an allowed origin.` };
    }
    const { image: rawImage, hash } = await capturePng();
    lastObservedHash = hash;
    let image = rawImage;
    let marked = false;
    if (pointer !== undefined) {
      try {
        image = annotatePointerCrosshair(rawImage, pointer.x, pointer.y);
        marked = true;
      } catch {
        marked = false;
      }
    }
    const feedback = pointer === undefined
      ? ""
      : `\nPointer feedback: ${JSON.stringify(pointer)}${marked ? `\nRed crosshair on this screenshot marks the last pointer action at viewport point (${pointer.x}, ${pointer.y}).` : ""}`;
    return {
      isError: false,
      text: `${note}${feedback}\nURL: ${url}\nTitle: ${title}\nViewport: ${session.width}x${session.height}`,
      images: [{ data: image, mimeType: "image/png" }],
    };
  };

  return {
    async execute(name, rawArguments = {}, context = {}) {
      const args = rawArguments;
      try {
        checkCancelled(context);
        if (name === "timeline") {
          if (!timelineEnabled) throw new Error("Unknown computer-use tool: timeline.");
          const stateId = typeof args.stateId === "string" ? args.stateId.trim() : "";
          if (stateId.length > 0) {
            const record = timelineStates.find((state) => state.id === stateId);
            if (record === undefined) throw new Error(`Unknown timeline stateId: ${stateId}.`);
            if (record.image === undefined) {
              throw new Error(`Timeline image for ${stateId} is no longer retained; metadata remains in the timeline.`);
            }
            return {
              isError: false,
              text: `Timeline state ${record.id} (raw screenshot; no landing crosshair)\nURL: ${record.url}\nTitle: ${record.title}\nFocus: ${record.focus || "(none)"}\nSemantic hash: ${record.semanticHash.slice(0, 12)}\nVisual hash: ${record.visualHash.slice(0, 12)}`,
              images: [{ data: record.image, mimeType: "image/png" }],
            };
          }
          const limit = args.limit === undefined ? 20 : Math.round(numeric(args.limit, "limit"));
          if (limit < 1 || limit > TIMELINE_MAX_EVENTS) {
            throw new Error(`timeline limit must be within 1..${TIMELINE_MAX_EVENTS}.`);
          }
          return { isError: false, text: renderTimeline(limit) };
        }
        if (name === "screenshot") {
          if (!timelineEnabled) return await finishBaseline("Current isolated browser screenshot.");
          const observed = await captureAndRecordState();
          return await finishWithState("Current isolated browser screenshot.", observed);
        }
        if (name === "snapshot") return { isError: false, text: await snapshotText() };
        if (name === "act") {
          const actions = args.actions;
          if (!Array.isArray(actions) || actions.length === 0 || actions.length > BATCH_LIMIT) {
            throw new Error(`act needs 1..${BATCH_LIMIT} actions.`);
          }
          if (!timelineEnabled) {
            const batchBaseline = lastObservedHash ?? (await capturePng()).hash;
            const results: Array<Record<string, unknown>> = [];
            let failure: { index: number; message: string } | undefined;
            let pointerFeedback: PointerFeedback | undefined;
            for (const [index, item] of actions.entries()) {
              if (context.isCancelled?.() === true) {
                failure = { index, message: "The batch was cancelled; remaining actions were not performed." };
                break;
              }
              const action = typeof item === "object" && item !== null && !Array.isArray(item) ? item as Record<string, unknown> : {};
              const actionName = typeof action.name === "string" ? action.name.toLowerCase() : "";
              if (actionName === "act" || actionName === "screenshot" || !actionNames.has(actionName)) {
                failure = { index, message: "Each action needs a name: navigate, click, fill, type, key, scroll, drag, wait or wait_for." };
                break;
              }
              try {
                const outcome = await performAction(actionName, action, context, batchBaseline);
                if (outcome.waitFor !== undefined && !outcome.waitFor.met) {
                  failure = { index, message: `wait_for timed out after ${outcome.waitFor.elapsedMs} ms for condition ${outcome.waitFor.condition}.` };
                  break;
                }
                await sleep(actionName === "wait" || actionName === "wait_for" || actionName === "navigate" ? 0 : 60);
                if (actionName === "navigate") pointerFeedback = undefined;
                if (outcome.pointer !== undefined) pointerFeedback = outcome.pointer;
                results.push({
                  index,
                  name: actionName,
                  ok: true,
                  ...(outcome.waitFor ?? {}),
                  ...(outcome.pointer === undefined ? {} : { pointer: outcome.pointer }),
                });
              } catch (error) {
                failure = { index, message: error instanceof Error ? error.message : String(error) };
                break;
              }
            }
            const payload = { performed: "act", requested: actions.length, completed: results.length, results, ...(failure === undefined ? {} : { failedIndex: failure.index, error: failure.message }) };
            const final = await finishBaseline(JSON.stringify(payload), pointerFeedback);
            if (failure !== undefined) {
              return { isError: true, text: final.text, ...(final.images === undefined ? {} : { images: final.images }) };
            }
            return final;
          }
          const initialObserved = await captureAndRecordState();
          const batchBaseline = lastObservedHash ?? initialObserved.captured.visualHash;
          let previousObserved = initialObserved;
          const results: Array<Record<string, unknown>> = [];
          let failure: { index: number; message: string; transition?: TimelineTransition } | undefined;
          let pointerFeedback: PointerFeedback | undefined;
          for (const [index, item] of actions.entries()) {
            if (context.isCancelled?.() === true) {
              failure = { index, message: "The batch was cancelled; remaining actions were not performed." };
              break;
            }
            const action = typeof item === "object" && item !== null && !Array.isArray(item) ? item as Record<string, unknown> : {};
            const actionName = typeof action.name === "string" ? action.name.toLowerCase() : "";
            if (actionName === "act" || actionName === "screenshot" || !actionNames.has(actionName)) {
              failure = { index, message: "Each action needs a name: navigate, click, fill, type, key, scroll, drag, wait or wait_for." };
              break;
            }
            try {
              const outcome = await performAction(actionName, action, context, batchBaseline);
              if (outcome.waitFor !== undefined && !outcome.waitFor.met) {
                const afterObserved = await captureAndRecordState();
                const transition = recordTransition(actionName, previousObserved.record, afterObserved.record, { ok: false, waitFor: outcome.waitFor });
                previousObserved = afterObserved;
                failure = {
                  index,
                  message: `wait_for timed out after ${outcome.waitFor.elapsedMs} ms for condition ${outcome.waitFor.condition}.`,
                  transition,
                };
                break;
              }
              await sleep(actionName === "wait" || actionName === "wait_for" || actionName === "navigate" ? 0 : 60);
              if (actionName === "navigate") pointerFeedback = undefined;
              if (outcome.pointer !== undefined) pointerFeedback = outcome.pointer;
              const afterObserved = await captureAndRecordState();
              const transition = recordTransition(actionName, previousObserved.record, afterObserved.record, {
                waitFor: outcome.waitFor,
                pointer: outcome.pointer,
              });
              previousObserved = afterObserved;
              results.push({
                index,
                name: actionName,
                ok: true,
                ...(outcome.waitFor ?? {}),
                ...(outcome.pointer === undefined ? {} : { pointer: outcome.pointer }),
                transition,
              });
            } catch (error) {
              failure = { index, message: error instanceof Error ? error.message : String(error) };
              break;
            }
          }
          const payload = {
            performed: "act",
            requested: actions.length,
            completed: results.length,
            currentStateId: previousObserved.record.id,
            results,
            ...(failure === undefined
              ? {}
              : {
                failedIndex: failure.index,
                error: failure.message,
                ...(failure.transition === undefined ? {} : { failedTransition: failure.transition }),
              }),
          };
          const visualWait = results.some((result) => typeof result.condition === "string" && ["changed", "stable", "settled"].includes(result.condition));
          const needsVisualImage = failure !== undefined || visualWait || results.some((result) => {
            const transition = result.transition as TimelineTransition | undefined;
            return transition === undefined || !hasSemanticEvidence(transition);
          });
          const includeImage = !adaptiveObservation || needsVisualImage;
          const anySemanticEvidence = results.some((result) => {
            const transition = result.transition as TimelineTransition | undefined;
            return transition !== undefined && hasSemanticEvidence(transition);
          });
          const observationPayload = hybridDelta
            ? {
              ...payload,
              results: results.map((result) => {
                const copy = { ...result };
                delete copy.transition;
                return copy;
              }),
            }
            : payload;
          const final = await finishWithState(
            await noteForObservation(JSON.stringify(observationPayload), includeImage, anySemanticEvidence),
            previousObserved,
            pointerFeedback,
            includeImage,
          );
          if (failure !== undefined) {
            return { isError: true, text: final.text, ...(final.images === undefined ? {} : { images: final.images }) };
          }
          return final;
        }
        if (!actionNames.has(name)) throw new Error(`Unknown computer-use tool: ${name}.`);
        if (!timelineEnabled) {
          const outcome = await performAction(name, args, context, lastObservedHash);
          if (outcome.waitFor !== undefined) {
            const waitFor = outcome.waitFor;
            const final = await finishBaseline(`wait_for ${waitFor.met ? "met" : "timed out"} (${waitFor.condition}): ${JSON.stringify(waitFor)}`);
            if (!waitFor.met) {
              return { isError: true, text: final.text, ...(final.images === undefined ? {} : { images: final.images }) };
            }
            return final;
          }
          if (name !== "wait" && name !== "navigate") await sleep(settleMs);
          return await finishBaseline(`${name} completed.`, outcome.pointer);
        }
        const beforeObserved = await captureAndRecordState();
        const outcome = await performAction(name, args, context, lastObservedHash);
        if (outcome.waitFor !== undefined) {
          const waitFor = outcome.waitFor;
          const afterObserved = await captureAndRecordState();
          const transition = recordTransition(name, beforeObserved.record, afterObserved.record, { ok: waitFor.met, waitFor });
          const visualWait = !["visible", "hidden", "text", "url"].includes(waitFor.condition);
          const includeImage = !adaptiveObservation || !waitFor.met || visualWait || !hasSemanticEvidence(transition);
          const waitNote = hybridDelta
            ? `wait_for ${waitFor.met ? "met" : "timed out"} (${waitFor.condition}): ${JSON.stringify(waitFor)}`
            : `wait_for ${waitFor.met ? "met" : "timed out"} (${waitFor.condition}): ${JSON.stringify(waitFor)}\nState transition: ${JSON.stringify(transition)}`;
          const final = await finishWithState(
            await noteForObservation(
              waitNote,
              includeImage,
              hasSemanticEvidence(transition),
            ),
            afterObserved,
            undefined,
            includeImage,
          );
          if (!waitFor.met) {
            return { isError: true, text: final.text, ...(final.images === undefined ? {} : { images: final.images }) };
          }
          return final;
        }
        if (name !== "wait" && name !== "navigate") await sleep(settleMs);
        const afterObserved = await captureAndRecordState();
        const transition = recordTransition(name, beforeObserved.record, afterObserved.record, { pointer: outcome.pointer });
        const includeImage = !adaptiveObservation || !hasSemanticEvidence(transition);
        const actionNote = hybridDelta
          ? `${name} completed.`
          : `${name} completed.\nState transition: ${JSON.stringify(transition)}`;
        return await finishWithState(
          await noteForObservation(
            actionNote,
            includeImage,
            hasSemanticEvidence(transition),
          ),
          afterObserved,
          outcome.pointer,
          includeImage,
        );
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
  profileDir?: string;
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
  const profileDir = single("--profile-dir");
  return {
    ...(startUrl === "about:blank" || startUrl === undefined ? {} : { startUrl }),
    allowedOrigins,
    width,
    height,
    ...(chromePath === undefined ? {} : { chromePath }),
    ...(profileDir === undefined ? {} : { profileDir }),
  };
}

function encodeReply(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

export async function runIsolatedBrowserMcpServer(argv: readonly string[]): Promise<void> {
  const config = parseIsolatedServerArgs(argv);
  const observation = DEFAULT_ISOLATED_OBSERVATION;
  const declarations = isolatedBrowserToolDeclarations(config.width, config.height, { observation });
  let sessionPromise: Promise<{ session: IsolatedBrowserSession; executor: IsolatedBrowserExecutor }> | undefined;
  const cancelled = new Set<string>();
  let executeQueue: Promise<void> = Promise.resolve();
  const outputQueue: Promise<void>[] = [];
  let outputLock = Promise.resolve();

  const ensureSession = (): Promise<{ session: IsolatedBrowserSession; executor: IsolatedBrowserExecutor }> => {
    if (sessionPromise === undefined) {
      sessionPromise = launchIsolatedBrowser(config)
        .then((session) => ({ session, executor: createIsolatedBrowserExecutor(session, { observation }) }))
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
