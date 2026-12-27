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
