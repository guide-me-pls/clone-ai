/**
 * Regression reproduction: unsent new-request draft is lost on a second 新请求
 * click or after switching to an existing conversation and back.
 *
 * 回归复现：再次点击新请求、或切到已有对话再返回新请求时，未发送的新请求草稿丢失。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const APP_PATH = join(process.cwd(), "apps", "desktop", "ui", "app.js");
const STAGED_KEY = "__new-request__";

/**
 * Cuts one top-level `function name(...) { ... }` declaration out of app.js.
 * 从 app.js 中切出一个顶层 `function name(...) { ... }` 声明。
 */
function sliceFunction(source: string, name: string): string {
  const declaration = source.indexOf(`function ${name}(`);
  assert.ok(declaration >= 0, `${name} must exist in apps/desktop/ui/app.js`);
  const close = source.indexOf("\n}\n", declaration);
  assert.ok(close > declaration, `${name} must be a top-level function in apps/desktop/ui/app.js`);
  const start = source.slice(Math.max(0, declaration - 6), declaration) === "async " ? declaration - 6 : declaration;
  return source.slice(start, close + 3);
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

type Harness = {
  listeners: Record<string, () => void>;
  state: { selectedId: string | null; composingNew: boolean; drafts: Map<string, string> };
  query: { value: string };
  selectSession: (id: string, options?: Record<string, unknown>) => Promise<void>;
};

async function loadHarness(): Promise<Harness> {
  const source = await readFile(APP_PATH, "utf8");
  const newSessionLine = sliceLine(source, '$("new-session").addEventListener("click",');
  const selectSessionFn = sliceFunction(source, "selectSession");
  return runInNewContext(
    `
      const listeners = {};
      const query = { value: "", focus() {} };
      const $ = (id) => id === "query"
        ? query
        : { addEventListener: (type, fn) => { listeners[id + ":" + type] = fn; }, click() {} };
      const MAIN_CONVERSATION_ID = "main-agent-conversation";
      const voiceInput = { state: "idle" };
      const state = {
        sessionEpoch: 0, dashboard: { sessions: [] }, selectedId: null,
        drafts: new Map(), routeContext: null, routing: false, composingNew: true, newConversationId: null,
        sessionTitleEditor: null, strings: {},
      };
      const localStorage = { removeItem() {}, setItem() {} };
      function updateSvgInner() {}
      function cancelVoiceInput() {}
      function closeSlashMenu() {}
      function closeComposerChoice() {}
      function closeContextPopover() {}
      function closeWorkbench() {}
      function renderContextTrigger() {}
      function notifyDesktopNavigation() {}
      function closeSchedules() {}
      function closeSettings() {}
      function setSidebarOpen() {}
      function rememberCurrentScroll() {}
      function rememberDisclosureScrolls() {}
      function resizeComposer() {}
      function syncComposer() {}
      function renderSessions() {}
      function renderSession() {}
      function setSessionUnread() {}
      function setConversationOutline() {}
      function finishSessionTitleEdit() { return Promise.resolve(); }
      function restoreSessionScroll() {}
      function loadContextLedger() { return Promise.resolve(); }
      function hydrateTurnChoice() { return Promise.resolve(); }
      function activeConversationId() { return state.selectedId; }
      async function api() { return { id: "session", messages: [] }; }
      ${selectSessionFn}
      ${newSessionLine}
      ({ listeners, state, query, selectSession })
    `,
    {},
  ) as Harness;
}

test("a second new-request click keeps the unsent text staged", async () => {
  const harness = await loadHarness();
  const clickNewSession = harness.listeners["new-session:click"];
  assert.ok(clickNewSession, "new-session must register a click listener");

  // Owner is composing a new request and has typed text.
  // 主人正在组合新请求，并已输入文字。
  harness.query.value = "第一版草稿：整理今天的发布说明";
  clickNewSession();

  // Clicking 新请求 again must keep and stage the typed text.
  // 再次点击新请求必须保留并暂存已输入的文字。
  assert.equal(harness.query.value, "第一版草稿：整理今天的发布说明");
  assert.equal(harness.state.drafts.get(STAGED_KEY), "第一版草稿：整理今天的发布说明");
  assert.equal(harness.state.selectedId, null);
  assert.equal(harness.state.composingNew, true);
});

test("switching to a conversation and back restores the staged new-request draft", async () => {
  const harness = await loadHarness();
  const clickNewSession = harness.listeners["new-session:click"];
  assert.ok(clickNewSession, "new-session must register a click listener");
  harness.state.drafts.set("conversation-1", "这是对话草稿");

  // Owner types in a new request, then switches to an existing conversation.
  // 主人在新请求中输入文字，然后切换到已有对话。
  harness.query.value = "新请求的第二版草稿";
  await harness.selectSession("conversation-1");
  assert.equal(harness.query.value, "这是对话草稿", "the conversation keeps its own draft");
  assert.equal(harness.state.drafts.get(STAGED_KEY), "新请求的第二版草稿");
  assert.equal(harness.state.selectedId, "conversation-1");

  // Returning to 新请求 restores the staged text.
  // 返回新请求时恢复暂存的文字。
  clickNewSession();
  assert.equal(harness.query.value, "新请求的第二版草稿");
  assert.equal(harness.state.selectedId, null);
  assert.equal(harness.state.composingNew, true);
  assert.equal(harness.state.drafts.get("conversation-1"), "这是对话草稿");
});

test("createSession clears the staged new-request draft only when composingNew", async () => {
  const source = sliceFunction(await readFile(APP_PATH, "utf8"), "createSession");
  assert.ok(
    /if \(state\.composingNew\) state\.drafts\.delete\("__new-request__"\);/.test(source),
    "createSession must delete the staged new-request draft when composingNew is true",
  );
});
