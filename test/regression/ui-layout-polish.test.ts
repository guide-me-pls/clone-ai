/**
 * Regression coverage for the settings and shared-layout polish.
 * 设置与共享布局打磨的回归覆盖。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const ui = join(process.cwd(), "apps", "desktop", "ui");
const read = (name: string): Promise<string> => readFile(join(ui, name), "utf8");

test("Agent overview, gateway controls and worker header have dedicated aligned layouts", async () => {
  const app = await read("app.js");
  const redesign = await read("redesign.css");

  assert.match(redesign, /\.agent-overview\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(redesign, /\.gateway-layout\s*\{[^}]*align-items:\s*start/);
  assert.match(redesign, /\.gateway-layout\s*\{[^}]*minmax\(330px,\s*1\.05fr\)/);
  assert.match(redesign, /\.gateway-controls__row\s+\.c-select\s*\{[^}]*min-width:\s*0/);
  assert.match(redesign, /\.context-window-badge-row\s*\{[^}]*display:\s*grid/);
  assert.match(redesign, /\.context-window-badge-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);
  assert.match(redesign, /\.context-window-badge-row\s+\.link-button\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(redesign, /@media\s*\(max-width:\s*1360px\)\s*\{[^}]*\.gateway-layout\s*\{[^}]*grid-template-columns:\s*1fr/s);
  assert.match(redesign, /\.agent-section-status\s*\{[^}]*display:\s*flex/);

  // The gateway card and the page header no longer paint two identical refresh
  // actions, the context note is structured instead of an inline padded span,
  // and the worker status is not wrapped in a fake segmented control.
  // 网关卡片与页头不再画两个相同的刷新动作，上下文说明改为结构化行而不是内联带内边距的
  // span，Worker 状态也不再套一层假的 segmented 控件。
  assert.doesNotMatch(app, /actions:\s*ui\.button\(\{\s*label:\s*t\("gateway-refresh"\)/);
  assert.doesNotMatch(app, /<span class="agent-runtime-note">\$\{escape\(t\("context-window-effective"\)\)/);
  assert.match(app, /<span class="context-window-fact">/);
  assert.match(app, /<div class="agent-section-status">\$\{ui\.badge\(t\(allEnabled/);
  assert.doesNotMatch(app, /<div class="c-segmented">\$\{ui\.badge\(t\(allEnabled/);
});

test("schedule time input has room for HH:MM and audit stat cards fill their rows", async () => {
  const redesign = await read("redesign.css");
  assert.match(redesign, /\.schedule-form\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+112px\s+112px\s+auto/);
  assert.match(redesign, /#audit-root\s+\.au-stats\s*\{[^}]*display:\s*flex/);
  assert.match(redesign, /#audit-root\s+\.au-stats\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(redesign, /#audit-root\s+\.au-stat\s*\{[^}]*flex:\s*1 1 calc\(25% - 8px\)/);
  // The 680px rule must win over the later 760px rule in components.css.
  // 680px 规则必须压过 components.css 里更晚出现的 760px 规则。
  assert.match(
    redesign,
    /@media \(max-width: 680px\) \{\s*\.settings-shell \{ grid-template-columns: 1fr;[\s\S]*?\.settings-nav \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/,
  );
  assert.match(redesign, /\.agent-gateway \.c-card__header h3 \{ font-size: 14px;/);
});

test("workbench health renders readiness and check timestamps human-readably", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function renderWorkbenchHealth()");
  const end = app.indexOf("function setWorkbenchTab", start);
  assert.ok(start >= 0 && end > start, "renderWorkbenchHealth must exist");
  const elements = new Map<string, { innerHTML: string; textContent: string }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "" });
    return elements.get(id)!;
  };
  const renderWorkbenchHealth = runInNewContext(
    `${app.slice(start, end)}; renderWorkbenchHealth`,
    {
      state: {
        workbench: {
          health: {
            view: {
              status: "ok",
              headline: "运行正常",
              generatedAt: "2026-12-22T03:33:32.339Z",
              metrics: [
                {
                  id: "readiness",
                  label: "产品就绪",
                  value: "READY",
                  detail: "检查于 2026-12-22T03:33:32.339Z",
                  tone: "ok",
                },
              ],
              checks: [],
            },
          },
        },
        dashboard: {},
        schedules: [],
        whatsapp: {},
      },
      $: element,
      t: (key: string) => (({
        "workbench-health-ready": "就绪",
        "workbench-health-checks": "检查项",
        "workbench-health-attention": "需要你处理",
        "workbench-health-none": "没有需要你立即处理的事项。",
        "workbench-health-approvals": "等待确认",
        "workbench-health-reviews": "等待复核",
        "workbench-health-questions": "等待回答",
        "workbench-health-active": "运行中的 Run",
        "workbench-health-schedules": "启用的定时",
        "workbench-health-mobile": "手机通道",
        "workbench-health-ok": "正常",
        "workbench-health-degraded": "降级",
        "workbench-health-blocked": "阻塞",
        "workbench-health-unknown": "未知",
        "workbench-health-open": "打开",
      } as Record<string, string>)[key] ?? key),
      escape: (value: unknown) => String(value ?? ""),
      formatWorkbenchTime: () => "12月22日 11:33",
    },
  ) as () => void;

  renderWorkbenchHealth();
  const grid = elements.get("workbench-health-grid")!.innerHTML;
  assert.match(grid, /<b>就绪<\/b>/);
  assert.match(grid, /<small>检查于 12月22日 11:33<\/small>/);
  assert.doesNotMatch(grid, /2026-12-22T03:33:32\.339Z/);
  assert.doesNotMatch(grid, /<b>READY<\/b>/);
  assert.match(app, /"workbench-health-ready":\s*"就绪"/);
});

test("tool skill roots are separated so adjacent paths do not read as one path", async () => {
  const app = await read("app.js");
  assert.match(app, /const roots = \(Array\.isArray\(catalog\?\.skillRoots\).*\.join\(" · "\)/);
});

test("Markdown links render only safe target schemes and code spans stay literal", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function mdInlineText(value)");
  const end = app.indexOf("/**\n * Splits a GFM table", start);
  assert.ok(start >= 0 && end > start, "mdInlineText must exist");
  const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
  const mdInlineText = runInNewContext(
    `${app.slice(start, end)}; mdInlineText`,
    { escape: escapeHtml },
  ) as (value: string) => string;

  const link = mdInlineText("查看 [接口文档](https://example.com/docs?x=1&y=2)");
  assert.match(link, /<a class="md-link" href="https:\/\/example\.com\/docs\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">接口文档<\/a>/);
  assert.doesNotMatch(mdInlineText("[坏链接](javascript:alert(1))"), /<a/);
  assert.doesNotMatch(mdInlineText("[坏链接](data:text/html,boom)"), /<a/);
  assert.match(mdInlineText("`[示例](https://example.com)`"), /<code class="md-inline">\[示例\]\(https:\/\/example\.com\)<\/code>/);
});

test("settled turns render persisted document manifests as attachment cards", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function splitTurnAttachments");
  const end = app.indexOf("function logEntryMarkup", start);
  assert.ok(start >= 0 && end > start, "splitTurnAttachments and logQueryMarkup must exist");
  const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  }[character] ?? character));
  const { splitTurnAttachments, logQueryMarkup } = runInNewContext(
    `${app.slice(start, end)}; ({ splitTurnAttachments, logQueryMarkup })`,
    {
      escape: escapeHtml,
      richText: (value: string) => `<p>${escapeHtml(value)}</p>`,
      documentIcon: '<svg class="doc-icon"></svg>',
      shortName: (value: string) => value,
    },
  ) as {
    splitTurnAttachments: (input: string) => { text: string; attachments: Array<{ name: string; characters: number; truncated: boolean }> };
    logQueryMarkup: (input: string, entry: unknown) => string;
  };

  const parsed = splitTurnAttachments("总结附件\n\n[attached documents: 季度报告, 第二版.pdf (1234 characters, truncated), notes.md (12 characters)]");
  assert.equal(parsed.text, "总结附件");
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.attachments)), [
    { name: "季度报告, 第二版.pdf", characters: 1234, truncated: true },
    { name: "notes.md", characters: 12, truncated: false },
  ]);
  const markup = logQueryMarkup("总结附件\n\n[attached documents: 季度报告, 第二版.pdf (1234 characters, truncated), notes.md (12 characters)]", { id: "turn-1", startedAt: "2026-12-26T08:00:00.000Z", status: "completed" });
  assert.match(markup, /<div class="turn-query-text"><p>总结附件<\/p><\/div>/);
  assert.match(markup, /class="message-attachments turn-query-attachments"/);
  assert.match(markup, /季度报告, 第二版\.pdf/);
  assert.match(markup, /1,234 字符 · 已截断/);
  assert.match(markup, /notes\.md/);
  assert.match(markup, /12 字符/);
  assert.doesNotMatch(markup, /attached documents|characters/);
  const onlyDocument = logQueryMarkup("[attached documents: a.txt (4 characters)]", { id: "turn-2" });
  assert.match(onlyDocument, /（已发送附件）/);
  assert.match(onlyDocument, /a\.txt/);
  assert.deepEqual(JSON.parse(JSON.stringify(splitTurnAttachments("[attached documents: malformed]"))), { text: "[attached documents: malformed]", attachments: [] });
});

test("plainPreview strips attachment manifests from sidebar and topbar titles", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function plainPreview(value)");
  const end = app.indexOf("// A stale sidecar", start);
  assert.ok(start >= 0 && end > start, "plainPreview must exist");
  const plainPreview = runInNewContext(`${app.slice(start, end)}; plainPreview`, {}) as (value: string) => string;
  assert.equal(plainPreview("巡检浏览器导航\n\n[attached documents: 巡检说明.md (420 characters)]"), "巡检浏览器导航");
  assert.equal(plainPreview("[attached documents: 巡检说明.md (420 characters)]"), "");
  assert.equal(plainPreview("**标题** 与 `代码`"), "标题 与 代码");
});

test("command palette ranks label matches above detail-only matches", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function commandPaletteCommands");
  const end = app.indexOf("function renderCommandPalette", start);
  assert.ok(start >= 0 && end > start, "commandPaletteCommands and filter must exist");
  const { commandPaletteCommands, filterCommandPaletteItems } = runInNewContext(
    `${app.slice(start, end)}; ({ commandPaletteCommands, filterCommandPaletteItems })`,
    {
      state: { dashboard: { sessions: [] }, selectedId: null },
      $: () => ({ click() {} }),
      stopActiveTurn: () => undefined,
      setWorkbenchOpen: () => undefined,
      applyTheme: () => undefined,
      openSettings: () => undefined,
      selectSettingsSection: () => undefined,
      selectSession: () => undefined,
      plainPreview: (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim(),
    },
  ) as {
    commandPaletteCommands: (query?: string) => Array<{ id: string; label: string; detail: string }>;
    filterCommandPaletteItems: <T>(items: T[], query?: string) => T[];
  };

  const matches = filterCommandPaletteItems(commandPaletteCommands("设置"), "设置");
  assert.equal(matches[0]?.id, "settings-agents");
  const themeIndex = matches.findIndex((item) => item.id === "theme-system");
  const settingsIndexes = matches.map((item, index) => item.id.startsWith("settings-") ? index : -1).filter((index) => index >= 0);
  assert.ok(themeIndex > Math.max(...settingsIndexes), "detail-only theme matches must follow Settings label matches");
  assert.deepEqual(filterCommandPaletteItems([{ id: "a", label: "Beta", detail: "x" }, { id: "b", label: "Alpha", detail: "x" }], "x").map((item) => item.id), ["a", "b"]);
});

test("workbench health maps degraded status and metric focus to warning tones", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function renderWorkbenchHealth()");
  const end = app.indexOf("function setWorkbenchTab", start);
  assert.ok(start >= 0 && end > start, "renderWorkbenchHealth must exist");
  const elements = new Map<string, { innerHTML: string; textContent: string }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "" });
    return elements.get(id)!;
  };
  const context = {
    state: {
      workbench: {
        health: {
          view: {
            status: "degraded",
            headline: "运行时可用，但有降级项",
            generatedAt: "2026-12-26T08:00:00.000Z",
            metrics: [
              { id: "readiness", label: "产品就绪", value: "READY", detail: "检查于 2026-12-26T08:00:00.000Z", tone: "ok" },
              { id: "recovery", label: "恢复成功率", value: "50%", detail: "2 次决策", tone: "warn" },
            ],
            checks: [],
          },
        },
      },
      dashboard: {},
      schedules: [],
      whatsapp: {},
    },
    $: element,
    t: (key: string) => (({
      "workbench-health-ready": "就绪",
      "workbench-health-checks": "检查项",
      "workbench-health-attention": "需要你处理",
      "workbench-health-none": "没有需要你立即处理的事项。",
      "workbench-health-approvals": "等待确认",
      "workbench-health-reviews": "等待复核",
      "workbench-health-questions": "等待回答",
      "workbench-health-active": "运行中的 Run",
      "workbench-health-schedules": "启用的定时",
      "workbench-health-mobile": "手机通道",
      "workbench-health-ok": "正常",
      "workbench-health-degraded": "降级",
      "workbench-health-blocked": "阻塞",
      "workbench-health-unknown": "未知",
      "workbench-health-open": "打开",
    } as Record<string, string>)[key] ?? key),
    escape: (value: unknown) => String(value ?? ""),
    formatWorkbenchTime: () => "12月26日 16:00",
  };
  const renderWorkbenchHealth = runInNewContext(`${app.slice(start, end)}; renderWorkbenchHealth`, context) as () => void;
  renderWorkbenchHealth();
  assert.match(elements.get("workbench-health-summary")!.innerHTML, /workbench-health-headline workbench-tone-warn/);
  const grid = elements.get("workbench-health-grid")!.innerHTML;
  assert.match(grid, /<b>就绪<\/b>/);
  assert.match(grid, /检查于 12月26日 16:00/);
  assert.doesNotMatch(grid, /2026-12-26T08:00:00\.000Z/);
  assert.match(grid, /workbench-metric workbench-tone-warn[\s\S]*恢复成功率/);
});

test("empty tools catalog becomes onboarding instead of two dashed empty cards", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function toolCategoryEmpty");
  const end = app.indexOf("function currentToolsView", start);
  assert.ok(start >= 0 && end > start, "tools catalog renderer must exist");
  const host = { innerHTML: "" };
  const summary = { textContent: "" };
  const renderToolsCatalog = runInNewContext(
    `${app.slice(start, end)}; renderToolsCatalog`,
    {
      state: { locale: "zh-CN", toolsStack: [], toolsCatalog: null },
      $: (id: string) => id === "tools-catalog" ? host : id === "tools-summary" ? summary : null,
      t: (key: string) => (({
        "tools-loaded": "已加载",
        "tools-skills": "项技能",
        "tools-tools": "个工具",
        "tools-not-loaded": "未加载",
        "tools-onboarding-title": "接入你的第一项能力",
        "tools-onboarding-body": "安装 MCP 服务器，或把技能放入本机目录。",
        "tools-category-mcp-install": "安装 MCP 服务器",
        "tools-category-skills-get": "获取技能",
        "tools-technical": "技术详情",
        "tools-skill-roots": "技能目录",
        "tools-next-run": "下一次 Worker 运行时生效。",
      } as Record<string, string>)[key] ?? key),
      escape: (value: unknown) => String(value ?? ""),
      currentToolsView: () => ({ kind: "list" }),
    },
  ) as (catalog: unknown) => void;

  renderToolsCatalog({ servers: [], skills: [], skillRoots: ["/Users/me/.clone-ai/skills", "/opt/skills"], mcpErrors: [], rejectedSkills: [] });
  assert.match(host.innerHTML, /class="tools-onboarding"/);
  assert.match(host.innerHTML, /data-tools-market="mcp"/);
  assert.match(host.innerHTML, /data-tools-market="skills"/);
  assert.match(host.innerHTML, /<details class="tools-technical-notes">/);
  assert.match(host.innerHTML, /<code>\/Users\/me\/\.clone-ai\/skills<\/code> · <code>\/opt\/skills<\/code>/);
  assert.doesNotMatch(host.innerHTML, /class="tool-category"/);

  renderToolsCatalog({ servers: [{ id: "fs", transport: "stdio", enabled: true, tools: [{}] }], skills: [], skillRoots: [], mcpErrors: [], rejectedSkills: [] });
  assert.match(host.innerHTML, /data-tool-category="mcp"/);
  assert.match(host.innerHTML, /data-tool-category="skills"/);
  assert.doesNotMatch(host.innerHTML, /tools-onboarding/);
});

test("authority renders an overall risk summary and marks allow-all selectors", async () => {
  const app = await read("app.js");
  const start = app.indexOf("function renderAuthority()");
  const end = app.indexOf("async function refreshAuthority", start);
  assert.ok(start >= 0 && end > start, "renderAuthority must exist");
  const host = { innerHTML: "" };
  const state = {
    authority: { domains: { workspace: "allow_all", network: "act_auto" }, policies: [] },
  };
  const renderAuthority = runInNewContext(
    `${app.slice(start, end)}; renderAuthority`,
    {
      state,
      $: (id: string) => id === "authority-root" ? host : null,
      escape: (value: unknown) => String(value ?? ""),
      AUTHORITY_DOMAINS: [["workspace", "工作区", "读写本地文件"], ["network", "网络", "访问外部主机"]],
      AUTHORITY_DEFAULT_LEVEL: "act_auto",
      AUTHORITY_ACCESS: [["read", "读取"], ["write", "写入"], ["exec", "执行"]],
      AUTHORITY_LEVEL_HINTS: { act_auto: "声明 Scope 后执行", allow_all: "不再确认" },
      authorityLevelLabel: (level: string) => level === "allow_all" ? "完全允许" : "Auto",
      authorityLevelOptions: () => "<option>Auto</option><option>完全允许</option>",
    },
  ) as () => void;

  renderAuthority();
  assert.match(host.innerHTML, /class="authority-summary is-warn"/);
  assert.match(host.innerHTML, /1 个域为完全允许/);
  assert.match(host.innerHTML, /<select class="is-allow-all" data-authority-domain="workspace"/);
  assert.doesNotMatch(host.innerHTML, /<select class="is-allow-all" data-authority-domain="network"/);
  assert.doesNotMatch(host.innerHTML, /authority-decisions|最近的权限判定/);
  state.authority.domains = { workspace: "act_auto", network: "act_auto" };
  renderAuthority();
  assert.match(host.innerHTML, /class="authority-summary"/);
  assert.doesNotMatch(host.innerHTML, /authority-summary is-warn/);
  assert.match(host.innerHTML, /所有域均为 Auto：除高危外自动执行/);
  assert.match(host.innerHTML, /高危操作会先停下请求确认，确认后继续/);
  assert.doesNotMatch(host.innerHTML, /is-allow-all/);
  assert.doesNotMatch(host.innerHTML, /authority-decisions|最近的权限判定/);
});

test("second visual pass keeps overlay, dark-theme, touch and empty-state contracts", async () => {
  const redesign = await read("redesign.css");
  assert.match(redesign, /\.settings-modal, \.schedule-modal, \.workbench-modal \{ z-index: var\(--qw-z-modal, 40\); \}/);
  assert.match(redesign, /\.command-palette, \.confirm-modal \{ z-index: var\(--qw-z-popover, 50\); \}/);
  assert.match(redesign, /html\[data-theme="dark"\] \.log-entry[\s\S]*?background: transparent; box-shadow: none; \}/);
  assert.match(redesign, /@media \(hover: none\) \{\s*\.session-delete, \.au-row-action \{ opacity: 1; \}/);
  assert.match(redesign, /@media \(max-width: 760px\) \{\s*\.notice \{[^}]*top: 72px;[^}]*\}\s*body\.modal-open \.notice \{ top: auto; bottom: 16px; \}/s);
  assert.match(redesign, /#workbench-panel-health \{ overflow-y: auto;/);
  assert.match(redesign, /\.workbench-starter\.is-blocked \{ opacity: 1;/);
  assert.match(redesign, /#workbench-modal \.workbench-split > \.workbench-list > \.workbench-empty \{[\s\S]*?text-align: center;/);
  assert.match(redesign, /\.tools-onboarding \{ display: grid;/);
  assert.match(redesign, /\.au-empty-panel \{ display: grid;/);
  assert.match(redesign, /\.authority-summary \{ display: flex;/);
  assert.match(redesign, /@media \(max-width: 560px\) \{[\s\S]*?#audit-root \.au-tab \{ flex: 0 0 auto; \}/);
  assert.match(redesign, /\.turn-query-attachments \{ justify-content: flex-end;/);
  assert.match(redesign, /\.memory-recall-test summary \{ cursor: pointer;/);
  assert.match(redesign, /\.situation-preference-row \{ display: flex;/);
  assert.match(redesign, /@media \(max-width: 680px\) \{[\s\S]*?\.context-window-table thead \{ display: none; \}/);
  const app = await read("app.js");
  assert.match(app, /const selectedTab = document\.querySelector\(`\[data-settings-section="\$\{CSS\.escape\(section\)\}"\]`\);\s*if \(selectedTab instanceof HTMLElement && \$\("settings-modal"\)\?\.getAttribute\("aria-hidden"\) === "false" && !selectedTab\.contains\(document\.activeElement\)\) selectedTab\.focus\(\);/);
});
