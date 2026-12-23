# 公开记忆基准（LoCoMo 检索与原话回读）

[**English**](README.md) · **简体中文**

本基准在公开长对话数据集 [LoCoMo](https://github.com/snap-research/locomo) 上衡量记忆检索与
原话回读能力——正是 `how-agentic` 第 5 章使用的公开基准。脚本执行真实的
`MdMemoryStore.recall`、写入真实的 `evidence.recorded` Journal 事件，并调用真实的
`read_source_context` 回读工具。全程**零模型调用**、重复运行零费用。

**许可说明（为什么不把对话正文提交进仓库）：** LoCoMo 采用
[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)（署名-非商业）许可，而 Clone AI
代码是 MIT。因此本目录只提交来源 URL、固定 SHA-256 摘要与选题索引，绝不提交上游对话正文。
运行器读取或下载 `locomo10.json` 时强制校验 SHA-256，与 `source.json` 不一致就拒绝计分。

## 运行

```bash
# 使用已下载的 LoCoMo JSON 文件（SHA-256 必须与 source.json 一致）：
node --experimental-strip-types benchmark/memory-public/run.ts --data /path/to/locomo10.json

# 或下载到 ~/.cache/clone-ai/benchmarks/（仓库外）：
node --experimental-strip-types benchmark/memory-public/run.ts --download

# 保存带完整调用元数据的 JSON 报告：
node --experimental-strip-types benchmark/memory-public/run.ts --data /path/to/locomo10.json --out /tmp/locomo-report.json
```

也可运行 LongMemEval 检索基准（HuggingFace 上的 CC-BY-4.0 数据集，单独下载，全量 500 题）：

```bash
node --experimental-strip-types benchmark/long-memory-eval.ts \
  --data /path/to/longmemeval_s_cleaned.json --granularity session --max-results 10 --context
```

## 切分与 fixed / rotating 协议

| 切分 | 来源 | 用途 | 选题规则 |
| --- | --- | --- | --- |
| `fixed`（`manifest.json` 30 题） | conv-47（索引 6）与 conv-48（索引 7） | 确定性回归池 | 预声明按层交替选题，优化前固定；15 正向 / 9 负向 / 6 边界（5:3:2）。 |
| `rotating`（`manifest.json` 20 题） | conv-47/48 后续不重叠的预声明题目 | 每周轮换检查 | id 与 fixed 不重叠，10 正向 / 6 负向 / 4 边界。 |
| `run.ts` 的 Dev / Holdout | Dev = conv-47 + conv-48；Holdout = 其余 8 段会话 | 全量公开覆盖对比 | `dev` 与 `how-agentic` 5-1/5-3/5-4 用相同两段；`holdout` 是 8 段从未进入 Prompt 示例或规则调参的会话。 |

Bucket 定义：
- **positive（正向）**：单证据可答题——召回与回读能否把标注 gold 证据取齐？
- **negative（负向）**：LoCoMo category 5 对抗偷换题——问题偷换主语或属性（例如 James 领养了小狗，
  却问 John 领养了什么），其 `evidence` 标注指向**最容易误导的诱饵句**而不是正确答案。脚本如实报告
  `trapInTop4Rate` / `trapInTop10Rate`（提高召回往往也会拉高诱饵句召回，所以必须与覆盖率并列看）。
- **boundary（边界）**：多证据题（≥ 2 条标注原话），单次检索容易漏一半，期望由原文回读补齐。

## 指标

- `recallAll@k`（`recallAllAt6/10/16`）：top-k 内**完整**包含全部 gold `evidence` id 的题目占比——
  最严格的检索指标（3 条必需事实只找到 1 条不算过）。
- `recall@k`：gold 证据 id 在 top-k 中的平均命中比例。
- `readbackEvidenceAll` / `readbackEvidenceRecall`：对 top-4 召回的记忆调用
  `readSourceContext({ memoryId, neighbors: 1 })` 回读原话与邻居，再与 top-16 检索合并（上限 24 条对话 id），
  是否取齐了全部 gold id。它衡量真正进入回答模型依据的证据，而不只是搜索排名。
- `recallLatencyMs`：本地存储召回耗时（不含模型网络时间）。

## 已知边界（不夸大）

- `run.ts` 按每句对话一条记忆入库（`summary` 为截到 280 字的发言文本），衡量的是忠实历史上的检索与
  回读，**不是**模型提炼记忆的质量；实模型提炼质量另行评测。
- LoCoMo 对话是构造的双人长历史，其分数不能直接等同于所有真实所有者的文件/任务历史表现。
