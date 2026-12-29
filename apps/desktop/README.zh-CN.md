# clone-ai 桌面客户端

[English](README.md) · **简体中文**

这个目录定义可安装的 `clone-ai` 客户端边界。它不是 SaaS 前端，也不拥有用户状态。
桌面客户端处于 **Beta**。

## 职责

- 呈现本地工作台、审批、活动追踪和已验证结果；
- 在 macOS 上提供菜单栏状态项、所有者决策通知、全局快捷键与 launchd 托管的常驻运行时；
- 以受监督子进程的方式启动和停止本地 daemon；
- 只通过本地 IPC 或 loopback 与 daemon 通信。

## 明确不负责的事

- 不决定权限或策略；
- 不接受 Agent 的完成声明；
- 不直接写入长期记忆；
- 不将本地 daemon 暴露给网络。

```text
桌面壳
  -> 本地 IPC / loopback
      -> Clone AI daemon
          -> journal、策略、supervisor、记忆、adapter
```

`ui/` 存放应用窗口内部的 WebView 资源。它是已安装窗口的实现细节；Clone AI
不提供受支持的浏览器界面、浏览器预览命令或 Chrome 应用窗口。

Windows 原生壳使用 Tauri，当前是可运行的预览构建；可分发安装器、系统托盘、通知、全局
快捷键与原生审批流仍属于 Beta 加固工作。在 Apple Silicon Mac 上，
`npm run desktop:mac:build` 会生成自带 Node.js 运行时的 `dist/Clone AI.app` 和
`dist/Clone AI-macOS-arm64.zip`，同时生成 `dist/Clone AI-macOS-arm64.dmg`。macOS 原生壳
使用 Swift + WebKit，以受监督子进程启动本地运行时，并等待 loopback ready 事件后打开窗口。

macOS 版本默认以 `~/Documents/Clone AI` 作为工作目录，可在设置中修改。当前产物使用
ad-hoc 签名，不是经过 Apple notarization 的 App Store 或互联网分发版本。构建需要一个自包含的
arm64 Node.js 26+ 运行时：其 `node` 只链接 `/usr/lib/` 与 `/System/Library/` 下的库，因此
Homebrew 的不行。把 nodejs.org 的官方 tarball 解到 `~/.cache/clone-ai/`，目录名为
`node-v<版本>-darwin-arm64`；构建会取其中版本最高的一个。要用别的运行时，用
`CLONE_AI_MAC_NODE` 指向显式可执行文件。

每个克隆运行一次 `npm run hooks:install`：纳入版本管理的 pre-push 钩子会在推送 `main`
且改动涉及 `src/`、`apps/desktop/`、包清单或 `scripts/build-macos-app.mjs` 时重新打包
应用。正在运行的窗口要保持旧代码，直到退出并重新打开。

开发时运行 `npm run desktop:dev`。它打开的仍然是真实的原生 `.app`，但会直接读取当前
工作区的 TypeScript 和 WebView 资源。修改 `src/` 或 `apps/desktop/ui/` 后，受监督的
sidecar 会自动重启并刷新窗口；修改 Swift 原生壳时会自动重建 `.app` 并重新启动。编辑
期间保持该命令运行，按 `Ctrl+C` 会同时停止监听和应用。

macOS 原生壳采用常驻应用语义：关闭最后一个窗口不会退出，本地运行时继续工作；再次点击
Dock 图标会显示原有窗口。只有显式选择 Dock 菜单中的“退出”（或操作系统关机）才会停止
受监督的本地运行时。

窗口没有原生工具栏；侧栏负责导航并延伸到窗口顶部。工作台弹窗是六个任务起点，成功结果
直接显示在对话中。macOS 顶部菜单栏提供文件、编辑、视图和窗口菜单，并为相同入口配置
键盘快捷键。应用不暴露浏览器窗口。

macOS 原生壳还安装了一个菜单栏状态项，提供“显示窗口”和“退出”动作。“显示窗口”会重新
打开、恢复或激活现有窗口；“退出”走正常的应用终止路径，因此由 launchd 托管的常驻
Daemon 会被断开，而不是被杀死。

macOS 原生壳还通过 Carbon 注册 **Command+Shift+Space** 全局快捷键，因此无需辅助功能
授权即可从任意应用唤起常驻窗口。注册是尽力而为：快捷键冲突时应用继续运行、只是没有该
快捷键，不会崩溃。
