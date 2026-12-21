import assert from "node:assert/strict";
import test from "node:test";

import {
  discoverBrowser,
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
