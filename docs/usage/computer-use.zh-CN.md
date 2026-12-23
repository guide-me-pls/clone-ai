# macOS 原生应用操作

[English](computer-use.md)

`computer-use` 是 Clone AI 的可选 MCP 服务。它通过 macOS 辅助功能读取所选应用的当前前台窗口，返回文本、角色、边界和临时控件引用。可写 Worker 步骤可以按按钮和设置非安全文本框。它可用于验收真实桌面界面，也可操作辅助功能树完整的办公应用。

参照 Skydive 的实时桌面协作还提供：当前窗口截图（作为模型图像块）、按引用或窗口归一化坐标点击、滚动、受限按键以及临时屏幕标注。`highlight` 是点击穿透的叠加层，不会抢鼠标。你最近 300 毫秒内移动鼠标或按键时，写操作会被拒绝；前台应用和允许列表仍会检查。

`act` 在一次调用里执行多个动作：每一项写明一个有界动作（`press`、`set_text`、`click`、`scroll`、`press_key`）及其参数，批次按顺序针对上一次快照执行，结果包含每个动作一项以及一份新的快照。每个动作都保留它单独执行时的检查，批次在第一个失败处停止并说明是哪个动作失败、之前的动作已经做了什么，每次调用最多 12 个动作。动作序列已知时用它：一次调用就是一次模型往返，而每个动作一次调用会各花一次往返。

从仓库根目录打包。首次试用可用 `--print` 检查配置，再用 `--clone-home` 指向独立的测试 Clone Home。

```sh
npm run desktop:mac:build
node --experimental-strip-types scripts/install-computer-use.mjs \
  --app-id com.apple.calculator --print
```

重复传入 `--app-id` 可以允许多个应用。只有允许列表中最前面的前台应用可被观察；切换到另一个允许应用就是一次接管。`screenshot` 除辅助功能外还需要给辅助程序授予“屏幕录制”权限；未授权时返回明确错误，语义快照继续可用。`click` 接受快照 `ref` 或窗口归一化 `x`、`y`（0 到 1）。`press_key` 允许导航键和 cmd+a、cmd+c、cmd+v。

安装时去掉 `--print`，在 macOS「系统设置 → 隐私与安全性 → 辅助功能」授权辅助程序 `CloneAIComputerUse`，然后打开所选应用并放在前台。配置从选定 Clone Home 的 `mcp.json` 载入。授权或切换应用后，先请求 `computer-use.snapshot`，用返回的引用调用 `computer-use.press` 或 `computer-use.set_text`。每次操作后重新取快照确认结果。前台应用切换时调用会拒绝。要停用，在工具设置中关闭 `computer-use` 或撤回系统权限。

当前在 macOS arm64 验证了编译、MCP 工具清单、权限不足和后台窗口的拒绝响应。对真实应用的快照、输入和按钮动作需要在获授权且已解锁的桌面会话验收。此版本提供语义快照，视觉截图验收属于下一阶段。

授予权限后，把系统计算器切到基础模式及前台，可复跑按钮流程。它会清除当前显示值并计算 `2 + 3`。

```sh
node benchmark/macos-computer-use.mjs \
  'dist/Clone AI.app/Contents/Resources/CloneAIComputerUse' --calculator
```
