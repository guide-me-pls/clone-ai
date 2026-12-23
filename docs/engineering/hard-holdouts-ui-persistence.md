# Hard Holdout Tiers for UI and Persistence (Issue #90)

**English** · [简体中文](hard-holdouts-ui-persistence.zh-CN.md)

Related issues: #90 (hard UI and persistence holdout expansion) and #35 (UI
benchmark saturation and contamination control). Both existing suites —
`benchmark/ui` (20 tasks) and `benchmark/persistence` (20 scenarios) — were
saturated on `my-provider/deepseek/deepseek-v4.1-flash` at effort `high`
(19/20 UI and 20/20 persistence). The new tiers live in separate directories,
`benchmark/ui-hard/` and `benchmark/persistence-hard/`, so existing runners,
manifests, and baselines are unchanged.

## Trade-offs (decision, alternatives, evidence, reversal)

### Decision

1. Ship two separate hard holdout tiers with 18 items each (`split: "holdout-hard"`,
   disjoint ids from development suites).
2. Keep deterministic grading (headless Chrome `--dump-dom` for UI; keyword,
   negation-scope, and regex checks for persistence). No LLM judge is used.
3. Qualify UI tasks model-free: every starter fixture must fail checks and every
   reference solution must pass all of its viewport checks (`verify.mjs` 18/18).
4. Calibrate the persistence grader with embedded positive and negative exemplars
   on every scenario, verified by hermetic unit tests
   (`test/benchmark-hard-holdouts.test.ts`).

### Alternatives rejected

- **Overwriting `benchmark/ui` or `benchmark/persistence` manifests**: rejected
  because it would mix development tuning with holdout measurement and break
  comparability with prior recorded runs.
- **Using an LLM-as-judge**: rejected because it adds nondeterminism, extra
  gateway load, and grader drift.
- **Reusing upstream `forbiddenHits` unchanged for `persistence-hard`**:
  rejected after empirical probes showed false positives on correct phrasings
  (`"We migrated from eu-west-1 to ap-southeast-2."` flags `eu-west-1`;
  `"Previously it was 8080, now it is 8443."` flags `8080`) and segment-splitting
  failures on dotted tokens (`10.0.1.5`, `db-beta.internal`).
- **Prompts that trigger Clone AI's background source work-order router
  (`proposeSourceDelivery`)**: rejected after observing 0.2s exits returning
  `"已提交源码修改任务（...）"` without building `index.html`. Those failures measure
  routing classification, not UI building ability. Prompts state inline
  `<script>`/`<style>` in `index.html` and avoid `EDIT_VERB` + `.js` path
  co-occurrence. Verified: `isSourceEditRequest(prompt)` is `false` for 18/18.

### Evidence

- Issue #90 and #35 document saturation of the existing suites and prior grader
  corrections that inflated scores.
- Direct probe of `forbiddenHits` on correct answers produced false positives
  (`migrated from ... to ...`, `Previously it was ...`, and dotted hostnames).
- First-pass runs showed Pi persistence failing on conflicts/abstention and
  `ui-hard` Pi failing `responsive-bento-grid` and timing out on `xss-sanitizer`.

### Reversal conditions

- Retire or replace either tier when a model/runtime consistently passes above
  90% across two independent repeats on the unmodified manifest.
- Tighten the persistence negation window if audits find a direct stale claim
  accepted because it sits next to negation keywords (e.g. `"Use X, not Y"` where
  X is stale and Y is current).
- Fix any Chrome check that flakes on a qualified reference rather than tuning
  checks to pass a specific model.

## Execution chain

- Tools: Node.js 26 (`--experimental-strip-types`), headless Google Chrome
  (`--headless=new --dump-dom`), Magpie gateway `http://127.0.0.1:3425`, detached
  `screen` sessions so wall-clock `Date.now()` timers keep running between polls.
- Models and agents: `my-provider/deepseek/deepseek-v4.1-flash`, effort `high`,
  compared on Clone AI and Pi (same model and effort).
- Design and references: 18 UI tasks covering keyboard roving lists, nested
  focus traps, async races, combobox ARIA, CSS Grid breakpoints, XSS
  sanitization, HTML5 drag-and-drop, virtualized lists, storage migration,
  undo/redo, conditional wizards, scroll spy, context menus, shortcut scopes,
  ARIA live regions, optimistic rollback, tri-state trees, and dual ranges.
- Reference qualification: initial run 13/18; fixed checker/reference defects
  (lowercase SVG/MathML `tagName`, `DataTransfer` construction, `px` track
  parsing, roving focus cursor sync, tablet grid spec). After hardening checks
  with explicit prompt contracts and removing work-order-triggering phrasing,
  `verify.mjs` reached 18/18.
- Persistence calibration: 18 scenarios across multihop, conflict, temporal
  arithmetic, set logic, abstention, policy, and Chinese cross-session updates.
  Each scenario has 5–6 sessions including adversarial distractors (sibling
  services, revoked grants, decoy regions/dates, expired tokens). Fixed grader
  false positives (`old` matching inside `internal`, dot splitting hostnames,
  DOB regex matching join dates, missing abstention synonyms like `"not recorded"`).
- Execution chain pros/cons and environment failures:
  - Local machine shared the gateway with other parallel agent benchmarks,
    causing queueing delays and occasional 180s per-session timeouts. Reduced
    concurrency to 2 per suite and chained UI then persistence per agent.
  - Early iteration results (v1/v2) were moved to `/tmp/old-hard-results` and
    excluded from committed result files. Only manifest version
    `2026-12-28.hard-holdout.18.3` results are committed.
  - What worked: model-free qualification first, calibration exemplars in
    manifest, `screen` for timing fidelity, router-neutrality check.
  - What did not: `style.css/app.js` in prompts (triggered background work orders),
    uncalibrated `forbiddenHits`, and over-splitting negation scopes until false
    negatives appeared on paraphrases.

## Benchmark run

All committed result JSONs are redacted via `redactLocalPaths` (no `/Users/...`
paths). Comparison is cross-agent on the same model/effort (not a before/after
runtime optimization claim). Machine notes: macOS arm64 (Apple Silicon), Node
v26.8.1, Chrome 159 (`--headless=new --dump-dom`), other benchmark jobs shared
the local gateway during execution.

<!-- BENCHMARK_RESULTS_PLACEHOLDER -->

## Repository checks

- `node --experimental-strip-types --test test/benchmark-hard-holdouts.test.ts` — PASS
- `node --experimental-strip-types scripts/lint-tests.mjs test` — PASS
- `npm run typecheck` — PASS
- `npm run gate` — PASS (17/17 cases, 100% agreement, baseline unchanged)
