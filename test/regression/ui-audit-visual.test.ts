/**
 * Regression coverage for the audit invocation list and evaluation queue layout.
 * 审计调用列表与评估队列布局的回归覆盖。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
}

test("invocation rows lead with the request and keep caller context secondary", async () => {
  const audit = await read("audit.js");
  const start = audit.indexOf("function invocationsView()");
  const end = audit.indexOf("function render()", start);
  assert.ok(start >= 0 && end > start, "invocationsView must exist");
  const invocationsView = runInNewContext(`${audit.slice(start, end)}; invocationsView`, {
    state: {
      invocations: [
        {
          id: "inv-1",
          caller: { kind: "desktop" },
          surface: "desktop",
          modelId: "gpt-5",
          prompt: "请帮我整理\n今天的会议纪要，并列出待办事项。",
          status: "completed",
          startedAt: "2026-12-21T01:00:00.000Z",
          durationMs: 1200,
          deleted: false,
        },
        {
          id: "inv-2",
          caller: { kind: "cli" },
          surface: "terminal",
          prompt: "   \n  ",
          status: "failed",
          startedAt: "2026-12-21T01:01:00.000Z",
          durationMs: 300,
          deleted: true,
        },
      ],
      invocationSelected: null,
      invocationDetail: undefined,
      invocationQuery: "",
      invocationShowDeleted: false,
      invocationTotal: 2,
      invocationHidden: 0,
    },
    esc: escapeHtml,
    num: (value: number) => String(value ?? 0),
    stamp: () => "12-21 09:00:00",
    ms: (value: number) => `${value} ms`,
    badge: (text: string, tone = "mute") => `<span class="au-badge au-${tone}">${escapeHtml(text)}</span>`,
    markdownReply: (text: string) => `<md>${text}</md>`,
  }) as () => string;

  const html = invocationsView();
  assert.match(html, /<b class="au-row-title">请帮我整理 今天的会议纪要，并列出待办事项。<\/b>/);
  assert.doesNotMatch(html, /<b class="au-row-title">desktop · desktop<\/b>/);
  assert.match(html, /<small class="au-why">desktop · desktop · gpt-5<\/small>/);
  assert.match(html, /<small class="au-why">cli · terminal<\/small>/);
  assert.match(html, /<b class="au-row-title">（无请求内容）<\/b>/);
  // With nothing selected, the detail pane is an empty placeholder.
  // 没有选中项时，详情面板是空占位状态。
  assert.match(html, /<aside class="au-detail is-empty">/);
});

test("audit rows ellipsize titles and queue actions stay on one line", async () => {
  const css = await read("audit.css");
  assert.match(css, /\.au-row-main\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.au-row-title\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.au-row-title\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.au-row-title\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.au-row-title\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.au-row-title\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.au-queue\s*>\s*div:first-child\s*\{[^}]*flex:\s*1 1 auto/);
  assert.match(css, /\.au-queue\s*>\s*div:first-child\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.au-queue\s+\.au-actions\s*\{[^}]*flex:\s*0 0 auto/);
  assert.match(css, /\.au-queue\s+\.au-actions\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /\.au-queue\s+\.au-btn\s*\{[^}]*padding:\s*4px 10px/);
  assert.match(css, /\.au-queue\s+\.au-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.au-queue\s+b\s*\{[^}]*-webkit-line-clamp:\s*2/);
  assert.match(css, /\.au-queue\s+b\s*\{[^}]*-webkit-box-orient:\s*vertical/);
});

test("verdict buttons keep success and danger colors over the redesign button base", async () => {
  const redesign = await read("redesign.css");
  // redesign.css loads after audit.css, so the verdict rules need #audit-root
  // specificity to beat the neutral .au-btn rule.
  // redesign.css 在 audit.css 之后加载，因此判定规则需要 #audit-root 选择器
  // 才能压过中性的 .au-btn 规则。
  assert.match(redesign, /#audit-root\s+\.au-btn-ok\s*\{[^}]*border-color:\s*var\(--qw-success/);
  assert.match(redesign, /#audit-root\s+\.au-btn-ok\s*\{[^}]*color:\s*var\(--qw-success/);
  assert.match(redesign, /#audit-root\s+\.au-btn-ok\s*\{[^}]*background:\s*color-mix\(/);
  assert.match(redesign, /#audit-root\s+\.au-btn-bad\s*\{[^}]*border-color:\s*color-mix\(/);
  assert.match(redesign, /#audit-root\s+\.au-btn-bad\s*\{[^}]*color:\s*var\(--qw-danger/);
});

test("invocation row actions stay quiet until hover, focus or selection", async () => {
  const redesign = await read("redesign.css");
  // The per-row delete/restore control remains in the DOM and focusable, but
  // only becomes visible on hover, keyboard focus, or selection.
  // 行内删除/恢复控件仍留在 DOM 中并可聚焦，但只在悬停、键盘聚焦或选中时显示。
  assert.match(redesign, /\.au-row-action\s*\{[^}]*opacity:\s*0/);
  assert.match(redesign, /\.au-row-action\s*\{[^}]*transition:\s*opacity/);
  assert.doesNotMatch(redesign, /\.au-row-action\s*\{[^}]*display:\s*none/);
  assert.match(redesign, /\.au-row:hover\s+\.au-row-action/);
  assert.match(redesign, /\.au-row:focus-within\s+\.au-row-action/);
  assert.match(redesign, /\.au-row-pick\.is-selected\s*\+\s*\.au-row-action\s*\{[^}]*opacity:\s*1/);
});

test("empty detail pane is centered and the bulk delete reads as subtle danger", async () => {
  const redesign = await read("redesign.css");
  // Empty detail: dashed placeholder with a centered hint.
  // 空详情：虚线占位框，提示居中。
  assert.match(redesign, /\.au-detail\.is-empty\s*\{[^}]*display:\s*grid/);
  assert.match(redesign, /\.au-detail\.is-empty\s*\{[^}]*place-items:\s*center/);
  assert.match(redesign, /\.au-detail\.is-empty\s*\{[^}]*min-height:\s*360px/);
  assert.match(redesign, /\.au-detail\.is-empty\s*\{[^}]*border-style:\s*dashed/);
  assert.match(redesign, /\.au-detail\.is-empty\s*\{[^}]*background:\s*transparent/);
  assert.match(redesign, /\.au-detail\.is-empty\s+\.au-empty\s*\{[^}]*max-width:\s*34ch/);
  assert.match(redesign, /\.au-detail\.is-empty\s+\.au-empty\s*\{[^}]*text-align:\s*center/);
  // Bulk delete keeps the neutral button shape and only gains a danger tint.
  // 批量删除保留中性按钮外形，仅在可用时带危险色。
  assert.match(redesign, /\.au-toolbar\s+\.au-btn\[data-au-inv-delete-shown\]:not\(:disabled\)\s*\{[^}]*color:\s*var\(--qw-danger/);
  assert.match(redesign, /\.au-toolbar\s+\.au-btn\[data-au-inv-delete-shown\]:not\(:disabled\)\s*\{[^}]*border-color:\s*color-mix\(/);
});

test("evaluation queue heading shows how many runs are waiting", async () => {
  const audit = await read("audit.js");
  // The queue heading carries its count, matching the other audit headings.
  // 待判定队列标题带上数量，与其他审计标题保持一致。
  assert.match(audit, /<h4>待判定队列\s*<small>\$\{num\(queue\.length\)\}<\/small><\/h4>/);
});
