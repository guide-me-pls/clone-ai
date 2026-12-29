#!/usr/bin/env node
/**
 * Stdio MCP wrapper for the A/B hybrid arm.
 *
 * It uses the production isolated-browser executor (snapshot/ref DOM tools
 * plus the pixel fallback) against one Skydive Pixel task page. The wrapper
 * only adds the benchmark's state reporting; no production behavior changes.
 */
import { createInterface } from "node:readline";

import {
  createIsolatedBrowserExecutor,
  discoverIsolatedBrowser,
  isolatedBrowserToolDeclarations,
  launchIsolatedBrowser,
} from "../../src/mcp/isolated-browser-computer-use.ts";

const [, , taskUrl, reportUrl, architectureArg] = process.argv;
if (!taskUrl || !taskUrl.startsWith("http://127.0.0.1:") || !reportUrl || !reportUrl.startsWith("http://127.0.0.1:")) {
  process.stderr.write("Usage: node --experimental-strip-types server-hybrid.ts http://127.0.0.1:<port>/p/<taskId>/<token> http://127.0.0.1:<port>/internal/state/<token> [architecture]\n");
  process.exit(2);
}

const architecture = architectureArg ?? "hybrid";
const ARCHITECTURE_OPTIONS: Record<string, {
  timeline: boolean;
  observation: "full" | "adaptive" | "adaptive-snapshot" | "adaptive-delta" | "hybrid-delta";
  refs: "element" | "locator";
  snapshotMode: "full" | "compact";
}> = {
  "hybrid-notimeline": { timeline: false, observation: "full", refs: "element", snapshotMode: "full" },
  hybrid: { timeline: true, observation: "full", refs: "element", snapshotMode: "full" },
  adaptive: { timeline: true, observation: "adaptive", refs: "element", snapshotMode: "full" },
  "adaptive-snapshot": { timeline: true, observation: "adaptive-snapshot", refs: "element", snapshotMode: "full" },
  "adaptive-delta": { timeline: true, observation: "adaptive-delta", refs: "element", snapshotMode: "full" },
  "hybrid-delta": { timeline: true, observation: "hybrid-delta", refs: "element", snapshotMode: "full" },
  locator: { timeline: true, observation: "full", refs: "locator", snapshotMode: "full" },
  compact: { timeline: true, observation: "full", refs: "element", snapshotMode: "compact" },
  "adaptive+locator": { timeline: true, observation: "adaptive", refs: "locator", snapshotMode: "full" },
  "adaptive+compact": { timeline: true, observation: "adaptive", refs: "element", snapshotMode: "compact" },
  "adaptive+locator+compact": { timeline: true, observation: "adaptive", refs: "locator", snapshotMode: "compact" },
  "adaptive-snapshot+locator": { timeline: true, observation: "adaptive-snapshot", refs: "locator", snapshotMode: "full" },
  "adaptive-snapshot+compact": { timeline: true, observation: "adaptive-snapshot", refs: "element", snapshotMode: "compact" },
};
const behavior = ARCHITECTURE_OPTIONS[architecture];
if (behavior === undefined) {
  process.stderr.write(`Unknown architecture ${architecture}\n`);
  process.exit(2);
}

const origin = new URL(taskUrl).origin;
const chrome = discoverIsolatedBrowser();
if (chrome === undefined) {
  process.stderr.write("Chrome/Chromium is required for the hybrid benchmark arm.\n");
  process.exit(2);
}

let sessionPromise: ReturnType<typeof launchIsolatedBrowser> | undefined;
let executor: ReturnType<typeof createIsolatedBrowserExecutor> | undefined;
let shuttingDown = false;
let chain = Promise.resolve();
const callLog: Array<{ name: string; at: number; isError: boolean }> = [];
const initialPpid = process.ppid;

const MCP_TOOLS = isolatedBrowserToolDeclarations(1280, 800, behavior);

async function ensureSession() {
  if (!sessionPromise) {
    sessionPromise = launchIsolatedBrowser({
      startUrl: taskUrl,
      allowedOrigins: [origin],
      width: 1280,
      height: 800,
      chromePath: chrome,
    }).then((session) => {
      executor = createIsolatedBrowserExecutor(session, { settleMs: 140, ...behavior });
      return session;
    });
  }
  return sessionPromise;
}

async function readLiveSnapshot() {
  const session = await ensureSession();
  return session.cdp.evaluate(`({
    state: JSON.parse(JSON.stringify(window.__benchState || null)),
    eventLog: Array.isArray(window.__eventLog) ? window.__eventLog.slice() : [],
    url: location.href
  })`).catch(() => null);
}

async function reportState(reason: string) {
  try {
    const session = await sessionPromise;
    if (!session) return;
    const snap = await readLiveSnapshot() as Record<string, unknown> | null;
    if (snap === null) return;
    await fetch(reportUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reason,
        ...snap,
        actionCount: callLog.length,
        callLog,
        at: Date.now(),
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Best-effort local reporting matches the pixel server. 与像素服务器一样，本地状态上报尽力而为。
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const hardExit = setTimeout(() => process.exit(0), 4000);
  hardExit.unref();
  try { await Promise.race([chain, new Promise((resolve) => setTimeout(resolve, 1500))]); } catch {}
  if (sessionPromise) {
    await reportState("shutdown");
    try {
      const session = await Promise.race([sessionPromise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500))]);
      if (session) await session.close();
    } catch {}
  }
  process.exit(0);
}

function handleMessage(message: Record<string, unknown>) {
  if (message.id === undefined) return;
  const reply = (result: Record<string, unknown>) => {
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    } catch {}
  };
  chain = chain.then(async () => {
    try {
      const method = typeof message.method === "string" ? message.method : "";
      const params = typeof message.params === "object" && message.params !== null ? message.params as Record<string, unknown> : {};
      if (method === "initialize") {
        await ensureSession();
        void reportState("init");
        reply({
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "skydive-hybrid-cu", version: "1.3.0" },
        });
        return;
      }
      if (method === "ping") { reply({}); return; }
      if (method === "tools/list") { reply({ tools: MCP_TOOLS }); return; }
      if (method === "tools/call") {
        await ensureSession();
        const name = typeof params.name === "string" ? params.name : "";
        const args = typeof params.arguments === "object" && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
        const result = await executor!.execute(name, args);
        callLog.push({ name, at: Date.now(), isError: result.isError });
        await reportState(`tool:${name}`);
        const content: Array<Record<string, unknown>> = [{ type: "text", text: result.text }];
        for (const image of result.images ?? []) content.push({ type: "image", data: image.data, mimeType: image.mimeType });
        reply({ ...(result.isError ? { isError: true } : {}), content });
        return;
      }
      reply({});
    } catch (error) {
      reply({ isError: true, content: [{ type: "text", text: `Hybrid server error: ${error instanceof Error ? error.message : String(error)}` }] });
    }
  }).catch(() => undefined);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message: Record<string, unknown>;
  try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
  handleMessage(message);
});
lines.on("close", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGHUP", () => { void shutdown(); });
setInterval(() => {
  if (process.ppid !== initialPpid || process.ppid === 1) void shutdown();
}, 1000).unref();
