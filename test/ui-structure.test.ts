/**
 * Structural checks for the desktop UI that do not need a browser.
 *
 * Every "weird" UI bug so far had the same shape: the script addressed an id
 * that did not exist, or a stylesheet referenced a file the server did not
 * serve, and the failure was silent. These checks make that shape fail loudly.
 *
 * 不需要浏览器的桌面界面结构检查。
 *
 * 到目前为止每个"莫名其妙"的界面问题都是同一形状：脚本引用了不存在的 id，或样式表引用了
 * 服务器没提供的文件，而失败是静默的。这些检查让这种形状直接报错。
 */
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

/** Ids created at runtime by the view modules themselves. 由视图模块在运行时自行创建的 id。 */
const RUNTIME_IDS = new Set(["memory-root", "probe-panel", "probe"]);

test("a new memory defaults to fact instead of preference", async () => {
  const html = await read("index.html");
  const start = html.indexOf('id="library-new-type"');
  assert.ok(start >= 0, "the new-memory type select must exist");
  const select = html.slice(start, html.indexOf("</select>", start));
  assert.match(select, /<option value="fact"[^>]*selected/);
  assert.doesNotMatch(select, /<option value="preference"[^>]*selected/);
});

test("the worker list says the external role has no switch and computes its badge", async () => {
  const app = await read("app.js");
  const locale = await readFile(join(process.cwd(), "src", "desktop", "ui-locale.ts"), "utf8");
  // The badge is derived from the four profiles, not a hardcoded claim, and the
  // page explains why an external role cannot be enabled.
  // 徽章由四个 profile 推导，而不是写死的声明；页面说明外部角色为什么无法启用。
  assert.match(app, /settings\.agents\.every\(\(agent\) => agent\.enabled\)/);
  assert.match(app, /workers-some-disabled/);
  assert.match(app, /workers-external-note/);
  assert.match(locale, /workers-external-note/);
  assert.match(locale, /workers-some-disabled/);
});

test("the audit renders tool inputs as readable fields with raw JSON behind a toggle", async () => {
  const html = await read("index.html");
  const audit = await read("audit.js");
  const css = await read("audit.css");
  assert.match(html, /src="\.\/tool-format\.js"/);
  assert.match(audit, /window\.CloneToolFormat\?\.toolInputMarkup/);
  assert.match(audit, /toolInput\(call\.name, call\.inputSummary\)/);
  assert.match(audit, /toolInput\(call\.tool, call\.inputSummary\)/);
  assert.match(css, /\.au-tool-fields\s*\{/);
});

test("the run list scans as compact records instead of wrapped prose", async () => {
  const audit = await read("audit.js");
  const css = await read("audit.css");
  assert.match(audit, /class="au-run-item/);
  assert.match(audit, /class="au-run-title"/);
  assert.match(audit, /class="au-run-reason"/);
  assert.match(audit, /class="au-run-foot"/);
  assert.match(css, /\.au-run-title\s*\{[^}]*-webkit-line-clamp:\s*2/s);
  assert.match(css, /\.au-run-reason\s*\{[^}]*-webkit-line-clamp:\s*2/s);
  assert.match(css, /\.au-run-foot\s*\{[^}]*flex-wrap:\s*wrap/s);
});

test("the UI uses the macOS system typeface with a four-step weight scale", async () => {
  const css = (await read("style.css")) + (await read("components.css")) + (await read("audit.css")) + (await read("memory.css"));
  // Avenir's geometric Latin next to PingFang was the odd texture; the system
  // stack is what the OS and Claude Code desktop use.
  // Avenir 的几何拉丁与 PingFang 并排正是那种"怪"的质感；系统字体栈才是 OS 与
  // Claude Code desktop 使用的。
  assert.doesNotMatch(css, /Avenir Next|Inter,/);
  assert.match(css, /--font-ui: -apple-system, BlinkMacSystemFont, "SF Pro Text"/);
  const weights = [...css.matchAll(/font-weight:\s*(\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual([...new Set(weights)].sort((left, right) => left - right), [400, 500, 600, 700]);
  // Chinese display type must not be tracked tighter than the Latin headings.
  // 中文展示文字的字距不得比拉丁标题更紧。
  const tracking = [...css.matchAll(/letter-spacing:\s*(-\.[0-9]+)em/g)].map((match) => Number(match[1]));
  assert.ok(tracking.every((value) => value >= -0.025), `tracking is too tight: ${Math.min(...tracking)}`);
});

test("the shell is internally consistent: ids, assets, and strings", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  const audit = await read("audit.js");
  const memory = await read("memory.js");

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `duplicate ids in index.html: ${duplicates.join(", ")}`);
  const known = new Set(ids);

  // Views also render elements with ids from their own templates; those count as defined.
  // 视图也会在自己的模板里渲染带 id 的元素；这些同样算已定义。
  for (const source of [app, audit, memory]) {
    for (const match of source.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)) known.add(match[1]!);
    for (const match of source.matchAll(/id:\s*"([A-Za-z0-9_-]+)"/g)) known.add(match[1]!);
  }

  const referenced = new Set<string>();
  for (const source of [app, audit, memory]) {
    for (const match of source.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)) referenced.add(match[1]!);
    for (const match of source.matchAll(/getElementById\("([A-Za-z0-9_-]+)"\)/g)) referenced.add(match[1]!);
  }
  const missing = [...referenced].filter((id) => !known.has(id) && !RUNTIME_IDS.has(id));
  assert.deepEqual(missing, [], `scripts read ids that index.html does not define: ${missing.join(", ")}`);

  const assets = [...html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map((match) => match[1]!);
  for (const asset of assets) {
    await access(join(ui, asset));
  }
  assert.ok(assets.includes("audit.css") && assets.includes("audit.js"), "the audit view must ship with the shell");
  assert.ok(assets.includes("memory.css") && assets.includes("memory.js"), "the memory view must ship with the shell");

  const locale = await readFile(join(process.cwd(), "src", "desktop", "ui-locale.ts"), "utf8");
  const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1]!);
  const escapes = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const untranslated = [...new Set(keys)].filter((key) => {
    const pattern = new RegExp(`(?:["']${escapes(key)}["']|\\b${escapes(key)})\\s*:`);
    return !pattern.test(locale);
  });
  assert.deepEqual(untranslated, [], `markup points at missing strings: ${untranslated.join(", ")}`);
});

test("the sidebar brand is the CLONE AI wordmark without a logo", async () => {
  const html = await read("index.html");
  const brand = html.slice(html.indexOf('<div class="brand-row">'), html.indexOf('<button class="new-session"'));
  assert.match(brand, /<div class="brand">CLONE AI<\/div>/);
  assert.doesNotMatch(brand, /class="mark"|brand-caption|personal agent/i);
});

test("the settings tools section lists MCP servers with load controls and skill roots", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  assert.match(html, /data-settings-section="tools"/);
  assert.match(html, /data-settings-panel="tools"/);
  assert.match(html, /id="tools-catalog"/);
  assert.match(html, /data-tools-refresh/);
  assert.match(app, /\/api\/tools/);
  assert.match(app, /data-tool-toggle/);
  assert.match(app, /data-tool-enabled/);
  assert.match(app, /renderToolsCatalog/);
  assert.match(app, /refreshToolsCatalog/);
  assert.match(app, /tools-next-run/);
});

test("the workbench exposes only the starter picker", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  assert.match(html, /id="workbench-modal"/);
  assert.match(html, /id="workbench-starter-grid"/);
  assert.doesNotMatch(html, /data-workbench-tab=|data-workbench-panel=/);
  assert.doesNotMatch(html, /id="workbench-deliverable-list"|id="workbench-health-attention"/);
  assert.match(app, /\/api\/workbench/);
  assert.match(app, /function renderWorkbench/);
  assert.match(app, /function openWorkbench/);
  assert.match(app, /data-starter-id/);
  assert.match(app, /data-outcome-preview=/);
  assert.match(app, /data-outcome-reveal=/);
  assert.match(app, /workbenchReturnFocus/);
});

test("settings navigation does not label the app as a workspace", async () => {
  const css = (await read("components.css")) + (await read("style.css"));
  assert.doesNotMatch(css, /content:\s*["']WORKSPACE["']/);
});

test("renderToolsCatalog shows MCP servers and skills as two jump lists", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function toolsRiskLabel");
  const end = app.indexOf("async function refreshToolsCatalog", start);
  assert.ok(start >= 0 && end > start, "renderToolsCatalog must exist");
  const host = { innerHTML: "" };
  const summary = { textContent: "" };
  const render = runInNewContext(
    `const state = { toolsCatalog: null, toolsStack: [] };
     ${app.slice(start, end)};
     renderToolsCatalog`,
    {
      state: { toolsCatalog: null, toolsStack: [] },
      $: (id: string) => (id === "tools-catalog" ? host : id === "tools-summary" ? summary : null),
      escape: (value: unknown) => String(value ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      t: (key: string) => key,
    },
  ) as (catalog: unknown) => void;
  render({
    servers: [
      { id: "alpha", enabled: true, transport: "stdio", tools: [{ name: "read", risk: "read", description: "Read a thing." }] },
      { id: "beta", enabled: false, transport: "stdio", tools: [] },
    ],
    mcpErrors: [],
    skills: [{ name: "demo", description: "A demo skill.", path: "/skills/demo/SKILL.md" }],
    skillRoots: ["/home/owner/.clone/skills"],
    rejectedSkills: [],
  });
  // Two categories, each with its own market entry point.
  // 两个分类，各自有进入市场的入口。
  assert.match(host.innerHTML, /data-tool-category="mcp"/);
  assert.match(host.innerHTML, /data-tool-category="skills"/);
  assert.match(host.innerHTML, /data-tools-market="mcp"/);
  assert.match(host.innerHTML, /data-tools-market="skills"/);
  // Every server and every skill is a jump row, even a one-tool server.
  // 每个服务器与技能都是一行跳转，只有一个工具也一样。
  assert.match(host.innerHTML, /data-tool-detail="alpha"/);
  assert.match(host.innerHTML, /data-tool-detail="beta"/);
  assert.match(host.innerHTML, /data-skill-detail="demo"/);
  assert.match(host.innerHTML, /A demo skill\./);
  assert.match(host.innerHTML, /1 tools-tools/);
  // The row prints counts, never a tool name or a toggle.
  // 行内只打印计数，绝不打印工具名或开关。
  assert.doesNotMatch(host.innerHTML, /alpha\.read/);
  assert.doesNotMatch(host.innerHTML, /data-tool-toggle/);
  assert.match(host.innerHTML, /\/home\/owner\/\.clone\/skills/);
  assert.match(summary.textContent, /1\/2/);
});

test("every conversation row uses its first title and a hide control with no special main row", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function sessionMarkup");
  const end = app.indexOf("function renderSessions", start);
  assert.ok(start >= 0 && end > start, "sessionMarkup must exist");
  const sessionMarkup = runInNewContext(
    `const state = { selectedId: null };
     ${app.slice(start, end)};
     sessionMarkup`,
    {
      escape: (value: unknown) => String(value ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      plainPreview: (value: unknown) => String(value ?? ""),
      t: (key: string) => (({
        "session-flag-approval": "需你确认",
        "session-flag-review": "需你复核",
      } as Record<string, string>)[key] ?? key),
      statusMeta: () => ({ label: "已完成", className: "completed", dot: "completed" }),
    },
  ) as (session: unknown, options?: unknown) => string;

  // The legacy default id is rendered like any other conversation: its own
  // title and a hide control, no special label.
  // 默认旧 id 与其他对话一样渲染：显示自身标题并提供隐藏按钮，没有特殊标签。
  const main = sessionMarkup(
    { id: "main-agent-conversation", kind: "conversation", title: "最初的历史请求", preview: "核对完成", status: "completed" },
  );
  assert.match(main, /data-session="main-agent-conversation"/);
  assert.match(main, />最初的历史请求</);
  assert.doesNotMatch(main, /主对话/);
  assert.match(main, /data-delete-session="main-agent-conversation"/);

  // Every other conversation keeps its first-request title and its hide control.
  // 其他对话保留其首个请求标题与隐藏控件。
  const other = sessionMarkup({ id: "conversation-a", kind: "conversation", title: "整理资料", preview: "完成", status: "completed" });
  assert.match(other, />整理资料</);
  assert.match(other, /data-delete-session="conversation-a"/);
});

test("the invocation audit exposes server search and reversible delete controls", async () => {
  const audit = await read("audit.js");
  // The list is searched on the server, not only in the loaded page.
  // 列表在服务端搜索，而不是只搜索已加载的一页。
  assert.match(audit, /\/api\/invocations\?\$\{params\}/);
  assert.match(audit, /data-au-inv-query/);
  assert.match(audit, /data-au-inv-deleted/);
  // Deletion is a reversible tombstone the detail pane can undo.
  // 删除是可逆墓碑，详情面板可以撤销。
  assert.match(audit, /data-au-inv-delete=/);
  assert.match(audit, /data-au-inv-delete-shown/);
  assert.match(audit, /data-au-inv-restore=/);
  assert.match(audit, /api\/invocations\/\$\{deleted \? "delete" : "restore"\}/);
  // Turns are searched on the server too, so the count is not just the loaded page.
  // 回合也在服务端搜索，因此计数不只代表已加载的一页。
  assert.match(audit, /\/api\/audit\/turns\?\$\{params\}/);
  assert.match(audit, /data-au-turn-query/);
});

test("interactive views style their own truncation, so long text cannot stretch a row", async () => {
  const css = (await read("style.css")) + (await read("components.css")) + (await read("audit.css")) + (await read("memory.css"));
  // One-line previews: the session list must ellipsize rather than wrap. 单行预览：会话列表必须省略号截断而不是换行。
  assert.match(css, /\.session \.session-title[^{]*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.session \.session-title[^{]*\{[^}]*text-overflow:\s*ellipsis/);
  // Long ids, payloads and memory text must break inside their column. 长 id、载荷与记忆正文必须在列内断行。
  assert.match(css, /\.au-trace-item span[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
  // A hidden panel must actually hide even when its layout sets display. 布局设了 display 的隐藏面板也必须真的隐藏。
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
});

test("composer Enter respects IME composition and the 100 ms grace period", async () => {
  const app = await read("app.js");
  const start = app.indexOf("const IME_ENTER_GRACE_MS = 100;");
  const end = app.indexOf('document.addEventListener("keydown"', start);
  assert.ok(start >= 0 && end > start, "composer IME handlers must exist");
  const handlers: Record<string, (event: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number; preventDefault: () => void }) => void> = {};
  let now = 1000;
  let submits = 0;
  runInNewContext(app.slice(start, end), {
    Date: { now: () => now },
    handleSlashKeydown: () => false,
    handleMentionKeydown: () => false,
    $: (id: string) => id === "query"
      ? { addEventListener: (name: string, handler: typeof handlers[string]) => { handlers[name] = handler; } }
      : { requestSubmit: () => { submits += 1; } },
  });
  const enter = (options: Partial<{ key: string; shiftKey: boolean; isComposing: boolean; keyCode: number }> = {}) => {
    let prevented = false;
    handlers.keydown!({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, ...options, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const compositionEvent = { key: "", shiftKey: false, isComposing: false, keyCode: 0, preventDefault: () => {} };
  handlers.compositionstart!(compositionEvent);
  assert.equal(enter(), true);
  handlers.compositionend!(compositionEvent);
  now += 99;
  assert.equal(enter(), true);
  assert.equal(submits, 0);
  now += 1;
  assert.equal(enter({ isComposing: true }), true);
  assert.equal(enter({ keyCode: 229 }), true);
  assert.equal(submits, 0);
  assert.equal(enter({ shiftKey: true }), false);
  assert.equal(enter({ key: "a" }), false);
  assert.equal(enter(), true);
  assert.equal(submits, 1);
});

test("screenshots pasted from the macOS clipboard become visible attachments", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function clipboardAttachmentFiles");
  const end = app.indexOf("const icon", start);
  assert.ok(start >= 0 && end > start, "clipboard attachment extraction must exist");
  assert.match(app, /\$\("query"\)\.addEventListener\("paste"/, "the composer must handle paste events");

  const extract = new Function("File", `${app.slice(start, end)}\nreturn clipboardAttachmentFiles;`)(File) as (data: unknown) => File[];
  const png = new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" });
  const jpeg = new File([new Uint8Array([255, 216, 255])], "photo.jpg", { type: "image/jpeg" });

  const items = extract({
    items: [
      { kind: "file", type: "image/png", getAsFile: () => png },
      { kind: "string", type: "text/plain", getAsFile: () => null },
    ],
    files: [],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.name, "剪贴板截图-1.png");
  assert.equal(items[0]!.type, "image/png");

  const fallback = extract({ items: [], files: [jpeg] });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]!.name, "剪贴板截图-1.jpg");
  assert.deepEqual(extract({ items: [], files: [{ type: "image/tiff" }] }), []);
});

test("populated conversations stay vertical and empty-state flex requires no messages", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function renderSession(session)");
  const end = app.indexOf("async function selectSession", start);
  assert.ok(start >= 0 && end > start, "renderSession must exist");
  let empty = false;
  const content = { innerHTML: "" };
  const renderSession = runInNewContext(`${app.slice(start, end)}; renderSession`, {
    setTopbar: () => {},
    document: { body: { classList: { toggle: (_name: string, value: boolean) => { empty = value; } } } },
    state: { signatures: {} },
    $: (id: string) => id === "conversation-inner" ? content : { scrollTop: 0 },
    welcomeMarkup: () => "welcome",
    day: () => "today",
    messageMarkup: () => '<div class="message"></div>',
    turnLogMarkup: (session: { turns?: unknown[] }) => (session.turns || []).length > 0 ? '<div class="turn-log"></div>' : "",
    // A conversation's content is its turns; a task record's is its messages.
    // 对话的内容是回合；任务记录的内容是消息。
    sessionHasContent: (session: { kind?: string; turns?: unknown[]; messages: unknown[] } | null) => session !== null
      && (session.kind === "conversation" ? (session.turns || []).length > 0 : session.messages.length > 0),
    conversationTailMarkup: () => "",
    decisionDock: () => "", dispatchSourceMarkup: () => "", evidenceMarkup: () => "", approvalMarkup: () => "", reviewMarkup: () => "", traceMarkup: () => "",
    verificationMarkup: () => "",
    restoreDisclosureScrolls: () => {}, requestAnimationFrame: () => {}, updateScrollBottom: () => {},
    revealAgentFocus: () => {},
    renderConversationOutline: () => {},
  });
  renderSession(null);
  assert.equal(empty, true);
  renderSession({ id: "test", updatedAt: "today", messages: [] });
  assert.equal(empty, true);
  renderSession({ id: "test", updatedAt: "today", messages: [{ text: "one" }, { text: "two" }] });
  assert.equal(empty, false);
  assert.equal((content.innerHTML.match(/class="message"/g) || []).length, 2);
  // A conversation with turns is populated by its log, not by chat messages.
  // 有回合的对话由日志支撑内容，而不是聊天消息。
  renderSession({ id: "chat", kind: "conversation", updatedAt: "today", messages: [], turns: [{ id: "t1" }] });
  assert.equal(empty, false);
  assert.match(content.innerHTML, /turn-log/);
  assert.doesNotMatch(content.innerHTML, /class="message"/);
  // An empty conversation shows the welcome alone: the day divider beside it
  // was laid out as a second flex column.
  // 空对话只显示欢迎语：旁边的日期分隔线会被排成第二个 flex 列。
  renderSession({ id: "chat", kind: "conversation", updatedAt: "today", messages: [], turns: [] });
  assert.equal(empty, true);
  assert.match(content.innerHTML, /welcome/);
  assert.doesNotMatch(content.innerHTML, /day-divider/);

  const css = (await read("style.css")) + (await read("audit.css")) + (await read("memory.css")) + (await read("components.css"));
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const flexContainers = rules.filter(([, selector, declarations]) => selector!.includes(".conversation-inner") && /display:\s*(?:inline-)?flex\b/.test(declarations!));
  assert.ok(flexContainers.length > 0, "empty conversation needs its flex layout");
  for (const [, selector] of flexContainers) assert.match(selector!, /\.conversation-inner:not\(:has\(\.message\)\)/);
  assert.match(css, /\.conversation-inner\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.message\s*\{[^}]*display:\s*block[^}]*width:\s*100%/);
  assert.match(css, /\.message\.person\s*\{[^}]*width:\s*100%/);
});

test("a conversation renders each turn as a right-hand request and a left-hand answer", async () => {
  const app = await read("app.js");
  const start = app.indexOf("const LOG_STATUS = {");
  const end = app.indexOf("function displayAgentTitle", start);
  assert.ok(start >= 0 && end > start, "turnLogMarkup must exist");
  const markup = runInNewContext(`${app.slice(start, end)}; turnLogMarkup`, {
    escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
    richText: (value: unknown) => String(value ?? ""),
    plainPreview: (value: unknown) => String(value ?? ""),
    time: () => "17:13",
    welcomeMarkup: () => "welcome",
  }) as (session: unknown) => string;
  assert.equal(markup({ id: "chat", kind: "conversation", messages: [], turns: [] }), "");

  const html = markup({
    id: "chat",
    kind: "conversation",
    messages: [{ id: "work-1", role: "clone", text: "任务「整理资料」已完成。", occurredAt: "2026-11-18T09:00:00.000Z", tone: "success" }],
    turns: [{
      id: "turn-1", kind: "turn", input: "整理资料", status: "completed",
      startedAt: "2026-11-18T08:59:00.000Z", durationMs: 4200,
      modelId: "claude-sonnet-5-5", provider: "native", effort: "high", journaled: true,
      snapshot: {
        schemaVersion: 1, charterVersion: 3, charterHash: "charter", briefingHash: "briefing",
        promptHash: "prompt", toolsHash: "tools", materialHash: "0123456789abcdef",
        toolNames: ["dispatch_task", "read_file"], locator: "prompt-snapshots/0123456789abcdef.json",
        capturedAt: "2026-11-18T08:59:00.000Z",
      },
      compactions: [{ at: "2026-11-18T08:59:30.000Z", estimatedTokens: 90_000, compactAt: 80_000, droppedMessages: 12, keptMessages: 3, summary: "前面的对话压成一段摘要。" }],
      toolCalls: [{ toolCallId: "call-1", name: "dispatch_task", inputSummary: '{"objective":"整理资料"}', isError: false, durationMs: 3000 }],
      spawnedRuns: [{ id: "run-12345678", title: "整理资料", status: "completed" }],
      priorTurns: 2, priorTurnsOmitted: 0,
      reply: "已整理。",
    }],
  });
  // A turn shows its result and a way to the audit; the process — the model,
  // the prompt snapshot's tool table, every call's input, the tool counts and
  // the spawned tasks — lives only in the audit and must not come back into
  // the reading column.
  // 回合显示结果与打开审计的入口；过程——模型、提示词快照的工具表、每次调用的输入、
  // 工具调用数与派发任务——只在审计页，不得回到阅读栏。
  assert.doesNotMatch(html, /class="log-step-label">结果/);
  assert.match(html, /查看审计/);
  assert.doesNotMatch(html, /依据/);
  assert.doesNotMatch(html, /工具调用 1 次/);
  assert.doesNotMatch(html, /派生任务 1 个/);
  // The spawned runs are not rows in the reading column any more: the sidebar
  // lists no runs and the conversation lists none either. The one-line 依据
  // names how many were dispatched and opens the audit.
  // 派发的 Run 不再作为阅读栏里的行：侧栏不列 Run，对话也不列。一行"依据"说明派发了
  // 几个，并打开审计。
  assert.doesNotMatch(html, /产物/);
  assert.doesNotMatch(html, /data-log-run=/);
  assert.match(html, /data-open-turn-audit="turn-1"/);
  assert.match(html, /data-open-turn-conversation="chat"/);
  assert.match(html, /aria-label="查看审计：整理资料 · 17:13"/);
  assert.doesNotMatch(html, /log-step-label">上下文/);
  assert.doesNotMatch(html, /log-step-label">派发/);
  assert.doesNotMatch(html, /工具表/);
  assert.doesNotMatch(html, /native\/claude-sonnet-5-5/);
  assert.doesNotMatch(html, /charter v3/);
  assert.doesNotMatch(html, /此前 2 轮已完成对话/);
  assert.doesNotMatch(html, /丢弃 12 条/);
  assert.doesNotMatch(html, /dispatch_task/);
  assert.match(html, /已整理。/);
  // The owner's request is a right-hand bubble and the answer is the left-hand
  // section; the two voices no longer share one clamped title line.
  // 所有者的请求是靠右的气泡，回答是左侧章节；两个声音不再共用一条被截断的标题行。
  assert.match(html, /class="turn-query"/);
  assert.match(html, /class="turn-query-bubble"/);
  // The request bubble is also the outline's anchor: the jump list reads the
  // same DOM the owner sees, with the turn id, start time and status.
  // 请求气泡同时是目录的锚点：跳转列表读的是所有者看到的同一份 DOM，带回合 id、开始时间与状态。
  assert.match(html, /data-jump-id="turn-1"/);
  assert.match(html, /data-jump-at="2026-11-18T08:59:00.000Z"/);
  assert.match(html, /data-jump-status="completed"/);
  assert.match(html, /class="log-entry-kicker">clone-ai/);
  assert.doesNotMatch(html, /<b class="log-query">整理资料/);
  // Work updates are process activity and stay out of the conversation; the
  // final answer and its audit link remain.
  // 工作更新属于过程活动，不进入对话；最终回答与审计入口保留。
  assert.doesNotMatch(html, /任务更新/);
  assert.doesNotMatch(html, /任务「整理资料」已完成。/);
  assert.doesNotMatch(html, /data-log-kind="work"/);
  assert.doesNotMatch(html, /class="message/);
  assert.match(html, /class="turn-log"/);
  // The evidence line is the way back to the process: the conversation names no
  // tools, so the audit must land on exactly this turn. The locator is the turn
  // id plus the conversation, not the request text: a long request overflows the
  // GET header limit and the journal stores the request redacted.
  // 依据行是回到过程的路径：对话不点名工具，因此审计必须精确落在本回合。定位键是
  // 回合 id 加对话，而不是请求文本：长请求会撑爆 GET 头部上限，Journal 存储的请求已脱敏。
  assert.match(app, /data-open-turn-audit/);
  assert.match(app, /data-open-turn-conversation/);
  assert.match(app, /turnAudit\.dataset\.openTurnConversation/);
  assert.match(app, /CloneAudit\?\.showTurns/);
  const audit = await read("audit.js");
  assert.match(audit, /async function showTurns\(turnId, conversationId\)/);
  assert.match(audit, /state\.view = "turns"/);
  assert.match(audit, /turnId: id/);
  assert.match(audit, /filter\.turnId/);
  assert.match(audit, /refreshTurns\(true\)/);
  assert.match(audit, /data-au-turn-clear/);
  assert.match(audit, /window\.CloneAudit = Object\.freeze\(\{ load, showTurns \}\)/);

  // A turn the journal never recorded says so instead of inventing a clean run.
  // Journal 没有记录的回合如实说明，而不是编造一次干净的运行。
  const bare = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{ id: "t", kind: "turn", input: "q", status: "completed", startedAt: "2026-11-18T08:00:00.000Z", journaled: false, compactions: [], toolCalls: [], spawnedRuns: [], priorTurns: 0, priorTurnsOmitted: 0, reply: "好。" }],
  });
  // The process and its record link are not invented for a turn the journal
  // never recorded; the reply remains.
  // Journal 没有记录的回合不编造过程与记录入口；回答保留。
  assert.doesNotMatch(bare, /依据/);
  assert.doesNotMatch(bare, /没有 Journal 记录/);
  assert.doesNotMatch(bare, /data-open-turn-audit/);
  assert.match(bare, /好。/);
  // The audit is a journal projection: without a journal record the control
  // would be a dead end, so it is absent.
  // 审计是 Journal 的投影：没有 Journal 记录时控件会是死角，因此不出现。
  assert.doesNotMatch(bare, /data-open-turn-audit/);

  // Cancelled work updates are omitted from the conversation as well.
  // 已取消的工作更新同样不进入对话。
  const cancelled = markup({
    id: "chat", kind: "conversation", turns: [],
    messages: [{ id: "work-2", role: "clone", text: "任务「整理」已取消。", occurredAt: "2026-11-18T09:10:00.000Z", workStatus: "cancelled" }],
  });
  assert.equal(cancelled, "");

  // A hidden run is not a row either: the conversation no longer lists runs,
  // so there is no dead button and no "hidden" placeholder to invent.
  // 隐藏的 Run 也不再是行：对话不再列 Run，因此没有失效按钮，也不需要编造"已隐藏"占位。
  const hidden = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{ id: "t2", kind: "turn", input: "派发", status: "completed", startedAt: "2026-11-18T10:00:00.000Z", journaled: true, compactions: [], toolCalls: [], spawnedRuns: [{ id: "run-hidden", hidden: true }], priorTurns: 0, priorTurnsOmitted: 0, reply: "已派发。" }],
  });
  assert.doesNotMatch(hidden, /data-log-run=/);
  assert.doesNotMatch(hidden, /任务已隐藏/);

  // A failed turn says why and what to do, and does not claim a direct answer.
  // 失败的回合说明原因与下一步，不会声称自己直接回答。
  const failed = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{
      id: "t3", kind: "turn", input: "查一下", status: "failed", startedAt: "2026-11-18T10:01:00.000Z",
      journaled: true, compactions: [], toolCalls: [], spawnedRuns: [], priorTurns: 0, priorTurnsOmitted: 0,
      error: "model_error", errorSummary: "模型没有返回结果。", errorGuidance: "检查 Provider 与网络后重试。",
    }],
  });
  assert.match(failed, /模型没有返回结果。/);
  assert.match(failed, /下一步：检查 Provider 与网络后重试。/);
  assert.match(failed, /原始错误/);
  assert.doesNotMatch(failed, /本轮在调用工具前就结束了。/)
  assert.match(failed, /data-open-turn-audit="t3"/);
  assert.doesNotMatch(failed, /本轮直接回答/);

  // A running turn still has a way to its record; the process facts stay in
  // the audit.
  // 运行中的回合仍有通往记录的入口；过程事实留在审计。
  const running = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{ id: "t5", kind: "turn", input: "慢慢来", status: "started", startedAt: "2026-11-18T10:03:00.000Z", journaled: true, compactions: [], toolCalls: [], spawnedRuns: [], priorTurns: 0, priorTurnsOmitted: 0 }],
  });
  assert.match(running, /data-open-turn-audit="t5"/);

  // Legacy history never entered the journal: it keeps the answer shape and says
  // so instead of offering an audit page that cannot exist.
  // 旧历史从未进入 Journal：它沿用回答结构并如实说明，而不是提供一个不可能存在的审计页。
  const history = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{ id: "h1", kind: "history", input: "旧请求", status: "info", startedAt: "2026-11-18T10:04:00.000Z", reply: "旧回答。" }],
  });
  assert.doesNotMatch(history, /log-step-label/);
  assert.match(history, /旧回答。/);
  assert.doesNotMatch(history, /旧记录没有保存过程。/)
  assert.doesNotMatch(history, /data-open-turn-audit/);

  // Older turns are counted, not silently dropped.
  // 更早的回合会被计数，而不是悄悄丢掉。
  const omitted = markup({
    id: "chat", kind: "conversation", messages: [], turnsOmitted: 12,
    turns: [{ id: "t4", kind: "turn", input: "最近一轮", status: "completed", startedAt: "2026-11-18T10:02:00.000Z", journaled: true, compactions: [], toolCalls: [], spawnedRuns: [], priorTurns: 0, priorTurnsOmitted: 0, reply: "好。" }],
  });
  assert.match(omitted, /更早的 12 个回合/);
});

test("the first-send failure card uses the server's owner-facing summary", async () => {
  // A first send has no streamed reply, so this transient card is the only
  // failure text the owner sees. It must use the summary and next step the
  // server sends, not only the raw loop error.
  // 首次发送没有流式正文，因此这张临时卡是所有者在失败时唯一看到的文字。它必须使用服务端
  // 发来的摘要与下一步，而不只是原始循环错误。
  const app = await read("app.js");
  assert.match(app, /failureSummary = payload\.errorSummary \|\| ""/);
  assert.match(app, /failureGuidance = payload\.errorGuidance \|\| ""/);
  assert.match(app, /data-response-error><b>错误<\/b>/);
  assert.match(app, /log-error-guidance">下一步：/);
});

test("the conversation transcript keeps turns and omits task updates", async () => {
  const app = await read("app.js");
  const css = await read("components.css");
  // Tool/worker activity stays in the task record and audit; the conversation
  // transcript keeps only turns and their final answers.
  // 工具／Worker 活动留在任务记录与审计；对话记录只保留回合及其最终回答。
  const start = app.indexOf("const LOG_STATUS = {");
  const end = app.indexOf("function displayAgentTitle", start);
  assert.ok(start >= 0 && end > start, "the log markup must exist");
  const markup = runInNewContext(`${app.slice(start, end)}; turnLogMarkup`, {
    escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
    richText: (value: unknown) => String(value ?? ""),
    plainPreview: (value: unknown) => String(value ?? ""),
    time: () => "17:13",
    welcomeMarkup: () => "welcome",
  }) as (session: unknown) => string;
  const html = markup({
    id: "chat",
    kind: "conversation",
    messages: [{ id: "work-1", role: "clone", text: "任务「整理资料」等待你复核。", occurredAt: "2026-11-18T09:00:00.000Z", workStatus: "waiting_review", tone: "warning" }],
    turns: [{
      id: "turn-1", kind: "turn", input: "整理资料", status: "completed", startedAt: "2026-11-18T08:59:00.000Z",
      journaled: true, compactions: [], priorTurns: 0, priorTurnsOmitted: 0,
      toolCalls: [], spawnedRuns: [{ id: "run-12345678", title: "整理资料", status: "completed" }],
      reply: "已整理。",
    }],
  });
  // A turn names its author and keeps its steps in a body the CSS can rule.
  // 回合点明作者，并把步骤放进 CSS 可以画分隔的正文容器。
  assert.match(html, /class="log-entry-kicker">clone-ai/);
  assert.match(html, /class="log-entry-body"/);
  assert.doesNotMatch(html, /data-log-kind="work"/);
  assert.doesNotMatch(html, /任务更新/);
  assert.doesNotMatch(html, /任务「整理资料」等待你复核。/);
  assert.equal((html.match(/class="log-entry-kicker"/g) || []).length, 1);
  // A dispatched run is not a row in the turn log: runs are read in the audit,
  // and the turn keeps only the audit link.
  // 派发的 Run 不再作为回合日志里的行：Run 在审计里读，回合只保留审计入口。
  assert.doesNotMatch(html, /data-run-status="completed"/);
  assert.doesNotMatch(html, /派生任务 1 个/);
  assert.match(html, /查看审计/);
  // The level grammar must live in the final CSS layer. The turn's identity
  // strip stays in the reading flow, and task records keep their card grouping.
  // 层级语法必须落在最终 CSS 层。回合的身份条留在阅读流里；任务记录保留卡片分组。
  assert.match(css, /\.log-entry\s*\{[^}]*border-top:\s*1px solid var\(--line\)/);
  assert.match(css, /\.turn-log\s*~\s*\.activity-card\s*\{[^}]*border-top:\s*1px solid/);
  assert.match(css, /\.log-entry-head\s*\{[^}]*position:\s*static/);
  assert.doesNotMatch(css, /\.log-entry-head\s*\{[^}]*position:\s*sticky/);
  // The answer is the section: with only 结果 left, the 52 px label gutter would
  // indent every reply and name the obvious. The final layer collapses it to one
  // column, hides the label, sets the reply at reading size and closes the
  // section with the 依据 footer and a right-end audit control.
  // 回答就是章节：只剩"结果"时，52px 标签栏只会缩进每段回复并给显而易见的东西贴标签。
  // 最终层把它收成一列、隐藏标签、用阅读字号排回复，并以"依据"页脚与行尾审计入口收束章节。
  assert.match(css, /\.log-step\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)[^}]*gap:\s*0/);
  assert.match(css, /\.log-step-label\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.log-reply\s*\{[^}]*font-size:\s*14\.5px[^}]*line-height:\s*1\.75/);
  // The prose shares the request bubble's 620 px measure; the live streaming
  // text gets the same cap so the settled reply does not jump narrower.
  // 正文与请求气泡共用 620px 行宽；流式文字套同一上限，落定时不会突然变窄。
  assert.match(css, /\.log-step \.log-reply,\s*\n\.log-step \.clone-text\s*\{[^}]*max-width:\s*620px/);
  assert.match(css, /\.log-basis\s*\{[^}]*padding-top:\s*10px[^}]*border-top:\s*1px solid var\(--line\)/);
  assert.match(css, /\.log-basis-open\s*\{[^}]*margin-left:\s*auto/);
});

test("a finished task record keeps its verification, evidence and artifacts", async () => {
  const app = await read("app.js");
  const blocks = [
    ["verificationMarkup", app.indexOf("function verificationMarkup(session)"), app.indexOf("function recalledMemoryMarkup", app.indexOf("function verificationMarkup(session)"))],
    ["traceMarkup", app.indexOf("function traceMarkup(session)"), app.indexOf("const SCROLL_BOTTOM_THRESHOLD", app.indexOf("function traceMarkup(session)"))],
  ] as const;
  for (const [name, start, end] of blocks) assert.ok(start >= 0 && end > start, `${name} must exist`);
  const context = {
    escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
    icon: () => "",
    time: () => "15:49",
    disclosureOpen: (_session: unknown, _name: string, fallback = false) => fallback,
    EVIDENCE_KIND: { artifact: "产物", observation: "观察" },
  };
  const markup = runInNewContext(`${blocks.map(([, start, end]) => app.slice(start, end)).join("\n")}; ({ verificationMarkup, evidenceMarkup, traceMarkup })`, context);
  const session = {
    id: "run-1",
    status: "completed",
    evidenceCount: 2,
    evidence: [
      { id: "e1", kind: "artifact", locator: "src/main.js", summary: "write_file wrote src/main.js", createdAt: "2026-11-18T07:49:23.174Z" },
      { id: "e2", kind: "observation", locator: "README.md", summary: "read_file read README.md", createdAt: "2026-11-18T07:49:23.174Z" },
    ],
    verification: {
      runId: "run-1", passed: true, needsReview: false, reviewedBy: "owner",
      summary: "Owner accepted the unverified criteria.",
      unverifiedCriteria: ["审查 RAG 项目代码"],
      checkedEvidenceIds: ["e1", "e2"],
      createdAt: "2026-11-18T07:49:23.174Z",
    },
    trace: [{ sequence: 1, type: "run.created", label: "创建任务运行", detail: "1 个步骤", occurredAt: "2026-11-18T07:49:23.174Z" }],
  };
  const verification = markup.verificationMarkup(session);
  assert.match(verification, /核验结果/);
  // The owner's decision is the pill; the old "你的决定：接受结果" line said the
  // same thing twice next to it.
  // 所有者的决定就是标签；旧的"你的决定：接受结果"一行在旁边又重复了一遍。
  assert.match(verification, /已接受结果/);
  assert.doesNotMatch(verification, /你的决定：/);
  assert.match(verification, /审查 RAG 项目代码/);
  assert.match(verification, /检查了 2 条证据/);
  // A criterion carrying "title: text" renders the title on its own line.
  // 带"标题: 文本"的标准会把标题单独显示一行。
  assert.match(verification, /<ol class="verification-criteria">/);
  const titled = markup.verificationMarkup({
    ...session,
    verification: { ...session.verification, unverifiedCriteria: ["完善模型: 首帧可见"] },
  });
  assert.match(titled, /<b>完善模型<\/b><span>首帧可见<\/span>/);
  // A record written before the summary changed still repeats the criteria in
  // its stored summary; the record shows the count, not the wall of text.
  // 在摘要改动之前写下的记录仍会在摘要里重复标准；记录显示计数，而不是一堵文字墙。
  const legacy = markup.verificationMarkup({
    ...session,
    verification: { ...session.verification, summary: "Checks passed, but these criteria need owner review: A; B." },
  });
  assert.match(legacy, /自动检查通过；1 项标准需人工判断/);
  assert.doesNotMatch(legacy, /Checks passed, but these criteria need owner review/);
  const evidence = markup.evidenceMarkup(session);
  assert.match(evidence, /1 个产物 · 1 条观察/);
  assert.match(evidence, /src\/main\.js/);
  assert.match(evidence, /README\.md/);
  assert.match(evidence, /data-disclosure="evidence" open/);
  // The record opens its trace in both states; the owner's own collapse still wins.
  // 两种状态下记录都展开轨迹；所有者自己做过的折叠仍然有效。
  assert.match(markup.traceMarkup({ ...session, status: "waiting_review" }), /data-disclosure="trace" open/);
  assert.match(markup.traceMarkup(session), /data-disclosure="trace" open/);
});

test("a plan step names its risk instead of promising a confirmation", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function planMarkup(session)");
  const end = app.indexOf("function agentsMarkup", start);
  assert.ok(start >= 0 && end > start, "planMarkup must exist");
  const planMarkup = runInNewContext(`${app.slice(start, end)}; planMarkup`, {
    escape: (value: unknown) => String(value ?? ""),
    icon: () => "",
    disclosureOpen: () => false,
  });
  const session = {
    id: "run-1",
    status: "failed",
    plan: {
      summary: "review",
      steps: [
        { id: "s1", title: "read", risk: "read_only", delegated: false },
        { id: "s2", title: "write", risk: "reversible_write", delegated: false },
        { id: "s3", title: "deploy", risk: "external_side_effect", delegated: false },
      ],
    },
  };
  const markup = planMarkup(session);
  // "需确认" read as a pending approval, but a reversible write is allowed by
  // policy without one; the label now names the risk class.
  // “需确认”会被读成待审批，但可回滚写入由策略直接放行；标签现在只说明风险类别。
  assert.match(markup, /直接处理/);
  assert.match(markup, /本地写入/);
  assert.match(markup, /外部动作/);
  assert.doesNotMatch(markup, /需确认/);
});

test("a failed subagent row explains itself in place and links the task record explicitly", async () => {
  const app = await read("app.js");
  const css = (await read("style.css")) + (await read("components.css"));
  const start = app.indexOf("function displayAgentTitle");
  const end = app.indexOf("function approvalMarkup", start);
  assert.ok(start >= 0 && end > start, "agentsMarkup must exist");
  const markupFor = (session: unknown, agentFocus: { runId: string; agentId: string } | null = null) => runInNewContext(
    `${app.slice(start, end)}; agentsMarkup(sessionParam)`,
    {
      escape: (value: unknown) => String(value ?? ""),
      icon: () => "",
      disclosureOpen: () => false,
      statusMeta: (status: string) => ({ label: status, dot: status }),
      providerLabel: (id: string) => id,
      state: { agentFocus, openDisclosures: new Map() },
      outcomeCards: () => "",
      sessionParam: session,
    },
  );
  const agent = {
    id: "agent-1",
    runId: "run-1",
    title: "准备本地交付物",
    status: "failed",
    providerId: "native",
    summary: "Subagent draft did not satisfy its artifact contract.",
    evidence: [{ kind: "observation", summary: "read_file read README.md", locator: "README.md" }],
  };
  // The row expands in place with a plain-language outcome and next step; raw
  // worker summaries, evidence and traces stay in the task record and audit.
  // 行原地展开，只显示通俗的结果与下一步；原始 Worker 摘要、证据与轨迹留在任务记录和审计中。
  const conversation = markupFor({ id: "main-agent-conversation", status: "running", subagents: [agent] });
  assert.match(conversation, /<details class="agent-row-details"/);
  assert.match(conversation, /<strong>这一步没有完成<\/strong>/);
  assert.match(conversation, /没有生成要求的文件/);
  assert.doesNotMatch(conversation, /准备本地交付物|artifact contract|read_file read README\.md/);
  assert.doesNotMatch(conversation, /要修改什么/);
  assert.match(conversation, /data-open-agent-run="run-1"/);
  assert.match(conversation, /查看详情（只读，不会重跑）/);
  assert.match(conversation, /1 项没有完成/);
  assert.doesNotMatch(conversation, /agent-row--open/);
  assert.doesNotMatch(conversation, /<button class="agent-row/);

  // A work-order review carries the decision here: the missing criterion and the
  // accept/reject pair, without opening the task record.
  // 工作单复核把决定带到这里：缺失标准与接受/拒绝，无需打开任务记录。
  const reviewAgent = {
    ...agent,
    status: "completed",
    review: {
      runId: "run-1",
      summary: "The worker's answer is available, but the promised artifact is missing: summary.md. The owner decides.",
      unverifiedCriteria: ["summary.md"],
    },
  };
  const reviewCard = markupFor({ id: "main-agent-conversation", status: "waiting_review", subagents: [reviewAgent] });
  assert.match(reviewCard, /需要你确认/);
  assert.match(reviewCard, /summary\.md/);
  assert.match(reviewCard, /data-review="run-1" data-review-decision="accept"/);
  assert.match(reviewCard, /data-review="run-1" data-review-decision="reject"/);
  assert.match(reviewCard, /接受结果/);
  assert.match(reviewCard, /判为失败/);
  assert.match(reviewCard, /需要你确认/);
  assert.match(reviewCard, /1 项等待确认/);
  assert.doesNotMatch(reviewCard, /要修改什么/);
  assert.match(css, /\.agent-review\s*\{/);

  // A click on the explicit link asks for one row; the target record opens the
  // card and marks that row so the reveal can scroll to it and open it.
  // 点击显式链接要求查看某一行；目标记录展开卡片并标出该行，供 reveal 滚到它并展开。
  const focused = markupFor({ id: "run-1", status: "completed", subagents: [agent] }, { runId: "run-1", agentId: "agent-1" });
  assert.match(focused, /data-disclosure="agents" open/);
  assert.match(focused, /data-agent-focus="true" open/);
  assert.match(app, /event\.target\.closest\("\[data-open-agent-run\]"\)/);
  assert.match(app, /state\.agentFocus = \{ runId: agentRun\.dataset\.openAgentRun, agentId: agentRun\.dataset\.agentId \}/);
  assert.match(app, /void selectSession\(agentRun\.dataset\.openAgentRun\)/);
  assert.match(app, /function revealAgentFocus\(id\)/);
  assert.match(app, /revealAgentFocus\(session\.id\)/);
  assert.match(css, /\.agent-row-details > summary\.agent-row:hover strong\s*\{[^}]*text-decoration:\s*underline/);
  assert.match(css, /\.agent-detail-hint\s*\{/);
});

test("invocation rows keep selection and deletion as sibling controls", async () => {
  const audit = await read("audit.js");
  // A button cannot contain another button, so a per-row delete control forces
  // the row from a single button into a container with two siblings: the pick
  // button (data-au-invocation) and the action (delete/restore). The bulk action
  // still counts pick buttons, so it keeps working.
  // 按钮里不能再放按钮，因此行级删除控件把整行从单个按钮变成带两个兄弟的容器：选择按钮
  // （data-au-invocation）与动作（删除/恢复）。批量动作仍按选择按钮计数，因此继续有效。
  const row = audit.match(/<div class="au-row">[\s\S]*?<\/div>`\)\.join\(""\)/);
  assert.ok(row !== null, "the invocation row must be a container, not one button");
  assert.match(row![0], /data-au-invocation=/);
  assert.match(row![0], /data-au-inv-delete=/);
  assert.match(row![0], /data-au-inv-restore=/);
  // The pick button closes before the delete action opens: no nested buttons.
  // 选择按钮在删除动作打开之前关闭：没有嵌套按钮。
  assert.match(row![0], /<\/button>\s*\$\{record\.deleted/);
  // The bulk action still reads the pick buttons, not the row actions.
  // 批量动作仍读取选择按钮，而不是行动作。
  assert.match(audit, /querySelectorAll\("\[data-au-invocation\]"\)/);
});

test("decisions are confirmed on the task record that owns the run", async () => {
  const app = await read("app.js");
  const css = await read("style.css");
  const index = await read("index.html");
  // A decision is answered by the run it belongs to. The dock also carries
  // decisions from other task records, so the owner never has to open a task
  // page to find one; the old "conversation is not a decision inbox" rule is gone.
  // 决定按所属 Run 作答。固定栏也承载其他任务记录的决定，所有者无需打开任务页去寻找；
  // 旧的"对话不是决定收件箱"规则已移除。
  assert.doesNotMatch(app, /data-open-main-conversation/);
  assert.match(app, /data-approve="\$\{escape\(approval\.runId\)\}"/);
  assert.match(app, /data-review="\$\{escape\(review\.runId\)\}"/);
  assert.match(app, /session\?\.reviews/);
  // A pending decision is docked at the top of the pane, not left after the log.
  // 等待中的决定固定在面板顶部，而不是留在日志末尾。
  assert.match(app, /function decisionDock\(session\)/);
  assert.match(app, /\$\{decisionDock\(session\)\}/);
  // Decisions that belong to another task record are docked in this
  // conversation too: the notification banner is not the only way to find them.
  // 属于其他任务记录的决定也固定在本对话里：通知横幅不再是找到它们的唯一途径。
  assert.match(app, /function questionMarkup\(session\)/);
  assert.match(app, /\$\{questionMarkup\(session\)\}/);
  assert.match(app, /state\.dashboard\?\.questions/);
  assert.match(app, /function globalApprovalMarkup\(session\)/);
  assert.match(app, /function globalReviewMarkup\(session\)/);
  assert.match(app, /\$\{globalApprovalMarkup\(session\)\}/);
  assert.match(app, /\$\{globalReviewMarkup\(session\)\}/);
  assert.match(app, /state\.dashboard\?\.approvals/);
  assert.match(app, /state\.dashboard\?\.reviews/);
  // The sidebar is conversations only: no nested run rows, no child-group
  // disclosures, no 定时/自动 task section. A task waiting for the owner is the
  // one promoted row; dispatched runs are read in the audit, whose record list
  // stays tasks-only because a conversation is not a Run.
  // 侧栏只列对话：没有嵌套的 Run 行、没有子行折叠区、没有"定时/自动"任务分区。唯一被提升的
  // 行是等待所有者决定的任务；派发的 Run 在审计里读，而审计的记录列表仍只列任务，
  // 因为对话不是 Run。
  assert.match(app, /const conversations = rawSessions\.filter\(\(session\) => session\.kind === "conversation"\)/);
  assert.match(app, /const tasks = rawSessions\.filter\(\(session\) => session\.kind !== "conversation"\)/);
  assert.doesNotMatch(app, /data-child-group=/);
  assert.doesNotMatch(app, /class="session-children"/);
  assert.doesNotMatch(app, /autoBlock/);
  assert.match(app, /session-group-needs/);
  assert.doesNotMatch(app, /session-group-main/);
  assert.match(app, /session-flag-approval/);
  assert.match(app, /session-flag-review/);
  assert.match(app, /needs-you/);
  // A conversation row carries no species badge and no task count; the row is
  // the whole story.
  // 对话行不再携带种类徽章，也不带任务计数；这一行就是全部。
  assert.doesNotMatch(app, /class="session-kind"/);
  assert.doesNotMatch(app, /taskCountLabel/);
  assert.match(app, /const records = sessions\.filter\(\(session\) => session\.kind !== "conversation"\)/);
  assert.doesNotMatch(index, /id="open-conversation"/);
  // The sidebar has one talk entry (新请求) and lists all conversations by recency
  // with no pinned main conversation.
  // 侧栏只有一个对话入口（新请求），所有对话按最近活跃排列，没有固定主对话。
  assert.doesNotMatch(app, /\$\("open-conversation"\)/);
  assert.doesNotMatch(app, /const mainConversation = conversations\.find/);
  assert.doesNotMatch(app, /const otherConversations = conversations\.filter/);
  // There is no working-directory setting: the page and its script no longer
  // carry the picker, the reveal action or the restart notice.
  // 没有工作目录设置：页面与脚本都不再带有选择器、定位动作或重启提示。
  assert.doesNotMatch(index, /config-workspace|data-i18n="working-directory"/);
  assert.doesNotMatch(app, /chooseWorkspace|revealWorkspace|workspace-saved/);
  assert.match(css, /\.session-flag/);
  assert.match(css, /\.session-item\.is-attention/);
  const auditCss = await read("audit.css");
  assert.doesNotMatch(auditCss, /\.session-item\.is-child/);
  assert.doesNotMatch(auditCss, /\.session-children/);

  const approvalStart = app.indexOf("function approvalMarkup(session)");
  const approvalEnd = app.indexOf("function reviewMarkup", approvalStart);
  assert.ok(approvalStart >= 0 && approvalEnd > approvalStart, "approvalMarkup must exist");
  const approvalMarkup = runInNewContext(
    `${app.slice(approvalStart, approvalEnd)}; approvalMarkup`,
    { escape: (value: unknown) => String(value ?? "") },
  ) as (session: unknown) => string;
  const approval = approvalMarkup({
    id: "run-approval",
    status: "waiting_approval",
    title: "Publish the report",
    approvals: [{ runId: "run-approval", stepId: "send", title: "发送", description: "这一步会影响外部系统；确认后才会继续。" }],
  });
  assert.match(approval, /data-approve="run-approval"/);
  assert.match(approval, /需要你确认后才能继续/);
  assert.match(approval, /步骤：发送/);
  assert.match(approval, /确认后才会继续/);

  const reviewStart = app.indexOf("function reviewMarkup(session)");
  const reviewEnd = app.indexOf("function verificationMarkup", reviewStart);
  assert.ok(reviewStart >= 0 && reviewEnd > reviewStart, "reviewMarkup must render the review list");
  const reviewMarkup = runInNewContext(
    `${app.slice(reviewStart, reviewEnd)}; reviewMarkup`,
    { escape: (value: unknown) => String(value ?? ""), richText: (value: unknown) => String(value ?? "") },
  ) as (session: unknown) => string;
  const markup = reviewMarkup({
    id: "run-review",
    status: "waiting_review",
    title: "Review the report",
    reviews: [{ runId: "run-review", title: "Review the report", result: "The review found three gaps.", verification: { summary: "A browser check is pending.", unverifiedCriteria: ["The page shows the detail."] } }],
  });
  assert.match(markup, /data-review="run-review"/);
  assert.match(markup, /The page shows the detail\./);
  // The card must show the worker's answer, not only the criteria the Kernel
  // could not verify. 卡片必须显示 Worker 的回答，而不只是 Kernel 无法验证的标准。
  assert.match(markup, /The review found three gaps\./);
  assert.match(markup, /review-result/);
  // A waiting review without a stored verification still offers the decision.
  // 等待复核但没有存储的核验记录时，仍提供决定按钮。
  const fallback = reviewMarkup({ id: "run-review-2", status: "waiting_review", title: "No verification", reviews: [] });
  assert.match(fallback, /data-review="run-review-2"/);
  assert.match(fallback, /等待你的复核/);
});

test("a finished run keeps its verification, evidence and trace on the task", async () => {
  const app = await read("app.js");
  const css = await read("style.css");
  // The verdict used to disappear with `waiting_review`, evidence was a bare
  // count, and the trace only opened when its disclosure was toggled by hand.
  // The record now survives the owner's decision, lists what the run produced,
  // and opens the trace while a decision is still pending.
  // 结论过去随 `waiting_review` 一起消失，证据只有计数，轨迹只能手动展开。现在记录在
  // 所有者决定后仍然保留、列出 Run 产出了什么，并在仍待决定时展开轨迹。
  assert.match(app, /function verificationMarkup\(session\)/);
  assert.match(app, /verification\.reviewedBy === "owner"/);
  assert.match(app, /data-verification/);
  assert.match(app, /\$\{verificationMarkup\(session\)\}/);
  assert.match(app, /function evidenceMarkup\(session\)/);
  assert.match(app, /session\.evidence/);
  assert.match(app, /EVIDENCE_KIND\[item\.kind\]/);
  assert.match(app, /\$\{evidenceMarkup\(session\)\}/);
  assert.match(app, /disclosureOpen\(session, "trace", true\)/);
  assert.match(css, /\.verification-card\s*\{/);
  assert.match(css, /\.evidence-list\s*\{/);
});

test("the owner's message renders markdown like the agent's", async () => {
  const app = await read("app.js");
  const css = await read("components.css");
  // The owner's request is a right-hand bubble and the live turn uses the same
  // escaping renderer. A pasted task brief therefore never shows raw markdown,
  // and the agent's reply keeps the same treatment on the left.
  // 所有者的请求是靠右的气泡，实时回合使用同一套先转义的渲染器。粘贴的任务说明因此不会显示
  // 字面 Markdown，Agent 的回复在左侧保持同样的处理。
  assert.match(app, /const body = richText\(text\);/);
  assert.match(app, /class="turn-query-bubble"/);
  assert.match(app, /richText\(query \|\| "（已发送附件）"\)/);
  assert.match(css, /\.message-copy \.md-heading/);
  assert.match(css, /\.message-copy \.md-list-line/);
  assert.match(css, /\.turn-query-text \.md-heading/);
  assert.match(css, /\.turn-query-text \.md-list-line/);
  assert.match(css, /\.log-reply \.md-heading/);
});

test("a Markdown table renders as a table and carries its CSV", async () => {
  const app = await read("app.js");
  const css = await read("components.css");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "the table renderer must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const richText = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; richText`) as (value: string) => string;

  const html = richText("今天的情况：\n\n| 位置 | 状态 |\n| :--- | ---: |\n| `src/a.js` | **已修改** |\n| b | c |\n\n结束。");
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /<table class="md-table"><colgroup><col style="width:\d+%"><col style="width:\d+%"><\/colgroup><thead>/);
  assert.match(html, /<th class="md-table-cell md-table-cell--left">位置<\/th>/);
  assert.match(html, /<th class="md-table-cell md-table-cell--right">状态<\/th>/);
  assert.match(html, /<td class="md-table-cell md-table-cell--left"><code class="md-inline">src\/a\.js<\/code><\/td>/);
  assert.match(html, /<td class="md-table-cell md-table-cell--right"><b>已修改<\/b><\/td>/);
  assert.match(html, /data-export-csv="位置,状态&#10;src\/a\.js,已修改&#10;b,c"/);
  assert.match(html, />导出 CSV</);
  assert.doesNotMatch(html, /\| 位置 \|/);

  // A pipe escaped in a cell is content, not a column separator.
  // 单元格里转义的竖线是内容，不是列分隔符。
  const escaped = richText("| a \\| b | c |\n| --- | --- |\n| d | e |");
  assert.match(escaped, /<th class="md-table-cell">a \| b<\/th>/);
  assert.match(escaped, /data-export-csv="a \| b,c&#10;d,e"/);

  // A line with pipes and no delimiter row is prose, not a table.
  // 有竖线但没有分隔行的只是普通文本，不是表格。
  const prose = richText("| a | b |\n不是分隔行");
  assert.doesNotMatch(prose, /<table/);
  assert.match(prose, /\| a \| b \|/);

  // A table inside a fenced block stays code.
  // 围栏代码块里的表格保持为代码。
  const fenced = richText("```\n| a | b |\n| --- | --- |\n```");
  assert.doesNotMatch(fenced, /<table/);
  assert.match(fenced, /<pre class="md-code">/);
  assert.match(fenced, /\| a \| b \|/);

  // Cell content is escaped before any inline markup is added.
  // 单元格内容在任何行内标记之前先被转义。
  const unsafe = richText("| a |\n| --- |\n| <img src=x onerror=alert(1)> |");
  assert.doesNotMatch(unsafe, /<img/);
  assert.match(unsafe, /&lt;img src=x onerror=alert\(1\)&gt;/);

  assert.match(css, /\.md-table-wrap\s*\{/);
  assert.match(css, /\.md-table-export\s*\{/);
  assert.match(css, /\.md-table-scroll\s*\{[^}]*overflow-x:\s*auto/);
  // The button is wired into the conversation's one delegated click handler.
  // 按钮接入对话唯一的委托点击处理器。
  assert.match(app, /event\.target\.closest\("\[data-export-table\]"\)/);
  assert.match(app, /exportMarkdownTable\(tableExport\.dataset\.exportCsv/);
});

test("a table's export control writes CSV through the owner-picked folder", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function exportMarkdownTable(");
  const end = app.indexOf("function selectableModels(", start);
  assert.ok(start >= 0 && end > start, "exportMarkdownTable must be standalone");
  const source = app.slice(start, end);

  const announced: Array<[string, boolean]> = [];
  let downloaded: { href?: string; download?: string } | undefined;
  let downloadedBlob: { parts?: string[] } | undefined;
  let chosen: { purpose: string; callback: (destination: string) => Promise<void> } | undefined;
  let posted: { path: string; body: { destination: string; csv: string } } | undefined;
  const revealed: string[] = [];
  const run = (window: unknown) => runInNewContext(`${source}; exportMarkdownTable`, {
    window,
    announce: (message: string, error: boolean) => announced.push([message, error === true]),
    chooseNativeDirectory: (purpose: string, callback: (destination: string) => Promise<void>) => { chosen = { purpose, callback }; },
    api: async (path: string, options: { body: string }) => {
      posted = { path, body: JSON.parse(options.body) };
      return { path: "/tmp/out/clone-ai-table.csv", name: "clone-ai-table.csv" };
    },
    Blob: class { parts: string[]; constructor(parts: string[]) { this.parts = parts; } },
    URL: { createObjectURL: (blob: { parts?: string[] }) => { downloadedBlob = blob; return "blob:table"; }, revokeObjectURL: () => {} },
    document: { createElement: () => { const anchor = { href: "", download: "", click() { downloaded = anchor; } }; return anchor; } },
    setTimeout: () => {},
  }) as (csv: string) => void;

  // A browser preview has no native picker: the table becomes a real download.
  // 浏览器预览没有原生选择器：表格变成一次真实下载。
  run({})("a,b\n1,2");
  assert.equal(downloaded?.href, "blob:table");
  assert.match(downloaded?.download ?? "", /^clone-ai-table-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.equal(downloadedBlob?.parts?.[0]?.charCodeAt(0), 0xFEFF);
  assert.deepEqual(announced.at(-1), ["表格已下载为 CSV。", false]);

  // The desktop hands the CSV to the daemon only after the owner picks a folder.
  // 桌面端只在所有者挑中文件夹之后，才把 CSV 交给 daemon。
  run({ CloneNative: { chooseDirectory: () => {}, revealInFinder: (path: string) => revealed.push(path) } })("a,b\n1,2");
  assert.equal(chosen?.purpose, "table-export");
  await chosen?.callback("/tmp/out");
  assert.equal(posted?.path, "/api/tables/export");
  assert.equal(posted?.body.destination, "/tmp/out");
  assert.equal(posted?.body.csv.charCodeAt(0), 0xFEFF);
  assert.deepEqual(revealed, ["/tmp/out/clone-ai-table.csv"]);
  assert.deepEqual(announced.at(-1), ["表格已导出：clone-ai-table.csv", false]);
});

test("every function the UI calls is defined", async () => {
  // The daemon serves app.js from a snapshot read at startup. A source edit
  // that reorders or drops a function therefore reaches an already-running
  // window as a runtime break — "Can't find variable" on the first click — and
  // no static check noticed. This is the cheap version of that check: every
  // identifier the UI calls with no other definition in the file must exist.
  // Daemon 提供的是启动时读取的 app.js 快照。源码改动若重排或丢弃函数，会以运行时错误的
  // 形式到达已在运行的窗口——第一次点击就 "Can't find variable"——而此前没有任何静态检查。
  // 这是该检查的廉价版本：UI 调用、且文件里没有其他定义的标识符必须存在。
  const app = await read("app.js");
  const defined = new Set<string>();
  for (const match of app.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) defined.add(match[1]);
  for (const match of app.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) defined.add(match[1]);
  for (const match of app.matchAll(/window\.([A-Za-z_$][\w$]*)\s*=/g)) defined.add(match[1]);
  const called = new Set<string>();
  for (const match of app.matchAll(/(?<![.\w$])([a-z][A-Za-z0-9_$]*)\s*\(/g)) called.add(match[1]);
  // Keywords and globals that are not declarations in this file, plus words the
  // regex picks up from strings and property positions.
  // 关键词与本文件里并非声明的全局，以及正则从字符串和属性位置误抓的词。
  const ignored = new Set([
    "if", "for", "while", "switch", "catch", "return", "typeof", "function", "await", "new",
    "async", "parseInt", "parseFloat", "isNaN", "encodeURIComponent", "decodeURIComponent",
    "setTimeout", "clearTimeout", "setInterval", "clearInterval", "fetch", "alert", "confirm",
    "prompt", "requestAnimationFrame", "cancelAnimationFrame", "structuredClone", "queueMicrotask", "import", "require",
    "resolve", "reject", "onChoose", "run", "first", "not", "u0000BLOCK", "u0000TABLE", "characters",
  ]);
  const missing = [...called].filter((name) => !defined.has(name) && !ignored.has(name));
  assert.deepEqual(missing, [], `app.js calls functions it never defines: ${missing.join(", ")}`);
});


test("the audit explains how each Main Agent turn was assembled", async () => {
  const audit = await read("audit.js");
  const auditCss = await read("audit.css");
  // The audit answers "how was this task assembled": conversation, history
  // window, prompt materials, tool table and dispatched runs in one block.
  // 审计回答"这个任务怎么组装的"：对话、历史窗口、提示词材料、工具表与派发的 Run 放在
  // 同一个块里。
  assert.match(audit, /function assemblyBlock\(turn\)/);
  assert.match(audit, /\$\{assemblyBlock\(turn\)\}/);
  assert.match(audit, /任务组装/);
  assert.match(audit, /historyMessages/);
  assert.match(audit, /instructionSources/);
  assert.match(audit, /turn\.runs/);
  assert.match(audit, /au-assembly-runs/);
  // The conversation no longer renders compaction summaries; the audit is their
  // only home, so it must show the text and the counts.
  // 对话不再渲染压缩摘要；审计是它们唯一的家，因此必须显示正文与计数。
  assert.match(audit, /turn\.compactions/);
  assert.match(audit, /au-assembly-compactions/);
  // The executed calls, with their inputs and durations, are the other half of
  // what the conversation dropped; the audit turn card must keep rendering them.
  // 执行过的调用及其输入与耗时是对话丢掉的另一半；审计回合卡必须继续渲染它们。
  assert.match(audit, /turn\.toolCalls/);
  assert.match(audit, /au-turn-tools/);
  assert.match(auditCss, /\.au-assembly/);
  assert.match(auditCss, /\.au-assembly-compactions/);
  assert.match(auditCss, /\.au-turn-tools/);
});

test("the audit keeps the compaction summary the conversation no longer shows", async () => {
  const audit = await read("audit.js");
  const start = audit.indexOf("function assemblyBlock(turn)");
  const end = audit.indexOf("function turnsView", start);
  assert.ok(start >= 0 && end > start, "assemblyBlock must exist");
  const assemblyBlock = runInNewContext(`${audit.slice(start, end)}; assemblyBlock`, {
    esc: (value: unknown) => String(value ?? ""),
    num: (value: number) => String(value ?? 0),
    stamp: () => "11:35:00",
    statusBadge: (status: string) => `<span>${status}</span>`,
  }) as (turn: unknown) => string;
  const html = assemblyBlock({
    conversationId: "conversation-a", modelId: "m", provider: "p", effort: "high",
    historyMessages: 3, historyTurns: 1,
    compactions: [{ at: "2026-11-19T03:30:00.000Z", estimatedTokens: 90_000, compactAt: 80_000, droppedMessages: 12, keptMessages: 3, summary: "前面的对话压成一段摘要。" }],
    snapshot: { charterVersion: 5, hasBriefing: true, instructionSources: [], toolNames: ["dispatch_task"], materialHash: "abcdef" },
    runs: [], historySearches: [],
  });
  // The process the conversation dropped must still be readable in its new home.
  // 对话丢掉的过程，仍必须能在它的新家读到。
  assert.match(html, /上下文压缩/);
  assert.match(html, /丢弃 12 条 \/ 保留 3 条/);
  assert.match(html, /前面的对话压成一段摘要。/);
});

test("the audit tool page keeps the tool calls the conversation dropped", async () => {
  const audit = await read("audit.js");
  const start = audit.indexOf("const markdownReply");
  const end = audit.indexOf("function invocationsView", start);
  assert.ok(start >= 0 && end > start, "the turn views must exist");
  const formatWindow: { CloneToolFormat?: { toolInputMarkup: (name: string, summary: string) => string } } = {};
  runInNewContext(await read("tool-format.js"), { window: formatWindow });
  const turnToolsView = runInNewContext(`${audit.slice(start, end)}; turnToolsView`, {
    num: (value: number) => String(value ?? 0),
    esc: (value: unknown) => String(value ?? ""),
    badge: (text: string) => `<span>${text}</span>`,
    ms: (value: number) => `${value} ms`,
    stamp: () => "11:35",
    toolInput: (name: string, summary: string) => formatWindow.CloneToolFormat!.toolInputMarkup(name, summary),
  }) as (turn: unknown) => string;
  const html = turnToolsView({
    turnId: "turn-1", conversationId: "conversation-a", source: "companion", status: "completed",
    modelId: "m", effort: "high", startedAt: "2026-11-19T03:35:00.000Z", durationMs: 1234,
    input: "整理资料", reply: "已整理。",
    toolCalls: [{ toolCallId: "c1", name: "dispatch_task", inputSummary: '{"objective":"整理资料"}', durationMs: 3000 }],
    compactions: [], historySearches: [], runs: [],
  });
  // The call the conversation no longer shows is one jump away, with its
  // readable objective, duration and the raw-argument toggle.
  // 对话不再显示的调用只隔一个跳转，带着可读的目标、耗时与原始参数开关。
  assert.match(html, /data-au-tools-back/);
  assert.match(html, /dispatch_task/);
  assert.match(html, /派发任务：整理资料/);
  assert.match(html, /原始参数/);
  assert.match(html, /3000 ms/);
});

test("the audit turn card offers one jump to the tool page, not a wall of inputs", async () => {
  const audit = await read("audit.js");
  const auditCss = await read("audit.css");
  // The owner's screenshot showed every turn card carrying every call with its
  // labeled input, which made the list unscannable. The card now keeps a count
  // line and one jump; the grouped calls and their inputs live on a tool page.
  // 所有者截图里每张回合卡都带着每次调用与带标签输入，列表无法扫读。卡片现在只留计数行
  // 与一个跳转；分组的调用与输入放在工具页。
  assert.match(audit, /data-au-turn-tools=/);
  assert.match(audit, /查看工具调用/);
  assert.match(audit, /data-au-tools-back/);
  assert.match(auditCss, /\.au-tool-groups/);
  assert.match(auditCss, /\.au-tools-page/);

  const start = audit.indexOf("const markdownReply");
  const end = audit.indexOf("function invocationsView", start);
  assert.ok(start >= 0 && end > start, "the turn views must exist");
  const formatWindow: { CloneToolFormat?: { toolInputMarkup: (name: string, summary: string) => string } } = {};
  runInNewContext(await read("tool-format.js"), { window: formatWindow });
  const turn = {
    turnId: "turn-1", conversationId: "conversation-a", source: "companion", status: "completed",
    modelId: "m", effort: "high", startedAt: "2026-11-19T03:35:00.000Z", durationMs: 1234,
    input: "整理资料", reply: "**已整理。**",
    toolCalls: [
      { toolCallId: "c1", name: "dispatch_task", inputSummary: '{"objective":"整理资料"}', durationMs: 3000 },
      { toolCallId: "c2", name: "read_file", inputSummary: '{"path":"notes.md"}', isError: true, durationMs: 20 },
    ],
    compactions: [], historySearches: [], runs: [],
  };
  const views = runInNewContext(`${audit.slice(start, end)}; ({ turnsView, turnToolsView, markdownReply })`, {
    state: { turns: [turn], toolTurn: null, turnTotal: 1, turnFilter: null, turnError: null, turnLoading: false, turnQuery: "" },
    window: { cloneMarkdownForPreview: (value: string) => `<md>${value}</md>` },
    num: (value: number) => String(value ?? 0),
    esc: (value: unknown) => String(value ?? ""),
    badge: (text: string) => `<span>${text}</span>`,
    ms: (value: number) => `${value} ms`,
    stamp: () => "11:35",
    usd: () => "$0",
    assemblyBlock: () => "",
    toolInput: (name: string, summary: string) => formatWindow.CloneToolFormat!.toolInputMarkup(name, summary),
  }) as { turnsView: () => string; turnToolsView: (turn: unknown) => string; markdownReply: (text: string) => string };

  const card = views.turnsView();
  // One line and one jump per turn; no call rows and no input fields inline.
  // 每回合一行、一次跳转；不内联调用行与输入框。
  assert.match(card, /工具调用 <b>2<\/b> 次 · 2 种 · 1 次失败/);
  assert.match(card, /data-au-turn-tools="turn-1"/);
  assert.match(card, /data-au-turn-tools-conversation="conversation-a"/);
  assert.doesNotMatch(card, /class="au-tool-fields"/);
  assert.doesNotMatch(card, /<ul class="au-turn-tools"/);
  // The reply renders through the shared Markdown path, not as a raw <pre>.
  // 回复经共享 Markdown 路径渲染，而不是原始 <pre>。
  assert.match(card, /<md>\*\*已整理。\*\*<\/md>/);
  assert.doesNotMatch(card, /<pre>\*\*已整理。/);

  const page = views.turnToolsView(turn);
  assert.match(page, /data-au-tools-back/);
  assert.match(page, /工具调用 · 2 次/);
  assert.match(page, /dispatch_task/);
  assert.match(page, /read_file/);
  assert.match(page, /派发任务：整理资料/);
  assert.match(page, /原始参数/);
  assert.match(page, /3000 ms/);
  assert.match(page, /1 次失败/);
});

test("audit replies render Markdown through the conversation renderer, with a text fallback", async () => {
  const audit = await read("audit.js");
  const start = audit.indexOf("const markdownReply");
  const end = audit.indexOf("const turnTone", start);
  assert.ok(start >= 0 && end > start, "markdownReply must exist");
  const rendered = runInNewContext(`${audit.slice(start, end)}; markdownReply`, {
    window: { cloneMarkdownForPreview: (value: string) => `<md>${value}</md>` },
    esc: (value: unknown) => String(value ?? ""),
  }) as (text: string) => string;
  assert.match(rendered("**完成**\n\n- 一条"), /<md>\*\*完成\*\*/);
  const fallback = runInNewContext(`${audit.slice(start, end)}; markdownReply`, {
    window: {},
    esc: (value: unknown) => String(value ?? "").replace(/</g, "&lt;"),
  }) as (text: string) => string;
  assert.equal(fallback("**完成**"), '<pre class="au-pre">**完成**</pre>');
  // Both the turn and the Agent 调用 detail go through it.
  assert.match(audit, /markdownReply\(turn\.reply\)/);
  assert.match(audit, /markdownReply\(detail\.reply\)/);
  // Markdown brings table export and code copy controls; the audit must forward
  // the shared handlers or the buttons would be dead.
  // Markdown 带来表格导出与代码复制控件；审计必须转发共享处理器，否则按钮是死的。
  assert.match(audit, /exportMarkdownTable/);
  assert.match(audit, /data-copy-code/);
});

test("the audit landing asks for the turn id and keeps only that turn", async () => {
  const audit = await read("audit.js");
  const start = audit.indexOf("async function loadTurns()");
  const end = audit.indexOf("async function refreshTurns", start);
  assert.ok(start >= 0 && end > start, "loadTurns must exist");
  const state = {
    turns: [], turnTotal: 0, turnError: "stale", turnQuery: "",
    turnFilter: { turnId: "turn-1", conversationId: "conversation-a" },
  };
  const urls: string[] = [];
  const loadTurns = runInNewContext(`${audit.slice(start, end)}; loadTurns`, {
    state,
    turnSeq: 0,
    URLSearchParams,
    api: async (url: string) => {
      urls.push(url);
      return {
        turns: [
          { turnId: "turn-1", conversationId: "conversation-a" },
          { turnId: "turn-1", conversationId: "conversation-b" },
          { turnId: "turn-2", conversationId: "conversation-a" },
        ],
        total: 3,
      };
    },
  }) as () => Promise<boolean>;
  assert.equal(await loadTurns(), true);
  // The request carries the short turn id, not a request that could overflow the
  // GET header limit; the landing keeps the matching conversation only.
  // 请求携带短回合 id，而不是可能撑爆 GET 头部上限的请求；落点只保留匹配的对话。
  assert.match(urls.at(-1) ?? "", /q=turn-1/);
  assert.deepEqual(state.turns, [{ turnId: "turn-1", conversationId: "conversation-a" }]);
  assert.equal(state.turnTotal, 1);
  assert.equal(state.turnError, null);
});

test("the audit shows the write scopes a step was checked against", async () => {
  const audit = await read("audit.js");
  const auditCss = await read("audit.css");
  // "Every write has a permission check" is only inspectable if the audit
  // names the scope, not just how many there are.
  // 只有当审计点名 Scope，而不只是数量时，"每个写入都有权限校验"才是可检查的。
  assert.match(audit, /au-scopes/);
  assert.match(audit, /s\.resource/);
  assert.match(auditCss, /\.au-scopes/);
});

test("an audit turn reads as a right-hand request and a left-hand answer", async () => {
  const audit = await read("audit.js");
  const auditCss = await read("audit.css");
  // The screenshot showed two identical grey <pre> blocks under 输入 and 回复;
  // the exchange now has sides, and the duplicated input preview in the head is
  // gone.
  // 截图里"输入"与"回复"下是两个相同的灰色 <pre>；现在交流有左右两侧，标题里重复的输入
  // 预览也去掉了。
  assert.match(audit, /class="au-turn-query"/);
  assert.match(audit, /class="au-turn-answer"/);
  assert.match(audit, /class="au-turn-role">你/);
  assert.match(audit, /class="au-turn-role">clone-ai/);
  assert.doesNotMatch(audit, /<p class="au-note">输入<\/p>/);
  assert.match(auditCss, /\.au-turn-query\s*\{[^}]*justify-self:\s*end/);
  assert.match(auditCss, /\.au-turn-answer\s*\{[^}]*justify-self:\s*start/);
  assert.match(auditCss, /\.au-turns\s*\{[^}]*display:\s*grid/);
});

test("a new request is routed, and a task record names its conversation", async () => {
  const app = await read("app.js");
  const css = await read("style.css");
  // The owner does not choose a new conversation versus a new task: a
  // new-request send asks the router which Main Agent handles it.
  // 所有者不选择新建对话还是新建任务：新请求发送时由路由器决定哪个 Main Agent 处理。
  assert.match(app, /\/api\/main-agent\/route/);
  assert.match(app, /state\.routing/);
  assert.match(app, /state\.routeContext/);
  assert.match(app, /welcome-routing/);
  assert.match(app, /function dispatchSourceMarkup\(session\)/);
  assert.match(app, /\$\{dispatchSourceMarkup\(session\)\}/);
  assert.match(app, /data-open-conversation/);
  assert.match(css, /\.dispatch-source/);

  const start = app.indexOf("function dispatchSourceMarkup");
  const end = app.indexOf("function renderSession", start);
  assert.ok(start >= 0 && end > start, "dispatchSourceMarkup must exist");
  const dispatchSourceMarkup = runInNewContext(
    `const MAIN_CONVERSATION_ID = "main-agent-conversation"; ${app.slice(start, end)}; dispatchSourceMarkup`,
    { escape: (value: unknown) => String(value ?? "") },
  ) as (session: unknown) => string;
  const markup = dispatchSourceMarkup({ id: "run-1", dispatchedBy: "conversation-abc" });
  assert.match(markup, /所属对话/);
  assert.match(markup, /data-open-conversation="conversation-abc"/);
  assert.doesNotMatch(dispatchSourceMarkup({ id: "run-2", dispatchedBy: "main-agent-conversation" }), /来自主对话/);
  // A conversation view has no parent line, and a run with no parent has none either.
  // 对话视图没有所属对话行；没有父对话的 Run 也没有。
  assert.equal(dispatchSourceMarkup({ id: "conversation-a", kind: "conversation", dispatchedBy: "conversation-a" }), "");
  assert.equal(dispatchSourceMarkup({ id: "run-3" }), "");
});

test("the audit shows the history a turn searched", async () => {
  const audit = await read("audit.js");
  const auditCss = await read("audit.css");
  assert.match(audit, /turn\.historySearches/);
  assert.match(audit, /历史检索/);
  assert.match(audit, /全部对话/);
  assert.match(auditCss, /\.au-assembly-searches/);
});

test("the combined model/effort picker lists only the gateway's declared levels in one column", async () => {
  const app = await read("app.js");
  const css = await read("redesign.css");
  const start = app.indexOf("const EFFORT_LEVEL_KEYS = {");
  const mid = app.indexOf("/* ---------- Composer model and effort", start);
  const markupStart = app.indexOf("function effortShortLabel");
  const markupEnd = app.indexOf("function composerChoiceAriaLabel", markupStart);
  assert.ok(start >= 0 && mid > start, "the effort label map must live before the composer");
  assert.ok(markupStart >= 0 && markupEnd > markupStart, "the combined choice markup helpers must exist");
  const labels: Record<string, string> = {
    "composer-select-model": "选择模型",
    "composer-select-effort": "选择强度",
    "composer-choice-current": "当前选择",
    "effort-level-none": "无",
    "effort-level-off": "关闭",
    "effort-level-minimal": "极简",
    "effort-level-low": "低",
    "effort-level-medium": "中",
    "effort-level-high": "高",
    "effort-level-xhigh": "极高",
    "effort-level-max": "最高",
    "effort-level-ultra": "极限",
    "effort-level-persistent": "持久",
  };
  const state: {
    config: { config: { mainAgentModel?: string; mainAgentEffort?: string } };
    modelOptionDefaults: { model: string; effort: string };
    gateways: Array<{ id: string; models: Array<{ id: string; reasoningLevels: string[] }> }>;
  } = {
    config: { config: { mainAgentModel: "deepseek/deepseek-v4.1-flash" } },
    modelOptionDefaults: { model: "", effort: "" },
    gateways: [{
      id: "magpie",
      models: [
        { id: "deepseek/deepseek-v4.1-flash", reasoningLevels: ["none", "low", "high", "max"] },
        { id: "openai/gpt-6.1-terra", reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
        { id: "gateway/no-reasoning", reasoningLevels: [] },
      ],
    }],
  };
  let selectable = [
    { value: "deepseek/deepseek-v4.1-flash", label: "deepseek/deepseek-v4.1-flash" },
    { value: "openai/gpt-6.1-terra", label: "openai/gpt-6.1-terra" },
  ];
  const choice = runInNewContext(
    `${app.slice(start, mid)}\n${app.slice(markupStart, markupEnd)}; ({ effortLevelLabel, modelChoiceId, declaredReasoningLevelsFor, composerChoiceModelMarkup, composerChoiceEffortMarkup, composerChoiceLabels, effectiveComposerChoice })`,
    {
      state,
      selectableModels: () => selectable,
      t: (key: string) => labels[key] || key,
      escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
    },
  ) as {
    effortLevelLabel: (level: string) => string;
    modelChoiceId: (value: string) => string;
    declaredReasoningLevelsFor: (model: string) => string[];
    composerChoiceModelMarkup: (choice: { model: string; effort: string }) => string;
    composerChoiceEffortMarkup: (choice: { model: string; effort: string }) => string;
    composerChoiceLabels: (choice: { model: string; effort: string }) => { model: string; effort: string; fullEffort: string };
    effectiveComposerChoice: (choice: { model: string; effort: string }) => { model: string; effort: string };
  };
  const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(choice.declaredReasoningLevelsFor("deepseek/deepseek-v4.1-flash")), ["none", "low", "high", "max"]);
  assert.deepEqual(plain(choice.declaredReasoningLevelsFor("profile::magpie::openai/gpt-6.1-terra")), ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  assert.deepEqual(plain(choice.declaredReasoningLevelsFor("gateway/no-reasoning")), []);
  assert.equal(choice.modelChoiceId("profile::magpie::openai/gpt-6.1-terra"), "openai/gpt-6.1-terra");
  assert.equal(choice.effortLevelLabel("low"), "低 · low");
  assert.equal(choice.effortLevelLabel("persistent"), "持久 · persistent");
  const markup = choice.composerChoiceEffortMarkup({ model: "deepseek/deepseek-v4.1-flash", effort: "" });
  // The list is exactly the gateway's four declared levels; the first is checked
  // when nothing is saved, and no undeclared or mapped level is offered.
  // 列表恰好是网关声明的四档；未保存时勾选第一档，不提供任何未声明或映射档位。
  assert.match(markup, /role="radio" aria-checked="true" data-composer-choice-effort="none" tabindex="0"><span class="composer-choice-item-label">无 · none<\/span>/);
  assert.equal((markup.match(/role="radio"/g) || []).length, 4, "only the four gateway-declared levels");
  for (const level of ["none", "low", "high", "max"]) assert.match(markup, new RegExp(`data-composer-choice-effort="${level}"`));
  for (const level of ["off", "minimal", "medium", "xhigh", "ultra", "persistent"]) assert.doesNotMatch(markup, new RegExp(`data-composer-choice-effort="${level}"`));
  assert.doesNotMatch(markup, /data-composer-choice-effort=""/);
  assert.doesNotMatch(markup, /composer-choice-group-label|模型声明|可能映射|Provider 可能/);
  assert.doesNotMatch(markup, /使用模型默认|默认模型/);
  // Feature-like declared levels such as ultra and persistent appear only when
  // the gateway declares them for that model.
  // ultra、persistent 这类功能型档位只在网关为该模型声明时出现。
  const terraMarkup = choice.composerChoiceEffortMarkup({ model: "openai/gpt-6.1-terra", effort: "persistent" });
  assert.match(terraMarkup, /aria-checked="true" data-composer-choice-effort="persistent"[^>]*><span class="composer-choice-item-label">持久 · persistent<\/span>/);
  assert.match(terraMarkup, /data-composer-choice-effort="ultra"[^>]*><span class="composer-choice-item-label">极限 · ultra<\/span>/);
  assert.equal((terraMarkup.match(/role="radio"/g) || []).length, 8, "all eight gateway-declared levels");
  // Saved levels the gateway does not declare for this model fall back to the
  // first declared level instead of being shown as a mapped choice.
  // 已保存但网关未为该模型声明的档位回退到第一档，不展示为映射选择。
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "deepseek/deepseek-v4.1-flash", effort: "ultra" })), { model: "deepseek/deepseek-v4.1-flash", effort: "none" });
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "deepseek/deepseek-v4.1-flash", effort: "custom" })), { model: "deepseek/deepseek-v4.1-flash", effort: "none" });
  assert.equal(choice.composerChoiceEffortMarkup({ model: "deepseek/deepseek-v4.1-flash", effort: "custom" }), markup);
  assert.equal(choice.composerChoiceEffortMarkup({ model: "gateway/no-reasoning", effort: "" }), "", "a model declaring no levels renders no effort rows");
  const modelMarkup = choice.composerChoiceModelMarkup({ model: "", effort: "" });
  assert.equal((modelMarkup.match(/role="radio"/g) || []).length, 2, "two selectable models, with no empty default row");
  assert.doesNotMatch(modelMarkup, /data-composer-choice-model=""/);
  assert.doesNotMatch(modelMarkup, /默认模型|使用模型默认|当前选择/);
  assert.match(modelMarkup, /aria-checked="true" data-composer-choice-model="deepseek\/deepseek-v4\.1-flash" tabindex="0"><span class="composer-choice-item-label">deepseek\/deepseek-v4\.1-flash<\/span>/);
  assert.match(modelMarkup, /data-composer-choice-model="openai\/gpt-6\.1-terra"[^>]*><span class="composer-choice-item-label">openai\/gpt-6\.1-terra<\/span>/);
  // A profile:: reference matches the bare model-id row: no duplicate current row.
  // profile:: 引用与裸模型 ID 行匹配：不再多出一行“当前选择”。
  selectable = [{ value: "profile::magpie::openai/gpt-6.1-terra", label: "openai/gpt-6.1-terra" }];
  const profileMarkup = choice.composerChoiceModelMarkup({ model: "openai/gpt-6.1-terra", effort: "max" });
  assert.equal((profileMarkup.match(/role="radio"/g) || []).length, 1, "the current raw id matches the profile-pinned row without a duplicate row");
  assert.match(profileMarkup, /aria-checked="true" data-composer-choice-model="profile::magpie::openai\/gpt-6\.1-terra"[^>]*><span class="composer-choice-item-label">openai\/gpt-6\.1-terra<\/span>/);
  assert.deepEqual(plain(choice.composerChoiceLabels({ model: "profile::magpie::openai/gpt-6.1-terra", effort: "max" })), { model: "openai/gpt-6.1-terra", effort: "最高", fullEffort: "最高 · max" });
  selectable = [
    { value: "deepseek/deepseek-v4.1-flash", label: "deepseek/deepseek-v4.1-flash" },
    { value: "openai/gpt-6.1-terra", label: "openai/gpt-6.1-terra" },
  ];
  assert.match(choice.composerChoiceModelMarkup({ model: "outside/model", effort: "" }), /aria-checked="true" data-composer-choice-model="outside\/model"[^>]*><span class="composer-choice-item-label">outside\/model<\/span>/);
  assert.match(choice.composerChoiceModelMarkup({ model: "profile::codex::outside/model", effort: "" }), /aria-checked="true" data-composer-choice-model="profile::codex::outside\/model"[^>]*><span class="composer-choice-item-label">outside\/model<\/span>/);
  // Effective choice: saved choice, configured default, /api/options default,
  // then the first model and its first level; nothing known yields prompts.
  // 生效选择：保存的选择、配置默认值、/api/options 默认值、第一个模型及其第一档；
  // 全无信息时显示提示文案。
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "", effort: "" })), { model: "deepseek/deepseek-v4.1-flash", effort: "none" });
  assert.deepEqual(plain(choice.composerChoiceLabels({ model: "", effort: "" })), { model: "deepseek/deepseek-v4.1-flash", effort: "无", fullEffort: "无 · none" });
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "openai/gpt-6.1-terra", effort: "max" })), { model: "openai/gpt-6.1-terra", effort: "max" });
  state.config = { config: { mainAgentModel: "deepseek/deepseek-v4.1-flash", mainAgentEffort: "high" } };
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "", effort: "" })), { model: "deepseek/deepseek-v4.1-flash", effort: "high" });
  assert.match(choice.composerChoiceEffortMarkup({ model: "", effort: "" }), /aria-checked="true" data-composer-choice-effort="high"[^>]*><span class="composer-choice-item-label">高 · high<\/span>/);
  state.config = { config: {} };
  state.modelOptionDefaults = { model: "openai/gpt-6.1-terra", effort: "max" };
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "", effort: "" })), { model: "openai/gpt-6.1-terra", effort: "max" });
  assert.match(choice.composerChoiceModelMarkup({ model: "", effort: "" }), /aria-checked="true" data-composer-choice-model="openai\/gpt-6\.1-terra"/);
  state.modelOptionDefaults = { model: "", effort: "" };
  selectable = [];
  assert.deepEqual(plain(choice.effectiveComposerChoice({ model: "", effort: "" })), { model: "", effort: "" });
  assert.equal(choice.composerChoiceModelMarkup({ model: "", effort: "" }), "", "no model row is rendered when no model is known");
  assert.deepEqual(plain(choice.composerChoiceLabels({ model: "", effort: "" })), { model: "选择模型", effort: "选择强度", fullEffort: "选择强度" });
  // A gateway that declares nothing yields no effort rows and no guessed levels.
  // 网关什么都没声明时不显示任何强度行，也不猜测档位。
  state.gateways = [];
  assert.deepEqual(plain(choice.declaredReasoningLevelsFor("any-model")), []);
  assert.equal(choice.composerChoiceEffortMarkup({ model: "openai/gpt-6.1-terra", effort: "" }), "");
  // One trigger opens one single-column popover with model and effort sections.
  // 一个触发器打开单列弹层，里面纵向排列模型与强度分区。
  assert.match(css, /\.composer-choice-trigger\s*\{[^}]*height:\s*34px/);
  assert.match(css, /\.composer-choice-trigger\s*\{[^}]*border:\s*1px solid transparent/);
  assert.match(css, /\.composer-choice-menu\s*\{[^}]*width:\s*292px/);
  assert.match(css, /\.composer-choice-menu\s*\{[^}]*max-height:/);
  assert.match(css, /\.composer-choice-item\[aria-checked="true"\]/);
  // Mapped-level groups and the provider-mapping caveat no longer exist.
  // 映射分组与“Provider 可能映射”说明已移除。
  assert.doesNotMatch(css, /composer-effort-caveat|composer-choice-group-label/);
  assert.doesNotMatch(app, /composer-effort-caveat|effort-group-other|effort-group-declared|effort-group-known/);
  const index = await read("index.html");
  assert.doesNotMatch(index, /composer-effort-caveat|aria-describedby="composer-effort-caveat"/);
  assert.match(index, /id="composer-choice-model-label"[^>]*data-i18n="composer-select-model"[^>]*>选择模型</);
  assert.match(index, /id="composer-choice-effort-label"[^>]*data-i18n="composer-select-effort"[^>]*>选择强度</);
  assert.doesNotMatch(index, /默认模型|使用模型默认/);
});

test("a backlog of failed follow-ups is one summary row that expands to its cards", async () => {
  const app = await read("app.js");
  const css = await read("components.css");
  const start = app.indexOf("function isFailureCard");
  const end = app.indexOf("async function decideOpportunity", start);
  assert.ok(start >= 0 && end > start, "the opportunity markup must exist");
  const opportunity = runInNewContext(
    `${app.slice(start, end)}; ({ opportunitiesMarkup })`,
    {
      escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
      plainPreview: (value: unknown) => String(value ?? ""),
      state: { locale: "zh-CN" },
    },
  ) as { opportunitiesMarkup: (cards: unknown[], expanded: boolean) => string };
  const failures = [
    { id: "f1", source: "failed_task", title: "任务需要跟进：任务已取消", whyNow: "任务 64de 在 08:46 被取消。" },
    { id: "f2", source: "failed_task", title: "任务需要跟进：Worker 执行失败。", whyNow: "任务 8c54 执行失败。" },
    { id: "f3", source: "failed_task", title: "任务需要跟进：这次任务没有完成，但没有记录到具体原因。", whyNow: "任务 1649 执行失败。" },
  ];
  const collapsed = opportunity.opportunitiesMarkup(failures, false);
  // Three alerts become one row; the newest title loses the source prefix it
  // shares with the row's own label. The cards stay in the DOM behind `hidden`
  // so aria-controls resolves and toggling needs no rebuild.
  // 三条通知变成一行；最新标题去掉与行标签重复的来源前缀。卡片以 `hidden` 留在 DOM 中，
  // 这样 aria-controls 有目标，切换也不必重建。
  assert.match(collapsed, /data-toggle-opportunities/);
  assert.match(collapsed, /aria-expanded="false"/);
  assert.match(collapsed, /aria-controls="opportunity-failure-cards"/);
  assert.match(collapsed, /3 条待处理/);
  assert.match(collapsed, /最新：任务已取消/);
  assert.doesNotMatch(collapsed, /最新：任务需要跟进/);
  assert.match(collapsed, /展开/);
  assert.match(collapsed, /id="opportunity-failure-cards" hidden/);
  assert.equal((collapsed.match(/class="opportunity-card(?!s)/g) || []).length, 3);
  // The chip already says 任务跟进; the card title no longer repeats it.
  // 芯片已经写着“任务跟进”；卡片标题不再重复。
  assert.match(collapsed, /<b>任务已取消<\/b>/);
  assert.doesNotMatch(collapsed, /<b>任务需要跟进：/);
  const expanded = opportunity.opportunitiesMarkup(failures, true);
  assert.match(expanded, /aria-expanded="true"/);
  assert.match(expanded, /收起/);
  assert.match(expanded, /id="opportunity-failure-cards">/);
  assert.equal((expanded.match(/class="opportunity-card(?!s)/g) || []).length, 3);
  assert.match(expanded, /data-accept-opportunity="f1"/);
  assert.match(expanded, /data-open-failure-settings/);
  // A failure card's why-line is said once: the raw ISO stamp becomes local
  // time, and a trailing sentence that exactly restates the title is dropped;
  // an unrecognised structure is kept as written, and an all-title why-line
  // disappears instead of repeating the heading.
  // 失败卡的 why 行只说一遍：原始 ISO 变成当地时间，完全复述标题的结尾句删除；不认识
  // 的结构原样保留；整段等于标题时不渲染 why 行。
  const noisy = opportunity.opportunitiesMarkup([{
    id: "f4", source: "failed_task", title: "任务需要跟进：任务已取消",
    whyNow: "任务 64de5418-c0d 在 2026-11-19T08:46:44.853Z 被取消。任务已取消",
  }], true);
  assert.doesNotMatch(noisy, /2026-11-19T08:46:44\.853Z/);
  assert.doesNotMatch(noisy, /被取消。任务已取消/);
  // A trailing "。" in whyNow leaves an empty split segment; the restatement
  // before it must still be removed.
  // whyNow 末尾的"。"会留下空分段；在它之前的复述仍应被删除。
  const noisyWithPeriod = opportunity.opportunitiesMarkup([{
    id: "f7", source: "failed_task", title: "任务需要跟进：Worker 执行失败。",
    whyNow: "任务 8c54bba4-bf1 在 2026-11-19T08:40:24.059Z 执行失败。Worker 执行失败。",
  }], true);
  assert.doesNotMatch(noisyWithPeriod, /执行失败。Worker 执行失败/);
  assert.doesNotMatch(noisyWithPeriod, /2026-11-19T08:40:24\.059Z/);
  const foreign = opportunity.opportunitiesMarkup([{
    id: "f5", source: "failed_task", title: "任务需要跟进：Worker 执行失败。",
    whyNow: "这条失败记录由旧版本写入，没有保存具体原因。",
  }], true);
  assert.match(foreign, /这条失败记录由旧版本写入，没有保存具体原因。/);
  const onlyTitle = opportunity.opportunitiesMarkup([{
    id: "f6", source: "failed_task", title: "任务需要跟进：任务已取消", whyNow: "任务已取消",
  }], true);
  assert.doesNotMatch(onlyTitle, /class="opportunity-why"/);
  // One failure is information, not a wall: it keeps its card and actions.
  // 单条失败是信息而不是墙：保留卡片与操作。
  const single = opportunity.opportunitiesMarkup([failures[0]], false);
  assert.doesNotMatch(single, /data-toggle-opportunities/);
  assert.match(single, /class="opportunity-card is-failure"/);
  assert.match(single, /id="opportunity-failure-cards">/);
  // Non-failure opportunities stay visible even while failures collapse.
  // 非失败的机会在失败收起时仍然可见。
  const mixed = opportunity.opportunitiesMarkup([{ id: "d1", source: "deadline", title: "临近承诺", whyNow: "交付在周五。" }, ...failures], false);
  assert.match(mixed, /data-toggle-opportunities/);
  assert.match(mixed, /class="opportunity-card"[\s\S]*临近承诺/);
  assert.ok(mixed.indexOf('data-accept-opportunity="d1"') < mixed.indexOf('id="opportunity-failure-cards"'), "the deadline card precedes the hidden failure wrapper");
  assert.equal((mixed.match(/class="opportunity-card(?!s)/g) || []).length, 4);
  assert.match(css, /\.opportunity-summary\s*\{[^}]*grid-template-columns:\s*24px/);
  assert.match(css, /\.opportunity-summary \.opportunity-icon\s*\{[^}]*color:\s*#a75850/);
  assert.match(css, /\.opportunity-summary[^}]*aria-expanded="true"[^}]*rotate\(-135deg\)/);
  assert.match(css, /\.opportunity-cards\s*\{[^}]*display:\s*grid/);
  assert.match(css, /\.opportunity-cards--failures\s*\{[^}]*max-height:\s*min\(52vh/);
  assert.match(css, /\.opportunity-summary-action::after\s*\{[^}]*border-right/);
});

test("a completed turn keeps its byline on the left, while a failure keeps its colored word", async () => {
  const app = await read("app.js");
  const css = await read("components.css");
  const start = app.indexOf("const LOG_STATUS = {");
  const end = app.indexOf("function displayAgentTitle", start);
  assert.ok(start >= 0 && end > start, "turnLogMarkup must exist");
  const markup = runInNewContext(`${app.slice(start, end)}; turnLogMarkup`, {
    escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
    richText: (value: unknown) => String(value ?? ""),
    plainPreview: (value: unknown) => String(value ?? ""),
    time: () => "14:13",
    welcomeMarkup: () => "welcome",
  }) as (session: unknown) => string;
  const completed = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{ id: "t", kind: "turn", input: "问", status: "completed", startedAt: "2026-11-19T06:13:15.500Z", durationMs: 66_136, journaled: true, toolCalls: [], spawnedRuns: [], reply: "答。" }],
  });
  // Routine completion keeps its word and color, but the whole byline is
  // clustered on the left instead of sending the state to the right edge.
  // 正常完成保留状态词与颜色，但整条署名聚在左侧，而不是把状态送到右缘。
  assert.match(completed, /class="log-entry-kicker">clone-ai<\/span><span class="log-entry-meta"><span class="log-badge log-badge--ok">完成<\/span><small>14:13 · 66\.1 s/);
  assert.match(css, /\.log-badge--ok\s*\{[^}]*color:\s*var\(--success\)/);
  const failed = markup({
    id: "chat", kind: "conversation", messages: [],
    turns: [{ id: "t2", kind: "turn", input: "问", status: "failed", startedAt: "2026-11-19T06:13:15.500Z", journaled: true, toolCalls: [], spawnedRuns: [], error: "boom" }],
  });
  assert.match(failed, /log-badge--bad/);
  assert.match(failed, /失败/);
  // The state and time stay together on the left.
  // 状态与时间一起留在左侧。
  assert.match(css, /\.log-entry-meta\s*\{[^}]*margin-left:\s*0/);
});

test("the composer prefers the daemon's per-conversation choice over local storage", async () => {
  const app = await read("app.js");
  const start = app.indexOf("const TURN_CHOICE_STORAGE");
  const end = app.indexOf("function writeTurnChoice", start);
  assert.ok(start >= 0 && end > start, "readTurnChoice must exist");
  const readChoice = runInNewContext(
    `${app.slice(start, end)}; readTurnChoice`,
    {
      state: { turnChoices: { "conversation-1": { model: "served-model", effort: "high" } } },
      localStorage: { getItem: () => JSON.stringify({ model: "stale-model", effort: "low" }) },
    },
  ) as (id: string) => { model: string; effort: string };
  const served = readChoice("conversation-1");
  assert.equal(served.model, "served-model");
  assert.equal(served.effort, "high");
  const fallback = readChoice("conversation-2");
  assert.equal(fallback.model, "stale-model", "local storage is the fallback cache");
  assert.equal(fallback.effort, "low");
});

test("the user's bubble says who spoke by placement, not by an overline", async () => {
  const css = await read("components.css");
  assert.match(css, /\.turn-query-who\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.turn-query-bubble\s*\{[^}]*font-size:\s*14px[^}]*line-height:\s*1\.7/);
  assert.match(css, /\.turn-query-bubble\s*\{[^}]*padding:\s*9px 13px 10px/);
});

test("every MCP server is a jump row, even when it declares one tool", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function toolsRiskLabel");
  const end = app.indexOf("async function refreshToolsCatalog", start);
  assert.ok(start >= 0 && end > start, "renderToolsCatalog must exist");
  const host = { innerHTML: "" };
  const summary = { textContent: "" };
  const render = runInNewContext(
    `const state = { toolsCatalog: null, toolsStack: [] };
     ${app.slice(start, end)};
     renderToolsCatalog`,
    {
      state: { toolsCatalog: null, toolsStack: [] },
      $: (id: string) => (id === "tools-catalog" ? host : id === "tools-summary" ? summary : null),
      escape: (value: unknown) => String(value ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      t: (key: string) => key,
    },
  ) as (catalog: unknown) => void;
  const tool = (name: string) => ({ name, risk: "read", description: `Read ${name}.` });
  render({
    servers: [
      { id: "tiny", enabled: true, transport: "stdio", tools: [tool("read_a")] },
      { id: "large", enabled: true, transport: "stdio", tools: [tool("tool1"), tool("tool2"), tool("tool3"), tool("tool4"), tool("tool5")] },
    ],
    mcpErrors: [],
    skills: [],
    skillRoots: ["/home/owner/.clone/skills"],
    rejectedSkills: [],
  });
  // A single tool is still a jump: the list never prints a tool body.
  // 只有一个工具也仍然跳转：列表从不打印工具正文。
  assert.match(host.innerHTML, /data-tool-detail="tiny"/);
  assert.match(host.innerHTML, /data-tool-detail="large"/);
  assert.match(host.innerHTML, /1 tools-tools/);
  assert.match(host.innerHTML, /5 tools-tools/);
  assert.doesNotMatch(host.innerHTML, /tiny\.read_a/);
  assert.doesNotMatch(host.innerHTML, /<details class="tool-list"/);
  // The empty skills category points at its own market.
  // 空的技能分类指向自己的市场。
  assert.match(host.innerHTML, /tools-no-skills/);
  assert.match(host.innerHTML, /data-tools-market="skills"/);
});

test("a server detail page turns Args into a table and a marketplace entry into typed fields", async () => {
  const app = await read("app.js");
  const formatSource = await read("tool-format.js");
  const start = app.indexOf("function toolsRiskLabel");
  const end = app.indexOf("async function refreshToolsCatalog", start);
  assert.ok(start >= 0 && end > start, "the tools detail renderers must exist");
  const sandbox: Record<string, unknown> = {
    state: { toolsCatalog: null, toolsView: null, toolsRegistry: [], toolsMarketResults: [], toolsMarketTotal: 0, toolsMarketQuery: "", toolsMarketLoading: false, toolsMarketError: null, locale: "zh-CN" },
    window: {},
    $: () => null,
    escape: (value: unknown) => String(value ?? "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    t: (key: string) => key,
  };
  runInNewContext(formatSource, sandbox);
  sandbox.CloneToolFormat = (sandbox.window as { CloneToolFormat?: unknown }).CloneToolFormat;
  const detail = runInNewContext(
    `${app.slice(start, end)}; ({ serverDetailMarkup, marketDetailMarkup })`,
    sandbox,
  ) as { serverDetailMarkup: (server: unknown) => string; marketDetailMarkup: (entry: unknown) => string };
  const serverDetailMarkup = detail.serverDetailMarkup;
  const server = serverDetailMarkup({
    id: "agent-tools",
    enabled: true,
    transport: "stdio",
    tools: [{
      name: "search_text",
      risk: "read",
      description: "Search files under a directory and return matching lines. Args: {\"query\": string, \"maxResults\"?: number (default 50)}. Skips .git.",
    }],
  });
  assert.match(server, /data-tools-back/);
  assert.match(server, /<code>search_text<\/code>/);
  assert.match(server, /<code>query<\/code>/);
  assert.match(server, /<code>string<\/code>/);
  assert.match(server, /tool-param-required/);
  assert.match(server, /tools-param-default/);
  assert.equal(server.includes("Args:"), false, "the raw Args block must not reach the page");
  assert.match(server, /Search files under a directory and return matching lines/);

  const marketDetailMarkup = detail.marketDetailMarkup;
  const market = marketDetailMarkup({
    id: "filesystem",
    name: { "zh-CN": "文件系统", en: "Filesystem" },
    summary: { "zh-CN": "读写你指定的目录。", en: "Read and write your directories." },
    package: "@modelcontextprotocol/server-filesystem@2.4.0",
    vendor: "official",
    tags: [],
    inputs: [
      { key: "directory", kind: "paths", required: true, label: { "zh-CN": "允许访问的目录", en: "Allowed directories" }, placeholder: "/Users/you/Documents" },
      { key: "readOnly", kind: "toggle", arg: "--read-only", defaultChecked: true, label: { "zh-CN": "只读", en: "Read-only" } },
    ],
  });
  assert.match(market, /data-market-input="directory"/);
  assert.match(market, /data-market-input="readOnly"[^>]*checked/);
  assert.match(market, /id="tool-market-probe"/);
  // The install button is clickable before a probe: a disabled button swallows
  // the click, so the owner sees nothing and cannot learn the required step.
  // The handler answers with "probe first" instead.
  // 安装按钮在探测前也可点击：禁用按钮会吞掉点击，所有者看不到任何反应，也学不到下一步；
  // 处理器改为回答"请先探测"。
  assert.match(market, /id="tool-market-install"/);
  assert.doesNotMatch(market, /id="tool-market-install" disabled/);
  assert.match(app, /tools-install-probe-first/);
  assert.match(market, /@modelcontextprotocol\/server-filesystem@2\.4\.0/);
  assert.match(market, /data-tools-back/);
});

test("install controls stay clickable while a probe or install runs", async () => {
  const app = await read("app.js");
  const locale = await readFile(join(process.cwd(), "src", "desktop", "ui-locale.ts"), "utf8");
  const between = (start: string, end: string): string => {
    const from = app.indexOf(start);
    const to = app.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `${start} .. ${end} must exist`);
    return app.slice(from, to);
  };
  // Disabling an install control is the reported defect: the click is swallowed
  // and the owner sees no response. Busy marks refuse a second action with a
  // visible message while the button stays live.
  // 禁用安装控件正是被报告的问题：点击被吞掉，所有者看不到任何反应。忙碌标记在按钮保持
  // 可用的同时，用可见提示拒绝第二次操作。
  const installFlow = between("async function probeInstall", "async function installSkillFromUi");
  assert.doesNotMatch(installFlow, /\.disabled\s*=/);
  assert.match(installFlow, /beginBusy\(/);
  const skillFlow = between("async function installSkillFromUi", "async function removeSkillFromUi");
  assert.doesNotMatch(skillFlow, /\.disabled\s*=/);
  assert.match(skillFlow, /beginBusy\(/);
  const cloudflaredFlow = between("async function installCloudflared", "async function stopWhatsAppTunnel");
  assert.doesNotMatch(cloudflaredFlow, /\.disabled\s*=/);
  assert.match(cloudflaredFlow, /beginBusy\(/);
  assert.match(locale, /"tools-install-busy"/);
  assert.doesNotMatch(app, /id="tool-market-install"[^>]*\bdisabled\b/);
  assert.doesNotMatch(app, /id="tool-install-confirm"[^>]*\bdisabled\b/);
});

test("marketplace cards install directly, manage an installed server, and count both states", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function renderMarketResults");
  const end = app.indexOf("async function refreshToolsMarket", start);
  assert.ok(start >= 0 && end > start, "renderMarketResults must exist");
  const host = { innerHTML: "", textContent: "" };
  const count = { innerHTML: "", textContent: "" };
  const sandbox = {
    state: {
      locale: "zh-CN",
      toolsCatalog: { servers: [{ id: "playwright" }] },
      toolsMarketResults: [
        { id: "filesystem", name: { "zh-CN": "文件系统", en: "Filesystem" }, summary: { "zh-CN": "读写", en: "Read/write" }, package: "a@1.0.0", vendor: "official", inputs: [{ key: "directory", required: true }], defaultRisk: "write" },
        { id: "memory", name: { "zh-CN": "记忆", en: "Memory" }, summary: { "zh-CN": "记忆", en: "Memory" }, package: "b@1.0.0", vendor: "official", inputs: [], defaultRisk: "write" },
        { id: "playwright", name: { "zh-CN": "浏览器", en: "Browser" }, summary: { "zh-CN": "浏览器", en: "Browser" }, package: "c@1.0.0", vendor: "microsoft", inputs: [], defaultRisk: "network" },
      ],
      toolsMarketTotal: 3,
      toolsMarketQuery: "",
      toolsMarketLoaded: true,
      toolsMarketLoading: false,
      toolsMarketError: null,
    },
    $: (id: string) => id === "tools-market-results" ? host : id === "tools-market-count" ? count : null,
    t: (key: string) => key === "tools-market-count-mixed" ? "mixed {available}/{installed}" : key,
    escape: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    registryText: (value: unknown) => (typeof value === "object" && value !== null ? (value as Record<string, string>)["zh-CN"] : String(value ?? "")),
  };
  const rendered = runInNewContext(
    `${app.slice(start, end)}; ({ renderMarketResults })`,
    sandbox,
  ) as { renderMarketResults: () => void };
  rendered.renderMarketResults();
  // Every uninstalled card offers 安装; an entry needing a value opens the
  // install page, while an input-free entry installs from the card.
  // 每个未安装卡片都提供“安装”；需要值的条目打开安装页，无需输入的条目从卡片直装。
  assert.match(host.innerHTML, /data-market-install-card="memory"/);
  assert.match(host.innerHTML, /data-market-install-card="filesystem"[^>]*data-market-needs-input="1"/);
  // An installed entry has a management entry, not a dead badge.
  // 已安装条目有管理入口，而不是一个死徽章。
  assert.match(host.innerHTML, /data-market-manage="playwright"/);
  assert.match(host.innerHTML, /tools-market-manage/);
  assert.match(host.innerHTML, /tools-market-installed/);
  assert.equal(count.textContent, "mixed 2/1");
});

test("a running turn shows elapsed progress without tool activity", async () => {
  const app = await read("app.js");
  const css = await read("components.css");
  const start = app.indexOf("function logElapsed");
  const end = app.indexOf("function logResultMarkup", start);
  assert.ok(start >= 0 && end > start, "the live activity renderer must exist");
  const sandbox = {
    escape: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  };
  const rendered = runInNewContext(
    `${app.slice(start, end)}; ({ logLiveMarkup })`,
    sandbox,
  ) as { logLiveMarkup: (entry: unknown) => string };
  const running = rendered.logLiveMarkup({
    startedAt: new Date(Date.now() - 65_000).toISOString(),
    toolCalls: [{ name: "dispatch_task", inputSummary: '{"objective":"secret work","acceptanceCriteria":["do it"]}', isError: false, durationMs: 20 }],
  });
  assert.match(running, /正在执行/);
  assert.match(running, /已运行 1 分 5 秒/);
  assert.doesNotMatch(running, /次工具调用|dispatch_task|acceptanceCriteria|secret work|\{|\}/);
  const thinking = rendered.logLiveMarkup({ startedAt: new Date().toISOString(), toolCalls: [] });
  assert.match(thinking, /正在执行/);
  assert.doesNotMatch(thinking, /正在思考|工具调用/);
  assert.match(css, /\.log-live\s*\{/);
});

test("the settings tools section ships two categories, a detail host and both markets", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  const css = await read("components.css");
  assert.match(html, /id="tools-list-view"/);
  assert.match(html, /id="tools-detail"/);
  assert.match(html, /id="tools-catalog"/);
  // The market is a jumped page now, not a static card.
  // 市场现在是跳转页，不再是静态卡片。
  assert.doesNotMatch(html, /id="tools-market-search"/);
  assert.doesNotMatch(html, /id="tool-install-card"/);
  assert.match(app, /\/api\/tools\/registry/);
  assert.match(app, /\/api\/tools\/probe-registry/);
  assert.match(app, /\/api\/tools\/install-registry/);
  assert.match(app, /\/api\/skills\/registry/);
  assert.match(app, /\/api\/skills\/install/);
  assert.match(app, /data-tools-market/);
  assert.match(app, /data-market-install-card/);
  assert.match(app, /data-market-manage/);
  assert.match(app, /tools-market-direct-body/);
  assert.match(app, /function installMarketCard/);
  assert.match(app, /data-tool-detail/);
  assert.match(app, /data-skill-detail/);
  assert.match(app, /data-skill-entry/);
  assert.match(app, /data-skill-remove/);
  assert.match(app, /data-tools-back/);
  assert.match(app, /function mcpMarketMarkup/);
  assert.match(app, /function skillMarketMarkup/);
  assert.match(app, /function skillDetailMarkup/);
  assert.match(app, /globalThis\.CloneToolFormat\?\.describeTool/);
  assert.match(css, /\.tool-category\s*\{/);
  assert.match(css, /\.tool-list-row\s*\{/);
  assert.match(css, /\.market-card\s*\{/);
  assert.match(css, /\.tool-params\s*\{/);
  assert.match(css, /\.tool-skill-body\s*\{/);
  // tool-format.js must load before app.js: the settings page reads the parser.
  // tool-format.js 必须先于 app.js 加载：设置页会读取解析器。
  const formatAt = html.indexOf('src="./tool-format.js"');
  const appAt = html.indexOf('src="./app.js"');
  assert.ok(formatAt >= 0 && appAt >= 0 && formatAt < appAt, "the formatter must load before app.js");
});

test("the skill pages install, read and remove only from the clone home", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function toolsRiskLabel");
  const end = app.indexOf("async function refreshToolsCatalog", start);
  assert.ok(start >= 0 && end > start, "the skill renderers must exist");
  const state = {
    locale: "zh-CN",
    toolsCatalog: { skills: [{ name: "weekly-review" }], skillRoots: ["/home/owner/.clone/skills"] },
    toolsStack: [],
    skillsMarketResults: [
      { name: "weekly-review", summary: { "zh-CN": "周复盘", en: "Weekly review" }, category: { "zh-CN": "复盘", en: "Review" }, installed: true },
      { name: "release-notes", summary: { "zh-CN": "发布说明", en: "Release notes" }, category: { "zh-CN": "研发", en: "Engineering" }, installed: false },
    ],
    skillsMarketTotal: 2,
    skillsMarketQuery: "",
    skillsMarketLoading: false,
    skillsMarketLoaded: true,
    skillsMarketError: null,
    skillDetails: new Map([
      ["weekly-review", { status: "ready", skill: { name: "weekly-review", description: "周复盘", allowedTools: ["read_file"], path: "/home/owner/.clone/skills/weekly-review/SKILL.md", body: "# 周复盘\n\n先找证据。" } }],
      ["workspace-skill", { status: "ready", skill: { name: "workspace-skill", description: "项目技能", allowedTools: [], path: "/Users/owner/project/.clone/skills/workspace-skill/SKILL.md", body: "# 项目技能" } }],
    ]),
  };
  const host = { innerHTML: "" };
  const count = { textContent: "" };
  const api = runInNewContext(
    `${app.slice(start, end)}; ({ skillEntryMarkup, skillDetailMarkup, renderSkillMarketResults })`,
    {
      state,
      $: (id: string) => (id === "skills-market-results" ? host : id === "skills-market-count" ? count : null),
      escape: (value: unknown) => String(value ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      t: (key: string) => key,
      richText: (value: unknown) => `<div class="rt">${String(value)}</div>`,
    },
  ) as {
    skillEntryMarkup: (entry: unknown) => string;
    skillDetailMarkup: (view: unknown) => string;
    renderSkillMarketResults: () => void;
  };

  const entry = {
    name: "release-notes",
    summary: { "zh-CN": "发布说明", en: "Release notes" },
    category: { "zh-CN": "研发", en: "Engineering" },
    allowedTools: ["git_log"],
    body: "# 发布说明\n\n分组。",
  };
  const installable = api.skillEntryMarkup(entry);
  assert.match(installable, /data-skill-install="release-notes"/);
  assert.match(installable, /tools-skill-allowed/);
  assert.match(installable, /# 发布说明/);
  assert.doesNotMatch(installable, /data-skill-remove/);

  const installedEntry = api.skillEntryMarkup({ ...entry, name: "weekly-review" });
  assert.match(installedEntry, /data-skill-detail="weekly-review"/);
  assert.doesNotMatch(installedEntry, /data-skill-install/);

  const detail = api.skillDetailMarkup({ kind: "skill", name: "weekly-review" });
  assert.match(detail, /data-skill-remove="weekly-review"/);
  assert.match(detail, /# 周复盘/);
  // A workspace skill is readable but never removed from here.
  // 工作区技能可读，但不从这里移除。
  const workspace = api.skillDetailMarkup({ kind: "skill", name: "workspace-skill" });
  assert.doesNotMatch(workspace, /data-skill-remove/);
  assert.match(api.skillDetailMarkup({ kind: "skill", name: "missing" }), /tools-skill-detail-loading/);

  api.renderSkillMarketResults();
  assert.match(host.innerHTML, /data-skill-entry="weekly-review"/);
  assert.match(host.innerHTML, /data-skill-entry="release-notes"/);
  assert.match(host.innerHTML, /market-installed/);
  assert.match(count.textContent, /skills-market-count/);
});

test("decisions from other tasks are docked in the current conversation", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function globalDecisionOwnRunIds");
  const end = app.indexOf("/**\n * The record of a finished run", start);
  assert.ok(start >= 0 && end > start, "the global decision renderers must exist");
  const state = {
    dashboard: {
      approvals: [{
        runId: "run-a",
        title: "另一个任务",
        stepId: "step-1",
        description: "The next step needs your approval.",
        scopes: [{ domain: "filesystem", access: "write", resource: "/tmp/report.md" }],
        reason: "这一步会写入文件。",
      }],
      reviews: [{
        runId: "run-r",
        title: "另一个结果",
        verification: { summary: "检查通过", unverifiedCriteria: [] },
        result: "已完成并附上证据。",
      }],
    },
  };
  const api = runInNewContext(
    `${app.slice(start, end)}; ({ globalApprovalMarkup, globalReviewMarkup })`,
    {
      state,
      escape: (value: unknown) => String(value ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
      richText: (value: unknown) => String(value),
      t: (key: string) => key,
    },
  ) as { globalApprovalMarkup: (session: unknown) => string; globalReviewMarkup: (session: unknown) => string };

  const session = { id: "main-agent-conversation", approvals: [{ runId: "own-run" }], reviews: [] };
  const approvals = api.globalApprovalMarkup(session);
  assert.match(approvals, /另一个任务/);
  assert.match(approvals, /data-approve="run-a"/);
  assert.match(approvals, /data-reject="run-a"/);
  assert.match(approvals, /filesystem:write/);
  assert.match(approvals, /这一步会写入文件/);
  // The selected task's own decision is not duplicated in the global card.
  // 当前任务自己的决定不会在全局卡片里重复。
  assert.equal(api.globalApprovalMarkup({ id: "task", approvals: [{ runId: "run-a" }] }), "");

  const reviews = api.globalReviewMarkup(session);
  assert.match(reviews, /另一个结果/);
  assert.match(reviews, /data-review="run-r"/);
  assert.match(reviews, /已完成并附上证据/);
  assert.equal(api.globalReviewMarkup({ id: "task", reviews: [{ runId: "run-r" }] }), "");
});

test("a model question renders choice buttons in the chat dock", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function questionMarkup(session)");
  const end = app.indexOf("/**\n * Pending decisions that belong to other task records", start);
  assert.ok(start >= 0 && end > start, "questionMarkup must exist");
  const state = {
    dashboard: {
      questions: [{
        id: "question-1",
        conversationId: "main-agent-conversation",
        question: "要我派这个任务吗？",
        allowOther: true,
        choices: [
          { id: "choice-1", label: "独立进程", description: "新进程执行" },
          { id: "choice-2", label: "塞进 lifespan" },
        ],
      }],
    },
  };
  const markup = runInNewContext(
    `${app.slice(start, end)}; questionMarkup`,
    {
      state,
      escape: (value: unknown) => String(value ?? "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    },
  ) as (session: unknown) => string;
  const session = { id: "main-agent-conversation", kind: "conversation" };
  const html = markup(session);
  assert.match(html, /要我派这个任务吗/);
  assert.match(html, /data-answer-question="question-1"/);
  assert.match(html, /data-question-choice="choice-1"/);
  assert.match(html, /独立进程/);
  assert.match(html, /新进程执行/);
  assert.match(html, /data-question-other="question-1"/);
  assert.match(html, /data-question-other-submit="question-1"/);
  // No free-text path when the question forbids it.
  // 问题禁止自由文本时不显示输入入口。
  state.dashboard.questions[0]!.allowOther = false;
  assert.doesNotMatch(markup(session), /data-question-other=/);
  state.dashboard.questions = [];
  assert.equal(markup(session), "");
});

test("the conversation outline toggle fits the reading column's gutter", async () => {
  const css = await read("components.css");
  const index = await read("index.html");
  // A labeled pill is content-sized: with the raw key it was 128 px wide and
  // covered the turn's 查看审计 link at the 1240 px default window. The toggle
  // is a compact icon; the label stays as the accessible name and the title.
  // 带文字的胶囊由内容撑开：原始键名下宽 128px，在 1240px 默认窗口会盖住回合的
  // 「查看审计」链接。按钮改为紧凑图标；文字保留为无障碍名称与 title。
  assert.match(css, /\.conversation-outline-toggle \{[^}]*width: 34px; height: 34px;/);
  assert.match(css, /\.conversation-outline-toggle \{[^}]*right: 28px; bottom: 152px;/);
  assert.match(css, /\.conversation-outline-toggle \{[^}]*border-radius: 50%;/);
  assert.match(css, /\.conversation-outline-toggle > span \{[^}]*clip-path: inset\(50%\);/);
  // The word appears beside the icon when a keyboard user focuses it.
  // 键盘用户聚焦时，文字显示在图标旁边。
  assert.match(css, /\.conversation-outline-toggle:focus-visible > span \{[^}]*clip-path: none;/);
  assert.match(index, /id="conversation-outline-toggle"[^>]*data-i18n="outline-toggle" data-i18n-attr="title"/);
  assert.match(index, /id="conversation-outline-toggle"[\s\S]*?<span data-i18n="outline-toggle">目录<\/span>/);
  // The panel keeps its 10 px gap above the 34 px button: 196 = 152 + 34 + 10.
  // 浮层与 34px 按钮之间保持 10px：196 = 152 + 34 + 10。
  assert.match(css, /\.conversation-outline \{[^}]*right: 28px; bottom: 196px;/);
  // When the workspace is narrower than the column (760 px) plus the icon's
  // footprint on both sides (2 × 62 px), the link reserves its lane.
  // 工作区窄于阅读栏（760px）加上图标两侧占地（2 × 62px）时，链接让出这条车道。
  assert.match(css, /\.workspace \{ container-type: inline-size; \}/);
  assert.match(css, /@container \(max-width: 884px\) \{\s*body:has\(#conversation-outline-toggle:not\(\[hidden\]\)\) \.log-basis-open \{ margin-right: 44px; \}/);
});

test("richText renders Markdown blockquotes and streaming closes an open code fence", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const helpers = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; ({ richText, streamingRichText })`) as {
    richText: (value: string) => string;
    streamingRichText: (value: string) => string;
  };
  const quoted = helpers.richText("前文\n> 引用一行\n\n结束");
  // Blockquotes are a semantic <blockquote> block now, not a div row split by <br>.
  // 引用现在是语义化的 <blockquote> 块，不再是靠 <br> 拆开的 div 行。
  assert.match(quoted, /<blockquote class="md-quote"><p>引用一行<\/p><\/blockquote>/);
  assert.doesNotMatch(quoted, /&gt; 引用一行/);
  const partial = helpers.streamingRichText("```js\nconst a = 1;");
  assert.match(partial, /<pre class="md-code"><code>const a = 1;<\/code><\/pre>/);
  assert.match(app, /target\.innerHTML = streamingRichText\(reply\);/);
  const css = await read("redesign.css");
  assert.match(css, /\.md-quote\s*\{/);
  assert.match(css, /\.clone-text\.is-streaming::after\s*\{/);
});

test("richText keeps hard-wrapped list items inside one semantic list item", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const { richText } = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; ({ richText })`) as {
    richText: (value: string) => string;
  };

  // Indented and lazy continuation lines belong to the same item; the old
  // line-by-line pass let them fall out to column zero. 缩进续行与懒惰续行都属于同一
  // 列表项；旧的逐行渲染会让它们掉到第 0 列。
  const wrapped = richText("1. 第一项\n   缩进续行\n普通续行\n2. 第二项");
  assert.equal((wrapped.match(/<li>/g) ?? []).length, 2);
  assert.match(wrapped, /<ol class="md-list md-list--ordered"><li>第一项 缩进续行 普通续行<\/li><li>第二项<\/li><\/ol>/);
  assert.doesNotMatch(wrapped, /<br>/);
  assert.doesNotMatch(wrapped, /md-list-line/);

  // A nested list is parsed from its indentation instead of staying glued to
  // the parent's text. 嵌套列表按缩进解析，而不是黏在父项正文后面。
  const nested = richText("- 父项\n  - 子项A\n  - 子项B\n- 兄弟项");
  assert.match(nested, /<ul class="md-list"><li>父项<ul class="md-list"><li>子项A<\/li><li>子项B<\/li><\/ul><\/li><li>兄弟项<\/li><\/ul>/);
});

test("richText renders tight and loose ordered lists as ol/li without raw ordinals", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const { richText } = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; ({ richText })`) as {
    richText: (value: string) => string;
  };

  // A tight list (no blank line between items) prints no paragraph wrappers.
  // 紧凑列表（项间没有空行）不输出段落包装。
  const tight = richText("1. 首项\n2. 次项");
  assert.match(tight, /^<ol class="md-list md-list--ordered"><li>首项<\/li><li>次项<\/li><\/ol>$/);
  assert.doesNotMatch(tight, /<p>/);

  // A loose list keeps paragraph wrappers inside each item. 宽松列表在每个列表项内保留段落包装。
  const loose = richText("1. 首项\n\n2. 次项");
  assert.match(loose, /^<ol class="md-list md-list--ordered"><li><p>首项<\/p><\/li><li><p>次项<\/p><\/li><\/ol>$/);

  // The ordinal comes from <ol>, never from a bare "2." text node that a narrow
  // grid column could wrap onto its own line. 序号来自 <ol>，不再来自可能被窄网格列
  // 挤到独立一行的裸 "2." 文本节点。
  for (const html of [tight, loose]) {
    assert.doesNotMatch(html, /md-list-line/);
    assert.doesNotMatch(html, />\s*[12]\.\s*</);
  }
  const starting = richText("3. 第三\n4. 第四");
  assert.match(starting, /<ol class="md-list md-list--ordered" start="3">/);
});

test("richText treats a fenced code block as one block with no blank-line storm", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const { richText } = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; ({ richText })`) as {
    richText: (value: string) => string;
  };

  // Code, the paragraphs around it and its copy button stay block siblings;
  // no <br> padding appears between them. 代码块、前后段落与复制按钮都是相邻块，
  // 它们之间不再出现 <br> 填充。
  const fenced = richText("前文\n\n```js\nconst a = 1;\n```\n\n后文");
  assert.match(fenced, /^<p>前文<\/p><div class="md-code-wrap"><button[^>]*data-copy-code[^>]*aria-label="复制代码"[^>]*title="复制代码">[\s\S]*?<\/button><span class="md-copy-status sr-only"[^>]*><\/span><pre class="md-code"><code>const a = 1;<\/code><\/pre><\/div><p>后文<\/p>$/);
  assert.doesNotMatch(fenced, /<br>/);

  // An unclosed fence still renders as code, so streaming never flashes backticks.
  // 未闭合的围栏同样渲染为代码块，流式输出不会闪现原始反引号。
  const partial = richText("```js\nconst a = 1;");
  assert.match(partial, /<pre class="md-code"><code>const a = 1;<\/code><\/pre>/);
  assert.doesNotMatch(partial, /```/);
});

test("richText escapes raw HTML in paragraphs, list items and quotes", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const { richText } = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; ({ richText })`) as {
    richText: (value: string) => string;
  };
  const html = richText("<img src=x onerror=alert(1)>\n\n- <script>alert(1)</script>\n\n> <b onmouseover=alert(1)>x</b>");
  assert.doesNotMatch(html, /<img|<script|<b onmouseover/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<li>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/li>/);
  assert.match(html, /<blockquote class="md-quote"><p>&lt;b onmouseover=alert\(1\)&gt;x&lt;\/b&gt;<\/p><\/blockquote>/);
});

test("streamingRichText closes an unfinished bold or inline code span for display", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInline(");
  const end = app.indexOf("function messageMarkup(", start);
  assert.ok(start >= 0 && end > start, "richText helpers must sit before messageMarkup");
  const escapeLine = app.match(/^const escape = .*$/m)?.[0];
  assert.ok(escapeLine, "richText escapes through the shared helper");
  const { streamingRichText } = runInNewContext(`${escapeLine}\n${app.slice(start, end)}; ({ streamingRichText })`) as {
    streamingRichText: (value: string) => string;
  };
  // A half-arrived bold or code span renders as formatted text instead of raw markers.
  // 尚未到达完整的粗体或代码段直接显示为已格式化文本，而不是原始标记。
  assert.match(streamingRichText("结论 **粗体"), /<p>结论 <b>粗体<\/b><\/p>/);
  assert.match(streamingRichText("参数 `maxResults"), /<code class="md-inline">maxResults<\/code>/);
  assert.match(streamingRichText("- 项目 **粗体"), /<ul class="md-list"><li>项目 <b>粗体<\/b><\/li><\/ul>/);
});

test("markdown.css owns one reading layout for the semantic Markdown blocks", async () => {
  const css = await read("markdown.css");
  // The stylesheet styles the semantic elements richText emits, not the removed
  // div rows. 样式表服务于 richText 输出的语义元素，而不是已移除的 div 行。
  assert.match(css, /--md-measure:\s*760px/);
  assert.match(css, /\.md-list\s*\{/);
  assert.match(css, /\.md-list\s*>\s*li::marker\s*\{/);
  assert.match(css, /\.md-quote\s*\{/);
  assert.match(css, /--md-code-bg:\s*#f7f8fa/);
  assert.match(css, /html\[data-theme="dark"\]\s*\{[^}]*--md-code-bg:\s*#12151a/s);
  assert.match(css, /\.md-code\s*\{[^}]*border-radius:\s*10px/s);
  assert.match(css, /\.md-code\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /\.md-code\s*\{[^}]*font-size:\s*12\.5px/s);
  assert.match(css, /\.md-code\s*\{[^}]*background:\s*var\(--md-code-bg\)/s);
  assert.match(css, /\.md-inline\s*\{/);
  assert.match(css, /\.md-table-wrap\s*\{/);
  // Only the two interface weights (500/600) are allowed in this file.
  // 本文件只允许使用两档界面字重（500/600）。
  const weights = [...css.matchAll(/font-weight:\s*(\d+)/g)].map((match) => Number(match[1]));
  assert.ok(weights.length > 0, "markdown.css should declare explicit interface weights");
  const unexpected = [...new Set(weights)].filter((weight) => weight !== 500 && weight !== 600);
  assert.deepEqual(unexpected, [], `markdown.css uses weights outside 500/600: ${unexpected.join(", ")}`);
});
