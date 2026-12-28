/**
 * Claude Code desktop parity contracts: the composer Context trigger/popover,
 * the grouped Workbench file list and the bilingual copy behind both.
 * Claude Code desktop 对齐契约：输入区上下文触发器/弹层、分组工作台文件列表及双语文案。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const root = process.cwd();
const read = (path: string) => readFile(join(root, path), "utf8");

test("the shell ships the context trigger and popover inside the composer", async () => {
  const html = await read("apps/desktop/ui/index.html");
  const form = html.slice(html.indexOf('<form class="composer"'), html.indexOf("</form>", html.indexOf('<form class="composer"')) + 7);
  assert.match(form, /id="context-trigger"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*aria-controls="context-popover"/);
  assert.match(form, /id="context-ring-fill"/);
  assert.match(form, /id="context-trigger-label"/);
  assert.match(form, /id="context-popover"[^>]*role="dialog"[^>]*aria-modal="false"[^>]*aria-labelledby="context-popover-title"[^>]*hidden/);
  assert.match(form, /id="context-popover-body"/);
  assert.match(form, /id="context-popover-title"[^>]*data-i18n="context-popover-title"/);
  assert.match(form, /id="context-popover-close"[^>]*data-i18n="context-popover-close"[^>]*data-i18n-attr="aria-label"/);
  assert.ok(form.indexOf('id="context-trigger"') < form.indexOf('id="context-popover"'), "trigger and popover must share the composer");
  // The Workbench drawer loses the redundant kicker so its header is one quiet line.
  // 工作台抽屉去掉多余的眉题，让头部只留一行安静的标题。
  const devHead = html.slice(html.indexOf('<aside class="workbench workbench-dev"'), html.indexOf('</header>', html.indexOf('<aside class="workbench workbench-dev"')) + 9);
  assert.match(devHead, /<h2>工作台<\/h2>/);
  assert.doesNotMatch(devHead, /workbench-kicker/);
});

test("context popover JS reads the ledger, categorizes parts and wires the compact action", async () => {
  const app = await read("apps/desktop/ui/app.js");
  assert.match(app, /api\(`\/api\/context\/ledger\?conversationId=\$\{encodeURIComponent\(conversationId\)\}`\)/);
  assert.match(app, /api\("\/api\/context\/compact"/);
  assert.match(app, /function contextSnapshot\(\)/);
  assert.match(app, /function renderContextPopover\(\)/);
  assert.match(app, /function setContextPopoverOpen/);
  assert.match(app, /event\.stopPropagation\(\);[\s\S]*?compactActiveConversation/);
  assert.match(app, /event\.key !== "Escape" \|\| !state\.contextPopoverOpen/);

  const formatStart = app.indexOf("function formatContextTokens");
  const formatEnd = app.indexOf("function contextFallbackWindow", formatStart);
  const categoriesStart = app.indexOf("function contextCategories");
  const categoriesEnd = app.indexOf("function renderContextTrigger", categoriesStart);
  assert.ok(formatStart > 0 && formatEnd > formatStart && categoriesStart > 0 && categoriesEnd > categoriesStart);
  const helpers = runInNewContext(
    `${app.slice(formatStart, formatEnd)}\n${app.slice(categoriesStart, categoriesEnd)}; ({ formatContextTokens, contextCategories })`,
    {},
  ) as {
    formatContextTokens: (value: number) => string;
    contextCategories: (snapshot: { parts: Map<string, number>; historySaved: number }) => Array<{ key: string; tokens: number }>;
  };
  assert.equal(helpers.formatContextTokens(999), "999");
  assert.equal(helpers.formatContextTokens(132_400), "132.4K");
  assert.equal(helpers.formatContextTokens(1_000_000), "1M");
  const parts = new Map<string, number>([
    ["charter", 2540],
    ["instructions", 381],
    ["briefing", 698],
    ["memory", 1333],
    ["skills", 286],
    ["history", 98_908],
    ["tools", 15_873],
    ["mcp-tools", 9524],
    ["user", 2857],
  ]);
  const rows = helpers.contextCategories({ parts, historySaved: 0 });
  assert.deepEqual([...rows.map((row) => row.key)], ["messages", "tools", "mcp", "system", "memory", "skills", "user"]);
  assert.equal(rows.find((row) => row.key === "system")?.tokens, 3619);
  assert.equal(rows.find((row) => row.key === "mcp")?.tokens, 9524);
  const compacted = helpers.contextCategories({ parts, historySaved: 50_000 });
  assert.equal(compacted.find((row) => row.key === "messages")?.tokens, 48_908);
});

test("workbench file rows are grouped by root, localized and split into basename + directory", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function renderWorkbenchFiles()");
  const end = app.indexOf("async function openWorkbenchFile", start);
  assert.ok(start > 0 && end > start, "renderWorkbenchFiles and its helpers must exist");
  class FakeElement {}
  const host = new FakeElement() as FakeElement & { innerHTML: string };
  host.innerHTML = "";
  const state = {
    workbenchFiles: [
      { path: "notes/todo.md", value: "/home/owner/notes/todo.md", root: "/home/owner", rootNote: "learned folder, 12 request(s)" },
      { path: "src/features/MentionPicker.ts", value: "src/features/MentionPicker.ts", root: "/workspace", rootNote: "workspace" },
      { path: "README.md", value: "README.md", root: "/workspace", rootNote: "workspace" },
    ],
  };
  const run = runInNewContext(
    `${app.slice(start, end)}; renderWorkbenchFiles`,
    {
      state,
      HTMLElement: FakeElement,
      $: (id: string) => (id === "workbench-file-list" ? host : null),
      t: (key: string) => (({
        "workbench-group-workspace": "当前工作区",
        "workbench-group-learned": "常用文件夹 · 已学习 {count} 次",
        "workbench-group-other": "其他位置",
      } as Record<string, string>)[key] ?? key),
      escape: (value: unknown) => String(value ?? "").replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`),
    },
  ) as () => void;
  run();
  assert.doesNotMatch(host.innerHTML, /learned folder/);
  assert.match(host.innerHTML, /当前工作区/);
  assert.match(host.innerHTML, /常用文件夹 · 已学习 12 次/);
  assert.ok(host.innerHTML.indexOf("当前工作区") < host.innerHTML.indexOf("常用文件夹 · 已学习 12 次"), "workspace group sorts before learned folders");
  assert.match(host.innerHTML, /data-workbench-path="src\/features\/MentionPicker\.ts"/);
  assert.match(host.innerHTML, /<b>MentionPicker\.ts<\/b>/);
  assert.match(host.innerHTML, /<small>src\/features\/<\/small>/);
  assert.match(host.innerHTML, /<b>README\.md<\/b><\/span>/);
  assert.match(host.innerHTML, /class="workbench-file-icon"/);
});

test("styles and bilingual strings cover the clarity pass and context popover", async () => {
  const [css, locale] = await Promise.all([read("apps/desktop/ui/redesign.css"), read("src/desktop/ui-locale.ts")]);
  assert.match(css, /--qw-sidebar: #fafafa;/);
  assert.match(css, /--qw-text: #191919;/);
  assert.match(css, /\.context-trigger \{ display: inline-flex;/);
  assert.match(css, /\.context-popover \{ position: absolute;/);
  assert.match(css, /\.workbench-group-label \{[^}]*color: var\(--qw-text-tertiary\)/);
  assert.match(css, /\.clone-card\.success \{[^}]*border: 0;/);
  assert.match(css, /html\[data-theme="dark"\] \.activity-card/);
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?\.context-trigger \{ min-width: 44px; height: 44px; \}/);
  for (const key of [
    "context-trigger-label",
    "context-popover-title",
    "context-popover-close",
    "context-row-messages",
    "context-row-mcp-tools",
    "context-row-free",
    "context-auto-compact",
    "context-compact-action",
    "context-compacted-notice",
    "context-empty",
    "workbench-group-workspace",
    "workbench-group-learned",
    "workbench-files-loading",
    "workbench-files-empty",
    "workbench-files-error",
  ]) {
    const occurrences = locale.split(`"${key}":`).length - 1;
    assert.ok(occurrences >= 2, `locale key ${key} must exist in both zh-CN and en tables`);
  }
});
