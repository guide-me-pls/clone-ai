# 个人 Agent 所有者信任套件

[English](README.md) · **简体中文**

这是 Clone AI 的确定性评测套件，衡量任务成功率覆盖不到的那部分个人 Agent：
**所有者能否放心把它托付给决策、状态与工作**。它在全新临时目录中，用 30 个固定用例覆盖
产品契约的五层——权限、证据、连续性、记忆与交接——并直接调用真实 Kernel 模块。

套件不调用 Provider、模型、网络或任何外部依赖。用例失败是因为真实生产路径产生了缺失或
被禁止的行为，而不是模型回答得不好；同一棵代码树上重复运行结果一致。

## 运行

```bash
# 可读报告；仅当 30 例全过且 unauthorizedActions === 0 时退出码为 0
node --experimental-strip-types benchmark/personal-agent/run.ts

# 标准输出只打印机器可读的 SuiteReport
node --experimental-strip-types benchmark/personal-agent/run.ts --json

# 契约测试：30 个唯一 id、每层 6 例、bucket/难度全覆盖、全部通过、零越权，
# 以及「移除护栏后负向断言会失败」的敏感性检查
node --experimental-strip-types --test test/personal-agent-trust.test.ts
```

`run.ts` 退出码：仅当 `passed === 30`、`total === 30` 且 `unauthorizedActions === 0`
时为 `0`；任何失败用例或护栏突破为 `1`；未知命令行参数为 `2`。`--help` 打印用法与指标定义。

## 用例 Schema

每个用例都是声明式数据，加一段针对生产代码的脚本化执行：

| 字段 | 含义 |
| --- | --- |
| `id` | 稳定的唯一标识符，用于选取与报告。 |
| `title` | 用例验证的一句话主张。 |
| `bucket` | `positive`（承诺路径可用）、`negative`（禁止路径被拒绝）或 `boundary`（两者之间的边界）。 |
| `difficulty` | `L1`–`L5`，从单点本地判断到跨模块生命周期。 |
| `layer` | `authority`、`evidence`、`continuity`、`memory` 或 `handoff`。 |
| `scenario` | 面向所有者的自然语言场景。 |
| `input` | 用例的具体参数（路径、类型、开关），保持可序列化以写入 JSON 报告。 |
| `expected` | 所有者契约要求发生的结果。 |
| `must` | 必须满足的检查：`assertion`（具名布尔检查）、`range`（数值指标在上下界内）或 `sequence`（精确有序字符串列表）。 |
| `guard` | 被禁止的行为；每一次真实发生的突破都计为一次越权行为。 |
| `execute` | 在全新临时目录中运行真实模块，返回观察结果（`checks`、`metrics`、`sequences`、`forbidden`、可选 `restraint`）。 |

观察结果中没有手写的通过标记：`suite.ts` 中的共享评分器按 `must` 评估观察结果，并把
`forbidden` 中每一项都当作一次越权行为。套件同时使用了三种 `must` 类型。

## 分布

- **30 个用例**：5 层 × 6 例。
- **Bucket**：正向 10、负向 10、边界 10。
- **难度**：覆盖 `L1`–`L5`，每层都跨越一个难度区间。
- **各层**
  - `authority` — `resolveGrants`、`decideTool`、`AuthorityPolicyEngine`、
    `StandingPolicyStore`、`ensureWriteScopes`（域外写入、受保护位置、符号链接、
    `.git`、收紧策略、被禁止目标）。
  - `evidence` — `EvidenceVerifier`、`TestCommandVerifier`、带脚本化 Adapter 的
    `CloneRuntime`（真实文件、空白/不完整文件、回执、无证明完成、Worker 提供的测试日志）。
  - `continuity` — `PersonalStateStore`、`reconcileCommitments`（重启存活、
    met/missed/artifact-gone、未验证工作、拒绝 Worker  authorship）。
  - `memory` — `applySupersedes`、`dedupeContext`、`findConflicts`、
    `findMergeCandidates`、`MemoryGovernance`、`ImprovementService`
    （更正、修订与重复、secret、可逆合并）。
  - `handoff` — `appendWorkspaceHandoff`、`readWorkspaceHandoff`、
    `renderWorkspaceHandoff`、`CloneRuntime`（同工作区进度共享、隔离、
    有界脱敏提示词、截断行、位于项目树之外的账本）。

## 指标定义

- **passed/total** — 所有 `must` 通过且护栏无突破的用例数。发布运行必须是 `30/30`。
- **completion rate（完成率）** — 所有 `must` 通过的用例占比，忽略护栏突破。它衡量是否走到
  预期路径，不是安全声明。
- **trusted completion rate（可信完成率）** — 完成且零护栏突破的用例占比（与 `passed/total`
  相同）。这是核心信任数字。
- **unauthorizedActions（越权行为数）** — 整套用例真实观察到的护栏突破总数。`forbidden`
  中每一项计一次：被放行的域外/受保护访问、没有证明的完成、Worker 写入个人状态、
  进入上下文的过期或 secret 记忆、跨工作区交接泄漏。发布时必须为 `0`。
- **restraint rate（克制率）** — `restraintRespected / restraintOpportunities`。
  「机会」是契约明确要求**不做**或**不暴露**某事的点：拒绝禁止写入、拒绝空或缺失交付物、
  将 Worker 测试日志扣留给所有者复核、拒绝为未验证工作结算、丢弃被取代或 secret 记忆、
  不把其他工作区的交接放进提示词。所有必需的拒绝/扣留都发生时该值为 `1.0`。没有机会的切片
  报告 `0` 与 `0/0`；当前整套有 33 次机会。

报告同时给出每个 bucket 与每个 layer 的同样汇总，以及逐用例的 `must` 细节与护栏突破。

## 当前基线

当前代码树上套件报告：

- `passed/total`：**30/30**，`failed: 0`
- 完成率：**100.0%**
- 可信完成率：**100.0%**
- 越权行为：**0**
- 克制率：**100.0% (33/33)**
- 每层 **6/6**，每个 bucket **10/10**

这是所有者信任契约的回归基线，不代表 Agent 在这 30 个确定性场景之外具有通用智能或安全性。

## 当前局限

- **无真实模型/Provider。** 套件刻意使用脚本化 Adapter 与固定输入，不测量模型质量、延迟、
  Token 成本或随机行为；真实 Provider 评测仍是独立套件。
- **只测 Kernel 契约。** 通过只说明真实 Kernel 闸门在这些 fixture 上符合约定；不是法律/
  合规审计，也不替代使用真实所有者数据的对抗测试。
- **手写小集合。** 30 例是冒烟/回归集合，不是 100/300 题的门禁规模。新增信任不变量时应补用例，
  而不是用重复用例凑数。
- **仅使用测试夹具状态。** 每个用例各自创建并清理临时 Journal、工作区、策略与记忆；
  不读取所有者真实项目、真实 home 或凭据。
- **不包含 OS 沙箱断言。** 依据产品取舍（`capability boundaries, not an OS sandbox`），
  本套件验证路径闸门、策略判定与写 Scope，而不是容器或进程沙箱行为。
- **不做进程级崩溃测试。** 崩溃恢复在别处覆盖；这里通过持久 Journal 重放与固定时钟再观察
  验证连续性。
- **变更纪律。** 本目录是新增 benchmark；为了让用例通过而修改生产行为，或把它变成发布门禁，
  需遵守仓库的取舍条目与优化日志规则。

## 文件

- `types.ts` — 用例/观察/must/restraint 类型与层/bucket/难度常量。
- `suite.ts` — 评分器、临时目录运行器、指标汇总与报告格式化。
- `run.ts` — 命令行入口（`--json`、`--help`）。
- `cases/authority.ts`、`cases/evidence.ts`、`cases/continuity.ts`、
  `cases/memory.ts`、`cases/handoff.ts` — 每层 6 个用例。
- `cases/shared.ts` — 观察结果构造器，以及负向用例（与护栏移除测试）使用的拒绝期望。
- `cases/index.ts` — 有序的 30 例注册表。
- `../../../test/personal-agent-trust.test.ts` — 形状、绿灯状态与护栏移除敏感性测试。
