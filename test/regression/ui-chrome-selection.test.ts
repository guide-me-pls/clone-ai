/**
 * The desktop shell is not document text: nothing in the window may start a
 * drag text selection except editable fields. Conversation messages provide
 * explicit copy buttons, so copying does not depend on selecting rendered text.
 * 桌面外壳不是网页正文：除可编辑字段外，窗口里任何地方都不应产生拖拽选区。
 * 对话消息提供明确的复制按钮，复制不依赖选中渲染后的文本。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the whole shell is unselectable while editable fields and message copy buttons stay usable", async () => {
  const [css, app] = await Promise.all([
    read("apps/desktop/ui/redesign.css"),
    read("apps/desktop/ui/app.js"),
  ]);
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(",").map((selector) => selector.replace(/\s+/g, " ").trim()),
    body: match[2],
  }));
  const locked = rules.filter((rule) => /(?:^|;)\s*-webkit-user-select:\s*none\b/.test(rule.body) && /(?:^|;)\s*user-select:\s*none\b/.test(rule.body));
  const lockedSelectors = new Set(locked.flatMap((rule) => rule.selectors));
  for (const selector of ["html", "body", "body *"]) {
    assert.ok(lockedSelectors.has(selector), `${selector} must disable text selection`);
  }
  const editable = rules.filter((rule) => /(?:^|;)\s*user-select:\s*text\b/.test(rule.body));
  const editableSelectors = new Set(editable.flatMap((rule) => rule.selectors));
  for (const selector of ["input", "textarea", "[contenteditable=\"true\"]"]) {
    assert.ok(editableSelectors.has(selector), `${selector} must stay selectable and editable`);
  }
  assert.match(app, /data-copy-message="\$\{escape\(message\.id \|\| ""\)\}"/);
  assert.match(app, /data-copy-turn="\$\{escape\(entry\.id \|\| ""\)\}" data-copy-role="query"/);
  assert.match(app, /data-copy-turn="\$\{escape\(entry\.id \|\| ""\)\}" data-copy-role="\$\{copyRole\}"/);
  assert.match(app, /data-copy-live-query/);
  assert.match(app, /data-copy-live-reply/);
  assert.match(app, /async function copyMessageText\(value, button\)/);
  assert.match(app, /\[data-copy-turn\], \[data-copy-message\], \[data-copy-live-query\], \[data-copy-live-reply\]/);
});
