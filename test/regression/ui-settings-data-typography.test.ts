/**
 * Settings data cards use explicit mono values and a restrained UI hierarchy.
 * 设置页数据卡片使用明确的等宽值字体与克制的 UI 文字层级。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const ui = join(process.cwd(), "apps", "desktop", "ui");

test("situation data cards pair mono paths with aligned UI metadata", async () => {
  const [app, css] = await Promise.all([
    readFile(join(ui, "app.js"), "utf8"),
    readFile(join(ui, "redesign.css"), "utf8"),
  ]);
  assert.match(app, /<ul class="settings-data-list">.*?<li><code>\$\{escape\(folder\.path\)\}<\/code><span class="settings-data-meta">/);
  assert.match(app, /<dl class="settings-data-pairs"><div><dt>数据目录<\/dt><dd><code>/);
  assert.match(app, /<div><dt>Provider 配置<\/dt><dd><code>/);
  assert.doesNotMatch(app, /<p><code>\$\{escape\(folder\.path\)\}<\/code> · /);
  assert.match(css, /\.settings-card h4 \{[^}]*font-size:\s*13px;[^}]*line-height:\s*1\.4/);
  assert.match(css, /\.settings-card p \{[^}]*line-height:\s*1\.55/);
  assert.match(css, /\.settings-card code \{[^}]*font-family:\s*var\(--qw-font-mono\)[^}]*font-size:\s*11\.5px[^}]*font-weight:\s*500[^}]*font-variant-ligatures:\s*none/);
  assert.match(css, /\.settings-data-list > li \{[^}]*justify-content:\s*space-between/);
  assert.match(css, /\.settings-data-meta \{[^}]*font-family:\s*var\(--qw-font-ui\)[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.settings-data-pairs > div \{[^}]*grid-template-columns:\s*96px minmax\(0,\s*1fr\)/);
  assert.match(css, /\.settings-data-pairs dd \{[^}]*min-width:\s*0;[^}]*margin:\s*0/);
});
