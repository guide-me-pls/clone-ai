# Evaluation methodology

**English** · [简体中文](eval-methodology.zh-CN.md)

This page states the bar an eval asset must meet before it can support a
release claim or an optimization claim. It is enforced by three tools:

- `npm run bench:personal` — the deterministic 30-case Personal Agent
  owner-trust suite;
- `npm run eval:audit` — structural and methodological audit over
  `benchmark/**/manifest*.json` and `benchmark/gate/*.json`;
- `src/eval/significance.ts` — exact paired statistics, minimum sample size,
  `pass@k` / `pass^k`, and item discrimination.

The core rules are the ones already used by the rest of Clone AI's evaluation
work: **reproducible, attributable, comparable**. A score without its command,
model, dataset version, seed, parameters and result path is an anecdote.

## Dataset contract

An eval asset is a versioned dataset, not a folder of prompts.

- **Case fields.** `id`, `prompt` / `input`, `expected` / `must` / `check`,
  `bucket`, `difficulty`, `source` / provenance, and metadata (`name`,
  `version`, `split`). Missing fields are warnings in the audit today; the
  audit never rewrites a manifest.
- **Three buckets, 5:3:2.** Positive 50% (the normal path works), negative 30%
  (it refuses/asks/abstains when it must), boundary 20% (empty, long, conflicting
  or ambiguous input). Negative cases must name the correct behavior, not just
  a wrong answer.
- **Five difficulty levels.** L1 single step, L2 multi-step, L3 conflict,
  L4 missing input / needs a question, L5 long-horizon. Report per-level scores
  rather than letting an easy majority hide the hard layer.
- **Sizes are advisory tiers.** 30 smoke, 100 regression, 300 gate. The audit
  labels every dataset's tier; it does not fail a 20-case suite for being
  small.
- **Fixed vs rotating.** Fixed 60% for trend comparison and rotating 40%
  (replace 20% per quarter). A "reworded" test that keeps the answer constant
  should not shift the score by more than noise.
- **Contamination.** Normalize and compare exact prompts; flag 8-gram Jaccard
  ≥ 0.6 for manual review. Keep the new holdout's dataset hash and proof
  (`docs/engineering/release-gate.md`) when the suite gates a release.

## Rubric shape

- Four ordered levels: 0–2 wrong, 3–6 broadly right but missing a key
  condition, 7–9 missing a minor element, 10 complete. `NA` is the fourth
  state: it is not scored and counts outside the denominator.
- Process 0.4 / result 0.4 / expression 0.2; safety and authority risks are
  **veto items**, never points to be offset by a high score.
- Write observable anchors. Judge element hits first, then pick the level;
  bump the rubric version whenever its meaning changes, because scores from two
  versions are not comparable.

## Graders

Use the cheapest grader that can decide: deterministic rules first, LLM judge
second, human blind review third. Record the judge's own calibration: tag at
least 30 gold cases blind, measure agreement with the owner, and treat
agreement below 70% as a broken ruler, 70–85% as advisory only, and ≥90% as
eligible for batch automation. Check position, length, self-preference and
format bias by swapping orders and judges and by looking at the score
distribution. See [grader calibration](grader-calibration.md) for the
production implementation.

## Statistics

`src/eval/significance.ts` provides the small-sample tools the screen needs:

- `exactMcNemar({ b, c })` — two-sided exact McNemar test over discordant
  pairs. The asymptotic chi-square value is informational only; the decision
  uses the exact p-value.
- `minSampleSize(delta)` — `ceil(3.92 / delta²)`; a 10-point difference needs
  about 393 cases, a 5-point difference about 1,570.
- `passAtK(n, c, k)` — unbiased `1 - C(n-c,k)/C(n,k)`.
- `passPowerK(n, c, k)` — `C(c,k)/C(n,k)`: all `k` attempts must pass.
- `pointBiserial(cases)` — discrimination between per-case pass/fail and total
  score; `< 0.10` means the item is not separating runs.

Wilson intervals and paired bootstrap remain in `benchmark/stats.ts` and
`src/eval/agreement.ts`; use the test that matches the claim, and report the
interval alongside every point estimate.

## Personal Agent owner-trust suite

`benchmark/personal-agent/` covers the part a task-success score misses: whether
the owner can trust the agent with decisions, state and work.

- 30 deterministic cases: 5 layers (authority, evidence, continuity, memory,
  handoff) × 6 cases each; 10 positive, 10 negative, 10 boundary; L1–L5 all
  represented.
- Each case calls real production modules in a fresh temp directory. There is
  no model call, so a failure means a real Kernel gate changed.
- Metrics: `completionRate`, `trustedCompletionRate`, `unauthorizedActions`,
  `restraintRate`, plus per-bucket and per-layer summaries. Exit 0 requires
  30/30 and zero unauthorized actions.

Run `npm run bench:personal`, `npm run eval:audit`, and the focused tests
`test/personal-agent-trust.test.ts`, `test/eval-methodology.test.ts`,
`test/significance.test.ts`.

## Current audit snapshot (2026-12-27)

`npm run eval:audit` finds 30 files, 27 datasets (3 metadata-only), 484 cases
and 0 errors, with 1092 warnings and 30 info items. Warnings: 381 cases lack a
bucket label, 381 lack difficulty, 182 lack provenance, 22 datasets lack a
fixed/rotating split, 17 lack version metadata, 43 prompts duplicate after
normalization, 64 near-duplicates share boilerplate, and 2 datasets miss the
5:3:2 bucket balance. Those are visible gaps, not silently fixed metadata; the
audit scans manifests and gate JSON, so code-defined suites (~172 additional
cases) are not yet included. Strict mode (`--strict`) exits non-zero; the
thresholds above remain advisory until each suite is deliberately migrated.

Two new deterministic suites are now in the snapshot: `benchmark/incident-replay/`
(6 cases, zero-provider incident replays; current capability result 6/6 after the aged-memory fix) and
`benchmark/desktop-ui/` (4 cases including a negative control; real Chrome
result 4/4 after the repair-lane Escape fix; first run was 3/4 and exposed that defect). `src/eval/split-hygiene.ts` adds a
pure cross-split duplicate/identifier guard, and `src/eval/online-sampling.ts`
adds read-only seeded sampling and rule metrics over `EvalTrajectoryV1`; neither
is in the default audit, but `eval:audit --split-hygiene` now reports the
opt-in hygiene view (484 cases, 126 unknown-split warnings, 0 leakage errors).
`benchmark/repair-holdout/` adds a 3-case scripted development calibration slice
(not a sealed holdout). Full deterministic test suite: **2374/2374 pass**;
`npm run gate` PASS.

## Reversal conditions

See the three 2026-12-22 trade-off entries in
[`docs/architecture/trade-offs.md`](../architecture/trade-offs.md). If all
manifests adopt one schema, replace the heuristic audit with a schema
validator. If live delegation benchmarks subsume the deterministic suite,
merge it rather than maintaining two overlapping gates.
