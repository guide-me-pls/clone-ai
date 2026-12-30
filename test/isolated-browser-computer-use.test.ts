import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  createIsolatedBrowserExecutor,
  discoverIsolatedBrowser,
  isAllowedBrowserUrl,
  isolatedBrowserToolDeclarations,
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
  #delayed { position: fixed; left: 220px; top: 20px; width: 160px; height: 50px; }
  #late { position: fixed; left: 220px; top: 100px; width: 160px; height: 40px; display: none; }
  #lateStatus { position: fixed; left: 220px; top: 170px; }
  #animate { position: fixed; left: 450px; top: 20px; width: 100px; height: 50px; }
  #pulse { position: fixed; left: 450px; top: 100px; width: 40px; height: 40px; background: rgb(20, 100, 220); }
  #color { position: fixed; left: 450px; top: 160px; width: 100px; height: 40px; }
  #swatch { position: fixed; left: 580px; top: 160px; width: 40px; height: 40px; background: rgb(20, 100, 220); }
  #quiet { position: fixed; left: 660px; top: 100px; width: 180px; height: 40px; }
  #counter { position: fixed; left: 660px; top: 20px; width: 100px; height: 50px; }
  #countStatus { position: fixed; left: 780px; top: 20px; }
</style>
<button id="action" type="button">Apply</button>
<input id="field" aria-label="Name">
<div id="status">idle</div>
<div id="delayed" role="button">Delayed</div>
<button id="late" type="button">Late action</button>
<div id="lateStatus">not-ready</div>
<button id="animate" type="button">Animate</button>
<div id="pulse"></div>
<button id="color" type="button">Color</button>
<div id="swatch"></div>
<input id="quiet" aria-label="Quiet">
<button id="counter" type="button">Count</button>
<div id="countStatus">0</div>
<script>
  const status = document.getElementById("status");
  document.getElementById("action").addEventListener("click", () => { status.textContent = "clicked"; });
  document.getElementById("field").addEventListener("input", (event) => { status.textContent = "input:" + event.target.value; });
  const late = document.getElementById("late");
  document.getElementById("delayed").addEventListener("click", () => {
    setTimeout(() => { late.style.display = "block"; }, 450);
  });
  late.addEventListener("click", () => { document.getElementById("lateStatus").textContent = "late-clicked"; });
  document.getElementById("animate").addEventListener("click", () => {
    document.getElementById("pulse").animate([{ width: "40px" }, { width: "140px" }], { duration: 260, easing: "linear", fill: "forwards" });
  });
  document.getElementById("color").addEventListener("click", () => {
    const swatch = document.getElementById("swatch");
    swatch.style.background = swatch.style.background ? "" : "rgb(220, 60, 40)";
  });
  document.getElementById("counter").addEventListener("click", () => {
    const count = document.getElementById("countStatus");
    count.textContent = String(Number(count.textContent || "0") + 1);
  });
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

  const profileDirectory = await mkdtemp(join(tmpdir(), "clone-ai-computer-use-profile-"));
  const session = await launchIsolatedBrowser({
    startUrl: `${origin}/`,
    allowedOrigins: [origin],
    chromePath: chrome,
    width: 900,
    height: 700,
    profileDir: profileDirectory,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await session.close();
  });
  assert.equal(session.profileDirectory, profileDirectory);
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
  // The profile is persistent so a login survives across turns.
  // profile 是持久的，登录态因此跨回合保留。
  assert.equal(existsSync(profileDirectory), true);
});

test("isolated browser reports pointer hit targets and marks returned screenshots without disturbing raw-frame waits", async (t: TestContext) => {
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
  const executor = createIsolatedBrowserExecutor(session, { settleMs: 50 });
  const { decodePng } = await import("../src/mcp/png-overlay.ts");
  const pixelAt = (result: { images?: Array<{ data: string }> }, x: number, y: number): { r: number; g: number; b: number } => {
    const decoded = decodePng(Buffer.from(result.images?.[0]?.data ?? "", "base64"));
    const offset = (y * decoded.width + x) * 4;
    return { r: decoded.data[offset] ?? 0, g: decoded.data[offset + 1] ?? 0, b: decoded.data[offset + 2] ?? 0 };
  };
  const isMarkerRed = (pixel: { r: number; g: number; b: number }): boolean => pixel.r >= 240 && pixel.g <= 50 && pixel.b <= 50;

  const initial = await executor.execute("screenshot");
  assert.equal(initial.isError, false, initial.text);
  assert.equal(isMarkerRed(pixelAt(initial, 90, 45)), false, "an untouched screenshot must not carry a marker");

  const clicked = await executor.execute("click", { x: 90, y: 45 });
  assert.equal(clicked.isError, false, clicked.text);
  assert.match(clicked.text, /Pointer feedback: \{"verb":"click","x":90,"y":45,"hit":\{"tag":"button","name":"Apply"\}\}/);
  assert.equal(isMarkerRed(pixelAt(clicked, 90, 45)), true, "the returned click screenshot must carry a red crosshair at the landing point");
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "clicked");

  const htmlBefore = String(await session.cdp.evaluate("document.body.innerHTML"));
  const blank = await executor.execute("click", { x: 450, y: 300 });
  assert.equal(blank.isError, false, blank.text);
  assert.match(blank.text, /Pointer feedback: \{"verb":"click","x":450,"y":300,"hit":\{"tag":"body"\}\}/);
  assert.equal(isMarkerRed(pixelAt(blank, 450, 300)), true);
  assert.equal(String(await session.cdp.evaluate("document.body.innerHTML")), htmlBefore, "the marker must not inject DOM nodes into the page");

  const waited = await executor.execute("wait_for", { condition: "changed", timeoutMs: 160 });
  assert.equal(waited.isError, true, "the returned marker must not count as page change for wait_for");
  assert.match(waited.text, /wait_for timed out/);

  const batch = await executor.execute("act", {
    actions: [
      { name: "click", x: 90, y: 45 },
      { name: "click", x: 100, y: 120 },
      { name: "type", text: "batch" },
    ],
  });
  assert.equal(batch.isError, false, batch.text);
  assert.match(batch.text, /"name":"click","ok":true,"pointer":\{"verb":"click","x":90,"y":45,"hit":\{"tag":"button","name":"Apply"\}\}/);
  assert.match(batch.text, /"name":"click","ok":true,"pointer":\{"verb":"click","x":100,"y":120,"hit":\{"tag":"input"/);
  assert.equal(isMarkerRed(pixelAt(batch, 100, 120)), true, "batch screenshot must mark the last pointer action");
  assert.equal(await session.cdp.evaluate("document.getElementById('field').value"), "batch");

  await session.close();
  closed = true;
});

test("isolated browser semantic snapshot, ref actions and DOM waits stay inside the page", async (t: TestContext) => {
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
  const executor = createIsolatedBrowserExecutor(session, { settleMs: 30 });
  const htmlBefore = String(await session.cdp.evaluate("document.body.innerHTML"));
  const snapshot = await executor.execute("snapshot");
  assert.equal(snapshot.isError, false, snapshot.text);
  assert.equal(snapshot.images, undefined, "snapshot must be text-only");
  assert.match(snapshot.text, /\[(e\w+)\] textbox "Name" id=field/);
  assert.match(snapshot.text, /\[(e\w+)\] button "Apply"/);
  assert.match(snapshot.text, /\[(e\w+)\] button "Delayed" id=delayed/);
  assert.match(snapshot.text, /\[(e\w+)\] button "Late action" id=late hidden/);
  assert.match(snapshot.text, /not-ready/);
  assert.equal(String(await session.cdp.evaluate("document.body.innerHTML")), htmlBefore, "snapshot must not inject DOM nodes");
  const fieldRef = /\[(e\w+)\] textbox "Name"/.exec(snapshot.text)?.[1] ?? "";
  const applyRef = /\[(e\w+)\] button "Apply"/.exec(snapshot.text)?.[1] ?? "";
  const delayedRef = /\[(e\w+)\] button "Delayed"/.exec(snapshot.text)?.[1] ?? "";
  const lateRef = /\[(e\w+)\] button "Late action"/.exec(snapshot.text)?.[1] ?? "";
  assert.ok(fieldRef && applyRef && delayedRef && lateRef, snapshot.text);

  const filled = await executor.execute("fill", { ref: fieldRef, text: "semantic" });
  assert.equal(filled.isError, false, filled.text);
  assert.equal(await session.cdp.evaluate("document.getElementById('field').value"), "semantic");
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "input:semantic");

  const clicked = await executor.execute("click", { ref: applyRef });
  assert.equal(clicked.isError, false, clicked.text);
  assert.match(clicked.text, new RegExp(`Pointer feedback: .*"ref":"${applyRef}"`));
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "clicked");

  const batch = await executor.execute("act", {
    actions: [
      { name: "click", ref: delayedRef },
      { name: "wait_for", condition: "visible", selector: "#late", timeoutMs: 2_000 },
      { name: "click", ref: lateRef },
      { name: "wait_for", condition: "text", selector: "#lateStatus", text: "late-clicked" },
      { name: "fill", ref: fieldRef, text: "batch" },
    ],
  });
  assert.equal(batch.isError, false, batch.text);
  assert.match(batch.text, /"condition":"visible","met":true/);
  assert.match(batch.text, /"condition":"text","met":true/);
  assert.equal(await session.cdp.evaluate("document.getElementById('lateStatus').textContent"), "late-clicked");
  assert.equal(await session.cdp.evaluate("document.getElementById('field').value"), "batch");

  const waitedUrl = await executor.execute("act", {
    actions: [
      { name: "navigate", url: `${origin}/?semantic=1` },
      { name: "wait_for", condition: "url", urlContains: "?semantic=1" },
    ],
  });
  assert.equal(waitedUrl.isError, false, waitedUrl.text);
  const stale = await executor.execute("click", { ref: applyRef });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /Unknown ref|stale/);
  await session.close();
  closed = true;
});

test("isolated browser wait_for observes delayed UI locally, stops on timeout and honors cancellation", async (t: TestContext) => {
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
  const executor = createIsolatedBrowserExecutor(session, { settleMs: 50 });
  const initial = await executor.execute("screenshot");
  assert.equal(initial.isError, false, initial.text);

  const changed = await executor.execute("act", {
    actions: [
      { name: "click", x: 300, y: 45 },
      { name: "wait_for", condition: "changed", timeoutMs: 2_000 },
      { name: "click", x: 300, y: 120 },
    ],
  });
  assert.equal(changed.isError, false, changed.text);
  assert.match(changed.text, /"name":"wait_for","ok":true/);
  assert.equal(await session.cdp.evaluate("document.getElementById('lateStatus').textContent"), "late-clicked");

  const reset = await executor.execute("navigate", { url: `${origin}/?reset=1` });
  assert.equal(reset.isError, false, reset.text);
  const stable = await executor.execute("wait_for", { condition: "stable", timeoutMs: 1_000, stableMs: 120 });
  assert.equal(stable.isError, false, stable.text);
  assert.match(stable.text, /"condition":"stable","met":true/);
  const invalid = await executor.execute("wait_for", { condition: "eventually" });
  assert.equal(invalid.isError, true);
  assert.match(invalid.text, /condition must be/);
  const timedOut = await executor.execute("act", {
    actions: [
      { name: "wait_for", condition: "changed", timeoutMs: 120 },
      { name: "click", x: 300, y: 120 },
    ],
  });
  assert.equal(timedOut.isError, true);
  assert.match(timedOut.text, /wait_for timed out/);
  assert.ok(timedOut.images?.[0]?.data.length);
  assert.equal(await session.cdp.evaluate("document.getElementById('lateStatus').textContent"), "not-ready");

  let cancelled = false;
  setTimeout(() => { cancelled = true; }, 80);
  const startedAt = Date.now();
  const cancelledResult = await executor.execute(
    "wait_for",
    { condition: "changed", timeoutMs: 3_000, stableMs: 160 },
    { isCancelled: () => cancelled },
  );
  assert.equal(cancelledResult.isError, true);
  assert.match(cancelledResult.text, /cancelled/i);
  assert.ok(Date.now() - startedAt < 1_500, "cancellation must interrupt an active wait_for");

  await session.close();
  closed = true;
});

test("isolated browser wait_for settled waits until a changing animation stops", async (t: TestContext) => {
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
  const executor = createIsolatedBrowserExecutor(session, { settleMs: 50 });
  const settled = await executor.execute("act", {
    actions: [
      { name: "click", x: 500, y: 45 },
      { name: "wait_for", condition: "settled", timeoutMs: 2_000, stableMs: 160 },
    ],
  });
  assert.equal(settled.isError, false, settled.text);
  assert.match(settled.text, /"condition":"settled","met":true/);
  const width = Number(await session.cdp.evaluate("document.getElementById('pulse').getBoundingClientRect().width"));
  assert.ok(width >= 139.5, `expected the animation to finish before settled returned, got width ${width}`);

  await session.close();
  closed = true;
});

test("isolated browser records causal state transitions, bounded timeline and raw frame recall", async (t: TestContext) => {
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
  const executor = createIsolatedBrowserExecutor(session, { settleMs: 30 });
  const { decodePng } = await import("../src/mcp/png-overlay.ts");
  const pixelAt = (result: { images?: Array<{ data: string }> }, x: number, y: number): { r: number; g: number; b: number } => {
    const decoded = decodePng(Buffer.from(result.images?.[0]?.data ?? "", "base64"));
    const offset = (y * decoded.width + x) * 4;
    return { r: decoded.data[offset] ?? 0, g: decoded.data[offset + 1] ?? 0, b: decoded.data[offset + 2] ?? 0 };
  };
  const isMarkerRed = (pixel: { r: number; g: number; b: number }): boolean => pixel.r >= 240 && pixel.g <= 50 && pixel.b <= 50;
  const transitionFrom = (text: string): Record<string, unknown> => {
    const match = /State transition: (\{[^\n]+\})/.exec(text);
    assert.ok(match?.[1], `missing State transition line in: ${text}`);
    return JSON.parse(match[1]) as Record<string, unknown>;
  };

  const initial = await executor.execute("screenshot");
  assert.equal(initial.isError, false, initial.text);
  assert.match(initial.text, /Active state: s\d+/);

  const blank = await executor.execute("click", { x: 860, y: 600 });
  assert.equal(blank.isError, false, blank.text);
  const blankTransition = transitionFrom(blank.text);
  assert.equal(blankTransition.changed, false);
  assert.deepEqual(blankTransition.evidence, []);
  assert.equal(blankTransition.beforeStateId, blankTransition.afterStateId);
  assert.match(String(blankTransition.hint), /No state change detected/);

  const firstColor = await executor.execute("click", { x: 500, y: 180 });
  assert.equal(firstColor.isError, false, firstColor.text);
  assert.ok((transitionFrom(firstColor.text).evidence as string[]).includes("visual"));
  const visualOnly = await executor.execute("click", { x: 500, y: 180 });
  assert.equal(visualOnly.isError, false, visualOnly.text);
  const visualTransition = transitionFrom(visualOnly.text);
  assert.deepEqual(visualTransition.evidence, ["visual"]);
  assert.match(String(visualTransition.summary), /visual-only change/);
  assert.match(String(visualTransition.summary), /input values are intentionally excluded/i);

  const batch = await executor.execute("act", {
    actions: [
      { name: "click", x: 860, y: 600 },
      { name: "click", x: 90, y: 45 },
      { name: "click", x: 750, y: 120 },
      { name: "type", text: "private-typed-value-73" },
    ],
  });
  assert.equal(batch.isError, false, batch.text);
  const payload = JSON.parse(batch.text.split("\nPointer feedback:")[0]) as {
    results: Array<{ transition?: Record<string, unknown> }>;
  };
  assert.equal(payload.results.length, 4);
  assert.ok(payload.results.every((result) => result.transition !== undefined), "every batch action needs its own transition");
  const applyTransition = payload.results[1]?.transition ?? {};
  assert.equal(applyTransition.changed, true);
  assert.ok((applyTransition.evidence as string[]).includes("text"));
  assert.ok((applyTransition.evidence as string[]).includes("visual"));
  const applyDelta = applyTransition.delta as { textAdded?: string[]; textRemoved?: string[] };
  assert.ok(applyDelta.textAdded?.includes("clicked"));
  assert.ok(applyDelta.textRemoved?.includes("idle"));
  const typedTransition = payload.results[3]?.transition ?? {};
  assert.deepEqual(typedTransition.evidence, ["visual"]);
  assert.doesNotMatch(batch.text, /private-typed-value-73/);
  const stateId = String(applyTransition.afterStateId ?? "");
  assert.match(stateId, /^s\d+$/);

  const timeline = await executor.execute("timeline");
  assert.equal(timeline.isError, false, timeline.text);
  assert.equal(timeline.images, undefined);
  assert.match(timeline.text, /Causal action timeline/);
  assert.match(timeline.text, /RAM-only/);
  assert.match(timeline.text, /input values are never recorded/i);
  assert.match(timeline.text, /\[a\d+\] click ok: changed/);
  assert.doesNotMatch(timeline.text, /private-typed-value-73/);

  const htmlBefore = String(await session.cdp.evaluate("document.body.innerHTML"));
  const recall = await executor.execute("timeline", { stateId });
  assert.equal(recall.isError, false, recall.text);
  assert.match(recall.text, new RegExp(`Timeline state ${stateId}`));
  assert.equal(recall.images?.[0]?.mimeType, "image/png");
  assert.equal(isMarkerRed(pixelAt(recall, 90, 45)), false, "recall must return the raw frame without a crosshair");
  assert.equal(String(await session.cdp.evaluate("document.body.innerHTML")), htmlBefore, "timeline recall must not touch the page");

  for (let index = 0; index < 8; index += 1) {
    const counted = await executor.execute("click", { x: 710, y: 45 });
    assert.equal(counted.isError, false, counted.text);
  }
  const evicted = await executor.execute("timeline", { stateId });
  assert.equal(evicted.isError, true);
  assert.match(evicted.text, /no longer retained/i);

  await session.close();
  closed = true;
});

test("isolated browser can disable the causal timeline for an A/B baseline", async (t: TestContext) => {
  const declarations = isolatedBrowserToolDeclarations(900, 700, { timeline: false });
  assert.equal(declarations.some((tool) => tool.name === "timeline"), false);
  assert.doesNotMatch(declarations.find((tool) => tool.name === "act")?.description ?? "", /deterministic transition/);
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
  const executor = createIsolatedBrowserExecutor(session, { settleMs: 20, timeline: false });
  const shot = await executor.execute("screenshot");
  assert.equal(shot.isError, false, shot.text);
  assert.doesNotMatch(shot.text, /Active state|State transition/);
  const clicked = await executor.execute("click", { x: 90, y: 45 });
  assert.equal(clicked.isError, false, clicked.text);
  assert.doesNotMatch(clicked.text, /Active state|State transition/);
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "clicked");
  const timeline = await executor.execute("timeline");
  assert.equal(timeline.isError, true);
  assert.match(timeline.text, /Unknown computer-use tool/);
  await session.close();
  closed = true;
});

test("isolated browser supports adaptive observations, semantic locator refs and compact snapshots", async (t: TestContext) => {
  const adaptiveDeclarations = isolatedBrowserToolDeclarations(900, 700, { timeline: true, observation: "adaptive" });
  assert.match(adaptiveDeclarations.find((tool) => tool.name === "click")?.description ?? "", /Adaptive observation mode/);
  const compactDeclarations = isolatedBrowserToolDeclarations(900, 700, { timeline: true, snapshotMode: "compact" });
  assert.match(compactDeclarations.find((tool) => tool.name === "snapshot")?.description ?? "", /Compact mode/);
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

  const adaptive = createIsolatedBrowserExecutor(session, { settleMs: 20, timeline: true, observation: "adaptive" });
  const explicit = await adaptive.execute("screenshot");
  assert.equal(explicit.isError, false, explicit.text);
  assert.ok(explicit.images?.[0]?.data.length, "explicit screenshot must always return an image");

  const clicked = await adaptive.execute("click", { x: 90, y: 45 });
  assert.equal(clicked.isError, false, clicked.text);
  assert.equal(clicked.images, undefined, "semantic evidence must omit the redundant screenshot");
  assert.match(clicked.text, /text-only semantic receipt/);
  assert.match(clicked.text, /State transition:/);
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "clicked");

  await adaptive.execute("click", { x: 500, y: 180 });
  const visualOnly = await adaptive.execute("click", { x: 500, y: 180 });
  assert.equal(visualOnly.isError, false, visualOnly.text);
  assert.ok(visualOnly.images?.[0]?.data.length, "visual-only change must keep the screenshot");
  assert.match(visualOnly.text, /Visual-only change/);

  const semanticBatch = await adaptive.execute("act", {
    actions: [
      { name: "click", x: 710, y: 45 },
      { name: "click", x: 710, y: 45 },
    ],
  });
  assert.equal(semanticBatch.isError, false, semanticBatch.text);
  assert.equal(semanticBatch.images, undefined, "an all-semantic batch must omit the final screenshot");
  assert.match(semanticBatch.text, /text-only semantic receipt/);
  assert.equal(await session.cdp.evaluate("document.getElementById('countStatus').textContent"), "2");

  const visualBatch = await adaptive.execute("act", {
    actions: [
      { name: "click", x: 500, y: 180 },
      { name: "click", x: 500, y: 180 },
    ],
  });
  assert.equal(visualBatch.isError, false, visualBatch.text);
  assert.ok(visualBatch.images?.[0]?.data.length, "a batch containing a visual-only action must return its final screenshot");

  const snapshot = await adaptive.execute("snapshot");
  assert.equal(snapshot.isError, false, snapshot.text);
  const applyRef = /\[(e\w+)\] button "Apply"/.exec(snapshot.text)?.[1] ?? "";
  assert.ok(applyRef, snapshot.text);
  await session.cdp.evaluate(`(() => {
    const old = document.getElementById("action");
    const replacement = document.createElement("button");
    replacement.id = "action";
    replacement.textContent = "Apply";
    replacement.addEventListener("click", () => {
      document.getElementById("status").textContent = "relocated";
    });
    old.replaceWith(replacement);
  })()`);
  const elementExecutor = createIsolatedBrowserExecutor(session, { settleMs: 20, timeline: true });
  const stale = await elementExecutor.execute("click", { ref: applyRef });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /stale/i);
  const locator = createIsolatedBrowserExecutor(session, { settleMs: 20, timeline: true, refs: "locator" });
  const relocated = await locator.execute("click", { ref: applyRef });
  assert.equal(relocated.isError, false, relocated.text);
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "relocated");

  await locator.execute("click", { x: 750, y: 120 });
  await locator.execute("type", { text: "compact-secret-88" });
  const fullSnapshot = await locator.execute("snapshot");
  const compact = createIsolatedBrowserExecutor(session, { settleMs: 20, timeline: true, snapshotMode: "compact" });
  const compactSnapshot = await compact.execute("snapshot");
  assert.equal(fullSnapshot.isError, false, fullSnapshot.text);
  assert.equal(compactSnapshot.isError, false, compactSnapshot.text);
  assert.match(fullSnapshot.text, /value="compact-secret-88"/);
  assert.doesNotMatch(compactSnapshot.text, /compact-secret-88/);

  const receiptDeclarations = isolatedBrowserToolDeclarations(900, 700, { timeline: true, observation: "adaptive-snapshot" });
  assert.match(receiptDeclarations.find((tool) => tool.name === "click")?.description ?? "", /updated semantic snapshot/i);
  const snapshotReceiptExecutor = createIsolatedBrowserExecutor(session, {
    settleMs: 20,
    timeline: true,
    observation: "adaptive-snapshot",
  });
  const receiptClick = await snapshotReceiptExecutor.execute("click", { x: 710, y: 45 });
  assert.equal(receiptClick.isError, false, receiptClick.text);
  assert.equal(receiptClick.images, undefined);
  assert.match(receiptClick.text, /Updated semantic snapshot:/);
  assert.equal(await session.cdp.evaluate("document.getElementById('countStatus').textContent"), "3");

  const deltaDeclarations = isolatedBrowserToolDeclarations(900, 700, { timeline: true, observation: "adaptive-delta" });
  assert.match(deltaDeclarations.find((tool) => tool.name === "click")?.description ?? "", /incremental snapshot receipts/i);
  const delta = createIsolatedBrowserExecutor(session, {
    settleMs: 20,
    timeline: true,
    observation: "adaptive-delta",
  });
  const deltaSnapshot = await delta.execute("snapshot");
  assert.equal(deltaSnapshot.isError, false, deltaSnapshot.text);
  const countRef = /\[(e\w+)\] button "Count" id=counter/.exec(deltaSnapshot.text)?.[1] ?? "";
  assert.ok(countRef, deltaSnapshot.text);
  const deltaClick = await delta.execute("click", { ref: countRef });
  assert.equal(deltaClick.isError, false, deltaClick.text);
  assert.equal(deltaClick.images, undefined);
  assert.match(deltaClick.text, /Incremental semantic snapshot/);
  assert.match(deltaClick.text, /Page text added/);
  assert.match(deltaClick.text, /Controls: unchanged/);
  assert.doesNotMatch(deltaClick.text, /Interactive controls:/);
  assert.equal(await session.cdp.evaluate("document.getElementById('countStatus').textContent"), "4");

  await session.cdp.evaluate(`(() => {
    const old = document.getElementById("action");
    const replacement = document.createElement("button");
    replacement.id = "action";
    replacement.textContent = "Apply";
    replacement.addEventListener("click", () => {
      document.getElementById("status").textContent = "delta-relocated";
    });
    old.replaceWith(replacement);
  })()`);
  const rerendered = await delta.execute("click", { ref: countRef });
  assert.equal(rerendered.isError, false, rerendered.text);
  assert.match(rerendered.text, /Controls added or changed/);
  assert.match(rerendered.text, /Controls no longer present/);
  const newApplyRef = /\[(e\w+)\] button "Apply" id=action/.exec(rerendered.text)?.[1] ?? "";
  assert.ok(newApplyRef, rerendered.text);
  const deltaRelocated = await delta.execute("click", { ref: newApplyRef });
  assert.equal(deltaRelocated.isError, false, deltaRelocated.text);
  assert.equal(await session.cdp.evaluate("document.getElementById('status').textContent"), "delta-relocated");

  const hybridDeltaDeclarations = isolatedBrowserToolDeclarations(900, 700, { timeline: true, observation: "hybrid-delta" });
  assert.match(hybridDeltaDeclarations.find((tool) => tool.name === "click")?.description ?? "", /Hybrid delta observation mode/);
  const hybridDelta = createIsolatedBrowserExecutor(session, {
    settleMs: 20,
    timeline: true,
    observation: "hybrid-delta",
  });
  const hybridDeltaSnapshot = await hybridDelta.execute("snapshot");
  assert.equal(hybridDeltaSnapshot.isError, false, hybridDeltaSnapshot.text);
  const hybridCountRef = /\[(e\w+)\] button "Count" id=counter/.exec(hybridDeltaSnapshot.text)?.[1] ?? "";
  assert.ok(hybridCountRef, hybridDeltaSnapshot.text);
  const hybridClick = await hybridDelta.execute("click", { ref: hybridCountRef });
  assert.equal(hybridClick.isError, false, hybridClick.text);
  assert.ok(hybridClick.images?.[0]?.data.length, "hybrid delta must keep every action screenshot");
  assert.match(hybridClick.text, /Incremental semantic snapshot/);
  assert.match(hybridClick.text, /Page text added/);
  assert.doesNotMatch(hybridClick.text, /Interactive controls:/);
  assert.doesNotMatch(hybridClick.text, /State transition:/, "hybrid delta omits the duplicate transition JSON");
  assert.equal(await session.cdp.evaluate("document.getElementById('countStatus').textContent"), "6");

  const freshHybridDelta = createIsolatedBrowserExecutor(session, {
    settleMs: 20,
    timeline: true,
    observation: "hybrid-delta",
  });
  const noBaseline = await freshHybridDelta.execute("click", { x: 710, y: 45 });
  assert.equal(noBaseline.isError, false, noBaseline.text);
  assert.ok(noBaseline.images?.[0]?.data.length);
  assert.doesNotMatch(noBaseline.text, /Incremental semantic snapshot/, "no baseline snapshot means no implicit full snapshot tax");

  await session.close();
  closed = true;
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
  const withProfile = parseIsolatedServerArgs(["--url", "http://127.0.0.1:8135/", "--profile-dir", "/tmp/x"]);
  assert.equal(withProfile.profileDir, "/tmp/x");
  assert.throws(() => parseIsolatedServerArgs(["--url", "http://127.0.0.1:8135/", "--profile-dir"]), /Missing value for --profile-dir/);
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
  assert.match(JSON.stringify(listed), /"wait_for"/);
  assert.match(JSON.stringify(listed), /"timeline"/);
  assert.match(JSON.stringify(listed), /Hybrid delta observation mode/);
  assert.match(JSON.stringify(screenshot), /"type":"image"/);
  assert.match(JSON.stringify(screenshot), /MCP isolated fixture/);
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(-999); }, 5_000);
    child.once("close", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  assert.equal(code, 0);
});
