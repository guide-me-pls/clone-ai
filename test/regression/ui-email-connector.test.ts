/**
 * The Tools page exposes an email connection wizard with provider login links
 * and SMTP presets for Google, Outlook, QQ, 163, iCloud and custom servers.
 * 工具页提供邮箱连接向导，带 Google、Outlook、QQ、163、iCloud 与自定义 SMTP 的登录链接和预设。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (path: string) => readFile(join(root, path), "utf8");

test("the tools page mounts the email connector wizard and provider presets", async () => {
  const [html, app, css, locale] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/redesign.css"),
    read("src/desktop/ui-locale.ts"),
  ]);
  assert.match(html, /id="email-connector-card"/);
  assert.match(app, /const EMAIL_PROVIDERS = \[/);
  for (const provider of ["gmail", "outlook", "qq", "163", "icloud", "custom"]) {
    assert.match(app, new RegExp(`id: "${provider}"`));
  }
  assert.match(app, /https:\/\/accounts\.google\.com\//);
  assert.match(app, /https:\/\/outlook\.live\.com\/mail\//);
  assert.match(app, /https:\/\/mail\.qq\.com\//);
  assert.match(app, /https:\/\/mail\.163\.com\//);
  assert.match(app, /https:\/\/www\.icloud\.com\/mail\//);
  assert.match(app, /data-email-provider/);
  assert.match(app, /data-email-open-url/);
  assert.match(app, /\/api\/connectors\/email/);
  assert.match(app, /function renderEmailConnector\(/);
  assert.match(app, /function loadEmailConnector\(/);
  assert.match(app, /function saveEmailConnector\(/);
  assert.match(css, /\.email-connector-card\s*\{/);
  assert.match(css, /\.email-provider-grid\s*\{/);
  assert.match(locale, /连接邮箱/);
});
