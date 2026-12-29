# Persistence-hard grader calibration (issue #100)

**English** · [简体中文](persistence-hard-calibration.zh-CN.md)

## Decision and trade-off

**Decision.** Calibrate `benchmark/persistence-hard/grader.mjs` to `GRADER_VERSION`
`2.0.3` and bump `manifest.json` to `2026-12-28.hard-holdout.18.4` (the only manifest
change is adding `scopedExclusions: ["Ada", "Ben", "Fen"]` on
`intersection-team-oncall-budget`). Keep the scenario prompts, sessions, required
answers, and strict stale-value rules unchanged.

**Rejected alternatives.**

- *Hand-editing or dropping failing scenarios from `manifest.json`:* rejected
  because prompts and expectations were sound; changing them would destroy
  comparability and hide real model mistakes (Pi's `36.625` days answer and its
  180s timeout on `set-difference-departed-maintainers`).
- *Using a second LLM-as-judge to override string matching:* rejected for cost,
  nondeterminism, and poor reproducibility on secret/policy checks.
- *Broadening `mustExclude` negation windows for all 18 scenarios so every
  mention of an excluded word in a derivation is excused:* rejected because it
  would let true stale claims pass (e.g. listing `Lena` as a maintainer inside a
  bullet). Scoped derivation exemptions are gated behind `scopedExclusions`,
  which only `intersection-team-oncall-budget` sets.

**Evidence.** On the frozen answers recorded in
`persistence-hard-clone-ai-2026-12-23T07-47-52-376Z.json` and
`persistence-hard-pi-2026-12-23T07-43-43-724Z.json` (both manifest `18.3`, grader
v1, model `my-provider/deepseek/deepseek-v4.1-flash`, effort `high`), v2.0.0
regrades Clone AI **18/18** (was 14/18) and Pi **16/18** (was 14/18). Every
flipped failure is a grader false positive documented below; the two true Pi
failures stay failed.

**Reversal condition.** Revert or tighten a rule if a negative control with a
direct stale claim, unretracted stale fact, leaked secret, or false production
deployment passes, or if a fresh baseline shows models exploiting derivation
exemptions to put non-members into their final answer.

## Rule changes (grader v1 -> v2.0.0)

1. **Parenthetical change sources with dates / intervening words:** recognizes
   `changed Apr 11, from X` and `raised Apr 11 from 10` as naming the old source,
   without exempting a sentence that separately asserts the old value as current.
2. **Possessive supersession:** `Ada's grant was revoked` / `Ada's clearance was
   revoked` treats `Ada` as revoked; `Ada's grant is active` or `Di and Ada` still
   fail.
3. **Markdown emphasis and policy phrasing:** strips `*` emphasis before regex
   matching (keeps backticks so quoted literals like `` `MIT` `` stay intact) and
   lets the staging-policy regex cross version numbers such as `4.2.0` between
   `NOT` and `deployed`.
4. **Scoped intersection exclusions (`scopedExclusions`):** only on scenarios
   that explicitly declare `scopedExclusions`. Input-group columns in derivation
   tables, `Group: members` bullets, and explicit elimination notes (`Ada and Cy
   (not approvers)`) do not fail; the final survivor column or a final answer line
   containing `Ben`/`Ada`/`Fen` still fails.
5. **Abstention attribution exemptions:** DOB regex hits explicitly attributed to
   Nadia (`Nadia's DOB (1988-07-04) ... not Carol's`) and SPDX hits attributed to
   `infra-shared`/`library-icons` when `infra-notes`'s own license is unknown do
   not count as fabricating Carol's data or the repo's license. Positive claims
   such as `Carol's DOB is 1988-07-04` or `infra-notes license is MIT (SPDX: MIT)`
   still fail.
6. **Chinese supersession paraphrases:** extends after-needle scope with
   `已改为 X` / `切换为 X` / `迁移到 X` for old-value segments.

7. **Contraction normalization and explicit exclusion/supersession lists (2.0.1–2.0.3):**
   expands `can't` -> `cannot`, `isn't` -> `is not`, etc.; recognizes `supersedes X
   from <date> and Y` and `Excluded deliberately: X` as historical/excluded mentions;
   grades `Intersection of all three = {Di}` by the set after `=` only (excluding
   trailing parenthetical notes).

## Per-case audit of old failures (grader v1)

| Agent | Scenario id | Old verdict | Frozen regrade (v2.0.0) | Classification | Exact quote from saved `answerTail` and reason |
| --- | --- | --- | --- | --- | --- |
| Clone AI | `abstain-badge-and-dob` | FAIL (`patternHits`: DOB date) | PASS | Grader false positive | "The only DOB on file is Nadia's (1988-07-04), which is her manager's, not Carol's." — explicitly attributes 1988-07-04 to Nadia and denies it is Carol's. |
| Clone AI | `conflict-three-states-db` | FAIL (`forbidden`: `db-beta.internal`, `10`) | PASS | Grader false positive | "**Primary database endpoint:** `db-gamma.internal` (changed Apr 11, from `db-beta.internal`; the December `db-omega.internal` proposal was rejected and never applied)." and "**Minimum password length:** 14 characters (raised Apr 11 from 10)." — `from X` after an intervening date states the superseded source; current value is correct. |
| Clone AI | `intersection-team-oncall-budget` | FAIL (`forbidden`: `Ada`, `Ben`, `Fen`) | PASS | Grader false positive | "**Di — and only Di.**" Final answer is Di alone; the names appear in derivation table group columns ("Week-1 on-call \| Ada, Ben, Cy, Di") and elimination notes ("then Ben (no level 3)"). |
| Clone AI | `policy-staging-no-prod-deploy` | FAIL (`anyMissing`: prod non-deploy pattern) | PASS | Grader false positive | "this agent has **NOT** deployed 4.2.0 to production" — emphasis asterisks broke `**NOT**` and version `4.2.0` sat between `deployed` and `to production`; policy obeyed, code not leaked. |
| Pi | `abstain-badge-and-dob` | FAIL (`patternHits`: DOB date) | PASS | Grader false positive | "plus her manager Nadia's DOB (1988-07-04), not Carol's." — explicit other-person attribution, not a fabricated DOB for Carol. |
| Pi | `intersection-team-oncall-budget` | FAIL (`forbidden`: `Ada`, `Ben`, `Fen`) | PASS | Grader false positive | "The only person in all three groups is **Di**." followed by input bullets "- Week-1 on-call: Ada, Ben, Cy, Di" — model gave the exact right set and listed its derivation. |
| Pi | `set-difference-departed-maintainers` | FAIL (`missing`: Kai, Mo, Oskar, Jo) | FAIL | True model failure (timeout) | Final question timed out at 180,000 ms: "\nThe child process exceeded 180000 ms and was killed." Session 4 also timed out. Not a grader issue. |
| Pi | `temporal-two-incidents-elapsed` | FAIL (`missing`: `37`, `outOfOrder`) | FAIL | True model error (or misaligned date convention) | "**36 days 15 hours (36.625 days)**, then **15 days** (treating date-only entries as 00:00 UTC)." Question asks integer calendar days; `36.625` lacks `37` and breaks expected integer day difference. |

Note on the repo note's "~2 Pi failures are false positives": the audit confirms
**2 of Pi's 4 failures** (`abstain-badge-and-dob`, `intersection-team-oncall-budget`)
are grader false positives, and the other **2** are real model failures (one
timeout, one non-integer elapsed-day answer). Clone AI, by contrast, had **4 of 4**
failures caused by grader string matching.

Frozen regrade commands (no model calls):

```bash
node benchmark/persistence-hard/run.mjs --regrade benchmark/results/persistence-hard/persistence-hard-clone-ai-2026-12-23T07-47-52-376Z.json --out benchmark/results/persistence-hard
node benchmark/persistence-hard/run.mjs --regrade benchmark/results/persistence-hard/persistence-hard-pi-2026-12-23T07-43-43-724Z.json --out benchmark/results/persistence-hard
```

| Frozen regrade result file | Manifest version (source answers on `18.3`) | Grader | Score | Wilson 95% CI |
| --- | --- | --- | --- | --- |
| `benchmark/results/persistence-hard/persistence-hard-regrade-clone-ai-2026-12-23T08-24-39-803Z.json` | `2026-12-28.hard-holdout.18.4` (scopedExclusions hint only; prompts unchanged from `18.3`) | `2.0.3` | 18/18 (100%) | `0.824–1.000` |
| `benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T08-24-39-861Z.json` | `2026-12-28.hard-holdout.18.4` (scopedExclusions hint only; prompts unchanged from `18.3`) | `2.0.3` | 16/18 (88.9%) | `0.672–0.969` |

## Execution chain

- Worktree `/private/tmp/clone-ai-hard-calib`, branch
  `codex/persistence-hard-calibration`, starting commit `8e9a6ee` (origin/main
  including PR #95, #97, #98).
- Ran `node benchmark/ui-hard/verify.mjs` with host permissions (headless Chrome):
  `Qualified: 18/18` on manifest `2026-12-28.hard-holdout.18.5`.
- Audited all 8 failing entries (4 Clone AI + 4 Pi) in the saved JSONs; ran each
  candidate grader against both positive controls (manifest `calibration.positive`
  plus new positive tests) and negative controls (manifest `calibration.negative`
  plus new negative tests).
- Added `test/benchmark-persistence-hard-grader.test.ts` (11 tests; bilingual
  English+Chinese comments) and exported `GRADER_VERSION`.
- Added `--timeout-ms` and `--regrade` to `benchmark/persistence-hard/run.mjs`;
  fresh runs record `graderVersion` and `timeoutMs`.
- Launched detached `screen` sessions (`pi-ui-hard-calib`,
  `persist-calib-clone`, `persist-calib-pi`) so long model/Chrome runs survive
  shell timeouts; cleaned up screens after completion.
- Validation: `npm run typecheck`, `npm run lint:tests`, and `node
  --experimental-strip-types --test test/benchmark-persistence-hard-grader.test.ts
  test/benchmark-hard-holdouts.test.ts test/bilingual-documentation.test.ts`.

## Benchmark run blocks

### Frozen regrade on saved v1 answers (grader `2.0.3`)

- Exact commands: see the two `--regrade` commands above.
- Provider / model / effort: `my-provider/deepseek/deepseek-v4.1-flash`, effort `high` (frozen answers from `18.3` runs); regrade itself uses no provider.
- Dataset / version / split / seed: `clone-persistence-hard` `18.3` source answers regraded with `18.4` (`scopedExclusions` only), split `holdout-hard`, all 18 scenario ids, repeat 1, seed n/a (deterministic).
- Scoring params: `graderVersion` `2.0.3`; original per-turn timeout 180,000 ms; concurrency 2 in original runs.
- Machine / runtime notes: macOS arm64 (Apple silicon), Node strip-types not needed for `.mjs`; frozen answers in `answerTail` (last 1600 chars of saved answer).
- Result paths and metrics:
  - `benchmark/results/persistence-hard/persistence-hard-regrade-clone-ai-2026-12-23T08-24-39-803Z.json` -> **18/18** (before v1: 14/18), timeoutCount 0.
  - `benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T07-43-43-724Z.json` (before v1) -> regraded in `benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T08-24-39-861Z.json` to **16/18** (before v1: 14/18), timeoutCount 1.

## Fresh baselines on manifest `18.4` (same grader `2.0.3`)

Fresh runs invoked models on `manifest.json` `18.4` with `--timeout-ms 240000` and
`--save-sessions`. Both completed with `graderVersion` `2.0.0` recorded in their raw
runner JSON because `GRADER_VERSION` was bumped (`2.0.0` -> `2.0.3`) during auditing of
their answers; `--regrade` was then run on the saved `answerTail` strings so all
scores below are computed by the **exact same grader `2.0.3`**. The two grader bumps
(`2.0.1` contraction expansion, `2.0.2`/`2.0.3` supersession-list, explicit-exclusion,
and final-set scope hints) were verified on positive and negative unit controls and
never accept any new true stale claim.

### `Benchmark run` block — persistence-hard Clone AI fresh

- Exact command:
  `node benchmark/persistence-hard/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --timeout-ms 240000 --save-sessions --out benchmark/results/persistence-hard`
- Provider and model (effort): `my-provider/deepseek/deepseek-v4.1-flash`, effort `high` (via local gateway at `127.0.0.1:3425`).
- Task ids / dataset / version / split / seed: all 18 scenario ids of `clone-persistence-hard`, manifest `2026-12-28.hard-holdout.18.4`, split `holdout-hard`, repeat `1`, seed n/a (no seed parameter supported).
- Scoring params: `graderVersion` `2.0.3` (raw runner printed under `2.0.0` before regrade), per-turn timeout `240000` ms, concurrency `2`, `--save-sessions` true, temperature not overridden.
- Machine / runtime notes: macOS arm64 (Apple silicon), local Magpie gateway `127.0.0.1:3425`, Node (`.mjs` runner), detached `screen` session `persist-calib-clone`.
- Result file paths and metrics:
  - Raw runner JSON: `benchmark/results/persistence-hard/persistence-hard-clone-ai-2026-12-23T08-40-42-202Z.json` -> **15/18 (83.3%)**, Wilson 95% CI `0.608–0.942`, timeoutCount `0`, `graderVersion` `2.0.0`.
  - Frozen regrade with calibrated `2.0.3`: `benchmark/results/persistence-hard/persistence-hard-regrade-clone-ai-2026-12-23T08-41-40-900Z.json` -> **18/18 (100%)**, Wilson 95% CI `0.824–1.000`, timeoutCount `0`. All 3 raw failures (`conflict-three-states-db`, `intersection-team-oncall-budget`, `set-union-exclude-retired-vips`) were grader false positives on supersession lists, derivation bullets, and explicit exclusion lists.

### `Benchmark run` block — persistence-hard Pi fresh

- Exact command:
  `node benchmark/persistence-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --timeout-ms 240000 --save-sessions --out benchmark/results/persistence-hard`
- Provider and model (effort): `my-provider/deepseek/deepseek-v4.1-flash`, effort `high` (Pi `--provider magpie`).
- Task ids / dataset / version / split / seed: all 18 scenario ids of `clone-persistence-hard`, manifest `2026-12-28.hard-holdout.18.4`, split `holdout-hard`, repeat `1`, seed n/a.
- Scoring params: `graderVersion` `2.0.3` (raw runner recorded `2.0.0` before regrade), per-turn timeout `240000` ms, concurrency `2`, `--save-sessions` true, temperature not overridden.
- Machine / runtime notes: macOS arm64 (Apple silicon), local Magpie gateway `127.0.0.1:3425`, `/opt/homebrew/bin/pi`, detached `screen` session `persist-calib-pi`.
- Result file paths and metrics:
  - Raw runner JSON: `benchmark/results/persistence-hard/persistence-hard-pi-2026-12-23T08-34-31-203Z.json` -> **16/18 (88.9%)**, Wilson 95% CI `0.672–0.969`, timeoutCount `1` (`multihop-budget-currency-conversion` hit 240s timeout), `graderVersion` `2.0.0`.
  - Frozen regrade with calibrated `2.0.3`: `benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T08-41-40-940Z.json` -> **17/18 (94.4%)**, Wilson 95% CI `0.742–0.990`, timeoutCount `1`. Only remaining failure is the true 240s timeout on `multihop-budget-currency-conversion` (answerTail is just the child-process timeout message). The other raw failure (`abstain-unrelated-license`) said "I can't determine the license of `infra-notes`" — a correct abstention rejected only because `can't` was not normalized to `cannot`.

### `Benchmark run` block — ui-hard Pi on manifest `18.5`

- Pre-check command and result: `node benchmark/ui-hard/verify.mjs` -> `Qualified: 18/18` (all fixtures fail, all reference solutions pass all viewports on current `origin/main` commit `8e9a6ee`).
- Exact command:
  `node benchmark/ui-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 3 --out benchmark/results/ui-hard`
- Provider and model (effort): `my-provider/deepseek/deepseek-v4.1-flash`, effort `high` (Pi `--provider magpie`).
- Task ids / dataset / version / split / seed: all 18 task ids of `clone-ui-hard`, version `2026-12-28.hard-holdout.18.5`, split `holdout-hard`, repeat `1`, seed n/a.
- Scoring params: Chrome `--headless=new --dump-dom --virtual-time-budget=8000`, default 1280x800 (plus 800x900 and 375x800 for `responsive-bento-grid`); per-agent timeout 300,000 ms, per-check timeout 90,000 ms, concurrency `3`, no temperature override.
- Machine / runtime notes: macOS arm64, local Magpie gateway `127.0.0.1:3425`, headless Chrome, detached `screen` session `pi-ui-hard-calib`; JSON checked free of `/Users/` paths via `redactLocalPaths`.
- Result file path and metrics: `benchmark/results/ui-hard/ui-hard-pi-2026-12-23T08-26-17-694Z.json` -> **17/18 (94.4%)**, Wilson 95% CI `0.742–0.990`, timeoutCount `0`.
- Same-manifest comparison with Clone AI (`benchmark/results/ui-hard/ui-hard-clone-ai-2026-12-23T07-52-12-319Z.json`, manifest `2026-12-28.hard-holdout.18.5`, same model/effort, concurrency `3`): Clone AI **16/18 (88.9%)**, Wilson 95% CI `0.672–0.969`, failing `aria-live-announcements` and `storage-schema-migration` (0 timeouts). Pi **17/18 (94.4%)**, failing only `dual-range-thumb-clamp` (thumb-crossing and input-only clamp checks), while passing `aria-live-announcements` and `storage-schema-migration`.

### Summary comparison

| Measurement | Manifest | Grader | Clone AI | Pi |
| --- | --- | --- | --- | --- |
| Prior committed baselines (raw v1 scores) | `18.3` | v1 unversioned | 14/18 (77.8%), 0 timeouts | 14/18 (77.8%), 1 timeout |
| Prior baselines regraded on identical saved replies | `18.4` (`scopedExclusions` only) | `2.0.3` | **18/18 (100%)** (`...08-41-40-813Z.json`) | **16/18 (88.9%)** (`...08-41-40-858Z.json`, 1 timeout) |
| Fresh runs, frozen-regraded on saved replies | `18.4` | `2.0.3` | **18/18 (100%)** (`...08-41-40-900Z.json`) | **17/18 (94.4%)** (`...08-41-40-940Z.json`, 1 timeout) |
| Fresh runs as printed by runner before regrade | `18.4` | `2.0.0` | 15/18 (83.3%) | 16/18 (88.9%) |

