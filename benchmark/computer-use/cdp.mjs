import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { discoverBrowser } from "../../scripts/desktop-browser-check.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== undefined && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? "DevTools command failed"));
        else waiter.resolve(message.result ?? {});
      }
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not connect to the Chrome DevTools WebSocket")), { once: true });
    });
    return new CdpConnection(socket);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId + 1;
      this.nextId = id;
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed"));
    }
    return result.result?.value;
  }

  close() {
    try { this.socket.close(); } catch {}
  }
}

export async function navigate(cdp, url) {
  await cdp.send("Page.navigate", { url });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const ready = await cdp.evaluate("document.readyState").catch(() => "loading");
    if (ready === "complete" || ready === "interactive") return;
    await sleep(50);
  }
}

export async function launchBrowserSession({ url, width = 1280, height = 800, chromePath } = {}) {
  const binary = chromePath ?? discoverBrowser();
  assert.ok(binary, "Chrome/Chromium was not found; set CLONE_AI_CHROME.");
  const profile = await mkdtemp(join(tmpdir(), "clone-ai-cu-profile-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--mute-audio",
    `--window-size=${width},${height}`,
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    ...(process.env.CLONE_AI_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child = spawn(binary, args, { stdio: "ignore" });
  let port;
  const portFile = join(profile, "DevToolsActivePort");
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Chrome exited early with code ${child.exitCode}`);
    if (existsSync(portFile)) {
      const [line] = (await readFile(portFile, "utf8")).split("\n");
      if (line && Number(line) > 0) { port = Number(line); break; }
    }
    await sleep(100);
  }
  assert.ok(port, "Timed out waiting for Chrome DevToolsActivePort");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((target) => target.type === "page");
  assert.ok(page?.webSocketDebuggerUrl, "No page target in Chrome");
  const cdp = await CdpConnection.connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  if (url !== undefined) await navigate(cdp, url);

  const close = async () => {
    cdp.close();
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("close", resolve));
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  };
  return { cdp, child, width, height, close };
}

export async function captureJpeg(cdp, quality = 80) {
  const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality, fromSurface: true });
  return shot.data;
}

export function findChromeBinary(env = process.env) {
  const explicit = env.CLONE_AI_CHROME?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  return discoverBrowser(env);
}
