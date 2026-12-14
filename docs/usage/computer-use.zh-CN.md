# macOS 原生应用操作

[English](computer-use.md)

`computer-use` 是 Clone AI 的可选 MCP 服务。它通过 macOS 辅助功能读取所选应用的当前前台窗口，返回文本、角色和临时控件引用。可写 Worker 步骤可以按按钮和设置非安全文本框。它可用于验收真实桌面界面，也可操作辅助功能树完整的办公应用。

从仓库根目录打包。首次试用可用 `--print` 检查配置，再用 `--clone-home` 指向独立的测试 Clone Home。

```sh
npm run desktop:mac:build
node --experimental-strip-types scripts/install-computer-use.mjs \
  --app-id com.apple.calculator --print
```

安装时去掉 `--print`，在 macOS「系统设置 → 隐私与安全性 → 辅助功能」授权辅助程序 `CloneAIComputerUse`，然后打开所选应用并放在前台。配置从选定 Clone Home 的 `mcp.json` 载入。授权或切换应用后，先请求 `computer-use.snapshot`，用返回的引用调用 `computer-use.press` 或 `computer-use.set_text`。每次操作后重新取快照确认结果。前台应用切换时调用会拒绝。要停用，在工具设置中关闭 `computer-use` 或撤回系统权限。

当前在 macOS arm64 验证了编译、MCP 工具清单、权限不足和后台窗口的拒绝响应。对真实应用的快照、输入和按钮动作需要在获授权且已解锁的桌面会话验收。此版本提供语义快照，视觉截图验收属于下一阶段。

授予权限后，把系统计算器切到基础模式及前台，可复跑按钮流程。它会清除当前显示值并计算 `2 + 3`。

```sh
node benchmark/macos-computer-use.mjs \
  'dist/Clone AI.app/Contents/Resources/CloneAIComputerUse' --calculator
```
