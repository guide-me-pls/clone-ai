import assert from "node:assert/strict";
import test from "node:test";

import {
  averageBrightness,
  baselineDirectoriesFromArgs,
  decodePng,
  discoverBrowser,
  dominantColor,
  imageDifference,
  longConversationTurns,
  outputDirectoryFromArgs,
  reportText,
  type BrowserCheckReport,
} from "../scripts/desktop-browser-check.mjs";

test("discoverBrowser prefers an existing explicit path and falls back to PATH", () => {
  assert.equal(discoverBrowser({ CLONE_AI_CHROME: "/opt/chrome" }, "linux", (path) => path === "/opt/chrome"), "/opt/chrome");
  assert.equal(discoverBrowser({ CLONE_AI_CHROME: "/missing" }, "linux", () => false), undefined);
  assert.equal(
    discoverBrowser({ PATH: "/usr/local/bin:/usr/bin", CLONE_AI_CHROME: "/missing" }, "linux", (path) => path === "/usr/bin/google-chrome-stable"),
    "/usr/bin/google-chrome-stable",
  );
  assert.equal(
    discoverBrowser({ PATH: "" }, "darwin", (path) => path === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
});

test("outputDirectoryFromArgs resolves --out and defaults under .clone-ai", () => {
  assert.equal(outputDirectoryFromArgs([], "/repo"), "/repo/.clone-ai/browser-check");
  assert.equal(outputDirectoryFromArgs(["--out", "reports/browser"], "/repo"), "/repo/reports/browser");
  assert.equal(outputDirectoryFromArgs(["--out"], "/repo"), "/repo/.clone-ai/browser-check");
});

test("reportText summarizes passing, failing and skipped runs", () => {
  const base: BrowserCheckReport = {
    ok: true,
    skipped: false,
    browser: "Chrome/159",
    startedAt: "2026-12-21T00:00:00.000Z",
    durationMs: 2300,
    checks: [{ id: "shell-loads", title: "loads", ok: true, detail: "mounted" }],
    screenshots: [{ name: "desktop-light.png", bytes: 1200 }],
  };
  const okText = reportText(base);
  assert.match(okText, /desktop browser check: OK \(1\/1 checks, 1 screenshots, 2\.3s\)/);
  assert.match(okText, /ok {3}shell-loads — mounted/);
  assert.match(okText, /desktop-light\.png \(1200 bytes\)/);
  const failText = reportText({ ...base, ok: false, checks: [{ ...base.checks[0]!, ok: false, detail: "missing" }] });
  assert.match(failText, /desktop browser check: FAIL \(0\/1 checks/);
  assert.match(failText, /FAIL shell-loads — missing/);
  const skipText = reportText({ ...base, ok: true, skipped: true, checks: [], screenshots: [] });
  assert.match(skipText, /desktop browser check: SKIP/);
});

test("longConversationTurns builds a repeatable completed ledger", () => {
  const turns = longConversationTurns();
  assert.equal(turns.length, 220);
  assert.equal(turns[0]?.conversationId, "main-agent-conversation");
  assert.equal(turns[0]?.status, "completed");
  assert.match(turns[0]?.reply ?? "", /结论 1/);
  assert.ok(turns.every((turn, index) => index === 0 || Date.parse(turn.startedAt) > Date.parse(turns[index - 1]!.startedAt)));
  assert.equal(longConversationTurns(2).length, 2);
});

test("decodePng, dominantColor and imageDifference read and compare real pixels", () => {
  const image = decodePng(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwHwyBNBgAAEnICff5q7YNAAAAAElFTkSuQmCC", "base64"));
  assert.equal(image.width, 2);
  assert.equal(image.height, 2);
  assert.deepEqual([...image.pixels.subarray(0, 4)], [255, 0, 0, 255]);
  const bottomRight = dominantColor(image, { x: 1, y: 1, width: 1, height: 1 });
  assert.deepEqual({ r: bottomRight.r, g: bottomRight.g, b: bottomRight.b, share: bottomRight.share }, { r: 255, g: 255, b: 255, share: 1 });
  assert.equal(Math.round(averageBrightness(image)), 85);
  const identical = imageDifference(image, image);
  assert.deepEqual(identical, { meanDiff: 0, changedFraction: 0 });
  const inverted = decodePng(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwHwyBNBgAAEnICff5q7YNAAAAAElFTkSuQmCC", "base64"));
  inverted.pixels[0] = 0;
  inverted.pixels[1] = 255;
  inverted.pixels[2] = 255;
  const difference = imageDifference(image, inverted);
  assert.ok(difference.meanDiff > 50);
  assert.equal(difference.changedFraction, 0.25);
});

test("baselineDirectoriesFromArgs resolves --baseline and --write-baseline", () => {
  assert.deepEqual(baselineDirectoriesFromArgs([], "/repo"), { compare: undefined, write: undefined });
  assert.deepEqual(baselineDirectoriesFromArgs(["--baseline", "shots", "--write-baseline", "out/shots"], "/repo"), {
    compare: "/repo/shots",
    write: "/repo/out/shots",
  });
});
