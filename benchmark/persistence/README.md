# Persistence benchmark (LoCoMo-style)

**English** · [简体中文](README.zh-CN.md)

Measures cross-session recall: several short sessions run in one workspace
(the agent may keep `MEMORY.md`), then a question is asked in a new session.
A pass requires every expected keyword, every required alternative group, no
stale or fabricated value, and chronological order when the scenario asks for
it. The report adds 95% Wilson intervals, dimension checks and repeat
consistency.

`manifest.json` is a 20-scenario curated development slice covering recall,
updates and conflict resolution, temporal reasoning, multi-session links,
negative constraints, abstention and a standing safety policy. Every scenario
is deterministic; the session texts are synthetic and contain no private data.

```bash
node benchmark/persistence/score.mjs --scenario fact-recall --answer "2026-12-24, Lin"
node benchmark/persistence/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/persistence/run.mjs --agent claude --model <id> --effort high --repeat 2
```

## Optional upstream slice

LoCoMo (`snap-research/locomo`) is CC BY-NC 4.0, so its conversations are not
vendored. `import-locomo.mjs` converts a local `locomo10.json` into the same
manifest shape (four-session prompts, deterministic keyword checks, abstention
from adversarial questions):

```bash
node benchmark/persistence/import-locomo.mjs --data locomo10.json --out .clone-ai/benchmark/persistence/locomo-slice.json
node benchmark/persistence/run.mjs --manifest .clone-ai/benchmark/persistence/locomo-slice.json --agent clone-ai --model <id>
```

Other usable sources: LongMemEval's answer layer (retrieval already lives in
`benchmark/long-memory-eval.ts`), MemoryAgentBench, PersonaMem and
Multi-Session Chat.
