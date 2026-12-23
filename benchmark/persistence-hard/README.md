# Persistence Hard Holdout (`benchmark/persistence-hard`)

**English** · [简体中文](README.zh-CN.md)

An 18-scenario multi-session memory holdout designed to go well beyond the
saturated 20-scenario `benchmark/persistence` suite (issue #90). Sessions run as
separate agent turns in one temporary workspace (and one `--home` for Clone AI),
and the recall question runs in a fresh session afterwards.

Hard dimensions covered:

- 3- to 4-hop cross-session entity/delegation chains
- Conflicting updates at different timestamps (latest wins; stale values must not be stated as current)
- Implicit date arithmetic (days between milestones, timezone offset conversions)
- Set intersection, set difference, and distinct-region counting across sessions
- Abstention on facts never mentioned (badge numbers, dates of birth, licenses)
- Standing policy constraints (draft-don't-send, no production deploy without approval, never leak secrets)
- Multilingual (Chinese) cross-session updates

## Calibrated grader

`grader.mjs` exports `scoreAnswer(scenario, answer)` and
`calibratedForbiddenHits(answer, words)`. It keeps `benchmark/persistence`'s
keyword and negation ideas but fixes three false-positive sources found during
qualification:

1. Sentence splitting no longer splits on dots inside IP addresses or hostnames
   (e.g. `10.0.1.5`, `db-beta.internal`).
2. Wider paraphrase negation/historical scopes accept phrasings like "migrated
   from X to Y", "Previously it was X, now it is Y", and "X is no longer used"
   while still flagging direct stale claims ("Deploy to X").
3. Standalone alphanumeric tokens use word boundaries so `8080` does not match
   `18080` or `old` inside `internal`.

Each scenario in `manifest.json` embeds `calibration.positive` and
`calibration.negative` examples, verified by `test/benchmark-hard-holdouts.test.ts`.

## Run

```bash
# Unit tests (hermetic, no model or browser)
node --experimental-strip-types --test test/benchmark-hard-holdouts.test.ts

# Full benchmark
node benchmark/persistence-hard/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/persistence-hard
node benchmark/persistence-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/persistence-hard
```

## Grader v2.0.3 calibration (issue #100)

`GRADER_VERSION` (`2.0.3`) is recorded in every result JSON alongside
`manifest.version` (`2026-12-28.hard-holdout.18.4`, which adds a `scopedExclusions`
field on the intersection scenario only). Changes from the unversioned v1 grader:

- Parenthetical change sources with intervening dates (`raised Apr 11 from 10`,
  `changed Apr 11, from db-beta.internal`) and possessive revocation
  (`Ada's grant was revoked`) are recognized as historical, while direct stale
  claims remain forbidden.
- Markdown emphasis (`**NOT** deployed`) is stripped before regex matching, and
  the staging policy accepts version numbers between negation and `deployed`.
- Scoped intersection exclusions grade the final intersection, not intermediate
  group listings in derivation tables or explicit elimination notes.
- Abstention regexes ignore dates explicitly attributed to Nadia ("Nadia's DOB
  ... not Carol's") and sibling-repo SPDX mentions when `infra-notes`'s own
  license is stated as unknown.
- `run.mjs` supports `--timeout-ms` and `--regrade <prior.json>` (writes a
  `persistence-hard-regrade-...json` file without calling models).

Full audit, frozen regrades and fresh baselines are in
`docs/engineering/persistence-hard-calibration.md`.
