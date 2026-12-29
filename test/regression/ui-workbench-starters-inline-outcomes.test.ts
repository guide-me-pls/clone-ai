/**
 * The product Workbench is only a starter picker; a finished turn shows the
 * generated result's effect directly in the conversation.
 * 产品工作台只保留起点；完成的回合直接在对话里显示生成结果的效果。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const UI = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(UI, name), "utf8");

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
  const start = source.slice(Math.max(0, declaration - 6), declaration) === "async " ? declaration - 6 : declaration;
  const close = source.indexOf("\n}\n", declaration);
  assert.ok(close > declaration, `${name} must be a top-level function in apps/desktop/ui/app.js`);
  return source.slice(start, close + 3);
}

const translations: Record<string, string> = {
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
  "workbench-preview-truncated": "预览已截断；完整文件仍在磁盘上。",
  "workbench-reveal": "在 Finder 中显示",
};

function loadOutcomeRuntime(
  source: string,
  options: {
    previews?: Map<string, { fingerprint: string; preview: Record<string, unknown> }>;
    nodes?: Array<{ dataset: Record<string, string>; innerHTML: string }>;
    api?: (path: string) => Promise<Record<string, unknown>>;
  } = {},
) {
  const nodes = options.nodes ?? [];
  const context: Record<string, unknown> = {
    state: {
      outcomePreviews: options.previews ?? new Map(),
      outcomePreviewRequests: new Map(),
      currentSession: null,
    },
    escape: escapeHtml,
    richText: (value: unknown) => `<div class="md">${escapeHtml(value).replace(/\n/g, "<br>")}</div>`,
    t: (key: string) => translations[key] ?? key,
    api: async (path: string) => {
      if (options.api === undefined) throw new Error("unexpected api call");
      return options.api(path);
    },
    document: {
      querySelectorAll: (selector: string) => selector === "[data-outcome-preview]" ? nodes : [],
    },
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
    "loadOutcomePreview",
    "updateOutcomePreviewDom",
    "hydrateOutcomePreviews",
  ].map((name) => sliceFunction(source, name)).join("\n");
  runInNewContext(`${functions}
    this.runtime = {
      outcomeCards,
      visibleOutcomes,
      outcomePreviewBodyMarkup,
      outcomePreviewRegionMarkup,
      loadOutcomePreview,
      hydrateOutcomePreviews,
      state,
    };`, context);
  return context.runtime as {
    outcomeCards: (session: unknown, previews?: Map<string, unknown>) => string;
    visibleOutcomes: (session: unknown) => Array<{ item: Record<string, unknown>; kind: string }>;
    outcomePreviewBodyMarkup: (item: Record<string, unknown>, kind: string, record: unknown) => string;
    outcomePreviewRegionMarkup: (item: Record<string, unknown>, kind: string, previews?: Map<string, unknown>) => string;
    loadOutcomePreview: (item: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
    hydrateOutcomePreviews: (session: unknown) => Promise<void>;
    state: { outcomePreviews: Map<string, unknown>; outcomePreviewRequests: Map<string, unknown> };
  };
}

test("the Workbench dialog only contains the starter picker", async () => {
  const html = await read("index.html");
  const start = html.indexOf('id="workbench-modal"');
  assert.ok(start >= 0, "the workbench modal must exist");
  const modal = html.slice(start, html.indexOf('id="settings-modal"', start));
  assert.match(modal, /id="workbench-starter-grid"/);
  assert.doesNotMatch(modal, /data-workbench-tab=/);
  assert.doesNotMatch(modal, /data-workbench-panel=/);
  assert.doesNotMatch(modal, /id="workbench-panel-deliverables"|id="workbench-panel-health"/);
  assert.doesNotMatch(modal, /id="workbench-deliverable-list"|id="workbench-health-summary"|id="workbench-search"/);
  assert.doesNotMatch(html, /id="workbench-count"/, "the sidebar no longer advertises a deliverables count");
  const app = await read("app.js");
  const open = sliceFunction(app, "openWorkbench");
  assert.doesNotMatch(open, /setWorkbenchTab|workbenchOutcomeFocus|syncWorkbenchOutcomeFocus/);
});

test("successful outcomes render real preview effects directly in the conversation", async () => {
  const runtime = loadOutcomeRuntime(await read("app.js"));
  const session = {
    id: "conversation-1",
    deliverables: [
      { id: "img-1", kind: "image", path: "out/chart.png", title: "趋势图", exists: true, sizeBytes: 200 },
      { id: "vid-1", kind: "video", path: "demo/product.mp4", title: "产品演示", exists: true, sizeBytes: 1024 },
      { id: "page-1", kind: "code", path: "site/index.html", title: "介绍页", exists: true, sizeBytes: 2048 },
      { id: "doc-1", kind: "document", path: "reports/weekly.md", title: "周报", exists: true, sizeBytes: 512 },
      { id: "data-1", kind: "data", path: "out/rows.json", title: "明细", exists: true, sizeBytes: 256 },
      { id: "bin-1", kind: "document", path: "reports/final.docx", title: "正式文档", exists: true, sizeBytes: 4096 },
      { id: "code-1", kind: "code", path: "src/app.ts", title: "代码", exists: true },
      { id: "gone-1", kind: "image", path: "out/gone.png", title: "已删除", exists: false },
    ],
  };
  const entries = runtime.visibleOutcomes(session);
  assert.equal(entries.map((entry) => entry.item.id).join(","), "img-1,vid-1,page-1,doc-1,data-1,bin-1");

  const loading = runtime.outcomeCards(session);
  assert.match(loading, /class="outcome-cards"/);
  assert.match(loading, /data-outcome-preview="img-1"/);
  assert.match(loading, /正在显示结果效果/);
  assert.doesNotMatch(loading, /data-open-outcome/);
  assert.doesNotMatch(loading, /out\/chart\.png|reports\/weekly\.md|site\/index\.html/);

  const previews = new Map<string, { fingerprint: string; preview: Record<string, unknown> }>([
    ["img-1", { fingerprint: "img-1|out/chart.png||200|1", preview: { id: "img-1", dataUrl: "data:image/png;base64,AAA", mimeType: "image/png", absolutePath: "/workspace/out/chart.png" } }],
    ["vid-1", { fingerprint: "vid-1|demo/product.mp4||1024|1", preview: { id: "vid-1", dataUrl: "data:video/mp4;base64,BBB", mimeType: "video/mp4" } }],
    ["page-1", { fingerprint: "page-1|site/index.html||2048|1", preview: { id: "page-1", text: "<!doctype html><script>document.body.textContent='ok'</script>", mimeType: "text/html", truncated: false } }],
    ["doc-1", { fingerprint: "doc-1|reports/weekly.md||512|1", preview: { id: "doc-1", text: "# 周报\n\n- 已完成", mimeType: "text/markdown", truncated: false } }],
    ["data-1", { fingerprint: "data-1|out/rows.json||256|1", preview: { id: "data-1", text: "{\"ok\":true}", mimeType: "application/json", truncated: false } }],
    ["bin-1", { fingerprint: "bin-1|reports/final.docx||4096|1", preview: { id: "bin-1", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", truncated: false, absolutePath: "/workspace/reports/final.docx" } }],
  ]);
  const rendered = runtime.outcomeCards(session, previews);
  assert.match(rendered, /<img class="outcome-inline-image" src="data:image\/png;base64,AAA" alt="趋势图"\/>/);
  assert.match(rendered, /<video class="outcome-inline-video" controls playsinline preload="metadata" src="data:video\/mp4;base64,BBB"><\/video>/);
  assert.match(rendered, /<iframe class="outcome-inline-page" sandbox="allow-scripts" referrerpolicy="no-referrer"/);
  assert.match(rendered, /srcdoc="&lt;!doctype html&gt;&lt;script&gt;document\.body\.textContent=&#39;ok&#39;&lt;\/script&gt;"/);
  assert.match(rendered, /<div class="outcome-inline-document clone-text"><div class="md"># 周报<br><br>- 已完成<\/div><\/div>/);
  assert.match(rendered, /<pre class="outcome-inline-text">\{&quot;ok&quot;:true\}<\/pre>/);
  assert.match(rendered, /此格式暂不支持直接预览/);
  assert.match(rendered, /data-outcome-reveal="img-1">在 Finder 中显示/);
  assert.match(rendered, /data-outcome-reveal="bin-1">在 Finder 中显示/);
  assert.doesNotMatch(rendered, /src\/app\.ts|out\/gone\.png|reports\/final\.docx/);
});

test("uncached outcomes hydrate from the preview API and defer large videos", async () => {
  const nodes = [
    { dataset: { outcomePreview: "img-1" }, innerHTML: "" },
    { dataset: { outcomePreview: "vid-large" }, innerHTML: "" },
  ];
  const calls: string[] = [];
  const runtime = loadOutcomeRuntime(await read("app.js"), {
    nodes,
    api: async (path) => {
      calls.push(path);
      if (path.includes("img-1")) {
        return { id: "img-1", dataUrl: "data:image/png;base64,AAA", mimeType: "image/png" };
      }
      return { id: "vid-large", dataUrl: "data:video/mp4;base64,CCC", mimeType: "video/mp4" };
    },
  });
  const session = {
    id: "conversation-1",
    deliverables: [
      { id: "img-1", kind: "image", path: "out/chart.png", title: "趋势图", exists: true, sizeBytes: 200 },
      { id: "vid-large", kind: "video", path: "demo/large.mp4", title: "长演示", exists: true, sizeBytes: 9 * 1024 * 1024 },
    ],
  };
  const entries = runtime.visibleOutcomes(session);
  nodes[0]!.innerHTML = runtime.outcomePreviewRegionMarkup(entries[0]!.item, entries[0]!.kind, new Map());
  nodes[1]!.innerHTML = runtime.outcomePreviewRegionMarkup(entries[1]!.item, entries[1]!.kind, new Map());
  await runtime.hydrateOutcomePreviews(session);
  assert.deepEqual(calls, ["/api/workbench/deliverables/img-1/preview"]);
  assert.match(nodes[0]!.innerHTML, /<img class="outcome-inline-image" src="data:image\/png;base64,AAA"/);
  assert.match(nodes[1]!.innerHTML, /data-outcome-load="vid-large"/);
  assert.match(nodes[1]!.innerHTML, /加载视频/);

  await runtime.hydrateOutcomePreviews(session);
  assert.deepEqual(calls, ["/api/workbench/deliverables/img-1/preview"], "cached previews must not refetch");
  await runtime.loadOutcomePreview(session.deliverables[1]);
  assert.deepEqual(calls, [
    "/api/workbench/deliverables/img-1/preview",
    "/api/workbench/deliverables/vid-large/preview",
  ]);
  assert.match(nodes[1]!.innerHTML, /<video class="outcome-inline-video" controls playsinline preload="metadata" src="data:video\/mp4;base64,CCC"><\/video>/);
});

test("the conversation renderer hydrates inline outcomes and wires lazy video loading", async () => {
  const app = await read("app.js");
  const renderStart = app.indexOf("function renderSession(session)");
  const renderEnd = app.indexOf("async function selectSession", renderStart);
  const render = app.slice(renderStart, renderEnd);
  assert.match(render, /void hydrateOutcomePreviews\(session\)/);
  assert.match(app, /\[data-outcome-load\]/);
  assert.match(app, /\[data-outcome-reveal\]/);
});
