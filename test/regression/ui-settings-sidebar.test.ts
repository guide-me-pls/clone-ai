/**
 * Regression reproduction: ui-settings-sidebar
 *
 * Clicking a conversation in the left sidebar did nothing while the Settings
 * page was open: `setModalInert` marked the whole `.app-shell` inert for every
 * modal, and the sidebar lives inside that shell even though the full-page
 * settings/schedule modals leave it visible. The fix keeps the shell
 * interactive for page modals, inerts only the covered `.workspace` and
 * `.workbench` regions, and makes the sidebar entries close the page first.
 *
 * 回归复现：ui-settings-sidebar
 *
 * 设置页打开时点击左侧会话列表没有任何反应：`setModalInert` 对任何模态框都把整个
 * `.app-shell` 设为 inert，而侧栏就在这个外壳里，尽管整页的设置/定时模态框会保留侧栏可见。
 * 修复后整页模态框只让被覆盖的 `.workspace` 与 `.workbench` 变为 inert、外壳保持可交互，
 * 并让侧栏入口先关闭页面再执行动作。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const APP_PATH = join(process.cwd(), "apps", "desktop", "ui", "app.js");

/**
 * Cuts one top-level `function name(...) { ... }` declaration out of app.js.
 * Top-level functions end with a brace in column 0, so the first `\n}\n` after
 * the declaration closes it.
 *
 * 从 app.js 中切出一个顶层 `function name(...) { ... }` 声明。顶层函数以第 0 列的
 * 右花括号结束，因此声明之后的第一个 `\n}\n` 就是它的结尾。
 */
function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const close = source.indexOf("\n}\n", declaration);
  assert.ok(close > declaration, `${name} must be a top-level function in apps/desktop/ui/app.js`);
  return source.slice(declaration, close + 3);
}

/**
 * Cuts one single-line statement out of app.js, such as an event registration.
 * 从 app.js 中切出一行语句，例如事件注册。
 */
function sliceLine(source: string, prefix: string): string {
  const start = source.indexOf(prefix);
  assert.ok(start >= 0, `${prefix} must exist in apps/desktop/ui/app.js`);
  const end = source.indexOf("\n", start);
  assert.ok(end > start, `${prefix} must sit on a single line`);
  return source.slice(start, end);
}

test("setModalInert keeps the sidebar shell interactive for full-page modals", async () => {
  const source = sliceFunction(await readFile(APP_PATH, "utf8"), "setModalInert");
  const result = runInNewContext(
    `
      class HTMLElement { constructor() { this.inert = false; } }
      const shell = new HTMLElement();
      const workspace = new HTMLElement();
      const workbench = new HTMLElement();
      const regions = { ".app-shell": shell, ".workspace": workspace, ".workbench": workbench };
      const modals = {};
      for (const id of ["settings-modal", "schedule-modal", "confirm-modal", "command-palette", "workbench-modal"]) {
        modals[id] = { value: "true", getAttribute(name) { return name === "aria-hidden" ? this.value : null; } };
      }
      const classes = new Set();
      const document = {
        querySelector: (selector) => regions[selector] ?? null,
        body: { classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } },
      };
      const $ = (id) => modals[id];
      ${source}
      ({ setModalInert, shell, workspace, workbench, modals, classes })
    `,
    {},
  ) as {
    setModalInert: (active: boolean) => void;
    shell: { inert: boolean };
    workspace: { inert: boolean };
    workbench: { inert: boolean };
    modals: Record<string, { value: string }>;
    classes: Set<string>;
  };

  // Nothing open: every region is interactive and the body is not modal.
  // 没有打开任何模态框：所有区域可交互，body 不处于 modal-open。
  result.setModalInert(false);
  assert.equal(result.shell.inert, false);
  assert.equal(result.workspace.inert, false);
  assert.equal(result.workbench.inert, false);
  assert.equal(result.classes.has("modal-open"), false);

  // Settings page open: the sidebar shell stays interactive, covered regions inert.
  // 设置页打开：侧栏外壳保持可交互，被覆盖的区域变为 inert。
  result.modals["settings-modal"]!.value = "false";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false, "settings page must not inert the sidebar shell");
  assert.equal(result.workspace.inert, true, "settings page must inert the covered workspace");
  assert.equal(result.workbench.inert, true, "settings page must inert the covered workbench");
  assert.equal(result.classes.has("modal-open"), true);

  // Schedule page open: same page-modal behavior as settings.
  // 定时页打开：与设置页相同的整页模态框行为。
  result.modals["settings-modal"]!.value = "true";
  result.modals["schedule-modal"]!.value = "false";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false, "schedule page must not inert the sidebar shell");
  assert.equal(result.workspace.inert, true, "schedule page must inert the covered workspace");
  assert.equal(result.workbench.inert, true, "schedule page must inert the covered workbench");

  // Confirm dialog over a page modal: the blocking dialog inerts the whole shell.
  // 整页模态框之上再打开确认对话框：阻塞式对话框使整个外壳 inert。
  result.modals["confirm-modal"]!.value = "false";
  result.setModalInert(true);
  assert.equal(result.shell.inert, true, "confirm dialog must inert the app shell");
  assert.equal(result.workspace.inert, true);
  assert.equal(result.workbench.inert, true);

  // Closing the confirm dialog returns to the page-modal state.
  // 关闭确认对话框后回到整页模态框状态。
  result.modals["confirm-modal"]!.value = "true";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false, "closing confirm must release the shell while the page stays open");
  assert.equal(result.workspace.inert, true);
  assert.equal(result.classes.has("modal-open"), true);

  // Workbench is a top-level page too: the sidebar stays interactive while the
  // covered workspace and workbench rail become inert. The command palette
  // remains a blocking dialog.
  // 工作台也是顶层页面：侧栏保持可交互，只有被覆盖的工作区与工作台轨道变为 inert；
  // 命令面板仍是阻塞式对话框。
  result.modals["schedule-modal"]!.value = "true";
  result.modals["workbench-modal"]!.value = "false";
  result.setModalInert(true);
  assert.equal(result.shell.inert, false, "workbench page must not inert the sidebar shell");
  assert.equal(result.workspace.inert, true, "workbench page must inert the covered workspace");
  assert.equal(result.workbench.inert, true, "workbench page must inert the covered workbench");
  assert.equal(result.classes.has("modal-open"), true);
  result.modals["workbench-modal"]!.value = "true";
  result.modals["command-palette"]!.value = "false";
  result.setModalInert(true);
  assert.equal(result.shell.inert, true, "command palette must inert the app shell");

  // Everything closed: all inert flags and modal-open clear again.
  // 全部关闭：所有 inert 标志与 modal-open 都清除。
  result.modals["command-palette"]!.value = "true";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false);
  assert.equal(result.workspace.inert, false);
  assert.equal(result.workbench.inert, false);
  assert.equal(result.classes.has("modal-open"), false);
});

test("openSchedules closes an open settings page before opening schedules", async () => {
  const app = await readFile(APP_PATH, "utf8");
  const source = [
    sliceFunction(app, "closeSettings"),
    sliceFunction(app, "openSchedules"),
  ].join("\n");
  const result = runInNewContext(
    `
      class HTMLElement {
        constructor(label) { this.label = label; this.attrs = {}; this.focused = false; }
        getAttribute(name) { return this.attrs[name] ?? null; }
        setAttribute(name, value) { this.attrs[name] = String(value); }
        focus() { this.focused = true; }
        closest() { return null; }
      }
      const settings = new HTMLElement("settings");
      settings.attrs["aria-hidden"] = "true";
      const schedule = new HTMLElement("schedule");
      schedule.attrs["aria-hidden"] = "true";
      const query = new HTMLElement("schedule-query");
      const elements = { "settings-modal": settings, "schedule-modal": schedule, "schedule-query": query };
      const $ = (id) => elements[id];
      const state = { settingsReturnFocus: null, schedulesReturnFocus: null };
      const voiceInput = { state: "idle" };
      const calls = [];
      const document = { activeElement: null, contains: () => false, querySelector: () => null };
      function notifyDesktopNavigation(route) { calls.push("nav:" + route); }
      function setModalInert(active) { calls.push("inert:" + active); }
      function renderScheduleOptions() { calls.push("options"); }
      function focusComposerIfVisible() { calls.push("composer"); }
      ${source}
      ({ openSchedules, settings, schedule, query, state, calls })
    `,
    {},
  ) as {
    openSchedules: () => void;
    settings: { attrs: Record<string, string> };
    schedule: { attrs: Record<string, string> };
    query: { focused: boolean };
    state: { schedulesReturnFocus: unknown };
    calls: string[];
  };

  // With settings closed, opening schedules does not touch settings at all.
  // 设置未打开时，打开定时任务不会触碰设置页。
  result.openSchedules();
  assert.equal(result.schedule.attrs["aria-hidden"], "false");
  assert.equal(result.settings.attrs["aria-hidden"], "true");
  assert.equal(result.query.focused, true);
  assert.deepEqual(Array.from(result.calls), ["nav:schedules", "inert:true", "options"]);

  // With settings open, schedules closes settings first instead of stacking.
  // 设置打开时，定时任务先关闭设置页，而不是叠两层整页模态框。
  result.calls.length = 0;
  result.settings.attrs["aria-hidden"] = "false";
  result.schedule.attrs["aria-hidden"] = "true";
  result.query.focused = false;
  result.openSchedules();
  assert.equal(result.settings.attrs["aria-hidden"], "true", "opening schedules must close settings");
  assert.equal(result.schedule.attrs["aria-hidden"], "false");
  assert.equal(result.query.focused, true);
  assert.deepEqual(Array.from(result.calls), ["inert:false", "nav:conversation", "composer", "nav:schedules", "inert:true", "options"]);
});

test("the workbench-open handler closes settings and schedules before opening workbench", async () => {
  const line = sliceLine(await readFile(APP_PATH, "utf8"), '$("workbench-open").addEventListener("click",');
  const result = runInNewContext(
    `
      const listeners = {};
      const calls = [];
      const $ = (id) => ({
        addEventListener: (type, fn) => { listeners[id + ":" + type] = fn; },
      });
      function closeSettings() { calls.push("closeSettings"); }
      function closeSchedules() { calls.push("closeSchedules"); }
      function openWorkbench(tab) { calls.push("openWorkbench:" + tab); }
      ${line}
      ({ listeners, calls })
    `,
    {},
  ) as {
    listeners: Record<string, () => void>;
    calls: string[];
  };

  assert.ok(result.listeners["workbench-open:click"], "workbench-open must register a click listener");
  result.listeners["workbench-open:click"]!();
  assert.deepEqual(Array.from(result.calls), ["closeSettings", "closeSchedules", "openWorkbench:undefined"]);
});

test("clicking a sidebar session closes the page and selects the session", async () => {
  const line = sliceLine(await readFile(APP_PATH, "utf8"), '$("session-list").addEventListener("click",');
  const result = runInNewContext(
    `
      const listeners = {};
      const calls = [];
      class Element {}
      function closeSessionContextMenu() {}
      const $ = (id) => ({
        addEventListener: (type, fn) => { listeners[id + ":" + type] = fn; },
        click() { calls.push("click:" + id); },
      });
      function closeSchedules() { calls.push("closeSchedules"); }
      function closeSettings() { calls.push("closeSettings"); }
      function closeWorkbench() { calls.push("closeWorkbench"); }
      function setSidebarOpen(open) { calls.push("sidebar:" + open); }
      function selectSession(id) { calls.push("select:" + id); return Promise.resolve(); }
      function deleteSession(id) { calls.push("delete:" + id); return Promise.resolve(); }
      ${line}
      ({ listeners, calls })
    `,
    {},
  ) as {
    listeners: Record<string, (event: unknown) => void>;
    calls: string[];
  };

  assert.ok(result.listeners["session-list:click"], "session-list must register a click listener");
  result.listeners["session-list:click"]!({
    target: { closest: (selector: string) => (selector === "[data-session]" ? { dataset: { session: "conversation-7" } } : null) },
  });
  assert.deepEqual(Array.from(result.calls), ["closeWorkbench", "closeSchedules", "closeSettings", "sidebar:false", "select:conversation-7"]);
});

test("clicking new-session closes the page before resetting the composer", async () => {
  const line = sliceLine(await readFile(APP_PATH, "utf8"), '$("new-session").addEventListener("click",');
  const result = runInNewContext(
    `
      const listeners = {};
      const calls = [];
      const query = { value: "", focus() { calls.push("focus:query"); } };
      const $ = (id) => id === "query"
        ? query
        : { addEventListener: (type, fn) => { listeners[id + ":" + type] = fn; }, click() {} };
      const MAIN_CONVERSATION_ID = "main-agent-conversation";
      const voiceInput = { state: "idle" };
      function cancelVoiceInput() { calls.push("cancelVoice"); }
      function closeSlashMenu() { calls.push("closeSlashMenu"); }
      function closeComposerChoice() { calls.push("closeComposerChoice"); }
      function closeContextPopover() { calls.push("closeContextPopover"); }
      function closeWorkbench() { calls.push("closeWorkbench"); }
      function renderContextTrigger() { calls.push("renderContextTrigger"); }
      function notifyDesktopNavigation(route) { calls.push("nav:" + route); }
      function closeSchedules() { calls.push("closeSchedules"); }
      function closeSettings() { calls.push("closeSettings"); }
      function setSidebarOpen(open) { calls.push("sidebar:" + open); }
      function rememberCurrentScroll() { calls.push("rememberScroll"); }
      function resizeComposer() { calls.push("resizeComposer"); }
      function syncComposer() { calls.push("syncComposer"); }
      function renderSessions() { calls.push("renderSessions"); }
      function renderSession() { calls.push("renderSession"); }
      const state = {
        sessionEpoch: 0, dashboard: { sessions: [] }, selectedId: "conversation-1",
        drafts: new Map(), routeContext: null, routing: false, composingNew: false, newConversationId: null,
      };
      const localStorage = { removeItem(key) { calls.push("removeItem:" + key); } };
      ${line}
      ({ listeners, calls, state, query })
    `,
    {},
  ) as {
    listeners: Record<string, () => void>;
    calls: string[];
    state: { selectedId: string | null; composingNew: boolean };
    query: { value: string };
  };

  assert.ok(result.listeners["new-session:click"], "new-session must register a click listener");
  result.listeners["new-session:click"]!();
  const closeSchedulesIndex = result.calls.indexOf("closeSchedules");
  const closeSettingsIndex = result.calls.indexOf("closeSettings");
  const focusIndex = result.calls.indexOf("focus:query");
  assert.ok(closeSchedulesIndex >= 0, "new-session must close schedules");
  assert.ok(closeSettingsIndex > closeSchedulesIndex, "new-session must close settings after schedules");
  assert.ok(focusIndex > closeSettingsIndex, "new-session must focus the composer after closing the page");
  assert.equal(result.state.selectedId, null);
  assert.equal(result.state.composingNew, true);
  assert.equal(result.query.value, "");
});

test("the schedule-open entry routes to openSchedules", async () => {
  const line = sliceLine(await readFile(APP_PATH, "utf8"), '$("schedule-open").addEventListener("click",');
  const result = runInNewContext(
    `
      const listeners = {};
      const calls = [];
      const $ = (id) => ({ addEventListener: (type, fn) => { listeners[id + ":" + type] = fn; } });
      function openSchedules() { calls.push("openSchedules"); }
      ${line}
      ({ listeners, calls })
    `,
    {},
  ) as {
    listeners: Record<string, () => void>;
    calls: string[];
  };

  assert.ok(result.listeners["schedule-open:click"], "schedule-open must register a click listener");
  result.listeners["schedule-open:click"]!();
  assert.deepEqual(Array.from(result.calls), ["openSchedules"]);
});
