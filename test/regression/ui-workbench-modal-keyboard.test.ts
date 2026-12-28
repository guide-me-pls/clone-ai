/**
 * Regression reproduction: ui-workbench-modal-keyboard
 *
 * The desktop workbench declares `role="dialog" aria-modal="true"`, but it was
 * left out of the shared focus containment: `setModalInert` and the global Tab
 * trap ignored `#workbench-modal`, so Tab could move focus into the app shell
 * behind the dialog and closing did not release the shell's inert state.
 * The workbench tab list also only had per-button key listeners instead of one
 * `.workbench-tabs` handler matching the drawer's `.workbench-dev-tabs`
 * pattern. Finally, the three-second autonomy poll kept requesting
 * `/api/autonomy` and re-rendering the banner while the window was hidden.
 *
 * 回归复现：ui-workbench-modal-keyboard
 *
 * 桌面工作台声明了 `role="dialog" aria-modal="true"`，却未被共享焦点隔离纳入：
 * `setModalInert` 与全局 Tab 陷阱都忽略了 `#workbench-modal`，Tab 焦点会逃进对话框
 * 背后的应用外壳，关闭时也未释放外壳的 inert 状态。工作台标签列表此前只在每个按钮上
 * 绑定键盘监听，而不是像抽屉的 `.workbench-dev-tabs` 那样在 `.workbench-tabs`
 * 容器上统一处理。最后，无人值守的三秒轮询在窗口隐藏时仍请求 `/api/autonomy`
 * 并重绘横幅。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const UI = join(process.cwd(), "apps", "desktop", "ui");
const readUi = (name: string): Promise<string> => readFile(join(UI, name), "utf8");

/**
 * Cuts one `function name(...) { ... }` declaration, top-level or indented,
 * out of app.js. The closing brace must sit at the declaration's indentation.
 *
 * 从 app.js 中切出顶层或缩进的 `function name(...) { ... }` 声明；结束花括号必须与声明同缩进。
 */
function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const isAsync = source.slice(Math.max(0, declaration - 6), declaration) === "async ";
  const start = isAsync ? declaration - 6 : declaration;
  const lineStart = source.lastIndexOf("\n", start) + 1;
  const indent = source.slice(lineStart, start);
  const close = source.indexOf(`\n${indent}}\n`, declaration);
  assert.ok(close > declaration, `${name} must have a balanced body in apps/desktop/ui/app.js`);
  return source.slice(start, close + indent.length + 3);
}

test("the workbench page uses the shared overlay state and keeps its tab keyboard", async () => {
  const app = await readUi("app.js");
  const html = await readUi("index.html");
  const modalStart = html.indexOf('id="workbench-modal"');
  assert.ok(modalStart >= 0, "the workbench modal must exist in index.html");
  const modalHtml = html.slice(modalStart, html.indexOf('id="settings-modal"', modalStart));
  assert.match(
    modalHtml,
    /<section class="workbench-dialog" role="region" aria-labelledby="workbench-heading">/,
  );
  assert.doesNotMatch(modalHtml, /class="workbench-dialog"[^>]*aria-modal="true"/);
  for (const [tab, id, panel] of [
    ["deliverables", "workbench-tab-deliverables", "workbench-panel-deliverables"],
    ["starters", "workbench-tab-starters", "workbench-panel-starters"],
    ["health", "workbench-tab-health", "workbench-panel-health"],
  ] as const) {
    assert.match(
      modalHtml,
      new RegExp(`role="tab" id="${id}" aria-selected="(true|false)" aria-controls="${panel}" data-workbench-tab="${tab}" tabindex="(0|-1)"`),
      `${tab} must expose a linked tab and panel`,
    );
    assert.match(
      modalHtml,
      new RegExp(`id="${panel}" role="tabpanel" aria-labelledby="${id}" data-workbench-panel="${tab}"`),
      `${tab} panel must point back at its tab`,
    );
  }

  const setModalInert = sliceFunction(app, "setModalInert");
  assert.match(setModalInert, /"workbench-modal"/, "setModalInert must count the workbench modal as open");

  const openWorkbench = sliceFunction(app, "openWorkbench");
  assert.match(
    openWorkbench,
    /\$\("workbench-modal"\)\.setAttribute\("aria-hidden", "false"\);\n\s*setModalInert\(true\);/,
    "openWorkbench must apply the shared overlay state after revealing the page",
  );

  const closeWorkbench = sliceFunction(app, "closeWorkbench");
  assert.match(
    closeWorkbench,
    /\$\("workbench-modal"\)\.setAttribute\("aria-hidden", "true"\);\n\s*setModalInert\(false\);/,
    "closeWorkbench must release the shared inert state",
  );
  const releaseIndex = closeWorkbench.indexOf("setModalInert(false)");
  const restoreIndex = closeWorkbench.indexOf("returnFocus.focus()");
  assert.ok(
    releaseIndex >= 0 && restoreIndex > releaseIndex,
    "closeWorkbench must clear inert before focusing the return target",
  );
  assert.match(closeWorkbench, /document\.contains\(returnFocus\)/);
  assert.match(closeWorkbench, /returnFocus\.closest\("\[inert\]"\) === null/);
  assert.match(app, /state\.workbenchReturnFocus = document\.activeElement instanceof HTMLElement/);

  const trapStart = app.indexOf('document.addEventListener("keydown", (event) => {', app.indexOf("function trapTabKey"));
  const trapEnd = app.indexOf("}, true);", trapStart);
  assert.ok(trapStart >= 0 && trapEnd > trapStart, "the global capture Tab trap must exist");
  const trap = app.slice(trapStart, trapEnd);
  assert.match(trap, /workbench-modal/, "the workbench page must participate in the shared Tab scope");
  assert.match(trap, /const sidebar = document\.querySelector\("\.sidebar"\)/, "the page Tab scope must include the sidebar");
  assert.match(trap, /\[sidebar, resizer, pageModal\]/, "Tab must cycle between the sidebar, resizer and active page");
  assert.doesNotMatch(
    app,
    /\$\("workbench-modal"\)\.addEventListener\("keydown"/,
    "the workbench must not install a private modal keydown handler",
  );
});

test("setModalInert keeps the sidebar interactive while workbench-modal is open", async () => {
  const source = sliceFunction(await readUi("app.js"), "setModalInert");
  const result = runInNewContext(
    `
      class HTMLElement { constructor() { this.inert = false; } }
      const shell = new HTMLElement();
      const workspace = new HTMLElement();
      const workbench = new HTMLElement();
      const modals = {};
      for (const id of ["settings-modal", "schedule-modal", "confirm-modal", "command-palette", "workbench-modal"]) {
        modals[id] = { value: "true", getAttribute(name) { return name === "aria-hidden" ? this.value : null; } };
      }
      const classes = new Set();
      const document = {
        querySelector: (selector) => ({
          ".app-shell": shell,
          ".workspace": workspace,
          ".workbench": workbench,
        }[selector] ?? null),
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

  result.setModalInert(true);
  assert.equal(result.shell.inert, false, "a page overlay must not make the app shell inert");
  assert.equal(result.workspace.inert, true, "the covered workspace must be inert");
  assert.equal(result.classes.has("modal-open"), true);

  result.setModalInert(false);
  assert.equal(result.shell.inert, false, "closing every modal must release the app shell");
  assert.equal(result.workspace.inert, false);

  result.modals["workbench-modal"]!.value = "false";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false, "the workbench page must keep the sidebar interactive");
  assert.equal(result.workspace.inert, true, "the workbench page must inert the covered workspace");
  assert.equal(result.workbench.inert, true, "the workbench page must inert the hidden developer rail");
  assert.equal(result.classes.has("modal-open"), true);

  result.modals["workbench-modal"]!.value = "true";
  result.modals["settings-modal"]!.value = "false";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false, "settings is also a page and must not inert the sidebar");
  assert.equal(result.workspace.inert, true);

  result.modals["confirm-modal"]!.value = "false";
  result.setModalInert(false);
  assert.equal(result.shell.inert, true, "blocking confirmations still inert the whole app shell");

  result.modals["confirm-modal"]!.value = "true";
  result.modals["settings-modal"]!.value = "true";
  result.setModalInert(false);
  assert.equal(result.shell.inert, false);
});

test("openWorkbench inert the workspace while closeWorkbench restores return focus safely", async () => {
  const app = await readUi("app.js");
  const source = [
    sliceFunction(app, "setModalInert"),
    sliceFunction(app, "openWorkbench"),
    sliceFunction(app, "closeWorkbench"),
  ].join("\n");
  const result = runInNewContext(
    `
      class HTMLElement {
        constructor(label) {
          this.label = label; this.attrs = {}; this.dataset = {};
          this.focused = false; this.connected = true; this.inertAncestor = null;
        }
        getAttribute(name) { return this.attrs[name] ?? null; }
        setAttribute(name, value) { this.attrs[name] = String(value); }
        focus() { this.focused = true; document.activeElement = this; }
        closest(selector) {
          if (selector !== "[inert]") return null;
          const ancestor = this.inertAncestor;
          return ancestor !== null && ancestor.inert ? ancestor : null;
        }
      }
      const shell = new HTMLElement("shell");
      const workspace = new HTMLElement("workspace");
      const workbench = new HTMLElement("workbench");
      const trigger = new HTMLElement("trigger");
      trigger.inertAncestor = shell;
      const modal = new HTMLElement("workbench-modal");
      modal.attrs["aria-hidden"] = "true";
      const settingsModal = { value: "true", getAttribute(name) { return name === "aria-hidden" ? this.value : null; } };
      const confirmModal = { value: "true", getAttribute(name) { return name === "aria-hidden" ? this.value : null; } };
      const search = new HTMLElement("workbench-search");
      const starterTab = new HTMLElement("starter-tab");
      starterTab.dataset.workbenchTab = "starters";
      const classes = new Set();
      const document = {
        activeElement: trigger,
        body: { classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } },
        querySelector: (selector) => selector === ".app-shell"
          ? shell
          : selector === ".workspace" ? workspace
            : selector === ".workbench" ? workbench
              : selector === '[data-workbench-tab="starters"]' ? starterTab : null,
        querySelectorAll: () => [],
        contains: (node) => node instanceof HTMLElement && node.connected,
      };
      const $ = (id) => ({ "workbench-modal": modal, "workbench-search": search, "settings-modal": settingsModal, "confirm-modal": confirmModal }[id]);
      const state = { workbenchReturnFocus: null, workbench: {}, workbenchTab: "deliverables" };
      const tabCalls = [];
      const navigations = [];
      const pendingTimeouts = [];
      const window = { setTimeout: (callback) => { pendingTimeouts.push(callback); return 0; } };
      const composerFallbacks = [];
      function setWorkbenchTab(tab) { tabCalls.push(tab); }
      function loadWorkbench() { throw new Error("workbench is already loaded"); }
      function notifyDesktopNavigation(route) { navigations.push(route); }
      function focusComposerIfVisible() { composerFallbacks.push(true); }
      ${source}
      ({ openWorkbench, closeWorkbench, state, shell, workspace, workbench, trigger, modal, settingsModal, confirmModal, starterTab, tabCalls, navigations, pendingTimeouts, composerFallbacks, document })
    `,
    {},
  ) as {
    openWorkbench: (tab?: string, options?: { notify?: boolean }) => void;
    closeWorkbench: () => void;
    state: { workbenchReturnFocus: HTMLElement | null };
    shell: { inert: boolean };
    workspace: { inert: boolean };
    workbench: { inert: boolean };
    trigger: { focused: boolean };
    modal: { attrs: Record<string, string> };
    settingsModal: { value: string };
    confirmModal: { value: string };
    starterTab: { focused: boolean };
    tabCalls: string[];
    navigations: string[];
    pendingTimeouts: Array<() => void>;
    composerFallbacks: boolean[];
    document: { activeElement: unknown };
  };

  result.openWorkbench("starters");
  assert.equal(result.modal.attrs["aria-hidden"], "false");
  assert.equal(result.shell.inert, false, "opening the workbench page must leave the sidebar usable");
  assert.equal(result.workspace.inert, true, "opening the workbench page must inert the covered workspace");
  assert.equal(result.workbench.inert, true, "opening the workbench page must inert the developer rail");
  assert.equal(result.state.workbenchReturnFocus, result.trigger);
  assert.equal(result.tabCalls.length, 1);
  assert.equal(result.tabCalls[0], "starters");
  assert.equal(result.pendingTimeouts.length, 1);
  result.pendingTimeouts.shift()?.();
  assert.equal(result.starterTab.focused, true);
  assert.equal(result.document.activeElement, result.starterTab);

  result.trigger.focused = false;
  result.closeWorkbench();
  assert.equal(result.modal.attrs["aria-hidden"], "true");
  assert.equal(result.shell.inert, false, "closing the workbench must release the app shell");
  assert.equal(result.workspace.inert, false, "closing the workbench must release the workspace");
  assert.equal(result.state.workbenchReturnFocus, null);
  assert.equal(result.trigger.focused, true, "closing must restore focus to the opener");
  assert.equal(result.composerFallbacks.length, 0);
  assert.ok(result.navigations.includes("conversation"));

  result.document.activeElement = result.trigger;
  result.openWorkbench("deliverables");
  result.confirmModal.value = "false";
  result.trigger.focused = false;
  result.closeWorkbench();
  assert.equal(result.shell.inert, true, "a blocking confirmation must keep the shell inert");
  assert.equal(result.trigger.focused, false, "an inert return target must not receive focus");
  assert.equal(result.composerFallbacks.length, 1, "focus must fall back to the composer when the opener is inert");
});

test("the workbench dialog tablist handles arrows, Home and End without touching the drawer handler", async () => {
  const app = await readUi("app.js");
  const start = app.indexOf('const workbenchModalTabList = $("workbench-modal")?.querySelector(".workbench-tabs");');
  const end = app.indexOf("\n});\n", start);
  assert.ok(start >= 0 && end > start, "the workbench tablist keydown handler must exist");
  const block = app.slice(start, end + "\n});\n".length);
  assert.match(block, /querySelector\("\.workbench-tabs"\)/);
  assert.match(block, /event\.target\.getAttribute\("role"\) !== "tab"/);
  assert.ok(block.includes('event.key === "ArrowRight"'), "the handler must advance on the next-tab key");
  assert.ok(block.includes('event.key === "ArrowLeft"'), "the handler must retreat on the previous-tab key");
  assert.ok(block.includes('event.key === "Home"'));
  assert.ok(block.includes('event.key === "End"'));
  assert.match(block, /setWorkbenchTab\(tab\.dataset\.workbenchTab/);
  assert.ok(
    app.includes('$("workbench-dev")?.querySelector(".workbench-dev-tabs")?.addEventListener("keydown"'),
    "the drawer's separate tab handler must remain intact",
  );

  const result = runInNewContext(
    `
      class HTMLElement {
        constructor(label, role = "tab") {
          this.label = label; this.attrs = { role }; this.dataset = { workbenchTab: label }; this.focused = false;
        }
        getAttribute(name) { return this.attrs[name] ?? null; }
        focus() { this.focused = true; document.activeElement = this; }
      }
      const tabs = ["deliverables", "starters", "health"].map((tab) => new HTMLElement(tab));
      const other = new HTMLElement("other", "button");
      const handlers = {};
      const container = {
        addEventListener(type, handler) { handlers[type] = handler; },
        querySelectorAll: (selector) => selector === "[data-workbench-tab]" ? tabs : [],
      };
      const document = {
        activeElement: tabs[0],
        querySelectorAll: (selector) => selector === "[data-workbench-tab]" ? tabs : [],
      };
      const $ = (id) => id === "workbench-modal"
        ? { querySelector: (selector) => selector === ".workbench-tabs" ? container : null }
        : null;
      const selections = [];
      function setWorkbenchTab(tab) { selections.push(tab); }
      ${block}
      ({ handler: handlers.keydown, tabs, other, selections, document })
    `,
    {},
  ) as {
    handler: (event: { key: string; target: unknown; preventDefault: () => void }) => void;
    tabs: Array<{ focused: boolean }>;
    other: { focused: boolean };
    selections: string[];
    document: { activeElement: unknown };
  };
  assert.equal(typeof result.handler, "function");

  const press = (key: string, target: unknown): boolean => {
    let prevented = false;
    result.handler({ key, target, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const nextKey = "ArrowRight";
  const previousKey = "ArrowLeft";

  assert.equal(press(nextKey, result.tabs[0]), true);
  assert.equal(result.selections.at(-1), "starters");
  assert.equal(result.document.activeElement, result.tabs[1]);

  assert.equal(press(nextKey, result.tabs[1]), true);
  assert.equal(result.selections.at(-1), "health");
  assert.equal(result.document.activeElement, result.tabs[2]);

  assert.equal(press(nextKey, result.tabs[2]), true);
  assert.equal(result.selections.at(-1), "deliverables");
  assert.equal(result.document.activeElement, result.tabs[0]);

  assert.equal(press(previousKey, result.tabs[0]), true);
  assert.equal(result.selections.at(-1), "health");
  assert.equal(result.document.activeElement, result.tabs[2]);

  assert.equal(press("Home", result.tabs[2]), true);
  assert.equal(result.selections.at(-1), "deliverables");
  assert.equal(result.document.activeElement, result.tabs[0]);

  assert.equal(press("End", result.tabs[0]), true);
  assert.equal(result.selections.at(-1), "health");
  assert.equal(result.document.activeElement, result.tabs[2]);

  const selected = result.selections.length;
  assert.equal(press("x", result.tabs[1]), false, "unrelated keys must not be consumed");
  assert.equal(result.selections.length, selected);
  assert.equal(press(nextKey, result.other), false, "non-tab targets must be ignored");
  assert.equal(result.selections.length, selected);
  assert.equal(result.other.focused, false);
});

test("the autonomy poll skips hidden windows and refreshes when visibility returns", async () => {
  const app = await readUi("app.js");
  const refresh = sliceFunction(app, "refreshAutonomy");
  const guardIndex = refresh.indexOf("if (document.hidden) return;");
  const requestIndex = refresh.indexOf('await api("/api/autonomy")');
  assert.ok(guardIndex >= 0, "refreshAutonomy must skip work while document.hidden is true");
  assert.ok(requestIndex > guardIndex, "the hidden guard must run before the autonomy request");
  assert.ok(
    app.includes('document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshAutonomy(); });'),
    "returning visibility must trigger an immediate autonomy refresh",
  );
  assert.ok(
    app.includes("stateAuto.timer = setInterval(refreshAutonomy, 3000);"),
    "the visible polling cadence must stay at three seconds",
  );

  const result = runInNewContext(
    `
      let apiCalls = 0;
      let renders = 0;
      const window = {};
      const stateAuto = { supported: true, data: null, timer: null };
      const banner = { hidden: false };
      const document = { hidden: true };
      const api = async (path) => {
        apiCalls += 1;
        return { enabled: true, budget: {}, config: {} };
      };
      const renderAutonomy = () => { renders += 1; };
      const clearInterval = () => {};
      ${refresh}
      ({ refreshAutonomy, document, counts: () => ({ apiCalls, renders }) })
    `,
    {},
  ) as {
    refreshAutonomy: () => Promise<void>;
    document: { hidden: boolean };
    counts: () => { apiCalls: number; renders: number };
  };

  await result.refreshAutonomy();
  assert.equal(result.counts().apiCalls, 0, "a hidden window must not poll /api/autonomy");
  assert.equal(result.counts().renders, 0, "a hidden window must not re-render the banner");

  result.document.hidden = false;
  await result.refreshAutonomy();
  assert.equal(result.counts().apiCalls, 1, "a visible window must refresh normally");
  assert.equal(result.counts().renders, 1);

  result.document.hidden = true;
  await result.refreshAutonomy();
  assert.equal(result.counts().apiCalls, 1, "hiding the window must pause polling again");
  assert.equal(result.counts().renders, 1);
});
