/**
 * The conversation no longer mounts a live tool timeline; detailed tool
 * inputs live in the audit view.
 * 对话不再挂载实时工具时间线；详细工具输入留在审计视图。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the conversation has no live tool timeline and keeps the audit entry", async () => {
  const [app, audit] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/audit.js"),
  ]);
  assert.doesNotMatch(app, /<details class="tool-timeline"/);
  assert.doesNotMatch(app, /data-tool-timeline/);
  assert.doesNotMatch(app, /function toolTimelineSummary/);
  assert.doesNotMatch(app, /function liveActivityText/);
  assert.match(app, /data-open-turn-audit/);
  assert.match(app, /查看审计/);
  assert.match(audit, /toolInputMarkup/);
});
