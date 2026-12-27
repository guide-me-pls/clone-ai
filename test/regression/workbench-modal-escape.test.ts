/**
 * Regression reproduction: workbench-escape-20261227-0001
 *
 * Pressing Escape while the right-side workbench MODAL (#workbench-modal) is
 * open used to leave the modal open, .app-shell inert and focus trapped inside
 * the dialog: the global keydown handler in apps/desktop/ui/app.js handled the
 * command palette, settings/schedule modals, sidebar, outline and the right
 * drawer, but never closed the workbench modal.
 *
 * The case extracts the real global keydown handler out of app.js and evaluates
 * it against a minimal DOM mock, so it fails on the unfixed source and proves
 * the Escape branch closes the modal first while existing precedence holds.
 *
 * 回归复现：workbench-escape-20261227-0001
 *
 * 当右侧工作台模态框（#workbench-modal）打开时按 Escape，过去会留下模态框仍打开、
 * .app-shell 保持 inert、焦点被困在对话框内：apps/desktop/ui/app.js 的全局 keydown
 * 处理器处理了命令面板、设置/定时模态框、侧栏、大纲与右侧抽屉，却从未关闭工作台模态框。
 *
 * 本用例从 app.js 中提取真实的全局 keydown 处理器，并用最小 DOM 桩求值，因此在未修复
 * 的源码上失败，并证明 Escape 分支会先关闭模态框、同时保留既有优先级。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const APP_PATH = join(process.cwd(), "apps", "desktop", "ui", "app.js");

/**
 * Cuts the global `document.addEventListener("keydown", ...)` handler that owns
 * the Escape branch out of app.js.
 *
 * 从 app.js 中切出包含 Escape 分支的全局 `document.addEventListener("keydown", ...)` 处理器。
 */
function extractGlobalKeydown(source: string): string {
  const escapeBranch = source.indexOf('if (event.key === "Escape") {\n    if (state.commandPaletteOpen) {');
  assert.ok(escapeBranch > 0, "the global Escape branch must exist in apps/desktop/ui/app.js");
  const listenerStart = source.lastIndexOf('document.addEventListener("keydown", (event) => {', escapeBranch);
  assert.ok(listenerStart >= 0, "the global keydown listener must exist in apps/desktop/ui/app.js");
  const listenerEnd = source.indexOf("\n});\n", escapeBranch);
  assert.ok(listenerEnd > escapeBranch, "the global keydown listener must close at column 0");
  return source.slice(listenerStart, listenerEnd + 4);
}

type EscapeOptions = {
  workbenchModal?: string;
  settingsModal?: string;
  scheduleModal?: string;
  commandPaletteOpen?: boolean;
  workbenchOpen?: boolean;
};

/**
 * Evaluates the extracted handler with a DOM mock and presses Escape once.
 * Returns the recorded side-effect calls and the aria-hidden attributes.
 *
 * 用 DOM 桩对提取出的处理器求值，并按一次 Escape；返回记录的副作用调用与 aria-hidden 属性。
 */
function pressEscape(handlerSource: string, options: EscapeOptions = {}) {
  const calls: string[] = [];
  const attrs: Record<string, string> = {
    "workbench-modal": options.workbenchModal ?? "true",
    "settings-modal": options.settingsModal ?? "true",
    "schedule-modal": options.scheduleModal ?? "true",
  };
  const state = {
    commandPaletteOpen: options.commandPaletteOpen ?? false,
    workbenchOpen: options.workbenchOpen ?? false,
    outlineOpen: false,
  };
  const $ = (id: string) => ({
    getAttribute: (name: string) => (name === "aria-hidden" ? attrs[id] ?? null : null),
    setAttribute: (name: string, value: string) => { attrs[id] = value; },
    contains: () => false,
    addEventListener() {},
    focus() {},
    click() {},
  });
  const record = (name: string) => () => { calls.push(name); };
  let handler: ((event: any) => void) | undefined;
  const documentMock = {
    addEventListener: (type: string, listener: any) => { if (type === "keydown") handler = listener; },
    querySelectorAll: () => [],
    querySelector: () => null,
    activeElement: null,
    body: { classList: { add() {}, remove() {}, toggle() {} } },
  };
  const factory = new Function(
    "document", "window", "voiceInput", "$", "state",
    "openCommandPalette", "closeCommandPalette", "openSettings", "isEditableTarget", "cancelVoiceInput",
    "setSidebarOpen", "closeSchedules", "closeSettings", "setConversationOutline",
    "setWorkbenchOpen", "closeWorkbench",
    handlerSource,
  );
  factory(
    documentMock,
    { addEventListener() {} },
    { state: "idle" },
    $,
    state,
    record("openCommandPalette"),
    record("closeCommandPalette"),
    record("openSettings"),
    () => false,
    record("cancelVoiceInput"),
    record("setSidebarOpen"),
    record("closeSchedules"),
    record("closeSettings"),
    record("setConversationOutline"),
    record("setWorkbenchOpen"),
    record("closeWorkbench"),
  );
  assert.ok(handler, "app.js must register a global keydown handler");
  handler!({
    key: "Escape",
    defaultPrevented: false,
    preventDefault() {},
    target: null,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  });
  return { calls, attrs, state };
}

test("Escape with #workbench-modal open closes the workbench modal first", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const handlerSource = extractGlobalKeydown(source);

  // The failure recorded by workbench-escape-20261227-0001: the modal is open
  // (aria-hidden === "false") and Escape never calls closeWorkbench().
  // workbench-escape-20261227-0001 记录的失败：模态框打开（aria-hidden 为 "false"），按 Escape 从未调用 closeWorkbench()。
  const result = pressEscape(handlerSource, { workbenchModal: "false" });
  assert.equal(
    result.calls.filter((name) => name === "closeWorkbench").length,
    1,
    "Escape must call closeWorkbench() when #workbench-modal aria-hidden is false",
  );
  assert.ok(!result.calls.includes("setWorkbenchOpen"), "the early return must keep the right-side drawer untouched");
});

test("existing Escape precedence stays intact when the workbench modal is closed", async () => {
  const source = await readFile(APP_PATH, "utf8");
  const handlerSource = extractGlobalKeydown(source);

  // The command palette is handled first, even with the workbench modal open.
  // 命令面板最先处理，即使工作台模态框处于打开状态。
  const palette = pressEscape(handlerSource, { workbenchModal: "false", commandPaletteOpen: true });
  assert.deepEqual(palette.calls, ["closeCommandPalette"]);

  // An open workbench modal closes before the settings/schedule/drawer cleanup path.
  // 工作台模态框打开时，会先于设置/定时/抽屉清理路径关闭并返回。
  const workbenchWithSettings = pressEscape(handlerSource, { workbenchModal: "false", settingsModal: "false" });
  assert.deepEqual(workbenchWithSettings.calls, ["closeWorkbench"]);

  // The settings modal keeps its handling and never touches the workbench modal.
  // 设置模态框保留既有处理，且不会触碰工作台模态框。
  const settings = pressEscape(handlerSource, { settingsModal: "false" });
  assert.ok(settings.calls.includes("closeSettings"), "the settings modal is still closed");
  assert.ok(settings.calls.includes("setSidebarOpen"));
  assert.ok(!settings.calls.includes("closeWorkbench"), "closeWorkbench must not run when #workbench-modal is not open");

  // The schedule modal keeps its handling too.
  // 定时模态框同样保留既有处理。
  const schedule = pressEscape(handlerSource, { scheduleModal: "false" });
  assert.ok(schedule.calls.includes("closeSchedules"));
  assert.ok(!schedule.calls.includes("closeWorkbench"));

  // The right-side drawer still closes on Escape when the workbench modal is closed.
  // 工作台模态框关闭时，右侧抽屉仍会在按 Escape 时关闭。
  const drawer = pressEscape(handlerSource, { workbenchOpen: true });
  assert.ok(drawer.calls.includes("setWorkbenchOpen"), "the right-side drawer still closes on Escape");
  assert.ok(!drawer.calls.includes("closeWorkbench"), "closeWorkbench must not run when #workbench-modal is closed");
});
