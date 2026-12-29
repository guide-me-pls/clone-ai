/**
 * Conversation outcomes are user-facing deliverables rendered in place, never
 * raw file-change cards or internal paths.
 * 对话中的结果直接在原位显示面向用户的成果效果，不再展示原始文件改动卡或内部路径。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const appPath = join(process.cwd(), "apps", "desktop", "ui", "app.js");
const readApp = (): Promise<string> => readFile(appPath, "utf8");

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
}

function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const close = source.indexOf("\n}\n", declaration);
  assert.ok(close > declaration, `${name} must be a top-level function in apps/desktop/ui/app.js`);
  return source.slice(declaration, close + 3);
}

function loadOutcomeCards(source: string) {
  const context: Record<string, unknown> = {
    escape: escapeHtml,
    richText: (value: unknown) => escapeHtml(value),
    state: { outcomePreviews: new Map() },
    t: (key: string) => ({
      "outcome-heading": "最终成果",
      "outcome-count": "{count} 项",
      "outcome-untitled": "未命名成果",
      "outcome-kind-video": "演示视频",
      "outcome-kind-page": "网页",
      "outcome-kind-image": "图片",
      "outcome-kind-document": "文档",
      "outcome-kind-data": "数据",
      "outcome-kind-archive": "压缩包",
      "outcome-kind-other": "成果",
      "outcome-loading": "正在显示结果效果…",
      "outcome-preview-error": "暂时无法显示这个结果效果。",
      "outcome-inline-unavailable": "此格式暂不支持直接预览，可在 Finder 中查看。",
      "outcome-video-large": "这个视频较大，点击后加载预览。",
      "outcome-load-video": "加载视频",
      "workbench-reveal": "在 Finder 中显示",
    }[key] ?? key),
  };
  const functions = [
    "deliverableDisplayKind",
    "outcomeKindFor",
    "visibleOutcomes",
    "outcomeFingerprint",
    "outcomePreviewRecord",
    "outcomePreviewActionsMarkup",
    "outcomePreviewBodyMarkup",
    "outcomePreviewRegionMarkup",
    "outcomeCards",
  ].map((name) => sliceFunction(source, name)).join("\n");
  runInNewContext(`${functions}; this.outcomeCards = outcomeCards;`, context);
  return context.outcomeCards as (session: { deliverables?: Array<Record<string, unknown>> }) => string;
}

test("conversation outcomes show user-facing deliverables without raw paths or file-change chrome", async () => {
  const outcomeCards = loadOutcomeCards(await readApp());
  const markup = outcomeCards({
    deliverables: [
      { id: "doc-1", kind: "document", path: "reports/final-report.docx", title: "Fix bug", exists: true },
      { id: "vid-1", kind: "video", path: "demo/product.mp4", title: "Fix bug", exists: true },
      { id: "page-1", kind: "code", path: "site/index.html", title: "Fix bug", exists: true },
      { id: "img-1", kind: "image", path: "out/chart.png", title: "Fix bug", exists: true },
      { id: "code-1", kind: "code", path: "apps/desktop/ui/app.js", title: "Fix bug", exists: true },
      { id: "missing-1", kind: "image", path: "out/gone.png", title: "Fix bug", exists: false },
    ],
  });

  assert.match(markup, /class="outcome-cards"/);
  assert.match(markup, /最终成果/);
  assert.match(markup, /data-outcome-id="doc-1"/);
  assert.match(markup, /outcome-result--document/);
  assert.match(markup, /data-outcome-id="vid-1"/);
  assert.match(markup, /outcome-result--video/);
  assert.match(markup, /data-outcome-id="page-1"/);
  assert.match(markup, /outcome-result--page/);
  assert.match(markup, /data-outcome-id="img-1"/);
  assert.match(markup, /正在显示结果效果/);
  assert.match(markup, /data-outcome-preview="img-1"/);
  assert.doesNotMatch(markup, /data-open-outcome/);
  assert.doesNotMatch(markup, /data-outcome-id="code-1"/);
  assert.doesNotMatch(markup, /data-outcome-id="missing-1"/);
  assert.doesNotMatch(markup, /apps\/desktop\/ui\/app\.js/);
  assert.doesNotMatch(markup, /reports\/final-report\.docx/);
  assert.doesNotMatch(markup, /run-change-card|查看差异|撤销本次|已修改/);
});

test("code-only and empty sessions render no outcome card", async () => {
  const outcomeCards = loadOutcomeCards(await readApp());
  assert.equal(outcomeCards({
    deliverables: [
      { id: "code-1", kind: "code", path: "src/app.ts", title: "Fix bug", exists: true },
      { id: "test-1", kind: "code", path: "test/app.test.ts", title: "Fix bug", exists: true },
    ],
  }), "");
  assert.equal(outcomeCards({ deliverables: [] }), "");
  assert.equal(outcomeCards({}), "");
});

test("agentsMarkup renders outcomeCards instead of fileChangeCards", async () => {
  const source = await readApp();
  const start = source.indexOf("function agentsMarkup");
  const end = source.indexOf("function approvalMarkup", start);
  assert.ok(start >= 0 && end > start, "agentsMarkup must exist");
  const body = source.slice(start, end);
  assert.match(body, /outcomeCards\(session\)/);
  assert.doesNotMatch(body, /fileChangeCards\(session\)/);
});
