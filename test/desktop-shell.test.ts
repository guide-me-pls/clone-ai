import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("the native desktop app is the only product entry", async () => {
  const [manifestSource, indexSource, appSource, auditSource, componentsCss, macShell, devDriver, buildScript] = await Promise.all([
    readFile(join(process.cwd(), "package.json"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/index.html"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/app.js"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/audit.js"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/components.css"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/macos/main.swift"), "utf8"),
    readFile(join(process.cwd(), "scripts/desktop-dev.mjs"), "utf8"),
    readFile(join(process.cwd(), "scripts/build-macos-app.mjs"), "utf8"),
  ]);
  const manifest = JSON.parse(manifestSource) as { bin?: unknown; scripts?: Record<string, string> };

  // The product has one entry: the app bundle. The former CLI, headless server
  // and developer query entry must not come back as package metadata.
  // 产品只有一个入口：App 包。此前的 CLI、无界面服务器与开发查询入口不得以包元数据回归。
  assert.equal(manifest.bin, undefined);
  assert.equal(manifest.scripts?.gui, undefined);
  assert.equal(manifest.scripts?.cli, undefined);
  assert.equal(manifest.scripts?.main, undefined);
  assert.equal(manifest.scripts?.server, undefined);
  assert.equal(manifest.scripts?.["companion:debug"], undefined);
  assert.equal(manifest.scripts?.["desktop:dev"], "node scripts/desktop-dev.mjs");
  assert.equal(manifest.scripts?.traces, "node --experimental-strip-types scripts/traces.mjs");
  assert.equal(manifest.scripts?.selfcheck, "node --experimental-strip-types scripts/selfcheck.mjs");
  assert.equal(manifest.scripts?.repair, "node --experimental-strip-types scripts/repair.mjs");
  assert.equal(manifest.scripts?.["audit:export"], "node --experimental-strip-types scripts/audit-export.mjs");
  await assert.rejects(access(join(process.cwd(), "src/cli/clone-ai.ts")));
  await assert.rejects(access(join(process.cwd(), "src/server-main.ts")));
  await assert.rejects(access(join(process.cwd(), "src/main-agent/clone-main.ts")));

  // Owner actions that used to exist only in the CLI now have desktop surfaces.
  // 过去只在 CLI 中存在的所有者动作，现在有桌面界面。
  assert.match(indexSource, /id="authority-root"/);
  assert.match(indexSource, /id="data-export-choose"/);
  assert.match(appSource, /"\/api\/authority\/domains"/);
  assert.match(appSource, /"\/api\/export"/);
  // The agent page describes the worker catalog; the provider list and the
  // per-role binding/enable controls were removed with the single native
  // provider. Magpie's endpoint is discovered by the apply action instead of a
  // manual endpoint form.
  // Agent 页面只描述 Worker 目录；本机 Provider 列表与逐角色绑定/启用控件已随唯一的
  // 原生 Provider 一起移除。Magpie 端点由应用动作发现，而不是手填表单。
  assert.match(appSource, /const agentRows = settings\.agents\.map/);
  assert.match(appSource, /t\("roles-bindings"\)/);
  assert.match(appSource, /t\(allEnabled \? "workers-enabled" : "workers-some-disabled"\)/);
  assert.doesNotMatch(appSource, /data-agent-provider|data-agent-toggle/);
  assert.doesNotMatch(appSource, /config-base-url|config-api-key/);
  assert.match(auditSource, /"\/api\/reporting\/bad-cases"/);
  assert.match(auditSource, /\/api\/improvement\/suggestions\//);
  assert.match(auditSource, /\/cancel/);
  assert.match(indexSource, /id="computer-use-hud"/);
  assert.match(appSource, /function renderComputerUseHud/);
  assert.match(appSource, /data-cancel-run/);
  assert.match(componentsCss, /\.skydive-hud/);
  assert.match(buildScript, /ScreenCaptureKit/);

  assert.doesNotMatch(macShell, /NSToolbar/);
  assert.match(macShell, /fullSizeContentView/);
  // Attachments carry text documents, PDF and .docx as well as images, and the
  // window accepts a dropped file instead of only a picker selection.
  // 附件除图片外也承载文本文档、PDF 与 .docx，窗口接受拖入文件，而不只是选择器选择。
  assert.match(indexSource, /id="attachments" type="file" accept="[^"]*text\/\*/);
  assert.match(indexSource, /accept="[^"]*\.pdf[^"]*\.docx[^"]*\.doc/);
  assert.match(appSource, /isTextDocumentFile/);
  assert.match(appSource, /binaryDocumentKind/);
  assert.match(appSource, /DOC_MIME/);
  assert.match(appSource, /attachmentReports/);
  assert.match(appSource, /addEventListener\("drop"/);
  assert.match(appSource, /dataTransfer\?\.types/);
  // A Finder copy carries file URLs, not only image data. The page takes the
  // paths from the native clipboard bridge and inserts them, and the shell
  // publishes them on activation so the paste handler can decide synchronously.
  // Finder 复制携带的是文件 URL，而不只是图片数据。页面从原生剪贴板桥接取得路径并插入；
  // 外壳在激活时发布路径，粘贴处理器因此可以同步决定。
  assert.match(appSource, /clipboardFileObjects/);
  assert.match(appSource, /filePathsForPaste/);
  assert.match(appSource, /readClipboardFiles/);
  assert.match(appSource, /filesFromNativePayloads/);
  assert.match(appSource, /insertComposerText/);
  assert.match(appSource, /text\/uri-list/);
  assert.match(macShell, /cloneClipboardFiles/);
  assert.match(macShell, /urlReadingFileURLsOnly/);
  assert.match(macShell, /publishClipboardFilePaths/);
  assert.match(macShell, /clipboardFilePayloads/);
  assert.match(macShell, /NSMenu\(title: "视图"\)/);
  assert.match(macShell, /navigationTitles = \["对话", "定时任务", "工作台", "Agent", "记忆", "设置"\]/);
  assert.match(macShell, /WKUIDelegate/);
  assert.match(macShell, /webView\.uiDelegate = self/);
  assert.match(macShell, /runOpenPanelWith parameters: WKOpenPanelParameters/);
  assert.match(macShell, /panel\.allowedContentTypes = \[\.image, \.movie, \.text, \.json, \.commaSeparatedText, \.pdf\]/);
  assert.match(macShell, /\["docx", "doc"\]\.compactMap/);
  // The attachment picker is app-modal, not a sheet: the sheet animation cost
  // ~270 ms before the file view appeared. Its cold construction is warmed
  // after the page is ready so the first click does not pay it.
  // 附件选择器是应用级模态而非 sheet：sheet 动画在文件视图出现前约花 270ms。
  // 页面就绪后预热冷构造，使第一次点击不再支付这份成本。
  assert.match(macShell, /panel\.begin \{/);
  assert.match(macShell, /private func warmAttachmentPanel\(\)/);
  assert.match(macShell, /attachmentPanelWarmed = true/);
  // A video chosen through the picker is decoded by AVFoundation and handed to
  // the page; the page falls back to HTML video when the bridge is absent.
  // 通过选择器选中的视频由 AVFoundation 解码并交给页面；缺少桥接时页面回退到 HTML video。
  assert.match(macShell, /AVAssetImageGenerator/);
  assert.match(macShell, /deliverVideoFrames/);
  assert.match(macShell, /onVideoFrame/);
  assert.match(appSource, /nativeVideoFrame/);
  assert.match(macShell, /CLONE_AI_DOCUMENT_TOOL/);
  assert.match(buildScript, /document-tool\.swift/);
  assert.match(buildScript, /CloneAIDocumentTool/);
  assert.match(macShell, /CLONE_AI_DEV_ROOT/);
  assert.match(macShell, /SIGUSR1/);
  assert.match(devDriver, /CLONE_AI_DEV_ROOT: root/);
  assert.match(devDriver, /apps", "desktop", "ui"/);
  assert.match(devDriver, /--app-only/);
  // launchd's KeepAlive restarts a killed resident job, so the dev driver must
  // take the job out of the domain for its session instead of relying on
  // `pkill`; otherwise the dev sidecar and the resident daemon write one home.
  // launchd 的 KeepAlive 会重启被杀掉的常驻任务，因此开发驱动必须在会话期间把任务
  // 从域中卸下，而不能只靠 `pkill`；否则开发 sidecar 与常驻守护会同写一个 home。
  assert.match(devDriver, /ai\.clone\.companion/);
  assert.match(devDriver, /bootout/);
  assert.match(devDriver, /bootstrap/);
  assert.match(devDriver, /resumeResidentDaemon/);
  // The window is not a dead end when the runtime it spawned stops: it
  // relaunches with exponential backoff, probes the health route the server
  // already exposes, follows a republished endpoint in resident mode, and
  // shows the captured stderr instead of telling the owner to reopen the app.
  // 窗口在它拉起的运行时停止后不是死路：按指数退避重启，探测服务端已有的健康路由，在
  // 常驻模式下跟随重新发布的端点，并显示捕获的 stderr，而不是让所有者重开应用。
  assert.match(macShell, /scheduleRuntimeRestart/);
  assert.match(macShell, /min\(30\.0, pow\(2\.0/);
  assert.match(macShell, /startHealthMonitor/);
  assert.match(macShell, /probeRuntimeHealth/);
  assert.match(macShell, /appendingPathComponent\("api\/health"\)/);
  assert.match(macShell, /retryResidentAttach/);
  assert.match(macShell, /didFailProvisionalNavigation/);
  assert.match(macShell, /sidecarStderrTail/);
  // A packaged launch from Finder has no environment: the window asks launchd
  // whether the job is loaded and attaches instead of spawning a second writer,
  // while a checkout without the job keeps its private runtime.
  // 从 Finder 打开的打包启动没有环境：窗口询问 launchd 任务是否已加载并选择附着，而不是
  // 再拉起一个写者；没有该任务的检出仍保留私有运行时。
  assert.match(macShell, /launchAgentIsLoaded/);
  assert.match(macShell, /"\/bin\/launchctl"/);
  assert.match(macShell, /gui\/\\\(getuid\(\)\)/);
  assert.match(macShell, /launchAgentLabel = "ai\.clone\.companion"/);
  assert.match(macShell, /private var residentRuntime = false/);
  assert.doesNotMatch(macShell, /private var residentRuntime: Bool/);
  assert.doesNotMatch(macShell, /请关闭应用后重新打开/);
  assert.doesNotMatch(macShell, /loadHTMLString/);
});

test("both desktop runtimes are Node.js 26, and the daemon's minimum says so", async () => {
  const [manifestSource, lockSource, buildScript, sidecarScript, pkgConfig] = await Promise.all([
    readFile(join(process.cwd(), "package.json"), "utf8"),
    readFile(join(process.cwd(), "package-lock.json"), "utf8"),
    readFile(join(process.cwd(), "scripts/build-macos-app.mjs"), "utf8"),
    readFile(join(process.cwd(), "scripts/build-sidecar.mjs"), "utf8"),
    JSON.parse(await readFile(join(process.cwd(), "pkg.desktop.config.json"), "utf8")) as { targets?: string[] },
  ]);
  const manifest = JSON.parse(manifestSource) as { engines?: { node?: string } };
  const lock = JSON.parse(lockSource) as { packages?: Record<string, { engines?: { node?: string } }> };

  // Development, CI and both packaged runtimes are one major version. A daemon
  // that CI passed on 26 and that an app then ran on 22 or 24 could fail only
  // in the app; the trade-off of 2026-12-01 keeps the reason.
  // 开发、CI 与两个打包运行时是同一个大版本。CI 在 26 上通过、App 却在 22 或 24 上运行的
  // daemon，可能只在 App 里失败；2026-12-01 的取舍条目记着原因。
  assert.equal(manifest.engines?.node, ">=26");
  assert.equal(lock.packages?.[""]?.engines?.node, ">=26");
  assert.deepEqual(pkgConfig.targets, ["node26-win-x64"]);
  assert.match(sidecarScript, /target: "node26"/);
  assert.match(sidecarScript, /"node26-win-x64"/);

  // The macOS build looks in this repository's own cache for a runtime the
  // pre-push hook can find without an environment variable; a runtime below
  // the minimum is skipped, not bundled.
  // macOS 构建在本仓库自己的缓存里找运行时，pre-push 钩子不靠环境变量也能找到；低于最低
  // 要求的运行时会被跳过，而不会被打包。
  assert.match(buildScript, /join\(homedir\(\), "\.cache", "clone-ai"\)/);
  assert.match(buildScript, /\^node-v\(\\d\+\)\\.\(\\d\+\)\\.\(\\d\+\)-darwin-arm64\$/);
  assert.match(buildScript, /y\.major - x\.major/);
  assert.match(buildScript, /MINIMUM_NODE_MAJOR = 26/);
  assert.match(buildScript, /< MINIMUM_NODE_MAJOR\) continue/);
  assert.doesNotMatch(buildScript, /codex-runtimes/);
});

test("navigation lives in the sidebar, the window has no toolbar, and the startup mark is the current logo", async () => {
  const [macShell, indexHtml, redesignCss, appSource] = await Promise.all([
    readFile(join(process.cwd(), "apps/desktop/macos/main.swift"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/index.html"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/redesign.css"), "utf8"),
    readFile(join(process.cwd(), "apps/desktop/ui/app.js"), "utf8"),
  ]);
  // The floating toolbar capsule was rejected as ugly: the window has no
  // toolbar at all, the sidebar owns the six destinations as quiet 32 pt rows
  // with 8 pt corners and a 44 pt traffic-light lane in the native shell.
  // 悬浮的工具栏胶囊被评“丑”：窗口不再有工具栏，六个目的地由侧栏用安静的 32 pt
  // 圆角行承担（8 pt 圆角），原生壳在顶部留 44 pt 交通灯区。
  assert.doesNotMatch(macShell, /NSToolbar/);
  assert.doesNotMatch(macShell, /NSSegmentedControl/);
  assert.match(macShell, /fullSizeContentView/);
  assert.match(macShell, /titlebarAppearsTransparent = true/);
  assert.match(macShell, /document\.documentElement\.classList\.add\("native-shell"\)/);
  assert.match(macShell, /final class DragAwareWebView: WKWebView/);
  for (const id of ["schedule-open", "workbench-open", "nav-agent", "nav-memory", "nav-settings"]) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `missing sidebar destination ${id}`);
  }
  assert.match(indexHtml, /class="sidebar-nav"/);
  assert.doesNotMatch(indexHtml, /id="nav-conversation"/, "the conversation destination is redundant with New request and the session list");
  assert.doesNotMatch(indexHtml, /data-i18n="settings-lead"/, "the settings heading keeps no subtitle line");
  assert.match(indexHtml, /data-i18n="side-nav-schedules">定时任务</);
  assert.match(indexHtml, /data-i18n="workbench">工作台</);
  assert.match(indexHtml, /data-i18n="side-nav-memory">记忆</);
  assert.match(indexHtml, /data-i18n="side-nav-settings">设置</);
  assert.match(redesignCss, /\.sidebar-nav \.nav-item \{[^}]*min-height: 32px/);
  assert.match(redesignCss, /\.sidebar-nav \.nav-item \{[^}]*border-radius: 8px/);
  assert.match(redesignCss, /\.sidebar-nav \.nav-item \{[^}]*font-size: 13px/);
  assert.match(redesignCss, /html\.native-shell \.sidebar \{ padding-top: 50px; \}/);
  assert.match(redesignCss, /\.sidebar-nav \.nav-item\.is-active[\s\S]*?font-weight: 600/);
  assert.match(appSource, /function refreshSidebarNav\(\)/);
  assert.match(appSource, /SIDEBAR_NAV_SECTIONS/);
  assert.match(appSource, /\$\("nav-agent"\)\?\.addEventListener\("click"/);
  assert.match(appSource, /\$\("nav-memory"\)\?\.addEventListener\("click"/);
  assert.match(appSource, /\$\("nav-settings"\)\?\.addEventListener\("click"/);

  // The startup card must show the shipped two-lobe logo (same art as
  // icon.svg / AppIcon.icns), not the retired arrow glyph on a dark tile.
  // 启动卡片必须显示产品当前的双瓣 logo（与 icon.svg / AppIcon.icns 同源），
  // 而不是深色底上的旧箭头字形。
  const startupMark = indexHtml.match(/<div class="startup-mark">[\s\S]*?<\/div>/)?.[0] ?? "";
  assert.match(startupMark, /viewBox="0 0 512 512"/);
  assert.match(startupMark, /M256 256 C 236 218/);
  assert.match(startupMark, /startup-logo-blue/);
  assert.doesNotMatch(indexHtml, /M16\.6 6\.8/);
  assert.match(redesignCss, /\.startup-mark \{[^}]*background: transparent/);
  assert.match(redesignCss, /\.startup-mark svg \{ width: 48px; height: 48px; \}/);
});
