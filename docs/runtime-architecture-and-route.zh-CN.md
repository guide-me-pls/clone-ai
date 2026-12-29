# Runtime 架构与学习路线

[English](runtime-architecture-and-route.md) · **简体中文**

这份文档描述 Beta 当前的执行边界与代码学习路线。产品愿景可以更大，但 Runtime 的职责更窄：
把权威、记忆、证据和恢复放在可替换的模型与执行者之外。

## 各平面

```text
所有者 / Main Agent
  意图 · 提案 · 纠正 · 审批请求
                 │
                 ▼
Kernel
  Journal · Policy · Approval · Memory · Verification
  Run 状态 · 重试 · 恢复裁决 · 完成判定
                 │
                 ▼
原生 Worker（进程内）
  逐次路径闸门 · 写 Scope · 风险等级 · 审批
  文件工具 · 已启用 MCP 服务器 · token 用量 · Evidence
```

Main Agent 可以是持久的对话 Agent，但 Worker 指派不是 Provider Session：它收到有边界的
WorkOrder、有作用域的记忆包，以及风险等级允许的工具。黑盒 CLI Worker 已移除，因为它们把
工具循环藏在 Kernel 看不到的地方。

## 原生 Worker 边界

```text
WorkOrder
  -> 策略 / 能力 / 审批
  -> 主 Agent 简报（或模板） + Kernel 事实 + Workspace
  -> 原生 Worker
       逐次工具闸门 · 预算 · 截止 · 取消
       工具事件 · 观察到的 Artifact · 精确 token 用量
  <- Evidence + 验证 + Run 投影
```

退出码为 0 或 Worker 的 `completed` 声明都不等于完成。Runtime 会独立验证产物合同与可观察
Evidence。无法自动核验的步骤进入 `waiting_review` 交给所有者。

## 记忆归 Kernel

Kernel 从本地 Memory Store 召回有作用域的记忆包，记录选中的条目 ID，再把摘要作为背景事实
注入。每次指派都重新编译。Worker 可以提出记忆候选，但只有 Kernel 的治理 Pipeline 可以提升
它们；高置信、已决定、非机密的候选可以自动提升，其余留给所有者复核。

```text
Memory Store -> Kernel recall -> memory.recalled -> 有作用域记忆包
                                             -> 原生 Worker
```

## 恢复是外部裁决

Kernel 在第一次尝试前保存持久 Workspace 检查点；中断后结合 Journal 与新的 Workspace 快照
作出裁决：

| 观察 | 决定 |
| --- | --- |
| 没有变化 | 用新 Worker 会话重跑 |
| 新增/修改文件足以满足必需 Artifact | 接受观察到的 Artifact，不重跑 |
| 删除、只读写入、产物不完整或检查点缺失 | 阻塞并升级给所有者 |

恢复不依赖 Provider 的内部 Session 模型。检查点缺失是安全失败，不是盲目重跑的理由。

## Workspace 并发

WorkOrder 执行期间 Workspace 持有独占 lease。读与写、写与写都会串行，防止读者看到写入一半
的项目。lease 由进程内队列与 SQLite 锁组成，Supervisor 崩溃后可回收陈旧持有者。

## 模型账号

模型账号是模型连接，不是执行 Provider。订阅 OAuth 与 API Key Profile 只决定由哪个模型回答，
不授予工具，也不绕过策略。路由本地优先，并记录所选 Profile 与尝试。

## 结构化 JSON 诊断

失败是稳定的 JSON 报告，包含粗粒度类别、归一化 signature、Provider/Agent 身份与脱敏 detail。
所有者可以编辑 `<dataDirectory>/outcomes/failures.json` 增加错误模式与建议；该文件只改变诊断，
不改变权限。类别区分启动、超时、认证、输入、网络、产物、意外副作用与恢复失败。

## 学习路线

| 步骤 | 目标 | 证明 |
| --- | --- | --- |
| A1 | Kernel 状态、策略、验证与 Journal | 重放与不变量测试 |
| A2 | 原生 Worker 工具边界 | 路径、Scope、风险、审批与产物测试 |
| A3 | 持久中断裁决 | 检查点、部分输出与恢复测试 |
| A4 | Workspace 并发安全 | 竞争指派与陈旧锁测试 |
| A5 | 模型账号与本地优先路由 | 订阅/API Profile 与路由测试 |
| B | Main Agent 提案面 | Agent 工具可提案但不能批准或完成 |
| C | 个人状态平面 | 所有者治理的目标、承诺、情境与记忆 |

## 有意不承诺的事

- Worker 的文字不是完成证据。
- 模型账号不授予权限，也不包含工具授权。
- 工作区副作用未知的崩溃不会自动重试。
- OS 级沙箱不是产品要求；执行契约是逐次工具边界。
- 跨设备同步与托管服务不属于 Beta Runtime。

详细 WorkOrder 合同见 [WorkOrder 与原生 Worker](work-orders-and-pi.zh-CN.md)。
执行 Provider 见 [执行 Provider](coding-cli-adapters.zh-CN.md)。
端到端链路见 [Query 执行流程](query-execution-flow.zh-CN.md)。
