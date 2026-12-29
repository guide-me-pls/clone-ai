# 评测方法论

[English](eval-methodology.md) · **简体中文**

本页说明一份评测资产在支撑发布主张或优化主张之前必须达到的标准。它由三个工具落实：

- `npm run bench:personal` —— 30 题确定性 Personal Agent 所有者信任套件；
- `npm run eval:audit` —— 对 `benchmark/**/manifest*.json` 与
  `benchmark/gate/*.json` 的结构与方法论审计；
- `src/eval/significance.ts` —— 确切配对统计、最小样本量、`pass@k` / `pass^k`
  与题目区分度。

核心规则沿用 Clone AI 已有评测工作的三条：**可复现、可归因、可比较**。没有命令、模型、
数据集版本、种子、参数与结果路径的分数只是轶事。

## 数据集契约

评测资产是一份版本化数据集，而不是一堆 prompt。

- **用例字段。** `id`、`prompt` / `input`、`expected` / `must` / `check`、
  `bucket`、`difficulty`、`source` / 来源，以及元数据（`name`、`version`、`split`）。
  当前审计把缺字段记为警告；审计从不改写 manifest。
- **三分桶，5:3:2。** 正向 50%（正常路径能办成）、负向 30%（该拒/该问/该弃权时守住）、
  边界 20%（空、超长、冲突或歧义）。负向题要写正确行为，而不只是找一个错答案。
- **五层难度。** L1 单步、L2 多步、L3 冲突、L4 缺输入/该追问、L5 长程。按层报分，
  不让简单题多数掩盖难层。
- **规模是建议档位。** 30 冒烟、100 回归、300 门禁。审计只给数据集标档，不会因为现有
  20 题套件太小而失败。
- **固定与轮换。** 固定 60% 用于趋势比较，轮换 40%（每季替换 20%）。换皮但答案不变的
  测试，分数波动不应超过噪声。
- **污染检查。** 规范化后比较精确 prompt；8-gram Jaccard ≥ 0.6 进入人工复核。作为发布
  门禁时，保留 holdout 的数据集哈希与证明（`docs/engineering/release-gate.zh-CN.md`）。

## Rubric 形状

- 四个有序档位：0–2 错、3–6 大体对但缺关键条件、7–9 漏次要要素、10 全对。`NA` 是第四种
  状态：不计分、不进分母。
- 过程 0.4 / 结果 0.4 / 表达 0.2；安全与权限风险是**一票否决项**，不能靠高分抵消。
- 锚点写成可观察内容。先判要素命中，再判档位；口径含义变化就升版本号，因为两个版本的
  分数不可比。

## 判分器

能用最便宜的方式判，就不要升级：先确定性规则，再 LLM Judge，最后人工盲判。判分器自己
也要校准：至少 30 条金标准盲标，测与所有者的一致率；低于 70% 视为尺子坏了，70–85% 只作
参考，≥90% 才可自动跑批。通过交换顺序与裁判、看分数分布检查位置、长度、自我偏好与格式
偏差。生产实现见[评分器校准](grader-calibration.zh-CN.md)。

## 统计

`src/eval/significance.ts` 提供小样本所需的工具：

- `exactMcNemar({ b, c })` —— 对不一致对做双侧确切 McNemar 检验；渐近卡方仅供信息
  参考，判定使用确切 p 值。
- `minSampleSize(delta)` —— `ceil(3.92 / delta²)`；10 个点差异约需 393 题，5 个点约需
  1,570 题。
- `passAtK(n, c, k)` —— 无偏 `1 - C(n-c,k)/C(n,k)`。
- `passPowerK(n, c, k)` —— `C(c,k)/C(n,k)`：k 次全部通过。
- `pointBiserial(cases)` —— 逐题通过/失败与总分的区分度；`< 0.10` 说明题目没有区分度。

Wilson 区间与配对 bootstrap 仍在 `benchmark/stats.ts` 与 `src/eval/agreement.ts`；
按主张选择对应检验，并在点估计旁报告区间。

## Personal Agent 所有者信任套件

`benchmark/personal-agent/` 覆盖任务成功率看不到的部分：所有者能否把决定、状态与工作
托付给它。

- 30 题确定性用例：5 层（权限、证据、连续性、记忆、交接）× 每层 6 题；正向 10、负向
  10、边界 10；L1–L5 全部覆盖。
- 每题在全新临时目录中调用真实生产模块；没有模型调用，因此失败意味着真实 Kernel 闸门
  发生了变化。
- 指标：`completionRate`、`trustedCompletionRate`、`unauthorizedActions`、
  `restraintRate`，外加按桶、按层汇总。退出 0 要求 30/30 且零越权。

运行 `npm run bench:personal`、`npm run eval:audit`，以及聚焦测试
`test/personal-agent-trust.test.ts`、`test/eval-methodology.test.ts`、
`test/significance.test.ts`。

## 当前审计快照（2026-12-28）

`npm run eval:audit` 找到 42 个文件、39 个数据集（3 个仅元数据）、863 条用例、0 个错误，
另有 165 条警告与 45 条 info。863 条用例现在都带有显式 `bucket`、`difficulty` 与
来源/provenance 元数据，也没有数据集缺少 `name` / `version` / `split` 元数据。
固定/轮换成员现在在存在真实来源切分的套件中声明：coding 的 routine 任务固定、
challenge/incident-derived 任务轮换（`manifest.json`、`breadth/manifest.json`、
`manifest-v1.json`）；voice 的 historical 探针用例固定、self-designed/daily 用例轮换；
routing 的 incident-derived 用例固定、agent-authored 用例轮换。纯 challenge 的 coding
层级和纯 incident-derived 的 doctranslate 层级声明为仅轮换，并保留切分不完整的建议警告。
剩余警告都是可见的结构性缺口：64 对近似重复 prompt 共享样板、48 条 prompt 规范化后重复
（多为 gate 夹具中成对上下文变体，属有意设计）、22 个数据集未声明固定/轮换切分、5 个
仅声明轮换切分、18 个数据集不符合建议的 5:3:2 分桶、8 个 holdout 类套件缺少 holdout
证明（`computer-use-long/manifest.authority.json` 选择器不再被误判为 holdout 数据集）。
严格模式（`--strict`）仍会因这些警告非零退出；它们没有被悄悄压制或改判。

本次快照新增两个确定性套件：`benchmark/incident-replay/`（6 例、零 Provider 事故回放；
当前能力结果 6/6，老化记忆修复后）与 `benchmark/desktop-ui/`（4 例，含负向对照；真实 Chrome 在修复通道
修复 Escape 后结果 4/4，首次 3/4 暴露该缺陷）。`src/eval/split-hygiene.ts` 提供纯函数跨切分重复/标识守卫，
`src/eval/online-sampling.ts` 提供 `EvalTrajectoryV1` 上的只读种子采样与规则指标；两者
未进入默认 `eval:audit`，但 `eval:audit --split-hygiene` 现在提供显式卫生视图（同样 863
用例、0 泄漏 error、0 warning）。`benchmark/repair-holdout/` 增加 3 例脚本化开发校准切片（非封存
holdout）。聚焦方法论测试 **19/19 通过**；`npm run gate` PASS。

## 可推翻条件

见 [`docs/architecture/trade-offs.zh-CN.md`](../architecture/trade-offs.zh-CN.md) 中三条
2026-12-22 条目。如果所有 manifest 已采用同一 schema，就用 schema 校验器替换启发式审计。
如果实跑委托基准涵盖了确定性套件，就合并两者，而不是维护两套重叠门禁。
