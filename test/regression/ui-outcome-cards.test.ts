/**
 * Conversation outcomes are user-facing deliverables, never raw file-change cards.
 * 对话中的结果只展示面向用户的成果，不再展示原始文件改动卡。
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
  return runInNewContext(`${sliceFunction(source, "outcomeCards")}; outcomeCards`, {
    escape: escapeHtml,
    t: (key: string) => ({
      "outcome-heading": "最终成果",
      "outcome-count": "{count} 项",
      "outcome-kind-video": "演示视频",
      "outcome-kind-page": "网页",
      "outcome-kind-image": "图片",
      "outcome-kind-document": "文档",
      "outcome-kind-data": "数据",
      "outcome-kind-archive": "压缩包",
      "outcome-kind-other": "成果",
      "outcome-action-video": "播放演示视频",
      "outcome-action-page": "打开页面",
      "outcome-action-default": "查看最终效果",
    }[key] ?? key),
  }) as (session: { deliverables?: Array<Record<string, unknown>> }) => string;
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
  assert.match(markup, /data-open-outcome="doc-1"/);
  assert.match(markup, /outcome-card--document/);
  assert.match(markup, /data-open-outcome="vid-1"/);
  assert.match(markup, /outcome-card--video/);
  assert.match(markup, /播放演示视频/);
  assert.match(markup, /data-open-outcome="page-1"/);
  assert.match(markup, /outcome-card--page/);
  assert.match(markup, /打开页面/);
  assert.match(markup, /data-open-outcome="img-1"/);
  assert.doesNotMatch(markup, /data-open-outcome="code-1"/);
  assert.doesNotMatch(markup, /data-open-outcome="missing-1"/);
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

function loadPreviewRenderer(source: string) {
  const host = { hidden: false, innerHTML: "" };
  const context = {
    escape: escapeHtml,
    $: (id: string) => (id === "workbench-preview" ? host : null),
    state: {
      locale: "zh-CN",
      workbenchSelectedId: "",
      workbenchPreview: null as Record<string, unknown> | null,
      workbenchOutcomeFocus: false,
    },
    workbenchDeliverables: () => [] as Array<Record<string, unknown>>,
    t: (key: string) => ({
      close: "关闭",
      "workbench-loading": "加载中",
      "workbench-preview-missing": "文件已不在磁盘上",
      "workbench-preview-truncated": "预览已截断",
      "workbench-preview-binary": "无法内联预览",
      "workbench-reveal": "在 Finder 中显示",
      "workbench-copy-path": "复制路径",
      "workbench-open-task": "打开任务",
      "workbench-kind-video": "视频",
      "workbench-kind-page": "网页",
      "workbench-kind-code": "代码",
      "workbench-kind-image": "图片",
    }[key] ?? key),
  } as Record<string, unknown>;
  const functions = [
    "deliverableDisplayKind",
    "workbenchKindLabel",
    "formatDeliverableBytes",
    "formatWorkbenchTime",
    "renderWorkbenchPreview",
  ].map((name) => sliceFunction(source, name)).join("\n");
  runInNewContext(`${functions}\nthis.render = renderWorkbenchPreview;`, context);
  return {
    host,
    context,
    render(item: Record<string, unknown>, preview: Record<string, unknown>, focusedOutcome: boolean) {
      context.state = { ...(context.state as Record<string, unknown>), workbenchSelectedId: item.id, workbenchPreview: preview, workbenchOutcomeFocus: focusedOutcome };
      context.workbenchDeliverables = () => [item];
      (context.render as () => void)();
      return host.innerHTML;
    },
  };
}

test("video outcomes preview with a native player and no raw path in focused mode", async () => {
  const renderer = loadPreviewRenderer(await readApp());
  const markup = renderer.render({
    id: "vid-1",
    kind: "video",
    path: "demo/product.mp4",
    title: "新产品演示",
    exists: true,
    sizeBytes: 2048,
    createdAt: "2026-12-27T08:00:00.000Z",
    runId: "run-1",
  }, {
    id: "vid-1",
    dataUrl: "data:video/mp4;base64,AAAA",
    mimeType: "video/mp4",
  }, true);

  assert.match(markup, /<video class="workbench-preview-video" controls playsinline preload="metadata" src="data:video\/mp4;base64,AAAA"><\/video>/);
  assert.doesNotMatch(markup, /<img/);
  assert.doesNotMatch(markup, /demo\/product\.mp4/);
  assert.doesNotMatch(markup, /data-workbench-action="copy"/);
  assert.match(markup, /data-workbench-action="open-task"/);
});

test("HTML outcomes render as sandboxed webpages instead of source text", async () => {
  const renderer = loadPreviewRenderer(await readApp());
  const markup = renderer.render({
    id: "page-1",
    kind: "code",
    path: "site/index.html",
    title: "产品介绍页",
    exists: true,
    sizeBytes: 2048,
    createdAt: "2026-12-27T08:00:00.000Z",
  }, {
    id: "page-1",
    text: "<!doctype html><script>document.body.textContent='ok'</script>",
    mimeType: "text/html",
    truncated: false,
  }, true);

  assert.match(markup, /<iframe class="workbench-preview-page" sandbox="allow-scripts" referrerpolicy="no-referrer"/);
  assert.match(markup, /srcdoc="&lt;!doctype html&gt;&lt;script&gt;document\.body\.textContent=&#39;ok&#39;&lt;\/script&gt;"/);
  assert.doesNotMatch(markup, /<pre class="workbench-preview-text"/);
  assert.doesNotMatch(markup, /site\/index\.html/);
});
