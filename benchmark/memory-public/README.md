# Public Memory Benchmark (LoCoMo Retrieval and Source Readback)

[简体中文](README.zh-CN.md) · **English**

This benchmark measures memory retrieval and source readback on the public
[LoCoMo](https://github.com/snap-research/locomo) long-term conversation dataset,
the same public benchmark used by `how-agentic` Chapter 5. It executes the real
`MdMemoryStore.recall`, writes real `evidence.recorded` Journal events, and runs
the real `read_source_context` readback tool. It makes **zero model calls** and
costs nothing to repeat.

**License note (why no dialogue text is committed):** LoCoMo is licensed under
[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) (non-commercial),
whereas Clone AI's code is MIT. This directory therefore commits **only** source
URLs, a pinned SHA-256 digest and selection indices — never upstream dialogue
text. The runner fetches or reads `locomo10.json` and refuses to score it if the
SHA-256 differs from `source.json`.

## Run

```bash
# Use an already-downloaded LoCoMo JSON file (sha256 must match source.json):
node --experimental-strip-types benchmark/memory-public/run.ts --data /path/to/locomo10.json

# Or download into ~/.cache/clone-ai/benchmarks/ (outside the repository):
node --experimental-strip-types benchmark/memory-public/run.ts --download

# Save a JSON report with full invocation metadata:
node --experimental-strip-types benchmark/memory-public/run.ts --data /path/to/locomo10.json --out /tmp/locomo-report.json
```

Also run the LongMemEval retrieval benchmark (CC-BY-4.0 dataset on HuggingFace,
downloaded separately, full 500 questions):

```bash
node --experimental-strip-types benchmark/long-memory-eval.ts \
  --data /path/to/longmemeval_s_cleaned.json --granularity session --max-results 10 --context
```

## Splits and fixed/rotating protocol

| Split | Source | Role | Selection rule |
| --- | --- | --- | --- |
| `fixed` (30 cases in `manifest.json`) | conv-47 (idx 6) and conv-48 (idx 7) | Deterministic regression pool | Predeclared round-robin strata, fixed before optimization; 15 positive / 9 negative / 6 boundary (5:3:2). |
| `rotating` (20 cases in `manifest.json`) | Next disjoint predeclared cases from conv-47/48 | Rotating weekly check | Disjoint ids, 10 positive / 6 negative / 4 boundary. |
| Dev / Holdout in `run.ts` | Dev = conv-47 + conv-48; Holdout = the other 8 conversations | Full public coverage comparison | `dev` is the two conversations also used by `how-agentic` 5-1/5-3/5-4; `holdout` is the 8 conversations never used in prompt examples or rule tuning. |

Bucket definitions:
- **positive**: answerable questions with 1 annotated evidence turn — does recall (and readback) surface all gold evidence?
- **negative**: LoCoMo category 5 adversarial look-alikes — the question swaps subject/attribute (e.g. asking what *John* adopted when *James* adopted a dog) and `evidence` points to the tempting **trap** line, not a true answer. We report `trapInTop4Rate` / `trapInTop10Rate` honestly (higher recall raises trap retrieval; this is why they are reported side by side).
- **boundary**: multi-evidence questions (≥ 2 gold turns) where partial retrieval is common and source readback is expected to close the gap.

## Metrics

- `recallAll@k` (`recallAllAt6/10/16`): share of questions whose **entire** gold `evidence` id set enters top-k — the hardest and least forgiving retrieval metric (finding 1 of 3 required facts does not count).
- `recall@k`: mean fraction of gold evidence ids in top-k.
- `readbackEvidenceAll` / `readbackEvidenceRecall`: after calling `readSourceContext({ memoryId, neighbors: 1 })` on top-4 recalled memories and merging with top-16 recall (capped at 24 dialogue ids), did all gold ids arrive? This measures the evidence that actually reaches the answering model, not just raw search rank.
- `recallLatencyMs`: local store recall wall time (no model network time).

## Known limits (do not overclaim)

- `run.ts` ingests one conversation turn per memory row (raw `summary` = turn text capped at 280 chars), so it measures retrieval + readback over a faithful history, **not** model-mined long-term memory quality. Live-model mining is evaluated separately.
- LoCoMo dialogues are constructed two-speaker histories; numbers here do not establish performance on every owner's personal file/task history.
