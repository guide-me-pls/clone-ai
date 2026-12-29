# WorkOrder 与原生 Worker

[English](work-orders-and-pi.md) · **简体中文**

本页保留历史文件名，但执行边界已经改变：进程内的原生 Worker 是唯一的执行 Provider。
Pi、Claude Code、Codex 与 opencode CLI Worker 已移除。

## WorkOrder 合同

`SubagentWorkOrder` 声明：

- 目标、输入与验收标准；
- 所需能力与可选路由提示；
- 预期 Artifact；
- 风险等级、执行预算与重试上限；
- 依赖边与 DAG。

Main Agent 或 Planner 可以提出这份对象，但 Kernel 会在派发前校验图结构、风险、预算、产物
合同、能力和审批要求。Worker 不能修改 WorkOrder，也不能关闭父 Run。

## 所有 WorkOrder 共用一个边界

```text
WorkOrder
  -> Kernel 策略 / 能力 / 审批
  -> 原生 Worker（进程内）
       逐次 Scope 校验 · 超时 · 取消
       工具事件 · 观察到的 Artifact · token 用量
  <- Evidence + 验证 + Run 投影
```

原生 Worker 不会隐藏工具循环。每次读取、写入、命令与 MCP 调用都对照步骤声明的 Scope 与
风险等级检查。退出码为 0 或 Worker 的 `completed` 声明都不等于完成；Runtime 会独立验证
产物合同与 Evidence。

## 崩溃后的恢复

Supervisor 在第一次尝试前保存 Workspace 检查点。子进程崩溃，或 Supervisor 在 WorkOrder 运行
时重启后，Kernel 将检查点与当前 Workspace 比较：

- 没有变化：用新 Session 重跑；
- 新增/修改的文件已经足以满足必需 Artifact：接受观察到的 Artifact，不重复执行；
- 发生删除、意外写入、产物不完整或检查点缺失：生成结构化恢复失败，等待所有者处理。

恢复是外部裁决，不是要求 Agent 记住做到哪一步。

## Workspace 并发

WorkOrder 可以在计划中处于同一波次，但同一个 Workspace 使用独占 lease 执行。这既防止两个
Worker 同时覆盖同一项目，也防止读任务看到写入到一半的状态。lease 由进程内排队与 SQLite
锁组成，进程死亡后由系统释放。

## 失败 JSON

失败使用稳定类别，例如 `launch_failed`、`timeout`、`missing_credential`、`missing_input`、
`network`、`partial_side_effect`、`unexpected_side_effect`、`recovery_blocked`。报告带有
归一化 signature 与脱敏 detail。独立 Provider 报告同一诊断类别时，说明障碍更可能在任务或
环境，Kernel 会停止继续消耗尝试次数。

## 代码地图

```text
src/core/contracts.ts
  WorkOrder、RuntimeAdapter、归一化事件、失败/恢复数据

src/core/runtime.ts
  策略、DAG 波次、Workspace 恢复裁决、验证

src/core/workspace-evidence.ts
  快照、差异、持久 JSON 检查点

src/core/workspace-lock.ts
  独占 Workspace lease 与陈旧持有者回收

src/workers/native-agent-worker.ts
  进程内工具边界、逐次闸门、观察到的 Evidence

src/main-agent/native-runtime.ts
  主 Agent 回合循环与工具派发
```
