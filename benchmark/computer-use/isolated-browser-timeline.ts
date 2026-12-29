import { createServer } from "node:http";
import { performance } from "node:perf_hooks";

import {
  createIsolatedBrowserExecutor,
  discoverIsolatedBrowser,
  launchIsolatedBrowser,
} from "../../src/mcp/isolated-browser-computer-use.ts";

const page = `<!doctype html><meta charset="utf-8"><title>timeline bench</title>
<style>
body { margin: 0; font: 16px sans-serif; }
button, input, div { position: fixed; }
#apply { left: 20px; top: 20px; width: 160px; height: 50px; }
#status { left: 20px; top: 80px; }
#quiet { left: 20px; top: 110px; width: 240px; height: 40px; }
#color { left: 300px; top: 20px; width: 120px; height: 50px; }
#swatch { left: 440px; top: 20px; width: 50px; height: 50px; background: rgb(20, 100, 220); }
#counter { left: 300px; top: 110px; width: 120px; height: 50px; }
#countStatus { left: 440px; top: 110px; }
</style>
<button id="apply">Apply</button>
<div id="status">idle</div>
<input id="quiet" aria-label="Quiet">
<button id="color">Color</button>
<div id="swatch"></div>
<button id="counter">Count</button>
<div id="countStatus">0</div>
<script>
document.getElementById("apply").addEventListener("click", () => {
  document.getElementById("status").textContent = "applied";
});
document.getElementById("color").addEventListener("click", () => {
  const swatch = document.getElementById("swatch");
  swatch.style.background = swatch.style.background ? "" : "rgb(220, 60, 40)";
});
document.getElementById("counter").addEventListener("click", () => {
  const count = document.getElementById("countStatus");
  count.textContent = String(Number(count.textContent || "0") + 1);
});
</script>`;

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

const session = await launchIsolatedBrowser({
  startUrl: `${origin}/`,
  allowedOrigins: [origin],
  chromePath: chrome,
  width: 900,
  height: 700,
});
const executor = createIsolatedBrowserExecutor(session, { settleMs: 20 });

const transitionOf = (text: string): Record<string, unknown> | undefined => {
  const match = /State transition: (\{[^\n]+\})/.exec(text);
  if (!match?.[1]) return undefined;
  try {
    return JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

await executor.execute("screenshot");
const batch = await executor.execute("act", {
  actions: [
    { name: "click", x: 700, y: 500 },
    { name: "click", x: 100, y: 45 },
    { name: "click", x: 100, y: 130 },
    { name: "type", text: "alpha" },
  ],
});
let payload: { results?: Array<{ transition?: Record<string, unknown> }> } = {};
try {
  payload = JSON.parse(batch.text.split("\nPointer feedback:")[0]) as typeof payload;
} catch {
  payload = {};
}
const results = Array.isArray(payload.results) ? payload.results : [];
const transitions = results.map((result) => result.transition).filter((value): value is Record<string, unknown> => value !== undefined);
const noop = results[0]?.transition ?? null;
const semanticChange = results[1]?.transition ?? null;
const visualOnly = results[3]?.transition ?? null;
const applyStateId = String(semanticChange?.afterStateId ?? "");

const timelineResult = await executor.execute("timeline");
const recallResult = applyStateId.length > 0
  ? await executor.execute("timeline", { stateId: applyStateId })
  : { isError: true, text: "", images: undefined };

const singleMs: number[] = [];
const batchMs: number[] = [];
for (let index = 0; index < 8; index += 1) {
  let started = performance.now();
  await executor.execute("click", { x: 700, y: 500 });
  singleMs.push(performance.now() - started);
  started = performance.now();
  await executor.execute("act", {
    actions: [
      { name: "click", x: 700, y: 500 },
      { name: "click", x: 100, y: 45 },
      { name: "click", x: 100, y: 130 },
      { name: "type", text: "beta" },
    ],
  });
  batchMs.push(performance.now() - started);
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

console.log(JSON.stringify({
  browser: chrome,
  timelineToolAvailable: timelineResult.isError === false && timelineResult.images === undefined,
  transitionsCovered: transitions.length,
  actionsRequested: 4,
  noopClickFlaggedUnchanged: noop?.changed === false && Array.isArray(noop.evidence) && noop.evidence.length === 0,
  semanticClickDetected: semanticChange?.changed === true && Array.isArray(semanticChange.evidence) && semanticChange.evidence.includes("text"),
  visualOnlyTypingClassified: visualOnly?.changed === true && Array.isArray(visualOnly.evidence) && visualOnly.evidence.length === 1 && visualOnly.evidence[0] === "visual",
  recallRawImageAvailable: recallResult.isError === false && recallResult.images?.[0]?.mimeType === "image/png",
  singleClickMsMedian: Math.round(median(singleMs) * 10) / 10,
  batch4MsMedian: Math.round(median(batchMs) * 10) / 10,
  batchError: batch.isError === true,
}, null, 2));

await session.close();
await new Promise<void>((resolve) => server.close(() => resolve()));
