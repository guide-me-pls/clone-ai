import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  createIsolatedBrowserExecutor,
  discoverIsolatedBrowser,
  isAllowedBrowserUrl,
  launchIsolatedBrowser,
  parseIsolatedServerArgs,
} from "../src/mcp/isolated-browser-computer-use.ts";

async function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function fixturePage(origin: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>Isolated fixture</title>
<style>
  body { margin: 0; height: 2200px; font: 16px sans-serif; }
  #action { position: fixed; left: 20px; top: 20px; width: 160px; height: 50px; }
  #field { position: fixed; left: 20px; top: 100px; width: 220px; height: 40px; }
  #status { position: fixed; left: 20px; top: 170px; }
</style>
<button id="action" type="button">Apply</button>
<input id="field" aria-label="Name">
<div id="status">idle</div>
<script>
  const status = document.getElementById("status");
  document.getElementById("action").addEventListener("click", () => { status.textContent = "clicked"; });
  document.getElementById("field").addEventListener("input", (event) => { status.textContent = "input:" + event.target.value; });
  window.__fixtureOrigin = ${JSON.stringify(origin)};
</script>`;
}

test("isolated browser computer-use uses a separate headless profile and remote input path", async (t: TestContext) => {
  const chrome = discoverIsolatedBrowser();
  if (chrome === undefined) {
    t.skip("Chrome/Chromium is unavailable in this environment");
    return;
  }
  let origin = "";
  const preview = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(fixturePage(origin));
  });
  const port = await listen(preview);
  origin = `http://127.0.0.1:${port}`;
  t.after(() => closeServer(preview));

  const session = await launchIsolatedBrowser({
    startUrl: `${origin}/`,
    allowedOrigins: [origin],
    chromePath: chrome,
    width: 900,
    height: 700,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await session.close();
  });
  assert.ok(session.profileDirectory.startsWith(join(tmpdir(), "clone-ai-computer-use-browser-")));
  assert.ok(session.child.spawnargs.includes("--headless=new"));
  assert.ok(session.child.spawnargs.includes(`--user-data-dir=${session.profileDirectory}`));
  assert.equal(session.width, 900);
  assert.equal(session.height, 700);
  assert.equal(await session.cdp.evaluate("window.__fixtureOrigin"), origin);

  const executor = createIsolatedBrowserExecutor(session, { settleMs: 50 });
  const screenshot = await executor.execute("screenshot");
  assert.equal(screenshot.isError, false, screenshot.text);
  assert.equal(screenshot.images?.[0]?.mimeType, "image/png");
  const png = Buffer.from(screenshot.images?.[0]?.data ?? "", "base64");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  const clicked = await executor.execute("click", { x: 90, y: 45 });
  assert.equal(clicked.isError, false, clicked.text);
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "clicked");

  await executor.execute("click", { x: 100, y: 120 });
  const typed = await executor.execute("type", { text: "isolated-agent" });
  assert.equal(typed.isError, false, typed.text);
  assert.equal(await session.cdp.evaluate("document.getElementById('field').value"), "isolated-agent");

  const clipboard = await executor.execute("key", { key: "c", modifiers: ["meta"] });
  assert.equal(clipboard.isError, true);
  assert.match(clipboard.text, /Clipboard shortcuts are disabled/);

  const scrolled = await executor.execute("scroll", { x: 300, y: 300, deltaY: 700 });
  assert.equal(scrolled.isError, false, scrolled.text);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const scrollY = Number(await session.cdp.evaluate("window.scrollY"));
  assert.ok(scrollY > 0, `expected the isolated viewport to scroll, got ${scrollY}`);

  const disallowed = await executor.execute("navigate", { url: "http://127.0.0.1:1/" });
  assert.equal(disallowed.isError, true);
  assert.match(disallowed.text, /outside this isolated browser's allowed origins/);

  const allowed = await executor.execute("navigate", { url: `${origin}/?fresh=1` });
  assert.equal(allowed.isError, false, allowed.text);
  assert.match(allowed.text, /fresh=1/);

  const batch = await executor.execute("act", {
    actions: [
      { name: "click", x: 90, y: 45 },
      { name: "click", x: 100, y: 120 },
      { name: "type", text: "batch" },
    ],
  });
  assert.equal(batch.isError, false, batch.text);
  assert.match(batch.text, /"performed":"act"/);
  assert.equal(await session.cdp.evaluate("document.getElementById('field').value"), "batch");
  assert.ok(batch.images?.[0]?.data.length);

  await session.close();
  closed = true;
  assert.equal(existsSync(session.profileDirectory), false);
});

test("the isolated browser parser requires explicit allowed origins", () => {
  const parsed = parseIsolatedServerArgs(["--url", "http://127.0.0.1:8135/", "--width", "1000", "--height", "720"]);
  assert.equal(parsed.startUrl, "http://127.0.0.1:8135/");
  assert.deepEqual(parsed.allowedOrigins, ["http://127.0.0.1:8135"]);
  assert.equal(parsed.width, 1000);
  assert.equal(parsed.height, 720);
  assert.equal(isAllowedBrowserUrl("http://127.0.0.1:8135/page", parsed.allowedOrigins), true);
  assert.equal(isAllowedBrowserUrl("http://127.0.0.1:8136/page", parsed.allowedOrigins), false);
  assert.equal(isAllowedBrowserUrl("about:blank", parsed.allowedOrigins), true);
  assert.throws(() => parseIsolatedServerArgs(["--url", "file:///tmp/page.html"]), /http and https/);
  assert.throws(() => parseIsolatedServerArgs([]), /Provide --url or at least one --allowed-origin/);
});

test("the isolated browser MCP server answers initialize, tools/list and screenshot over stdio", async (t: TestContext) => {
  const chrome = discoverIsolatedBrowser();
  if (chrome === undefined) {
    t.skip("Chrome/Chromium is unavailable in this environment");
    return;
  }
  const preview = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>MCP isolated fixture</title><button>Go</button>");
  });
  const port = await listen(preview);
  t.after(() => closeServer(preview));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [
    "--experimental-strip-types",
    join(process.cwd(), "src/mcp/isolated-browser-computer-use.ts"),
    "--url", `${origin}/`,
    "--width", "800",
    "--height", "600",
    "--chrome", chrome,
  ], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  child.stderr.resume();
  let buffer = "";
  const replies: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      if (line.length > 0) replies.push(JSON.parse(line) as Record<string, unknown>);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const waitFor = async (id: number): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const found = replies.find((reply) => reply.id === id);
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
    throw new Error(`Timed out waiting for MCP reply ${id}; saw ${JSON.stringify(replies)}`);
  };
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "screenshot", arguments: {} } })}\n`);
  const initialize = await waitFor(1);
  const listed = await waitFor(2);
  const screenshot = await waitFor(3);
  assert.match(JSON.stringify(initialize), /computer-use-isolated-browser/);
  assert.match(JSON.stringify(listed), /"screenshot"/);
  assert.match(JSON.stringify(listed), /"navigate"/);
  assert.match(JSON.stringify(screenshot), /"type":"image"/);
  assert.match(JSON.stringify(screenshot), /MCP isolated fixture/);
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(-999); }, 5_000);
    child.once("close", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  assert.equal(code, 0);
});
