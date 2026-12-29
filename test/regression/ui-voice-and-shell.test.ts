/**
 * Contracts for the restored rich shell with a larger voice button.
 * 恢复完整界面并放大语音按钮后的静态契约。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the rich desktop shell stays visible with schedules, workbench and full settings", async () => {
  const [html, css, app] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("apps/desktop/ui/redesign.css"),
    read("apps/desktop/ui/app.js"),
  ]);
  assert.match(html, /id="schedule-open" type="button">/);
  assert.match(html, /id="workbench-open" type="button">/);
  assert.match(html, /data-i18n="workbench">工作台</);
  assert.match(html, /id="mobile-open" type="button" hidden>/);
  assert.doesNotMatch(html, /id="settings-open-simple"/);
  assert.match(html, /id="workbench-dev-toggle"[^>]*aria-label="打开文件与轨迹工作台"/);
  assert.doesNotMatch(html, /id="workbench-dev-toggle"[^>]* hidden/);
  assert.match(html, /id="new-session"[\s\S]*?data-i18n="new-session">新请求</);
  assert.match(html, /id="session-kind">新请求</);
  assert.doesNotMatch(html, /settings-tab-simple|settings-panel-simple|simple-status-card/);
  for (const section of ["audit", "agents", "tools", "memory", "context", "safety", "situation"]) {
    assert.match(html, new RegExp(`id="settings-tab-${section}"`), `missing settings tab ${section}`);
    assert.match(html, new RegExp(`id="settings-tab-${section}"[^>]*aria-controls="settings-panel-${section}"`));
  }
  assert.match(html, /id="settings-tab-agents"[^>]*aria-selected="true"/);
  assert.doesNotMatch(html, /id="settings-tab-mobile"/);
  assert.match(html, /id="settings-panel-mobile"[^>]*hidden/);
  const situationPanel = html.slice(html.indexOf('id="settings-panel-situation"'), html.indexOf("</section>", html.indexOf('id="settings-panel-situation"')));
  assert.match(situationPanel, /id="config-locale"/);
  assert.match(situationPanel, /id="config-theme"/);
  assert.doesNotMatch(css, /body\.consumer-shell/);
  assert.doesNotMatch(css, /\.composer-options \{ display: none; \}/);
  assert.doesNotMatch(css, /body\.consumer-shell:not\(\.experience-advanced\)/);
  assert.match(app, /settingsSection: "agents"/);
  assert.match(app, /function applySimpleExperience\(\)[\s\S]*?document\.body\.classList\.remove\(className\)/);
  assert.match(app, /for \(const id of \["schedule-open", "workbench-open", "workbench-dev-toggle"/);
  assert.doesNotMatch(app, /body\.classList\.add\("consumer-shell"\)/);
  assert.match(app, /function openMobileBinding\(\)[\s\S]*?return;/);
  assert.doesNotMatch(app, /workbench-health-mobile/);
});

test("the composer uses one aligned tool rail with a quiet voice button and a combined model/effort picker", async () => {
  const [html, css, app] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("apps/desktop/ui/redesign.css"),
    read("apps/desktop/ui/app.js"),
  ]);
  assert.ok(html.indexOf('id="query"') < html.indexOf('id="voice-input"'));
  assert.ok(html.indexOf('id="voice-input"') < html.indexOf('id="composer-choice-trigger"'));
  assert.ok(html.indexOf('id="composer-choice-trigger"') < html.indexOf('id="submit"'));
  assert.doesNotMatch(html, /id="stop-turn"/);
  assert.ok(html.indexOf('id="attach"') > html.indexOf('id="query"'));
  assert.match(html, /class="composer-toolbar"/);
  assert.match(html, /id="composer-choice-trigger"[^>]*aria-haspopup="dialog"/);
  assert.match(html, /id="composer-choice-menu"[^>]*role="dialog"/);
  assert.doesNotMatch(html, /composer-options|id="composer-model"|id="composer-effort"/);
  assert.match(html, /id="composer-choice-model-label"[^>]*data-i18n="composer-select-model"[^>]*>选择模型</);
  assert.match(html, /id="composer-choice-effort-label"[^>]*data-i18n="composer-select-effort"[^>]*>选择强度</);
  assert.doesNotMatch(html, /默认模型|使用模型默认/);
  assert.match(html, /class="composer-hint"[^>]*>Enter 发送 · Shift \+ Enter 换行</);
  const composerStart = app.indexOf("function composerChoiceModelMarkup");
  const composerEnd = app.indexOf("function composerChoiceLabels", composerStart);
  assert.ok(composerStart >= 0 && composerEnd > composerStart, "the composer choice markup must exist");
  assert.doesNotMatch(app.slice(composerStart, composerEnd), /composer-default|effort-default|默认模型|使用模型默认|composerChoiceItemMarkup\("(?:model|effort)", "",/);
  assert.doesNotMatch(html, /voice-label|stop-label/);
  assert.match(css, /\.composer \.attach,\s*\.composer \.voice \{[\s\S]*?width: 36px;[\s\S]*?height: 36px;/);
  assert.match(css, /\.composer \.voice svg \{ width: 19px; height: 19px; \}/);
  assert.match(css, /\.composer \.voice\.is-listening svg \{ animation: voice-pulse/);
  assert.match(css, /\.composer \.send,\s*\.composer \.stop \{[\s\S]*?width: 36px;[\s\S]*?height: 36px;/);
  assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*?flex-basis: 44px; width: 44px; height: 44px;/);
  assert.match(app, /function syncComposer\(\) \{[\s\S]*?voiceButton\.disabled = unsupported \|\| state\.routing === true;/);
  assert.match(app, /function syncComposerSendState\(\) \{[\s\S]*?submit\.hidden = false;/);
  assert.doesNotMatch(app, /voiceButton\.hidden = stream !== undefined/);
  assert.doesNotMatch(app, /submit\.hidden = stream !== undefined \|\| \(consumerShell/);
  assert.match(app, /voiceInput\.autoSend = voiceInput\.emptyDraft &&/);
});

test("unattended autonomy is hidden from the main shell while keeping its markup wired", async () => {
  const [html, app] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("apps/desktop/ui/app.js"),
  ]);
  assert.match(html, /id="autonomy-banner"/);
  assert.match(html, /id="autonomy-details-panel"/);
  assert.match(html, /id="autonomy-banner"[^>]*hidden[^>]*aria-hidden="true"/);
  assert.match(app, /detailsOpen: true/);
  assert.match(app, /autonomy-details-panel"\)\.hidden = compact \|\| !stateAuto\.detailsOpen/);
  const css = await read("apps/desktop/ui/redesign.css");
  assert.match(css, /#autonomy-banner \{ display: none !important; \}/);
});

test("models page wires account import, API presets and one-click switching", async () => {
  const [app, css, html, locale] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/redesign.css"),
    read("apps/desktop/ui/index.html"),
    read("src/desktop/ui-locale.ts"),
  ]);
  assert.match(html, /id="settings-tab-models"[^>]*data-settings-section="models"/);
  assert.match(html, /id="settings-panel-models"[^>]*data-settings-panel="models"/);
  assert.match(app, /function renderModelsPage\(\)/);
  assert.match(app, /data-official-login=/);
  assert.match(app, /data-login-url=/);
  assert.match(app, /data-subscription-import=/);
  assert.match(app, /function openExternalUrl\(url\)/);
  assert.match(app, /data-account-import=/);
  assert.match(app, /data-api-platform=/);
  assert.match(app, /data-magpie-import/);
  assert.match(app, /data-magpie-toggle/);
  assert.match(app, /id="magpie-api-url"/);
  assert.match(app, /id="provider-api-key"/);
  assert.match(app, /id="provider-base-url"/);
  assert.match(app, /data-provider-discover/);
  assert.match(app, /id="provider-connect-form"/);
  assert.match(app, /data-switch-model=/);
  assert.match(app, /api\/model-accounts/);
  assert.match(app, /api\/model-accounts\/import/);
  assert.match(app, /api\/model-providers\/import-magpie/);
  assert.match(app, /api\/model-providers\/discover/);
  assert.match(app, /api\/model-providers\/connect/);
  assert.match(app, /api\/model-providers\/select/);
  assert.match(app, /profile::/);
  assert.match(css, /\.models-page \{/);
  assert.match(css, /\.models-table \{/);
  assert.match(css, /\.models-tutorial-grid \{/);
  assert.match(css, /\.models-sources \{/);
  assert.match(locale, /"nav-models": "模型与账号"/);
  assert.match(locale, /"nav-models": "Models & accounts"/);
});

test("Agent settings leaves the Models & accounts entry to the left settings navigation", async () => {
  const [app, css, html] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/redesign.css"),
    read("apps/desktop/ui/index.html"),
  ]);
  // The left settings navigation owns the single entry; Agent must not repeat it.
  // 左侧设置导航是唯一入口；Agent 页不再重复渲染模型与账号卡片或文案。
  assert.match(html, /id="settings-tab-models"[^>]*data-settings-section="models"/);
  assert.match(html, /data-i18n="nav-models">模型与账号</);
  assert.doesNotMatch(app, /agent-models-link|data-open-models-settings|打开模型与账号|模型与账号在单独的页面管理/);
  assert.match(app, /description: "云舟、Magpie 与 Worker 的连接。"/);
  assert.doesNotMatch(css, /\.agent-models-link\b/);
});

test("rich copy and voice state copy stay bilingual", async () => {
  const locale = await read("src/desktop/ui-locale.ts");
  assert.match(locale, /"new-session": "新请求"/);
  assert.match(locale, /"new-session": "New request"/);
  assert.match(locale, /"query-placeholder": "告诉 clone-ai 你想推进什么…"/);
  assert.match(locale, /"settings-lead": "管理本地分身的工作方式与可用角色。"/);
  for (const key of ["voice-input", "voice-primary", "voice-starting", "voice-listening", "voice-processing-label"]) {
    const matches = locale.match(new RegExp(`"${key}":`, "g")) ?? [];
    assert.ok(matches.length >= 2, `${key} must exist in ZH and EN`);
  }
});
