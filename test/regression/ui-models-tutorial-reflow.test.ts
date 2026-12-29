/**
 * API tutorial cards must fit their own card at any content width.
 * API 接入教程卡片必须在任意内容宽度下都不超出卡片范围。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const ui = join(process.cwd(), "apps", "desktop", "ui");

test("API tutorial cards constrain their own grid track and wrap long URLs", async () => {
  const css = await readFile(join(ui, "redesign.css"), "utf8");
  // Columns adapt to the actual content width instead of a fixed two-column
  // layout triggered only by the viewport breakpoint.
  // 列宽按实际内容自适应，而不是只在视口断点触发固定两列布局。
  assert.match(css, /\.models-tutorial-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*320px\),\s*1fr\)\)/);
  assert.doesNotMatch(css, /\.models-tutorial-grid\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*900px\)\s*\{[^}]*\.models-tutorial-grid/);
  // A fixed inner track lets long unbreakable tokens widen children past the
  // card border; minmax(0, 1fr) + anywhere wrapping keeps them inside.
  // 固定的内部轨道会让不可断行的长内容把子项撑出卡片；minmax(0, 1fr) 加任意断行可把它们留在卡片内。
  assert.match(css, /\.models-guide\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.models-guide\s*>\s*\*\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.models-guide__head\s+p\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.models-steps\s*\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.models-steps\s+li\s*\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/);
  // The endpoint row must leave the code field shrinkable and the copy action
  // unshrinkable so a long provider URL wraps instead of pushing 复制 outside.
  // 接口地址行必须让代码框可收缩、复制按钮不被挤压，长 URL 才会换行而不是把“复制”推出去。
  const endpointCode = /\.models-endpoint\s+\.models-code\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(endpointCode, /flex:\s*1\s+1\s+0/);
  assert.match(endpointCode, /min-width:\s*0/);
  assert.match(endpointCode, /overflow-wrap:\s*anywhere/);
  assert.match(endpointCode, /white-space:\s*normal/);
  assert.match(css, /\.models-endpoint\s+\.models-link\s*\{[^}]*flex:\s*none/);
});
