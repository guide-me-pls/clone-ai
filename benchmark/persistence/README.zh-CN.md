# 持久记忆评测（LoCoMo 风格）

[English](README.md) · **简体中文**

测跨会话回忆：在同一工作区依次运行多个短会话（可以把笔记写进 `MEMORY.md`），
然后在新会话里提问。必须包含全部期望关键词且不出现过期值（冲突更新场景）。

当前切片是**合成样例**（3 个场景），沿用 LoCoMo 的形状（会话 → 问题 → 期望答案）。
官方 LoCoMo / LongMemEval 的 JSON 可一对一转换进 `manifest.json`。

```bash
node benchmark/persistence/score.mjs --scenario fact-recall --answer "2026-12-24, Lin"
node benchmark/persistence/run.mjs --agent claude --model <id> [--scenario fact-recall]
```

## 可导入的来源

- LoCoMo（snap-research/locomo）
- LongMemEval 的答案层（检索版已在 `benchmark/long-memory-eval.ts`）
- MemoryAgentBench、PersonaMem、Multi-Session Chat（MSC）
