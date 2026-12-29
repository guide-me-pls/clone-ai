/**
 * The desktop shell ships its open-source UI and mono typefaces locally.
 * 桌面外壳本地内置开源界面字体与等宽字体，离线可用。
 */
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const ui = join(process.cwd(), "apps", "desktop", "ui");

test("Geist and Geist Mono are bundled with their OFL license and used by the design tokens", async () => {
  const [css, sans, mono, license] = await Promise.all([
    readFile(join(ui, "redesign.css"), "utf8"),
    readFile(join(ui, "fonts", "geist-latin.woff2")),
    readFile(join(ui, "fonts", "geist-mono-latin.woff2")),
    readFile(join(ui, "fonts", "OFL.txt"), "utf8"),
  ]);
  assert.equal(sans.subarray(0, 4).toString("ascii"), "wOF2");
  assert.equal(mono.subarray(0, 4).toString("ascii"), "wOF2");
  assert.ok((await stat(join(ui, "fonts", "geist-latin.woff2"))).size > 10_000);
  assert.ok((await stat(join(ui, "fonts", "geist-mono-latin.woff2"))).size > 10_000);
  assert.match(license, /SIL Open Font License, Version 1\.1/);
  assert.match(license, /The Geist Project Authors/);
  assert.match(css, /@font-face\s*\{[^}]*font-family:\s*"Geist";[^}]*src:\s*url\("\.\/fonts\/geist-latin\.woff2"\)\s*format\("woff2"\)/);
  assert.match(css, /@font-face\s*\{[^}]*font-family:\s*"Geist Mono";[^}]*src:\s*url\("\.\/fonts\/geist-mono-latin\.woff2"\)\s*format\("woff2"\)/);
  assert.match(css, /--qw-font-ui:\s*"Geist",\s*ui-sans-serif,\s*system-ui,\s*-apple-system,\s*BlinkMacSystemFont,\s*"SF Pro Text",\s*"PingFang SC"/);
  assert.match(css, /--qw-font-display:\s*"Geist",/);
  assert.match(css, /--qw-font-mono:\s*"Geist Mono",\s*ui-monospace,\s*"SF Mono"/);
  assert.match(css, /body\s*\{[^}]*font-feature-settings:\s*"kern"\s*1,\s*"liga"\s*1,\s*"calt"\s*1/);
});
