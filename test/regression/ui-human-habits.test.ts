import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { uiStrings } from "../../src/desktop/ui-locale.ts";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
}

test("sidebar rows show only the topic title and keep parent context in the accessible name", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function sessionMarkup");
  const end = app.indexOf("function renderSessions", start);
  assert.ok(start >= 0 && end > start, "sessionMarkup must exist");
  const sessionMarkup = runInNewContext(
    `${app.slice(start, end)}; sessionMarkup`,
    {
      state: { selectedId: null },
      escape: escapeHtml,
      plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim(),
      t: (key: string) => (({
        "session-flag-approval": "需你确认",
        "session-flag-review": "需你复核",
      } as Record<string, string>)[key] ?? key),
      statusMeta: () => ({ label: "已完成", className: "completed", dot: "completed" }),
    },
  ) as (session: unknown, options?: unknown) => string;

  const markup = sessionMarkup(
    { id: "run-1", kind: "task", title: "派发二", preview: "等待确认", status: "waiting_approval" },
    { context: "整理资料" },
  );
  assert.doesNotMatch(markup, /session-meta/);
  assert.doesNotMatch(markup, /等待确认/);
  assert.match(markup, /title="所属对话 · 整理资料 · 派发二"/);
  assert.match(markup, /aria-label="所属对话 · 整理资料 · 派发二"/);
  assert.match(markup, /session-flag-approval/);
});

test("sidebar empty state stays quiet while the header keeps the single new-request action", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function renderSessions");
  const end = app.indexOf("function renderSchedules", start);
  assert.ok(start >= 0 && end > start, "renderSessions must exist");
  const source = app.slice(start, end);
  assert.doesNotMatch(source, /session\.preview/);

  const strings = uiStrings("zh-CN") as Record<string, string>;
  const elements = new Map<string, { innerHTML: string; textContent: string }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "" });
    return elements.get(id)!;
  };
  const renderSessions = runInNewContext(
    `${source}; renderSessions`,
    {
      state: { selectedId: null, signatures: {} },
      $: element,
      t: (key: string) => strings[key] ?? key,
      escape: escapeHtml,
      plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim(),
      sessionTime: (session: { updatedAt?: string }) => Date.parse(session.updatedAt ?? "") || 0,
      statusMeta: () => ({ label: "已完成", className: "completed", dot: "completed" }),
    },
  ) as (sessions: unknown[]) => void;

  renderSessions([]);
  const markup = elements.get("session-list")!.innerHTML;
  assert.match(markup, /class="empty-sessions"/);
  assert.doesNotMatch(markup, /<button/);
  assert.doesNotMatch(markup, /data-new-session="1"/);
});

test("topbar and composer keep only essential chrome", async () => {
  const html = await read("index.html");
  const app = await read("app.js");
  const redesign = await read("redesign.css");
  assert.doesNotMatch(html, /private-pill/);
  assert.match(html, /id="session-subtitle" hidden/);
  assert.match(html, /id="workbench-dev-toggle"[^>]*title="打开文件与轨迹工作台"/);
  assert.doesNotMatch(html, /<span>文件与轨迹<\/span>/);
  assert.match(html, /id="composer-choice-trigger"[^>]*aria-haspopup="dialog"/);
  assert.match(html, /id="composer-choice-menu"[^>]*role="dialog"/);
  assert.match(html, /id="composer-choice-models"[^>]*role="radiogroup"/);
  assert.match(html, /id="composer-choice-efforts"[^>]*role="radiogroup"/);
  assert.doesNotMatch(html, /id="composer-model"|id="composer-effort"|class="composer-options"/);
  assert.doesNotMatch(html, /composer-option-note|composer-choice-note/);
  assert.match(html, /id="composer-choice-model-label"[^>]*data-i18n="composer-select-model"[^>]*>选择模型</);
  assert.match(html, /id="composer-choice-effort-label"[^>]*data-i18n="composer-select-effort"[^>]*>选择强度</);
  assert.doesNotMatch(html, /默认模型|使用模型默认/);
  assert.match(html, /class="composer-hint"[^>]*>Enter 发送 · Shift \+ Enter 换行</);
  assert.match(html, /id="attach"[^>]*title="[^"]*截图可粘贴[^"]*文件可拖入/);
  const composerStart = app.indexOf("function composerChoiceItemMarkup");
  const composerEnd = app.indexOf("function composerChoiceAriaLabel", composerStart);
  assert.ok(composerStart >= 0 && composerEnd > composerStart, "the composer choice markup must exist");
  const composerSource = app.slice(composerStart, composerEnd);
  assert.doesNotMatch(composerSource, /composer-default|effort-default|默认模型|使用模型默认|跟随设置/);
  assert.doesNotMatch(composerSource, /composerChoiceItemMarkup\("(?:model|effort)", "",/);
  const modelCommandStart = app.indexOf('command: "/model"');
  const searchCommandStart = app.indexOf('command: "/search"', modelCommandStart);
  assert.ok(modelCommandStart >= 0 && searchCommandStart > modelCommandStart, "the model and effort slash commands must exist");
  const slashChoiceSource = app.slice(modelCommandStart, searchCommandStart);
  assert.doesNotMatch(slashChoiceSource, /跟随设置/);
  assert.doesNotMatch(slashChoiceSource, /value:\s*""/);
  assert.doesNotMatch(slashChoiceSource, /恢复为跟随设置/);

  const topbarStart = app.indexOf("function setTopbar");
  const topbarEnd = app.indexOf("function traceMarkup", topbarStart);
  assert.ok(topbarStart >= 0 && topbarEnd > topbarStart, "setTopbar must exist");
  const topbar = app.slice(topbarStart, topbarEnd);
  assert.doesNotMatch(topbar, /session\.preview|session\.updatedAt|time\(/);
  assert.match(topbar, /subtitle\.hidden = true/);
  assert.match(topbar, /statusPill\.hidden = statusHidden/);
  assert.match(redesign, /\.topbar-title p \{ display: none; \}/);
  assert.match(redesign, /\.topbar-title \{[^}]*grid-template-columns:\s*minmax\(\s*0,\s*1fr\s*\)/);
  assert.match(redesign, /\.topbar-kicker \{(?=[^}]*overflow: hidden)(?=[^}]*text-overflow: ellipsis)(?=[^}]*white-space: nowrap)[^}]*\}/);
  assert.match(redesign, /\.topbar-title h1 \{(?=[^}]*overflow: hidden)(?=[^}]*text-overflow: ellipsis)(?=[^}]*white-space: nowrap)(?=[^}]*min-width: 0)[^}]*\}/);
  assert.match(redesign, /\.workbench-dev-toggle \{[^}]*width: 30px/);
  assert.match(redesign, /\.status-pill \{[^}]*border-color: transparent/);
  assert.match(redesign, /\.composer-choice-trigger \{[^}]*height: 34px/);
});

test("autonomy collapses when off and completed agent work leaves only final results", async () => {
  const app = await read("app.js");
  const redesign = await read("redesign.css");
  assert.match(app, /const compact = !data\.enabled;/);
  assert.match(app, /banner\.classList\.toggle\("is-compact", compact\)/);
  assert.match(redesign, /\.autonomy-banner\.is-compact \.autonomy-banner-desc/);
  assert.match(redesign, /\.autonomy-banner\.is-compact \.autonomy-budget-meters/);
  assert.match(redesign, /\.autonomy-banner\.is-compact \.autonomy-btn-details/);

  const start = app.indexOf("function agentFixHint");
  const end = app.indexOf("function approvalMarkup", start);
  assert.ok(start >= 0 && end > start, "agentsMarkup must exist");
  const markupFor = (session: unknown) => runInNewContext(
    `${app.slice(start, end)}; agentsMarkup(sessionParam)`,
    {
      escape: escapeHtml,
      icon: () => "",
      disclosureOpen: () => false,
      statusMeta: (status: string) => ({ label: status, dot: status }),
      displayAgentTitle: (agent: { title: string }) => agent.title,
      displayAgentDetail: (agent: { summary?: string }) => agent.summary ?? "",
      providerLabel: (id: string) => id,
      state: { agentFocus: null },
      outcomeCards: () => "",
      sessionParam: session,
    },
  ) as string;

  const quiet = markupFor({
    id: "conversation-1",
    status: "completed",
    subagents: [{ id: "agent-1", runId: "run-1", title: "整理", status: "completed", summary: "done", evidence: [] }],
  });
  assert.equal(quiet, "");
  assert.doesNotMatch(quiet, /Agent 协作|activity-card|整理/);

  const attention = markupFor({
    id: "conversation-1",
    status: "running",
    subagents: [{ id: "agent-1", runId: "run-1", title: "整理", status: "failed", summary: "failed", evidence: [] }],
  });
  assert.doesNotMatch(attention, /activity-card--quiet/);
  assert.match(attention, /需要处理/);
  assert.match(attention, /1 项没有完成/);
});

test("audit links reveal on hover and focus while the log head stays in flow", async () => {
  const app = await read("app.js");
  const components = await read("components.css");
  const redesign = await read("redesign.css");
  assert.match(app, /<div class="log-basis-actions">/);
  assert.match(redesign, /\.log-basis-actions \{[^}]*opacity: 0/);
  assert.match(redesign, /\.log-entry:hover \.log-basis-actions/);
  assert.match(redesign, /\.log-entry:focus-within \.log-basis-actions/);
  assert.match(redesign, /\.log-entry\[data-log-status="failed"\] \.log-basis-actions/);
  assert.match(redesign, /\.log-entry\[data-log-status="started"\] \.log-basis-actions/);

  const entryStart = app.indexOf("function logEntryMarkup");
  const entryEnd = app.indexOf("function turnLogMarkup", entryStart);
  assert.ok(entryStart >= 0 && entryEnd > entryStart, "logEntryMarkup must exist");
  assert.doesNotMatch(app.slice(entryStart, entryEnd), /log-step-label/);
  assert.match(components, /\.log-entry-head\s*\{[^}]*position:\s*static/);
  assert.doesNotMatch(components, /\.log-entry-head\s*\{[^}]*position:\s*sticky/);
});

test("sidebar keyboard navigation is scoped and rows stay single-line", async () => {
  const app = await read("app.js");
  const redesign = await read("redesign.css");
  assert.match(app, /const sessionList = \$\("session-list"\);\s*if \(sessionList\?\.contains\(document\.activeElement\)\)/);
  assert.match(app, /"ArrowUp", "Home", "End"/);
  assert.match(redesign, /\.session \{ min-height: 34px; align-items: center; padding: 6px 10px; \}/);
  assert.match(redesign, /\.session \.session-title \{[^}]*white-space: nowrap/);
  assert.match(redesign, /\.session \.session-title \{[^}]*text-overflow: ellipsis/);
  assert.match(redesign, /\.status-dot \{ margin-top: 0; \}/);
  assert.doesNotMatch(redesign, /\.empty-sessions \.new-session/);
});
