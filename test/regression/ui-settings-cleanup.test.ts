import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { uiStrings } from "../../src/desktop/ui-locale.ts";

const root = process.cwd();
const read = (path: string) => readFile(join(root, path), "utf8");

test("settings removes observation sources and the permission-decision history from the desktop UI", async () => {
  const [html, app, locale] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("apps/desktop/ui/app.js"),
    read("src/desktop/ui-locale.ts"),
  ]);
  assert.doesNotMatch(html, /id="connector-add"|id="connector-list"|observation-sources|connectors-note/);
  assert.doesNotMatch(html, /观察来源|选择目录…/);
  assert.doesNotMatch(app, /\/api\/connectors(?!\/email)|renderConnectors|addConnector|connector-list|connector-add/);
  assert.doesNotMatch(app, /最近的权限判定|authority-decisions|api\/authority\/decisions/);
  assert.doesNotMatch(locale, /observation-sources|connectors-note|connector-added|connector-duplicate/);
  assert.match(app, /const AUTHORITY_DEFAULT_LEVEL = "act_auto"/);
  assert.match(locale, /默认 Auto/);
  assert.match(locale, /完全允许跳过确认/);
});

test("desktop selects use the shared custom chevron treatment in light and dark themes", async () => {
  const css = await read("apps/desktop/ui/redesign.css");
  assert.match(css, /--rw-select-chevron: url\("data:image\/svg\+xml/);
  assert.match(css, /html\[data-theme="dark"\] \{\s*--rw-select-chevron: url\(/);
  assert.match(css, /@media \(prefers-color-scheme: dark\) \{\s*html\[data-theme="system"\] \{\s*--rw-select-chevron: url\(/s);
  assert.match(css, /select \{\s*appearance: none;\s*-webkit-appearance: none;/s);
  assert.match(css, /select \{[^}]*background-image: var\(--rw-select-chevron\);/s);
  assert.match(css, /select \{[^}]*padding-right: 34px;/s);
  for (const selector of [".settings-content select", ".schedule-form select", ".memory-tool-row select", ".c-select", ".au-toolbar select"]) {
    assert.ok(css.includes(selector), `shared select styling must cover ${selector}`);
  }
});

test("memory settings explain that useful candidates are auto-confirmed", async () => {
  const app = await read("apps/desktop/ui/app.js");
  assert.match(app, /高置信、已决定且不含敏感信息的候选会自动写入本地记忆库/);
  const zh = uiStrings("zh-CN") as Record<string, string>;
  const en = uiStrings("en") as Record<string, string>;
  assert.match(zh["situation-lead"] ?? "", /承诺/);
  assert.doesNotMatch(zh["situation-lead"] ?? "", /Connector|观察/);
  assert.doesNotMatch(en["situation-lead"] ?? "", /connector/i);
});
