import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

test("the desktop shell loads one semantic token layer and the command palette", async () => {
  const html = await read("index.html");
  const tokens = await read("tokens.css");
  const palette = await read("command-palette.css");
  const dark = await read("dark-theme.css");
  const slash = await read("slash-menu.css");
  assert.match(html, /href="\.\/tokens\.css"/);
  assert.match(html, /href="\.\/command-palette\.css"/);
  assert.match(html, /href="\.\/dark-theme\.css"/);
  assert.match(html, /href="\.\/slash-menu\.css"/);
  assert.match(tokens, /--qw-canvas:/);
  assert.match(tokens, /html\[data-theme="dark"\]/);
  assert.match(tokens, /html\[data-theme="system"\]/);
  assert.match(tokens, /prefers-reduced-motion: reduce/);
  assert.match(palette, /\.command-palette__dialog/);
  assert.match(palette, /\.command-palette__item\[aria-selected="true"\]/);
  assert.match(dark, /html\[data-theme="dark"\] \.composer/);
  assert.match(dark, /html\[data-theme="dark"\] \.settings-dialog/);
  assert.match(dark, /html\[data-theme="dark"\] \.workspace/);
  assert.match(slash, /\.slash-menu__item/);
  assert.match(slash, /\.composer-wrap\s*\{[^}]*position:\s*relative/);
  assert.match(slash, /\.slash-menu\s*\{[^}]*bottom:\s*calc\(100% \+ 6px\)/);
  assert.match(slash, /\.slash-menu\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(slash, /\.slash-menu\s*\{[^}]*max-height:/);
});

test("the shell exposes keyboard-first navigation and focus-contained dialogs", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  assert.match(html, /class="skip-link" href="#conversation"/);
  assert.match(html, /id="command-palette"/);
  assert.match(html, /id="command-palette-input"/);
  assert.match(html, /id="config-theme"/);
  assert.match(html, /id="slash-menu"/);
  assert.match(html, /aria-controls="slash-menu"/);
  assert.match(html, /aria-keyshortcuts="Meta\+N Control\+N"/);
  assert.doesNotMatch(html, /id="conversation" aria-live=/);
  assert.match(html, /id="settings-modal"[\s\S]*?role="dialog" aria-modal="true"/);
  assert.match(html, /id="schedule-modal"[\s\S]*?role="dialog" aria-modal="true"/);
  assert.match(app, /function applyTheme/);
  assert.match(app, /dataset\.themePreference/);
  assert.match(app, /function openCommandPalette/);
  assert.match(app, /function slashCommands/);
  assert.match(app, /function handleSlashKeydown/);
  assert.match(app, /function trapTabKey/);
  assert.match(app, /key === "k"/);
  assert.match(app, /key === "n"/);
  assert.match(app, /function setModalInert/);
  assert.match(app, /document\.addEventListener\("keydown", onKeydown, true\)/);
});

test("slash commands parse only a leading command token", () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("function slashQuery");
  const end = app.indexOf("function renderSlashMenu", start);
  assert.ok(start >= 0 && end > start, "slashQuery must exist");
  const slashQuery = runInNewContext(
    `${app.slice(start, end)};
     slashQuery`,
    {},
  ) as (value: string) => string | undefined;
  assert.equal(slashQuery("/dark"), "dark");
  assert.equal(slashQuery("/DARK"), "dark");
  assert.equal(slashQuery("/dark now"), undefined);
  assert.equal(slashQuery("hello"), undefined);
  assert.equal(slashQuery("/"), "");
});

test("slash menu Enter executes the highlighted command and Shift+Enter stays a newline", () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("function handleSlashKeydown");
  const end = app.indexOf('$("query")?.addEventListener("input"', start);
  assert.ok(start >= 0 && end > start, "handleSlashKeydown must exist");
  const calls: string[] = [];
  const handler = runInNewContext(
    `const state = { slashItems: [{ command: "/new" }], slashIndex: 0 };
     const $ = () => ({ value: "/" });
     const closeSlashMenu = () => { calls.push("close"); };
     const renderSlashMenu = () => { calls.push("render"); };
     const executeSlashCommand = (item) => { calls.push(item.command); };
     ${app.slice(start, end)};
     handleSlashKeydown`,
    { calls },
  ) as (event: Record<string, unknown>) => boolean;
  const enterEvent = {
    key: "Enter",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 13,
    preventDefault: () => { calls.push("prevent"); },
    stopPropagation: () => { calls.push("stop"); },
  };
  assert.equal(handler(enterEvent), true);
  assert.ok(calls.includes("prevent"));
  assert.ok(calls.includes("/new"));
  calls.length = 0;
  const shiftEnterEvent = { ...enterEvent, shiftKey: true, preventDefault: () => { calls.push("shift-prevent"); } };
  assert.equal(handler(shiftEnterEvent), false);
  assert.equal(calls.includes("shift-prevent"), false);
});

test("the live tool timeline keys rows by tool call id, not tool name", async () => {
  const app = await read("app.js");
  assert.match(app, /const key = payload\.toolCallId \|\|/);
  assert.doesNotMatch(app, /const key = `\$\{payload\.tool\}`/);
});

test("fenced diff blocks render as an explicit diff, not a generic pre", () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("function diffMarkup");
  const end = app.indexOf("function richText", start);
  assert.ok(start >= 0 && end > start, "diffMarkup must exist");
  const diffMarkup = runInNewContext(
    `const escape = (value) => String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[character]));
     ${app.slice(start, end)};
     diffMarkup`,
    {},
  ) as (code: string) => string;
  const markup = diffMarkup("@@ -1 +1 @@\n-old\n+new\n context");
  assert.match(markup, /md-diff__line--hunk/);
  assert.match(markup, /md-diff__line--removed/);
  assert.match(markup, /md-diff__line--added/);
  assert.match(markup, /md-diff__line--context/);
});

function readFileSyncForTest(): string {
  // The test runner is synchronous here; the other tests already exercise the
  // file system, and this keeps the VM extraction readable.
  // 这里保持同步读取；其他测试已经覆盖文件系统，这样 VM 提取更易读。
  return readFileSync(join(ui, "app.js"), "utf8");
}
