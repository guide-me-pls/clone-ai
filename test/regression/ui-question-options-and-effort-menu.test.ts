/**
 * Ask-owner choices share a balanced grid, and the effort menu lists only
 * gateway-declared levels.
 * 询问选项按数量平衡排版，推理强度菜单只列网关声明的档位。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const ui = join(process.cwd(), "apps", "desktop", "ui");

test("ask-owner choice cards balance by count and collapse in narrow containers", async () => {
  const [app, css] = await Promise.all([
    readFile(join(ui, "app.js"), "utf8"),
    readFile(join(ui, "redesign.css"), "utf8"),
  ]);
  assert.match(app, /<div class="question-choices" data-count="\$\{choiceItems\.length\}">/);
  assert.match(css, /\.question-card \{[^}]*container-type:\s*inline-size/);
  assert.match(css, /\.question-choices \{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /\.question-choices\[data-count="3"\] \{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(css, /\.question-choices \{[^}]*repeat\(auto-fit,\s*minmax\(200px/);
  assert.match(css, /\.question-choice \{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /@container \(max-width:\s*640px\) \{\s*\.question-choices\[data-count\] \{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test("the effort menu drops guessed mappings and keeps only declared gateway levels", async () => {
  const [app, index, locale] = await Promise.all([
    readFile(join(ui, "app.js"), "utf8"),
    readFile(join(ui, "index.html"), "utf8"),
    readFile(join(process.cwd(), "src", "desktop", "ui-locale.ts"), "utf8"),
  ]);
  assert.doesNotMatch(app, /EFFORT_LEVELS|effortLevelGroupsFor|effort-group-other|effort-group-declared|effort-group-known|composer-effort-caveat/);
  assert.match(app, /function declaredReasoningLevelsFor\(model\)[\s\S]*?reasoningLevels;/);
  assert.match(app, /return declaredReasoningLevelsFor\(effective\.model\)\s*\.map\(\(level\) => composerChoiceItemMarkup\("effort", level, effortLevelLabel\(level\), effective\.effort === level\)\)/);
  assert.match(app, /persistent: "effort-level-persistent"/);
  assert.doesNotMatch(index, /composer-effort-caveat|effort-mapped-note/);
  for (const key of ["effort-group-declared", "effort-group-other", "effort-group-known", "effort-mapped-note"]) {
    assert.doesNotMatch(locale, new RegExp(`"${key}"`));
  }
  const persistent = locale.match(/"effort-level-persistent":/g) ?? [];
  assert.equal(persistent.length, 2, "persistent label exists in both locale tables");
});
