# 隔离工作区中的 Computer Use

[English](computer-use.md)

`computer-use` 是 Clone AI 的可选 MCP 集成，验证工作在独立的电脑空间里完成，不占用用户的
真实桌面。代理动作不会移动用户光标、发送宿主键盘事件、激活用户窗口，也不会在用户屏幕上绘制
标注。提供两种隔离后端：

- **隔离浏览器工作区（默认）**：拥有临时独立 profile 和固定视口的无头 Chrome 进程。它只
  在显式允许的 `http(s)` 来源上验证 web/UI 页面，不使用辅助功能、屏幕录制权限、用户
  Chrome 的 cookie/扩展/标签页，也不读写系统剪贴板。
- **远程 macOS guest**：通过 SSH 在所有者准备的专用 macOS VM 或远程 Mac 中带
  `--isolated-guest` 启动 Swift 助手。guest 拥有独立桌面、应用和权限，本机桌面完全不受
  影响。

## 运行时隔离闸门

只有 `mcp.json` 中的 `computer-use` 条目声明以下字段时才会生效：

```json
{ "isolation": "isolated" }
```

缺少该声明的旧共享桌面条目会保留在文件中，但被标记为 disabled，加载器同时返回配置错误。
重新安装为隔离后端之前，主 Agent 与 Worker 都不会拿到它的工具。

## 隔离浏览器后端

先预览配置：

```sh
node --experimental-strip-types scripts/install-computer-use.mjs \
  --url http://127.0.0.1:8135/ --print
```

可重复传入（或逗号分隔）`--allowed-origin https://app.example.test` 增加允许来源；用
`--width` / `--height` 设置视口，`--chrome` 指定浏览器可执行文件，`--clone-home`
指定测试配置目录。去掉 `--print` 即安装：安装器把
`isolated-browser-computer-use.ts` 复制到 `<clone home>/mcp-servers/`，并写入带
`isolation: "isolated"` 的已启用 `computer-use` 条目。

浏览器后端提供像素级工作区工具：

| 工具 | 风险 | 用途 |
| --- | --- | --- |
| `computer-use.screenshot` | read | 截取隔离视口，返回 PNG 以及 URL、标题、尺寸 |
| `computer-use.navigate` | write | 在允许来源内打开 `http(s)` URL |
| `computer-use.click` | write | 按视口像素点击，可指定按钮与点击次数 |
| `computer-use.type` | write | 向当前聚焦控件输入文字 |
| `computer-use.key` | write | 发送受限按键及可选修饰键 |
| `computer-use.scroll` | write | 在视口像素位置滚动 |
| `computer-use.drag` | write | 在视口内拖拽 |
| `computer-use.wait` | read | 等待 0–3000 ms 并返回新截图 |
| `computer-use.act` | write | 一次按序执行最多 12 个上述动作 |

`click`、`type`、`key`、`scroll`、`drag`、`navigate` 和 `act` 都返回新截图，模型可在同一
回合确认可见结果。由于系统剪贴板与用户共享，`cmd/ctrl+c`、`v`、`x` 会被拒绝。每个 MCP
服务器独占一个 Chrome 进程与一个临时 profile，服务器关闭时 profile 随之删除。

该工作区在无头浏览器进程层面隔离，不是网络沙箱：它可以访问所有者显式允许来源下的 URL，
页面代码仍按普通网页方式运行。

## 远程 macOS guest 后端

原生 macOS 应用验证使用专用 macOS VM 或另一台 Mac 作为代理的电脑。构建助手后复制到该
guest，在其中授予“辅助功能”和“屏幕录制”权限，并配置本机到 guest 的无交互 SSH 密钥登录。
例如：

```sh
node --experimental-strip-types scripts/install-computer-use.mjs \
  --remote-host clone@mac-vm.local \
  --remote-helper /opt/clone/CloneAIComputerUse \
  --app-id com.apple.Calculator --app-id com.apple.TextEdit \
  --print
```

去掉 `--print` 即写入配置。安装器生成一个 `/usr/bin/ssh -T` stdio MCP 服务器，在 guest
内运行：

```sh
'/opt/clone/CloneAIComputerUse' 'com.apple.Calculator,com.apple.TextEdit' --isolated-guest
```

Swift 助手缺少 `--isolated-guest` 时拒绝正常启动；安装器没有 `--remote-host` 时也拒绝
`--app-id`。在 guest 内仍保留语义工具 `snapshot`、`press`、`set_text`、`screenshot`、
`click`、`scroll`、`press_key`、`highlight`、`act`，以及白名单、安全字段拒绝和前台检查；
这些限制现在只约束 guest 自己的桌面，绝不触碰安装器所在的本机桌面。

## 验证

```sh
node --experimental-strip-types --test \
  test/computer-use.test.ts test/isolated-browser-computer-use.test.ts test/mcp.test.ts
```

浏览器测试启动真实无头 Chrome 和回环夹具，检查独立进程/profile、PNG 截图、点击、输入、
滚动、来源拒绝、剪贴板拒绝、批量 `act`、profile 清理与 stdio MCP 握手；Swift 测试编译
`computer-use.swift`，验证缺少 `--isolated-guest` 时启动失败，运行安全/取消自检，并验证
带该参数时的 MCP 握手。
