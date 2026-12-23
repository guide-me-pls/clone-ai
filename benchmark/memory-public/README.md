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

## End-to-end stratified QA benchmark (`qa-benchmark.ts`, live model)

Unlike the retrieval-only runner above, `qa-benchmark.ts` measures whether the
**production Main Agent memory pipeline** (push + `recall_memory` + `read_memory`
+ `read_source_context` via `runAgentLoop`) produces correct answers end to end.

```bash
# Default answerer: deepseek-v4.1-flash (effort medium); default judge: qwen3.8-max (cross-family)
npm run bench:memory-qa -- --data /path/to/locomo10.json --out /tmp/qa-after

# Compare a baseline checkout against a modified checkout with the IDENTICAL script:
npm run bench:memory-qa -- --root /path/to/before-checkout --data /path/to/locomo10.json --out /tmp/qa-before
```

What it guarantees (and the four failure modes of earlier ad-hoc A/B scripts it prevents):

1. **Stratified, predeclared sampling (seed `20261223`, 218 questions):**
   - `dev` (`conv-47/48`, 60 questions): per conversation 8 single-hop (cat 4), 6 multi-hop (cat 1), 8 temporal (cat 2), 8 adversarial (cat 5).
   - `holdout` (the other 8 conversations never used for tuning, 158 questions): per conversation 5 single-hop, 3 multi-hop, 5 temporal, 2 open-domain (cat 3), 5 adversarial.
   - Earlier ad-hoc scripts sampled `evidence.length >= 2` so **65% of questions were cat-1 multi-hop** (vs 19.5% of full LoCoMo, where single-hop is 58%), producing artificially low scores that did not represent the product.
2. **Timezone-invariant session dates:** session headers such as `"1:56 pm on 8 May, 2023"` are parsed to **noon UTC on that calendar day** (`Date.UTC`). Parsing with `Date.parse` + `.toISOString()` shifts calendar dates back by one day in UTC+8, making every `"yesterday"` question systematically off by one day.
3. **Two answer metrics, never just substring matching:**
   - **LoCoMo official Porter-stem F1** (exact port of `task_eval/evaluation.py`, including comma-split F1 for cat 1 and reference truncation before `;` for cat 3), with cat 5 scored by official abstention keywords (`no information available` / `not mentioned`).
   - **Cross-family LLM-judge accuracy**: default judge is `my-provider/qwen/qwen3.8-max`. The runner **refuses to run if the answerer and judge belong to the same model family** (`--judge-model` must be changed) unless explicitly overridden. Every judge verdict and rationale is persisted to `judged-cases.json`. Unjudged/errored answers stay in the planned denominator (`unjudgedCount` is reported separately).
   - **cat 5 is reported separately** (`cat5AbstentionAcc`) and is **never mixed into the answerable accuracy denominator**.
4. **Verbatim evidence coverage, isolated stores, full traces:** coverage checks whether each gold turn's verbatim text actually appears in the model's input (push + tool outputs), not `String.includes("D1:2")` (which false-matches `D1:20`). Each question runs on a fresh copy of the pre-built store so `accessCount` boosts cannot leak between questions. Missing/empty answers count in the denominator.

Read the failure funnel together: `answerableEvidenceFullCoverage` (did the gold quotes reach the model?) vs `answerableJudgeAcc` (did the model use them correctly?) separates **retrieval misses** from **reasoning over correct evidence**.
