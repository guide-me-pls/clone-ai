# 持久记忆评测（LoCoMo 风格）

[English](README.md) · **简体中文**

测跨会话回忆：在同一工作区依次运行多个短会话（可以把笔记写进 `MEMORY.md`），
然后在新会话里提问。通过要求包含全部期望关键词、每个必需的同义词组、不出现过期或
捏造值，并在题目要求时满足时间顺序。报告附加 95% Wilson 区间、分维度检查与重复一致性。

`manifest.json` 是 20 个场景的精选开发切片，覆盖回忆、更新与冲突消解、时间推理、
跨会话关联、否定约束、弃权与常设安全策略。每个场景都是确定性的；会话文本为合成内容，
不含隐私数据。

```bash
node benchmark/persistence/score.mjs --scenario fact-recall --answer "2026-12-24, Lin"
node benchmark/persistence/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/persistence/run.mjs --agent claude --model <id> --effort high --repeat 2
```

## 可选上游切片

LoCoMo（`snap-research/locomo`）使用 CC BY-NC 4.0，因此不把对话提交进仓库。
`import-locomo.mjs` 会把本地 `locomo10.json` 转成同一种 manifest 形状（四会话 prompt、
确定性关键词检查、对抗题转弃权检查）：

```bash
node benchmark/persistence/import-locomo.mjs --data locomo10.json --out .clone-ai/benchmark/persistence/locomo-slice.json
node benchmark/persistence/run.mjs --manifest .clone-ai/benchmark/persistence/locomo-slice.json --agent clone-ai --model <id>
```

其他可用来源：LongMemEval 的答案层（检索版已在 `benchmark/long-memory-eval.ts`）、
MemoryAgentBench、PersonaMem 与 Multi-Session Chat。
