# 运行时概览

[English](initial-runtime.md) · **简体中文**

这是 `clone-ai` 的 Beta 运行时概览。它是个人数字分身的本地控制平面，不是聊天机器人，也不是托管网页产品。当前已具备显式开启的 LLM Planner，同时保留确定性的本地回退策略；它建立了接入的 Agent 与 Worker 必须遵守的监督边界。

```text
桌面客户端
  -> 本地 Clone AI daemon
      -> 触发 -> Task + 持久化 Run -> 计划
      -> 权限策略 -> 子 Agent 工作单 -> Evidence
      -> 独立验证 -> 记忆提取请求
```

## 当前已经具备的能力

| 能力 | 当前行为 |
| --- | --- |
| 触发入口 | 接受 `query`、`schedule`、`signal` 和 `manual` 四类触发。 |
| Task 与 Run | 创建可持久化的 `Task` 与 `Run`；它们都不是 Agent Session。 |
| 事件 Journal | 默认使用 SQLite Journal（`journal.sqlite3`）并通过重放恢复 Runtime 状态；旧 JSONL Journal 会导入一次，并保留为兼容回退。 |
| 权限关口 | 默认允许本地、可逆工作；外部或不可逆动作必须等待精确审批。 |
| 子 Agent 工作单 | 一个计划步骤可以按依赖关系分批派发子工作单：独立工作并行执行，审查工作只有在前置 Evidence 返回后才启动。 |
| 监督边界 | 子 Agent 无法修改父任务状态、绕过策略、提交记忆或关闭 Run；它们只能提交进度、Evidence、失败和显式完成信号。 |
| 重启恢复 | 子 Agent 的派发、进度、Evidence、完成和失败都会进入 Journal。恢复后的 Run 会跳过已经完成且有 Evidence 的工作单。 |
| 验证 | Runtime 会独立检查每个计划步骤是否拥有可观察的 Evidence，只有通过后才能完成 Run。 |
| 记忆管道 | 已验证 Run 异步请求记忆提取；配置了提炼器时由它提出候选，高置信、已决定、非机密的候选可以走 Journal 化的治理路径自动提升，低置信或未决候选留给所有者复核。它不能直接写入长期个人记忆。 |
| 桌面客户端 | 原生本地伴生应用以受监督子进程启动 daemon，提供对话、定时、工作台、Agent、记忆、模型、工具、权限、上下文、情境与审计界面。macOS 提供自带运行时应用；Windows 提供 Tauri 预览构建。 |
| 模型账号 | 支持订阅 OAuth 导入与 API Key Profile，覆盖 OpenAI 兼容、Anthropic、Gemini、Kimi、GLM 与 Magpie 端点，并记录本地优先路由与尝试。 |
| 电脑操作 | 通过 `computer-use` MCP 服务器使用独立浏览器工作区或专用远程 macOS guest。 |
| 评测 | 包含确定性的所有者信任、事故回放、桌面 UI、编码、记忆、Grounding、Integrity、持久记忆与 UI 套件，以及评测资产审计与离线回归门禁。 |

## 验证命令

需要 Node.js 26 或更高版本：

```bash
npm install --ignore-scripts
npm run typecheck
npm run gate
npm run eval:audit
npm run product:check
```

`npm run product:check` 会运行类型检查、离线回归门禁、测试 lint 与完整单测，并在
`.clone-ai/product/` 下写出可审计的就绪记录。确定性套件覆盖监督链路：并行子工作单、
基于 Evidence 的验证、外部副作用前的审批，以及记忆提取与任务完成分离。

默认 Journal 位于 `.clone-ai/journal.sqlite3`；旧 `.clone-ai/journal.jsonl` 会导入一次。设置 `CLONE_AI_DATA_DIR` 可使用其他本地目录。

## 桌面端方向

`clone-ai` 是可安装的本地桌面数字分身，而不是网站。macOS 客户端是自带运行时的 Swift/WebKit 应用，以受监督子进程启动捆绑的 Node.js Runtime，等待动态 loopback 地址后打开原生窗口；Windows Tauri 客户端是使用同一受监督 sidecar 契约的预览构建。Node.js Runtime 仍是本地 daemon，不会被塞进 UI 进程。

`apps/desktop/ui/` 只作为已安装应用窗口的内部资源，不提供浏览器预览命令，也不构成浏览器产品入口。

```text
apps/desktop/                 已安装客户端边界（macOS Swift + Windows Tauri 预览）
  ui/                         应用窗口内部的 WebView 资源

src/
  application/                查询入口、所有者通知与验证
  core/                       Journal、策略、Supervisor、验证
  main-agent/                 Main Agent 循环、工具与提示词
  workers/                    原生 Worker 与 Provider 客户端
  connectors/                 观察与受治理动作契约
  memory/                     异步记忆候选管道
  companion-server.ts         本地 Daemon 与桌面 API
```

## Runtime 不可破坏的约束

1. Runtime 而不是 Agent 拥有 Task 和 Run 状态。
2. 子 Agent 工作单不是 Task，也没有独立权限。
3. 子 Agent 的输出只是 Evidence 或声明，不能自行被接受为结果。
4. 外部动作不能绕过默认策略，必须获得精确审批。
5. 只有验证通过，Run 才能成为 `completed`。
6. 记忆提取与任务完成分离，不能直接写入长期个人记忆。
7. 重放 Journal 后，已完成的工作单和 Run 能在重启后恢复。

## Beta 已知缺口

- 受治理的动作连接器契约、Kernel 观测的 Receipt 路径与具体的 SMTP 邮件动作连接器已通过
  `connectors.json` 的 `actions` 接入；日历与第三方动作集成仍未接线。
- notarization 分发与完整安装器；macOS 原生壳已提供菜单栏状态项、所有者决策通知与
  全局快捷键。
- 跨设备同步与托管服务。
- 更广的 Provider/连接器覆盖与生产加固。

Beta 加固重点是连接器、打包与真实工作验证。详见
[Runtime 架构与路线](runtime-architecture-and-route.zh-CN.md)。
