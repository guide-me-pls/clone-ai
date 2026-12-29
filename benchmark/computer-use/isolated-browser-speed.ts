import { createServer } from "node:http";
import { performance } from "node:perf_hooks";

import {
  createIsolatedBrowserExecutor,
  discoverIsolatedBrowser,
  launchIsolatedBrowser,
} from "../../src/mcp/isolated-browser-computer-use.ts";

/**
 * Local, provider-free speed check for the isolated browser backend.
 *
 * The old-style path makes one tool call per action and sleeps a fixed 600 ms.
 * The current path uses one `act` batch and `wait_for` to poll for the delayed
 * control. Both paths must reach the same page state before their timings count.
 *
 * It measures tool wall time and round-trip count, not model inference time.
 */
const page = `<!doctype html><meta charset="utf-8"><title>speed bench</title>
<style>
body { margin: 0; font: 16px sans-serif; }
button:focus { outline: none; }
#late { position: fixed; left: 220px; top: 20px; width: 160px; height: 50px; display: none; }
#field { position: fixed; left: 20px; top: 100px; width: 220px; height: 40px; }
#lateStatus { position: fixed; left: 220px; top: 100px; }
</style>
<button id="late" type="button">Late</button>
<input id="field" aria-label="Field">
<div id="lateStatus">not-ready</div>
<script>
document.getElementById("late").addEventListener("click", () => {
  document.getElementById("lateStatus").textContent = "late-clicked";
});
</script>`;

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function p95(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

const chrome = discoverIsolatedBrowser();
if (chrome === undefined) throw new Error("Chrome is unavailable");

const server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (address === null || typeof address !== "object") throw new Error("No fixture port");
const origin = `http://127.0.0.1:${address.port}`;

const launchStarted = performance.now();
const session = await launchIsolatedBrowser({
  startUrl: `${origin}/`,
  allowedOrigins: [origin],
  chromePath: chrome,
  width: 900,
  height: 700,
});
const coldStartMs = performance.now() - launchStarted;

const resetFixture = async () => {
  await session.cdp.evaluate(`(() => {
    const late = document.getElementById("late");
    late.style.display = "none";
    document.getElementById("field").value = "";
    document.getElementById("lateStatus").textContent = "not-ready";
    document.activeElement?.blur?.();
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 100));
};

const scheduleReveal = async () => {
  await session.cdp.evaluate(`setTimeout(() => {
    document.getElementById("late").style.display = "block";
  }, 450)`);
};

const readState = async () => session.cdp.evaluate(`({
  status: document.getElementById("lateStatus").textContent,
  field: document.getElementById("field").value
})`) as Promise<{ status: string; field: string }>;

const oldFlow = async () => {
  const executor = createIsolatedBrowserExecutor(session);
  await resetFixture();
  await scheduleReveal();
  const started = performance.now();
  await executor.execute("screenshot");
  await executor.execute("wait", { ms: 600 });
  await executor.execute("click", { x: 290, y: 45 });
  await executor.execute("click", { x: 100, y: 120 });
  await executor.execute("type", { text: "skydive" });
  const wallMs = performance.now() - started;
  return { wallMs, calls: 5, state: await readState() };
};

const newFlow = async () => {
  const executor = createIsolatedBrowserExecutor(session);
  await resetFixture();
  await scheduleReveal();
  const started = performance.now();
  await executor.execute("screenshot");
  const batch = await executor.execute("act", {
    actions: [
      { name: "wait_for", condition: "changed", timeoutMs: 2000 },
      { name: "click", x: 290, y: 45 },
      { name: "click", x: 100, y: 120 },
      { name: "type", text: "skydive" },
    ],
  });
  const wallMs = performance.now() - started;
  const waitFor = /"performed":"wait_for"[^}]*}/.exec(batch.text);
  return { wallMs, calls: 2, state: await readState(), waitForText: waitFor?.[0] ?? "", batchError: batch.isError };
};

const oldActFlow = async () => {
  const executor = createIsolatedBrowserExecutor(session);
  await resetFixture();
  await scheduleReveal();
  const started = performance.now();
  await executor.execute("screenshot");
  const batch = await executor.execute("act", {
    actions: [
      { name: "wait", ms: 600 },
      { name: "click", x: 290, y: 45 },
      { name: "click", x: 100, y: 120 },
      { name: "type", text: "skydive" },
    ],
  });
  const wallMs = performance.now() - started;
  return { wallMs, calls: 2, state: await readState(), batchError: batch.isError };
};

const oldWall: number[] = [];
const oldActWall: number[] = [];
const newWall: number[] = [];
const newWaitFor: string[] = [];
let oldStateOk = true;
let oldActStateOk = true;
let newStateOk = true;
const startedAt = Date.now();
for (let index = 0; index < 10; index += 1) {
  const oldResult = await oldFlow();
  const oldActResult = await oldActFlow();
  const newResult = await newFlow();
  oldWall.push(oldResult.wallMs);
  oldActWall.push(oldActResult.wallMs);
  newWall.push(newResult.wallMs);
  newWaitFor.push(newResult.waitForText);
  if (oldResult.state.status !== "late-clicked" || oldResult.state.field !== "skydive") oldStateOk = false;
  if (oldActResult.state.status !== "late-clicked" || oldActResult.state.field !== "skydive") oldActStateOk = false;
  if (newResult.state.status !== "late-clicked" || newResult.state.field !== "skydive") newStateOk = false;
}

const overheadExecutor = createIsolatedBrowserExecutor(session, { settleMs: 0 });
await resetFixture();
await overheadExecutor.execute("screenshot");
const screenshotMs: number[] = [];
const clickMs: number[] = [];
const typeMs: number[] = [];
const screenshotBytes: number[] = [];
const clickBytes: number[] = [];
for (let index = 0; index < 20; index += 1) {
  let start = performance.now();
  const shot = await overheadExecutor.execute("screenshot");
  screenshotMs.push(performance.now() - start);
  screenshotBytes.push(Buffer.from(shot.images?.[0]?.data ?? "", "base64").length);
  start = performance.now();
  const click = await overheadExecutor.execute("click", { x: 800, y: 500 });
  clickMs.push(performance.now() - start);
  clickBytes.push(Buffer.from(click.images?.[0]?.data ?? "", "base64").length);
  start = performance.now();
  await overheadExecutor.execute("type", { text: "" });
  typeMs.push(performance.now() - start);
}

console.log(JSON.stringify({
  browser: chrome,
  coldStartMs: round(coldStartMs),
  fixture: "reveal after 450ms -> click late -> click field -> type; both paths verified",
  oldFlow: {
    calls: 5,
    wallMsMedian: round(median(oldWall)),
    wallMsP95: round(p95(oldWall)),
    wallMsAll: oldWall.map(round),
    stateVerified: oldStateOk,
  },
  oldActFlow: {
    calls: 2,
    wallMsMedian: round(median(oldActWall)),
    wallMsP95: round(p95(oldActWall)),
    stateVerified: oldActStateOk,
  },
  newFlow: {
    calls: 2,
    wallMsMedian: round(median(newWall)),
    wallMsP95: round(p95(newWall)),
    wallMsAll: newWall.map(round),
    stateVerified: newStateOk,
    waitForSample: newWaitFor[0],
  },
  localSpeedup: {
    percentFewerCalls: round((1 - 2 / 5) * 100),
    percentLessWallTime: round((1 - median(newWall) / median(oldWall)) * 100),
    ratio: round(median(oldWall) / median(newWall)),
  },
  incrementalSpeedupVsFixedWaitAct: {
    percentLessWallTime: round((1 - median(newWall) / median(oldActWall)) * 100),
    savedMs: round(median(oldActWall) - median(newWall)),
  },
  pointerFeedbackOverhead: {
    screenshotMsMedian: round(median(screenshotMs)),
    clickMsMedian: round(median(clickMs)),
    typeMsMedian: round(median(typeMs)),
    clickMinusTypeMs: round(median(clickMs) - median(typeMs)),
    screenshotBytesMedian: median(screenshotBytes),
    clickBytesMedian: median(clickBytes),
    byteIncreasePercent: round((median(clickBytes) / median(screenshotBytes) - 1) * 100),
  },
  elapsedMs: Date.now() - startedAt,
}, null, 2));

await session.close();
await new Promise<void>((resolve) => server.close(() => resolve()));
