#!/usr/bin/env node
// Stdio MCP pixel tool server owning ONE Chrome session for one Skydive Pixel task.
// Usage: node server.mjs <taskUrl> <reportUrl>
//   taskUrl   http://127.0.0.1:<port>/p/<taskId>/<token>
//   reportUrl http://127.0.0.1:<port>/internal/state/<token>
// Chrome is spawned lazily on `initialize` (or first tool call). After EVERY
// pixel tool call, the live window.__benchState + window.__eventLog are POSTed
// to reportUrl so the runner can grade exact final state even if the agent
// process is timed out or SIGKILLed.
import { createInterface } from "node:readline";

import { launchBrowserSession } from "../computer-use/cdp.mjs";
import { createPixelToolExecutor, pixelToolDeclarations } from "../computer-use/tools.mjs";

const [, , taskUrl, reportUrl] = process.argv;
if (!taskUrl || !taskUrl.startsWith("http://127.0.0.1:") || !reportUrl || !reportUrl.startsWith("http://127.0.0.1:")) {
  process.stderr.write("Usage: node server.mjs http://127.0.0.1:<port>/p/<taskId>/<token> http://127.0.0.1:<port>/internal/state/<token>\n");
  process.exit(2);
}

const origin = new URL(taskUrl).origin;
let sessionPromise = null;
let executor = null;
let shuttingDown = false;
let chain = Promise.resolve();
const initialPpid = process.ppid;

// If the spawning agent runtime is SIGKILLed, this bridge becomes orphaned
// (reparented to launchd, pid 1) and no longer receives stdin/SIGTERM. Detect
// that and close our Chrome session so repeated runs never leak browsers.
setInterval(() => {
  if (process.ppid !== initialPpid || process.ppid === 1) void shutdown();
}, 1000).unref();

async function ensureSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const session = await launchBrowserSession({ url: taskUrl, width: 1280, height: 800 });
      executor = createPixelToolExecutor(session, {
        settleMs: 140,
        pageFilter: (current) => {
          try { return new URL(current).origin === origin; } catch { return false; }
        },
      });
      return session;
    })();
  }
  return sessionPromise;
}

async function readLiveSnapshot() {
  const session = await ensureSession();
  return session.cdp.evaluate(`({
    state: JSON.parse(JSON.stringify(window.__benchState || null)),
    eventLog: Array.isArray(window.__eventLog) ? window.__eventLog.slice() : [],
    url: location.href
  })`).catch(() => ({ state: null, eventLog: [], url: "" }));
}

async function reportState(reason) {
  if (!reportUrl) return;
  try {
    const session = await sessionPromise;
    if (!session) return;
    const snap = await session.cdp.evaluate(`({
      state: JSON.parse(JSON.stringify(window.__benchState || null)),
      eventLog: Array.isArray(window.__eventLog) ? window.__eventLog.slice() : [],
      url: location.href
    })`);
    await fetch(reportUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reason,
        ...snap,
        actionCount: executor ? executor.actionCount : 0,
        callLog: executor ? executor.callLog : [],
        at: Date.now(),
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Local reporting is best-effort; the most recent prior snapshot persists.
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const hardExit = setTimeout(() => process.exit(0), 4000);
  hardExit.unref();
  try { await Promise.race([chain, new Promise((r) => setTimeout(r, 1500))]); } catch {}
  if (sessionPromise) {
    await reportState("shutdown");
    try {
      const session = await Promise.race([sessionPromise, new Promise((r) => setTimeout(() => r(null), 1500))]);
      if (session) await session.close();
    } catch {}
  }
  process.exit(0);
}

const MCP_TOOLS = pixelToolDeclarations({ width: 1280, height: 800 })
  .map(({ risk: _risk, ...tool }) => tool);

function handleMessage(message) {
  if (message.id === undefined) return;
  const reply = (result) => {
    try { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`); } catch {}
  };
  chain = chain.then(async () => {
    try {
      if (message.method === "initialize") {
        await ensureSession();
        void reportState("init");
        reply({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "skydive-pixel-cu", version: "1.0.0" },
        });
        return;
      }
      if (message.method === "ping") { reply({}); return; }
      if (message.method === "tools/list") {
        reply({ tools: MCP_TOOLS });
        return;
      }
      if (message.method === "tools/call") {
        await ensureSession();
        const name = String(message.params?.name ?? "");
        const result = await executor.execute(name, message.params?.arguments ?? {});
        await reportState(`tool:${name}`);
        reply(result);
        return;
      }
      reply({});
    } catch (error) {
      reply({ isError: true, content: [{ type: "text", text: `Pixel server error: ${String(error?.message ?? error)}` }] });
    }
  });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  handleMessage(message);
});
lines.on("close", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGHUP", () => { void shutdown(); });
