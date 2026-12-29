import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { uiStringKeys, uiStrings } from "../src/desktop/ui-locale.ts";

test("English and Chinese chrome tables cover the same keys", () => {
  const keys = uiStringKeys();
  const zh = uiStrings("zh-CN");
  const en = uiStrings("en");
  assert.ok(keys.length > 40);
  for (const key of keys) {
    assert.equal(typeof zh[key], "string", `zh-CN missing ${key}`);
    assert.equal(typeof en[key], "string", `en missing ${key}`);
    assert.ok(zh[key].length > 0, `zh-CN empty ${key}`);
    assert.ok(en[key].length > 0, `en empty ${key}`);
  }
  assert.equal(zh["new-session"], "新请求");
  assert.equal(en["new-session"], "New request");
});

test("the desktop HTML marks chrome so config.locale can replace it", async () => {
  const html = await readFile(join(process.cwd(), "apps/desktop/ui/index.html"), "utf8");
  assert.match(html, /data-i18n="new-session"/);
  assert.match(html, /id="config-locale"/);
  assert.match(html, /components\.css/);
  assert.match(html, /components\.js/);
  assert.match(html, /id="agent-page"/);
  assert.match(html, /id="mobile-open"/);
  assert.match(html, /data-settings-panel="mobile"/);
  assert.match(html, /id="whatsapp-binding-form"/);
  const js = await readFile(join(process.cwd(), "apps/desktop/ui/app.js"), "utf8");
  assert.match(js, /function applyChrome/);
  assert.match(js, /config\.ui\?\.strings/);
  assert.match(js, /cloneNavigation/);
  assert.match(js, /data-response-pending/);
  assert.match(js, /pending-connect-title/);
  assert.match(js, /empty-model-reply/);
  assert.match(js, /classList\.toggle\("empty-conversation"/);
  assert.match(js, /welcome-copy/);
  assert.match(js, /api\/main-agent\/interruptions/);
  assert.match(js, /api\/mobile\/whatsapp/);
  assert.match(js, /function saveWhatsAppBinding/);
  assert.match(js, /function plainPreview/);
  assert.match(html, /id="workbench-modal"/);
  assert.match(html, /id="workbench-starter-grid"/);
  assert.doesNotMatch(html, /data-workbench-tab=/);
  assert.match(js, /api\/workbench/);
  assert.match(js, /function openWorkbench/);
  assert.doesNotMatch(js, /agent-auto-mode|data-agent-auto-mode/);
});

test("the Agent page shows the detected gateway and a read-only worker catalog", async () => {
  const js = await readFile(join(process.cwd(), "apps/desktop/ui/app.js"), "utf8");
  // Magpie's loopback endpoint is discovered and pinned by the apply action;
  // there is no manual endpoint or credential form.
  // Magpie 的回环端点由应用动作发现并固定；页面上没有手填端点或凭据表单。
  assert.doesNotMatch(js, /config-base-url|config-api-key|data-endpoint-save/);
  // Every worker is on, so there is no provider binding or enable switch to render.
  // 每个 Worker 都已启用，因此没有 Provider 绑定或启用开关可渲染。
  assert.doesNotMatch(js, /data-agent-provider|data-agent-toggle/);
  assert.match(js, /const agentRows = settings\.agents\.map/);
  assert.match(js, /t\(allEnabled \? "workers-enabled" : "workers-some-disabled"\)/);
  assert.match(js, /t\("gateway-refresh"\)/);
  // Model count, gateway version and API paths are diagnostics, not choices;
  // the model picker already names what the gateway serves.
  // 模型数量、网关版本与 API 路径是诊断信息，不是可选项；模型下拉已经列出门户提供的模型。
  assert.doesNotMatch(js, /gateway-details|gatewayApis/);
  // The loopback endpoint and the raw model id are not owner-facing choices:
  // the picker shows a friendly model name, and the endpoint belongs to config,
  // audit and logs.
  // 回环端点与原始模型 id 不是面向所有者的选择：下拉显示友好模型名，端点属于配置、审计与日志。
  assert.doesNotMatch(js, /127\.0\.0\.1:3425\/v1/);
  // The Agent page still keeps the loopback endpoint out of its own markup;
  // the Models & accounts page owns the Magpie endpoint row and its custom
  // endpoint form.
  // Agent 页自身仍不展示回环端点；Magpie 端点行与自定义端点表单归「模型与账号」页。
  const agentStart = js.indexOf("function renderAgentPage()");
  const agentEnd = js.indexOf("\nfunction selectedGatewayModel(", agentStart);
  assert.ok(agentStart >= 0 && agentEnd > agentStart, "renderAgentPage must exist");
  assert.doesNotMatch(js.slice(agentStart, agentEnd), /gateway\?\.endpoint/);
  assert.doesNotMatch(js, /label: "当前模型"/);
  assert.match(js, /id: "gateway-model"/);
  assert.match(js, /data-gateway-apply/);
});

test("the shared component library exposes the primitives used by the UI", async () => {
  const source = await readFile(join(process.cwd(), "apps/desktop/ui/components.js"), "utf8");
  for (const primitive of ["button", "card", "emptyState", "field", "listRow", "sectionHeader", "segmented", "select", "switchControl"]) {
    assert.match(source, new RegExp(`${primitive}[,:]`), primitive);
  }
  assert.match(source, /window\.CloneUI/);
});
