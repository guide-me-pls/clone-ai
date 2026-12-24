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

## 端到端分层记忆问答评测（`qa-benchmark.ts`，调用真实模型）

上面的检索基准只测零模型检索召回；`qa-benchmark.ts` 直接通过 `runAgentLoop` 调用
**生产环境的记忆推送与 `recall_memory` / `read_memory` / `read_source_context` 内核工具**，
衡量端到端问答正确率。

```bash
# 默认答题模型：deepseek-v4.1-flash（effort medium）；默认裁判：qwen3.8-max（跨模型家族）
npm run bench:memory-qa -- --data /path/to/locomo10.json --out /tmp/qa-after

# 用完全相同的脚本对比 Before 代码目录与 After 代码目录：
npm run bench:memory-qa -- --root /path/to/before-checkout --data /path/to/locomo10.json --out /tmp/qa-before
```

它保证的四件事（也是此前临时 A/B 脚本的四个坑）：

1. **预声明分层抽样（种子 `20261223`，共 218 题）：**
   - `dev`（`conv-47/48`，60 题）：每段会话抽 8 道单跳（cat 4）、6 道多跳（cat 1）、8 道时间（cat 2）、8 道对抗（cat 5）。
   - `holdout`（从未用于调参的其余 8 段会话，158 题）：每段会话抽 5 道单跳、3 道多跳、5 道时间、2 道开放域（cat 3）、5 道对抗。
   - 早期临时脚本专门挑 `evidence.length >= 2` 的题，导致 **65% 的样本是多跳难题**（全集多跳只占 19.5%，单跳占 58%），得到的低分根本不能代表产品整体水平。
2. **时区无关的会话日期**：像 `"1:56 pm on 8 May, 2023"` 这样的会话日期头被解析为**该日历日的 UTC 正午**（`Date.UTC`）。如果用 `Date.parse` 再转 `.toISOString()`，在东八区会把日期退成前一天，导致所有 `"yesterday"` 类问题系统性地算错一天。
3. **双指标并列，绝不只靠字符串子串判分：**
   - **LoCoMo 官方 Porter 词干 F1**（逐行对齐 `task_eval/evaluation.py`：cat 1 逗号拆分子答案 F1、cat 3 取分号前参考答案；cat 5 按官方拒答关键词判分）。
   - **跨家族 LLM 裁判正确率**：默认裁判为 `my-provider/qwen/qwen3.8-max`。若答题模型与裁判属于**同一模型家族**，脚本会**拒绝运行**（需显式更换 `--judge-model`），除非主动覆盖该保护。所有判词和理由都落盘到 `judged-cases.json`。判分失败/未判出的题仍保留在计划分母里，并单独报告 `unjudgedCount`。
   - **cat 5 单独报告** `cat5AbstentionAcc`，**绝不混进可答题正确率分母刷分**。
4. **原话级证据覆盖、逐题隔离库、完整轨迹：**证据覆盖检查的是 gold 原话是否真实出现在模型输入（推送 + 工具返回）里，而不是 `String.includes("D1:2")`（会把 `D1:20` 误判为命中）。每道题都在预建记忆库的全新副本上运行，`accessCount` 使用频次加权绝不会跨题污染。缺失或空回复同样计入分母。

读结果时请把漏斗连在一起看：`answerableEvidenceFullCoverage`（gold 原话有没有送到模型眼前）与 `answerableJudgeAcc`（送到了以后答没答对）能直接区分“检索没查到”和“查到了但推理错了”。
