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
  assert.match(html, /id="mention-menu"/);
  assert.match(html, /aria-controls="slash-menu mention-menu"/);
  assert.match(html, /aria-keyshortcuts="Meta\+N Control\+N"/);
  assert.doesNotMatch(html, /id="conversation" aria-live=/);
  assert.match(html, /id="settings-modal"[\s\S]*?<section class="settings-dialog" role="region" aria-labelledby="settings-heading">/);
  assert.match(html, /id="schedule-modal"[\s\S]*?<section class="schedule-dialog" role="region" aria-labelledby="schedule-heading">/);
  assert.match(app, /function applyTheme/);
  assert.match(app, /dataset\.themePreference/);
  assert.match(app, /function openCommandPalette/);
  assert.match(app, /function slashCommands/);
  assert.match(app, /function handleSlashKeydown/);
  assert.match(app, /function trapTabKey/);
  assert.match(app, /key === "k"/);
  assert.match(app, /key === "n"/);
  assert.match(app, /key === ","/);
  assert.doesNotMatch(app, /openCommandPalette\("\?"\)/);
  assert.match(app, /function setModalInert/);
  assert.match(app, /document\.addEventListener\("keydown", onKeydown, true\)/);
});

test("the shell uses one icon registry for palette, slash and activity icons", () => {
  const app = readFileSyncForTest();
  const components = readFileSync(join(ui, "components.js"), "utf8");
  const start = app.indexOf("const icon =");
  const end = app.indexOf("const escape", start);
  assert.ok(start >= 0 && end > start, "icon must exist");
  const source = `${app.slice(start, end)}; icon`;
  const sharedIcon = runInNewContext(source, { ui: { icon: (name: string) => `shared:${name}` } }) as (name: string) => string;
  assert.equal(sharedIcon("plus"), "shared:plus");
  const fallback = runInNewContext(source, { ui: undefined }) as (name: string) => string;
  assert.match(fallback("plus"), /^<svg/);
  const names = new Set<string>();
  for (const match of app.matchAll(/(?:icon:\s*"|icon\(")([a-z0-9-]+)/g)) names.add(match[1]!);
  assert.ok(names.size >= 9, "expected distinct semantic icon names");
  for (const name of names) {
    assert.match(components, new RegExp(`\\b${name}:\\s*'`), `${name} must exist in CloneUI.icon`);
  }
});

test("the command palette keeps eight recent sessions but searches all sessions by id and title", () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("function commandPaletteCommands");
  const end = app.indexOf("function renderCommandPalette", start);
  assert.ok(start >= 0 && end > start, "command palette search helpers must exist");
  const sessions = Array.from({ length: 12 }, (_, index) => ({
    id: `conversation-${index}`,
    title: `对话 ${index}`,
    preview: "",
    kind: "conversation",
  }));
  const helpers = runInNewContext(
    `const state = { selectedId: "main-agent-conversation", dashboard: { sessions } };
     ${app.slice(start, end)};
     ({ commandPaletteCommands, filterCommandPaletteItems })`,
    { sessions, plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim() },
  ) as {
    commandPaletteCommands: (query?: string) => Array<{ id: string; label: string; detail: string; search?: string }>;
    filterCommandPaletteItems: (items: Array<{ id: string; label: string; detail: string; search?: string }>, query?: string) => Array<{ id: string }>;
  };
  const recentSessions = helpers.commandPaletteCommands("").filter((item) => item.id.startsWith("session-"));
  assert.equal(recentSessions.length, 8);
  const allForQuery = helpers.commandPaletteCommands("conversation-11");
  assert.ok(allForQuery.some((item) => item.id === "session-conversation-11"));
  const byId = helpers.filterCommandPaletteItems(allForQuery, "conversation-11");
  assert.equal(byId.length, 1);
  assert.equal(byId[0]?.id, "session-conversation-11");
  const byTitle = helpers.filterCommandPaletteItems(helpers.commandPaletteCommands("对话 11"), "对话 11");
  assert.equal(byTitle.length, 1);
  assert.equal(byTitle[0]?.id, "session-conversation-11");
});

test("theme changes sync the resolved preference and theme-color meta", () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("function applyTheme");
  const end = app.indexOf("function initTheme", start);
  assert.ok(start >= 0 && end > start, "applyTheme must exist");
  const dataset: Record<string, string> = {};
  const stored: Record<string, string> = {};
  const meta = {
    content: "",
    setAttribute(name: string, value: string) {
      if (name === "content") this.content = value;
    },
  };
  const select = { value: "system" };
  const state: Record<string, string> = {};
  const applyTheme = runInNewContext(
    `${app.slice(start, end)}; applyTheme`,
    {
      state,
      $: (id: string) => id === "config-theme" ? select : null,
      document: {
        documentElement: { dataset },
        querySelector: (selector: string) => selector.includes("theme-color") ? meta : null,
      },
      window: {
        matchMedia: () => ({ matches: true }),
        getComputedStyle: () => ({ getPropertyValue: () => " #151814 " }),
      },
      localStorage: { setItem: (key: string, value: string) => { stored[key] = value; } },
    },
  ) as (theme: string, options?: { persist?: boolean }) => void;
  applyTheme("system");
  assert.equal(dataset.theme, "dark");
  assert.equal(dataset.themePreference, "system");
  assert.equal(state.theme, "system");
  assert.equal(meta.content, "#151814");
  assert.equal(stored["clone-ai:theme"], "system");
});

test("owner-facing authority offers only Auto and full allow", () => {
  const app = readFileSyncForTest();
  assert.match(app, /const AUTHORITY_DEFAULT_LEVEL = "act_auto"/);
  const start = app.indexOf("const AUTHORITY_LEVELS");
  const end = app.indexOf("function renderAuthority", start);
  assert.ok(start >= 0 && end > start, "authority levels must exist");
  const helpers = runInNewContext(
    `${app.slice(start, end)};
     ({ AUTHORITY_LEVELS, AUTHORITY_LEGACY_LEVELS, authorityLevelOptions })`,
    {},
  ) as {
    AUTHORITY_LEVELS: Array<[string, string]>;
    AUTHORITY_LEGACY_LEVELS: Array<[string, string]>;
    authorityLevelOptions: (selected: string) => string;
  };
  const levels = Array.from(helpers.AUTHORITY_LEVELS).map(([value, label]) => `${value}:${label}`);
  assert.deepEqual(levels, ["act_auto:Auto", "allow_all:完全允许"]);
  const legacy = Array.from(helpers.AUTHORITY_LEGACY_LEVELS).map(([value]) => value);
  assert.ok(legacy.includes("act_with_approval"), "existing approval configs stay migratable");
  const regular = helpers.authorityLevelOptions("act_auto");
  assert.match(regular, /value="act_auto" selected/);
  assert.match(regular, /value="allow_all"/);
  assert.doesNotMatch(regular, /value="act_with_approval"/);
  const legacySelected = helpers.authorityLevelOptions("act_with_approval");
  assert.match(legacySelected, /value="act_with_approval" selected/);
  assert.equal((legacySelected.match(/<option /g) ?? []).length, 3);
  const html = readFileSync(join(ui, "index.html"), "utf8");
  assert.match(html, /Auto 下先请求确认；完全允许跳过确认/);
  assert.match(html, /默认 Auto/);
  assert.doesNotMatch(html, /默认「完全允许」/);
  assert.doesNotMatch(html, /默认都是「全部放行」/);
});

test("approval buttons bind the step id and keep the click body correlated", async () => {
  const app = readFileSyncForTest();
  assert.equal((app.match(/data-step-id=/g) ?? []).length >= 2, true, "both approval cards carry the step id");
  const start = app.indexOf("async function approve(");
  const end = app.indexOf("async function reject(", start);
  assert.ok(start >= 0 && end > start, "approve must exist");
  const calls: Array<{ path: string; options: { body?: string } }> = [];
  const buttons = [{ dataset: { stepId: "step-1" }, disabled: false }];
  const approve = runInNewContext(
    `${app.slice(start, end)}; approve`,
    {
      document: { querySelectorAll: () => buttons },
      CSS: { escape: (value: string) => value },
      encodeURIComponent,
      api: async (path: string, options: { body?: string }) => {
        calls.push({ path, options });
        return { status: "completed" };
      },
      refresh: async () => undefined,
      announce: () => undefined,
    },
  ) as (id: string) => Promise<void>;
  await approve("run-1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.path, "/api/runs/run-1/approve");
  assert.deepEqual(JSON.parse(calls[0]?.options.body ?? "{}"), { stepId: "step-1" });
  assert.equal(buttons[0]?.disabled, true);
});

test("streaming updates coalesce into animation frames without a tool timeline", async () => {
  const app = await read("app.js");
  assert.match(app, /replyFrame = requestAnimationFrame\(flushReplyFrame\)/);
  assert.match(app, /cancelReplyFrame\(\);/);
  assert.match(app, /pendingElapsed\?\.setAttribute\("aria-hidden", "true"\)/);
  assert.doesNotMatch(app, /const timelineNodes = new Map\(\)/);
  assert.doesNotMatch(app, /data-tool-timeline/);
  assert.doesNotMatch(app, /timeline\.innerHTML = \[\.\.\.timelineRows\.values\(\)\]/);
});

test("modal focus stays inside visible enabled controls and restores the opener", async () => {
  const app = await read("app.js");
  const html = readFileSync(join(ui, "index.html"), "utf8");
  assert.match(app, /state\.settingsReturnFocus = previous/);
  assert.match(app, /state\.schedulesReturnFocus = previous/);
  assert.match(app, /previous\.closest\("\[inert\]"\) === null/);
  assert.match(app, /if \(event\.defaultPrevented \|\| event\.key !== "Tab"\) return/);
  assert.match(html, /id="menu-open"[^>]*aria-controls="session-list" aria-expanded="false"/);
  const start = app.indexOf("function focusableElements");
  const end = app.indexOf('document.addEventListener("keydown", (event) => {', start);
  assert.ok(start >= 0 && end > start, "focus helpers must exist");
  const behavior = runInNewContext(
    `class HTMLElement {
       constructor(options = {}) {
         this.hidden = options.hidden === true;
         this.disabled = options.disabled === true;
         this.blocked = options.blocked === true;
         this.focused = false;
         this.attrs = {};
       }
       getAttribute(name) { return this.attrs[name] ?? null; }
       closest(selector) { return this.blocked && selector.includes("[hidden]") ? this : null; }
       contains(node) { return this.nodes?.includes(node) ?? false; }
       focus() { this.focused = true; document.activeElement = this; }
     }
     ${app.slice(start, end)}
     const first = new HTMLElement();
     const disabled = new HTMLElement({ disabled: true });
     const hidden = new HTMLElement({ blocked: true });
     const last = new HTMLElement();
     const root = new HTMLElement();
     root.nodes = [first, disabled, hidden, last];
     root.querySelectorAll = () => [first, disabled, hidden, last];
     const visible = focusableElements(root);
     document.activeElement = last;
     let prevented = false;
     const trapped = trapTabKey({ key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; } }, root);
     ({ count: visible.length, firstIsFirst: visible[0] === first, lastIsLast: visible[1] === last, trapped, prevented, activeIsFirst: document.activeElement === first })`,
    { document: { activeElement: null } },
  ) as { count: number; firstIsFirst: boolean; lastIsLast: boolean; trapped: boolean; prevented: boolean; activeIsFirst: boolean };
  assert.equal(behavior.count, 2);
  assert.equal(behavior.firstIsFirst, true);
  assert.equal(behavior.lastIsLast, true);
  assert.equal(behavior.trapped, true);
  assert.equal(behavior.prevented, true);
  assert.equal(behavior.activeIsFirst, true);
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

test("slash commands accept typed arguments and reject invalid arguments", () => {
  const app = readFileSyncForTest();
  const parseStart = app.indexOf("function parseSlashInput");
  const parseEnd = app.indexOf("function slashArgumentItems", parseStart);
  assert.ok(parseStart >= 0 && parseEnd > parseStart, "parseSlashInput must exist");
  const parseSlashInput = runInNewContext(`${app.slice(parseStart, parseEnd)}; parseSlashInput`, {}) as (value: string) => { token: string; args: string; hasArguments: boolean } | undefined;
  const model = parseSlashInput("/model gpt-5");
  assert.equal(model?.token, "model");
  assert.equal(model?.args, "gpt-5");
  assert.equal(model?.hasArguments, true);
  const search = parseSlashInput("/search foo bar");
  assert.equal(search?.args, "foo bar");
  assert.equal(parseSlashInput("/Users/qihoo/file")?.token, "users/qihoo/file");
  assert.equal(parseSlashInput("/one\n/two"), undefined);
  assert.equal(parseSlashInput("hello"), undefined);

  const commandsStart = app.indexOf("function slashCommands");
  const commandsEnd = app.indexOf("function slashQuery", commandsStart);
  const commands = runInNewContext(`${app.slice(commandsStart, commandsEnd)}; slashCommands()`, {}) as Array<{ command: string; argument?: unknown }>;
  for (const command of ["/theme", "/model", "/effort", "/search"]) {
    assert.ok(Array.from(commands).some((item) => item.command === command && item.argument !== undefined), `${command} declares arguments`);
  }

  const argStart = app.indexOf("function slashArgumentItems");
  const argEnd = app.indexOf("function slashCommandItem", argStart);
  const slashArgumentItems = runInNewContext(`${app.slice(argStart, argEnd)}; slashArgumentItems`, {}) as (
    command: { command: string; icon: string; detail: string; argument: { options: () => Array<{ value: string; label: string; detail?: string; match?: string }>; apply: (value: string) => void } },
    args: string,
  ) => { items: Array<{ badge: string; run: () => void }>; error: string };
  const picked: string[] = [];
  const themeCommand = {
    command: "/theme",
    icon: "spark",
    detail: "theme",
    argument: {
      options: () => [
        { value: "dark", label: "暗色", match: "dark" },
        { value: "light", label: "亮色", match: "light" },
      ],
      apply: (value: string) => { picked.push(value); },
    },
  };
  const filtered = slashArgumentItems(themeCommand, "dar");
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0]?.badge, "/theme dark");
  filtered.items[0]?.run();
  assert.deepEqual(picked, ["dark"]);
  assert.match(slashArgumentItems(themeCommand, "purple").error, /没有匹配/);
  assert.match(app, /不接受参数/);
  assert.match(app, /state\.slashError = error/);
});

test("@ mentions detect token boundaries and insert a workspace path", () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("function mentionQueryAt");
  const end = app.indexOf("function renderMentionMenu", start);
  assert.ok(start >= 0 && end > start, "mention helpers must exist");
  const helpers = runInNewContext(
    `${app.slice(start, end)}; ({ mentionQueryAt, insertMention })`,
    {},
  ) as {
    mentionQueryAt: (value: string, caret?: number) => { query: string; start: number } | undefined;
    insertMention: (value: string, caret: number, path: string) => { value: string; caret: number } | undefined;
  };
  const prefixed = helpers.mentionQueryAt("请查看 @src/app", "请查看 @src/app".length);
  assert.equal(prefixed?.query, "src/app");
  assert.equal(prefixed?.start, 4);
  assert.equal(helpers.mentionQueryAt("email@example.com", "email@example.com".length), undefined);
  assert.equal(helpers.mentionQueryAt("https://x/@y", "https://x/@y".length), undefined);
  assert.equal(helpers.mentionQueryAt("hello @a @b", "hello @a @b".length)?.query, "b");
  assert.equal(helpers.mentionQueryAt("plain text", "plain text".length), undefined);
  const inserted = helpers.insertMention("hello @sr", "hello @sr".length, "src/app.ts");
  assert.equal(inserted?.value, "hello @src/app.ts ");
  assert.equal(inserted?.caret, "hello @src/app.ts ".length);
});

test("@ mention selection attaches a bounded snapshot and respects attachment budgets", async () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("async function attachMentionSnapshot");
  const end = app.indexOf("function renderMentionMenu", start);
  assert.ok(start >= 0 && end > start, "attachMentionSnapshot must exist");
  assert.match(app, /input\.focus\(\);\s*void attachMentionSnapshot\(item\);/);
  const requests: string[] = [];
  const responses: Array<Promise<Record<string, unknown>> | Record<string, unknown>> = [];
  const notices: Array<{ message: string; error: boolean }> = [];
  const prefetched: Array<Record<string, unknown>> = [];
  const counters = { renders: 0 };
  const state = { mentionSnapshots: new Set<string>(), attachments: [] as Array<Record<string, unknown>> };
  const attach = runInNewContext(
    `const MAX_ATTACHMENTS = 20;
     const MAX_TOTAL_DOCUMENT_CHARS = 100000;
     const t = (key) => key;
     const announce = (message, error = false) => notices.push({ message, error });
     const api = async (path) => { requests.push(path); return responses.shift(); };
     const prefetchAttachmentPayload = (item) => prefetched.push(item);
     const renderAttachments = () => { counters.renders += 1; };
     const attachmentDocumentCharacters = () => state.attachments.reduce((total, item) => total + (item.kind === "document" ? item.text.length : 0), 0);
     ${app.slice(start, end)};
     attachMentionSnapshot`,
    { state, requests, responses, notices, prefetched, counters },
  ) as (item: Record<string, unknown>) => Promise<void>;

  responses.push({ name: "app.ts", mimeType: "text/plain", text: "export const app = 1;", bytes: 22, truncated: false });
  await attach({ path: "src/app.ts", value: "src/app.ts", root: "/ws" });
  assert.equal(requests[0], "/api/mentions/snapshot?root=%2Fws&path=src%2Fapp.ts");
  assert.equal(state.attachments.length, 1);
  assert.deepEqual(
    { kind: state.attachments[0]?.kind, name: state.attachments[0]?.name, size: state.attachments[0]?.size, fromMention: state.attachments[0]?.fromMention },
    { kind: "document", name: "app.ts", size: 22, fromMention: "src/app.ts" },
  );
  assert.equal(counters.renders, 1);
  assert.equal(prefetched.length, 1);
  assert.equal(notices.at(-1)?.message, "mention-attached");

  await attach({ path: "src/app.ts", value: "src/app.ts", root: "/ws" });
  assert.equal(requests.length, 1);
  assert.equal(notices.at(-1)?.message, "mention-duplicate");

  state.attachments.length = 0;
  responses.push({ name: "long.md", mimeType: "text/markdown", text: "b".repeat(10), bytes: 10, truncated: true });
  await attach({ path: "long.md", value: "long.md", root: "/ws" });
  assert.equal(notices.at(-1)?.message, "mention-attached-truncated");

  state.attachments.length = 0;
  for (let index = 0; index < 20; index += 1) state.attachments.push({ kind: "image" });
  await attach({ path: "other.ts", value: "other.ts", root: "/ws" });
  assert.equal(requests.length, 2);
  assert.equal(notices.at(-1)?.message, "mention-budget");
  assert.equal(notices.at(-1)?.error, true);

  state.attachments.length = 0;
  responses.push(Promise.reject(new Error("refused")));
  await attach({ path: "denied.txt", value: "denied.txt", root: "/ws" });
  assert.equal(notices.at(-1)?.message, "mention-snapshot-failed");
  assert.equal(notices.at(-1)?.error, true);
  assert.equal(state.mentionSnapshots.size, 0);

  state.attachments.length = 0;
  const rendersBeforeHelperFailure = counters.renders;
  const prefetchedBeforeHelperFailure = prefetched.length;
  const helperError = Object.assign(
    new Error("scanned.pdf: OCR needs the desktop app's document tool; open Clone AI and retry."),
    { code: "document-helper-unavailable" },
  );
  responses.push(Promise.reject(helperError));
  await attach({ path: "scanned.pdf", value: "scanned.pdf", root: "/ws" });
  assert.equal(notices.at(-1)?.message, "mention-document-helper-unavailable");
  assert.equal(notices.at(-1)?.error, true);
  assert.equal(state.attachments.length, 0);
  assert.equal(counters.renders, rendersBeforeHelperFailure);
  assert.equal(prefetched.length, prefetchedBeforeHelperFailure);
  assert.equal(state.mentionSnapshots.size, 0);

  responses.push(Promise.reject(new Error("sample.doc: Legacy .doc needs the desktop app's document tool; open Clone AI and retry.")));
  await attach({ path: "sample.doc", value: "sample.doc", root: "/ws" });
  assert.equal(notices.at(-1)?.message, "mention-document-helper-unavailable");
  assert.equal(notices.at(-1)?.error, true);
  assert.equal(state.attachments.length, 0);
  assert.equal(state.mentionSnapshots.size, 0);
});

test("the desktop API client keeps the structured error code and status", async () => {
  const app = readFileSyncForTest();
  const start = app.indexOf("const api = async");
  const end = app.indexOf("const SIDEBAR_MIN", start);
  assert.ok(start >= 0 && end > start, "api client must exist");
  const apiWithStructuredError = runInNewContext(
    `${app.slice(start, end)}; api`,
    {
      Headers,
      window: {},
      t: (key: string) => key,
      fetch: async () => ({
        ok: false,
        status: 415,
        json: async () => ({
          error: "scanned.pdf: OCR needs the desktop app's document tool; open Clone AI and retry.",
          code: "document-helper-unavailable",
        }),
      }),
    },
  ) as (path: string) => Promise<unknown>;
  await assert.rejects(apiWithStructuredError("/api/mentions/snapshot"), (error: unknown) => {
    const failure = error as { message?: string; code?: string; status?: number };
    assert.equal(failure.code, "document-helper-unavailable");
    assert.equal(failure.status, 415);
    assert.match(failure.message ?? "", /desktop app's document tool/);
    return true;
  });
});

test("the workbench switches outcome-first tabs and has no diff tab", () => {
  const app = readFileSyncForTest();
  const html = readFileSync(join(ui, "index.html"), "utf8");
  assert.match(html, /id="workbench-dev"/);
  assert.match(html, /id="workbench-dev-toggle"[^>]*aria-controls="workbench-dev"[^>]*aria-expanded="false"/);
  assert.match(html, /data-workbench-dev-tab="files"/);
  assert.match(html, /data-workbench-dev-tab="trace"/);
  assert.match(html, /data-workbench-dev-tab="commands"/);
  // The workbench shows outcomes, never a diff manager.
  // 工作台只展示最终效果，不再是差异管理器。
  assert.doesNotMatch(html, /workbench-tab-changes|workbench-panel-changes|id="workbench-changes"/);
  assert.doesNotMatch(app, /renderWorkbenchChanges|loadWorkbenchChanges|renderWorkbenchRunDiff|recordedChangeMarkup|fileChangeCards|data-change-action/);
  const start = app.indexOf("function selectWorkbenchTab");
  const end = app.indexOf("async function loadWorkbenchFiles", start);
  assert.ok(start >= 0 && end > start, "selectWorkbenchTab must exist");
  const loaded: string[] = [];
  const state: { workbenchTab?: string; workbenchFilesLoaded?: boolean } = { workbenchFilesLoaded: true };
  const buttons = ["files", "trace", "commands"].map((name) => ({
    dataset: { workbenchDevTab: name },
    attributes: {} as Record<string, string>,
    setAttribute(key: string, value: string) { this.attributes[key] = value; },
  }));
  const panels = ["files", "trace", "commands"].map((name) => ({ dataset: { workbenchDevPanel: name }, hidden: name !== "files" }));
  const selectTab = runInNewContext(
    `const state = stateRef;
     const $ = () => ({ querySelectorAll(selector) { return selector === "[data-workbench-dev-tab]" ? buttons : panels; } });
     const loadWorkbenchFiles = async () => { loaded.push("files"); };
     const loadWorkbenchTrace = async () => { loaded.push("trace"); };
     const loadWorkbenchCommands = async () => { loaded.push("commands"); };
     ${app.slice(start, end)};
     selectWorkbenchTab`,
    { stateRef: state, buttons, panels, loaded },
  ) as (tab: string) => void;
  selectTab("trace");
  assert.equal(state.workbenchTab, "trace");
  assert.deepEqual(buttons.map((button) => button.attributes["aria-selected"]), ["false", "true", "false"]);
  assert.deepEqual(buttons.map((button) => button.attributes.tabindex), ["-1", "0", "-1"]);
  assert.deepEqual(panels.map((panel) => panel.hidden), [true, false, true]);
  assert.deepEqual(loaded, ["trace"]);
  selectTab("commands");
  assert.equal(state.workbenchTab, "commands");
  assert.deepEqual(buttons.map((button) => button.attributes["aria-selected"]), ["false", "false", "true"]);
  assert.deepEqual(buttons.map((button) => button.attributes.tabindex), ["-1", "-1", "0"]);
  assert.deepEqual(panels.map((panel) => panel.hidden), [true, true, false]);
  assert.deepEqual(loaded, ["trace", "commands"]);
  state.workbenchFilesLoaded = false;
  selectTab("changes");
  assert.equal(state.workbenchTab, "files");
  assert.deepEqual(loaded, ["trace", "commands", "files"]);
});

test("the workbench commands tab renders the allowlist read-only and escapes values", () => {
  const app = readFileSyncForTest();
  const html = readFileSync(join(ui, "index.html"), "utf8");
  assert.match(html, /id="workbench-tab-commands"[^>]*data-workbench-dev-tab="commands"[^>]*aria-controls="workbench-panel-commands"/);
  assert.match(html, /id="workbench-panel-commands"[^>]*role="tabpanel"[^>]*aria-labelledby="workbench-tab-commands"/);
  assert.match(html, /id="workbench-commands-refresh"/);
  assert.match(app, /async function loadWorkbenchCommands/);
  assert.match(app, /if \(next === "commands"\) void loadWorkbenchCommands\(\);/);
  assert.match(app, /\$\("workbench-commands-refresh"\)\?\.addEventListener\("click", \(\) => \{ void loadWorkbenchCommands\(\); \}\);/);
  assert.match(app, /\$\("workbench-commands"\)\?\.addEventListener\("click"/);
  const start = app.indexOf("function renderWorkbenchCommands");
  const end = app.indexOf("async function loadWorkbenchTrace", start);
  assert.ok(start >= 0 && end > start, "renderWorkbenchCommands must exist");
  const rendered = runInNewContext(
    `class HTMLElement {}
     const host = new HTMLElement();
     host.innerHTML = "";
     const meta = new HTMLElement();
     meta.textContent = "";
     const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
     const $ = (id) => id === "workbench-commands" ? host : meta;
     const formatWorkbenchTime = (value) => value === "2026-12-01T00:00:00.000Z" ? "12月1日 08:00" : "—";
     ${app.slice(start, end)};
     ({ render: renderWorkbenchCommands, host, meta })`,
    {},
  ) as { render: (result: Record<string, unknown> | undefined) => void; host: { innerHTML: string }; meta: { textContent: string } };
  rendered.render({
    available: true,
    reason: "",
    commands: [{ name: "test<i>", command: "npm run test && echo <script>alert(1)</script>", cwd: "/ws" }],
    recent: [{
      runId: "run-1",
      tool: "run_command",
      summary: "{\"name\":\"<b>test</b>\"}",
      status: "completed",
      at: "2026-12-01T00:00:00.000Z",
      durationMs: 42,
    }],
  });
  assert.match(rendered.host.innerHTML, /test&lt;i&gt;/);
  assert.doesNotMatch(rendered.host.innerHTML, /<script>/);
  assert.match(rendered.host.innerHTML, /&lt;script&gt;/);
  assert.match(rendered.host.innerHTML, /npm run test/);
  assert.match(rendered.host.innerHTML, /aria-label="复制命令 test&lt;i&gt;"/);
  assert.match(rendered.host.innerHTML, /最近命令活动（1）/);
  assert.match(rendered.host.innerHTML, /42 ms/);
  assert.match(rendered.host.innerHTML, /12月1日 08:00/);
  assert.doesNotMatch(rendered.host.innerHTML, /2026-12-01T00:00:00\.000Z/);
  assert.match(rendered.meta.textContent, /命令白名单（1）/);

  rendered.render({ available: true, reason: "", commands: [], recent: [] });
  assert.match(rendered.host.innerHTML, /命令白名单为空/);
  assert.match(rendered.host.innerHTML, /还没有记录到命令或测试工具调用/);
  assert.match(rendered.meta.textContent, /命令白名单（0）/);

  rendered.render({ available: false, reason: "缺少 <白名单>", commands: [], recent: [] });
  assert.match(rendered.host.innerHTML, /缺少 &lt;白名单&gt;/);
  assert.doesNotMatch(rendered.host.innerHTML, /命令白名单为空/);
  assert.match(rendered.host.innerHTML, /还没有记录到命令或测试工具调用/);

  rendered.render(undefined);
  assert.match(rendered.host.innerHTML, /当前没有可读取的命令白名单/);
});

test("a background gateway refresh restores focus after re-rendering the agent page", () => {
  const app = readFileSyncForTest();
  assert.match(app, /const previousFocus = document\.activeElement instanceof HTMLElement && host\.contains\(document\.activeElement\)/);
  assert.match(app, /if \(next instanceof HTMLElement && \(document\.activeElement === document\.body \|\| document\.activeElement === null\)\) next\.focus\(\)/);
});

test("a run trace shows final outcomes and folds raw process without diff echoes", () => {
  const app = readFileSyncForTest();
  const html = readFileSync(join(ui, "index.html"), "utf8");
  assert.match(html, /id="workbench-trace-outcome"/);
  assert.match(html, /<details class="workbench-process" id="workbench-trace-process">/);
  assert.match(html, /id="workbench-trace-process"[\s\S]*?执行过程[\s\S]*?id="workbench-trace-items"/);
  assert.doesNotMatch(html, /workbench-trace-diff|本次运行的改动/);
  const start = app.indexOf("const HIDDEN_WORKBENCH_TRACE_TYPES");
  const end = app.indexOf("async function openWorkbenchTrace", start);
  assert.ok(start >= 0 && end > start, "outcome-first trace helpers must exist");
  class FakeElement {}
  const vm = runInNewContext(
    `const outcomeHost = new HTMLElement();
     const itemsHost = new HTMLElement();
     const countHost = new HTMLElement();
     const labelHost = new HTMLElement();
     outcomeHost.innerHTML = "";
     itemsHost.innerHTML = "";
     const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
     const zh = {
       "workbench-outcome-heading": "最终效果",
       "workbench-outcome-count": "{count} 项",
       "workbench-outcome-kind-code": "源码",
       "workbench-outcome-action-video": "播放视频",
       "workbench-outcome-action-page": "本地预览",
       "workbench-outcome-action-image": "查看图片",
       "workbench-outcome-action-text": "查看文本",
       "workbench-outcome-action-code": "本地打开",
       "workbench-outcome-action-open": "打开",
       "workbench-outcome-copy": "复制链接",
       "workbench-outcome-open-workspace": "打开本地工作区",
       "workbench-outcome-empty": "这次运行没有可预览的成果。",
       "workbench-outcome-empty-failed": "这次运行没有产出成果。",
       "workbench-outcome-empty-hint": "如果是代码修改，可直接打开本地工作区调试。",
       "outcome-kind-video": "演示视频",
       "outcome-kind-page": "网页",
       "outcome-kind-image": "图片",
       "outcome-kind-document": "文档",
       "outcome-kind-data": "数据",
       "outcome-kind-archive": "压缩包",
       "outcome-kind-other": "成果",
       "workbench-process-title": "执行过程",
       "workbench-process-count": "{count} 步",
       "workbench-process-empty": "没有可显示的过程记录。",
       "workbench-process-step": "步骤",
     };
     const t = (key) => zh[key] ?? key;
     const formatWorkbenchTime = (value) => value === "2026-12-01T00:00:00.000Z" ? "12月1日 08:00" : "";
     const $ = (id) => id === "workbench-trace-outcome" ? outcomeHost
       : id === "workbench-trace-items" ? itemsHost
         : id === "workbench-trace-count" ? countHost
           : id === "workbench-trace-process-label" ? labelHost
             : null;
     ${app.slice(start, end)};
     ({ workbenchOutcomeKind, workbenchTraceSteps, renderWorkbenchTraceOutcome, renderWorkbenchTraceSteps, outcomeHost, itemsHost, countHost, labelHost })`,
    { HTMLElement: FakeElement },
  ) as {
    workbenchOutcomeKind: (item: Record<string, unknown>) => string;
    workbenchTraceSteps: (trace: Array<Record<string, unknown>>) => Array<{ label: string; detail: string; at: string }>;
    renderWorkbenchTraceOutcome: (items: Array<Record<string, unknown>>, run: Record<string, unknown>) => void;
    renderWorkbenchTraceSteps: (steps: Array<Record<string, unknown>>, trace: Array<Record<string, unknown>>) => void;
    outcomeHost: { innerHTML: string };
    itemsHost: { innerHTML: string };
    countHost: { textContent: string };
    labelHost: { textContent: string };
  };
  assert.equal(vm.workbenchOutcomeKind({ kind: "code", path: "out/demo.html" }), "page");
  assert.equal(vm.workbenchOutcomeKind({ kind: "code", path: "src/app.ts" }), "code");

  vm.renderWorkbenchTraceOutcome([
    { id: "code-1", kind: "code", path: "src/app.ts", title: "app.ts", exists: true },
    { id: "data-1", kind: "data", path: "out/report.md", title: "报告", exists: true },
    { id: "page-1", kind: "code", path: "out/demo.html", title: "最终页面", exists: true },
    { id: "video-1", kind: "video", path: "out/final.mp4", title: "<成片>", exists: true },
    { id: "gone-1", kind: "video", path: "out/gone.mp4", title: "已删除", exists: false },
  ], { status: "completed" });
  const outcome = vm.outcomeHost.innerHTML;
  assert.match(outcome, /class="workbench-outcome-head"><b>最终效果<\/b><span>4 项<\/span>/);
  assert.doesNotMatch(outcome, /查看差异|撤销|本次运行的改动|diff-|data-change-action/);
  assert.match(outcome, /data-outcome-kind="video"[\s\S]*?演示视频[\s\S]*?&lt;成片&gt;[\s\S]*?out\/final\.mp4[\s\S]*?data-outcome-copy="video-1">复制链接[\s\S]*?data-outcome-open="video-1">播放视频/);
  assert.match(outcome, /<b title="&lt;成片&gt;">final\.mp4<\/b>/);
  assert.match(outcome, /data-outcome-kind="page"[\s\S]*?网页[\s\S]*?data-outcome-open="page-1">本地预览/);
  assert.match(outcome, /data-outcome-kind="data"[\s\S]*?数据[\s\S]*?data-outcome-open="data-1">查看文本/);
  assert.match(outcome, /data-outcome-kind="code"[\s\S]*?源码[\s\S]*?data-outcome-reveal="code-1">本地打开/);
  assert.doesNotMatch(outcome, /gone-1|已删除/);
  assert.ok(outcome.indexOf('data-outcome-id="video-1"') < outcome.indexOf('data-outcome-id="page-1"'));
  assert.ok(outcome.indexOf('data-outcome-id="page-1"') < outcome.indexOf('data-outcome-id="data-1"'));
  assert.ok(outcome.indexOf('data-outcome-id="data-1"') < outcome.indexOf('data-outcome-id="code-1"'));
  assert.match(outcome, /data-open-local-workspace>打开本地工作区/);

  vm.renderWorkbenchTraceOutcome([], { status: "failed" });
  assert.match(vm.outcomeHost.innerHTML, /这次运行没有产出成果/);
  assert.match(vm.outcomeHost.innerHTML, /如果是代码修改，可直接打开本地工作区调试/);
  assert.match(vm.outcomeHost.innerHTML, /data-open-local-workspace/);

  const longDetail = `运行 ${Array.from({ length: 60 }, (_, index) => `步骤${index + 1}`).join(" ")}`;
  const trace = [
    { type: "trigger.received", label: "收到触发", detail: "Fix composer dictation text loss: raw prompt echo", at: "2026-12-01T00:00:00.000Z" },
    { type: "task.created", label: "创建任务", detail: "raw objective echo", at: "2026-12-01T00:00:00.000Z" },
    { type: "run.created", label: "创建运行", detail: "run-1", at: "2026-12-01T00:00:00.000Z" },
    { type: "main_agent.prompt_snapshot", label: "提示词快照", detail: "deepseek model prompt", at: "2026-12-01T00:00:00.000Z" },
    { type: "main_agent.turn_started", label: "主 Agent 回合开始", detail: "Fix composer dictation text loss", at: "2026-12-01T00:00:00.000Z" },
    { type: "agent.message_delta", label: "Agent 输出文字", detail: "我先看一下", at: "2026-12-01T00:00:00.000Z" },
    { type: "agent.tool_started", label: "Agent 调用工具", detail: "run_shell", at: "2026-12-01T00:00:00.000Z" },
    { type: "agent.tool_completed", label: "Agent 结束工具", detail: "run_shell", at: "2026-12-01T00:00:00.000Z" },
    { type: "usage.recorded", label: "记录用量", detail: "1200 tokens", at: "2026-12-01T00:00:00.000Z" },
    { type: "main_agent.turn_completed", label: "主 Agent 回合结束", detail: "completed", at: "2026-12-01T00:00:00.000Z" },
    { type: "plan.created", label: "创建执行计划", detail: "2 个步骤：修改 → 验证", at: "2026-12-01T00:00:00.000Z" },
    { type: "execution.started", label: "开始执行", detail: longDetail, at: "2026-12-01T00:00:00.000Z" },
    { type: "evidence.recorded", label: "记录证据", detail: "video · out/final.mp4", at: "2026-12-01T00:00:00.000Z" },
  ];
  const steps = vm.workbenchTraceSteps(trace);
  assert.deepEqual(steps.map((step) => step.label), ["创建执行计划", "开始执行", "记录证据"]);
  assert.equal(steps[1]?.detail.length, 160);
  assert.equal(steps[1]?.detail.includes("  "), false);
  vm.renderWorkbenchTraceSteps(steps, trace);
  assert.equal(vm.labelHost.textContent, "执行过程");
  assert.equal(vm.countHost.textContent, "3 步");
  assert.match(vm.itemsHost.innerHTML, /创建执行计划/);
  assert.match(vm.itemsHost.innerHTML, /记录证据/);
  assert.match(vm.itemsHost.innerHTML, /12月1日 08:00/);
  assert.doesNotMatch(vm.itemsHost.innerHTML, /Fix composer dictation|raw prompt echo|deepseek model prompt|触发|创建任务|调用工具|记录用量/);

  const openStart = app.indexOf("async function openWorkbenchTrace");
  const openEnd = app.indexOf("async function openLocalWorkspace", openStart);
  assert.ok(openStart >= 0 && openEnd > openStart, "openWorkbenchTrace must exist");
  const openSource = app.slice(openStart, openEnd);
  assert.match(openSource, /process\.open = false/);
  assert.match(openSource, /api\(`\/api\/runs\/\$\{encodeURIComponent\(run\.runId\)\}\/trace`\)/);
  assert.match(openSource, /renderWorkbenchTraceOutcome\(forRun, selection\)/);
  assert.match(openSource, /renderWorkbenchTraceSteps\(workbenchTraceSteps\(trace\), trace\)/);
  assert.doesNotMatch(openSource, /\/diff|reject-changes|undo|redo/);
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

test("the conversation no longer keeps a live tool timeline keyed by tool call id", async () => {
  const app = await read("app.js");
  assert.doesNotMatch(app, /payload\.toolCallId/);
  assert.doesNotMatch(app, /data-tool-timeline/);
  assert.doesNotMatch(app, /tool-timeline-summary/);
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

test("the shell loads the neutral redesign stylesheet last and companion serves it without a token", async () => {
  const html = await read("index.html");
  const links = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="\.\/([^"]+)"/g)].map((match) => match[1]);
  assert.equal(links.at(-2), "redesign.css", "redesign.css must come just before markdown.css");
  assert.equal(links.at(-1), "markdown.css", "markdown.css must be the last stylesheet so markdown typography wins");
  const auth = await readFile(join(process.cwd(), "src", "companion-auth.ts"), "utf8");
  assert.match(auth, /pathname === "\/redesign\.css"/);
  assert.match(auth, /pathname === "\/markdown\.css"/);
  const server = await readFile(join(process.cwd(), "src", "companion-server.ts"), "utf8");
  assert.match(server, /url\.pathname === "\/redesign\.css"/);
  assert.match(server, /url\.pathname === "\/markdown\.css"/);
});
