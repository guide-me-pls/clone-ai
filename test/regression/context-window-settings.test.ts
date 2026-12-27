/**
 * Regression coverage for the context-window settings card: the summary badge
 * must stay on one line, and saving the form must return to the settings
 * section the owner came from (for example Settings → Agent's "Adjust context
 * window" shortcut).
 * 上下文窗口设置卡的回归覆盖：摘要徽标必须保持单行，保存表单后回到所有者进入
 * 「上下文」前所在的分区（例如「设置 → Agent」的「调整上下文窗口」入口）。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const UI = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(UI, name), "utf8");

function slice(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} must exist in app.js`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `${endMarker} must follow ${startMarker} in app.js`);
  return source.slice(start, end);
}

type HarnessOptions = { apiFails?: boolean };

function createHarness(source: string, options: HarnessOptions = {}) {
  const sections = ["audit", "agents", "tools", "memory", "context", "safety", "situation"];
  const notifications: string[] = [];
  const announcements: Array<{ message: string; error?: boolean }> = [];
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
  const focused: string[] = [];
  let failNext = options.apiFails === true;

  class HTMLElementMock {
    dataset: Record<string, string> = {};
    hidden = false;
    tabIndex = 0;
    scrollTop = 0;
    offsetWidth = 0;
    value = "";
    attrs: Record<string, string> = {};
    classList = { toggle() {}, remove() {}, add() {} };
    setAttribute(name: string, value: string) { this.attrs[name] = value; }
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    contains() { return false; }
    focus() { focused.push(this.dataset.settingsSection ?? ""); }
  }

  const tabs = sections.map((section) => {
    const tab = new HTMLElementMock();
    tab.dataset.settingsSection = section;
    return tab;
  });
  const panels = sections.map((section) => {
    const panel = new HTMLElementMock();
    panel.dataset.settingsPanel = section;
    panel.hidden = section !== "agents";
    return panel;
  });
  const content = new HTMLElementMock();
  const modal = new HTMLElementMock();
  modal.attrs["aria-hidden"] = "false";
  const globalInput = new HTMLElementMock();
  globalInput.value = "300000";
  const elements = new Map<string, HTMLElementMock>([["settings-modal", modal], ["context-window-global", globalInput]]);
  for (const section of sections) {
    const tab = new HTMLElementMock();
    tab.dataset.settingsSection = section;
    elements.set(`settings-tab-${section}`, tab);
  }

  const documentMock = {
    activeElement: null,
    contains: () => true,
    querySelector(selector: string) {
      if (selector === ".settings-content") return content;
      const panelMatch = /^\[data-settings-panel="([^"]+)"\]$/.exec(selector);
      if (panelMatch) return panels.find((panel) => panel.dataset.settingsPanel === panelMatch[1]) ?? null;
      const tabMatch = /^\[data-settings-section="([^"]+)"\]$/.exec(selector);
      if (tabMatch) return tabs.find((tab) => tab.dataset.settingsSection === tabMatch[1]) ?? null;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === "[data-settings-section]") return tabs;
      if (selector === "[data-settings-panel]") return panels;
      if (selector === "[data-context-window-model]") return [];
      return [];
    },
  };

  const state: Record<string, any> = {
    settingsSection: "agents",
    settingsReturnSection: null,
    settingsReturnFocus: null,
    settingsScroll: new Map(),
    gatewayLoading: true,
    authority: {},
    authorityLoading: false,
    config: { config: {} },
  };

  const context = {
    state,
    document: documentMock,
    CSS: { escape: (value: string) => value },
    HTMLElement: HTMLElementMock,
    $: (id: string) => elements.get(id) ?? null,
    t: (key: string) => key,
    announce: (message: string, error?: boolean) => { announcements.push({ message, error }); },
    notifyDesktopNavigation: (section: string) => { notifications.push(section); },
    refreshGateways: () => undefined,
    refreshToolsCatalog: () => undefined,
    refreshAuthority: () => undefined,
    loadModelOptions: () => Promise.resolve(),
    renderContextWindowSettings: () => undefined,
    refresh: () => Promise.resolve(),
    setModalInert: () => undefined,
    focusComposerIfVisible: () => undefined,
    api: async (url: string, init?: { body?: string }) => {
      if (failNext) {
        failNext = false;
        throw new Error("保存失败");
      }
      patches.push({ url, body: JSON.parse(init?.body ?? "{}") });
      return { config: { contextWindow: 300000, modelContextWindows: {} } };
    },
  };

  const bundle = [
    slice(source, "function selectSettingsSection(section, forceReset = false, options = {}) {", "function settingsTabs()"),
    slice(source, "function closeSettings() {", "async function createSchedule(query)"),
    slice(source, "async function saveContextWindowForm(event) {", "async function resetAllContextWindows()"),
    "({ selectSettingsSection, closeSettings, saveContextWindowForm })",
  ].join("\n");
  const api = runInNewContext(bundle, context) as {
    selectSettingsSection: (section: string, forceReset?: boolean, options?: Record<string, unknown>) => void;
    closeSettings: () => void;
    saveContextWindowForm: (event?: { preventDefault(): void }) => Promise<void>;
  };
  return { ...api, state, notifications, announcements, patches, focused, modal, panels };
}

test("context-window summary badge keeps its label on one line", async () => {
  const [html, redesign] = await Promise.all([read("index.html"), read("redesign.css")]);
  assert.match(redesign, /\.settings-card \.settings-value \{[^}]*white-space:\s*nowrap/);
  assert.match(redesign, /\.mobile-binding-heading > \.settings-value \{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap/);
  const card = html.slice(html.indexOf('id="context-window-card"'), html.indexOf("</form>", html.indexOf('id="context-window-card"')));
  assert.match(card, /class="mobile-binding-heading"[\s\S]*?<span class="settings-value" id="context-window-summary"><\/span>/);
});

test("saving the context window returns to the section it was opened from", async () => {
  const source = await read("app.js");
  const harness = createHarness(source);

  harness.selectSettingsSection("context");
  assert.equal(harness.state.settingsSection, "context");
  assert.equal(harness.state.settingsReturnSection, "agents");

  await harness.saveContextWindowForm({ preventDefault() {} });
  assert.equal(harness.patches.length, 1);
  assert.equal(harness.patches[0]?.url, "/api/config");
  assert.equal(harness.patches[0]?.body.contextWindow, 300000);
  assert.equal(harness.state.settingsSection, "agents", "saving should return to Settings → Agent");
  assert.equal(harness.state.settingsReturnSection, null, "the return target is consumed once");
  assert.deepEqual(harness.notifications, ["settings", "agents"], "the desktop shell is told to switch back to Agent");
  assert.equal(harness.panels.find((panel) => panel.dataset.settingsPanel === "agents")?.hidden, false);
  assert.equal(harness.panels.find((panel) => panel.dataset.settingsPanel === "context")?.hidden, true);
  assert.equal(harness.focused.at(-1), "agents", "focus follows the restored section tab");
  assert.deepEqual(harness.announcements, [{ message: "context-window-saved", error: undefined }]);

  // Entering Context again records Agent as the origin once more.
  // 再次进入「上下文」时，会把 Agent 重新记为来源分区。
  harness.selectSettingsSection("context");
  assert.equal(harness.state.settingsReturnSection, "agents");
  // A Context panel opened directly (no previous section) stays put on save.
  // 直接打开「上下文」（没有上一分区）时，保存后停留在原处。
  harness.state.settingsReturnSection = null;
  await harness.saveContextWindowForm({ preventDefault() {} });
  assert.equal(harness.state.settingsSection, "context", "without a new origin the save stays on Context");
});

test("a failed save keeps the context panel and its return target for retry", async () => {
  const source = await read("app.js");
  const harness = createHarness(source, { apiFails: true });

  harness.selectSettingsSection("situation");
  harness.selectSettingsSection("context");
  await harness.saveContextWindowForm({ preventDefault() {} });
  assert.equal(harness.state.settingsSection, "context");
  assert.equal(harness.state.settingsReturnSection, "situation");
  assert.deepEqual(harness.announcements, [{ message: "保存失败", error: true }]);

  await harness.saveContextWindowForm({ preventDefault() {} });
  assert.equal(harness.state.settingsSection, "situation", "retry returns to the original section");
});

test("closing settings clears the pending return target", async () => {
  const source = await read("app.js");
  const harness = createHarness(source);

  harness.selectSettingsSection("agents");
  harness.selectSettingsSection("context");
  assert.equal(harness.state.settingsReturnSection, "agents");
  harness.closeSettings();
  assert.equal(harness.state.settingsReturnSection, null);

  harness.modal.attrs["aria-hidden"] = "false";
  harness.selectSettingsSection("context");
  await harness.saveContextWindowForm({ preventDefault() {} });
  assert.equal(harness.state.settingsSection, "context", "a reopened Context panel has no previous page to return to");
});

test("navigating through another section updates the return target", async () => {
  const source = await read("app.js");
  const harness = createHarness(source);

  harness.selectSettingsSection("agents");
  harness.selectSettingsSection("context");
  harness.selectSettingsSection("safety");
  assert.equal(harness.state.settingsReturnSection, null, "leaving Context drops the stale origin");
  harness.selectSettingsSection("context");
  await harness.saveContextWindowForm({ preventDefault() {} });
  assert.equal(harness.state.settingsSection, "safety");
});
