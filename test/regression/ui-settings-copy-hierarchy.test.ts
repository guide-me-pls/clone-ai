/**
 * Settings headers stay distinct and concise: no repeated eyebrows or titles,
 * no long duplicate Safety paragraphs, and no repeated per-domain hint.
 * 设置页标题保持独立而简洁：不重复 eyebrow/标题，不保留重复的权限长段落和逐域提示。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("Agent settings uses a distinct eyebrow and one short connection line", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function renderAgentPage()");
  const end = app.indexOf("function selectedGatewayModel(", start);
  assert.ok(start >= 0 && end > start, "renderAgentPage must exist before selectedGatewayModel");
  const page = app.slice(start, end);
  assert.match(
    page,
    /ui\.sectionHeader\(\{\s*eyebrow: "运行时",\s*title: "Agent 与网关",\s*description: "云舟、Magpie 与 Worker 的连接。",/,
  );
  assert.doesNotMatch(page, /eyebrow: "Agent"/);
});

test("Models settings header adds context without repeating the left tab", async () => {
  const [app, css] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/redesign.css"),
  ]);
  const start = app.indexOf("function renderModelsPage()");
  const end = app.indexOf("async function loadModelAccounts(", start);
  assert.ok(start >= 0 && end > start, "renderModelsPage must exist before loadModelAccounts");
  const page = app.slice(start, end);
  assert.match(
    page,
    /<div class="models-header__copy">\s*<span class="c-eyebrow">订阅 · API · 本机<\/span>\s*<h2 id="models-title">模型接入<\/h2>\s*<\/div>/,
  );
  assert.doesNotMatch(page, /<h2 id="models-title">模型与账号<\/h2>/);
  assert.match(css, /\.models-header__copy \{/);
  assert.match(css, /\.models-header \.c-eyebrow \{/);
});

test("Safety replaces duplicate paragraphs with short, non-overlapping copy", async () => {
  const [html, locale] = await Promise.all([
    read("apps/desktop/ui/index.html"),
    read("src/desktop/ui-locale.ts"),
  ]);
  const start = html.indexOf('id="settings-panel-safety"');
  const end = html.indexOf('id="settings-panel-situation"', start);
  assert.ok(start >= 0 && end > start, "the safety settings panel must exist");
  const panel = html.slice(start, end);
  assert.doesNotMatch(panel, /authority-defaults-note/);
  const textOf = (key: string) => panel.match(new RegExp(`data-i18n="${key}">([^<]+)<`))?.[1] ?? "";
  assert.equal(textOf("safety-lead"), "默认 Auto；按域调整执行边界，修改写入 Journal。");
  assert.equal(textOf("safety-external-body"), "Auto 下先请求确认；完全允许跳过确认，并记入所有者授权。");
  assert.equal(textOf("safety-child-body"), "Worker 在进程内运行，每次调用按步骤 Scope 校验。");
  for (const key of ["safety-lead", "safety-external-body", "safety-child-body"]) {
    assert.ok(Array.from(textOf(key)).length <= 32, `${key} should stay one concise line`);
  }
  assert.doesNotMatch(locale, /"authority-defaults-note":/);
  assert.match(locale, /"safety-lead": "Auto is the default; set execution boundaries per domain\. Changes are written to the Journal\."/);
});

test("Authority summary and domain rows do not repeat the same explanation", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function renderAuthority()");
  const end = app.indexOf("async function refreshAuthority", start);
  assert.ok(start >= 0 && end > start, "renderAuthority must exist");
  const host = { innerHTML: "" };
  const state = {
    authority: {
      domains: { files: "act_auto", shell: "act_auto", network: "act_auto" },
      policies: [],
    },
  };
  const renderAuthority = runInNewContext(`${app.slice(start, end)}; renderAuthority`, {
    state,
    $: (id: string) => (id === "authority-root" ? host : null),
    escape: (value: unknown) => String(value ?? ""),
    AUTHORITY_DOMAINS: [
      ["files", "文件", "读取或写入文件与目录"],
      ["shell", "Shell 命令", "在本机执行命令前缀，例如 git"],
      ["network", "网络", "访问主机名或 *"],
    ],
    AUTHORITY_DEFAULT_LEVEL: "act_auto",
    AUTHORITY_ACCESS: [["read", "读取"], ["write", "写入"], ["exec", "执行"]],
    authorityLevelLabel: (level: string) => (level === "allow_all" ? "完全允许" : "Auto"),
    authorityLevelOptions: () => "<option>Auto</option><option>完全允许</option>",
  }) as () => void;

  renderAuthority();
  assert.match(host.innerHTML, /<b>所有域均为 Auto<\/b>/);
  assert.match(host.innerHTML, /<span>高危先确认 · 受保护位置拒绝<\/span>/);
  assert.doesNotMatch(host.innerHTML, /<small>|当前：Auto ·|高危会先请求确认，你确认后继续/);
  assert.equal((host.innerHTML.match(/高危先确认/g) ?? []).length, 1);

  state.authority.domains = { files: "allow_all", shell: "act_auto", network: "act_auto" };
  renderAuthority();
  assert.match(host.innerHTML, /class="authority-summary is-warn"/);
  assert.match(host.innerHTML, /<b>1 个域为完全允许<\/b>/);
  assert.match(host.innerHTML, /<span>其余域仍按各自档位执行<\/span>/);
});
