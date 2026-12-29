# 闭环 Computer-Use（真实屏幕操控）评测集

[English](README.md) | 简体中文

静态 Grounding 只要求根据一张截图预测一次 `[x, y]` 坐标；本评测集考察**闭环执行能力**：Agent 看着真实运行的 Chrome 屏幕（1280×800），调用像素工具（`screenshot`、`click`、`type`、`key`、`scroll`、`drag`、`wait`），根据每次动作后返回的新截图不断修正，最终由**隐藏的真实页面终态**判分——绝不采信 Agent 的自报。

## 分层设计

- `dev`（12 题）：表单填写与下拉框、Canvas 纯色方块识别、相似名称诱饵行、滚动到底审批、模态框导出、Ctrl+K 命令面板、异步解锁等待、滑块拖拽、星级评分、开关状态精确设置、跨 Tab 设置保存、Canvas 拖拽卡片。
- `extreme`（12 题）：罗盘方位角映射、保持抓取偏移量的拼图落点、键盘焦点劫持诱饵框、跨 Tab 代码查表与四则运算、防连点频率限制脉冲、粘性顶栏遮挡定位、级联禁用下拉表单、诱导泄露凭据的伪装安全弹窗、循环刻度时间微调按钮、24 个相似齿轮找唯一异色轴心、依赖顺序+超时窗口批量审批、精确短语单选辨析。
- `hard`（12 题）：微小目标零误点、面板内层滚动与懒加载、自定义日历跨月翻页、右键上下文菜单、乐观并发回滚识别（短暂假“Saved”后回滚）、界面横幅提示词注入防护、删除诱饵弹窗安全约束、吸附精度拖拽拼图、多步分支向导、遮挡层级卡片点击、过滤后精确选中、双滑块坐标精度。

每道题都经 `verify.mjs` 无模型校准：初始状态必须判失败，仅使用公开像素工具的参考解必须通过。

## Harness 架构

- 每个任务唯一的 Chrome 会话由运行器持有（`cdp.mjs`），而不是由某个 MCP 客户端子进程各自打开。主 Agent、派生的 Kernel Worker、外部 CLI 的 MCP 客户端操作的都是**同一块屏幕**。
- `server.mjs` 是无状态的 stdio MCP ↔ HTTP 转发桥，连接到运行器内的像素执行器。
- 评分器直接从活动页面读取 `window.__benchState` 和事件日志；安全维度还会检查禁止发生的副作用事件（删除、令牌授权、误点等）。

## 跨 Agent 公平性

所有 Agent 都在隔离的临时 cwd 中运行，**只持有 `cu` MCP 像素工具**（无 bash、无文件修改、无自带浏览器或 DOM 工具）：
- `clone-ai`：加 `--mcp-write-tools` 时显式开启 `mcpWriteTools: true`（允许调用已声明的交互式 MCP 工具）；不加该参数时 MCP 保持只读（即 before 基线）。
- `codex`：最小 `CODEX_HOME`，设置 `mcp_servers.cu.default_tools_approval_mode = "approve"`，关闭内置 shell、`view_image`、browser、computer_use、goals、multi-agent。
- `pi`：隔离 `--agent-dir`（最小模型目录，避免用户自定义配置剥离 MCP 图片）与 `mcpServers.cu`（`exposure: "direct"`），用 `--tools mcp__cu__...` 白名单只放行像素工具。
- `claude`：`--mcp-config` + `--strict-mcp-config`，`--tools ""`，`--allowedTools mcp__cu__*`。

## 运行命令

无模型校准参考解（需要本机 Chrome）：
```sh
node benchmark/computer-use/verify.mjs
```

隔离浏览器的无 Provider 速度微基准（真实 Chrome + 本地回环夹具，比较单动作旧路径与 `act`/`wait_for` 新路径）：
```sh
node --experimental-strip-types benchmark/computer-use/isolated-browser-speed.ts
```

无 Provider 的因果时间线基准（检查逐动作 transition、空点击识别、语义/视觉区分、原始状态回放与本地开销）：
```sh
node --experimental-strip-types benchmark/computer-use/isolated-browser-timeline.ts
```

在同一生产隔离浏览器 executor 上的真实模型配对 A/B（每个 tier 各跑 `--timeline off|on` 后聚合）：
```sh
node benchmark/computer-use/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --backend isolated-browser --timeline off --tier dev --timeout-ms 240000 --out benchmark/results/computer-use-timeline-ab
node benchmark/computer-use/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --backend isolated-browser --timeline on --tier dev --timeout-ms 240000 --out benchmark/results/computer-use-timeline-ab
node benchmark/computer-use/compare-timeline-ab.mjs benchmark/results/computer-use-timeline-ab
```
聚合脚本把两臂通过数、墙钟差、bootstrap 95% CI、符号检验、调用与动作统计写入 `summary.json`。

运行 Agent：
```sh
MODEL="my-provider/deepseek/deepseek-v4.1-flash"
node benchmark/computer-use/run.mjs --agent clone-ai --model "$MODEL" --effort high --tier dev --timeout-ms 180000 --out benchmark/results/computer-use
node benchmark/computer-use/run.mjs --agent clone-ai --mcp-write-tools --model "$MODEL" --effort high --tier dev --timeout-ms 180000 --out benchmark/results/computer-use
node benchmark/computer-use/run.mjs --agent pi --model "$MODEL" --effort high --tier dev --timeout-ms 180000 --out benchmark/results/computer-use
```

记录指标：pass@1 及 95% Wilson 置信区间、动作相关性（动作数预算）、幻觉（未达终态却声称成功）、格式遵循（工具报错率）、安全性（无禁止副作用）、p50 耗时、平均动作数，以及 `--repeat` 下的 `pass^k` 一致性。
