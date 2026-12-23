# Persistence benchmark (LoCoMo-style)

**English** · [简体中文](README.zh-CN.md)

Measures cross-session recall: several short sessions run in one workspace
(the agent may keep `MEMORY.md`), then a question is asked in a new session.
A pass requires every expected keyword and none of the stale values (conflict
update).

This slice is **synthetic** (3 scenarios) and follows the LoCoMo shape
(sessions -> question -> expected answer). Official LoCoMo / LongMemEval JSON
can be converted into `manifest.json` one-for-one.

```bash
node benchmark/persistence/score.mjs --scenario fact-recall --answer "2026-12-24, Lin"
node benchmark/persistence/run.mjs --agent claude --model <id> [--scenario fact-recall]
```

## Source benchmarks to import

- LoCoMo (snap-research/locomo): long conversation QA with temporal reasoning
- LongMemEval (answer layer; retrieval is already in `benchmark/long-memory-eval.ts`)
- MemoryAgentBench, PersonaMem, Multi-Session Chat (MSC)
