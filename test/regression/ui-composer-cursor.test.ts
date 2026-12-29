/**
 * The composer is editable text, so hovering it must show the text-selection
 * cursor (I-beam) instead of the default arrow cursor.
 * 输入框是可编辑文本，悬停时应显示文本选择光标（I-beam），而不是默认箭头。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("composer textarea shows the text-selection cursor", async () => {
  const css = await readFile(join(process.cwd(), "apps/desktop/ui/redesign.css"), "utf8");
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(",").map((selector) => selector.replace(/\s+/g, " ").trim()),
    body: match[2],
  }));
  const textarea = rules.find((rule) => rule.selectors.includes(".composer textarea"));
  assert.ok(textarea, ".composer textarea rule must exist");
  assert.match(textarea.body, /(?:^|;)\s*cursor:\s*text\b/);
  const input = rules.find((rule) => rule.selectors.includes(".composer-input"));
  assert.ok(input, ".composer-input rule must exist");
  assert.match(input.body, /(?:^|;)\s*cursor:\s*text\b/);
});
