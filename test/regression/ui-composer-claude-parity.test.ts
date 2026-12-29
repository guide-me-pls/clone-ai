/**
 * Composer parity contracts: one aligned tool rail, one model/effort column,
 * and a live composer while a turn is running.
 * 输入区对齐契约：统一工具轨、模型/强度单列选择器、回合运行时仍可补充。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the composer is one tool rail with a combined model/effort trigger and no separate select row", async () => {
  const html = await read("apps/desktop/ui/index.html");
  const form = html.slice(html.indexOf('<form class="composer"'), html.indexOf("</form>", html.indexOf('<form class="composer"')) + 7);
  assert.match(form, /id="query"/);
  assert.match(form, /id="attachment-preview" hidden/);
  assert.match(form, /class="composer-toolbar"/);
  assert.ok(form.indexOf('id="query"') < form.indexOf('id="attach"'));
  assert.ok(form.indexOf('id="attach"') < form.indexOf('id="voice-input"'));
  assert.ok(form.indexOf('id="voice-input"') < form.indexOf('id="composer-choice-trigger"'));
  assert.ok(form.indexOf('id="composer-choice-trigger"') < form.indexOf('id="submit"'));
  assert.doesNotMatch(form, /id="stop-turn"/);
  assert.match(form, /id="composer-choice-trigger"[^>]*aria-haspopup="dialog" aria-expanded="false" aria-controls="composer-choice-menu"/);
  assert.match(form, /id="composer-choice-menu"[^>]*role="dialog"[^>]*hidden/);
  assert.match(form, /id="composer-choice-models"[^>]*role="radiogroup"/);
  assert.match(form, /id="composer-choice-efforts"[^>]*role="radiogroup"/);
  assert.doesNotMatch(form, /composer-effort-caveat/);
  assert.ok(form.indexOf('id="composer-choice-models"') < form.indexOf('class="composer-choice-divider"'));
  assert.ok(form.indexOf('class="composer-choice-divider"') < form.indexOf('id="composer-choice-efforts"'));
  assert.doesNotMatch(form, /id="composer-model"|id="composer-effort"|class="composer-options"/);
  // Refined 1.8-stroke microphone, filled stop square and arrow-up send icon.
  // 更克制的 1.8 描边麦克风、实心停止方块与向上箭头发送图标。
  const voice = form.slice(form.indexOf('id="voice-input"'), form.indexOf('id="composer-choice-trigger"'));
  assert.match(voice, /stroke-width="1\.8"/);
  assert.match(voice, /M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z/);
  const action = form.slice(form.indexOf('id="submit"'), form.indexOf("</button>", form.indexOf('id="submit"')));
  assert.match(action, /data-action="send"/);
  assert.match(action, /class="send-icon"[^>]*><path d="M12 19V5"\/><path d="m5\.5 11\.5 6\.5-6\.5 6\.5 6\.5"\/><\/svg>/);
  assert.match(action, /class="stop-icon"[^>]*fill="currentColor"[^>]*><rect x="7\.5" y="7\.5" width="9" height="9" rx="2\.25"\/><\/svg>/);
});

test("composer CSS aligns every footer action and stacks model and effort in one popover column", async () => {
  const css = await read("apps/desktop/ui/redesign.css");
  assert.match(css, /\.composer \{[\s\S]*?flex-direction: column;[\s\S]*?border-radius: 20px;/);
  assert.match(css, /\.composer-toolbar \{[\s\S]*?align-items: center;[\s\S]*?justify-content: space-between;/);
  assert.match(css, /\.composer-toolbar-end \{[^}]*justify-content: flex-end/);
  assert.match(css, /\.composer \.attach,\s*\.composer \.voice \{[\s\S]*?flex: 0 0 36px;[\s\S]*?width: 36px;[\s\S]*?height: 36px;/);
  assert.match(css, /\.composer \.send,\s*\.composer \.stop \{[\s\S]*?flex: 0 0 36px;[\s\S]*?width: 36px;[\s\S]*?height: 36px;[\s\S]*?border-radius: 50%;/);
  assert.match(css, /\.composer \.send svg,\s*\.composer \.stop svg \{[\s\S]*?grid-area: 1 \/ 1;[\s\S]*?transition: opacity/);
  assert.match(css, /\.composer \.send \.stop-icon,\s*\.composer \.stop \.send-icon \{[\s\S]*?opacity: 0;[\s\S]*?transform: scale\(\.55\);/);
  assert.doesNotMatch(css, /\.composer \.voice \{[\s\S]*?flex: 0 0 46px/);
  assert.match(css, /\.composer-choice-trigger \{[\s\S]*?height: 34px;[\s\S]*?border: 1px solid transparent;[\s\S]*?background: transparent;/);
  assert.match(css, /\.composer-choice-menu \{[\s\S]*?position: absolute;[\s\S]*?bottom: calc\(100% \+ 10px\);[\s\S]*?width: 292px;[\s\S]*?max-height:[\s\S]*?overflow-y: auto;/);
  assert.match(css, /\.composer-choice-section \{ display: grid; gap: 2px; \}/);
  assert.match(css, /\.composer-choice-divider \{ height: 1px;/);
  assert.match(css, /\.composer-choice-item\[aria-checked="true"\]/);
  assert.match(css, /@media \(max-width: 560px\) \{[\s\S]*?\.composer-choice \{ position: static; \}[\s\S]*?\.composer-choice-menu \{ right: 0; bottom: calc\(100% \+ 8px\); width: min\(320px, 100%\);/);
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?\.composer \.attach,[\s\S]*?\.composer \.voice,[\s\S]*?\.composer \.send,[\s\S]*?\.composer \.stop \{[^}]*flex-basis: 44px; width: 44px; height: 44px;/);
  assert.match(css, /html\[data-theme="dark"\] \.composer \.attach,\s*html\[data-theme="dark"\] \.composer \.voice \{[^}]*color: var\(--qw-text-tertiary\); background: transparent;/);
  assert.match(css, /html\[data-theme="dark"\] \.composer \.stop \{[^}]*color: var\(--qw-text\); background: var\(--qw-surface-raised\);/);
});

test("syncComposer merges send and stop into one action button while a turn is running", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function composerDraftHasContent");
  const end = app.indexOf("async function createSession", start);
  assert.ok(start >= 0 && end > start, "composer sync helpers must exist");
  const submit = {
    hidden: true,
    disabled: true,
    type: "submit",
    dataset: { action: "send" } as Record<string, string>,
    classes: new Set<string>(["send"]),
    attrs: new Map<string, string>([["data-i18n", "send"], ["aria-label", "send"]]),
    classList: {
      toggle(name: string, value: boolean) {
        if (value) submit.classes.add(name);
        else submit.classes.delete(name);
      },
      contains(name: string) { return submit.classes.has(name); },
    },
    getAttribute(name: string) { return submit.attrs.get(name) ?? null; },
    setAttribute(name: string, value: string) { submit.attrs.set(name, value); },
  };
  const query = { value: "" };
  const voice = { disabled: true };
  const elements: Record<string, unknown> = { query, submit, "voice-input": voice };
  const hint = { dataset: {} as Record<string, string>, textContent: "" };
  const state = { routing: false, locale: "zh-CN", attachments: [], attachmentsPending: [] };
  let running = false;
  const stream = { stop() {} };
  let stopped = 0;
  const window: { CloneNative: Record<string, unknown> } = { CloneNative: { startVoiceInput() {} } };
  const api = runInNewContext(
    `${app.slice(start, end)}; ({ syncComposer, composerHintText, handleComposerActionClick })`,
    {
      $: (id: string) => elements[id],
      document: { querySelector: (selector: string) => selector === ".composer-hint" ? hint : null },
      state,
      window,
      t: (key: string) => key,
      currentStream: () => running ? stream : undefined,
      renderComposerChoice: () => undefined,
      stopActiveTurn: () => { stopped += 1; },
    },
  ) as {
    syncComposer: () => void;
    composerHintText: (running: boolean) => { key: string; text: string };
    handleComposerActionClick: (event: { currentTarget: typeof submit; preventDefault: () => void }) => void;
  };

  api.syncComposer();
  assert.equal(submit.hidden, false);
  assert.equal(submit.disabled, false);
  assert.equal(submit.type, "submit");
  assert.equal(submit.dataset.action, "send");
  assert.equal(submit.classes.has("send"), true);
  assert.equal(submit.classes.has("stop"), false);
  assert.equal(submit.getAttribute("aria-label"), "send");
  assert.equal(voice.disabled, false);
  assert.equal(hint.textContent, "Enter 发送 · Shift + Enter 换行");

  running = true;
  query.value = "";
  api.syncComposer();
  assert.equal(submit.hidden, false, "the single action button stays visible while running");
  assert.equal(submit.type, "button", "the running empty button is a stop button, not a submit button");
  assert.equal(submit.dataset.action, "stop");
  assert.equal(submit.classes.has("stop"), true);
  assert.equal(submit.classes.has("send"), false);
  assert.equal(submit.disabled, false, "stop must stay clickable while running");
  assert.equal(submit.getAttribute("aria-label"), "stop-turn");
  assert.equal(submit.getAttribute("data-i18n"), "stop-turn");
  assert.equal(voice.disabled, false, "voice must stay enabled while running");
  assert.match(hint.textContent, /立即补充/);

  let prevented = 0;
  api.handleComposerActionClick({ currentTarget: submit, preventDefault: () => { prevented += 1; } });
  assert.equal(stopped, 1, "clicking the merged button in stop mode stops the turn");
  assert.equal(prevented, 1);

  query.value = "继续补充";
  api.syncComposer();
  assert.equal(submit.type, "submit", "typed guidance turns the same button back into send");
  assert.equal(submit.dataset.action, "send");
  assert.equal(submit.classes.has("send"), true);
  assert.equal(submit.classes.has("stop"), false);
  assert.equal(submit.disabled, false, "typed guidance enables send while running");
  assert.equal(submit.getAttribute("aria-label"), "send");
  api.handleComposerActionClick({ currentTarget: submit, preventDefault: () => { prevented += 1; } });
  assert.equal(stopped, 1, "clicking send while running must queue, not stop");
  assert.equal(prevented, 1);

  state.routing = true;
  api.syncComposer();
  assert.equal(submit.disabled, true, "routing disables send");
  assert.equal(voice.disabled, true, "routing disables voice");

  state.routing = false;
  running = false;
  window.CloneNative = {};
  api.syncComposer();
  assert.equal(voice.disabled, true, "missing native bridge disables voice");
  assert.equal(submit.dataset.action, "send");
  assert.match(api.composerHintText(false).text, /Enter 发送/);
  assert.match(api.composerHintText(true).text, /Esc 停止/);
});

test("voice final auto-send still submits while a turn is running so it queues", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function mergeVoiceText");
  const end = app.indexOf("const icon =", start);
  assert.ok(start >= 0 && end > start);
  const voiceBlock = app.slice(start, end);
  assert.doesNotMatch(voiceBlock, /currentStream\(\) === undefined/);

  class FakeTextArea {
    value = "";
    selectionStart = 0;
    selectionEnd = 0;
    setSelectionRange(start: number, end: number): void {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    dispatchEvent(): boolean { return true; }
  }
  const query = new FakeTextArea();
  const button = {
    title: "",
    attrs: new Map<string, string>(),
    classes: new Set<string>(),
    classList: { toggle(name: string, value: boolean): void { if (value) button.classes.add(name); else button.classes.delete(name); } },
    setAttribute(name: string, value: string): void { button.attrs.set(name, value); },
  };
  const form = { submits: 0, requestSubmit(): void { form.submits += 1; } };
  const api = runInNewContext(
    `(function () {
${voiceBlock}
return { voiceInput, handleVoiceEvent, startVoiceInput };
})()`,
    {
      HTMLTextAreaElement: FakeTextArea,
      Event: class {
        type: string;
        constructor(type: string) { this.type = type; }
      },
      document: { documentElement: { lang: "zh-CN" } },
      navigator: { language: "zh-CN" },
      state: { simpleExperience: { voiceAutoSend: true }, routing: false },
      currentStream: () => ({ stop() {} }),
      window: { CloneNative: { startVoiceInput() {}, stopVoiceInput() {}, cancelVoiceInput() {} } },
      $: (id: string) => id === "query" ? query : id === "voice-input" ? button : id === "request-form" ? form : undefined,
      t: (key: string) => key,
      announce: () => undefined,
      resizeComposer: () => undefined,
    },
  ) as { startVoiceInput: () => void; handleVoiceEvent: (event: Record<string, unknown>) => void };
  api.startVoiceInput();
  api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  api.handleVoiceEvent({ type: "final", text: "运行中追加一句" });
  assert.equal(form.submits, 1, "a running turn must still receive the spoken follow-up through submit");
  assert.equal(query.value, "运行中追加一句");
});

test("combined picker wiring and slash commands target the same saved choice", async () => {
  const app = await read("apps/desktop/ui/app.js");
  assert.match(app, /\$\("composer-choice-trigger"\)\?\.addEventListener\("click", \(\) => setComposerChoiceOpen\(!state\.composerChoiceOpen\)\)/);
  assert.match(app, /data-composer-choice-model[\s\S]*?applyComposerChoice\(\{ model: target\.getAttribute\("data-composer-choice-model"\) \|\| "" \}\)/);
  assert.match(app, /applyComposerChoice\(\{ effort: target\.getAttribute\("data-composer-choice-effort"\) \|\| "" \}\)/);
  assert.match(app, /function applyComposerChoice\(patch\) \{[\s\S]*?writeTurnChoice\(activeConversationId\(\), next\);/);
  assert.match(app, /command: "\/model"[\s\S]*?applyComposerChoice\(\{ model: value \}\)/);
  assert.match(app, /command: "\/effort"[\s\S]*?applyComposerChoice\(\{ effort: value \}\)/);
  assert.match(app, /event\.key === "Escape" && state\.composerChoiceOpen/);
  assert.match(app, /if \(conversationId && state\.streams\.has\(conversationId\)\) \{[\s\S]*?await queueFollowUp\(conversationId, query\);[\s\S]*?syncComposer\(\);/);
  assert.match(app, /document\.addEventListener\("click", \(event\) => \{[\s\S]*?event\.target\.closest\("#composer-choice"\)/);
  const commandsStart = app.indexOf("function slashCommands");
  const commandsEnd = app.indexOf("function slashQuery", commandsStart);
  assert.ok(commandsStart >= 0 && commandsEnd > commandsStart, "slashCommands must exist");
  const applied: Array<Record<string, string>> = [];
  const messages: string[] = [];
  const commands = runInNewContext(`${app.slice(commandsStart, commandsEnd)}; slashCommands()`, {
    selectableModels: () => [{ value: "provider/model-a", label: "Model A" }],
    effortLevelLabel: (level: string) => `${level} label`,
    declaredReasoningLevelsFor: () => ["none", "low", "high"],
    effectiveComposerChoice: (choice: { model: string; effort: string }) => choice,
    readTurnChoice: () => ({ model: "", effort: "" }),
    activeConversationId: () => "",
    applyComposerChoice: (patch: Record<string, string>) => { applied.push(patch); },
    announce: (message: string) => { messages.push(message); },
    $: () => ({ click() {} }),
    stopActiveTurn: () => undefined,
    applyTheme: () => undefined,
    openCommandPalette: () => undefined,
    openSettings: () => undefined,
    selectSettingsSection: () => undefined,
  }) as Array<{
    command: string;
    argument?: {
      options?: () => Array<{ value: string; label: string; detail?: string }>;
      apply?: (value: string) => void;
    };
  }>;
  const outcomes: Record<string, Array<Record<string, string>>> = {};
  for (const name of ["/model", "/effort"]) {
    applied.length = 0;
    messages.length = 0;
    const command = commands.find((item) => item.command === name);
    assert.ok(command?.argument?.options && command.argument.apply, `${name} must offer argument choices`);
    const options = command.argument.options();
    assert.ok(options.length > 0, `${name} must offer concrete choices`);
    assert.ok(options.every((option) => option.value.trim().length > 0), `${name} must not offer an empty reset value`);
    assert.ok(
      options.every((option) => !/跟随设置|默认模型|使用模型默认/.test(`${option.label} ${option.detail ?? ""}`)),
      `${name} must not offer default or follow-settings wording`,
    );
    command.argument.apply("");
    assert.deepEqual(applied, [], `${name} must ignore an empty reset value`);
    command.argument.apply(options[0]!.value);
    assert.equal(applied.length, 1, `${name} must persist a concrete choice`);
    assert.equal(messages.length, 1, `${name} must announce the concrete choice`);
    assert.ok(messages.every((message) => !/跟随设置|默认模型|使用模型默认/.test(message)), "announcements must not mention default wording");
    outcomes[name] = [...applied];
  }
  assert.deepEqual(JSON.parse(JSON.stringify(outcomes["/model"])), [{ model: "provider/model-a" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(outcomes["/effort"])), [{ effort: "none" }]);
  const locale = await read("src/desktop/ui-locale.ts");
  for (const key of [
    "composer-choice-label",
    "composer-choice-aria",
    "composer-hint-idle",
    "composer-hint-running",
    "composer-select-model",
    "composer-select-effort",
  ]) {
    const matches = locale.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.ok(matches.length >= 2, `${key} must exist in both languages`);
  }
  for (const key of ["composer-default", "effort-default"]) {
    const matches = locale.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.equal(matches.length, 0, `${key} is obsolete and must be removed from the locale tables`);
  }
  assert.match(locale, /"gateway-clear": "恢复默认模型"/, "the settings gateway-clear wording stays unchanged");
});

test("the composer picker resolves and renders only explicit choices, without persisting fallbacks", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function selectableModels");
  const end = app.indexOf("function setComposerChoiceOpen", start);
  assert.ok(start >= 0 && end > start, "the composer choice helpers must exist");
  const markupStart = app.indexOf("function composerChoiceItemMarkup", start);
  const markupEnd = app.indexOf("function composerChoiceAriaLabel", markupStart);
  assert.ok(markupStart >= 0 && markupEnd > markupStart, "the composer choice markup must exist");
  const composerSource = app.slice(start, end);
  assert.doesNotMatch(composerSource, /composer-default|effort-default|默认模型|使用模型默认|跟随设置/);
  assert.doesNotMatch(app.slice(markupStart, markupEnd), /composerChoiceItemMarkup\("(?:model|effort)", "",/);

  type FakeElement = {
    dataset: Record<string, string>;
    innerHTML: string;
    textContent: string;
    title: string;
    hidden: boolean;
    attributes: Record<string, string>;
    setAttribute(name: string, value: string): void;
  };
  const elements = new Map<string, FakeElement>();
  const $ = (id: string): FakeElement | undefined => {
    if (!elements.has(id)) {
      elements.set(id, {
        dataset: {},
        innerHTML: "",
        textContent: "",
        title: "",
        hidden: false,
        attributes: {},
        setAttribute(name: string, value: string) { this.attributes[name] = value; },
      });
    }
    return elements.get(id);
  };
  const strings: Record<string, string> = {
    "composer-select-model": "选择模型",
    "composer-select-effort": "选择强度",
    "composer-choice-current": "当前选择",
    "composer-choice-aria": "模型与推理强度：{model}，{effort}",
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
  const state = {
    locale: "zh-CN",
    selectedId: null as string | null,
    composingNew: false,
    dashboard: { sessions: [] as Array<Record<string, unknown>> },
    turnChoices: {} as Record<string, { model: string; effort: string }>,
    config: { config: {} as Record<string, string> },
    modelOptions: [] as Array<{ reference: string; label: string; provider?: string }>,
    modelOptionDefaults: { model: "", effort: "" },
    gateways: [] as Array<{ id: string; models: Array<{ id: string; reasoningLevels?: string[] }> }>,
  };
  const storage = new Map<string, string>();
  const storageWrites: Array<{ key: string; value: string | null }> = [];
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storageWrites.push({ key, value }); storage.set(key, value); },
    removeItem: (key: string) => { storageWrites.push({ key, value: null }); storage.delete(key); },
  };
  const apiCalls: Array<{ url: string; method: string }> = [];
  const apiFetch = (url: string, init?: { method?: string }) => {
    apiCalls.push({ url, method: init?.method ?? "GET" });
    return Promise.resolve({});
  };
  const composer = runInNewContext(
    `${app.slice(start, end)}; ({ renderComposerChoice, writeTurnChoice })`,
    {
      state,
      $,
      api: apiFetch,
      localStorage,
      MAIN_CONVERSATION_ID: "main-agent-conversation",
      t: (key: string) => strings[key] ?? key,
      escape: (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]!)),
    },
  ) as {
    renderComposerChoice: () => void;
    writeTurnChoice: (conversationId: string, choice: { model: string; effort: string }) => void;
  };
  composer.renderComposerChoice();
  const modelLabel = elements.get("composer-choice-model-label");
  const effortLabel = elements.get("composer-choice-effort-label");
  const modelList = elements.get("composer-choice-models");
  const effortList = elements.get("composer-choice-efforts");
  const trigger = elements.get("composer-choice-trigger");
  assert.ok(modelLabel && effortLabel && modelList && effortList && trigger);

  // Nothing is configured yet: explicit prompts, never default wording, and
  // rendering never writes a fallback to storage or the daemon.
  // 尚未配置：显示明确提示，不出现"默认"措辞；渲染绝不把回退值写入存储或守护进程。
  assert.equal(modelLabel.textContent, "选择模型");
  assert.equal(effortLabel.textContent, "选择强度");
  assert.equal(modelList.innerHTML, "", "no empty-value model row is rendered");
  assert.equal(effortList.innerHTML, "", "no effort rows before the gateway declares levels");
  assert.doesNotMatch(`>${modelList.innerHTML}<${effortList.innerHTML}`, /data-composer-choice-(?:model|effort)=""/);
  assert.doesNotMatch(`${modelList.innerHTML} ${effortList.innerHTML} ${modelLabel.textContent} ${effortLabel.textContent}`, /默认模型|使用模型默认/);
  assert.equal(trigger.attributes["aria-label"], "模型与推理强度：选择模型，选择强度");
  assert.equal(apiCalls.length, 0, "rendering must not call the turn-choice API");
  assert.equal(storageWrites.length, 0, "rendering must not persist a fallback");

  state.modelOptions = [
    { reference: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "magpie" },
    { reference: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra", provider: "magpie" },
  ];
  state.gateways = [{
    id: "magpie",
    models: [
      { id: "deepseek/deepseek-v4.1-flash", reasoningLevels: ["low", "high", "max"] },
      { id: "openai/gpt-6.1-terra", reasoningLevels: ["none", "low", "high", "ultra", "persistent"] },
    ],
  }];
  state.config.config.mainAgentModel = "deepseek/deepseek-v4.1-flash";
  composer.renderComposerChoice();
  assert.equal(modelLabel.textContent, "DeepSeek V4.1 Flash");
  assert.equal(effortLabel.textContent, "低", "the model's first declared level is checked");
  assert.match(modelList.innerHTML, /aria-checked="true" data-composer-choice-model="deepseek\/deepseek-v4\.1-flash"/);
  assert.match(effortList.innerHTML, /aria-checked="true" data-composer-choice-effort="low"/);
  assert.doesNotMatch(effortList.innerHTML, /composer-choice-group-label|其他已知|可能映射/);

  // Changing the configured model or effort re-renders the picker signatures
  // and the trigger labels without writing any choice.
  // 修改配置的模型或强度会按选择器签名重绘菜单与触发器，且不写入任何选择。
  state.config.config.mainAgentEffort = "high";
  composer.renderComposerChoice();
  assert.equal(effortLabel.textContent, "高");
  assert.match(effortList.innerHTML, /aria-checked="true" data-composer-choice-effort="high"/);
  state.config.config.mainAgentModel = "openai/gpt-6.1-terra";
  composer.renderComposerChoice();
  assert.equal(modelLabel.textContent, "GPT-6.1 Terra");
  assert.match(modelList.innerHTML, /aria-checked="true" data-composer-choice-model="openai\/gpt-6\.1-terra"/);

  // The /api/options defaults fill in when config has no default.
  // 配置没有默认值时，采用 /api/options 返回的默认值。
  state.config.config = {};
  state.modelOptionDefaults = { model: "deepseek/deepseek-v4.1-flash", effort: "max" };
  composer.renderComposerChoice();
  assert.equal(modelLabel.textContent, "DeepSeek V4.1 Flash");
  assert.equal(effortLabel.textContent, "最高");
  assert.equal(apiCalls.length, 0);
  assert.equal(storageWrites.length, 0, "resolved defaults are never persisted by rendering");

  // A saved conversation choice wins over the configured/default values.
  // 对话已保存的选择优先于配置默认值与 /api/options 默认值。
  storage.set("clone-ai:turn-choice:new", JSON.stringify({ model: "openai/gpt-6.1-terra", effort: "ultra" }));
  composer.renderComposerChoice();
  assert.equal(modelLabel.textContent, "GPT-6.1 Terra");
  assert.equal(effortLabel.textContent, "极限");
  assert.match(modelList.innerHTML, /aria-checked="true" data-composer-choice-model="openai\/gpt-6\.1-terra"/);
  assert.match(effortList.innerHTML, /aria-checked="true" data-composer-choice-effort="ultra"/);
  assert.equal(storageWrites.length, 0);
  assert.equal(apiCalls.length, 0);

  // Persisting an explicit choice still goes through writeTurnChoice for the
  // conversation: local cache plus the daemon's turn-choice endpoint.
  // 显式选择仍通过 writeTurnChoice 按对话保存：本地缓存加守护进程的 turn-choice 接口。
  composer.writeTurnChoice("conversation-a", { model: "openai/gpt-6.1-terra", effort: "low" });
  assert.deepEqual(JSON.parse(storage.get("clone-ai:turn-choice:conversation-a") ?? "{}"), { model: "openai/gpt-6.1-terra", effort: "low" });
  assert.deepEqual(JSON.parse(JSON.stringify(state.turnChoices["conversation-a"])), { model: "openai/gpt-6.1-terra", effort: "low" });
  assert.deepEqual(apiCalls.at(-1), { url: "/api/main-agent/turn-choice", method: "PUT" });
});
