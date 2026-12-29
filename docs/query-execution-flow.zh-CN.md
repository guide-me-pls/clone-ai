# Query 的完整执行流程

[English](query-execution-flow.md) · **简体中文**

这份文档描述的是 **Beta 当前真实能跑的链路**，不是最终产品愿景。请从上往下看：
Runtime 拥有整个过程；Planner 与 Worker 都被限制在更小的权限边界内。

![Query 执行流程](assets/query-execution-flow.svg)

## 真实链路：一步一步看

### 1. Trigger 进入 Runtime

Runtime 接受 `query`、`schedule`、`signal` 或 `manual` 四类触发，创建持久化的
`Trigger`、`Task` 和 `Run`，把事件写进 SQLite Journal（默认 `journal.sqlite3`；旧 JSONL
会导入一次），再把 Run 切换到 `planning`。

**权限边界：**只有 Runtime 可以创建或改变父任务 Run 的状态。

### 2. 召回有关的本地记忆

受治理的记忆库会在所有者审核过的 active Memory 中，按当前 Query 排序。选中的记忆摘要
记录为 `memory.recalled`，并作为上下文交给 Planner。派发时还会再召回一次：Kernel 以
WorkOrder 目标为查询编译有作用域的记忆包，并连同步骤与 WorkOrder 记入 Journal。

Memory 能帮助理解偏好与历史，但不能授予权限、改变 Policy，也不能暗中触发外部动作。

### 3. Planner 提出有边界的计划

默认使用确定性的本地 Planner，保证 Demo 与测试不会产生付费模型调用。配置了显式开启的
模型 Planner 时，它通过所选模型账号请求一次严格的 `create_work_plan` Function Call。

计划包含 `PlanStep`；需要协作时，每个步骤还会包含子 `SubagentWorkOrder`。WorkOrder 会
明确写出：目标、所需能力、输入、预期 Evidence/Artifact、验收标准、风险、预算和依赖。

Planner **只能提出数据**。它不能执行 Tool、写入记忆、批准操作，也不能宣布 Run 已完成。

### 4. Clone AI 校验并保存计划

不合格的模型计划会在到达 Worker 前被拦截：未知 Agent 或能力、非法风险等级、缺少产物合同、
错误依赖、不安全的重试预算都会校验失败。模型只获得一次纠正机会；再次不合法就安全失败。

`CloneRuntime.attachPlan()` 再执行 Runtime 的权威校验，写入 `plan.created`，并把 Run 切换为
`queued`。

### 5. Policy 决定是否允许执行

每个 PlanStep 真正开始前，策略引擎会判断它是允许执行，还是必须等待精确审批。
`external_side_effect` 与 `irreversible` 会停在 `waiting_approval`。**模型能够规划危险动作，
不等于它获得了执行权限。**

### 6. Supervisor 路由并派发 Worker

Kernel 会检查被选中的 Worker 是否具备 WorkOrder 要求的全部能力。没有依赖关系的
WorkOrder 按批次并行；有依赖的 WorkOrder 只会收到前置任务已经验证过的 Evidence。

进程内的原生 Worker 是唯一的执行 Provider。它的每次工具调用都经过路径检查、写 Scope、
风险等级、审批与证据验证。黑盒 CLI Worker 已移除，因为它们把工具调用与凭据藏在 Kernel
看不到的地方。

### 7. Worker 返回事件与证据

Worker 可以流式返回进度、Tool 事件、Evidence、完成或失败。Runtime 会把它们统一写入
Journal。Worker 的 `completed` 只是一个声明，不代表任务真的成功。

### 8. 验证决定 Run 的结果

Runtime 会检查每个 WorkOrder 的产物合同、可观察 Evidence、必需检查与持久 Receipt。无法
自动核验的验收标准进入 `waiting_review` 交给所有者。只有验证通过，Run 才会进入
`completed`。

### 9. 完成后异步请求记忆提炼

Run 完成会排入记忆提取请求。配置了提炼器时，它带着 Evidence 来源提出候选；未配置时不提出
任何候选，因为已完成任务的目标是工作单，不是记忆。它不能直接写入个人长期记忆。高置信、
已决定、非机密的候选可以走 Journal 化的治理路径自动提升，其余候选留给所有者复核。

## 状态机

```text
created -> planning -> queued -> running -> verifying -> completed
                              |              |
                              |              -> failed
                              -> waiting_approval -> running

任何活跃状态都可以在收到取消请求后变为 cancelled。
```

## Beta 当前能力与边界

| 模块 | 当前状态 |
| --- | --- |
| Journal、Task/Run 状态、WorkOrder、依赖并行、Policy Gate | 已实现并有测试；默认 SQLite Journal |
| 记忆召回、候选与治理 | 已实现；本地词权重检索、所有者复核与高置信自动提升 |
| 显式开启的 LLM Planner、严格结构化输出、纠错 | 已实现；默认使用确定性回退 |
| 原生 Worker | 已实现；进程内、逐次 Scope 校验、精确 token 计量 |
| 黑盒 CLI Worker | 已移除；无法在工具调用边界审计与拦截 |
| 模型账号 | 已实现；订阅 OAuth 与 API Key Profile |
| 电脑操作 | 已实现；独立浏览器工作区或专用远程 macOS guest |
| Evidence 验证 | 已实现产物、检查与 Receipt 验证；无法自动核验的进入 `waiting_review` |
| 外部动作连接器 | 已实现只读 Connector、受治理的动作契约、Kernel 观测的 Receipt 路径与具体的 SMTP 邮件动作连接器；日历与第三方 API 等动作集成尚未实现 |
| 跨设备同步与托管服务 | 尚未实现 |

## 推荐的代码阅读顺序

1. [`src/application/run-query.ts`](../src/application/run-query.ts)：整条链路的入口。
2. [`src/main-agent/native-runtime.ts`](../src/main-agent/native-runtime.ts)：主 Agent 回合循环。
3. [`src/workers/native-agent-worker.ts`](../src/workers/native-agent-worker.ts)：进程内工具边界。
4. [`src/core/runtime.ts`](../src/core/runtime.ts)：Supervisor 与状态机。
5. [`src/core/verification.ts`](../src/core/verification.ts)：完成关口。
6. [`src/memory/memory-governance.ts`](../src/memory/memory-governance.ts)：候选复核与提升。
