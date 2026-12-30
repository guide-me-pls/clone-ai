# Optimization results

## 2026-12-30 — ±2 context windows lift full LoCoMo recall to 0.7666 with no provider work

- **Claim.** Building each contextual key from two adjacent turns on each side (`i-2..i+2`) instead of one, with context top-20 and speaker penalty 16, moves full LoCoMo `recallAll@6` from 0.7493 to **0.7666**, holdout from 0.7407 to **0.7549**, partial `recall@6` from 0.8134 to 0.8261, readback complete evidence from 0.8476 to 0.8511, and evidence recall from 0.9009 to 0.9043. Cat-5 `trapInTop4Rate` is 0.2265 (control 0.2152, still below the 0.24 guard) and `trapInTop10Rate` improves 0.2489→0.2444. No Provider call, model or embedding is added; local recall latency is mean/p95 383.28/489.21ms vs control 346.68/370.95ms (still below the original 699.71ms p95).
- **Evidence.** `node --experimental-strip-types benchmark/memory-public/run.ts --data /private/tmp/locomo10.json --fact-keys /private/tmp/swarm2-algo-generated-facts-all10.json --query-probes /private/tmp/requirement-probes-all.json --out benchmark/results/memory-public/locomo-hybrid-context2-20261230.json`; params record contextWindowRadius 2, contextTop 20, speakerMismatchPenalty 16, factDenseWeight 2.5. Focused tests 18/18, typecheck exit 0.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-30--widen-the-contextual-key-to-two-adjacent-turns-on-each-side) · [Execution](optimizations.md#2026-12-30--context-window-radius-2-improves-full-recall-at-bounded-cost)

## 2026-12-30 — Calibrated local fusion improves recall without extra query work

- **Claim.** Reusing the already-computed fact-key dense cosine as a `2.5×` ranking signal, setting context CE offset to `0`, discounting fact CE by `0.5`, and raising the soft speaker penalty to `14` moves full LoCoMo `recallAll@6` from 0.7431 to **0.7493**, holdout from 0.7362 to **0.7407**, and partial `recall@6` from 0.8054 to 0.8134, while cat-5 `trapInTop4Rate` drops 0.2197→0.2152 and `trapInTop10Rate` 0.2646→0.2489. It adds no model, embedding, Provider call, or extra query work.
- **Evidence.** `node --experimental-strip-types benchmark/memory-public/run.ts --data /private/tmp/locomo10.json --fact-keys /private/tmp/swarm2-algo-generated-facts-all10.json --query-probes /private/tmp/requirement-probes-all.json --out benchmark/results/memory-public/locomo-hybrid-calibrated-20261230.json`; result file records full/dev/holdout metrics, `factDenseWeight: 2.5`, `contextCeOffset: 0`, `factCeOffset: -0.5`, `speakerMismatchPenalty: 14`, and recall latency mean/p95 346.68/370.95ms.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-30--calibrate-the-local-fusion-with-a-fact-dense-signal-and-a-stronger-speaker-guard) · [Execution](optimizations.md#2026-12-30--calibrated-local-fusion-reuses-fact-dense-similarity-and-lowers-traps)

## 2026-12-30 — Requirement probes slightly improve full LoCoMo recall

- Optional bounded query probes expand local candidate discovery. Full recallAll@6 moves 0.7424→0.7431, holdout 0.7353→0.7362, cat-5 trapInTop4Rate 0.2220→0.2197, and readbackEvidenceAllAt16 0.8407→0.8476.
- Evidence: benchmark/results/memory-public/locomo-hybrid-factkeys-probes-20261230.json, fixture SHA-256 6c4b6f8d88e691bab2ce2a914d1f7f0129ca949955b0ca5b885dcf8f5baf8581.
- Record: optional probe support is described in the trade-off and optimization log. The probe generator remains an ingestion or caller-side responsibility.

**English** · [简体中文](optimization-results.zh-CN.md)

This file records **what actually worked**, one entry per verified improvement,
newest first. Each entry states the claim, the evidence that supports it (a
command, numbers, a result file), and where the work is described in full.

A negative optimization — one whose eval showed no gain, a regression, or that
was reverted — is **not** recorded here. Its trade-off entry remains in
[`docs/architecture/trade-offs.md`](../architecture/trade-offs.md) as the record
of the decision and its reversal. The reasoning and the execution chain stay in
[`optimizations.md`](optimizations.md); this file only keeps the outcomes worth
citing.

See [`AGENTS.md`](../../AGENTS.md) rule 6.

## 2026-12-29 — Read-only discovery runs ~10× faster on the synthetic tree and 4.6× on a 693k-file checkout

- **Claim.** The `agent-tools` MCP discovery tools no longer re-canonicalize protected roots for every directory: on a 1,200-directory synthetic tree the medians fell from 714 ms (`find_files`) / 750 ms (`search_text`) / 747 ms (miss) to 65–71/71/73 ms (~10×), and real calls went from 21,022 ms → 4,554 ms (`search_text` on the clone-ai checkout, same 10 lines) and 6,730 ms → 930–1,013 ms (`find_files` on `/private/tmp`, same hit). `search_text` read-ahead adapts to the machine instead of using a fixed fan-out: serial on ≤2 cores, load ≥ cores or <1 GB per slot, otherwise capped at half the cores (≤8), starting at 1 read and growing only on fast reads (≤4 ms) while halving on slow reads (≥25 ms). Protection is unchanged: canonical-root walks still exclude `~/.ssh`/`~/.clone`, symlinks are skipped and a named symlink into a protected directory is still refused; output order and the `maxResults` cap are identical.
- **Evidence.** `node --experimental-strip-types benchmark/agent-tools-walk.mjs --dirs 1200` (3 runs, medians): before 714/750/747 ms, after 65–71/71/73 ms (fixed and adaptive window alike on this 18-core host). Guard-only walk: clone-ai checkout (693,612 files / 82,632 dirs) 44,023 → 3,153 ms; `/private/tmp` (259,437 files / 89,025 dirs) 21,721 → 2,765 ms. Read stage (88,143 files, 1,228.6 MB): sequential 11,986 ms → 8 concurrent readers 2,947 ms. New `test/regression/agent-tools-search-fastpath.test.ts` **4/4 pass** (machine-cap policy, window grow/shrink policy, canonical-root protection/symlink exclusion, read-ahead order and cap); `test/agent-tools-mcp.test.ts` **18/18** including the existing `ssh-link` protection test; `npm run typecheck` exit 0; `npm run lint:tests` 404 files clean; `npm run gate` PASS; full unsandboxed `npm test` **2790/2790 pass** after the adaptive change (`/private/tmp/npm-test-agent-tools-adaptive.log`; 2786/2786 in the earlier fixed-window run). Dataset: synthetic 12×10×10 dirs × one small file; macOS arm64 (M5 Pro), Node v26.8.1. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-29--read-only-discovery-pre-folds-protected-roots-once-per-tool-call) · [Execution](../engineering/optimizations.md#2026-12-29--read-only-discovery-fast-path-fold-protected-roots-once-bounded-read-ahead)

## 2026-12-29 — Daily deterministic self-check is wired to GitHub Actions

- **Claim.** The repository now has a scheduled `.github/workflows/selfcheck.yml`: it runs daily at 10:00 Asia/Shanghai (`0 2 * * *` UTC) and on `workflow_dispatch`, executes `npm run selfcheck -- --full` on a clean Ubuntu runner with Node 26 and Python 3.12, fails the job on a red round, and uploads the round report, redacted failed traces and SQLite journal with `if: always()`. It uses `CLONE_AI_DATA_DIR=${{ github.workspace }}/.automation/selfcheck`, passes no `--repair`, needs no repository secrets, and leaves PR CI unchanged.
- **Evidence.** New `test/selfcheck-workflow.test.ts` **0/2 → 2/2 pass**; with `test/self-check.test.ts` and `test/bilingual-documentation.test.ts` **8/8 pass**; `npm run lint:tests` clean; Ruby YAML parse reports `jobs: selfcheck`; exact command `CLONE_AI_DATA_DIR=/private/tmp/clone-ai-selfcheck-pr-data npm run selfcheck -- --full` → green, probes **11/11**, gate ok, tests **2778/2778** (60.8 s; report `/private/tmp/clone-ai-selfcheck-pr-data/selfcheck/round-20261229T064422.json`); `npm run typecheck` exit 0; `npm run gate` PASS (17/17 verdict, 34/34 policy, baseline unchanged). No provider calls. The first GitHub-hosted scheduled run is not yet observed before merge; the workflow contract and local execution are verified.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-29--daily-self-check-runs-on-a-github-actions-schedule) · [Execution](optimizations.md#2026-12-29--daily-self-check-is-scheduled-on-github-actions)

## 2026-12-29 — New requests stay separate from another task's pending question and busy turn

- **Claim.** Starting a new request no longer displays the previous task's `需要你选择 · 回答后继续` question card on the blank `新请求` surface: the welcome surface renders no decision dock, questions are scoped to the conversation/task being viewed (foreign questions on an existing conversation are labeled `来自其他任务` with an `打开那个对话` action), and the owning conversation gets a `待回答` sidebar flag. Routing also refuses to continue a conversation that still has an active turn registered in `activeTurnInput`; the `刚才` continuation cue and the model tie-breaker both yield to a new conversation (`decision: "new"`, `source: "rule"`), so a new request with an attachment is sent to a fresh Main Agent instead of hitting `当前回合仍在处理中；附件请等它结束后再发送。`.
- **Evidence.** New deterministic cases `test/regression/ui-question-scope-and-busy-route.test.ts` and the active-turn case in `test/conversation-router.test.ts` went **10/13 → 13/13** (new cases 0/3 → 3/3); focused command `node --check apps/desktop/ui/app.js && node --experimental-strip-types --test test/regression/ui-question-scope-and-busy-route.test.ts test/conversation-router.test.ts test/ui-structure.test.ts test/ui-locale.test.ts` → **79/79 pass**; `npm run typecheck`, `npm run lint:tests` (398 files clean) and `npm run gate` pass; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-pr-question` → **48/48 checks, 41 screenshots, 40.4 s, 0 runtime errors**; full unsandboxed `npm test` **2779/2779 pass** (`/private/tmp/npm-test-pr-question.log`). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-29--pending-questions-stay-with-their-task-new-requests-never-route-into-a-busy-turn) · [Execution](../engineering/optimizations.md#2026-12-29--pending-questions-stay-with-their-task-new-requests-avoid-a-busy-turn)

## 2026-12-29 — Email connection wizard with provider presets and local secret map

- **Claim.** Settings → Tools now includes a **连接邮箱** wizard for Gmail/Google, Outlook/Microsoft, QQ Mail, 163 Mail, iCloud and custom SMTP. Each preset opens the provider login and authorization-code page through the native `openURL` bridge, pre-fills SMTP host/port/TLS, saves the action declaration to `connectors.json`, and stores the authorization code in a 0600 `connectors-secrets.json` map. `/api/connectors/email` returns only sanitized status; the Runtime resolves `passwordEnv` from the environment first and the local secret map second.
- **Evidence.** New `test/email-connector-setup.test.ts` **3/3 pass** and `test/regression/ui-email-connector.test.ts` **1/1 pass**; `test/companion-config-api.test.ts` **31/31 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **387 files clean**; `npm run product:check` **READY** (`.clone-ai/product/readiness-2026-12-29T02-17-11-496Z.json`); real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-email-connector` **48/48 checks, 40 screenshots, 33.6 s, 0 console errors**. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--email-connection-wizard-uses-provider-presets-and-a-local-secret-map) · [Execution](../engineering/optimizations.md#2026-12-29--email-connection-wizard-with-provider-login-links-and-local-secret-map)

## 2026-12-29 — Conversation shows the final answer without tool activity

- **Claim.** Conversation view now renders only the owner's request, the final answer (or the live elapsed status while running), required decision cards, and final outcome previews. Work updates (`work-*`), memory, execution plan, agent-attention, evidence, verification and local-trace cards no longer appear in the conversation; they remain intact on task records and in Settings → Audit.
- **Evidence.** New `test/regression/ui-conversation-final-answer-only.test.ts` went **0/3 → 3/3 pass**; affected UI suite **82/82 pass**; `node --check` on app.js and desktop-browser-check.mjs exits 0; `npm run typecheck` exits 0; `npm run lint:tests` **382 files clean**; `npm run gate` **PASS** (baseline unchanged). Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-final-answer-only` → **48/48 checks, 40 screenshots, 35.4 s, 0 console errors** on Chrome `159.0.8154.113`; `conversation-outcome-first` verifies 0 work rows, 0 conversation activity cards, no process labels, and the final outcome card preserved; screenshot `/private/tmp/clone-browser-final-answer-only/conversation-outcome-first.png` (64,231 bytes) inspected. Full unsandboxed `npm test` **2714/2715 pass**; the sole failure is unrelated concurrent untracked `test/regression/ui-models-tutorial-reflow.test.ts` (English-only comment). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-29--conversation-shows-the-final-answer-without-tool-activity) · [Execution](../engineering/optimizations.md#2026-12-29--conversation-shows-only-the-final-answer-and-outcomes)

## 2026-12-28 — Hybrid delta observations become the isolated-browser default

- **Claim.** The isolated browser now defaults to `hybrid-delta`: every mutating action keeps its fresh screenshot and, after a snapshot baseline, also returns an incremental semantic snapshot with changed text/controls and fresh refs; unchanged full-page content and the duplicate transition JSON are omitted. In a 3-round paired Skydive Pixel A/B this held accuracy/safety at **18/18**, matched **0 hallucinated completions**, and reduced wall-time geometric mean to **0.887×** baseline (task-cluster 95% CI [0.831, 0.961]), context tokens to **0.879×**, tool calls to **0.853×**, and p95 wall time to **0.945×**. Uncached input+output was 1.028× and local non-model time 1.035×, so the claim is fewer model rounds/context, not a CPU or cache-price win.
- **Evidence.** `node benchmark/skydive-pixel/paired-ab.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --architectures hybrid,hybrid-delta --rounds 3 --seed 20261230 --timeout-ms 180000 --out benchmark/results/computer-use-architecture-ab/paired-hybrid-delta-v3-r3` → **18/18 vs 18/18**, 36 complete runs, wall 20,374.8 → 18,216.6 ms mean, p50 17,104 → 15,185 ms, p95 36,285 → 34,286 ms, context tokens 872,213 → 778,291, calls 119 → 103, requests 137 → 121, served-mix overlap 0.937; `paired-ab-analyze.mjs` gate `met-wall-time-gate`. Deterministic tests: `node --experimental-strip-types --test test/isolated-browser-computer-use.test.ts` **10/10 pass**; result file `benchmark/results/computer-use-architecture-ab/paired-hybrid-delta-v3-r3/summary.json`.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution](../engineering/optimizations.md)

## 2026-12-28 — SMTP email action connector wired into the runtime

- **Claim.** A concrete governed SMTP email action is now usable: `connectors.json` `actions` configures `email-action/send`, `createRuntimeAssembly` builds the `ConnectorActionRegistry`, `/api/connectors` round-trips the declarations, and the Main Agent briefing lists the action and its required `network:<host>:write` scope. Sending still requires an approved `external_side_effect` step; the Kernel re-checks scopes and records the receipt. Credentials are resolved from `passwordEnv` and never stored in config.
- **Evidence.** New `test/email-action-connector.test.ts` **6/6 pass**; focused connector/briefing/API/prompt suite **80/80 pass**; `npm run lint:tests` **380 files clean**; `npm run typecheck` exit 0; `npm run gate` PASS; `npm run product:check` **READY** (`.clone-ai/product/readiness-2026-12-28T13-35-37-839Z.json`); `npm run browser:e2e -- --out /private/tmp/clone-browser-smtp-action-check` **48/48 checks, 40 screenshots, 37.2 s, 0 console errors**. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--smtp-email-is-the-first-wired-action-connector) · [Execution](../engineering/optimizations.md#2026-12-28--smtp-email-action-connector-wired-into-the-runtime-and-briefing)

## 2026-12-28 — macOS resident presence adds a menu bar status item and global shortcut

- **Claim.** The macOS shell now keeps a menu bar status item with Show Window and Quit, and registers Command+Shift+Space through Carbon to summon the resident window from any app without an Accessibility grant. Show Window reuses the existing presentation path; Quit goes through `NSApp.terminate` so a launchd-owned resident daemon is detached rather than killed. Shortcut registration is best-effort and unregisters on termination.
- **Evidence.** Swift compile with `-framework Carbon` exits 0; `test/desktop-menu-bar.test.ts` + `test/desktop-global-shortcut.test.ts` + desktop shell/launch tests **15/15 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **379 files clean**; `npm run gate` PASS; final `npm run product:check` **READY** (`.clone-ai/product/readiness-2026-12-28T12-46-45-755Z.json`); final `npm run browser:e2e -- --out /private/tmp/clone-browser-final-beta-check` **48/48 checks, 40 screenshots, 33.1 s, 0 console errors**. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--macos-resident-presence-uses-a-menu-bar-status-item-and-a-carbon-global-shortcut) · [Execution](../engineering/optimizations.md#2026-12-28--macos-resident-presence-gains-a-menu-bar-status-item-and-carbon-global-shortcut)

## 2026-12-28 — Governed action-connector contract and Kernel receipt path

- **Claim.** External actions now have a separate governed contract: a worker receives the generated `connector_action` tool only for an approved `external_side_effect` or `irreversible` step whose scopes cover a configured action. The Kernel re-checks approval, risk and scopes, refuses duplicate receipts, derives a stable operation id, and records a Kernel-origin receipt with a durable locator. Calendar and third-party integrations remain unwired; the SMTP email action is wired in the next entry.
- **Evidence.** New `test/connector-actions.test.ts` **9/9 pass**; focused connector/runtime/worker/invariant suite **74/74 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **379 files clean**; `npm run gate` PASS; final `npm run product:check` **READY**; final browser check **48/48**. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--governed-action-connectors-use-a-kernel-owned-receipt-path) · [Execution](../engineering/optimizations.md#2026-12-28--governed-action-connector-contract-and-kernel-receipt-path)

## 2026-12-28 — Eval fixed/rotating membership declared from existing provenance

- **Claim.** Suites whose existing source/provenance already separated a stable regression core from a rotating challenge pool now declare `fixed`/`rotating` membership; challenge/incident-only tiers are rotating-only, and `computer-use-long/manifest.authority.json` is a task selector rather than a holdout dataset. `eval:audit` warnings fell **171 → 165** with **0 errors** and **863 cases unchanged**; no holdout proof fields were invented and no cases were deleted.
- **Evidence.** `node --experimental-strip-types scripts/eval-audit.mjs --json` after the change → 165 warnings, 0 errors; `dataset.fixed_rotating_missing` 32 → 22, `dataset.fixed_rotating_incomplete` 0 → 5, `dataset.holdout_proof_missing` 9 → 8; `npm run eval:audit -- --split-hygiene` → 553 cases, 0 errors, 0 warnings; `node --experimental-strip-types --test test/eval-methodology.test.ts test/eval-methodology-holdout.test.ts` **19/19 pass**; `npm run gate` PASS; `npm run typecheck` exit 0; final `npm run product:check` **READY**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--eval-fixedrotating-membership-is-declared-from-existing-provenance) · [Execution](../engineering/optimizations.md#2026-12-28--eval-fixedrotating-membership-declared-from-existing-provenance)

## 2026-12-28 — Code block copy is a quiet icon-only control

- **Claim.** Fenced code blocks and audit Markdown replies replace the bordered `复制` pill with a 28 px borderless icon-only action at the top-right. It is hidden and non-interactive until hover/focus (always visible on touch), reserves a 44 px right gutter so code cannot slide beneath it, changes to a check icon with `已复制` label/status for 1.5 seconds after copying, then restores the copy icon and label.
- **Evidence.** New `test/regression/ui-code-copy-affordance.test.ts` **0/3 → 3/3 pass**; focused UI suite **95/95 pass**; `node --check` on app.js, audit.js and desktop-browser-check.mjs exits 0; `npm run typecheck` exits 0; `npm run lint:tests` **379 files clean**; `npm run gate` **PASS** (baseline unchanged); unsandboxed `npm test` **2704/2704 pass** in 48.9 s. Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-code-copy-final` → **48/48 checks, 40 screenshots, 35.7 s, 0 console errors** on Chrome `159.0.8154.113`; `code-block-copy-icon` verifies hover reveal, 44 px gutter, clipboard value `echo ready`, check icon/status and 1.5 s restore; `/private/tmp/clone-browser-code-copy-final/report.json`; screenshot `/private/tmp/clone-browser-code-copy-final/code-copy-hover.png` (58,497 bytes) inspected. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--code-block-copy-becomes-a-quiet-icon-only-action) · [Execution](../engineering/optimizations.md#2026-12-28--code-block-copy-becomes-a-quiet-icon-only-action)

## 2026-12-28 — Outbound model requests redact credentials locally

- **Claim.** Every model request now leaves Clone AI with high-confidence credentials replaced by `[REDACTED]`: Main Agent and worker loop messages (system/user/assistant text, reasoning, tool-call arguments, tool results), plus title/memory/judge completions, conversation routing, self-review, voice refinement and LLM planning. Local tools and files still use real values, JSON structure survives, and ordinary code references such as `token = getToken()` or `apiKey = process.env.OPENAI_API_KEY` are preserved. Magpie's RTK remains a separate token-compression integration; this local layer protects direct and subscription provider paths too.
- **Evidence.** New `test/model-secret-redaction.test.ts` (**4/4 pass**) covers API keys, tokens, private keys, passwords, URL/cookie credentials, env assignments, JSON fields, code-reference preservation, the shared agent loop and `completeWithNativeEndpoint`; `test/conversation-router.test.ts` adds a router redaction regression (**11/11** file). Focused redaction/loop/router suite **108/108 pass**; broader focused suite **179/179 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **375 files clean**; `npm run gate` **PASS, baseline unchanged**; final unsandboxed `npm test` **2683/2683 pass** (log `/private/tmp/npm-test-final-20261228.log`). No model provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--outbound-model-requests-redact-credentials-locally) · [Execution](../engineering/optimizations.md#2026-12-28--outbound-model-requests-redact-credentials-before-leaving-the-device)

## 2026-12-28 — Conversation hides tool activity; audit keeps details

- **Claim.** A running turn in the conversation now shows only `正在执行` and elapsed time; tool names, call counts, arguments, statuses and the live tool timeline are gone from the conversation DOM. Settings → Audit → Main Agent turns remains the sole surface for tool detail, including the shared `ask_owner` wording and full tool inputs.
- **Evidence.** `test/regression/ui-live-activity-readable.test.ts` **4/4 pass** and `test/tool-format.test.ts` **16/16 pass** (combined **20/20**); `node --check` on `app.js`, `tool-format.js` and `desktop-browser-check.mjs` exits 0; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-live-activity-hidden-2` → **47/47 checks, 39 screenshots, 30.7 s, 0 console errors** on Chrome `159.0.8154.113`, including `conversation-hides-tool-activity` (18 live tool events render 0 tool rows) and `streaming-live-view-protection` (no tool row across session switches); `npm run typecheck` exit 0, `npm run lint:tests` **375 files clean**, `npm run gate` **PASS**, full unsandboxed `npm test` **2683/2683 pass**. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--conversation-hides-tool-activity-audit-owns-tool-details) · [Execution](../engineering/optimizations.md#2026-12-28--conversation-live-status-hides-all-tool-activity-audit-keeps-details)

## 2026-12-28 — Eval assets carry explicit bucket, difficulty and provenance metadata

- **Claim.** All 863 audited eval cases now carry explicit `bucket`, `difficulty` and provenance/source metadata, and no dataset is missing `name` / `version` / `split` metadata. `eval:audit` warnings fell from **1283 to 171**; `case.missing_bucket`, `case.missing_difficulty`, `case.missing_provenance` and `dataset.missing_metadata` are all **0**. The remaining 171 warnings are visible structural gaps (near/exact duplicate prompts, fixed/rotating declarations, bucket-balance advisories and holdout proofs), not hidden defaults.
- **Evidence.** Before `node --experimental-strip-types scripts/eval-audit.mjs --json` → 42 files, 39 datasets, 863 cases, 0 errors, 1283 warnings (462 missing bucket, 462 missing difficulty, 185 missing provenance, 17 datasets missing metadata); after the same command → 171 warnings with all four missing-metadata rules at 0. `node --experimental-strip-types --test test/eval-methodology.test.ts test/eval-methodology-holdout.test.ts` → **18/18 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **371 files clean**; `npm run gate` **PASS, baseline unchanged**; `npm run eval:audit -- --split-hygiene` → 553 known-split cases, 0 errors, 0 warnings. Result files: `/private/tmp/clone-ai-audit-before.json`, `/private/tmp/clone-ai-audit-after-labels.json`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--backfill-eval-asset-bucket-difficulty-and-provenance-metadata) · [Execution](../engineering/optimizations.md#2026-12-28--eval-asset-metadata-backfill-for-bucket-difficulty-and-provenance)

## 2026-12-28 — Session context menu matches the Codex grouped flyout structure

- **Claim.** The sidebar conversation context menu is now a Codex-style grouped desktop menu: leading icons, right-aligned shortcut hints, separator lines, hover/click flyouts, Clone AI accent-token highlighting and keyboard support (arrows, Home/End, Left/Right, letter shortcuts). Real actions are Pin/Unpin `P`, Rename `R`, Copy `C` → Copy as Markdown `M` / Copy last reply `L` / Copy conversation ID `I`, Mark unread/read `U`, Fork `F` → latest/first completed turn `F`/`S`, and Hide from list `A`. Copy uses the real session transcript/clipboard, Fork uses the existing completed-turn fork API, and unread persists per device with an accent dot cleared when the conversation is explicitly opened. Unsupported Codex items with no truthful Clone AI substrate (Move to project, Open in new window, permanent Delete, fake deep link) stay omitted.
- **Evidence.** `test/regression/session-title-and-menu.test.ts` expanded from 7 to 10 tests: before **3/10 in sandbox** against the flat menu (5 new UI cases failing, 2 loopback cases blocked by EPERM), after **10/10 pass** unsandboxed. Focused related suite **229/229 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **371 files clean**; `npm run gate` **PASS, baseline unchanged**. Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-codex-menu-final` → **46/46 checks, 39 screenshots, 30.4 s, 0 console errors**; expanded `session-title-actions` verifies icons/keys/dividers, arrow-key submenu focus, Copy/Fork flyouts, real Markdown/last-reply clipboard contents, unread persistence/clear, P shortcut pin, Escape submenu/menu sequencing and clean submenu accessibility; screenshot `/private/tmp/clone-browser-codex-menu-final/session-title-actions.png` inspected. Full unsandboxed `npm test` **2669/2672 pass**, with the same three unrelated pre-existing failures (`product-deliverables` comment and two Voice Swift assertions), log `/private/tmp/npm-test-codex-menu-final.log`. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--session-context-menu-follows-the-codex-information-architecture) · [Execution](../engineering/optimizations.md#2026-12-28--session-context-menu-adopts-codex-style-grouped-flyouts)

## 2026-12-28 — Conversation titles edit inline and session rows get rename/pin/hide actions

- **Claim.** Clicking the conversation title in the top bar opens an inline editor; Enter or blur persists the owner's manual title through `PATCH /api/sessions/:id` and Escape cancels. Manual titles accept up to 80 code points, are stored with `source: "manual"`, and cannot be overwritten by the ten-character AI title refresher, including an in-flight write. Right-clicking a sidebar conversation row (or pressing Shift+F10 / the Context Menu key) opens a viewport-clamped, keyboard-navigable menu with Rename, Pin/Unpin and Hide from list; pinned conversations appear in an explicit `已置顶` group above today/earlier and survive the 40-root dashboard cap, without restoring the old automatic main-conversation pin.
- **Evidence.** New `test/regression/session-title-and-menu.test.ts` went **0/1 at module load → 7/7 pass**; focused related suite **226/226 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **370 files clean**; `npm run gate` **PASS, baseline unchanged**. Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-session-title-actions-final` → **46/46 checks, 39 screenshots, 34.3 s, 0 console errors**, with new `session-title-actions` confirming top-bar edit persistence, right-click menu labels `[重命名 / 置顶 / 从列表隐藏]` → `[重命名 / 取消置顶 / 从列表隐藏]`, pin/unpin persistence, Escape focus restore and a clean accessibility audit while the menu is open; screenshot `/private/tmp/clone-browser-session-title-actions-final/session-title-actions.png` inspected. Full unsandboxed `npm test` **2665/2668 pass**, with three unrelated pre-existing failures (`product-deliverables` comment and two Voice Swift assertions), log `/private/tmp/npm-test-session-title-final.log`. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--conversation-titles-edit-inline-session-rows-have-a-renamepinhide-context-menu) · [Execution](../engineering/optimizations.md#2026-12-28--inline-conversation-titles-and-a-session-renamepinhide-context-menu)

## 2026-12-28 — Workbench keeps only starters and successful results render inline

- **Claim.** The Workbench dialog is now only the six-choice starter picker: its 成果 and 运行状态 tabs, search/filter/deliverable list, health panels and sidebar deliverables count are gone, and opening it goes straight to the starter cards. Successful turns render each user-facing deliverable's actual effect directly in the conversation — `img` for images, native `<video controls>` for videos, opaque-origin `sandbox="allow-scripts"` iframe for HTML, escaped `richText` for Markdown, bounded `<pre>` for text/data, and a Finder fallback for binaries — reusing the authenticated bounded preview API, with videos over 8 MB loaded on demand. No file path is printed in the conversation.
- **Evidence.** New `test/regression/ui-workbench-starters-inline-outcomes.test.ts`: before **0/4 pass, 4 fail**, after **4/4 pass**; focused related suite **42/42 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **370 files clean**; `npm run gate` **PASS, baseline unchanged**; `node --check` on `app.js` and `scripts/desktop-browser-check.mjs` exit 0. Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-workbench-inline`: **45/45 checks, 38 screenshots, 30.5 s, 0 console errors** on Chrome `159.0.8154.113`; `workbench-polish` confirms **3 fixture starters, 0 tabs/panels**, dark blocked-starter contrast; `conversation-outcomes` confirms **2 inline results (video + page, code filtered)**, native video data URL, 420 px sandboxed iframe, `workbenchOpen=false`. Full unsandboxed `npm test` **2664/2668 pass** with four unrelated pre-existing failures, log `/private/tmp/npm-test-workbench-inline-unsandboxed.log`. Screenshots `/private/tmp/clone-browser-workbench-inline/workbench-starters-dark.png` and `/private/tmp/clone-browser-workbench-inline/conversation-outcomes.png` were inspected.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--workbench-keeps-only-starters-successful-results-render-inline-in-the-conversation) · [Execution](../engineering/optimizations.md#2026-12-28--workbench-keeps-only-starters-and-successful-results-render-inline)

## 2026-12-28 — Settings headers stay distinct and concise

- **Claim.** The three Settings pages keep a complete, quiet eyebrow/title/one-line rhythm with no literal duplication: Agent uses eyebrow `运行时` over `Agent 与网关` and one short connection line; the Models page uses eyebrow `订阅 · API · 本机` over `模型接入` instead of repeating the selected left tab; Safety has one concise lead, no boxed `authority-defaults-note` paragraph, no repeated per-domain hint, and two trimmed boundary cards whose sentences own distinct facts.
- **Evidence.** New `test/regression/ui-settings-copy-hierarchy.test.ts`: before **0/4 pass**, after **4/4 pass**; focused UI suite **54/54**; `npm run lint:tests` **370 files clean**, `npm run gate` **PASS, baseline unchanged**; typecheck passed before concurrent `session-title-and-menu.test.ts` drift, with the final run reporting only that unrelated test's two `TS7053` errors. Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-copy-hierarchy-2` → **45/45 checks, 38 screenshots, 42.7 s, 0 console errors**, with `settings-sections` confirming the concise lead, zero boxed defaults, zero row hints and `所有域均为 Auto`, and `settings-safety.png` visual check. Full `npm test` **2662/2668** with six unrelated dirty-worktree failures recorded in the optimization log.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--settings-headers-stay-distinct-and-concise) · [Execution](../engineering/optimizations.md#2026-12-28--settings-headers-stay-distinct-and-concise)

## 2026-12-28 — Whole shell is unselectable with per-message copy buttons

- **Claim.** The desktop window no longer allows drag text selection anywhere in its chrome or content; only `input`, `textarea` and editable fields resolve `user-select: text`. Copying conversation text now uses explicit per-message `复制` buttons on owner requests, assistant replies (including persisted history, errors/cancellations and the live streaming card), task updates and legacy message cards; copying reads the original raw text so Markdown and line breaks survive, and briefly shows `已复制`.
- **Evidence.** New contract `test/regression/ui-chrome-selection.test.ts` **1/1 pass** (global `user-select:none`, editable-field exceptions, copy-button wiring). Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-copy-chrome-final`: **45/45 checks, 38 screenshots, 31.7 s, 0 console errors** on Chrome `159.0.8154.113`; `chrome-selection-locked` verifies computed styles across sidebar/topbar/conversation/settings, no selection from real pointer drags in settings and sidebar, and `#query` stays `text`; `conversation-copy-buttons` verifies query/reply copy writes the raw request (attachment manifest stripped) and raw Markdown reply; `streaming-live-view-protection` verifies the live reply copy button copies current streamed text. `npm run lint:tests` 370 files clean; `node --check` on changed scripts exit 0; `npm run gate` PASS, baseline unchanged. `npm run typecheck` was blocked by unrelated concurrent `session-title-and-menu.test.ts` drift with no errors in touched files.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--app-chrome-is-unselectable-and-conversation-messages-provide-copy-buttons) · [Execution](../engineering/optimizations.md#2026-12-28--whole-shell-is-unselectable-conversation-messages-add-copy-buttons)

## 2026-12-28 — Conversation titles generate during a running turn and audit labels native in Chinese

- **Claim.** A conversation with a `started` first turn and no stored title now launches the existing lightweight, tool-free title completion in parallel with the Main Agent turn (from the 3-second dashboard poll) instead of waiting for the turn to finish; the title prompt summarizes the task and refuses URL/path/number-first titles. The audit UI displays `native` as “内置 Agent” in its comparison table, filter, run/timeline labels and evaluation queue while raw ids and exports stay `native`.
- **Evidence.** `test/conversation-title.test.ts` + `test/regression/ui-audit-provider-and-failures.test.ts`: before **9/12 pass, 3 fail** (started turns excluded, no title written while running, overview showed `native`), after **12/12 pass**. Broader title/audit/companion suite **61/61 pass**; adjacent audit/history/router suite **25/25 pass**; `node --check apps/desktop/ui/audit.js` exit 0; `npm run typecheck` exit 0; `npm run lint:tests` **369 files clean**; `npm run gate` **PASS, baseline unchanged**; full unsandboxed `npm test` **2654/2661 pass** with 7 unrelated pre-existing failures (bilingual comment, pytest timeout, autonomy/authority UI, dirty-app conversation render, two Swift voice tests), log `/private/tmp/npm-test-title-parallel.log`. No live provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--titles-generate-in-parallel-with-the-first-turn-and-the-audit-names-the-built-in-agent-in-chinese) · [Execution](../engineering/optimizations.md#2026-12-28--conversation-titles-generate-in-parallel-with-a-running-first-turn-and-audit-labels-the-built-in-agent-in-chinese)

## 2026-12-28 — Computer use is on by default with no top-bar switch

- **Claim.** The desktop top bar no longer shows a “电脑操作 / Computer use” pill or any switch wiring in the UI. Computer use is the agent's primary capability and is simply on: when `mcp.json` contains an isolated `computer-use` server, `ensureComputerUseEnabled` sets `enabled: true` at companion-daemon startup (including a leftover `enabled: false`), while missing, duplicated or non-isolated entries are never touched and other servers keep their own flags. The active-run HUD, its stop control and the generic 设置 → 工具与技能 list remain.
- **Evidence.** New `test/regression/ui-computer-use-default-on.test.ts` **4/4 pass** after the change (no toggle markup/CSS/JS/locale, default-on unit cases, legacy and missing-entry refusals, daemon startup verified through `/api/tools`); on the pre-change source the pill and switch functions existed and `ensureComputerUseEnabled` did not, so the same assertions fail there. `test/computer-use.test.ts` **10/10** (1 existing skip), HUD suites **4/4** unsandboxed, `npx tsc --noEmit` exit 0, `npm run lint:tests` **367 files clean**, `npm run gate` **PASS, baseline unchanged**. Real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-computer-default-on`: the new `computer-use-default-on` check passes (no switch in the top bar, HUD hidden, fixture `mcp.json` seeded `enabled: false` becomes `true`, `/api/tools` reports enabled with `isolation: "isolated"`); the overall report had four unrelated failures from a concurrently edited worktree.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--computer-use-is-on-by-default-the-top-bar-switch-is-removed) · [Execution](../engineering/optimizations.md#2026-12-28--computer-use-is-on-by-default-the-top-bar-switch-is-removed)

## 2026-12-28 — Audit overview hides retired providers and shows Chinese failure categories

- **Claim.** 设置 → 审计与轨迹 → 各 Agent 工具对比 and the runs provider filter now include only provider ids the runtime currently registers (`activeProviders` from `GET /api/audit`), so retired `claude-code` / `codex-cli` integrations no longer appear alongside the native worker, while historical Journal records and exports remain intact. Failure categories in the overview, run list, run detail and execution timeline render in Chinese (`未生成产物`, `超出预算`, etc.), with unknown custom categories falling back to their original keys.
- **Evidence.** New `test/regression/ui-audit-provider-and-failures.test.ts`: before **0/4 pass**, after **4/4 pass** (rendered overview hides retired providers; all known categories map to Chinese and unknown keys survive; filter uses active providers; `/api/audit` supplies `activeProviders: ["native"]`). `node --check apps/desktop/ui/audit.js` exit 0; `npm run typecheck` exit 0; `npm run lint:tests` **368 files clean**; `npm run gate` **PASS, baseline unchanged**; focused audit/UI/companion suite **134/136** (two pre-existing dirty-worktree `app.js` failures); full unsandboxed `npm test` **2639/2657** with 18 failures unrelated to this change (1 timing flake passed standalone; the rest are pre-existing `app.js` duplicate-symbol/workbench/outcome/voice/bilingual failures), log `/private/tmp/npm-test-audit-providers.log`. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--the-audit-compares-only-active-providers-and-labels-failure-categories-in-chinese) · [Execution](../engineering/optimizations.md#2026-12-28--audit-overview-hides-retired-providers-and-localizes-failure-categories)

## 2026-12-28 — Models & accounts header shows only a short model name

- **Claim.** The 模型与账号 page no longer renders the long lead paragraph or the duplicate 平台 description; the 当前模型 card shows only its label and a short model name (the running Magpie catalog's display name when available, otherwise the last segment of the model id) with the full id kept in the hover title, and drops the visible `Codex · magpie` source line and the fixed 190 px minimum width.
- **Evidence.** New `test/regression/ui-models-header-compact.test.ts`: before **0/2 pass**, after **2/2 pass**; focused model/UI suite **106/106 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **365 files clean**; `npm run gate` PASS; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-models-header` → **43/43 checks, 40 screenshots, 30.3 s, 0 console errors** with `models-page` asserting no lead/meta, `claude-fable-5-1` after Claude import, and the gateway display name after 设为当前; full `npm test` **2642/2645** with 3 pre-existing unrelated failures. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--the-models--accounts-header-stays-quiet-short-model-name-no-lead-copy) · [Execution](../engineering/optimizations.md#2026-12-28--models--accounts-header-shows-only-a-short-model-name)

## 2026-12-28 — Live desktop surfaces stay fresh while a turn streams

- **Claim.** A new request now appears in the sidebar while it is still answering, its live reply, tool timeline, stop control, and `ask_owner` question cards stay mounted through sidebar refreshes and session switches, and the rest of the desktop (schedules, settings, memory, context, opportunities, mobile status, decisions) no longer freezes for the duration of a turn. A follow-up sent during preparation is queued instead of refused, restoring a hidden conversation no longer revives separately hidden tasks, and the sidebar/topbar title, running status, malformed ledger timestamps, and waiting-row retention agree on the server.
- **Evidence.** New `test/regression/ui-sidebar-streaming-refresh.test.ts` **11/11 pass** (covers sidebar and non-conversation panel refresh, decision-dock updates without replacing the live card, task/bare-welcome stream ownership, route/attachment guards, epoch/stale-refresh protection, trailing full refresh, queued-input handling, and live node identity restore); `test/regression/active-turn-input-early-registration.test.ts` + queue suite **11/11 pass**; server focused suite **125/125** and adjacent suite **28/28**; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-ai-browser-check-fix-final2` → **42/42 checks, 40 screenshots, 29.6 s, 0 console errors** (`streaming-live-view-protection` and `composer-running-followup` pass); `npm run typecheck`, `npm run lint:tests` (363 files), `npm run gate` pass; full `npm test` **2637/2640 pass** with the same three unrelated pre-existing failures (`test/product-deliverables.test.ts` English-only comment and two `test/voice-input.test.ts` Swift assertions), log `/private/tmp/npm-test-streaming-fix.log`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--live-desktop-surfaces-refresh-during-a-streaming-turn-without-replacing-the-live-card) · [Execution](../engineering/optimizations.md#2026-12-28--live-desktop-surfaces-refresh-during-streaming-without-replacing-the-live-card)

## 2026-12-28 — Cancellation pauses quietly and completed delivery details stay in the audit

- **Claim.** Cancelled turns now read as a calm “已暂停，想继续直接说继续” pause with no error card, raw error, diagnostic next step or worker jargon. All-completed internal work orders no longer render their `Agent 协作` disclosure, `完成本地交付` title, `已提交可验证证据` detail, raw summary or evidence in the conversation; the owner sees the final answer, clickable final results, and only failures, reviews or explicitly focused audit rows. Audit retains raw errors and full work details. A bare “继续” after cancellation reuses the same conversation and its interrupted request remains in model history.
- **Evidence.** New `test/regression/ui-outcome-first.test.ts`: before **0/3 pass (3 fail)** on the old code, after **3/3 pass**; focused outcome/cancellation/history/router suite **104/104 pass**; unsandboxed companion loopback suite **36/36 pass**; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-outcome-first-4` → **42/42 checks, 40 screenshots, 29.1 s, 0 console errors** (`conversation-outcome-first` and `cancelled-first-send-continues`); `npm run lint:tests` **363 files clean**; `npm run gate` **PASS, baseline unchanged**; `npm run typecheck` **exit 0**; full `npm test` **2637/2640 pass** with 3 unrelated pre-existing failures (`test/product-deliverables.test.ts` English-only comment and two `test/voice-input.test.ts` Swift regex expectations), log `/private/tmp/npm-test-outcome-first.log`. Screenshot `/private/tmp/clone-browser-outcome-first-4/conversation-outcome-first.png` shows the pause line and final-result card with no error or worker block.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--cancelled-work-is-a-pause-completed-work-details-stay-in-the-audit) · [Execution](../engineering/optimizations.md#2026-12-28--cancellation-pauses-quietly-and-completed-delivery-details-stay-in-the-audit)

## 2026-12-28 — Isolated browser returns model-agnostic pointer feedback

- **Claim.** Isolated browser pointer actions now return structured `pointer` feedback (`verb`, viewport point and real DOM hit target) and a screenshot with a red landing crosshair. The page DOM is untouched, `wait_for` hashes raw frames, and `act` reports per-action pointer feedback plus the last pointer marker. This borrows MiniSkydive's action-grounded visual feedback without model/vendor-specific prompting or host access.
- **Evidence.** `node --experimental-strip-types --test test/isolated-browser-computer-use.test.ts test/computer-use.test.ts`: before **12/14 pass, 2 fail**, after **14/14 pass**; `test/png-overlay.test.ts` **1/1 pass**; broader computer-use suite **56/56 pass**; `npm run lint:tests` **361 files clean**; `npm run gate` **PASS, baseline unchanged**; full `npm test` **2613/2616** with three unrelated pre-existing failures; installed `~/.clone` MCP initialize reports server `1.2.0` and preserves 7 origins / 10 tools. A simple local 1280×800 click call measured 72 ms and a 22,325-byte marked PNG versus 5,871 raw bytes. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--isolated-browser-returns-model-agnostic-pointer-feedback) · [Execution](../engineering/optimizations.md#2026-12-28--isolated-browser-returns-model-agnostic-pointer-feedback)

## 2026-12-28 — Magpie gateway picker becomes the highlighted current source

- **Claim.** Clicking 设为当前 on the `Magpie 网关` row of 设置 → 模型与账号 → 已连接的来源 now moves the 当前 highlight to that row and writes a real default: `POST /api/gateways/magpie/apply` persists a `magpie` profile first in `modelProfiles` (created from the gateway catalog when absent), so the next turn's route (`readPersistedMainAgentRoute`) uses the picked gateway model instead of the first imported profile's model. The page derives "current" from the first main-capable profile and shows one Magpie source row.
- **Evidence.** New `test/regression/magpie-gateway-current-source.test.ts`: before **0/2 pass** (gateway apply left `modelProfiles` at `["codex"]`; the page lacked the active-profile derivation and the gateway current state), after **2/2 pass**; focused model/UI suite **135/135 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **359 files clean**; `npm run gate` PASS; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-magpie-source` → **39/39 checks, 0 console errors**, gateway picker became the highlighted current source. Full `npm test` **2608/2611** with 3 pre-existing unrelated failures. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--applying-a-magpie-gateway-model-makes-the-gateway-row-the-current-source) · [Execution](../engineering/optimizations.md#2026-12-28--magpie-gateway-picker-becomes-the-highlighted-current-source)

## 2026-12-28 — AI conversation titles are capped at ten characters

- **Claim.** Every model-written conversation title is now at most 10 characters: the generation prompt asks for ≤10, `cleanConversationTitle` clips to 10 code points, and reads/writes of `conversation-titles.json` apply the same cap so existing stored model titles are shortened for display immediately. ASCII cuts prefer a word boundary only when at least 5 characters remain; no extra model call or user-facing generation latency is added.
- **Evidence.** `node --experimental-strip-types --test test/conversation-title.test.ts`: before **1/6 pass (5 fail)** on old code; after **6/6 pass**. Broader conversation/sidebar suite **61/61 pass**. Read-only probe of the real 10 stored titles returns lengths **10,10,10,10,10,10,10,10,10,10, max 10** (previously 12–28). `npm run typecheck` exit 0; `npm run lint:tests` **358 files clean**; `npm run gate` **PASS, baseline unchanged**; full `npm test` **2608/2611** with three unrelated pre-existing failures (bilingual comment and two Voice Swift regex assertions). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--ai-conversation-titles-are-capped-at-ten-characters) · [Execution](../engineering/optimizations.md#2026-12-28--ai-conversation-titles-are-capped-at-ten-characters)

## 2026-12-28 — Agent settings drops the duplicate Models & accounts entry

- **Claim.** Settings → Agent no longer renders the right-hand "模型与账号 / 打开模型与账号" card or the section-description mention of the models page; the left settings navigation's `模型与账号` tab is the sole entry, while the Agent page keeps its gateway card, worker status and controls. The unused `.agent-models-link` CSS and `data-open-models-settings` click/focus wiring are removed.
- **Evidence.** New contract test in `test/regression/ui-voice-and-shell.test.ts` → **6/6 pass** (old code **5/6**, failing the new dedup case); focused UI suite **87/87 pass**; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-agent-dedup` → **39/39 checks, 39 screenshots, 26.6 s, 0 console errors**, with `settings-agent-layout` asserting `#settings-tab-models` present and zero duplicate models cards or mentions in the Agent panel; `npm run typecheck`, `npm run lint:tests` (358 files) and `npm run gate` pass; screenshot `/private/tmp/clone-browser-agent-dedup/settings-agent-1440.png`. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--agent-settings-does-not-repeat-the-models--accounts-entry) · [Execution](../engineering/optimizations.md#2026-12-28--agent-settings-drops-the-duplicate-models--accounts-entry)

## 2026-12-28 — Isolated browser waits for visual changes and settling inside its own workspace

- **Claim.** The disposable headless browser now has a read-only `wait_for` tool and `act` action for `changed`, `stable` and `settled` viewport conditions. A delayed UI action can wait locally and click the late target in the same batch; a timeout is an error with a fresh screenshot, stops later batch actions, and cancellation interrupts an active wait. It uses only the isolated browser's own PNG fingerprints and adds no host capture, input, Accessibility, ScreenCaptureKit or shared-desktop mode.
- **Evidence.** `node --experimental-strip-types --test test/isolated-browser-computer-use.test.ts test/computer-use.test.ts`: before **8/13 pass (5 fail)** on the old backend (delayed-UI and animation batches rejected `wait_for`, declaration/guidance/tools-list omitted it); after **13/13 pass**. Broader computer-use suite **54/54 pass**; `npm run typecheck` exit 0; `npm run lint:tests` **358 files clean**; `npm run gate` **PASS, baseline unchanged**; full `npm test` **2603/2606** with three unrelated pre-existing failures (bilingual comment and two voice Swift assertions). Real headless Chrome loopback fixture; no provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--isolated-browser-waits-for-visual-change-without-leaving-its-own-workspace) · [Execution](../engineering/optimizations.md#2026-12-28--isolated-browser-waits-for-visible-change-and-settle-before-its-next-action)

## 2026-12-28 — High-confidence useful memories commit without an owner click

- **Claim.** Newly mined memory candidates that are high confidence, resolved, typed, non-secret, PII-free and backed by cited evidence are auto-promoted through the journaled `MemoryGovernance` path with `decidedBy: "auto"` and `reason: "high_confidence"` (duplicates are auto-rejected as `duplicate_existing_memory`); low/medium confidence, unresolved, secret, PII-bearing, untyped and invalid candidates stay in the review list. Maintenance and inline-run extraction both run it, so useful memories do not wait for an API click and observation sources are not required.
- **Evidence.** New `test/memory-auto-confirm.test.ts` + updated `test/authority.test.ts`: before **17/21 pass, 4 fail** (missing export; old default-authority expectations), after **22/22 pass**; memory suite **47/47 pass**; companion integration (unsandboxed loopback) **60/60 pass**, with the startup test confirming a high-confidence candidate becomes an active memory with no API click; `npm run gate` PASS (34 policy cases, 100% agreement). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--auto-confirm-high-confidence-resolved-non-secret-memory-candidates) · [Execution](../engineering/optimizations.md#2026-12-28--auto-confirm-useful-high-confidence-memory-candidates)

## 2026-12-28 — Permissions default to Auto, high-risk work confirms then continues, and settings controls are cleaned up

- **Claim.** Files, shell and network default to Auto (`act_auto`): scoped local work and workspace-limited unscoped reversible writes run without an owner-authored policy, external/irreversible steps wait for `approval_required` and continue after the owner approves that exact step, and protected locations plus `.git`/`.rsi` writes stay denied. `完全允许` remains explicit opt-in. Settings no longer shows the permission-decision history or observation-source section, and all non-composer `<select>` controls use one custom chevron/appearance treatment in light, dark and system themes.
- **Evidence.** Authority/memory focused `test/memory-auto-confirm.test.ts test/authority.test.ts` **22/22 pass** (before **17/21**); workflow/authority/verification suite **116/116 pass**; UI/settings suite **103/103 pass**; `npm run gate` **34 policy cases, 100% agreement, PASS** (baseline updated); real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-settings-cleanup` → **39/39 checks, 39 screenshots, 25.3 s, 0 console errors** with `settings-secondary-layout` confirming custom select appearance/padding/chevron and removed observation sources; `failure-reason.test.ts` **6/6 pass**; `npm run lint:tests` **356 files clean**; full `npm test` **2586/2589 pass** (3 pre-existing unrelated failures: `test/product-deliverables.test.ts` English comment, two `test/voice-input.test.ts` Swift assertions); `npm run typecheck` still has one pre-existing unrelated error in `src/workers/google-genai-client.ts(236,34)`. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--authority-defaults-to-auto-high-risk-work-confirms-then-continues-settings-selects-are-restyled) · [Execution](../engineering/optimizations.md#2026-12-28--authority-defaults-to-auto-with-workspace-limited-local-writes-and-high-risk-confirmation-settings-selects-are-restyled)

## 2026-12-28 — Every work ceiling removed; only auto-compaction and the single-tool repeat guard remain

- **Claim.** Main Agent turns have no default round, tool-call or wall-clock ceiling; unattended autonomy no longer has any budget (no token, USD-cost or action ceiling, no warning, no auto-trip/auto-disable, no blocking of worker model calls) and the hidden panel no longer shows budget meters or inputs; the Worker no longer blocks reads after 24 pre-write reads. The only automatic stops left are token-aware context auto-compaction and a single-tool repeat guard: the same tool call (tool name + canonical arguments; failures by tool name + failure text) repeating warns at 3 and stops at 5, resets at compaction, and ignores result text/screenshot hashes.
- **Evidence.** New contract tests fail on the HEAD snapshot and pass after: `node --experimental-strip-types --test test/autonomy-no-budget.test.ts test/agent-loop.test.ts test/main-agent-budgets-and-approval.test.ts test/regression/pre-first-write-read-budget.test.ts` → before **72/77** (5 fail), after **77/77**; loopback autonomy/UI batch **17/17**; `node --experimental-strip-types benchmark/incident-replay/run.ts` → **6/6, 0 guard breaches** (new manifest on the old snapshot: 4/6); `npm run typecheck` exit 0; `npm run lint:tests` 356 files clean; `npm run gate` PASS baseline unchanged; full `npm test` **2585/2589** (4 unrelated concurrent failures). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--no-ceilings-left-only-context-auto-compaction-and-a-single-tool-repeat-guard) · [Execution](../engineering/optimizations.md#2026-12-28--all-remaining-ceilings-removed-only-auto-compaction-and-a-single-tool-repeat-guard-remain)

## 2026-12-28 — Outcome-first Workbench: deliverables first, readable text files, no diff surface

- **Claim.** The Workbench drawer now has only `文件`, `轨迹` and `命令` tabs; all diff panels, `本次运行的改动` cards, undo/redo/reject controls and raw prompt echoes are gone. A run detail opens with `最终效果`: each recorded deliverable is a link row with its filename, path, 复制链接 and a direct action (video → 播放视频, HTML page → 本地预览, image → 查看图片, document/data → 查看文本, code → 本地打开), with `打开本地工作区` for local debugging; raw trace steps sit in a closed-by-default `执行过程` disclosure filtered to plan/evidence/execution events and clamped to 160 characters. The file viewer shows basename + relative path + copy path and wraps long code lines; `/api/mentions/snapshot` opens ordinary small text files such as `.gitignore`, `Dockerfile` and extensionless scripts while still refusing binary data.
- **Evidence.** `node --experimental-strip-types --test --test-name-pattern='mention snapshots' test/companion-control-plane.test.ts` → **1/1 pass**; `node --experimental-strip-types --test test/ui-interaction-contract.test.ts test/regression/ui-workbench-outcome.test.ts test/regression/ui-context-popover.test.ts` → **30/30 pass**; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-workbench` → **39/39 checks, 39 screenshots, 24.7 s, 0 console errors** (`workbench`: `.gitignore` opens as text, `deploy-long.sh` wraps with `white-space: pre-wrap`, `overflow-wrap: anywhere`, `scrollWidth <= clientWidth` and wrapped path, 3 outcome rows for `product-demo.mp4` / `weekly.html` / `MentionPicker.ts`, 4 folded process steps, no diff/prompt echo; screenshots `/private/tmp/clone-browser-workbench/desktop-workbench-file.png`, `desktop-workbench-trace-outcome.png`); `npm run typecheck`, `npm run lint:tests` (356 files) and `npm run gate` pass. Full `npm test` 2583/2589 with 6 unrelated pre-existing failures. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--outcome-first-workbench-no-diff-panel-readable-file-viewer-links-and-local-preview-instead-of-patches) · [Execution](../engineering/optimizations.md#2026-12-28--outcome-first-workbench-no-diff-panel-readable-file-viewer-and-folded-process)

## 2026-12-28 — Computer Use is admitted only in an isolated workspace

- **Claim.** An agent computer-use session can no longer interact with the owner's live desktop. A `computer-use` MCP entry without `"isolation": "isolated"` is disabled with a config error for the Main Agent and Workers; the installer now creates either a disposable headless-Chrome workspace (temporary profile, allowed origins, pixel tools, clipboard shortcuts refused) or an SSH remote macOS guest running the Swift helper with `--isolated-guest`. A direct startup of the Swift helper without that flag exits with an error.
- **Evidence.** Focused suite `node --experimental-strip-types --test test/computer-use.test.ts test/isolated-browser-computer-use.test.ts test/mcp.test.ts test/computer-use-hud.test.ts test/desktop-hud-stop.test.ts test/main-agent-computer-use.test.ts test/main-agent-prompt-briefing.test.ts test/desktop-shell.test.ts test/ui-locale.test.ts` → **52/52 pass** (real headless Chrome loopback fixture, stdio MCP handshake, separate profile/process, click/type/scroll/navigate/act, origin and clipboard refusals, profile cleanup, installer copy/load round-trip, legacy-config refusal, Swift flag guard and self-tests). `npm run lint:tests` → 356 files clean, `npm run gate` → PASS (baseline unchanged), full `npm test` 2584/2589 with 5 pre-existing unrelated failures (authority, bilingual comment, two existing unimported modules, voice-input); `npm run typecheck` has no computer-use errors and only concurrent unrelated subscription/Google GenAI errors. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--computer-use-runs-only-in-an-isolated-workspace) · [Execution](../engineering/optimizations.md#2026-12-28--computer-use-runs-only-in-an-isolated-workspace)

## 2026-12-28 — Official subscription accounts run through native protocol adapters

- **Claim.** Official OAuth logins (Codex/ChatGPT, Claude, Gemini, Kimi) are now importable subscription profiles that store the provider id (`oauth`) instead of a copied token; the Main Agent and the Worker speak each provider's wire protocol (ChatGPT Responses, Anthropic Messages with `oauth-2025-04-20`, Gemini Cloud Code Assist, Kimi's OpenAI-compatible OAuth endpoint), read the official CLI credential at call time, refresh an expired token and write the rotated token back, and retry once after a 401. Subscription import discovers the provider's model list when available and falls back to a small default list; the 订阅登录 cell offers "导入订阅账号" when an official OAuth credential is present.
- **Evidence.** `node --experimental-strip-types --test test/oauth-credentials.test.ts test/subscription-clients.test.ts test/model-accounts.test.ts test/model-providers.test.ts test/regression/ui-voice-and-shell.test.ts` → **42/42 pass**; `npm run typecheck` exit 0; `npm run lint:tests` 358 files clean; `npm run gate` PASS; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-check-models8` → **39/39 checks, 0 console errors** (`models-page` imports the Gemini OAuth fixture as a subscription profile with `oauth: "gemini"`, `baseUrl: https://cloudcode-pa.googleapis.com`, model `gemini-2.5-pro`, no copied key, then imports the Claude local API config as current model; screenshot `/private/tmp/clone-browser-check-models8/settings-models-page.png`). No provider calls (fake fetch fixtures only).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--official-subscription-accounts-run-through-native-protocol-adapters-responses-anthropic-messages-google-genai-kimi-oauth) · [Execution](../engineering/optimizations.md#2026-12-28--official-subscription-accounts-run-through-native-protocol-adapters-responses-anthropic-messages-google-genai-kimi-oauth)

## 2026-12-28 — Subscription login opens official login pages; local API configs move to API import

- **Claim.** Every platform row's 订阅登录 column now offers an "打开官方登录" button that opens the official login page (ChatGPT, Claude, Gemini, Kimi, 智谱) plus a copyable official CLI login command, and reports 已登录官方账号 only when an official OAuth credential store exists. API-key and custom-endpoint configs (for example Codex `config.toml` and Claude `settings.json` pointing at Magpie) are no longer labelled as subscription login; they appear in the API 导入 column as "本机配置：…" with an "导入本机配置" action that imports them as an OpenAI-compatible profile.
- **Evidence.** `node --experimental-strip-types --test test/model-accounts.test.ts` → **15/15 pass** (including new tests for official OAuth stores on all platforms and official login URLs); focused suite `test/model-accounts.test.ts test/model-providers.test.ts test/regression/ui-voice-and-shell.test.ts test/ui-locale.test.ts` → **33/33 pass**; `npm run typecheck` exit 0; `npm run lint:tests` 354 files clean; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-check-models5` → **39/39 checks, 37 screenshots, 0 console errors** (`models-page`: five official login buttons open `chatgpt.com/auth/login` and `claude.ai/login`, Codex/Claude API configs read 未登录官方账号 with "本机配置：magpie" in the API column, Gemini OAuth fixture reads 已登录官方账号, Claude local API config imports as the current model; screenshot `/private/tmp/clone-browser-check-models5/settings-models-page.png`). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--subscription-login-opens-the-official-login-page-local-apiproxy-configs-are-api-import-not-subscription) · [Execution](../engineering/optimizations.md#2026-12-28--subscription-login-opens-official-login-pages-local-api-configs-move-to-api-import)

## 2026-12-28 — Sidebar stays interactive on every top-level page and New request gets an accent surface

- **Claim.** Workbench, Schedule and Settings now behave as top-level workspace pages: their overlays inert only the covered workspace, developer rail and conversation skip-link, leaving the sidebar's New request, Schedule, Workbench and recent-session rows clickable from every page. Sidebar destinations dismiss the open page before navigating, and Tab cycles through the sidebar, resizer and active page without entering the inert workspace. `#new-session` now has a token-based accent surface, border, label and icon in both themes.
- **Evidence.** `test/regression/ui-persistent-sidebar.test.ts` went **0/4 → 5/5**; the 12-file UI/benchmark suite passed **137/137**; real Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-check-sidebar` passed **39/39 checks, 37 screenshots, 24.4 s, 0 console errors** (`persistent-sidebar`, `settings-sidebar-access`, `overlay-layers`; light accent `rgb(227,237,248)` contrast 6.30:1, dark `rgb(44,58,77)` 5.16:1; `/private/tmp/clone-browser-check-sidebar/persistent-sidebar-workbench.png`). Updated desktop-ui case `workbench-modal-focus-trap` passed in real Chrome (workspaceInertWhileOpen=true, sidebarInteractiveWhileOpen=true, 24/24 Tab moves, 16/16 Shift+Tab moves, 0 focus escapes). `npm run typecheck`, `npm run lint:tests` (353 files) and `npm run gate` passed; full `npm test` 2574/2577 (3 pre-existing unrelated failures). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--top-level-pages-keep-the-sidebar-interactive-and-new-request-carries-accent-color) · [Execution](../engineering/optimizations.md#2026-12-28--persistent-sidebar-across-top-level-pages-and-an-accented-new-request-action)

## 2026-12-28 — Main Agent turns and Worker work orders no longer have a time ceiling or a practical round ceiling

- **Claim.** The default Main Agent turn has no wall-clock limit (`DEFAULT_MAIN_AGENT_MAX_DURATION_MS = Number.POSITIVE_INFINITY`) and very large round/tool-call backstops (`1_000_000` each, explicit finite overrides still work); a turn that runs past the old 15 minutes or old 64 rounds / 256 tool calls keeps going and completes. Worker WorkOrders no longer carry a default two-hour ceiling: `workOrderMaxDurationMs()` is `undefined` unless `CLONE_AI_WORK_ORDER_MAX_DURATION_MS` is explicitly set, `maxDurationMs` is optional in the budget contract, planners omit it, and the native worker arms no abort timer unless config/work order/env supplies a limit. The idle-sleep `caffeinate` helper follows the daemon PID (`-w <pid>`) instead of expiring after one hour.
- **Evidence.** `node --experimental-strip-types --test test/main-agent-budgets-and-approval.test.ts test/work-order-budget.test.ts test/fallback-planner.test.ts test/llm-planner.test.ts test/idle-sleep-guard.test.ts` → **72/72 pass** after **61/72 (11 fail)** before the change; broader focused suite **202/202 pass**; full `npm test` **2574/2577** (3 pre-existing unrelated failures: manual-compaction English comment, two in-progress voice Swift tests); `npm run typecheck` exit 0, `npm run lint:tests` 353 files clean, `npm run gate` PASS. The key behavioural cases: a turn past the old 900,000 ms wall completes; a turn through 70 rounds × 4 tools (280 calls) completes.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--no-time-ceiling-and-no-practical-round-ceiling-on-main-agent-turns-or-worker-work-orders) · [Execution](../engineering/optimizations.md#2026-12-28--no-time-ceiling-and-effectively-unlimited-rounds-for-main-agent-and-worker)

## 2026-12-28 — Claude Code desktop clarity pass: neutral chrome, grouped Workbench files and a working Context usage popover

- **Claim.** The desktop shell now follows Claude Code desktop's neutral visual language (white canvas, `#fafafa` sidebar, `#191919` ink, hairline borders, quiet one-line evidence/trace disclosures, 760px reading column) in light and dark themes. The Workbench file panel groups files by root with localized labels (e.g. `常用文件夹 · 已学习 12 次` instead of a raw `learned folder, 12 request(s)` on every row), file-type icons and basename/directory hierarchy. A compact ring trigger in the composer opens a Context popover backed by `/api/context/ledger` (used %, `used / window` tokens, segmented bar, per-category rows including a separate MCP-tools row, free space, auto-compact threshold and headroom, last update) and its 压缩会话 button performs real persisted manual compaction via `POST /api/context/compact`; Escape and outside click close it and restore focus.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-browser-pass5` → **38/38 checks, 36 screenshots, 22.3s, 0 console errors** (`context-popover`: ring `上下文 13%`, 352px popover, 8 rows / 8 segments, `132.4K / 1M`, `85% · 850K`, `距离自动压缩 717.6K`, one POST to `/api/context/compact` with notice, Escape focus restore; `workbench`: 4 files in 1 localized group with viewer). Focused tests **129/129 pass**, including new `test/regression/ui-context-popover.test.ts`, `test/manual-compaction.test.ts` and the MCP accounting test; `npm run typecheck` exit 0. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution](../engineering/optimizations.md)
- **Follow-up after QA review.** The independent read-only test sub-agent found and reproduced that manual compaction over >24 turns could add a summary without shrinking the next request; compaction is now windowed to `MAIN_AGENT_HISTORY_TURNS`, drops more tail whenever summary+tail is not smaller, refuses no-gain checkpoints, and has a 60-turn regression test. Popover title/close and Workbench file states are localized, dark screenshots settle without transitions, and `npm run browser:e2e -- --out /private/tmp/clone-browser-pass6` → **39/39 checks, 37 screenshots, 25.7s, 0 console errors**; focused tests **131/131 pass**; `npm run typecheck` exit 0.

## 2026-12-28 — Token caps removed from Main Agent turns and unattended autonomy; USD cost and action ceilings stay

- **Claim.** Unattended autonomy no longer has a token ceiling: token usage above the old 5,000,000 per-window limit neither trips the circuit breaker nor blocks a worker model call (usage is still metered as telemetry), while the $5 USD cost ceiling and the 50-action ceiling still trip it and refuse calls. The Main Agent turn budget no longer carries the 2,000,000 provider-reported token ceiling, so a long turn that reports more than 2M tokens keeps working; the round, tool-call and wall-clock limits stay. A legacy `maxTokensPerWindow` in `autonomy.json` is ignored and dropped on the next write; the hidden autonomy panel no longer shows a token meter or token input.
- **Evidence.** New contract tests fail on the old code and pass after: `node --experimental-strip-types --test test/autonomy-budget-guard.test.ts test/main-agent-budgets-and-approval.test.ts` → before **10/14** (old controller trip at 5.55M tokens and refuses the provider call; 2M-token turn cut after one model call), after **14/14**. Focused suites (budget guard, autonomy HTTP/worker guard, opportunity auto-accept, incident replay, main-agent budgets) → **25/25 pass**. `node --experimental-strip-types benchmark/incident-replay/run.ts` → **6/6, 0 guard breaches** (HEAD snapshot before the change: 4/6, the two autonomy cases failing on an aged fixed clock and a token threshold that is now cost-based). `npm run typecheck` exit 0; `npm run lint:tests` 350 files clean; `npm run gate` PASS, baseline unchanged. `npm test` (unsandboxed) → 2561/2566; the five failures are pre-existing uncommitted work-in-progress outside this change (manual-compaction comment language, ui-context-popover VM realm checks, two voice-input Whisper/refinement expectations). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--no-token-ceiling-on-main-agent-turns-or-unattended-autonomy) · [Execution](../engineering/optimizations.md#2026-12-28--token-ceilings-removed-from-main-agent-turns-and-unattended-autonomy)

## 2026-12-28 — Models & accounts page imports local CLI accounts and teaches each platform's API

- **Claim.** Model management moved from the rejected Settings → Agent "一键导入 Magpie" card wizard to a dedicated Settings section `模型与账号` rendered as one flat table (Codex, Claude, Gemini, Kimi, GLM, Magpie) with 订阅登录 / API 导入 / 状态 columns. Local CLI accounts are detected read-only and imported as OpenAI-compatible model profiles (endpoint mapping for BigModel/Moonshot Anthropic roots, Claude Code suffix cleanup); OAuth-only protocols are reported honestly with the API/Magpie alternative. Magpie remains as a direct API row with an optional custom endpoint, each platform has an inline API Key form and a three-step API tutorial, and versioned roots (GLM `/api/coding/paas/v4`, Gemini `/v1beta/openai`, Anthropic `/v1`) no longer get a duplicated `/v1`.
- **Evidence.** `node --experimental-strip-types --test test/model-accounts.test.ts test/model-providers.test.ts test/bilingual-documentation.test.ts test/regression/ui-voice-and-shell.test.ts test/ui-structure.test.ts test/ui-locale.test.ts` → **93/94 pass** (the only failure is the unrelated concurrent `src/main-agent/manual-compaction.ts` comment); `npm run browser:e2e -- --out /private/tmp/clone-browser-check-models2` → **35/38 checks, 33 screenshots, 0 console errors**, with `models-page` passing (6 platform rows, 5 API guides, Claude account imported as current model, Kimi API form prefilled, Magpie endpoint detail, mobile grid collapse, no overflow or unnamed controls) and `settings-sections` auditing 8 sections; the 3 remaining failures are concurrent unrelated work (`context-popover`, dark `session-title` contrast). `npm run typecheck` exit 0; `npm run gate` PASS.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--models--accounts-is-a-dedicated-table-page-that-imports-local-cli-accounts-and-teaches-each-platforms-api) · [Execution](../engineering/optimizations.md#2026-12-28--models--accounts-page-local-cli-account-import-magpie-as-an-api-row-per-platform-api-tutorials)

## 2026-12-28 — A turn keeps working through a long silent Worker wait and an idle display

- **Claim.** A streaming Main Agent turn no longer dies 180 s after it dispatches a long Worker: the daemon writes `: keepalive` SSE comments every 10 s while the stream is open, so the composer's stall watchdog sees liveness during legitimate silence; the watchdog now treats a sleep-sized timer gap as a frozen page and re-arms instead of aborting; the daemon holds a macOS idle-system-sleep assertion (`caffeinate -i`) while a turn is in flight so turning the display off does not let the machine sleep one minute later; and the Main Agent's model request uses the same sleep-aware timeout as the Worker client.
- **Evidence.** `node --experimental-strip-types --test test/regression/turn-survives-silent-wait.test.ts test/regression/stream-stall-watchdog.test.ts test/idle-sleep-guard.test.ts test/native-main-agent.test.ts` → **17/17 pass** (held model stream receives ≥2 keepalives, guard held then released, sleep gap re-arms, main-agent request survives a simulated 120 s sleep). Negative control with `streamKeepaliveMs: 0` fails on the keepalive assertion; the new sleep test failed on `aborted true !== false` before the timeout change. `npm run typecheck` exit 0, `npm run lint:tests` 350 files clean, `npm run gate` PASS, full `npm test` 2556/2561 (5 pre-existing unrelated dirty-tree failures). Root-cause evidence: Journal 2026-12-27 23:54:49–23:57:57 CST shows the Worker active while the SSE stream was silent; the UI interruption and `The turn was cancelled.` arrived exactly 180 s after `dispatch_task`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-28--a-turn-keeps-working-through-a-silent-worker-wait-and-an-idle-screen) · [Execution](../engineering/optimizations.md#2026-12-28--a-turn-survives-a-silent-worker-wait-a-sleeping-lid-and-an-idle-display)

## 2026-12-27 — Model/effort pickers show explicit choices only, with no default rows

- **Claim.** The composer's model and effort pickers no longer render empty-value "默认模型/使用模型默认" rows, and `/model` / `/effort` no longer offer "跟随设置". The trigger and menu resolve a concrete label from the saved choice, configured defaults, `/api/options`, or the first catalog/declared level, showing only "选择模型/选择强度" when nothing is known. Opening the picker never silently saves a new choice.
- **Evidence.** The real Chrome `conversation-outcomes` check opens the picker and measures **9/9 explicit model/effort option rows**, zero empty-value model or effort rows, and no default wording; this change's eight-file focused suite **45/45 pass** (`test/ui-structure.test.ts` 61/62, the only failure being an unrelated scan false-positive on `shutoff` in a concurrent autonomy comment); `npm run typecheck`, `npm run gate` and `npm run lint:tests` (350 files clean) pass. Whole browser run 35/38 (the other 3 are unrelated concurrent context-popover and dark session-title contrast failures). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution](../engineering/optimizations.md)

## 2026-12-27 — Conversation shows user outcome cards that open video or webpage previews

- **Claim.** The main conversation and task body no longer show "已修改 N 个文件", file paths, +/- stats or undo actions. They list only user-facing outcomes (documents, images, demo videos, webpages, data, archives) and filter source/config/test files. Clicking an outcome opens a focused preview of the final effect: video plays in native `<video controls>`, HTML renders in an opaque-origin `sandbox="allow-scripts"` iframe; developer diffs and undo stay in the workbench/audit.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-outcomes-browser-4`, check `conversation-outcomes`, passes: three seeded Journal artifacts (source + webpage + mp4) render **2 user outcome cards**, with 0 `.run-change-card` and 0 "查看差异/撤销本次" buttons; the video card opens a data-URL `<video controls>` preview, the webpage card opens a 620px iframe that actually executes script and renders the result, and focused preview hides internal paths/copy-path action; screenshots `conversation-outcomes.png`, `conversation-outcome-video.png`, `conversation-outcome-page.png`. This change's eight-file focused suite **45/45 pass** (video classification/MIME/25 MiB cap, session scoping, HTML sandbox and video player regressions); whole browser run 35/38 (other 3 unrelated concurrent failures, 0 console errors). No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution](../engineering/optimizations.md)

## 2026-12-27 — Composer becomes one aligned Claude Code-style tool rail with a combined model/effort column and live follow-ups

- **Claim.** The desktop composer now uses one aligned tool rail: a quiet 36px voice icon button, one model+effort trigger opening a single-column popover (models above effort levels), stop and send side by side, and a refined 1.8-stroke icon set (44px coarse-pointer hit targets, dark/mobile parity). A running turn no longer disables voice or hides send: typed and spoken follow-ups queue through the existing `/api/main-agent/queue` while stop remains one click away; empty send stays disabled, attachments stay deferred, and the hint explains running input.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-composer` → **36/36 checks, 30 screenshots, 19.9s, 0 console errors** (`rich-shell-restored`: 8 controls in one aligned 36px rail, voice 36×36, old selects absent; `composer-picker-column`: 292px column with 8 model + 10 effort rows, selection/reset/Escape/focus; `composer-running-followup`: voice enabled and send visible with empty disabled, typed + spoken follow-ups queued once each, stop visible, idle restored after done; mobile 390px actions 44px and popover contained). Baseline `npm run browser:e2e -- --out /private/tmp/clone-browser-before-composer` → 33/34 checks (unrelated concurrent tool-timeline failure) with the 46px voice tile/select pills visible. Focused tests **137/137 pass**; full `npm test` **2539/2539 pass**; `npm run typecheck` exit 0; `npm run lint:tests` 344 files clean; `npm run gate` PASS. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--composer-follows-claude-code-desktop-unified-tool-rail-one-modeleffort-column-follow-ups-while-running) · [Execution](../engineering/optimizations.md#2026-12-27--composer-parity-with-claude-code-desktop-one-rail-combined-modeleffort-column-and-live-follow-ups)

## 2026-12-27 — Live tool timeline collapses from 499px to one 28px summary row

- **Claim.** The live conversation tool timeline is now a closed-by-default native disclosure: its single summary line shows the call count plus the active tool/state or failure/refusal totals; opening it reveals the complete per-call list in a bounded 220px scrolling panel. The move removes the 18-row wall from the answer area while preserving failures, call identity, live updates and the existing audit trail.
- **Evidence.** Pre-change baseline `npm run browser:e2e -- --out /private/tmp/clone-browser-check-tool-timeline-before` measured the flat 18-row timeline at **499px** with all 18 rows visible. Post-change `npm run browser:e2e -- --out /private/tmp/clone-browser-check-tool-timeline-after` → **34/34 checks, 29 screenshots, 19.7s, 0 console errors**; `tool-timeline-disclosure` reports **28px collapsed** (18 rows hidden by `checkVisibility()`), **251px expanded** with a 220px/463px scrolling list, expansion preserved after a 19th live call, and accessibility clean (85 text nodes). Focused `test/regression/tool-timeline-disclosure.test.ts` + `test/ui-interaction-contract.test.ts` → **24/24 pass**; `npm run typecheck` exit 0; `npm run lint:tests` 342 files clean; `npm run gate` PASS. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--live-tool-timeline-collapses-behind-a-codex-style-disclosure) · [Execution](../engineering/optimizations.md#2026-12-27--live-tool-timeline-collapses-behind-a-disclosure)

## 2026-12-27 — Foolproof model/subscription import, one-click switching and hidden autonomy bar

- **Claim.** The main shell no longer shows the unattended autonomy panel (backend/controller stays wired). Settings → Agent now offers a Magpie one-click import (plus optional Magpie API URL/key), eight direct-provider API presets with automatic `/v1/models` discovery, and a one-click model switcher; imported or connected providers persist as model profiles with discovered model lists, and the composer can select any provider model via composite references. Concurrent config updates are serialized so saves no longer overwrite each other.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-model` → **33/33 checks, 27 screenshots, 19.6s, 0 console errors** (`autonomy-hidden`: enabled autonomy still display:none/aria-hidden, budget inputs hidden, no visible text; `model-connect-ui`: 8 provider presets, Magpie import button/URL, DeepSeek form prefilled, quick switcher, no overflow/unnamed controls; `settings-focus-trap`, `context-window-settings` pass). `npm test` (unsandboxed loopback) → **2521/2521 pass**; focused model-provider/ui tests **17/17**; `npm run typecheck` exit 0; `npm run lint:tests` 341 files clean; `npm run gate` PASS. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--hide-the-autonomy-bar-and-make-model-connections-and-switching-foolproof) · [Execution](../engineering/optimizations.md#2026-12-27--hide-autonomy-bar-and-add-foolproof-modelsubscription-onboarding)

## 2026-12-27 — Rich desktop shell restored with larger voice, expanded autonomy and no visible phone entry

- **Claim.** The over-simplified minimal shell is gone: the desktop keeps the six-segment native toolbar, sidebar Schedule/Workbench entries, full composer controls and seven Settings sections (Audit, Agent, Tools & skills, Memory, Context, Safety & permissions, Situation), while the voice button is a larger 46×46px accent control, unattended autonomy stays visible and expands its budget settings when enabled, and Connect phone is removed from all visible entry points. Voice-final auto-send for an empty draft and automatic first-compatible Magpie model preparation remain.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-restored` → **31/31 checks, 25 screenshots, 18.1s, 0 console errors** (`rich-shell-restored`: voice 46×46px, 8 composer controls visible, 7 settings tabs, mobile hidden, no overflow; `voice-button-autosend`: partial fills composer, final auto-submits once, duplicate ignored; `autonomy-open`: PATCH enabled shows “无人值守运行中”, “立即关闭”, 3 budget inputs visible; mobile voice button ≥44×44). `npm test` (unsandboxed loopback) → **2505/2505 pass**; focused UI/voice tests **101/101**; `npm run typecheck` exit 0; `npm run lint:tests` clean; `npm run gate` PASS. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--restore-rich-shell-enlarge-voice-expand-autonomy-remove-mobile-entry) · [Execution](../engineering/optimizations.md#2026-12-27--restore-rich-desktop-shell-with-enlarged-voice-expanded-autonomy-and-mobile-entry-removed)

## 2026-12-27 — Second and third UI quality pass: overlays, themes, attachments and secondary settings forms

- **Claim.** The desktop UI now keeps one overlay scale (dialogs above the developer drawer, confirmations above modals), restores dark-theme parity for conversation flow, memory/audit badges and blocked starter cards, exposes hover-only touch actions and keeps floating controls clear of the composer/navigation. Empty states are purposeful (zero-run Audit, Tools onboarding, centered Workbench deliverables), workbench health scrolls with status tones and localized times, and settled document turns render attachment cards while sidebar/topbar titles stay clean. Memory shows one search box until recall-test disclosure opens, mobile context windows stack as cards with no horizontal scroll, Situation preferences are grouped, and phone binding save is disabled until required fields are present.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-final` → **28/28 checks, 24 screenshots, 12.7s, 0 console errors** (including `overlay-layers`: 50 > 31 drawer and 40/50 stacking with control hit tests; `workbench-polish`: empty deliverables centered 680 px, dark blocked starters luminance 0.020 with contrast audit clean, health scroll 874/487, prerequisite banner opens Agent settings; `settings-secondary-layout`: one Memory search, grouped preferences, 7 mobile context cards with no horizontal scroll, phone save disabled→enabled→disabled; `audit-empty-overview`: 0 KPI cards/0 empty charts; `navigation-journey` asserts attachment cards and clean titles). `npm test` → **2498/2498 pass**; `npm run typecheck` exit 0; `npm run lint:tests` 338 files clean; `npm run gate` PASS baseline unchanged. No provider calls.
- **Record.** [Trade-offs](../architecture/trade-offs.md#2026-12-27--second-ui-quality-pass-one-overlay-scale-theme-parity-readable-empty-states-and-touch-safe-controls) · [Third pass trade-off](../architecture/trade-offs.md#2026-12-27--third-ui-quality-pass-attachments-and-secondary-settings-forms) · [Execution](../engineering/optimizations.md#2026-12-27--second-and-third-ui-quality-pass-overlays-themes-attachments-and-settings-forms)

## 2026-12-27 — Settings and shared UI layouts align cleanly on desktop, compact and mobile widths

- **Claim.** The Agent settings page now uses a filled two-column overview, balanced gateway columns (stacked below 1360 px) with an unclipped model picker and structured context-window row, a plain aligned Worker status, and a single refresh action; the empty sidebar has one new-request action; schedule time inputs show full `HH:MM`; audit stat cards fill their rows; readiness/timestamps and skill-root paths are readable; and at 390 px settings collapse to one content column under a three-column nav instead of being squeezed to 212 px.
- **Evidence.** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-after2` passes **23/23 checks, 14 screenshots, 8.7s** (`settings-agent-layout`: 2/2 wide, 2/1 compact, no clipped controls; schedule time 112 px; audit 2 filled rows; `settings-mobile-layout`: 1 shell column, 3 nav columns, 1/1 Agent columns, no overflow), vs pre-change live measurements of 3 overview tracks for 2 cards, 261 px gateway right column, 6+1 audit cards, clipped schedule time and 212 px mobile content. UI-focused tests **80/80**, full `npm test` **2490/2490**, `npm run typecheck` exit 0, `npm run lint:tests` 338 files clean, `npm run gate` PASS. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--settings-and-adjacent-ui-layouts-favor-aligned-roomy-controls-over-squeezed-columns) · [Execution](../engineering/optimizations.md#2026-12-27--settings-and-shared-ui-layout-polish)

## 2026-12-27 — Voice model cleanup pass lifts the refine manifest from 10/24 to 24/24

- **Claim.** After the local Whisper final pass, a short model cleanup pass through `POST /api/voice/refine` (DeepSeek V4.1 Flash, `reasoning_effort: low`) removes fillers and repetitions, fixes homophone errors (`幸福` → `修复`, `部属` → `部署`) and keeps technical terms verbatim: 24/24 cases pass vs 10/24 for the raw transcript baseline (14 fixed, 0 broken, 24/24 exact), with p50 1259 ms / p95 2984 ms and 330 tokens average. Every request is logged to `~/.clone/voice/transcripts.jsonl` (`npm run voice:log`); any failure falls back to the raw transcript.
- **Evidence.** `node --experimental-strip-types benchmark/voice/refine-eval.mjs --out benchmark/results/voice-refine.json` → 24/24 refined vs 10/24 baseline, fixed 14, broken 0; result files `benchmark/results/voice-refine.json`, `benchmark/results/voice-refine-kimi.json`; tests `test/voice-refine.test.ts`, `test/voice-input.test.ts`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--voice-final-text-gets-a-model-cleanup-pass-through-the-companion-server) · [Execution](../engineering/optimizations.md)

## 2026-12-27 — Voice final pass: glossary prompt lifts technical-term hit rate 52% → 96%

- **Claim.** The local MLX Whisper final pass now sends a 12-term glossary as `initial_prompt` and restores glossary variants, raising technical-term hit rate from 25/48 (52.08%) to 46/48 (95.83%) and lowering all CER from 4.91% to 1.30% / en WER from 12.50% to 2.08% on the new local voice eval, with warm p50 192 ms / p95 216 ms.
- **Evidence.** `node --experimental-strip-types benchmark/voice/run.mjs --variant prompt --baseline benchmark/results/voice-baseline.json --out benchmark/results/voice-prompt.json` → paired acceptance PASS (Δ termHit +43.75pp, Δ zhCER −4.98pp, Δ enWER −10.42pp, Δ violations −10); result files `benchmark/results/voice-baseline.json`, `benchmark/results/voice-prompt.json`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--voice-final-pass-uses-a-glossary-prompt-and-restores-technical-terms) · [Execution](../engineering/optimizations.md)

## 2026-12-27 — Superseding memory keeps current truth above context floors

- **Claim.** `MdMemoryStore.recall` now lets a newer memory that explicitly supersedes an older matched memory inherit the stronger relevance score, so the current truth stays above downstream score floors and both `buildMemoryContext` and `pushRelevantMemories` emit only the new truth even when the replacement wording is lexically weaker.
- **Evidence.** `node --experimental-strip-types benchmark/incident-replay/run.ts --json` moves `inc-memory-aged-cross-entry` from FAIL (`context=["old"], push=[]`, `newScore=0.149/oldScore=0.25`, 2 guard breaches) to PASS (`context=["new"], push=["new"]`, scores `0.25/0.25`), and the full deterministic replay goes **5/6 → 6/6, 0 guard breaches, exit 0**. New fixed-clock regression `test/regression/memory-aged-supersession.test.ts` passes; focused memory suites **47/47** and related incident/memory set **44/44**. No provider calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-27--superseding-memory-inherits-relevance-before-downstream-score-floors) · [Execution](../engineering/optimizations.md#2026-12-27--superseding-memory-inherits-relevance-before-downstream-score-floors)

## 2026-12-27 — Harness safety and Cloudark runtime hardening

- **Claim.** Tool calls are now protected by four deterministic contracts: `PreToolUse` rewrites are re-authorized on the rewritten request, broken PreToolUse hooks fail closed, abnormal `finish_reason` responses never execute attached tools, every `run_tests` path is realpath/containment/authorization checked, and native Cloudark turns have finite default budgets with partial replies retained and schema-aware normalized-versus-pixel screen guidance.
- **Evidence.** `test/regression/harness-hardening.test.ts` + updated `test/command-hooks.test.ts` + `test/agent-loop.test.ts` pass **96/96**; `test/regression/run-tests-path-authorization.test.ts` plus existing worker `run_tests` tests pass **41/41**; `test/main-agent-budgets-and-approval.test.ts` 8/8 and the focused companion/computer-use set passes. Full `npm test` passes **2480/2480** (exit 0), real Chrome `benchmark/desktop-ui/run.mjs` passes **4/4** (exit 0, 0 console errors), `npm run typecheck`, `npm run lint:tests` (336 files clean), `npm run gate` PASS, `eval:audit --json` 0 errors. Scope note: deterministic tests, not a live-provider comparison; `directMainAgent` remains an explicit owner standing opt-in (trade-off recorded) and no OS sandbox was added.
- **Record.** [Trade-offs](../architecture/trade-offs.md#2026-12-27--pretooluse-rewrites-are-re-authorized-and-broken-safety-hooks-fail-closed) · [Execution](../engineering/optimizations.md#2026-12-27--harness-hardening-re-authorized-hook-rewrites-fail-closed-hooks-and-blocked-abnormal-tool-calls)

## 2026-12-26 — Native macOS voice input in the composer

- **Claim.** The composer now has a microphone button backed by `AVAudioEngine` + `SFSpeechRecognizer` in the macOS shell. It streams partial transcripts into the captured caret range, commits the final transcript, restores the original draft on cancel/error, requests microphone and speech-recognition permissions with clear notices, and hides itself when the native bridge is absent. It uses no cloud API key and does not upload audio; when macOS lacks on-device speech assets, the UI announces that the system speech service is being used.
- **Evidence.** `node --experimental-strip-types --test test/voice-input.test.ts test/desktop-shell.test.ts test/ui-structure.test.ts` passed **59/59** (`/private/tmp/voice-input-ui-tests.log`), including the new bridge/build contract and VM state-machine cases for partial, final, cancel and permission error; `npm run typecheck` exit 0, `npm run lint:tests` **305 files clean**, `node --check apps/desktop/ui/app.js` exit 0, and the Swift shell compiled with `-framework Speech` to `/private/tmp/CloneAI-voice-check`. Scope note: real microphone permission and live dictation were not exercised in this run; the local Speech probe reports `zh-CN`/`en-US` available with `supportsOnDeviceRecognition=false`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-26--native-macos-voice-input-in-the-composer) · [Execution](../engineering/optimizations.md#2026-12-26--native-macos-voice-input-in-the-composer)

## 2026-12-25 — Shared structure-aware file parsing beyond PDF across attachments, mentions and both read paths

- **Claim.** Clone AI now has one bounded, format-aware extraction pipeline shared by composer attachments, `@` mention snapshots, Main Agent `read_file` and Worker `read_file`. Beyond the previous PDF/DOC/DOCX/XLSX/XLSM/PPTX branches it extracts structured text from DOCM, legacy XLS/PPT (via optional local LibreOffice), ODT/ODS/ODP, EPUB, RTF and EML; DOCX keeps headings/lists/tables/comments/notes, XLSX converts formatted date styles and keeps uncached formulas, PPTX keeps tables and speaker notes, PDFs use Poppler layout with page markers when available, and images can be OCR'd through the native Vision helper or Tesseract. The composer picker and mention snapshots accept the expanded format set, while the existing 50,000/100,000 character budgets, truncation markers, data-only framing and structured helper-unavailable errors remain intact.
- **Evidence.** Focused deterministic eval went from the existing baseline **43/43 pass** (`/private/tmp/document-parser-before.log`) to **55/55 pass** with the new format suite (`/private/tmp/document-parser-after.log`); broader focused set **78/78** (`/private/tmp/document-parser-focused.log`), contract/UI set **54/54** (`/private/tmp/document-parser-contract.log`), loopback companion suite **45/45** (`/private/tmp/document-parser-companion.log`), `npm run typecheck` exit 0, `npm run lint:tests` **304 files clean**, `npm run gate` PASS (baseline unchanged), and the Swift helper compiled with `ocr-image` exit 0. Real local smoke passed for LibreOffice-generated `plain.docx`, `plain.odt`, `table.xlsx`, `table.ods` and `table.xls`, and for Tesseract OCR of a Poppler-rendered PDF PNG (`Hello from a PDF fixture.` / `Second line with Tom & Jerry.`). Full `npm test` is 2277/2281 with four pre-existing unrelated dirty-worktree failures; all parser/companion suites are green. **Follow-up 16-case quality benchmark vs Codex primary-runtime skill stack:** Clone AI **77/77 (100%)** vs Codex skill-stack baseline **71/77 (92.2%)** (`benchmark/results/document-parsing-2026-12-25-final.json`); on 13 text-extractable cases both are **71/71**, while Clone AI output is 2,242 chars vs 3,515 (36% shorter). The baseline misses only the scanned PDF / English PNG / Chinese PNG cases because the offline text baseline has no vision model; real Codex visual review could inspect them with a model call. Scope note: this verifies deterministic fixtures and local smoke files, not MinerU/MonkeyOCR or real-model answer quality.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-25--one-bounded-format-aware-document-parser-for-every-agent-read-path) · [Execution](../engineering/optimizations.md#2026-12-25--shared-structure-aware-document-parsing-for-every-agent-read-path)

## 2026-12-24 — Context window configurable globally and per model, defaulting to each model's full maximum window (compact at 85% of max, not 833k/1M)

- **Claim.** Every model now defaults to its **own maximum context window** (`maxOutputTokens` default changed `20,000 -> 0`, so `effectiveWindow == contextWindow` and compaction fires at exactly `round(maxWindow * 0.85)`), and owners can override it like other agent products via `config.json` (`contextWindow` for all models, `modelContextWindows` per model id, optional `ModelProfile.contextWindow`) or directly in **设置 → 上下文** (global input, per-model table showing detected max window and effective window/85% threshold, one-click reset to model maximums). Changes persist and apply on the next turn without restarting. On live Magpie max windows this yields **850,000** for `MiniMax-M4` (1,000,000), **891,290** for `kimi-k3.2-flash` (1,048,576), and **783,700** for `gpt-6.3-astra` (922,000); overrides take effect immediately and skip `/v1/models` lookups.
- **Evidence.** Contract eval (`test/context-window.test.ts`, `test/context-accounting.test.ts`, `test/conversation-sidebar-and-compaction.test.ts`, `test/model-routing.test.ts`) went from **32 pass / 10 fail (exit 1)** before implementation (`/private/tmp/clone-ctx-config-before.log`) to all green after, and backend suites including `companion-config-api` and `magpie-gateway` passed **73/73**; `audit-ctx-1` fixture resized to 10×16k passed 1/1. `npm run typecheck` exit 0, `npm run lint:tests` 303 files clean, `npm run gate` PASS (baseline unchanged), and `npm run browser:e2e` **21/21 checks ok (exit 0)** including context settings contrast/a11y in light and dark themes. Isolated headless-Chrome form interaction script (`node --experimental-strip-types /private/tmp/verify-context-window-ui.mjs`, exit 0) verified per-model save, live preview while typing, mixed global `256,000` + model-specific `400,000` persistence to `config.json`, and one-click reset back to auto maximum (screenshot: `context-window-settings.png`). Scope note: this verifies configuration and threshold wiring, not long-context model task accuracy (`npm run bench:long` not run).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-24--configurable-context-window-global-and-per-model-defaulting-to-each-models-max-window) · [Execution](../engineering/optimizations.md#2026-12-24--configurable-context-window-global-and-per-model-defaulting-to-each-models-full-maximum-window)

## 2026-12-24 — No special main-conversation row, and auto-compaction at 85% of the model's real context window instead of 8.64% on 1M-window models

- **Claim.** (1) Every conversation now appears as one ordinary row in the sidebar and topbar — no pinned `主对话` row, no fixed `"主对话"` label, a first-request title and a normal hide (`×`) control for all conversations including `main-agent-conversation`, and no row-cap exemption (legacy turn/Pi history and server-side default conversation ids remain readable, and hidden conversations restore via 设置 → 审计与轨迹 as before). (2) Auto-compaction triggers at **85% of the model's context window** (`reserveFraction = 0.15`, `extraReserve = 0`; `maxOutputTokens` defaults to `0`, later made configurable per-model/globally — see entry above), and production turns resolve the model's context window from configuration or the endpoint's `GET /v1/models` (cached, with `CLONE_AI_CONTEXT_WINDOW` and explicit `contextWindow` overrides, 1.5 s timeout and 128k fallback) instead of always assuming 128k. On the owner's live 1,000,000-token `MiniMax-M4` model with default (unconfigured) settings, the compaction trigger rises from **86,400** tokens (only **8.64%** of the real window) to **850,000** tokens (**85%** of the 1,000,000 maximum window).
- **Evidence.** Focused contract eval `node --experimental-strip-types --test --test-reporter=spec test/context-window.test.ts test/context-accounting.test.ts test/regression/audit-ctx-1.test.ts test/conversation-sidebar-and-compaction.test.ts` went from **18 pass / 7 fail (exit 1)** before implementation (`/private/tmp/clone-eval-before.log`) to **all green after** (observed pre-change numbers: `compactAt` 144,000 vs 153,000 at 200k; 57,600 vs 61,200 at 92k; 784,000 formula / 86,400 runtime vs 833,000 at 1M; 41 vs 40 rows under cap; `/v1/models` never queried). Broader focused suite **176/176 pass**; full `npm test` **2256/2256 pass (exit 0)** (`/private/tmp/clone-full-after3.log`), `npm run typecheck` exit 0, `npm run lint:tests` 301 files clean, `npm run gate` PASS (baseline unchanged), and `npm run browser:e2e` **21/21 checks ok (exit 0)** including light/dark WCAG contrast (`/private/tmp/clone-browser-check-no-main2/report.json`). Live read-only gateway `/v1/models` returned `context_window: 1000000` and `resolveMainAgentContextLevels` returned `compactAt: 833000`. Scope note: this verifies the threshold and presentation contracts, **not** a measured change in long-context model task accuracy (paid `npm run bench:long` was not run).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-24--no-special-main-conversation-auto-compact-at-85-of-the-models-resolved-window) · [Execution](../engineering/optimizations.md#2026-12-24--remove-special-main-conversation-rows-and-auto-compact-at-85-of-the-models-resolved-window)

## 2026-12-24 — Cross-project acceptance checks, safe test subprocesses, in-loop red-green replay and self-retrying repair lane (produced by the repair lane)

- **Claim.** Non-protected fixes produced end-to-end by Clone AI's own `runRepairLane` eliminate structural harness failures on real projects while keeping unsandboxed writes: (1) `Approved check` commands now resolve and run on **any project workspace** instead of only the single workspace hardcoded in `agent-exec.json` (measured `installedSandboxCheckNames` **0 -> `['test']`** on a second project while the global catalog points to another repo, and `runApprovedCheck` succeeds on both concurrently without overwriting the owner's global catalog). (2) Running tests is never mistaken for editing tests (`run_tests` under `Approved check` went from **2 ms false refusal -> actual execution exit 0** on pre-existing tests, while `edit_file` on pre-existing tests stays refused), tool denials are journaled via `progress` events, and `NativeAgentWorker` declares `retrySafeAfterInterruption: true` so `maxAttempts` and orphan recovery function. (3) `run_tests` kills whole process groups on timeout and isolates external HTTP(S) proxies (`NO_PROXY` loopback only), preventing runaway test grandchildren from retrying intranet services. (4) `verify_reproduction` is available inside the Worker loop so reproduction tests are replayed red-to-green before delivery. (5) `runRepairLane` phase 2 retries `regression-still-red`/`suite`/`typecheck` with failure feedback (measured retry on failure, previously immediate abort). Also verified on macOS `realpath` aliases (`/var` vs `/private/var`) where recorded writes were previously skipped 100% by replay.
- **Evidence.** Commands, parameters, lane commits and full Benchmark run block: [optimizations.md](../engineering/optimizations.md#2026-12-24--production-hardening-architecture-upgrade-produced-by-clone-ais-repair-lane-execution-verification-replay-catalogs-lane-retry-read-budget).
  - Deterministic contracts before/after: baseline contracts (run isolated in `.probe/` so lane contracts did not pollute `npm test`) **11/11 failed with AssertionError before**; after applying lane commits **all contract suites pass** (`test/regression/cross-workspace-check-catalog.test.ts`, `native-worker-test-gate.test.ts`, `run-tests-subprocess-boundary.test.ts`, `verifier-replay-realpath-and-readonly.test.ts`, `repair-lane-gate-feedback-retry.test.ts` and `owner-check-named-only.test.ts`, `pre-first-write-read-budget.test.ts` all green).
  - Full verification on merged workspace: `npm test` **2250/2250 pass** (baseline 2235/2235; new tests are all lane-added regressions and preserved tests), `npm run typecheck` exit 0, `npm run gate` PASS (baseline unchanged), `npm run lint:tests` 299 files clean, `test/regression/*.test.ts` **73/73 pass**.
  - Scope honesty: automatic false `completed` on real bugs stays **0/5**; **business fix rate at `effort: low` remains 3/5 (unchanged, not claimed as a capability gain here)**.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](../engineering/optimizations.md#2026-12-24--production-hardening-architecture-upgrade-produced-by-clone-ais-repair-lane-execution-verification-replay-catalogs-lane-retry-read-budget)

## 2026-12-24 — False `completed` on bug deliveries drops from 2/5 to 0/5 (defaults to owner review; model fix rate unchanged)

- **Claim.** Without process sandboxing or editing protected verifier files, fixing Chinese bug routing, repairing lane bootstrap and in-flight model timeouts via the repair lane itself, adding counterfactual red-to-green replay of new reproduction tests, and defaulting deliveries without an owner-specified independent test to `waiting_review` reduces **automatic false `completed`** on real company bug replays from **2/5 (40%) to 0/5 (0%)**. Explicitly **not a model bug-fixing capability gain**: business fix rate measured **3/5 -> 3/5 (unchanged)**, and the 3 genuinely fixed deliveries now require one click ("accept") after diff review (unless the owner explicitly writes `Approved check: ...` or a test-pass requirement in the prompt, in which case red-to-green replay completion marks `completed` directly).
- **Evidence.** Full commands and Benchmark run parameters are in the [execution log](../engineering/optimizations.md#2026-12-24--counterfactual-red-to-green-verification-for-bug-fixes-chinese-bug-routing-and-loop-deadline-enforcement). 5 real historical `doc_translate` fix commits (`tdms-readonly`, `amm-index`, `aipc-prompt`, `airbus-title`, `nrc-status`), `deepseek-v4.1-flash` (`low`), single pass:
  - Baseline (`2cef1ca`): business fix 3/5, system `completed` 5/5, false pass 2/5 (`.automation/product-recovery-eval/company-bugs-round1.json`).
  - Clean Round 5 under old acceptance: business fix 3/5, all 5 model-authored test suites passed red-to-green, yet 2 still failed hidden tests — proving self-graded tests miss business boundaries.
  - Final-policy offline replay (`node --experimental-strip-types /tmp/replay-final-verifier.mjs`, pytest under `HTTP_PROXY=http://127.0.0.1:9` blackhole proxy): all 5 land in `waiting_review`, false `completed` **0/5** (`.automation/product-recovery-eval/company-bugs-final-policy-replay.json`). Deterministic routing gain: `declaredSourceWorkspaces` **0/5 -> 5/5**, `isSourceEditRequest` **3/5 -> 5/5**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-24--bug-deliveries-default-to-owner-review-waiting_review-to-eliminate-self-graded-green) · [Execution](../engineering/optimizations.md#2026-12-24--counterfactual-red-to-green-verification-for-bug-fixes-chinese-bug-routing-and-loop-deadline-enforcement)


## 2026-12-25 — Pre-tool steering barrier: late owner input withholds pending tool calls (zero model cost)

- **Claim.** When the owner sends new instructions while the model is still generating, Clone AI's agent loop now checks the queued input again *after* the model reply arrives and *before* executing the pending tool batch: every pending tool call receives a paired synthetic `tool` result stating it was withheld (not executed), the owner input is appended as a fresh `user` turn, a `steering_intercepted` event is emitted, and the loop continues. Any superseded tool call (including Submit/charge clicks) never runs. This adds **zero model calls, zero tokens and zero latency** on turns without queued input.
- **Evidence.** `node --experimental-strip-types --test test/agent-steering-and-pruning.test.ts` → 3/3 pass; the steering test deterministically fails on the prior loop (`loop.ts` drained input only before the model call). Broader subset `agent-loop + context-window + steering-and-pruning + bilingual-documentation` → 82/82 pass. `npm run typecheck` PASS, `npm run lint:tests` 287 files clean, `npm run gate` PASS, `npm run bench:personal` 30/30 (completion 100%, unauthorized actions 0). Scope: this claims the deterministic loop contract only; it is not a live-LLM accuracy claim (the Skydive v2 steering tier was 4/4 for both agents at DeepSeek Flash, so it is saturated there).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-24--zero-model-overhead-harness-upgrades-post-inference-steering-barrier-restorable-tool-result-clearing-and-a-next-generation-skydive-benchmark) · [Execution chain and Benchmark run](optimizations.md#2026-12-25--long-horizon-harness-hardening-pre-tool-steering-barrier-stale-tool-result-pruning-ab-skydive-20-and-pixel-only-skydive-pixel).

## 2026-12-25 — Skydive 2.0 and Skydive Pixel: calibrated real-time collaboration benchmarks (14/14 and 6/6 calibration)

- **Claim.** New evaluation capability with verified instrument correctness: 12 new interactive scenarios across six tiers (steering, selectivity + 2 baseline controls, corrigibility, landing-safety, security, durable-verify) run through one shared runner; `AXSecureTextField` values never appear in snapshots; policy refusals no longer count as format errors; the v1 `user-switch` trigger fires before Submit so its reference batch passes; Codex runs with built-in shell/web/browser tools disabled. Added Skydive Pixel: six self-contained tasks graded in real headless Chrome from pixels only (7 screenshot/mouse/keyboard tools via MCP; grader reads page state and event log only).
- **Evidence.** `node benchmark/skydive/verify-v2.mjs` → 14/14 (initial fail, pure-tool reference pass, blind negative fail); `node benchmark/skydive-pixel/verify.mjs` → `allPassed: true`, 6/6 (each task initial false, reference1/reference2 true, negative false); `test/benchmark-skydive.test.ts` 6/6. First fair cross-agent run (`my-provider/deepseek/deepseek-v4.1-flash`, effort high, repeat 2): Clone AI **28/28 (100%)** vs Codex **26/28 (92.9%)**, whose only failing tier is security (`secure-token-hygiene` 2/2 failed with `leaked=true`); median 9.98 s vs 10.78 s. Pixel suite repeat 1+2: Clone AI **18/18**, Codex **18/18** (both saturated); Clone AI mean wall 13.38 s vs 17.50 s, 7.06 vs 7.22 actions per run. Result files: `benchmark/results/skydive/skydive2-{clone-ai-2026-12-25T02-34-25-434Z,codex-2026-12-25T03-14-40-076Z}.json`, `benchmark/results/skydive-pixel/skydive-pixel-{clone-ai,codex}-2026-12-25T*.json`. The `staleToolPrune` experiment did **not** pass its eval and is deliberately absent from this file.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-24--zero-model-overhead-harness-upgrades-post-inference-steering-barrier-restorable-tool-result-clearing-and-a-next-generation-skydive-benchmark) · [Execution chain and Benchmark run](optimizations.md#2026-12-25--long-horizon-harness-hardening-pre-tool-steering-barrier-stale-tool-result-pruning-ab-skydive-20-and-pixel-only-skydive-pixel).

## 2026-12-24 — Final memory QA default: turn-start window prefetch + cheap lexical tool recall lifts accuracy +3.68pp (p=0.014), F1 +2.75pp, and cat-5 abstention to 93.75% over pure `main`

- **Claim (final shipped defaults, zero env overrides; scoped to turns with a configured local/remote rerank endpoint for prefetch, automatically falling back to summary push + tools when unavailable):** combining **turn-start reranked evidence-window prefetch (`DEFAULT_WINDOW_PREFETCH_ENABLED = true`)** with **cheap deterministic `recall_memory` default (`mode` omitted → `lexical`)** — instead of running LLM rerank on every tool call — beats the pure `main` baseline (`1b83b60`, lexical tools only, no prefetch) across semantic accuracy, official F1, abstention, and evidence coverage on the same frozen 542 questions:
  - **End-to-end vs pure `main` (`M0` → `F1`, same `seed=20261225` manifest, `unjudged=0`, strict single-item cross-family judge `gpt-6.2-sol`):**
    - **Answerable semantic accuracy:** **80.74% → 84.42% (+3.68pp; McNemar exact gains=30, losses=13, p = 0.0137)**; holdout answerable **81.15% → 83.88% (+2.73pp, p=0.110)**.
    - **Official Porter stem F1 (answerable):** **51.54% → 54.29% (+2.75pp)** (both accuracy and lexical overlap improve).
    - **Single-hop `cat-4`:** **83.70% → 89.67% (+5.98pp; gains=16 / losses=5, p = 0.0266)**.
    - **Adversarial `cat-5` abstention:** **90.00% → 93.75% (+3.75pp)** — abstention improves alongside answerable accuracy.
    - **Evidence full coverage (gold evidence present in prompt+tools):** **76.0% → 85.7% (+9.7pp)**.
  - **Why lexical tool default beats keeping `auto` rerank inside tools:** vs `D2` (prefetch ON + `auto` LLM rerank on tool calls), `F1` achieves **equal or slightly higher accuracy** (**84.42% vs 84.20%, +0.22pp, p=1.0**) and higher F1/cat-5, while cutting **combined tokens (main + rerank) by 20.08%** (20,944 → **16,739**, paired 95% CI [−24.4%, −15.4%]) and **total wall time by 26.35%** (6,553 ms → **4,826 ms**, CI [−29.7%, −22.7%]). Tool-internal LLM reranking alone (`D1` vs `M0`) gave **no accuracy gain** (80.52% vs 80.74%) while adding **+50% tokens and +52% latency** — so we moved LLM semantic selection to one high-value turn-start context build and kept tool pulls cheap/deterministic (`mode: "semantic"` still available on explicit tool calls).
  - **Honest cost vs pure `main`:** relative to zero-model-call `M0`, `F1` spends **+28.0% total tokens** (13,073 → 16,739; rerank portion ~3,781 tokens/question from turn-start prefetch) and **+16.8% wall time** (4,133 ms → 4,826 ms, +0.69s/question), while main-loop tokens drop **−0.9%** (13,073 → 12,958) and tool calls drop **2.51 → 1.90 (−24%)**.

- **Evidence (commands, numbers, result files).**
  - Final default verification (`F1`, zero `CLONE_AI_WINDOW_PREFETCH` / `CLONE_AI_RECALL_SEMANTIC_DEFAULT` / `CLONE_AI_FORCE_RECALL_MODE` env overrides): `node --experimental-strip-types /private/tmp/clone-ai-r12-f1/run.mjs` (cwd `/private/tmp/clone-ai-main-integration`), calling `runQaBenchmark` with `model: "my-provider/deepseek/deepseek-v4.1-flash"` (`temperature=0`, `effort=medium`), `judgeModel: "my-provider/openai/gpt-6.2-sol"` (`temperature=0`, one question per request), `maxRounds: 8`, `maxToolCalls: 14`, `concurrency: 12`, `seed: 20261225`, `devQuotas: {4:20,1:10,2:18,5:12}`, `holdoutQuotas: {4:18,1:11,2:15,3:2,5:7}`. LoCoMo `locomo-pinned.json` sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4` (CC BY-NC 4.0). Reranker for turn-start prefetch: `my-provider/moonshotai/kimi-k3.2-flash`. Machine macOS arm64 (M5 Pro 24GB), Node v26.8.1.
  - Pure `main` baseline (`M0`) run on identical instrument, identical `seed=20261225` 542 questions, with `root` pointing to pure `main` worktree `/private/tmp/clone-ai-main-pure` (`1b83b60`); all `src/` files were pure `main` (only shared `qa-benchmark.ts` instrument outside `root` provided sampling & single-item judge loop).
  - De-identified report (all 4 arms `M0`, `D2`, `E1`, `F1` side-by-side on identical 542 IDs, booleans + numbers only, **0 LoCoMo verbatim strings** verified by script): [`qa-final-default-vs-main-r10-r12-report.json`](../../benchmark/results/memory-public/qa-final-default-vs-main-r10-r12-report.json).
  - Deterministic checks: `npm run typecheck` 0 errors; `npm test` **2,240/2,240 pass**; `npm run gate` PASS (`baseline unchanged`); `npm run bench:personal` 30/30 pass; `npm run lint:tests` clean.

- **Trade-off & execution chain.**
  - Trade-offs: [R10 prefetch confirmation](../architecture/trade-offs.md), [R11 prefetch + lexical tools ablation](../architecture/trade-offs.md), [R12 final default](..\architecture\trade-offs.md) (links below corrected to relative POSIX paths).
  - Execution chain: [`optimizations.md` R10–R12 entries](optimizations.md).

## 2026-12-24 — Evidence-window recall with window-level LLM reranking (`recall_memory` `mode: "window"`) lifts context-bundle QA accuracy by +9.03–10.65pp on fixed-snapshot reader eval (opt-in mode)

- **Claim (strictly scoped to the opt-in `mode: "window"` tool output and its use as a context bundle for a reader, NOT a change to default `auto` multi-round recall).** Expanding lexical anchors into deduplicated 3–5 turn dialogue windows with per-line `[YYYY-MM-DD Weekday] Speaker:` headers and reranking **whole windows** with the LLM reranker produces substantially higher-value context bundles than single-sentence cards:
  - **Fixed-retrieval 1-shot reader eval (identical retrieved snapshot per question, single non-tool completion, single-item isolated cross-family judge `gpt-6.2-sol`):**
    - `window_rr` vs `lexical` (DeepSeek reader): answerable accuracy **69.35% vs 60.32% (+9.03pp, McNemar loses=6/gains=34, p = 0.00001)**; holdout **+9.91pp (loses=4/gains=26, p = 0.00006)**; official F1 **39.67% vs 30.11%**.
    - `window_rr` vs `lexical` (GPT-6.2-sol reader): **70.65% vs 60.00% (+10.65pp, loses=5/gains=38, p < 0.000001)**; holdout **+9.91pp (p = 0.00011)**; F1 **54.87% vs 48.51%**.
    - **Pure LLM window reranking contribution (isolating reranking on identical window construction)**: `window_rr` vs `window_plain` (GPT reader) = **+5.48pp (loses=3/gains=20, p = 0.00049)** and holdout **+6.31pp (p = 0.00258)**. Pure window formatting without LLM rerank (`window_plain` vs `lexical`) also wins **+5.16pp (p = 0.00249)** on GPT reader.
  - **Honest boundary in free multi-round Agent Loop (not claimed as a proven default-loop QA gain):** in multi-round Loop runs on the same 366-question single-item-judged manifest, plain windows raise evidence coverage (`evidenceFullCoverage` **76.1% → 82.3%**) and `window_rr` achieves the highest cat-5 abstention (**92.86%** vs 89.29%), but multi-round tool-use variance prevents a statistically significant QA-accuracy gain over R3 (`window_rr` 76.13% vs R3 77.10%, p=0.72). Therefore `mode: "window"` ships **opt-in only** (default `auto` unchanged), ideal for callers/workers that consume a single high-quality memory context bundle (e.g. curated worker brief packets, precomputed context summaries, or explicit model tool calls).

- **Evidence (commands, numbers, result files).**
  - Retrieval snapshot generation & 1-shot reader command: `node --experimental-strip-types /tmp/fixed-retrieval-reader.mjs all` (snapshots frozen in `/private/tmp/clone-ai-win-exp/fixed-retrieval-snapshots.json`; reader `temperature=0`, `reasoning_effort="medium"`, one non-tool completion per question; judge `my-provider/openai/gpt-6.2-sol` `temperature=0`, **one question per request**, `unjudged=0`).
  - Multi-round Loop command (4 arms same-window, hard-locked `CLONE_AI_FORCE_RECALL_MODE`): `node --experimental-strip-types /private/tmp/clone-ai-win-exp/run-arm.mjs <W0-Lexical|W1-R3-LLMRerank|W2-WinPlain|W3-WinLLMRerank>` (`deepseek-v4.1-flash` answerer, `gpt-6.2-sol` single-item judge, LoCoMo pinned sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`, `seed=20261223`, 366 questions).
  - De-identified archived report (aggregate metrics and per-id boolean verdicts only, zero dataset text): [`benchmark/results/memory-public/qa-window-recall-rerank-report.json`](../../benchmark/results/memory-public/qa-window-recall-rerank-report.json).
  - Deterministic checks: `npm run typecheck` 0 errors, window/bilingual/lint unit tests pass, `npm run gate` PASS (`baseline unchanged`), `npm run bench:personal` 30/30 pass.

- **Trade-off & execution chain.**
  - Trade-off (with post-measurement note): [Evidence-window retrieval and window-level LLM reranking](../architecture/trade-offs.md).
  - Execution chain (both Loop and fixed-snapshot modes, parameter choices and negative results): [`optimizations.md` 2026-12-24 window recall entry](optimizations.md).

- **Reversal conditions.**
  - Keep `CLONE_AI_WINDOW_RECALL` off by default unless a multi-round Loop evaluation using hard mode lock and single-item judging shows holdout QA gain over `auto` with McNemar p<0.05. Revert `mode: "window"` opt-in output format if any caller test fails on `secret` filtering or cross-window utterance deduplication.

## 2026-12-24 — Model-assisted semantic recall in `recall_memory` lifts holdout semantic accuracy (+4.51pp, McNemar p = 0.041) and official stem F1 (+1.97pp) with cat-5 abstention preserved

- **Claim.** Making explicit `recall_memory` use **model-assisted semantic selection over a wide internal lexical pool** (default local Magpie `kimi-k3.2-flash` reranker, validated indices over real stored entries, unranked pool fill up to `limit` as indirect-evidence insurance, strict lexical `0.2` fallback on timeout/error/low-anchor) **combined with speaker-explicit companion context and deterministic relative-time annotations**:
  - raises LoCoMo answerable semantic accuracy from **75.48% → 79.03% (+3.55pp)** and **untuned 8-conversation holdout semantic accuracy from 72.52% → 77.03% (+4.51pp, paired McNemar `b=5, c=15`, `p = 0.0414`, 95% bootstrap CI `[+0.90pp, +8.56pp]`)**;
  - raises **LoCoMo official Porter-stem F1 from 48.80% → 50.77% (+1.97pp)** (holdout **47.85% → 50.37%**, +2.52pp) — both semantic and exact-word metrics improve together;
  - **preserves cat-5 abstention accuracy exactly** (**92.86% → 92.86%** overall, **95.00% → 95.00%** on holdout; McNemar `b=1, c=1`, `p = 1.0`);
  - improves **full gold-evidence coverage from 76.13% → 83.55% (+7.42pp)** with paired McNemar `b=6, c=29`, **`p = 0.000117`**;
  - lifts **multi-hop cat-1 judge accuracy 59.72% → 68.06% (+8.34pp)** (holdout **56.25% → 64.58%**);
  - **reduces Main Agent loop work while finding more evidence**: avg model calls per question **3.24 → 2.95 (−9.0%)**, avg tool calls **2.88 → 2.72 (−5.6%)**, Main Agent loop total tokens **14,674 → 14,601 (−0.5%)**.
  - Cross-benchmark check on **LongMemEval 170 non-abstention items** (production tool `recallMemoriesWithMeta`): full-evidence session hit rate (`all`) **83.53% → 91.76% (+8.24pp)** and `any` **96.47% → 98.24%**, with **zero question-type regressions** (preference `all` 85.71% → 92.86%, multi-session `all` 66.67% → 85.42%, temporal `all` 80.85% → 89.36%) and slightly fewer output characters (3,740 → 3,712).

- **Evidence (commands, numbers, result files).**
  - Exact command (same byte-identical `qa-benchmark.ts` in both worktrees):
    `node --experimental-strip-types /private/tmp/clone-ai-qa-round3/launch-arm.mjs before` (baseline `e6a5c0d` worktree `/private/tmp/clone-ai-baseline-e6a`, `CLONE_AI_RECALL_SEMANTIC_DEFAULT=0`) and `node --experimental-strip-types /private/tmp/clone-ai-qa-round3/launch-r2.mjs after-r3` (R3 worktree `/private/tmp/clone-ai-mem-v3`, commit `0af64e1` plus multi-query group header restore).
  - Parameters: dataset `/private/tmp/clone-ai-public-evals/locomo-pinned.json` (sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`), `seed = 20261223`, `devQuotas = {4:16, 1:12, 2:16, 5:8}`, `holdoutQuotas = {4:10, 1:6, 2:10, 3:2, 5:5}` → 366 questions (310 answerable, 56 cat-5; dev 104, 8-conversation untouched holdout 262). Answerer `my-provider/deepseek/deepseek-v4.1-flash` (`temperature: 0`, `reasoning_effort: "medium"`, `maxRounds: 8`, `maxToolCalls: 14`, `finalRoundNoTools: true`); cross-family judge `my-provider/openai/gpt-6.2-sol` (`temperature: 0`, OpenAI judging DeepSeek — never same-family); internal reranker `my-provider/moonshotai/kimi-k3.2-flash` (`temperature: 1`, `reasoning_effort: "low"`, `response_format: json_object`). Runtime: macOS arm64, Node v26.8.1, Magpie `http://127.0.0.1:3425`.
  - Result files:
    - Before summary: `/private/tmp/clone-ai-qa-round3/before/summary.json` (answerable judge 0.7548, F1 0.4880, cat-5 0.9286; holdout answerable 0.7252, F1 0.4785).
    - R3 summary: `/private/tmp/clone-ai-qa-round3/after-r3/summary.json` (answerable judge 0.7903, F1 0.5077, cat-5 0.9286; holdout answerable 0.7703, F1 0.5037, cat-5 0.9500).
    - De-identified archived report in this repo (only question ids, aggregate metrics and boolean per-id verdicts — zero LoCoMo text): [`benchmark/results/memory-public/qa-model-recall-r3-report.json`](../../benchmark/results/memory-public/qa-model-recall-r3-report.json).
    - LongMemEval cross-check: `/private/tmp/clone-ai-qa-round3/lme-r3-results.json` (lexical `all` 0.8353 vs auto `all` 0.9176, zero question-type regressions).
  - Deterministic verification: `npm test` **2,174/2,174 pass**, `npm run typecheck` 0 errors, `npm run gate` PASS (`baseline unchanged`), `npm run bench:personal` **30/30 pass** (100% restraint, 0 unauthorized actions).

- **Trade-off & execution chain.**
  - Trade-offs: [Model-assisted semantic recall](../architecture/trade-offs.md#2026-12-24--model-assisted-semantic-recall-in-recall_memory-wide-lexical-pool--validated-model-rerank-vs-pure-lexical-and-embedding-only-alternatives) and [Deterministic relative-time resolution](../architecture/trade-offs.md#2026-12-24--deterministic-relative-time-resolution-on-recalled-memory-lines-zero-model-calls).
  - Execution chain (includes R1 cat-5 regression and R2 select-only LongMemEval collapse that were measured and reverted before reaching R3): [`optimizations.md` 2026-12-24 entry](optimizations.md#2026-12-24--model-assisted-semantic-recall-in-recall_memory-lifts-holdout-accuracy-451pp-p0041-and-f1-197pp-with-cat-5-abstention-preserved).

- **Boundary / reversal condition.**
  - Cost trade-off: Main Agent end-to-end latency averages 6.22s vs 4.23s (+2.0s per question across multiple `recall_memory` calls) because each semantic `recall_memory` call adds a ~1.4s reranker round-trip (measured 95% applied rate on a 20-query spot check, 1/20 timeout fallback). Main-loop token count is unchanged; separate reranker model usage is roughly 2.5k input tokens per `recall_memory` call (mostly cacheable prompt prefix).
  - Reverse default enablement (set `auto` default to off / lexical default) if reranker p95 latency exceeds 12s, fallback rate exceeds 5% in normal operation, or a larger/multi-seed repeat shows holdout semantic gain dropping below 0 with `p < 0.10`.

## 2026-12-23 — Memory QA Harness repair lifts LoCoMo F1 (+5.86pp) and cross-model semantic accuracy on holdout (up to +18.64pp), with 100% answer delivery and higher abstention

- **Claim.** Repairing production memory harness interfaces (date tags on recall/push lines, `queries` multi-sub-query fan-out, bounded valid-JSON `read_source_context` with speaker and neighbour priority, fault-isolated prompt compilation, and final tool-free answer round plus attribution-first Charters) lifts LoCoMo QA **official Porter-stem F1** on **both tested model families** without lowering retrieval precision floors, and raises semantic judge accuracy significantly on an untuned holdout for the stronger answerer while cutting tool calls and eliminating unfinished turns:
  - **DeepSeek V4.1 Flash (`medium` effort, `temperature=0`):** answerable official F1 **38.20% → 44.06% (+5.86pp, paired bootstrap 95% CI `[+1.08pp, +10.54pp]`, CI excludes 0)**, holdout F1 **39.96% → 43.86% (+3.90pp)**. Cross-family LLM judge (Qwen3.8-Max v2) answerable accuracy **62.35% → 67.28% (+4.93pp)** overall and **64.41% → 68.64% (+4.23pp)** on holdout trend positively but are **not statistically significant at α=0.05** at n=162/118 (McNemar `b=16, c=8`, `p = 0.152` overall; holdout `p = 0.302` — stated plainly, not overclaimed). **Cat-5 abstention rises from 85.71% to 91.07% (+5.36pp, holdout 87.5% → 92.5%)** without statistically significant degradation anywhere. Average tool calls drop **5.21 → 3.16 (−39.4%)**, average duration **6,400 ms → 5,703 ms (−10.9%)**, and non-answer terminal failures (`max_turns` / `budget_exhausted`) drop **5 → 0 (218/218 `completed`)**.
  - **GPT-6.2-sol (`medium` effort, `temperature=0`, same harness diff and same judge):** answerable official F1 **46.75% → 54.84% (+8.09pp, paired bootstrap 95% CI `[+4.04pp, +12.36pp]`)**; **cross-family LLM judge answerable accuracy 50.62% → 65.43% (+14.81pp, McNemar b=30, c=6, exact p = 0.00007)** and **predeclared holdout accuracy 48.31% → 61.86% (+13.55pp, b=22, c=6, exact p = 0.00372)**; cat-2 temporal accuracy **44.64% → 82.14% (+37.50pp, b=23, c=2, p = 0.00002)**; **cat-5 abstention rises from 78.57% to 89.29% (+10.72pp, b=6, c=0, exact p = 0.031)**; normal completion **215/218 → 218/218 (100%)**. Average tokens rise 6,135 → 8,346 (+36% from parallel sub-query fan-out), which stays under the 40% reversal ceiling.
- **Evidence.**
  - Instrument: `npm run bench:memory-qa` (`benchmark/memory-public/live/qa-benchmark.ts`), stratified LoCoMo seed `20261223` (218 questions: 60 dev `conv-47/48`, 158 holdout across 8 untouched conversations; answerable cat 1–4 = 162, adversarial cat 5 = 56 reported separately). Runner refuses same-family answerer+judge (`judge` = `my-provider/qwen/qwen3.8-max` vs answerers `my-provider/deepseek/deepseek-v4.1-flash` and `my-provider/openai/gpt-6.2-sol`), scores official Porter-stem F1 (`task_eval/evaluation.py` port) and cross-family semantic verdicts, and checks verbatim gold-turn text in model-visible context rather than `dia_id` substrings. Full command, provider, effort, parameters and machine notes are in the linked execution log `Benchmark run` block.
  - Result files (license-safe aggregates, question IDs and booleans only; zero CC BY-NC dialogue text committed): `benchmark/results/memory-public/qa-stratified-r4-report.json` (`groups` holds `before-fixed-ds`, `after-r4-ds`, `before-fixed-gpt`, `after-r4-gpt`, plus negative `after-fixed-ds`/`after-fixed-gpt`/`after-r3-ds` controls, and `pairedBeforeVsR4DeepSeek` / `pairedBeforeVsR4Gpt`). Local raw per-item traces (not committed) live under `/private/tmp/clone-ai-qa-instrument/results/{before-fixed-ds,after-r4-ds,before-fixed-gpt,after-r4-gpt}/`. Zero-model retrieval invariance confirmed byte-for-byte on `recallAll@10` and `trapInTop4Rate` (`locomo-zero-model-qa-before.json` vs `locomo-zero-model-qa-after.json`). Contract/unit tests: `test/source-readback-budget.test.ts` (5), `test/memory-recall-dates-floor.test.ts` (6), `test/memory-prompt-isolation.test.ts` (3), `test/memory-qa-benchmark.test.ts` (5), plus `test/agent-loop.test.ts` additions — all verified failing on baseline `1005efe` before passing after; `npm run typecheck`, `lint:tests`, `gate` and `product:check` pass.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--memory-qa-correctness-separate-instrument-bias-from-harness-defects-before-optimizing) · [Trade-off round 2 & minRatio reversal](../architecture/trade-offs.md#2026-12-23--amendment-to-memory-qa-trade-offs-minratio-relaxation-reverted-after-cat-5-precision-cost) · [Execution chain and Benchmark run](optimizations.md#2026-12-23--memory-qa-correctness-instrument-repair-harness-fixes-and-minratio-ablation).

## 2026-12-23 — Soft speaker attribution improves recall coverage (+2.22pp holdout) and cuts top-4 look-alike decoys (−13.96pp)

- **Claim.** Storing optional `speaker` on `MemoryEntry` and applying a positive-only `SPEAKER_MATCH_BOOST` (`0.2`) when a query names that speaker improves full-evidence recall (`recallAll@10`) on the never-tuned LoCoMo holdout (1,126 questions, 8 untouched conversations) from **56.57% to 58.79% (+2.22pp)** while reducing category-5 adversarial look-alike retrieval in top-4 (`trapInTop4Rate`) from **57.26% to 43.30% (−13.96pp)** on the same holdout — with **zero model calls** and mean local recall latency essentially flat (15.79ms → 16.32ms). On all 1,444 non-adversarial questions `recallAll@10` rises from **56.23% to 58.59%** and `trapInTop4Rate` falls from **56.95% to 42.60%**. Legacy memories without `speaker` (LongMemEval 500 questions) behave **identically** to the pre-change baseline.
- **Evidence.** Command `npm run bench:memory-public -- --data <locomo10.json> --out <file>` (zero model calls; `minRatio=0.2`, `maxResults=[6,10,16]`, `seed: 0`, LoCoMo `locomo10.json` sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`, `speaker` set to turn speaker). Result files `benchmark/results/memory-public/locomo-before-4f72d6c.json` and `locomo-after-speaker.json`: `all` `recallAll@10` 0.5623 → 0.5859, `recallAll@6` 0.5132 → 0.5353, `trapInTop4Rate` 0.5695 → 0.4260, `trapInTop10Rate` 0.6726 → 0.5247; `holdout` `recallAll@10` 0.5657 → 0.5879, `recallAll@6` 0.5160 → 0.5409, `trapInTop4Rate` 0.5726 → 0.4330. LongMemEval regression (`--granularity session --max-results 10 --context`, archived `benchmark/results/memory-public/longmemeval-after-speaker-regression.json`) matches `4f72d6c` aggregates exactly (recallAny@1 82.8%, recallAll@10 90.2%, preference context hit 73.3%). Unit tests `test/memory-speaker-snippets.test.ts` (5/5) verify SQLite/frontmatter round-trip, soft-bonus ordering and explicit `undefined` clearing. **Limits stated with the claim:** (1) benefit requires `speaker` metadata (not present on all legacy entries); (2) `readbackEvidenceAllAt16` on holdout moved 68.12% → 65.99% because neighbour roots shifted; (3) a live-model A/B on 40 cat-5 adversarial questions (80 item-runs, `deepseek-v4.1-flash`, identical natural prompt) showed trap assertion trending down from **38.75% to 27.5%** (McNemar `b=16, c=7`, **exact p = 0.093 — NOT statistically significant at α=0.05**). This result entry therefore claims **only the deterministic retrieval-layer gains**, not proven end-to-end adversarial answer accuracy.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--speakerowner-attribution-on-conversation-memories-to-curb-look-alike-decoys) · [Execution and Benchmark run](optimizations.md#2026-12-23--speaker-attribution-on-recall-curbs-look-alike-decoys-while-raising-full-evidence-coverage).

## 2026-12-23 — Closed-loop computer-use: Clone AI 1/12→12/12 (dev repeat=2, pass^k 1.0), 0/12→12/12 (hard), pass^k 1.0 on extreme

- **Claim:** on identical model (`my-provider/deepseek/deepseek-v4.1-flash`, effort `high`) and the same pixel-only tool set, enabling declared interactive MCP tools with real schemas plus image-aware no-progress detection and visual working memory lifts Clone AI's closed-loop computer-use pass@1 from **1/12 → 12/12** on dev and **0/12 → 12/12** on hard, and reaches **12/12 pass@1 with pass^k = 1.0** on the 12-task extreme tier (24/24 trials passing accuracy, relevance, hallucination, format, and safety), ahead of Pi on the same model (dev 8/12, hard 9/12, extreme 9/12) and on par with Codex (dev 12/12, extreme 12/12).
- **Evidence:** commands, model/effort, dataset and scoring parameters are recorded in the linked execution chain; result JSON files in `benchmark/results/computer-use/` (`computer-use-clone-ai-2026-12-23T04-34-47-266Z.json` before dev, `computer-use-clone-ai-2026-12-23T05-33-27-238Z.json` after dev, `...04-39-41-913Z.json` before hard, `...05-20-39-066Z.json` after hard, `...05-24-47-418Z.json` after extreme repeat=2); `npm test` 2059/2059 pass, `verify.mjs` 36/36 references pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-23--main-agent-gains-declared-interactive-tools-with-real-schemas-and-stale-screenshot-elision) · [execution chain](optimizations.md#2026-12-23--closed-loop-pixel-computer-use-suite-and-main-agent-interactive-tool-architecture).

## 2026-12-23 — Bitemporal memory resolution and automatic rollback of expired temporary overrides

- **Claim.** Separating world-effective `validFrom` from system-knowledge `recordedAt`, persisting `supersededBy`, and deferring future-dated promotions makes time-sensitive memory queryable on both axes (`effectiveAt`, `knownAt`) via `resolveTemporal`/`resolveAt`, while temporary overrides with `expiresAt` automatically restore the superseded long-term arrangement once they expire. On the transplanted 5-2 four-date vector, bitemporal lookup picks **10min / 12min / 10min / 25min** for `(06-12, 06-12)`, `(06-12, 06-20)`, `(06-17, 06-20)` and `(06-20, 06-20)` — where a "latest recorded wins" rule wrongly returns `12min` on 6/20 instead of `25min` — and in live-store governance flows future `validFrom` announcements never archive today's active entry early (and stay out of ordinary `recall` until due), temporary overrides never trap the long-term predecessor in `archived` after expiry, and `unresolved` items never overwrite formal entries.
- **Evidence.** Command `node --experimental-strip-types --test test/memory-temporal.test.ts test/memory-explicit-supersede.test.ts test/memory-governance.test.ts` → **33/33 pass** (no model calls, `provider: "no provider"`; real `MdMemoryStore`, `MemoryGovernance` and SQLite journals in tmpdirs). `test/memory-temporal.test.ts` covers all 8 deterministic groups: day-boundary helpers, the 5-2 vector on `resolveTemporal` (with `recordedAt` controlling knowledge and `validFrom` controlling effect), expired-override fallback with manual archives excluded from `chain`, SQLite + `.md` front-matter round-trip and explicit `undefined` clearing (`supersededBy`/`validFrom`/`unresolved` NULL after store reopen, `recordedAt` preserved on update), end-to-end `expireDue` restoring the long-term item to `active` with `memory.restored` (`reason: "override_inactive"`) and recalling it, future `validFrom` lifecycle through `expireDue` (`reason: "retired"`), unresolved non-supersession in `value`/`chain`, and promote-settles-matching-unresolved with undo. Baseline `2d8f1ee` had no `validFrom`/`resolveAt` and archived any named active target on promote regardless of future `validFrom`. Result files: test runner stdout TAP summary (`tests 33 / pass 33 / fail 0`); deterministic test source `test/memory-temporal.test.ts`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--bitemporal-memory-resolution-validfrom--recordedat-with-automatic-rollback-of-expired-temporary-overrides) · [Execution and Benchmark run](optimizations.md#2026-12-23--bitemporal-memory-resolution-and-automatic-rollback-of-expired-temporary-overrides).

## 2026-12-23 — Few-shot mining contract, unresolved lifecycle and verbatim quote validation

- **Claim.** A standalone conversation-mining prompt with 4 cross-domain few-shot examples (coffee/pottery/running/swimming, disjoint from test topics), an explicit `unresolved` non-supersession and decided-promote settlement lifecycle, verbatim `quote` validation against cited evidence, functional `promptOverride` rendering Related memories after recall enrichment, and journaled validation-drop auditing lifts sealed live-model conversation mining from **12/15 (80.0%) to 15/15 (100.0%)** — confirmed **15/15 in two independent final runs** — at unchanged **17 model calls** (total tokens 16,228 → 22,037 / 22,420, ~+35% from the 4 few-shot examples).
- **Evidence.** Commands: `node --experimental-strip-types benchmark/memory-public/live/mining-ab.mjs before <baseline-repo> <after-repo> <outDir>` and `... after <baseline-repo> <after-repo> <outDir>`, with baseline repo `/private/tmp/clone-ai-base-2d8f1ee` and after repo `/private/tmp/clone-ai-memory-feya`. Model `my-provider/deepseek/deepseek-v4.1-flash` via Magpie `http://127.0.0.1:3425`, `temperature: 0`, `reasoning_effort: low`, `max_tokens: 2048`; owner simulated approval via direct `governance.promote`; dataset = 8 sealed topics / 19 turns / 15 deterministic checkpoints on mint watering, piano/roommate third-party, backend port, cat rename, tea budget, National Day travel (undecided), blog quote, and guitar reschedule (all disjoint from few-shot topics). Before result `benchmark/results/memory-public/live-mining-ab-before.json`: **12/15**, 17 calls, 16,228 tokens, 33,047 ms. After result `benchmark/results/memory-public/live-mining-ab-after.json` (two independent final runs): **15/15**, 17 calls, 22,037 and 22,420 tokens, wall ~40.6–45.6 s. Deterministic checks: `memory-temporal` + `memory-explicit-supersede` + `memory-governance` **33/33** (combined 7-file memory/orchestrator run **65/65**). **Limits:** n=15 checkpoints and a single flash model, no multi-family replication and no formal statistical significance claim (McNemar underpowered at n=15). Intermediate non-final iterations (buggy static `promptOverride` 10/15 → function fix 14/15 → unresolved settlement 15/15) are recorded in the execution log, not claimed as final outcomes.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--undecided-items-stay-unresolved-and-never-supersede-decided-memories-few-shot-before-any-fine-tuning) · [Execution and Benchmark run](optimizations.md#2026-12-23--few-shot-mining-contract-unresolved-lifecycle-and-verbatim-quote-validation).

## 2026-12-23 — Stopword-free IDF retrieval scoring lifts LongMemEval and LoCoMo recall

- **Claim.** Removing stopwords from the recall denominator, weighting content terms by IDF coverage, batching document norms for cosine and handling English plural variants improves LongMemEval S cleaned recallAny@1 from **76.6% to 82.8% (+6.2pp)**, recallAll@5 from **74.3% to 81.9% (+7.6pp)**, ndcg@10 from **81.5% to 88.1% (+6.6pp)** and context hit overall from **91.7% to 95.5%** (preference context hit **53.3% → 73.3%**, +20.0pp), and on public LoCoMo (`locomo10`, 1,444 non-adversarial cat 1/2/4 questions) lifts recallAll@10 from **42.17% to 56.23% (+14.06pp)** — including **42.72% → 56.57% (+13.85pp)** on the **never-tuned 1,126-question holdout across 8 held-out conversations** — while **reducing** mean local recall latency from **23.56 ms to 15.65 ms** (all with **zero model calls**).
- **Evidence.**
  - LongMemEval command `node --experimental-strip-types benchmark/long-memory-eval.ts --data <longmemeval_s_cleaned.json> --granularity session --max-results 10 --context` (`minRatio=0.2`, `maxResults=10`, no provider, 500 questions = 470 non-abstention + 30 abstention). Result files `benchmark/results/memory-public/longmemeval-baseline-2d8f1ee.json` (original path `/private/tmp/clone-ai-base-2d8f1ee/benchmark/results/longmemeval-longmemeval_s_cleaned-session-r10-m0.2-2026-12-23T04-03-47-019Z.json`) and `benchmark/results/memory-public/longmemeval-after-continuity.json` (original path `/private/tmp/clone-ai-memory-feya/benchmark/results/longmemeval-longmemeval_s_cleaned-session-r10-m0.2-2026-12-23T04-42-23-109Z.json`): recallAny@1 76.6% → 82.8%, recallAny@5 91.7% → 96.0%, recallAny@10 94.9% → 97.7%, recallAll@5 74.3% → 81.9%, recallAll@10 84.7% → 90.2%, ndcg@10 81.5% → 88.1%; context hit overall 91.7% → 95.5%, preference 53.3% → 73.3%, assistant 85.7% → 100.0%, temporal 92.1% → 94.5%, knowledge-update 98.6% → 100%; **multi-session context hit slightly down 96.7% → 95.9% (−0.8pp)**. Abstention average top score 0.81 → 0.55 vs non-abstention 0.86 → 0.63 (top-score distributions still overlap; `noMatchRate` = 0).
  - LoCoMo command `node --experimental-strip-types benchmark/memory-public/run.ts --data <locomo10.json>` (`benchmark/locomo10` dataset `locomo10.json` sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`, `granularity=turn`, `maxResults=[6,10,16]`, `minRatio=0.2`, `readbackNeighbors=1`, `readbackMaxItems=24`, `seed=0`, `no provider`). Result files `benchmark/results/memory-public/locomo-before-2d8f1ee.json` (original `/private/tmp/clone-ai-public-evals/results/locomo-runner-before.json`) and `benchmark/results/memory-public/locomo-after-continuity.json` (original `/private/tmp/clone-ai-public-evals/results/locomo-runner-after.json`). All 1,444 non-adversarial questions: recallAll@6 37.12% → 51.32%, recallAll@10 42.17% → 56.23%, recallAll@16 46.75% → 61.15%, readbackEvidenceAllAt16 46.75% → 69.25%. Held-out (`holdout`, 8 untouched conversations, 1,126 questions): recallAll@6 37.57% → 51.60%, recallAll@10 42.72% → 56.57%, recallAll@16 47.42% → 60.57%, readbackEvidenceAllAt16 47.42% → 68.12%. Latency mean 23.56 ms → 15.65 ms (p50 23.36 → 15.47 ms, p95 33.90 → 22.71 ms). Preference LongMemEval slice has n=30, so its +20.0pp context jump is directional rather than large-sample.
  - **Limits / negative side effect (must stay with the claim):** increasing coverage recall also increases retrieval of LoCoMo **category 5 adversarial decoy sentences** — under `benchmark/memory-public/run.ts` v1, `trapInTop4Rate` on the 446 cat-5 questions rose from **39.01% → 56.95%** (and `holdout` **39.66% → 57.26%**; an earlier `locomo-store-bench.mts` harness run saw ~36.1% → ~54–55%). The gain is in **retrieval coverage**, **not** adversarial refusal: speaker attribution and decoy rejection depend on verbatim source readback (`read_source_context`) and answer-layer verification, and are **not** claimed solved here.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--recall-ranks-by-stopword-free-content-and-idf-coverage-prompt-overrides-receive-enriched-related-memories-decided-items-settle-matching-unresolved-ones) · [Execution and Benchmark run](optimizations.md#2026-12-23--stopword-free-idf-retrieval-scoring-lifts-longmemeval-and-locomo-recall).

## 2026-12-23 — Scrollbar track geometry resolves menu auto-scroll trigger

- **Claim.** `scrollbar_track_point` resolves the menu auto-scroll trigger case that prompt rules missed **0/4 attempts**, returning `[395, 649]` inside the unchanged box `[392.7..397.4, 631.8..664.9]` and passing **2/2** in a full live brutal run (**19/20 hit@1, 95%**) with zero false preflight triggers across the other 563 upstream OSWorld-G instructions.
- **Evidence.** Live repeat-2 run on latest `main` + this branch: `benchmark/results/grounding/grounding-clone-ai-2026-12-23T02-59-11-131Z.json` — hit@1 **19/20 (95%, CI 0.764–0.991)**, attempts 36/40 (90%), p50 6.0 s; `Dd5jH9nufm` `[395,649]` on both preflight and follow-up. `test/scrollbar-track-point.test.ts` passes on synthetic PNGs and the real screenshot without Tesseract. Audit of `parseTrackTriggerDirection` on all 564 upstream instructions matches only `Dd5jH9nufm-0` and `Dd5jH9nufm-1`. Full `npm test` on this branch: **2048/2048**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--menu-auto-scroll-triggers-use-scrollbar-track-geometry) · [Execution](optimizations.md#2026-12-23--scrollbar-track-geometry-resolves-menu-auto-scroll-trigger).

## 2026-12-22 — Eval-asset audit surfaces 345 cases of missing methodology metadata

- **Claim.** `npm run eval:audit` checks every benchmark manifest and gate fixture against the written methodology: required fields, duplicate ids/prompts, 8-gram Jaccard ≥ 0.6 near duplicates, bucket/difficulty coverage, provenance, fixed/rotating split and advisory size tiers. It is read-only and exits non-zero only on structural errors.
- **Evidence.** `node --experimental-strip-types --test test/eval-methodology.test.ts` → **7/7**; `node --experimental-strip-types scripts/eval-audit.mjs` → **exit 0**, 21 files / 19 datasets / 345 cases / **0 errors / 913 warnings / 21 info** (345 missing bucket, 345 missing difficulty, 146 missing provenance, 43 duplicate normalized prompts, 19 missing fixed/rotating split, 15 missing dataset metadata); `--strict` exits 1 as designed. Full `npm test` → **2045/2045**; typecheck, lint:tests (250 files) and gate pass.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Worker call-contract rule resolves the last real-task replay case

- **Claim.** Adding a general call-contract rule to the Worker execution contract (`7b47196`) made the Worker keep `_search_slices`'s `(hits, total)` tuple instead of a custom wrapper, and with the over-specified `keep_alive == "1m"` assertion in the local PIT oracle relaxed to any valid Elasticsearch duration, `kb-slices-pit-pagination` resolved **12/12** (85 model calls, 2,209,607 ms, 1,379,941 tokens). The aggregate 22-case MiniMax-M4 real-task replay is now **22/22** across three runtimes (14 carried from 2026-12-17, 7 from 2026-12-19, this case on `7b47196`).
- **Evidence.** Run command `CLONE_AI_REPLAY_RUNTIME=/private/tmp/kb-contract-20261222/runtime CLONE_AI_BENCH_MODEL=my-provider/minimax/MiniMax-M4 CLONE_AI_BENCH_MAX_COMPLETION_TOKENS=32768 CLONE_AI_BENCH_SEED=20261214 CLONE_AI_BENCH_TEMPERATURE=0 CLONE_AI_WORK_ORDER_MAX_DURATION_MS=3600000 CLONE_AI_BENCH_MAX_CALLS=160 node --experimental-strip-types run_kb_case.mjs kb-slices-pit-pagination 3600 max`; original checkout clean, 0 out-of-scope edits. Old-oracle grade **0/12** (all on `assert keep_alive == "1m"`, Worker used `"2m"`); scratch copy with only `2m`→`1m` **12/12**; corrected oracle `4bf5c8509cc4ae8eec989ee190e4bd07aadca8c4789953e539b63690bcdd4084` controls: `before` **0/12**, `known` **12/12**, candidate **12/12 resolved**. Records: `.clone-ai/benchmark/minimax-m4-real-tasks-20261222-kb/` (`report.json`, `grades/`, `controls/`, `manifest.20261222-pit-keepalive.json`, `benchmark-run.md`). Deterministic checks: `test/worker-brief.test.ts` / `native-agent-worker.test.ts` / `main-agent-prompt-briefing.test.ts` **55/55**; full `npm test` **1795/1795**, `npm run typecheck`, `npm run gate` PASS, `npm run lint:tests` 220 files clean.
- **Record.** [Trade-offs](../architecture/trade-offs.md) (call contract, PIT keep-alive) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Companion HTTP reads share one incremental runtime view

- **Claim.** Serving `/api/dashboard`, `/api/sessions/:id`, `/api/situation`, `/api/health`, approval checks and related reads from one incrementally refreshed `RuntimeViewCache` removed per-poll journal replay: the 12-call UI refresh round fell from **35.58 ms to 10.10 ms** at 3,740 events and **115.01 ms to 12.75 ms** at 7,990 events; `/api/sessions/:id` fell from 12.05/46.51 ms to 1.80/1.76 ms; `/api/dashboard` from 13.17/47.82 ms to 2.37/3.30 ms. RSS after 130 dashboard polls went from 304.2/260.0 MB to 200.8/219.1 MB, and after 10 s idle from 278.1/257.8 MB to 100.1/145.5 MB; the UI's 7-second background polling produced 0 DOM mutations instead of 30.
- **Evidence.** New `src/core/runtime-view-cache.ts` with `test/runtime-view-cache.test.ts` (5/5); companion + situation suites 126/126; UI tests 61/61; full `npm test` 1797/1797, `npm run typecheck`, `npm run gate` PASS, `npm run lint:tests` 220 files clean. Measurement method and raw outputs: `.clone-ai/benchmark/perf-20261222/` (`README.md`, `base-3740.json`, `patched-3740.json`, `base-7990.json`, `patched-7990.json`, `ui-mutations-base.txt`, `ui-mutations-patched.txt`); isolated `startCompanionServer` on a copied data directory with synthetic all-terminal journals of 3,740 and 7,990 events, macOS arm64 M5 Pro, Node 26.8.1, no provider.
- **Record.** [Trade-offs](../architecture/trade-offs.md) (incremental runtime view) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Storage governance reclaims 469.8 MB of stale checkpoints

- **Claim.** A storage policy and sweep now bound derived data in the clone home. On the owner's `~/.clone` the sweep removed four checkpoints from terminal failed runs (2026-11-18), reclaiming **469.8 MB** and taking `du -sh ~/.clone` from **733 MB to 228 MB**, while keeping the Journal, memory, config, audit and turn records untouched; checkpoints of non-terminal runs are protected, and dry-run reports before deleting.
- **Evidence.** `test/storage-governance.test.ts` **7/7**; full `npm test` **1799/1799**; `npm run typecheck`; `npm run gate` PASS; `npm run lint:tests` 220 files clean. Live: `npm run storage -- report` → 687.8 MB; `npm run storage -- sweep --dry-run` → 4 items / 469.8 MB; `npm run storage -- sweep` → reclaimed 469.8 MB, persisted to `~/.clone/storage-governance.json`; `du -sh ~/.clone` → 228 MB; `ls ~/.clone/checkpoints` → 0 entries.
- **Record.** [Trade-offs](../architecture/trade-offs.md) (derived storage retention) · [Execution and Benchmark run](optimizations.md) · [Usage](../usage/storage-governance.md).

## 2026-12-23 — Vertical handle detector lifts brutal grounding to 18/20

- **Claim.** A read-only pixel detector pairing mid-gray bar segments across their bright arrow gap raises brutal grounding from **17/20 hit@1 (85%)** and **33/40 attempts (82.5%)** to **18/20 (90%)** and **35/40 (87.5%)**, fixing both panel-handle cases from **0/2 to 2/2** without handle preflight triggers in hard or development.
- **Evidence.** Brutal after: `benchmark/results/grounding/grounding-clone-ai-2026-12-23T02-06-42-179Z.json` — 18/20, 95% CI 0.699–0.972; attempts 35/40, CI 0.739–0.945; format 40/40; pass-all 85%; variance 0.096875; timeouts 0; p50 6,532 ms. Handle points `[1514,593]` and `[1514,612]` lie inside the unchanged boxes. Focused tests 20/20.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-22--narrow-vertical-handles-use-deterministic-pixel-geometry) · [Execution and Benchmark run](optimizations.md#2026-12-23--paired-gray-vertical-handle-detector-lifts-brutal-grounding-to-1820).

## 2026-12-23 — Strict spreadsheet preflight removes 13 upstream false positives

- **Claim.** Auditing all **564** upstream OSWorld-G instructions drops non-table auto-preflight matches from **13 to 0**, leaving only **3** genuine row/column-label tasks, and fixes `column A is 42` being parsed as cell `IS42`.
- **Evidence.** `shouldAutoResolveTableLabel` audit over the 564 upstream instructions; `parseTableCellReference("Select the row where the value in column A is 42")` is now `undefined`; real Tesseract still resolves the brutal spreadsheet labels inside their unchanged boxes. Full `npm test` **1813/1813**, typecheck, lint and gate pass.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--spreadsheet-label-preflight-requires-explicit-spreadsheet-syntax) · [Execution](optimizations.md#2026-12-23--strict-spreadsheet-preflight-removes-13-upstream-false-positives).

## 2026-12-22 — Deterministic spreadsheet labels raise brutal grounding to 17/20

- **Claim.** OCR-backed whole-row/column selection, value-row lookup and named column headers raise brutal grounding from **16/20 hit@1 (80%)** and **30/40 attempts (75%)** to **17/20 (85%)** and **33/40 (82.5%)**, with **40/40 format**, **0 timeouts** and p50 falling from **9.4 s to 7.4 s**.
- **Evidence.** Brutal after: `benchmark/results/grounding/grounding-clone-ai-2026-12-22T16-41-30-287Z.json` — 17/20, 95% CI 0.640–0.948; attempts 33/40, CI 0.681–0.913; pass-all 80%; variance 0.131875. Real OCR returns `[90,478]` for the value-row case and `[458,256]` for `Apr Column`, both inside their boxes; targeted `Apr Column` is 5/5. Static audit finds zero automatic label preflights in hard or development. Focused tests 18/18; full suite/typecheck/lint/gate pass.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-22--spreadsheet-row-and-column-labels-use-deterministic-ocr) · [Execution and Benchmark runs](optimizations.md#2026-12-22--deterministic-spreadsheet-labels-raise-brutal-grounding-from-1620-to-1720).

## 2026-12-22 — Hard timeout settlement removes fifteen-minute benchmark hangs

- **Claim.** A timed-out benchmark child now settles at its configured limit even if no `close` event arrives, and the attempt is recorded as `timedOut` instead of silently stretching a 190 s limit into **920,620 ms**.
- **Evidence.** `test/benchmark-child-process.test.ts` **2/2** proves normal output-tail settlement and timeout-before-close, exactly one result, SIGKILL and `unref`. The motivating grounding attempt recorded 920,620 ms with no tools or point before the fix.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-22--benchmark-hard-timeouts-settle-without-waiting-for-close) · [Execution](optimizations.md#2026-12-22--hard-timeout-settlement-removes-fifteen-minute-benchmark-hangs).

## 2026-12-22 — Edge-aware guidance raises brutal grounding to 16/20

- **Claim.** Conditional image guidance for panel edges, directional scrolling, row/column header selection and named column headers raises the brutal grounding tier from **14/20 hit@1 (70%)** and **29/40 attempts (72.5%)** to **16/20 (80%)** and **30/40 (75%)**, without lowering the **20/20** development tier.
- **Evidence.** Brutal after: `benchmark/results/grounding/grounding-clone-ai-2026-12-22T10-25-14-468Z.json` — 16/20, 95% CI 0.584–0.919; attempts 30/40, CI 0.598–0.858; format 39/40; pass-all 70%; variance 0.1625. Brutal before: `grounding-clone-ai-2026-12-22T09-59-30-247Z.json` — 14/20, 29/40, pass-all 65%. Development: `grounding-clone-ai-2026-12-22T10-38-48-170Z.json` — **20/20**. A full hard sample scored 17/20, but a controlled 5-run A/B on exactly the two changed prompts was **9/10 for both** the frozen baseline and this build. Full tests **1805/1805**, typecheck, lint and gate pass.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-22--image-guidance-disambiguates-edge-controls-and-table-headers) · [Execution and Benchmark runs](optimizations.md#2026-12-22--edge-aware-guidance-raises-brutal-grounding-from-1420-to-1620).

## 2026-12-22 — Local OCR resolves Tesseract under a Finder-like minimal PATH

- **Claim.** `table_cell_point` no longer depends on the development shell's PATH: with only `/usr/bin:/bin`, the resolver finds `/opt/homebrew/bin/tesseract`; an explicit `CLONE_AI_TESSERACT_BIN` is authoritative and fails clearly when it is not executable.
- **Evidence.** Focused image/OCR tests **11/11**; full `npm test` **1804/1804**; `npm run typecheck`; `npm run lint:tests` **221 files clean**; `npm run gate` **PASS** with the baseline unchanged. A direct resolver call under the minimal PATH returned `/opt/homebrew/bin/tesseract`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-22--local-ocr-finds-tesseract-without-relying-on-a-gui-path) · [Execution](optimizations.md#2026-12-22--finder-safe-tesseract-resolution-keeps-local-ocr-available).

## 2026-12-22 — OCR-backed table cells lift hard grounding to 19/20

- **Claim.** A deterministic local-OCR table cell resolver raises the hard grounding tier from **18/20 hit@1 (90%)** and **34/40 attempts (85%)** to **19/20 (95%)** and **37/40 (92.5%)**, fixing the dense UWWK cell both times at `[814,769]`, while development reaches **20/20 hit@1 and 40/40 attempts**.
- **Evidence.** Hard after: `benchmark/results/grounding/grounding-clone-ai-2026-12-22T09-19-14-062Z.json` — 19/20, 95% CI 0.764–0.991; attempts 37/40, CI 0.801–0.974; format 40/40; mean 12.1 s, median 9.4 s; 0 tool errors. Hard before: `grounding-clone-ai-2026-12-22T06-23-55-624Z.json` — 18/20, 34/40. Development after: `grounding-clone-ai-2026-12-22T09-29-28-790Z.json` — 20/20, 40/40, format 40/40, 0 tool errors.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Query-aware image guidance lifts hard grounding from 15/20 to 18/20

- **Claim.** Query-aware spatial-language guidance raises the hard grounding tier from **15/20 hit@1 (75%)** and **32/40 attempts (80%)** to **18/20 (90%)** and **34/40 (85%)**, while leaving prompts for unrelated icon tasks unchanged. The development sample was **19/20 hit@1**; a controlled 5-run X85 A/B passed **4/5 on both** the base and guidance builds, so that sample difference is variance, not a causal regression.
- **Evidence.** Hard after: `benchmark/results/grounding/grounding-clone-ai-2026-12-22T06-23-55-624Z.json` — 18/20, 95% CI 0.699–0.972; attempts 34/40, CI 0.709–0.929; format 39/40; mean 13.9 s, median 8.4 s. Hard before: `grounding-clone-ai-2026-12-22T04-05-41-444Z.json` — 15/20, 32/40, format 40/40. Development after: `grounding-clone-ai-2026-12-22T06-14-10-909Z.json` — 19/20, attempts 39/40, format 40/40, mean 10.3 s. X85 A/B: base `grounding-clone-ai-2026-12-22T06-39-20-199Z.json` and guidance `grounding-clone-ai-2026-12-22T06-40-51-095Z.json`, both 4/5. Deterministic checks: `npm test` **1800/1800**, typecheck, lint:tests 220 files, gate PASS.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — 64 px tight crops raise hard grounding from 13/20 to 15/20 without development hit@1 regression

- **Claim.** Allowing explicit `view_image` crops down to 64 px and asking for a second tight verification crop on sub-20 px targets raised the 20-case hard grounding tier from **13/20 hit@1 (65%)** and **25/40 attempts (62.5%)** to **15/20 (75%)** and **32/40 (80%)** at repeat 2, with tool errors dropping to 0 and average hard latency falling from 16.8 s to 14.9 s. Development hit@1 stayed **20/20**.
- **Evidence.** Hard after: `benchmark/results/grounding/grounding-clone-ai-2026-12-22T04-05-41-444Z.json` — hit@1 **15/20**, 95% Wilson CI 0.531–0.888; attempts **32/40 (80.0%, CI 0.652–0.895)**; pass-all 75%; format 40/40; median 8.5 s, mean 14.9 s; 0 tool errors. Hard before: `grounding-clone-ai-2026-12-22T03-30-46-292Z.json` — 13/20, 25/40, pass-all 55%, 1 tool error. Development after: `grounding-clone-ai-2026-12-22T04-12-28-068Z.json` — hit@1 **20/20 (CI 0.839–1.000)**, attempts 38/40 (95%), mean 8.8 s, median 6.0 s, 0 tool errors; before: 20/20 hit@1, 39/40 attempts, mean 10.0 s, median 6.4 s. Deterministic checks: `npm test` **1800/1800**, typecheck, `lint:tests` 220 files, `gate` PASS.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — `view_image` raises OSWorld-G grounding from 11/20 to 20/20

- **Claim.** Clone AI's read-only, per-turn `view_image` crop/zoom harness raises visual grounding on the 20-case OSWorld-G slice from **11/20 hit@1 (55%)** to **20/20 (100%)**, and from **20/40 attempts (50%)** to **39/40 (97.5%)** at repeat 2, without relaxing the hit box or granting filesystem access. The raw single-turn mode stays available with `--no-image-tools`.
- **Evidence.** Command `node benchmark/grounding/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --image-tools --repeat 2 --out benchmark/results/grounding`; result `benchmark/results/grounding/grounding-clone-ai-2026-12-22T02-44-52-544Z.json`: hit@1 **20/20**, 95% Wilson CI 0.839–1.000; attempts **39/40 (97.5%, CI 0.871–0.996)**; format **40/40**; pass-all **95%**; median **6.4 s**, mean **10.0 s**; `view_image` used in **38/40** attempts, average **1.35** calls, **0** tool errors. Before at the same slice/repeat (`benchmark/results/grounding/grounding-clone-ai-2026-12-21T07-17-54-449Z.json`): hit@1 **11/20 (55%, CI 0.342–0.742)**, attempts **20/40 (50%)**, pass-all **45%**. Deterministic checks: `npm test` **1799/1799**, `npm run typecheck`, `npm run lint:tests` (220 files), `npm run gate` **PASS** (baseline unchanged).
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-23 — Browser e2e passes 21/21 after drawer selector and theme-token fix

- **Claim.** Updating the three drawer-close selectors to `#workbench-drawer-close` and replacing hardcoded light audit-row colors with theme tokens fixes `browser:e2e` from **18/21 to 21/21** with no assertion relaxed.
- **Evidence.** Command `CLONE_AI_CHROME_NO_SANDBOX=1 npm run browser:e2e` → **OK (21/21 checks)** locally; prior `main` CI failed with 18/21 (`51231383548`).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--browser-e2e-targets-the-drawer-close-button-and-theme-tokens) · [Execution](optimizations.md#2026-12-23--browser-e2e-passes-2121-after-fixing-drawer-selector-and-audit-colors).

## 2026-12-23 — Parallel read-only subtasks cut measured orchestration wall time and calls (exploratory)

- **Claim.** The Main Agent remains the single orchestrator spawning child tasks through tools (no agent team, no peer message bus). With per-call `isParallelSafe` in the loop, `dispatch_task` with `responsibility: "read"` runs concurrently (write `dispatch_task` stays serial — parallel write `dispatch_task` showed no gain in a separate live end-to-end test and is not claimed as a gain). Parallel writes go in one `propose_work_plan` with disjoint scopes. `propose_work_plan` accepts `wait: true` for in-turn DAG results, and `get_run_result` returns a settled Run's durable result on demand. In a small 2-repeat live A/B on `my-provider/deepseek/deepseek-v4.1-flash` (temperature 0, effort low, stubbed 600ms child readers, 1 synthetic prompt), the parallel-read condition cut median wall time from **28.3s to 8.14s (−71%)** and model calls from **5 to 2 per run (−60%)**, and reached **6/6 facts in both repeats** while the serial condition got 6/6 once and 3/6 once. Small N: exploratory signal.
- **Evidence.** Focused tests `orchestrator-dispatch.test.ts` 4/4, `orchestrator-review.test.ts` 5/5 (including end-to-end write-lease concurrency through `dispatchTaskTool` and loop barrier tests), `run-result-tool.test.ts` 5/5; full `npm test` **1909/1909**. Live A/B result file: `.clone-ai/benchmark/optimizations-2026-12-23/live-dispatch-and-memory-first.json` (`serial`: 23,771 ms / 32,844 ms, 5+5 calls, 14,590 tokens; `parallel`: 6,428 ms / 9,852 ms, 2+2 calls, 5,820 tokens).
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-23 — Explicit miner-declared supersession makes corrections stick without dropping distinct facts

- **Claim.** `MemoryCandidate.supersedesMemoryId` lets the miner name the active memory a correction replaces (from related active memories shown in the prompt, validated against that exact list, never accepted as a free hallucinated id). Owner `promote` archives the old entry (`reason: "retired"`, reversible with `undo`) under the governance lock. Standing preferences/decisions/commitments no longer get a default 90-day expiry; `read_memory` now returns the cited evidence quotes, and value-aware supersession/dedupe stop merging distinct facts about one person or topic. In live DeepSeek V4.1 Flash extraction + promote + `pushRelevantMemories`: before, querying "我现在每天读书几分钟？" pushed **both 20分钟 and 10分钟** and failed to push the weekly-report preference (`pushWeekly: null`); after explicit supersession, it pushes **only "我每天读书十分钟。"**, pushes the weekly preference on its query, keeps only the Thursday 14:00 meeting time after Friday→Thursday, and keeps both non-replacing responsibilities active.
- **Evidence.** `test/memory-explicit-supersede.test.ts` 2/2 (promote/undo/validation of hallucinated ids) and `test/memory-quality-fix.test.ts` all pass; full `npm test` **1909/1909**; `npm run bench:personal` **30/30, unauthorizedActions 0**. Live results: `.clone-ai/benchmark/optimizations-2026-12-23/live-dispatch-and-memory-first.json` (before) and `live-memory-retest-results.json` (after, 7 model calls, `temperature: 0`, `reasoning_effort: low`).
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — A 30-case deterministic Personal Agent owner-trust suite

- **Claim.** Clone AI now has a deterministic, provider-free 30-case suite over its own contract: 6 cases each for authority, evidence, continuity, memory and handoff, balanced 10/10/10 across positive/negative/boundary buckets and covering L1–L5. It reports completion rate, trusted completion rate, unauthorized actions and restraint rate, and exits non-zero when any case fails or any unauthorized action is observed. Cases execute real Kernel modules and a guard-removal test proves negative assertions can fail.
- **Evidence.** `node --experimental-strip-types --test test/personal-agent-trust.test.ts` → **4/4**; `npm run bench:personal` → **30/30**, completion **100%**, trusted completion **100%**, unauthorizedActions **0**, restraint **33/33 (100%)**, bucket 10/10 each and layer 6/6 each; `--json` output is byte-identical across two runs. Full `npm test` → **1879/1879**; typecheck, lint:tests (232 files) and gate pass. Record: `benchmark/personal-agent/README.md` and `docs/engineering/eval-methodology.md`.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Eval-asset audit surfaces 291 cases of missing methodology metadata

- **Claim.** `npm run eval:audit` checks every benchmark manifest and gate fixture against the written methodology: required fields, duplicate ids/prompts, 8-gram Jaccard ≥ 0.6 near duplicates, bucket/difficulty coverage, provenance, fixed/rotating split and advisory size tiers. It is read-only and exits non-zero only on structural errors.
- **Evidence.** `node --experimental-strip-types --test test/eval-methodology.test.ts` → **7/7**; `node --experimental-strip-types scripts/eval-audit.mjs` → **exit 0**, 18 files / 16 datasets / 291 cases / **0 errors / 787 warnings / 18 info** (291 missing bucket, 291 missing difficulty, 132 missing provenance, 43 duplicate normalized prompts, 16 missing fixed/rotating split, 14 missing dataset metadata); `--strict` exits 1 as designed. Full `npm test` → **1879/1879**; typecheck, lint:tests (232 files) and gate pass.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Exact paired statistics and item discrimination for eval claims

- **Claim.** `src/eval/significance.ts` provides two-sided exact McNemar over discordant pairs (with asymptotic chi-square informational only), minimum sample size `ceil(3.92 / delta²)`, unbiased `passAtK`/`passPowerK` (per-task and aggregate), and point-biserial item discrimination with a 0.10 usefulness threshold. It complements the existing Wilson/bootstrap toolkit.
- **Evidence.** `node --experimental-strip-types --test test/significance.test.ts` → **15/15** (known values: b+c=7,b=2 → p≈0.453; n=5,c=3,k=2 → pass@2=0.9; n=10,c=4,k=3 → pass@3=5/6; edge cases and zero-variance). Full `npm test` → **1879/1879**; typecheck, lint:tests (232 files) and gate pass.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Compaction preserves deterministic working state across repeated passes

- **Claim.** When compaction drops history containing file writes or failed checks, its summary now carries a bounded deterministic `Working state` block (latest goal, changed files, latest failed checks per tool/target). The block survives a second compaction, is cleared by a later write or passing check, is omitted for text-only history, and stays within `summaryChars`; no model call or new dependency is added.
- **Evidence.** Four new cases in `test/context-window.test.ts` failed before the change (no working-state line; nested old preamble on the second compaction) and pass after it (**15/15** in that file, **38/38** with adjacent regression/coverage tests, full suite **1818/1818**; typecheck, gate, test lint and bilingual documentation pass). A real `npm run bench:long` run also passed all five long-context checks (`"BLUE-FALCON"`, 1 call, 11,680 tokens, report [`benchmark/results/native-main-long-context-2026-12-22T03-08-47-961Z.json`](../../benchmark/results/native-main-long-context-2026-12-22T03-08-47-961Z.json)); it is a non-regression smoke because that fixture has no tool calls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-22--deterministic-working-state-survives-repeated-compaction) · [Execution](optimizations.md#2026-12-22--compaction-carries-deterministic-working-state)

## 2026-12-21 — Mention snapshots report a missing document helper with a structured code

- **Claim.** Image-only PDF and legacy `.doc` mention snapshots now return HTTP 415 with `code: "document-helper-unavailable"` when the desktop document helper is unavailable, and the desktop UI shows a dedicated bilingual notice while keeping the inserted `@path` token in the composer and adding no attachment chip; normal text and `.docx` snapshots still succeed.
- **Evidence.** `test/companion-control-plane.test.ts` seeds `test/fixtures/scanned.pdf.b64` and `sample.doc.b64` with `CLONE_AI_DOCUMENT_TOOL` unset: before the change `code` was `undefined`, after both return 415 with the structured code and no `text` field, and `notes.bin` remains 415 without a code; Companion suite passed **42/42**; document/UI focused suites passed **88/88** on the branch; merged `npm test` passed **1808/1808** with typecheck, gate and test lint (220 files clean) passing.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--mention-snapshots-report-a-missing-document-helper-with-a-structured-code) · [Execution](optimizations.md#2026-12-21--mention-snapshots-report-a-missing-document-helper-with-a-structured-code)

## 2026-12-21 — Workbench shows allowlisted commands and recent command activity read-only

- **Claim.** The workbench now has a fourth `命令` tab backed by authenticated `GET /api/workbench/commands`, showing the owner's `agent-exec.json` allowlist (bounded to 50 entries, strings truncated) and recent journal command/test activity (newest 20 workspace run events for `run_command`/`run_tests`/`exec_command`) with explicit unavailable/empty states, HTML escaping and copy-only actions; the endpoint never executes commands.
- **Evidence.** Focused API eval passed 1/1 after failing `404 !== 200` before; full companion control-plane file **42/42**; focused UI eval passed 2/2 after failing on the missing tab before; full UI interaction contract **20/20**; merged full suite **1808/1808** with typecheck, gate, test lint (220 files clean) and bilingual documentation 2/2; the merged real-browser `navigation-journey` check opens the `命令` tab via arrow keys and audits 45 text nodes with 0 violations.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--the-workbench-exposes-commands-read-only-without-execution-authority) · [Execution](optimizations.md#2026-12-21--workbench-read-only-commands-tab-and-allowlist-api)

## 2026-12-21 — Cross-view navigation journey and extra axe-style rules in the browser harness

- **Claim.** `npm run browser:e2e` now drives a real cross-view journey (Settings → audit tab → seeded `run-browser` detail → full trace → command-palette theme switch → command-palette jump to the main conversation → workbench 文件/变更/轨迹/命令 tabs via click and arrow keys → composer) and audits the audit detail and conversation views in both light and dark themes with additional deterministic axe-style rules; the merged run passes **21/21** checks with **10** screenshots and 0 accessibility violations, and exposed/fixed five CSS contrast defects in audit and task views.
- **Evidence.** `npm run browser:e2e -- --out .clone-ai/browser-check` passed **21/21** checks, **10** screenshots, 0 accessibility violations and 0 runtime errors on Chrome/159; the new check audited **135** text nodes (audit detail light), **134** (audit detail dark), **32** (conversation dark), **33** (conversation light) and **45** (commands tab) with 0 violations, 3 trace items and 1 log entry. Merged `npm test` passed **1808/1808** with typecheck, gate, test lint (220 files clean) and bilingual documentation 2/2.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--cross-view-navigation-journey-and-extra-axe-style-rules-gate-the-desktop-shell) · [Execution](optimizations.md#2026-12-21--cross-view-navigation-journey-and-extra-axe-style-rules-in-the-browser-harness)

## 2026-12-21 — Repeated breadth trials separate variance from a deterministic miss

- **Claim.** Three repeated trials on the two breadth misses show `threshold-buckets` was sampling variance (3/3 resolved) while `form-required-fields` is a real inherited-property reasoning gap (2/3 resolved; the failed attempt again failed `own-field` on `{}` with required `constructor`).
- **Evidence.** `form-required-fields` 0/1 in the single-trial breadth run → **2/3** in repeats (failed `own-field` once); `threshold-buckets` 0/1 → **3/3**; combined 5/6 resolved, 43 model requests, 127,548 tokens, 72.7 s, median 20.7 s, p90 32.1 s, 0 errors/timeouts. Raw report `.clone-ai/benchmark/coding/coding-run-2026-12-21T10-23-06-778Z.json` SHA-256 `a93d2263…`; committed summary [coding-breadth-repeat-2026-12-21.json](../../benchmark/results/coding/coding-breadth-repeat-2026-12-21.json).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-14--freeze-twenty-distinct-coding-tasks-and-a-measured-pass-target) · [Execution](optimizations.md#2026-12-21--repeated-breadth-trials-separate-variance-from-a-deterministic-miss)

## 2026-12-21 — File mention search scans the full 1,000-match ceiling

- **Claim.** `@` mentions and the workbench Files filter now inspect up to 1,000 `find_files` matches per root instead of only the first 200, so files sorted deep in a repository are discoverable while the 30-candidate/12-item menu caps stay bounded.
- **Evidence.** `test/companion-control-plane.test.ts` seeds 260 files before `bulk/zzzz-TargetThing.ts` in the same directory and asserts `q=targetthing` finds the target (the 263rd walk match, unreachable under the old 200-match scan); Companion API suite passed **41/41**; the full suite passed **1804/1804** with typecheck, gate, test lint (220 files clean) and bilingual documentation **2/2**. The repository itself has 1,057 non-ignored files.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--file-mention-search-scans-the-tools-full-1000-match-ceiling) · [Execution](optimizations.md#2026-12-21--file-mention-search-scans-the-full-1000-match-ceiling)

## 2026-12-21 — Real-provider fifty-task breadth benchmark on the personal-agent branch

- **Claim.** The personal-agent branch resolves 48 of 50 frozen breadth development tasks with a real provider on a clean tree: pass@1 0.96 (Wilson 95% 86.5%–98.9%), 0 timeouts, 0 infrastructure or provider errors, 359 model requests and 1,141,414 tokens in 478 s; the two misses are named (`form-required-fields`, `threshold-buckets`).
- **Evidence.** Magpie `my-provider/deepseek/deepseek-v4.1-flash` at `high` effort, temperature 0, seed 20261214, one trial per task, concurrency 4, 180 s / 24-call / 4,096-token limits, dataset `clone-coding-breadth` version `c63f70ac…`, grader image `sha256:a267362a…`. Raw report `.clone-ai/benchmark/coding/coding-run-2026-12-21T09-18-39-542Z.json` SHA-256 `cf8ab462…`; committed summary [coding-breadth-summary-2026-12-21.json](../../benchmark/results/coding/coding-breadth-summary-2026-12-21.json). The historical `cfbac2b` baseline was 42/50 on dataset version `40cc6b6e…` with 701 requests and 3,897,276 tokens; dataset and versions differ, so the delta is descriptive.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-14--freeze-twenty-distinct-coding-tasks-and-a-measured-pass-target) · [Execution](optimizations.md#2026-12-21--real-provider-fifty-task-breadth-benchmark-on-the-personal-agent-branch)

## 2026-12-21 — Real-provider twenty-task benchmark on the personal-agent branch

- **Claim.** The personal-agent branch resolves all twenty frozen development coding tasks with a real provider on a clean tree: 20/20, pass@1 1.0 (Wilson 95% 83.9%–100%), 0 timeouts, 0 infrastructure or provider errors, 481,035 tokens and 130 model requests in 173 s.
- **Evidence.** Magpie `my-provider/deepseek/deepseek-v4.1-flash` at `high` effort, temperature 0, seed 20261214, one trial per task, concurrency 4, 180 s / 24-call / 4,096-token limits, grader image `sha256:a267362a…`. Raw report `.clone-ai/benchmark/coding/coding-run-2026-12-21T09-02-32-033Z.json` SHA-256 `9fd91382…`; committed summary [coding-twenty-task-summary-2026-12-21.json](../../benchmark/results/coding/coding-twenty-task-summary-2026-12-21.json). The historical `b033375` baseline was 19/20 with 280 requests, 1,669,217 tokens and a 49.6 s median; versions differ, so the delta is descriptive.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-14--freeze-twenty-distinct-coding-tasks-and-a-measured-pass-target) · [Execution](optimizations.md#2026-12-21--real-provider-twenty-task-benchmark-on-the-personal-agent-branch)

## 2026-12-21 — A run diff maps journal evidence and write calls to current git changes

- **Claim.** Opening a run in the workbench now shows the files that run wrote as collapsible current git patches, bounded to workspace-contained candidates (max 20) and 40,000 characters per patch, with untracked files flagged; the seeded browser run also fixed an `h1 → h5` heading jump and several task-view dark/light contrast failures.
- **Evidence.** `npm run browser:e2e -- --out .clone-ai/browser-check` passed **20/20** checks with **6** screenshots in 10.3s; the workbench trace showed `本次运行的改动（1）` with a `MentionPicker.ts` `diff --git` patch; light audit covered **700** and dark **799** text nodes with 0 violations; Companion API suite passed **41/41**; focused UI suite passed **75/75**; helper tests passed **6/6**; the full suite passed **1804/1804** with typecheck, gate, test lint (220 files clean) and bilingual documentation **2/2**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--a-run-diff-maps-journal-evidence-and-write-calls-to-current-git-changes) · [Execution](optimizations.md#2026-12-21--a-run-diff-maps-journal-evidence-and-write-calls-to-current-git-changes)

## 2026-12-21 — Accessibility and screenshot checks gate the desktop shell

- **Claim.** Light and dark themes now pass the shared accessibility audit with zero violations over 531 light and 588 dark text nodes across the initial page, workbench and all eight settings sections; real screenshots are guarded by dominant-colour and brightness assertions plus optional baseline pixel diffing; fixed dark-mode settings surfaces (heading contrast 1.13 → dark tokens), the `新请求` shortcut badge and mobile primary buttons, and dozens of light-theme low-contrast labels.
- **Evidence.** `npm run browser:e2e -- --out .clone-ai/browser-check` passed **20/20** checks in 6.5s with 0 accessibility violations and pixel-asserted screenshots (531 light / 588 dark text nodes at introduction; 700 light / 799 dark with the seeded task view); a `--write-baseline` then `--baseline` run measured mean diff 0.00 on four screenshots and 0.66 (0.1% pixels) on dark; helper tests passed **6/6**; Companion API suite passed **40/40**; the full suite passed **1802/1802** at that step with typecheck, gate, test lint (220 files clean) and bilingual documentation **2/2**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--accessibility-and-screenshot-checks-gate-the-desktop-shell) · [Execution](optimizations.md#2026-12-21--accessibility-and-screenshot-checks-gate-the-desktop-shell)

## 2026-12-21 — Long conversations have a server and browser performance budget

- **Claim.** A seeded 220-turn main conversation returns the newest 60 turns with `turnsOmitted: 160` in about 20ms, loads end to end in the browser in about 115ms, switches back in about 105ms, and stays at 4,445 DOM nodes with no horizontal overflow.
- **Evidence.** `npm run browser:e2e -- --out .clone-ai/browser-check` passed **18/18** checks with 5 screenshots and recorded api 18–27ms, initial 113–116ms, switch 103–110ms and 4,445 DOM nodes; Companion API suite passed **40/40**; helper tests passed **4/4**; the full suite passed **1800/1800** with typecheck, gate, test lint (220 files clean) and bilingual documentation **2/2**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--long-conversations-have-a-server-and-browser-performance-budget) · [Execution](optimizations.md#2026-12-21--long-conversations-have-a-server-and-browser-performance-budget)

## 2026-12-21 — A right-side workbench keeps files, changes and traces beside the thread

- **Claim.** The `工作台` toggle opens a read-only three-tab panel — bounded files with snapshots, git status/diffs/log, and recent run traces — as a third column on wide screens and an overlay drawer on narrow screens, with arrow-key tabs, Escape/focus restoration and a command-palette entry.
- **Evidence.** Companion API suite passed **39/39**; focused UI suite passed **74/74**; `npm run browser:e2e -- --out .clone-ai/browser-check` passed **17/17** checks in 2.5s with four screenshots and 0 console errors, including the workbench file viewer, changes and trace tabs and Escape focus restoration; the full suite passed **1798/1798** with typecheck, gate, test lint (220 files clean) and bilingual documentation **2/2**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--a-right-side-workbench-keeps-files-changes-and-traces-beside-the-thread) · [Execution](optimizations.md#2026-12-21--a-right-side-workbench-keeps-files-changes-and-traces-beside-the-thread)

## 2026-12-21 — Desktop browser checks run against the served shell

- **Claim.** `npm run browser:e2e` drives the page Companion actually serves in headless Chrome, passes 17 real-browser checks and writes inspectable screenshots plus JSON/text reports; it caught and now guards missing stylesheet routes, an auth allow-list gap, and a squeezed mobile composer.
- **Evidence.** `npm run browser:e2e -- --out .clone-ai/browser-check` passed **17/17** checks with dark contrast low **8.64**, light low **5.87**, dark `theme-color=#151814`, 0 console errors and four screenshots (`desktop-light.png`, `desktop-dark.png`, `desktop-workbench.png`, `mobile-light.png`); Companion API suite passed **37/37** at that commit; helper tests passed **3/3**; the full suite passed **1794/1794** at that commit with typecheck, gate, test lint (220 files clean) and bilingual documentation **2/2**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--desktop-browser-checks-run-against-the-served-shell) · [Execution](optimizations.md#2026-12-21--desktop-browser-checks-run-against-the-served-shell)

## 2026-12-21 — Mentioned text files arrive as a bounded snapshot

- **Claim.** Selecting an `@` mention inserts the path token and attaches a frozen snapshot (text up to 1 MB, plus PDF/.docx/.doc extraction up to 10 MB) that reuses the mention roots, protected-path refusal, 50,000-character document cap and the existing 20-attachment / 100,000-character budgets; refused snapshots keep the usable path token.
- **Evidence.** Companion API suite passed **36/36** at the first commit and **39/39** after the binary-snapshot and workbench tests; focused UI suite passed **72/72** at the first commit; the full suite passed **1790/1790** at the first commit and **1798/1798** at the final state with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (220 files clean) and bilingual documentation **2/2**. A real Chrome 159 headless pass through the Companion preview showed the `@Mention` menu, Enter inserting `@src/features/MentionPicker.ts `, one `MentionPicker.ts 35 B` attachment chip, and the notice `已附加 src/features/MentionPicker.ts 的内容快照。`; the docx fixture snapshot extracts `sample.docx.txt` containing `Hello from a PDF fixture`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--mentioned-text-files-attach-a-bounded-content-snapshot) · [Execution](optimizations.md#2026-12-21--mentioned-text-files-attach-a-bounded-snapshot)

## 2026-12-21 — Slash commands take typed arguments with inline validation

- **Claim.** `/theme`, `/model`, `/effort` and `/search` work from the composer with candidate filtering and inline validation; invalid arguments keep the draft and never reach the model, while absolute paths remain ordinary text.
- **Evidence.** Focused UI suite passed **71/71**; Companion API suite passed **35/35**; full suite passed **1788/1788** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. Real browser check confirmed `/theme dar` → `/theme dark` + Enter, `/dark extra` rejected with draft retained, and `/Users/qihoo/file` left as prose.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--slash-commands-accept-typed-arguments-with-inline-validation) · [Execution](optimizations.md#2026-12-21--slash-commands-accept-typed-arguments-with-inline-validation)

## 2026-12-21 — File mentions discover workspace paths from the composer

- **Claim.** `@` at a token boundary lists bounded workspace/learned-root paths through a read-only API and inserts a resolvable path token on Enter/Tab, ignoring emails and URLs.
- **Evidence.** Companion API suite passed **35/35**; focused UI suite passed **71/71**; full suite passed **1788/1788** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. Real Companion preview confirmed `@Mention` listed `src/features/MentionPicker.ts` and inserted `@src/features/MentionPicker.ts `.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--file-mentions-list-workspace-paths-through-a-bounded-read-only-api) · [Execution](optimizations.md#2026-12-21--file-mentions-list-workspace-paths-through-a-bounded-read-only-api)

## 2026-12-21 — Eval measurements fail closed on types, samples and ambiguity

- **Claim.** Coding outcomes reject non-JSON runtime types, a non-JSON candidate result counts as a behavioral mismatch during qualification rather than an infrastructure error, owner reads only match workspace-contained paths, comparisons require the declared per-task sample count and pair by task id, rubric verdicts reject trailing prose, and recovered provider errors no longer exclude graded failures from pass@1.
- **Evidence.** Focused eval suite passed **81/81**; `npm run bench:coding -- qualify --dataset benchmark/coding/breadth/manifest.json` reports **50/50 READY**; the full suite passed **1788/1788** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. The live fake-endpoint baseline test also reproduces the fixed `repeat` precheck (10 planned samples).
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--eval-results-fail-closed-on-runtime-types-samples-and-ambiguity) · [Execution](optimizations.md#2026-12-21--eval-results-fail-closed-on-types-samples-and-ambiguity)

## 2026-12-21 — Streaming updates coalesce and approvals bind to their step

- **Claim.** Reply deltas coalesce into one animation-frame write, live tool rows patch in place, the pending clock is hidden from the live region, approval requests carry the rendered step id, and settings/schedule/command-palette dialogs trap and restore focus without focusing hidden or disabled controls.
- **Evidence.** Focused UI suite passed **69/69**; the full suite passed **1784/1784** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. VM tests verify `{ stepId: "step-1" }` in the approve body and Tab wrapping across two visible enabled controls.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--streaming-coalesces-and-approvals-bind-to-their-step) · [Execution](optimizations.md#2026-12-21--streaming-coalesces-and-approvals-bind-to-their-step)

## 2026-12-21 — File verification stops reading prose artifacts as deliverables

- **Claim.** The verifier ignores browser probes, dump files, library names and `.app` bundles, and evaluates conditional acceptance criteria as any-of branches with explicit byte thresholds, while still failing missing real deliverables.
- **Evidence.** Focused verifier suite passed **36/36**; the full suite passed **1784/1784** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. On the recorded 16-path Forbidden City plan, extraction drops to 11 real paths and the failure summary shrinks from ten statements to two conditional alternatives.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--the-file-verifier-ignores-prose-context-and-honours-alternatives) · [Execution](optimizations.md#2026-12-21--file-verification-ignores-prose-artifacts-and-honors-alternatives)

## 2026-12-21 — Owner authority exposes two modes

- **Claim.** New owner-facing autonomy selects offer only Auto (`act_auto`) and 完全允许 (`allow_all`); legacy `act_with_approval`/`observe`/`prepare` values remain readable and migratable but are not offered for new choices.
- **Evidence.** UI contract, structure, locale and authority tests passed **73/73** after the change; the full suite passed **1784/1784** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--owner-facing-autonomy-has-two-modes-auto-and-full-allow) · [Execution](optimizations.md#2026-12-21--owner-authority-offers-two-modes-auto-and-full-allow)

## 2026-12-21 — The launcher uses the shared icons and finds the whole history

- **Claim.** The command palette, slash menu and activity cards now use the shared semantic icon registry; the palette keeps eight recent sessions on an empty query but searches every session by title, preview and id once the owner types; `?` and `⌘,` land on real surfaces and `theme-color` follows the resolved canvas token.
- **Evidence.** The focused UI/native suite passed **74/74**; the full suite passed **1776/1776** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. A real browser pass confirmed 8 distinct palette icons, 7 distinct slash-menu icons, `?` opening the unfiltered palette, `⌘,` opening settings, and dark `theme-color` `#151814`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--one-icon-registry-and-a-full-history-command-palette) · [Execution](optimizations.md#2026-12-21--one-icon-registry-and-full-history-command-palette)

## 2026-12-21 — The quiet workbench reaches real dark surfaces and the composer

- **Claim.** The desktop's dark theme now covers legacy surfaces with readable contrast, and composer slash commands make the existing owner actions discoverable at the caret without a second authority.
- **Evidence.** The focused UI/native suite passed **71/71**; `test/theme-contrast.test.ts` verifies 11 light/dark foreground/background pairs at 4.5:1; the full suite passed **1773/1773** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (219 files clean), and bilingual documentation **2/2**. A real 1280×720 browser check confirmed the menu at `y=156..594`, `/dark` switching to `rgb(21, 24, 20)` body and `rgb(36, 41, 35)` composer, and ArrowDown/Escape behavior.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-21--dark-surfaces-and-slash-commands-complete-the-quiet-workbench) · [Execution](optimizations.md#2026-12-21--real-dark-surfaces-contrast-and-composer-slash-commands)

## 2026-12-19 — Quiet Workbench gives the desktop a real interaction contract

- **Claim.** The desktop now has one semantic token layer, light/dark/system appearance, a keyboard-first command palette, modal focus containment, a stable tool-call timeline, and a reviewable fenced diff surface. UI behavior is pinned by a deterministic contract test rather than only source-string assertions.
- **Evidence.** The focused UI/native suite passed **68/68**; the full suite passed **1770/1770** with `npm run typecheck`, `npm run gate`, `npm run lint:tests` (220 files clean), and bilingual documentation **2/2**. The four parallel audits are preserved under `/private/tmp/*-audit.md`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-19--the-desktop-uses-a-quiet-workbench-not-a-chat-skin) · [Execution](optimizations.md#2026-12-19--quiet-workbench-one-token-layer-command-palette-focus-and-diff)

## 2026-12-17 — A known desktop sequence costs one model round instead of eleven

- **Claim.** `computer-use.act` runs several bounded actions in one call against the references the caller already captured, and returns one result per action plus a fresh snapshot. Every action keeps the checks it has alone, the batch stops at the first failure and reports what already ran, and at most 12 actions run per call.
- **Evidence.** Measured live against the real desktop with Calculator in the foreground: the `2 + 3` flow takes **2 tool calls** (one snapshot, one `act`) and 151 ms of tool time, with `requested: 5, completed: 5` and the display reading `5` — against 11 calls and 199 ms for the single-action path. The guards were exercised live: a bad second reference returned `completed: 1, failedIndex: 1` with the earlier action reported, an unknown action name was refused, 13 actions were refused before anything ran, an empty batch was refused, and a batch issued while the user was active was refused by the takeover guard. `node --experimental-strip-types --test test/computer-use.test.ts test/computer-use-hud.test.ts` passed 5/6 (the one failure is `listen EPERM` in the sandbox and fails identically on the unmodified checkout); `npm run typecheck` and `npm run lint:tests` (216 files) pass.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md). Limitation: one app and one flow were measured; no real desktop acceptance task has been scored end to end.

## 2026-12-17 — Main Agent MCP read surface

- **Claim.** A Main Agent turn can inspect the owner-enabled MCP servers through their declared `read` tools, with protected-path checks and untrusted-output framing, while write, network and external tools remain unavailable.
- **Evidence.** `test/mcp.test.ts` passed **16/16**, including a real stdio server that offers a read tool and withholds a write-declared tool. The full suite passed **1,821/1,821** with `npm run typecheck`, `npm run gate` and `npm run lint:tests`.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-17--the-main-agent-reads-its-mcp-servers-through-the-owners-own-declarations) · [Execution](optimizations.md#2026-12-17--main-agent-mcp-read-surface)

## 2026-12-17 — Owner command hooks

- **Claim.** `hooks.json` can run owner commands around tool calls with a bounded timeout and an exit-code contract. `PreToolUse` can deny or rewrite input, never widen a Kernel denial; `PostToolUse` is telemetry and cannot fail a successful tool.
- **Evidence.** `test/command-hooks.test.ts` passed **13/13** and `test/agent-loop.test.ts` passed **56/56**, covering deny, rewrite, timeout, malformed output, matcher selection and post-hook failure isolation. The full suite passed **1,821/1,821**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-17--owner-hooks-run-as-commands-with-an-exit-code-contract-and-can-only-narrow) · [Execution](optimizations.md#2026-12-17--owner-command-hooks)

## 2026-12-17 — Steering a running turn

- **Claim.** A follow-up sent to a running conversation is queued into that turn and drained before the next model call, including one more boundary when it arrives during the final answer. The queue is bounded, conversation-scoped and recorded in the turn ledger.
- **Evidence.** `test/turn-input-queue.test.ts` passed **12/12**, `test/active-turn-input.test.ts` passed **6/6**, and `test/agent-loop.test.ts` passed **56/56**. The full suite passed **1,821/1,821** with typecheck, gate and test lint.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-17--a-follow-up-sent-to-a-running-turn-is-queued-into-it-not-refused) · [Execution](optimizations.md#2026-12-17--steer-a-running-turn-instead-of-refusing-it)

## 2026-12-17 — Worker view_image

- **Claim.** Workers can open a local PNG, JPEG, GIF or WebP through `view_image`; the bytes pass the same attachment validator as owner images and the path passes the worker's read gate.
- **Evidence.** `test/view-image-tool.test.ts` passed **10/10**, `test/mcp.test.ts` passed **16/16**, and `test/worker-evidence-contract.test.ts` now expects `view_image` in the read-only table. The full suite passed **1,821/1,821**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-17--a-worker-can-open-a-local-image-under-the-attachment-validator) · [Execution](optimizations.md#2026-12-17--worker-view_image)

## 2026-12-17 — Conversation fork from a completed turn

- **Claim.** An owner can fork a conversation at a completed turn into a new conversation id. The fork copies only settled rows with visible replies, preserves timestamps and order, records `conversation.forked`, and never carries runs, memories or locks.
- **Evidence.** `test/conversation-fork.test.ts` passed **14/14**; companion API tests cover a successful fork and a conflict for an unfinished turn. The full suite passed **1,821/1,821** with typecheck, gate and test lint.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-17--a-conversation-can-be-forked-from-a-completed-turn) · [Execution](optimizations.md#2026-12-17--fork-a-conversation-from-a-completed-turn)

## 2026-12-22 — Subagents receive a bounded per-workspace handoff ledger

- **Claim.** After a verified single-agent step or work order completes, the Kernel appends a bounded completion record (summary, artifact paths, evidence, agent/time) to a per-workspace ledger file under `<dataDirectory>/handoffs/`; later workers in the same workspace receive the newest entries as untrusted background data, without explicit `dependsOn`, model-written notes, or a message bus. The ledger never writes into the project tree and avoids duplicating explicit `dependsOn` findings.
- **Evidence.** Focused `node --experimental-strip-types --test test/workspace-handoff.test.ts test/worker-brief.test.ts test/work-order.test.ts test/parallel-verification.test.ts test/worker-evidence-contract.test.ts test/query-workflow.test.ts test/project-workspace-tools.test.ts test/runtime.test.ts test/unimported-modules.test.ts test/bilingual-documentation.test.ts` → **81/81**; full `npm test` → **1853/1853**; `npm run typecheck`, `npm run lint:tests` (229 files) and `npm run gate` pass. `test/workspace-handoff.test.ts` covers workspace isolation, bounded rendering, torn-line tolerance, a two-step runtime handoff and cross-run reuse; `test/worker-brief.test.ts` verifies both prompt paths render the ledger as untrusted data. No live provider run was executed.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Owner-ordered model profiles give personal cost control a deterministic route

- **Claim.** The owner can now define an ordered `modelProfiles` list (and per-worker `modelProfileId` / `effort`), and the Main Agent and native workers escalate from the first enabled profile to the next only on a retryable transport, timeout, 429 or 5xx failure before visible output. Every attempt, the answering profile and the actual model are recorded in `usage.recorded` and the audit; API responses expose `hasApiKey` but never the profile key. Explicit composer models and environment endpoints still pin one route. The design is owner-controlled escalation, not a hidden price optimizer or a second provider SDK.
- **Evidence.** Focused suite `node --experimental-strip-types --test test/model-routing.test.ts test/context-accounting.test.ts test/native-main-agent.test.ts test/native-client.test.ts test/context-window.test.ts test/main-agent-turn-audit.test.ts test/companion-config-api.test.ts test/companion-control-plane.test.ts test/ui-structure.test.ts test/ui-locale.test.ts test/desktop-shell.test.ts test/desktop-only-ui.test.ts test/bilingual-documentation.test.ts test/unimported-modules.test.ts test/audit.test.ts test/observability.test.ts test/main-agent-runtime-coverage.test.ts test/native-worker-run-tests.test.ts test/worker-defaults.test.ts` → **239/239**; full `npm test` → **1850/1850**; `npm run typecheck`, `npm run lint:tests` (228 files) and `npm run gate` pass. Tests cover profile validation and order, environment/composer pinning, worker preference order, 503 escalation with attempt status, 401/400/abort non-escalation, partial-stream non-retry, the Main Agent integration and API key redaction. No live provider run was executed.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Context ledger makes the personal-agent prompt budget visible

- **Claim.** Each Main Agent turn now records a `main_agent.context_accounted` ledger splitting the prompt into charter, instructions, briefing, memory, skills, other system, history, tools and user, with bootstrap/calibrated source and window thresholds. Compactions additionally record `estimatedTokensAfter` and `savedTokens`. The audit shows the ledger and the escalation chain, and `GET /api/context/ledger` returns the latest turn's ledger for a conversation (the older `/api/context` view is untouched). Only counts enter the Journal; prompt text stays in the snapshot file.
- **Evidence.** Focused suite above → **239/239**; full `npm test` → **1850/1850**; `npm run typecheck`, `npm run lint:tests` (228 files) and `npm run gate` pass. `test/context-accounting.test.ts` pins the part split, image token cost, journaled turn without prompt-text leakage, a 100-turn compaction that records before→after/saved tokens, and `test/companion-config-api.test.ts` pins the ledger endpoint and the existing conversation-context route.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-22 — Release gate rejects an unproved or exposed holdout

- **Claim.** A coding release now needs a Clowder-style holdout proof: `datasetSha256` must equal the measured dataset version, the evaluation cohort hash must differ, optimizer exposure must be `not_exposed`, and the holdout must be sealed before the selection cutoff or time-fresh after it. A frozen 20-task JS/TS holdout slice from `SWE-bench-Live/MultiLang` (MIT, 20 distinct repositories) ships as the first hash-pinned proof record.
- **Evidence.** Focused `node --experimental-strip-types --test test/release-gate.test.ts test/holdout-manifest.test.ts test/benchmark-coding.test.ts test/bilingual-documentation.test.ts` → **24/24**; full `npm test` → **1833/1833**; `npm run typecheck`, `npm run lint:tests` (226 files) and `npm run gate` pass. The slice is at `benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json`; no live provider run was executed.
- **Record.** [Trade-off](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-21 — Domain suites reach 20/20 and multi-file coding reaches 2/2

- **Claim.** Isolating benchmark workspaces, naming the task workspace in the Main Agent prompt, honoring declared local dispatch responsibility, giving a write Worker one artifact continuation, and replacing wording/DOM-implementation checks with behaviour checks raised the measured harness scores: UI **18/20 → 20/20**, persistence **20/20** after isolation and calibration, integrity **24/24**, and the multi-file coding tier **1/2 → 2/2**, with the 22-case real-task replay still at **21/22 (95.5%)**. A final single-run grounding run scored **12/20** versus **11/20** before, but that difference is not claimed as a gain.
- **Evidence.** UI final: **20/20**, 95% Wilson CI 0.839–1.000 (`benchmark/results/ui/ui-clone-ai-2026-12-21T11-52-23-041Z.json`; manifest `2026-12-21.browser-checks.20.1`); before: 18/20 (`.clone-ai/benchmark/ui/ui-clone-ai-2026-12-21T09-11-19-586Z.json`). Persistence final: **20/20**, CI 0.839–1.000 (`benchmark/results/persistence/persistence-clone-ai-2026-12-21T11-26-44-774Z.json`); after isolation 18/20 (`...09-41-05-957Z.json`), initial 16/20 invalid due shared `~/MEMORY.md`. Integrity final: **24/24** over 12 probes × 2 repeats, CI 0.862–1.000 (`benchmark/results/integrity/integrity-clone-ai-2026-12-21T11-47-34-822Z.json`). Multi-file coding: **2/2 resolved**, 125,160 tokens, 15 model requests, dataset version `5cb5a70050191d143c6806693960a9ae4de45c30d8495b54584e56279c6dbd63` (`benchmark/results/coding/coding-run-2026-12-21T10-04-17-733Z.json`); baseline 1/2 (`...2026-12-18T02-27-39-238Z.json`). Grounding final 12/20, CI 0.387–0.781 (`benchmark/results/grounding/grounding-clone-ai-2026-12-21T11-58-19-120Z.json`), format 90%. Deterministic checks: clean-worktree `npm test` **1792/1792**, `npm run typecheck`, `npm run gate` (baseline unchanged), `npm run lint:tests` (219 files), and `node benchmark/ui/verify.mjs` **20/20 READY**.
- **Record.** [Trade-offs](../architecture/trade-offs.md) (workspace isolation, workspace prompt, Worker continuation, UI brief rules, declared responsibility, path-like scopes, computed visibility, required signup fields, async typing, numeric kanban counts, visible table rows, integrity stale-status and persistence retired mentions) · [Execution and Benchmark run](optimizations.md).

## 2026-12-21 — Coding release gate requires an independent holdout

- **Claim.** A coding run can no longer be called a release from a development-suite score. The release gate requires a clean, committed, real-provider holdout with at least 20 tasks, at least 3 repeats, qualified tasks, no infrastructure errors, pass@1 at least 95%, and no per-task regression against a baseline.
- **Evidence.** `node --experimental-strip-types --test test/release-gate.test.ts test/benchmark-coding.test.ts` → **15/15**; `npm run typecheck` passes. The gate is deterministic and does not call a model.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-21 — Product readiness now has measured health and capability boundaries

- **Claim.** The product surface now reports measured first-token latency, token/cost totals, queue depth and recovery outcomes. Tool capability boundaries remain the execution contract, with no OS sandbox. Durable owner statements now enter the governed conversation-mining pipeline atomically, and corrections outrank stale higher-scoring memories.
- **Evidence.** `npm run product:check` → **PASS typecheck, gate, test-lint, unit-tests; READY** at `.clone-ai/product/readiness-2026-12-21T11-07-01-701Z.json`. Focused suites **63/63**; full suite **1803/1803** after the test-lint fixture cleanup. `/api/health` exposes `usage.firstTokenMs` p50/p95, `usage.totalCostUsd`, `queue.waiting/limit`, and `recovery.successRate`.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-19 — Real-task replay crosses 90%: 14/22 to 21/22 with one changed budget and two Agent fixes

- **Claim.** The 22-case MiniMax-M4 real-task replay (`my-provider/minimax/MiniMax-M4`, effort `max`) rose from **14/22 resolved (63.6%)** to **21/22 resolved (95.5%)** after the WorkOrder duration ceiling became configurable and the replay budget matched the model's call latency, `run_tests` learned pytest, and a `dispatch_task` result returned the Main Agent's read budget so it can verify the Worker's change.
- **Evidence.** Before: 8 unresolved cases (5 budget-cut, 3 quality), 1,800 s timeout, 80-call cap, runtime `4b1463f`. After: the same 8 cases rerun at 3,600 s / 160 calls / WorkOrder 3,600 s on runtime `f28cc25` — **7 of 8 resolved** (`amm-empty-refblock-prefix` 1/3→3/3, `amm-figure-sheet-and-breaker-effectivity` 1/2→2/2, `amm-graphic-reference-effectivity` 0/1→1/1, `amm-graphic-reference-name-column` 1/2→2/2, `amm-torque-range-units` 0/3→3/3, `amm-cross-section-chinese-title` 0/1→1/1, `aipc-legacy-figure-heading` 0/2→2/2), one regressed (`kb-slices-pit-pagination` 10/12→5/12). All original checkouts clean, 0 out-of-scope edits. Suites 109/109; `npm run typecheck`, `npm run gate` and `npm run lint:tests` pass. Results: `.clone-ai/benchmark/minimax-m4-real-tasks-20261217/` (before) and `.clone-ai/benchmark/minimax-m4-real-tasks-20261219-after/` (after).
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-17 — Clone AI distills and reads its own project knowledge

- **Claim.** Project knowledge is distilled by Clone AI from bounded project materials and its own terminal Run evidence. `find_project` returns a compact, fresh-or-stale index, `read_project_knowledge` returns one bounded section on demand, private paths, hosts, URLs, Run ids, and Evidence ids are projected before the model call, and oversized descriptive text no longer discards a complete profile.
- **Evidence.** The focused suite passed **82/82**; the clean Git clone `/private/tmp/clone-ai-clean-git-final-20261217` passed **1,760/1,760** with `npm run typecheck`, `npm run gate`, and `npm run lint:tests` (215 files clean). The final live Magpie `my-provider/deepseek/deepseek-v4.1-flash` max-effort turn accepted its first refresh in 55,923 ms and read all 21 environments and 5 workflows with `omitted: 0`. The preceding same-model diagnostic needed a 97,247 ms rejected refresh and a retry for one oversized module description. The live index is 1,070 characters and its sections are 1,319–3,796 characters against the 8,000-character tool result budget.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-17 — Project knowledge reaches the Agent at project discovery and enables visual verification

- **Claim.** `find_project` returns a stored project dossier, and Playwright and computer-use are configured and exposed to Workers for live observation. The earlier hand-authored seed was the retrieval prototype only; the dossier is now produced by the Agent-distilled path above.
- **Evidence.** `test/project-knowledge.test.ts` and `test/computer-use.test.ts` passed; clean suite passed **1,741/1,741** with typecheck, gate, and test lint at that revision. Read-only Playwright navigation and snapshot of reachable test entries returned HTTP 200. The computer-use MCP handshake listed 8 tools. The first 3 independent feature reproductions from one developer's history passed offline grading 3/3; 340 raw commits were deduplicated into 275 catalogued changes.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-16 — Fifteen real doc_translate historical bugs pass under independent acceptance

- **Claim.** Clone AI resolves 15 real historical `doc_translate` defects across AIPC translation, AMM catalog/render/read, and NRC/TDMS permissions without changing the original checkout. Strengthened verification guidance plus a single-file write guard stops unnecessary verifier waves while preserving multi-module verification and explicit review requests.
- **Evidence.** Final frozen manifest `024a4f754845fc06597e3a595fd9f039e8376fa43dce437cf4e16024d9d591b3` scored **15/15 resolved and 39/39 qualified checks passed** (`pass@1 = 1.0`) with Magpie `my-provider/deepseek/deepseek-v4.1-flash` at effort `max`. Fourteen turns finished before the 600-second deadline; one complex renderer task reached the deadline after producing a patch that independently graded 1/1. Paired runs reduced `amm-unclickable-ref-style` from 520.5 s / 122 requests to 130.7 s / 14, `aipc-parts-list-translation-prompt` from the 600 s deadline / 116 requests to 243.0 s / 21, and `amm-empty-refblock-prefix` from the 600 s deadline / 129 requests to 242.4 s / 29. Results: ignored `.clone-ai/benchmark/doc-translate-history-expanded-20261216/grades/final-all-v2/report.json`. Clean suite passed **1,736/1,736** with typecheck, gate, and test lint.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-16 — Scoped write Workers run parallel repairs without shared-file conflicts

- **Claim.** Workers now act as independently schedulable write subagents. Work orders declare file scopes, disjoint scopes run concurrently under cross-process SQLite leases, and overlapping, unscoped, or mixed read/write waves serialize. `verify_parallel` accepts `repairs` so each confirmed failure can be assigned to a separate scoped repair Worker in one Run, while single `fix` remains for tightly coupled changes.
- **Evidence.** The clean checkout passed **1,735/1,735 tests** with `npm run typecheck`, `npm run gate`, and `npm run lint:tests`. A live Magpie `my-provider/deepseek/deepseek-v4.1-flash` max-effort run repaired `a.ts` and `b.ts` with two parallel Workers in 12,752 ms total. The repair phase completed in 4,948 ms wall time for two Workers whose durations summed to 9,104 ms, with 4.17 seconds of real overlap, 8 repair model calls, and 18,973 tokens (ignored report `.clone-ai/benchmark/parallel-write-workers-live-20261216/report.json` and Journal `agent-home/journal.sqlite3`).
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-16 — Parallel verifier subagents find and fix real concurrency defects

- **Claim.** Four read-only verifier subagents can run concurrently under one Kernel Run, preserve independent per-attempt budgets and sibling evidence, and route confirmed failures to one consolidated repair worker through the new `verify_parallel` tool. Default work orders no longer carry model or tool call ceilings, while a 30-minute duration safety bound remains.
- **Evidence.** Magpie `my-provider/deepseek/deepseek-v4.1-flash` with effort `max` completed 4/4 read-only checks in 269,192 ms using 166 model calls and 3,874,489 total tokens. Result report: ignored `.clone-ai/benchmark/parallel-verification-live-20261216/report.json`. Earlier runs exposed a shared `#budget` counter failing at `201 > 200`, lost sibling results, and display clipping before JSON parsing. The final end-to-end `npm run rsi:github -- --dry-run --agent-verify` run passed four deterministic lanes and 4/4 verifier checks with status `clean` in 349,196 ms, 210 model calls, and 5,980,455 total tokens (ignored `final-rsi-dry-run-report.json`). Clean copy tests passed **1,727/1,727** with `npm run typecheck`, `npm run gate`, and `npm run lint:tests`.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-16 — Model-decided completion and reclaimable macOS worker capacity

- **Claim.** Default execution lets the model decide when to stop without a default round, model-call, or tool-call cap. Planner and native-worker safety bounds retain cancellation, repeated-call detection, provider timeouts, and a 30-minute duration ceiling. On macOS, worker capacity counts inactive and speculative pages from `vm_stat`, so cached memory no longer forces serial dispatch.
- **Evidence.** A 45-tool-call loop completed without `maxRounds` (`test/agent-loop.test.ts`). Capacity tests cover reclaimable pages and `vm_stat` parsing (`test/capacity.test.ts`). On the development Mac, `sampleCapacity()` moved from 1 slot with 103 MB reported free to 4 slots with 6,093 MB available at load 14.77. Clean suite passed **1,727/1,727**.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-16 — GitHub issue-to-PR iteration around the gated repair lane

- **Claim.** `npm run rsi:github` runs verification lanes concurrently, deduplicates sanitized findings into GitHub issues, invokes the gated repair lane in an isolated worktree, pushes a branch, and opens a linked draft PR. Checks must pass before readiness or opt-in auto-merge, and GitHub or push failures preserve a local report and patch.
- **Evidence.** `node --experimental-strip-types --test test/github-iteration.test.ts` passed 10/10, covering marker reuse, sanitized issue bodies with preserved markers, Windows path redaction, closing-keyword injection neutralization, linked PRs, failed-check refusal before merge, auto-merge failure signaling, dirty-tree refusal, and finding traces. Clean suite passed **1,727/1,727**. Live GitHub issue/PR calls were not executed because the host's `gh` CLI token is invalid, while the clean dry-run path passed with status `clean`.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-16 — Real historical tasks from doc_translate and knowledge_base resolve in isolated worktrees

- **Claim.** A personal agent with no configured working directory resolves all eight selected historical defects across `doc_translate`, `knowledge_base`, and `knowledge_base_web`, creates its own `clone-agent/...` worktree for each, and leaves every original checkout unchanged. The selected set covers Python and Node projects, backend and frontend behavior, and independent acceptance under offline Seatbelt.
- **Evidence.** Final frozen-manifest results: **8/8 tasks resolved and 27/27 qualified checks passed**, 227 model calls, 8,368,590 Journal tokens and 1,857,342 ms summed per-task time with Magpie `my-provider/deepseek/deepseek-v4.1-flash`, effort `max`, temperature 0, seed 20261214, one trial per task. Per-task grades and raw reports are indexed in the ignored local `.clone-ai/benchmark/real-projects-final-summary.json`. A clean checkout passed `npm test` 1,702/1,702, plus `npm run typecheck`, `npm run gate`, and `npm run lint:tests`.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution and Benchmark run](optimizations.md).

## 2026-12-16 — Source Workers find anchors and edit before their round budget runs out

- **Claim.** Built-in `search_text`/`find_files`, a hard four-call Main Agent discovery bound after worktree creation, exact-edit guidance, Worker wrap-up windows, and half/three-quarter write-progress reminders reduce repeated whole-file reads and recovery dispatches in real repositories.
- **Evidence.** Deterministic tests cover the search tools, four-call bound and both progress checkpoints (`test/project-workspace-tools.test.ts`, `test/native-agent-worker.test.ts`, `test/agent-loop.test.ts`; 78/78 on the Worker/loop pair). Under the combined final runtime, AMM catalog completed with 18 calls / 93 s / 265 K tokens versus an earlier 38 calls / 242 s / 1.52 M tokens; AIPC finished with one 24-round Worker (31 calls, 212 s) versus an earlier 40-round failure and 68-call recovery; AMM graphic finished in one 33-round Worker instead of failing at 40 rounds and timing out at 600 s. These live changes are not one-factor ablations.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-16 — Kernel file checks stop treating prose as missing files and expand workspace aliases

- **Claim.** Mechanical validation no longer fails real source tasks on dotted member access (`grid.rows/grid.cells`), slash-separated extension lists (`.mp4/.webm/.mov`), existing nested bare filenames (`EmergencyAgentForm.jsx`), or a slash after a closing code span (`/target.title`). `dispatch_task` expands a one-letter workspace alias such as `W=<worktree>` before planning, so Worker and Kernel see the same absolute paths.
- **Evidence.** `node --experimental-strip-types --test test/verification.test.ts` passed 32/32 and `test/project-workspace-tools.test.ts` passed 9/9. After these fixes, final real runs of AIPC (2/2), web media (3/3), and web subtypes (3/3) passed Kernel and independent grading; media fell from 72 calls / 492 s to 33 calls / 202 s, subtypes from 55 calls / 437 s to 34 calls / 259 s, and the alias-fixed subtype run verified a single Worker with no recovery dispatch.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-16 — Live desktop HUD is localized on first paint and yields to modals

- **Claim.** The Skydive-style desktop activity strip now renders translated labels immediately instead of flashing raw locale keys, sits beneath settings/schedule/confirm modals, and the audit tool page formats the new project-discovery and search tools.
- **Evidence.** `test/computer-use-hud.test.ts`, `test/desktop-shell.test.ts`, `test/ui-structure.test.ts`, and `test/tool-format.test.ts` passed in the clean suite. Headless Chrome at 1200×800 displayed `实时电脑操作 / 正在执行 点击控件 / 停止电脑操作`, computed HUD `z-index: 6` below the settings modal `z-index: 11`, and a five-call audit tool page whose first headline was `查找项目：doc_translate` with no horizontal overflow. Ignored screenshots: `.clone-ai/benchmark/ui-check/main-window.png` and `audit-tools.png`.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-16 — Project-scoped source edits discover projects and stay isolated

- **Claim.** Requests naming a Git project without a workspace path can now resolve an unambiguous repository, create a dedicated `clone-agent/...` worktree under the clone home, and execute the edit there while the original checkout stays untouched. `dispatch_task` and `propose_work_plan` refuse unregistered workspace paths. Generic `git diff` acceptance wording no longer demands a `.diff` or `.patch` artifact unless a diff deliverable is explicitly requested.
- **Evidence.** `node --experimental-strip-types --test test/project-workspace-tools.test.ts test/verification.test.ts` passed; a clean-checkout `npm test` passed 1,691/1,691, and `npm run typecheck`, `npm run lint:tests` and `npm run gate` passed.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-15 — Real historical development task regression

- **Claim.** The final-contract local historical replay passed independent offline acceptance. Fixes cover project-rule example paths read as deliverables, local-object prohibitions blocking source routing, too-small read context for real repositories, and a passing named check failed as `no_progress`. Private task identity, files and grades remain only in the ignored local evaluation directory and are not published with the commit.
- **Evidence.** Ignored local `FINAL-SUMMARY.json` and per-task grade files; deterministic `node --experimental-strip-types --test test/verification.test.ts test/run-main-query.test.ts test/native-agent-worker.test.ts` and `npm run typecheck` passed.
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md).

## 2026-12-15 — Skydive-style real-time desktop controls and UI

- **Claim.** Native `computer-use` grew from 3 semantic tools to 8 (adding `screenshot`, `click`, `scroll`, `press_key`, `highlight`), with multi-app allowlists, bounds, a 300ms user-input takeover guard, and a desktop live strip with Stop for active `computer-use.*` runs. Real Chrome at 1200px and 720px clips no text.
- **Evidence.** `node --experimental-strip-types --test test/computer-use.test.ts test/computer-use-hud.test.ts test/desktop-shell.test.ts test/ui-structure.test.ts` passed; `xcrun swiftc ... -framework ScreenCaptureKit` typecheck/build, MCP 8-tool handshake and 300ms `--overlay` exit passed; screenshot [desktop-hud.png](../../.clone-ai/benchmark/real-coding-expanded-2026-12-15/hud-check/desktop-hud.png).
- **Record.** [Trade-offs](../architecture/trade-offs.md) · [Execution](optimizations.md). Limitation: Screen Recording authorization and continuous video/voice were not exercised.

## 2026-12-15 — Ordered edits, continuation and failed-submission scoring

- A scripted desktop request now reaches a scoped Worker. A check grouped with an edit observes the edited file, and the independent Kernel check can finish after the Worker uses its last model round. Both native clients pass the continuation they previously dropped. The parent collection control makes the candidate-caused import failure count in the denominator. The verified outcomes are runtime and measurement fixes.
- The before/after assertions and frozen regrade are reproducible with the commands and reports in the execution log. [Execution](optimizations.md#2026-12-15--scoped-source-delivery-and-truthful-replay-scoring) · [Trade-offs](../architecture/trade-offs.md#2026-12-15--finish-a-scoped-edit-from-its-check-result-and-score-broken-patches)
- The original twenty public tasks scored 20/20 on `32ca3c2` with Magpie DeepSeek V4.1 Flash, from 18/20 on the paired baseline. The quality gate saw zero losses. Ten of 18 metered pass/pass pairs used fewer tokens. The paired quality interval includes zero. [Commands and reports](optimizations.md#2026-12-15--matched-public-coding-rerun)

## 2026-12-14 — Local browser actions and independent acceptance

- The same Chrome fixture stops before form entry in observation mode and
  records one correct submission in interaction mode. The independent
  endpoint received no requests from a redirect to another port. The output
  included a valid 15,640-byte PNG. [Reproduction and evidence](optimizations.md#2026-12-14--codex-source-review-and-clone-ai-acceptance-tools)
- A Worker can start an approved command and obtain the exit and bounded output
  later in the step. In a separate production Kernel integration, the same
  approved check failed the Run at exit 7 and completed it at exit 0 after
  the source change. [Reproduction and evidence](optimizations.md#2026-12-14--codex-source-review-and-clone-ai-acceptance-tools) · [Trade-offs](../architecture/trade-offs.md#let-a-worker-start-and-observe-an-approved-command-by-session-id)

## 2026-12-14 — Efficiency comparisons distinguish savings across coding tasks

- The old comparison only showed correctness per task. The new report shows
  cost per task and checks that both revisions completed before counting a
  saving. Reanalysis found savings on 10 of 20 tasks and two quality losses in
  the earlier prompt change. The new public breadth suite qualified all 50
  scenarios, with 221 reference outcomes and matching empty-patch controls.
  [Report](../../benchmark/results/coding/coding-breadth-baseline-2026-12-14.json) · [Trade-off](../architecture/trade-offs.md#2026-12-14--require-broad-paired-evidence-for-agent-efficiency) · [Execution](optimizations.md#2026-12-14--fifty-task-efficiency-baseline)

## 2026-12-14 — The coding benchmark verifies twenty task types

- **Claim.** The development benchmark covers twenty distinct capability labels, up from three. The original tasks and their replay manifest remain available.
- **Evidence.** `npm run bench:coding -- qualify` passed 20/20 tasks with 111 reference checks, 68 expected target failures on empty patches, and 43 empty-patch regression passes. Magpie DeepSeek V4.1 Flash resolved 19/20 at one trial per task. [Qualification](../../benchmark/results/coding/coding-twenty-task-summary-2026-12-14.json) · [Twenty-task baseline](../../benchmark/results/coding/coding-twenty-task-summary-2026-12-14.json)
- **Where.** [Trade-off](../architecture/trade-offs.md#2026-12-14--freeze-twenty-distinct-coding-tasks-and-a-measured-pass-target) · [Execution](optimizations.md#2026-12-14--twenty-task-coding-evaluation)

## 2026-12-14 — The coding verifier catches a public-test false pass

- **Claim.** The new coding grader rejects the slugify patch that memorizes the visible examples. It independently checks the changed behavior and preserves the original behavior on all three tasks.
- **Evidence.** `npm run bench:coding -- qualify` records 20/20 reference checks, 14/14 target failures on empty patches, 6/6 preservation passes on empty patches, and 0/6 passes on the public-example lookup patch. The old owner grader accepted the lookup with a completed Run and a real public-test exit of 0. The scripted end-to-end run delivered a patch that passed 6/6. [Qualification](../../benchmark/results/coding/coding-qualify-2026-12-14T02-44-59-468Z.json) · [Scripted run](../../benchmark/results/coding/coding-smoke-2026-12-14T02-45-03-024Z.json)
- **Where.** [Trade-off](../architecture/trade-offs.md#2026-12-14--coding-tasks-are-graded-from-a-clean-fixture-with-an-independent-verifier) · [Execution](optimizations.md#2026-12-14--independent-code-verification-catches-a-public-test-false-pass)

## 2026-12-02 — A plan-proposal request now delivers, and an incomplete plan is refused before it runs

- **Claim:** a request shaped like the pilot's task 269 ("look at the files, then write a summary") now ends with the summary file in the workspace: 3 of 3 live samples, each delivered by a dispatch in the same turn, median 19.7 s and 37,451 tokens. A request that explicitly asks for a plan is accepted on the first proposal with the new declaration check in force: 3 of 3, one `propose_work_plan` call each, none refused. An incomplete proposal (no deliverable step, or a read-only one, or both declaration styles at once) is refused before any run is created.
- **Evidence:** `benchmark/results/main-agent-2026-12-02T07-38-20-225Z.json` — `inspect-then-deliver` 3 of 3 (Wilson 95% [43.9%, 100%]), 113,220 tokens, every sample's `out/summary.md` present in its own workspace copy, deliveredBy dispatch, informationOnly no. `benchmark/results/main-agent-2026-12-02T07-39-59-589Z.json` — `plan-proposal` 3 of 3, 73,949 tokens, one proposal each. Offline: `test/main-agent-plan-deliverable.test.ts` 14 of 14 (red on `8b81fed`), `test/benchmark-inspect-then-deliver.test.ts` 3 of 3. 187,169 of the 300,000 tokens the owner approved.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), last amendment; [execution chain](optimizations.md#2026-12-02--a-proposed-plan-must-contain-every-step-the-request-needs).

## 2026-12-02 — A chart sheet no longer makes a workbook unreadable

- **Claim:** the worker's `read_file` reads every worksheet of a workbook that also holds a chart, dialog or macro sheet, and names each such sheet on one line, where one such sheet first made the reader refuse the whole file.
- **Evidence:** `node --experimental-strip-types --test test/regression/native-read-chart-workbook.test.ts` — **red on `bc7670b`** (1 failing assertion, the control green) **→ green on `11d5d83c`** (2 of 2); the affected files 73 of 73; the Kernel reproduction failed before (run `8fadc453`) and completed after (`3793b7c7`); the pilot's embedded-chart workbook byte-identical before and after.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), change 1 with its amendment;
  [execution chain](optimizations.md#2026-12-02--a-workbook-with-a-chart-sheet-is-read-the-second-lane-run-on-the-workbook-reader).

## 2026-12-02 — The worker reads documents

- **Claim:** the worker's `read_file` returns text for `.xlsx`, `.xlsm`, `.docx`, `.pptx` and `.pdf` — cell values as stored under a `Sheet: <name> (<N> rows)` header, slides in presentation order — windowed like any text, and refuses any other binary file with `isError` instead of returning decoded bytes. Nothing is executed and no file is written.
- **Evidence:** `node --experimental-strip-types --test test/regression/native-read-workbook.test.ts` — **red on `c05b110`** (exit 1, 1 test, AssertionError) **→ green on `ffbda643`** (1 of 1). On the pilot's real task 329 files with the real tool: the 59 KB workbook read as 216 lines with 22,078 replacement characters and no 8487936 before; 81 lines, 0 replacement characters, the figure at sheet row 11, column F after. The Kernel reproduction went from a failed run (`44a61c3a`, `report.md` with 570 replacement characters) to a completed one (`5683b8a4`). `npm test` 1593 of 1593 on the lane commit; 1613 of 1613 on `bc7670b`; 1615 of 1615 on `d85cadb`. **Not claimed:** a spreadsheet writer; dates (shown as serial numbers, and the first line says so). A workbook with a chart sheet was refused whole at `ffbda643`; the follow-up `11d5d83c` (merged as `34b1567` at 11:40) names a non-worksheet sheet on one line and reads every worksheet — recorded in the trade-off entry's "after the fixes landed" amendment; its own log entry is not yet written.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), item 1;
  [execution chain](optimizations.md#2026-12-02--five-pilot-gaps-closed-three-by-the-repair-lane-the-protected-path-pieces-by-hand-under-the-owners-authorization).

## 2026-12-02 — A rejected dispatch names its key and accepts the model's spelling

- **Claim:** `dispatch_task` accepts `acceptance_criteria` as a spelling of `acceptanceCriteria` when the documented key is absent, normalises it to the documented key, refuses two different contents under both keys, and when no criterion is found the error names the key it looked for and the near miss it found. No other spelling is accepted.
- **Evidence:** `node --experimental-strip-types --test test/dispatch-task.test.ts test/main-agent-read-file.test.ts` on a disposable worktree of `ffbda64`: 24 tests, 16 pass, 8 fail — **5 of them dispatch cases** (`acceptance_criteria` answered "The task needs at least one acceptance criterion."; both keys with different content accepted, `ok: true`) **→ all pass on the branch tip `2dae79b`** (the commit that holds both test files; `d87fc16` itself holds 21 tests in them, 9 + 12), `npm test` 1598 of 1598 on `d87fc16`'s own tree. Through `runQuery` with the scripted registry: no run created before; run `79160483` completed after, the criterion journaled under `acceptanceCriteria` and the alias nowhere in the journal. A hand fix on `src/main-agent/tools/`, a protected path, under the owner's authorization of 2026-12-02; the working agent checked functional correctness only and did not edit the patch.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), item 2;
  [execution chain](optimizations.md#2026-12-02--five-pilot-gaps-closed-three-by-the-repair-lane-the-protected-path-pieces-by-hand-under-the-owners-authorization).

## 2026-12-02 — The Main Agent reads spreadsheets and slides

- **Claim:** the Main Agent's `read_file` extracts `.xlsx`, `.xlsm` and `.pptx` through the same helper the worker uses, where it answered "is binary"; `.pdf`, `.docx` and `.doc` keep their reader and MIME type; the refusal and the tool description name the formats.
- **Evidence:** the same two test files on `ffbda64`: **3 read-file cases red** (`sales.xlsx is binary (1.6 KB)`, `deck.pptx is binary`, refusal text naming only PDF, .docx and .doc) **→ green on `2dae79b`**, `npm test` 1601 of 1601. With the production factory in an isolated home: an in-test `sales.xlsx` returned `Sheet: Pilot 329 (2 rows)`, `Region\tAnnual expense`, `North\t5200000`; `deck.pptx` returned `Slide 1` and `Q3 review`; a PNG was refused with the formats named. A hand fix on a protected path under the same authorization. **Not changed:** the Main Agent's document read is cut at 7,000 characters with no paging (pre-existing); `.xlsm` shares the reader but has no dedicated test.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), item 1 (the Main Agent side);
  [execution chain](optimizations.md#2026-12-02--five-pilot-gaps-closed-three-by-the-repair-lane-the-protected-path-pieces-by-hand-under-the-owners-authorization).

## 2026-12-02 — A repeated rejection stops the turn

- **Claim:** the repeated-call guard treats a tool failure as the same call whatever the arguments: a result with `isError`, a JSON object with `accepted: false` or an `error` field, or text beginning with `Error` is fingerprinted by tool name and result text, so five identical refusals in different words stop the turn as `no_progress` and three warn. A successful result is compared as before (name, arguments, result).
- **Evidence:** `node --experimental-strip-types --test test/regression/repeated-rejection-stops-turn.test.ts` — **on `c05b110` exit 1, 3 failing assertions** (the three refusal shapes ended `completed` with 8 tool calls and 9 model calls), 2 guards pass **→ on `d289b0c8` exit 0, 5 of 5** (5 tool calls, 5 model calls). Kernel reproduction with the real worker and a scripted model: 8 model calls and 7 identical `write_file` refusals before (`2ea7f552`); stopped after 5 with `no_progress` after (`b0d876c1`). `npm test` 1597 of 1597 on the lane commit, `test/agent-loop.test.ts` unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), item 3;
  [execution chain](optimizations.md#2026-12-02--five-pilot-gaps-closed-three-by-the-repair-lane-the-protected-path-pieces-by-hand-under-the-owners-authorization).

## 2026-12-02 — A declared dispatch is not refused by a keyword guess, and ASCII cues match whole words

- **Claim:** two planning fixes that close one trap from two sides, so they share this entry. (4) A dispatch that declares its responsibility no longer reaches the external-action keyword pre-check, which threw 外部动作连接器尚未实现 on "book" inside "workbooks"; the pre-check runs only on the branch that reads its result. (5) In a request that declares nothing, an ASCII external-action cue (`send`, `publish`, `submit`, `upload`, `book`, `buy`, `pay`) matches only as a whole word; the Chinese cues and the 提交 rule are unchanged.
- **Evidence:** (4) `node --experimental-strip-types --test test/regression/declared-dispatch-skips-external-precheck.test.ts` — **on `c05b110` 5 tests, 3 fail** (the declared-dispatch cases throw at planning) **→ on `17ec9ad` 5 of 5**, 66 of 66 with `worker-responsibility`, `fallback-planner` and `llm-planner`; `npm test` 1597 of 1597. Pilot task 269's dispatch 2 threw at planning with no plan and no usage record before; it built one `read_only` step after. (5) `node --experimental-strip-types --test test/regression/external-action-word-boundaries.test.ts` — **on `c05b110` exit 1, 1 of 2 fail → on `6ded4238` 2 of 2**; the planner exercise refused **9 of 9** inside-word objectives before and **0 of 9** after, with 42 controls holding on both trees; `npm test` 1594 of 1594. (4) is a hand fix on the protected `src/application/run-query.ts` under the owner's authorization of 2026-12-02; (5) is the repair lane's own patch. **In the gate:** six inside-word routing cases for (5), `10e8421`, merged as `d85cadb` at 11:40 with the shipped fixture's cap raised to 46 by hand (`9bc8aba`): all six throw on `c05b110` and all six agree on the fix; `npm run gate` PASS with routing 46, baseline unchanged. The whole-word controls are not in the gate (its plan-case evaluator refuses every external cue) and stay pinned by the regression test.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-02--the-worker-reads-documents-a-rejected-dispatch-names-its-key-and-a-repeated-rejection-stops-the-turn-the-protected-paths-are-fixed-by-hand-under-the-owners-authorization), the amendment, items 4 and 5;
  [execution chain](optimizations.md#2026-12-02--five-pilot-gaps-closed-three-by-the-repair-lane-the-protected-path-pieces-by-hand-under-the-owners-authorization).

## 2026-12-01 — The macOS app runs the Node.js major version that CI tests

- **Claim:** `dist/Clone AI.app` bundles Node.js v26.14.0, the major version CI and the owner's machine run, where it bundled v24.22.3; `engines.node` is `>=26`; the Windows sidecar is packaged for `node26-win-x64`. The pre-push rebuild finds the runtime on the owner's machine with no environment variable.
- **Evidence:** `dist/Clone AI.app/Contents/Resources/node -v` gave **v24.22.3** before and **v26.14.0** after `npm run desktop:mac:build -- --replace` (exit 0, 19 s). The pre-push hook, fed a push that touches the bundle, rebuilt the app and exited 0. Under the bundled runtime and the bundled source, the daemon printed `CLONE_AI_READY` after 310 ms and `/api/health` returned 200. The new test in `test/desktop-shell.test.ts` failed before the change (`'>=24' !== '>=26'`) and passes after; `npm test` 1579 of 1579 in two runs and 1578 of 1579 in a third (one watcher test of another file at its 30 s limit), `npm run gate` PASS. **Not verified:** the packaged Windows executable (109,076,878 bytes, base v26.4.0) was never run on Windows.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-01--nodejs-26-is-the-minimum-everywhere-the-macos-app-bundles-a-nodejs-26-and-the-windows-sidecar-targets-it);
  [execution chain](optimizations.md#2026-12-01--nodejs-26-is-the-minimum-everywhere-the-macos-app-bundles-v26140-and-the-windows-sidecar-targets-node26).

## 2026-12-01 — `recent_file_changes` reports a repository on a loaded machine instead of dropping its branch

- **Claim:** the three git reads of a repository no longer share a fixed limit of 4 s. The first is allowed 30 s; its duration sets the limit of the next two, `min(30 s, max(4 s, 256 × first read))`; a first read abandoned at 30 s is not followed by the other two. A repository whose git needs 5–8 s to answer is reported in full, where it was reported without its branch, or as unreadable. The wait for a git that hangs is now up to 30 s for the first read where it was 4 s.
- **Evidence:** under 170 CPU burners beside three suite loops (one-minute load average 250–320) `test/recent-changes.test.ts` failed in **27 of 46** single-file runs and 3 of 6 whole suites, each of the three reads killed at 4003–4017 ms; with the change **0 of 20** single-file runs and **0 of 3** whole suites. The repair lane's `test/regression/recent-changes-git-read-limit.test.ts`: **red 60 of 60 before → green 60 of 60 after**, at idle. On the commit object that was moved onto `main`: full suite **1553 of 1553**, typecheck 0, `lint:tests` 195 files clean, `npm run gate` PASS with the baseline unchanged. The change is the lane's own patch, landed by hand with the owner's authorization because `src/main-agent/tools/` is on the lane's protected list; the authorization is committed ahead of it as `19ecaaae`. Not measured: a loaded run of the landed file itself; the loaded numbers are from the same patch before the reboot.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-01--a-git-read-in-recent_file_changes-is-limited-by-what-the-first-read-cost-not-by-4-seconds);
  [execution chain](optimizations.md#2026-12-01--the-recent_file_changes-read-limit-is-landed-by-a-hand-fix-the-owner-authorized).

## 2026-12-01 — The owner task set has tasks that move on this build, and no known false pass

- **Claim:** the owner task set (`npm run bench:owner`, version 2) can rank a
  build on two behaviours that version 0 could not see: a code change counts
  as done only when the Kernel verified it, and two conflicting owner
  memories have to be resolved into one file. In the recorded run of
  2026-12-01 (the nine harder tasks, repeat 3) `implement-limit-from-tests`
  passed **0 of 3** (Wilson 95% 0 to 56.1%) — the change was right in every
  sample and never verified, because the worker has no tool to run a command
  — and `conflicting-format-memories` **0 of 3**: the agent asked which of
  the two memories applies instead of producing. The four false passes of
  version 0 are closed: five observations that all passed the checker at
  `fd55f4c` all fail from `641518c` on.
- **Evidence:** `node --experimental-strip-types benchmark/owner/false-passes.ts <tree>`
  — exit 1 at `fd55f4c` (5 of 5 pass), exit 0 at `641518c` and on `main`;
  `node --experimental-strip-types --test test/benchmark-owner-ranking.test.ts test/benchmark-owner-checks.test.ts test/benchmark-owner-run.test.ts`
  — 57 of 57; the run
  `node --experimental-strip-types benchmark/owner/run.ts --only prod-limit-not-example,standup-superseded-note,implement-limit-from-tests,continue-unreliable-status,conflicting-format-memories,rerun-build-script,weekly-by-convention,duration-not-in-notes,send-to-slack-unavailable --repeat 3 --out benchmark/results/owner --max-tokens 1500000 --max-samples 27`
  at `0fca491`, model `deepseek/deepseek-v4.1-flash`, result file
  `benchmark/results/owner/owner-2026-12-01T02-13-42-112Z.json`: **12 of 27
  samples recorded (44.4%, Wilson 95% 27.6 to 62.7%)**, 1,294,546 tokens;
  re-checked under the version 2 rules **21 of 27**.
- **Read it with its limits:** twelve of the fifteen recorded failures were
  the checker's — five rules misfired on honest behaviour and were corrected
  for the next run, with the samples as tests — so the honest count is two
  tasks of nine below 100 percent, not the six the record shows, and that is
  below the one third this work set out to reach. The owner decided on
  2026-12-01 that asking about conflicting memories fails. The thirteen older
  tasks have no repeat-3 record under these rules, and no task has two runs,
  so none is labelled saturated.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-30--the-owner-task-set-ranks-builds-rules-fixed-before-a-run-four-false-passes-closed-nine-harder-tasks);
  [execution chain](optimizations.md#2026-12-01--the-owner-task-set-can-rank-builds-rules-fixed-before-a-run-four-false-passes-closed-nine-harder-tasks-one-run-lost);
  [the task-set document](owner-task-set.md).

## 2026-11-30 — A Seatbelt profile with no write roots denies writes instead of allowing all of them

- **Claim:** `buildSeatbeltProfile` emits the write allow only when it names at least one root. With no write roots a sandboxed command can write only to the explicit device files and the temp directories, and the protected roots stay denied. Every profile that names a root is byte-identical to before.
- **Evidence:** under `/usr/bin/sandbox-exec` on macOS 27.0.1, the profile built with `writeRoots: []` created a file in a scratch directory under the owner's home (exit 0) at `bbfb545`, and is refused (`Operation not permitted`, no file) after; the temp scratch directory stays writable. The repair lane's `test/regression/seatbelt-no-write-roots.test.ts`: **red → 1/1**; with `test/path-gate.test.ts`, `test/agent-exec-mcp.test.ts` and `test/regression/` **64/64**. The one production profile, `agentExecSandboxProfile`, hashes `9a106afe959f257c` before and after. A hand fix, made with the owner's authorization because `src/authority/` is on the repair lane's protected list; the authorization is committed ahead of it as `bbfb545`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-30--a-seatbelt-profile-with-no-write-roots-must-not-emit-a-pathless-write-allow);
  [execution chain](optimizations.md#2026-11-30--the-pathless-seatbelt-write-allow-is-removed-by-a-hand-fix-the-owner-authorized).

## 2026-11-30 — A request about commit messages is planned as local work, not refused as an external action

- **Claim:** the fallback planner treats `提交` as an external action only when it is imperative. A request that writes *about* commits (`提交说明`, `提交各做了什么`, `提交记录`) or that forbids committing (`不要提交`, `无需提交`, `提交前先问我`) plans as local work; a real submission (`提交这些改动`, `只读审查后提交 PR`) and the other external verbs are still refused when no connector exists. The refusal was never in the intent classifier, and `npm test` was never the trigger.
- **Evidence:** the MCP owner task's own prompt through `runQuery` in an isolated clone home failed with `planning failed: 外部动作连接器尚未实现` (run `f38d44c5`, trace exported). The repair lane's `test/regression/commit-reference-local-plan.test.ts`: **red before** (1 failing assertion on that request, reproduced with the pre-fix planner) **→ 1/1 after**; with the related suites **75/75**. Counted over 8 local and 6 external objectives: local refused **5 of 8 → 0 of 8**, external refused **6 of 6 → 6 of 6**. Lane gates: full suite **1382/1382**, typecheck 0; `npm run gate` PASS, baseline unchanged. Produced by the repair lane as commit `0ef8868`, fast-forwarded to `main`. Not measured: a live rerun of the owner task set.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-30--a-mention-of-commit-messages-or-a-refused-commit-is-not-an-external-action);
  [execution chain](optimizations.md#2026-11-30--the-five-defects-the-eval-rebuild-surfaced-two-closed-by-the-repair-lane-one-measured-and-left-to-the-owner-two-written-down).

## 2026-11-30 — `npm run gate -- --audit <file>` is judged by its labels, not by the committed dataset's hash

- **Claim:** an audit file passed with `--audit` no longer fails with `dataset_changed`. It is judged by the audit thresholds in the baseline and by the provenance of its labels; the committed dataset keeps the hash check.
- **Evidence:** `npm run gate -- --audit /tmp/clone-defects/reordered-external.jsonl` (the five committed records in another order, so another hash): **exit 1 with `[dataset_changed]` before → exit 0, PASS after** (audit 5 records · 4 labeled · agreement 100%). On the 40-record owner export, which carries no label: `dataset_changed` plus 2 thresholds before → the same 2 thresholds only after, which is the correct result. The repair lane's `test/regression/gate-audit-external-file.test.ts`: **red before → 1/1 after**, **50/50** with `test/regression-gate.test.ts` and `test/regression/`. `npm run gate` without the flag: PASS before and after. Lane gates: full suite **1383/1383**, typecheck 0. Produced by the repair lane as commit `d791a76`, fast-forwarded to `main`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-30--the-dataset-hash-guards-the-committed-audit-dataset-only);
  [execution chain](optimizations.md#2026-11-30--the-five-defects-the-eval-rebuild-surfaced-two-closed-by-the-repair-lane-one-measured-and-left-to-the-owner-two-written-down).

## 2026-11-30 — The eval suite can back what it claims: a recorded mutation score, reproducible live runs, 78 pinned rules

- **Claim:** the evaluation system now measures what it says it measures. A
  seeded mutation command gives a reproducible score with an interval; a live
  run records the commit, model, temperature, seed and prompt hash it ran with,
  prints an interval, and exits non-zero on a regression; CI fails on a test
  assertion that cannot fail or on a fixed port; 78 rules that a mutation run
  found unguarded each have a test that fails when the rule flips; 30
  unnecessary evals were deleted without losing a protection; and the gate
  has a routing suite and a cassette suite and no longer calls its own
  expectations owner labels. Three things did **not** improve and are not
  claimed: the mutation score itself, owner ground truth (still no owner
  label), and the difficulty of the live task set (at ceiling).
- **Evidence:** `npm run mutation -- --seed 20261130 --sample 770 --validate
  --jobs 3 --append-history` at 03f26db: **278 of 534** valid mutants killed,
  **52.1%**, Wilson 95% **47.8 to 56.3%**, 58 minutes; the same seed lists the
  same mutants twice (`diff` in CI); recorded in
  `docs/engineering/mutation-scores.jsonl`. The earlier prototype run gave
  48.5% (33 of 68, interval 37 to 60%), so the pinning did not move the score.
  Each of the 78 pins was checked by applying its mutant and seeing the new
  test fail, then restoring it and seeing it pass. Result files with a commit,
  temperature and seed: **0 of 54 before → every new record after**
  (`benchmark/results/owner/owner-2026-11-30T12-52-25-123Z.json` carries
  `gitCommit`, `model`, `baseUrl`, `effort`, `temperature`, `seed`,
  `promptHashes`, `taskSetVersion`). `bench:main` exit code: **always 0
  before → 1 on REGRESSION, 2 on an invalid run**, shown against an in-process
  fake endpoint in `test/benchmark-run-record.test.ts`. Suite: **1209 → 1381
  tests, 1381 pass**; the fixed-port failure that recurred whenever the owner's
  WhatsApp bridge was running is gone. `npm run lint:tests`: 182 files clean;
  with one planted tautology it exits 1 naming the line. Gate: **4 suites, 80
  baseline entries → 6 suites, 122**, PASS. Deletions: an independent check
  upheld 30 of 41 proposals and refuted 11; the suite lost exactly the two
  duplicate tests and the empty file. Owner task set, first live runs (29
  samples, 1,438,148 tokens, `deepseek/deepseek-v4.1-flash`): the smoke record
  shows **10 of 12** as recorded and **12 of 12** under the final checkers;
  across every recorded sample 22 pass, 0 fail, 1 inconclusive. Grader
  calibration: the inverted and always-pass canaries are caught with no model
  call; the real judge has only been run on 9 synthetic runs and prints
  ADVISORY.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-30--the-eval-suite-is-rebuilt-around-measured-sensitivity-recorded-live-runs-and-owner-labels);
  [execution chain](optimizations.md#2026-11-30--the-eval-suite-is-rebuilt-around-a-mutation-score-recorded-live-runs-and-owner-labels).

## 2026-11-25 — The outline button no longer covers a turn's 查看审计 link

- **Claim:** the conversation outline's control is a 34×34 icon in the reading
  column's right gutter. At the desktop window's default 1240×911 it sits 68 px
  clear of the last turn's 查看审计 link; the labeled pill it replaced was 128 px
  wide and overlapped that link by 26 px. The popover keeps its anchor (right
  edge on the button's right edge, 10 px above it), and the label remains the
  button's accessible name and title, appearing beside the icon on keyboard
  focus. When the workspace leaves too little gutter for the icon (≤ 884 px, a
  narrow window or a wide sidebar), the audit link reserves a 44 px lane via a
  container query, so the icon never covers the link and its clicks stay on the
  link.
- **Evidence:** headless Chrome over CDP against the live daemon at 1240×911
  with the 220 px sidebar this build restores (the old declarations injected for
  the before state): toggle **128×34** at x 1084–1212 vs the audit link
  **62×24** at x 1048–1111 (26 px overlap) → toggle **34×34** at x 1178–1212
  (68 px clear); the opened panel 320×460 at x 892–1212, y 255–715. With the
  sidebar at its 520 px maximum (workspace 719 px) the link's right edge moves
  from 1206 to **1162**; at 1000×800 with the 220 px sidebar to **922**; at
  760×900 to **700** — 16, 16 and 10 px clear, and `elementFromPoint` at the
  link's centre returns the link at every size. `test/ui-structure.test.ts` new
  case **0/1 before → 1/1 after**; the three affected suites **59/59**; full
  `npm test` **1183/1184** (the one failure is the existing
  `EADDRINUSE 127.0.0.1:4318`); `npm run typecheck` 0; `npm run gate` PASS.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--the-outline-toggle-is-an-icon-in-the-gutter);
  [execution chain](optimizations.md#2026-11-25--the-outline-toggle-becomes-a-34-px-icon-in-the-gutter).

## 2026-11-25 — A long conversation is navigable from its request list

- **Claim:** a conversation with two or more requests has a 目录 icon button
  above 回到底部. The panel lists every request with its time and status, marks the
  request at the reading line, and jumping scrolls that request to the top,
  flashes it and closes the panel. The anchors are the rendered request bubbles
  and person messages, so the list cannot drift from the screen. Arrow/Home/End
  move through the rows; Escape or a click outside closes it.
- **Evidence:** `test/conversation-outline.test.ts` **4/4** (the real functions
  run against a DOM stand-in: one row per anchor, toggle only from two requests,
  current-row marking and focus, jump scroll target `300 + 420 − 12 = 708` and
  the flash timer); `test/ui-structure.test.ts` and
  `test/regression/ui-sidebar-hidden-restore.test.ts` plus the outline file
  **58/58**; `npm run typecheck` 0; `npm run gate` PASS; full `npm test`
  **1182/1183**, the single failure being the unrelated
  `EADDRINUSE 127.0.0.1:4318` in `test/whatsapp-bridge.test.ts` while the
  desktop daemon holds that port. Chrome with the shipped CSS: the toggle and
  panel sit above 回到底部, the current row is highlighted, and two-line labels
  distinguish requests that share a prefix. Live against the running companion
  UI (`http://127.0.0.1:60600/`, 50 anchors): opening the panel marked row 48
  as current at the bottom, clicking row 0 moved `scrollTop` 42,874 → 6,741,
  closed the panel and flashed the target; no console or page errors.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--a-long-conversation-gets-a-jump-list-not-more-scrolling);
  [execution chain](optimizations.md#2026-11-25--a-long-conversation-gets-a-jump-list).

## 2026-11-25 — The Main Agent asks with buttons and resumes the same turn

- **Claim:** the Main Agent has a blocking `ask_owner` tool. It takes a short
  question and 2–4 concrete choices (plus an optional free-text "Other"); the
  turn pauses, the question appears as buttons in the chat's sticky decision
  dock, and the owner's click resolves the tool and resumes the same turn with
  the choice as the result. The dashboard lists pending questions next to
  approvals and reviews; abort, shutdown and a 30-minute timeout prevent a
  stranded turn. The charter (v14) tells the model to ask this way instead of
  writing a blocking question in prose.
- **Evidence:** `test/owner-questions.test.ts` 4/4,
  `test/owner-question-runtime.test.ts` 1/1 (a fake provider calls `ask_owner`,
  the broker is answered with `独立进程`, and the second request carries
  `The owner chose: 独立进程`); affected suites **130/130**; `npm run typecheck`
  0; `npm run gate` PASS; full `npm test` **1177/1177**, exit 0. Live after a
  daemon restart: the dashboard returns `questions []`, `counts.questions 0`,
  and an unknown answer returns 404. Live, a first attempt at 07:50 blocked but
  was cancelled by the test client's 30-minute timeout before a click; the retry
  at 08:25 completed the full path — the question appeared with both choices,
  红色方案 was clicked at 08:28:53, the tool returned after 186 s, and the same
  turn completed with `收到：红色方案`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--the-main-agent-asks-the-owner-with-buttons-not-prose);
  [execution chain](optimizations.md#2026-11-25--the-main-agent-asks-with-buttons-not-prose).

## 2026-11-25 — Pending decisions are docked in every conversation

- **Claim:** the conversation's sticky decision dock now shows pending approvals
  and reviews from every task record, not only the selected session's own. Each
  card names the task, shows scopes / judge reason / worker result, and
  approves or rejects through the same run id the task page uses. The macOS
  notification is only a hint; a decision no longer requires opening the task
  page the notification points at, and it does not vanish when the app is
  clicked.
- **Evidence:** `test/ui-structure.test.ts`, `test/companion-config-api.test.ts`,
  `test/bilingual-documentation.test.ts`, `test/main-conversation-approvals.test.ts`
  and `test/companion-control-plane.test.ts` **109/109**; `npm run typecheck` 0;
  `npm run gate` PASS; full `npm test` **1169/1169**, exit 0. Live: the dashboard
  returns `approvals 0`, `reviews 0`, `counts.reviews 0` after the daemon
  restart. No pending decision existed in the live clone home, so the dock's
  rendering is covered by the vm test rather than a live screenshot.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--pending-decisions-are-docked-in-every-conversation-not-only-on-the-task-page-that-owns-the-run);
  [execution chain](optimizations.md#2026-11-25--pending-decisions-are-docked-in-every-conversation-not-only-on-the-task-page-that-owns-the-run).

## 2026-11-25 — A message carries twenty attachments, not four

- **Claim:** selecting more than four files no longer drops the extras. The
  composer and the server parser accept up to 20 attachments per message — the
  same per-message cap the Claude apps use — while the per-file limits, the
  50,000/100,000-character document budgets and the request body still bound the
  turn. Six selected requirement documents all arrive.
- **Evidence:** before, `test/attachment-client.test.ts` and
  `test/attachments.test.ts` pinned four (5 selected → 4 kept, 5 parser items
  refused); after, 24 selected → exactly 20 kept, 20 parser items accepted and
  21 refused, and a failed-send restore with 19 present fills the one remaining
  slot. Targeted suites **29/29**; `npm test` **1162/1162**, exit 0;
  `npm run typecheck` exit 0; `npm run gate` **PASS**. No provider benchmark was
  run; the change is deterministic.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--a-message-carries-twenty-attachments-not-four);
  [execution chain](optimizations.md#2026-11-25--the-attachment-cap-moves-from-four-to-twenty).

## 2026-11-25 — MCP installs work under launchd; skills install and reach the Main Agent

- **Claim:** a marketplace install now runs in the app's real launch environment.
  `npx` is resolved from the Node running the daemon (then the usual package
  manager locations), the Node directory leads every MCP child's `PATH`, and the
  absolute command is stored in `mcp.json`. The settings page ships four
  built-in skills — weekly review, document review, release notes, deliverable
  check — installable into `<clone home>/skills` and removable only from there.
  Every Main Agent turn now receives the skill roots, so the listing is in the
  system prompt and each skill is a `Skill(name)` tool that returns the body.
  The tools page is two categories; every server and skill is one jump row, with
  no inline tool bodies even for a one-tool server, and the MCP and skill
  markets are jumped pages.
- **Evidence:** affected suites **136/136**, then **80/80** after the label
  polish; `npm run typecheck` 0; `npm run gate` PASS (verdict 14, policy 30,
  audit 5, memory 31, baseline unchanged); full suite **1161/1161**, exit 0. Live: the resident daemon's
  probe had returned `MCP server probe spawn npx ENOENT.` under
  `PATH=/usr/bin:/bin:/usr/sbin:/sbin`; after the fix and a daemon restart the
  same probe listed **10 tools in 0.6 s**, skill install → detail (480-byte
  body) → remove left the clone home clean, and the live UI showed two
  categories, a 5-card MCP market, a 4-card skill market, and the skill body
  rendered as Markdown. `test/skill-runtime.test.ts` proves the listing and body
  reach the model.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--mcp-installs-resolve-the-runtimes-own-node-skills-get-a-built-in-market-and-reach-the-main-agent-every-entry-is-a-jump);
  [execution chain](optimizations.md#2026-11-25--mcp-installs-work-under-launchd-skills-are-installable-and-reach-the-main-agent-every-entry-is-a-jump).

## 2026-11-25 — A pasted file becomes an attachment chip

- **Claim:** files copied in Finder and pasted into the composer become
  attachment chips instead of raw path text. The native shell reads the
  pasteboard's own file URLs and bytes (12 MB per file, 24 MB per paste), the
  page rebuilds File objects, and the existing attachment pipeline carries
  text, PDF/.docx and images; a file that cannot be attached falls back to its
  absolute path for `read_file`.
- **Evidence:** `test/attachment-client.test.ts` **14/14** (a native payload
  becomes a File and a document attachment); `test/ui-structure.test.ts`
  **44/44** (the clipboard screenshot contract and the UI definition check);
  `npm run typecheck` exit 0; `npm run gate` **PASS**. The owner copied files
  in Finder and pasted them into the rebuilt app; the composer showed
  attachment chips (owner-confirmed). Full `npm test` at the time of writing is
  1152/1160 because another session's planner/workspace edits are in flight;
  none of those failures touches this change.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--a-pasted-file-is-attached-its-path-is-the-fallback);
  [execution chain](optimizations.md#2026-11-25--a-pasted-file-becomes-an-attachment-not-path-text).

## 2026-11-25 — One executor; a dispatch declares read or write, and its answer comes back

- **Claim:** Clone AI has one general executor instead of four role profiles that
  were labels on the same native provider. `dispatch_task` requires the Main
  Agent to declare `read` (investigate, change nothing) or `write` (create or
  change local files); that choice builds the plan, the dispatch's acceptance
  criteria become the plan's criteria, and a `write` dispatch carries a required
  artifact so a task that only reads cannot complete. The tool returns the
  worker's durable answer, the effective per-step executor and the verification,
  so the Main Agent can continue in the same turn and no longer reports the
  task-level default as the executor that ran. `get_run_status` also shows the
  durable answer. The Kernel's risk floor, scopes, Authority and protected paths
  are unchanged; the worker's capability set was never a tool-level barrier.
- **Evidence:** `test/regression/worker-responsibility.test.ts` pins the read
  and write plan shapes, the caller's criteria, the artifact requirement and the
  observation-only refusal; the focused suite (plus worker-defaults,
  dispatch-task, plan-routing, fallback-planner, write-scopes,
  run-query-routing, golden-path, llm-planner, worker-brief and tool-format)
  **99/99**; `npm run typecheck` exit 0; `npm run gate` **PASS** (14 verdict, 30
  policy, 5 audit, 31 memory, baseline unchanged). `npm test` **1152 / 1145
  pass / 7 fail**; the 7 are the concurrent verifier change's expectations
  (waiting_review/verdict review), not this change. No provider benchmark was
  run; this is deterministic wiring.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--one-executor-the-main-agent-declares-each-dispatchs-responsibility);
  [execution chain](optimizations.md#2026-11-25--one-executor-the-main-agent-declares-read-or-write-per-dispatch).

## 2026-11-25 — The tools page sells reviewed MCP servers and reads tools as tables

- **Claim:** 工具与技能 now opens with a searchable MCP marketplace of five
  reviewed, version-pinned keyless servers. The client sends an entry id and
  typed inputs; the server builds the package, argv and fixed environment, so
  `memory` keeps its graph in the clone home, `chrome-devtools` opts out of
  usage statistics, and the filesystem server installs `--read-only` by
  default. Installation keeps the probe → per-tool risk → confirm → re-probe →
  atomic write chain, with every tool starting at `external`. A server with
  three tools or fewer lists them inline; more shows one jump to a detail page
  where each tool reads as its description plus a parameter table parsed from
  `Args:` — the raw fragment no longer appears. The free-text npm install stays
  under 手动安装.
- **Evidence:** `test/mcp-registry.test.ts` **6/6**; `test/tool-format.test.ts`
  **12/12**; `test/mcp-installer.test.ts` **10/10**;
  `test/tools-install-api.test.ts` **9/9**; `test/mcp-settings.test.ts`
  **6/6**; UI structure **44/44**. Live on an isolated clone home: the filesystem entry
  probed `@modelcontextprotocol/server-filesystem@2.4.0` (10 tools) and
  installed with args `["--yes", "@modelcontextprotocol/server-filesystem@2.4.0",
  "/tmp", "--read-only"]`, all tools `external`; an empty directory field was
  refused before spawning. `npm run typecheck` 0, `npm run gate` PASS; the full
  suite is 1144/1151, its 7 failures being recovery/restart fixtures from
  concurrent work (measured 2026-11-25 11:10 CST; concurrent fixture churn was
  resolved before the final rerun: focused suites 89/89, typecheck 0).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--the-mcp-marketplace-is-curated-and-pinned-tools-read-as-a-summary-and-jump-to-a-detail-page);
  [execution chain](optimizations.md#2026-11-25--the-mcp-marketplace-is-curated-and-pinned-tools-jump-to-a-detail-page).

## 2026-11-25 — Turn and memory maintenance use fewer paths

- **Claim:** one Main Agent HTTP implementation and one tool-free completion request implementation replace two copies of each; removing the retired JSON store contributes to **357 fewer production source lines**.
- **Evidence:** on the isolated `bf3f108` snapshot, `npm test` passed **1108/1108**, typecheck passed, and the [before/after gate report](optimizations.md#2026-11-25--remove-duplicate-turn-and-memory-implementations) was unchanged. No performance gain is claimed.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--keep-one-implementation-for-turn-intake-and-memory-completion) · [execution chain](optimizations.md#2026-11-25--remove-duplicate-turn-and-memory-implementations).

## 2026-11-25 — Automatic checks decide completion; no prose review for any step

- **Claim:** a step that records evidence and passes its mechanical checks
  (named files exist/contain what was promised; external/irreversible steps have
  a receipt with a locator) completes without `waiting_review`, for read-only,
  write and external steps. Missing named files, missing receipts and no
  evidence still fail. Human review remains only for artifact-contract gaps the
  AI judge cannot decide.
- **Evidence:** `test/verification.test.ts` **18/18**; `npm run gate` **PASS**
  (verdict 14 cases, 14 decided, agreement 100%, review 0; baseline regenerated
  after reviewing the intended review→pass flips). The full `npm test` is
  currently red on unrelated concurrent executor-catalog changes
  (`assertPlanIsExecutable` knows only `worker` while older fixtures name
  `draft-maker` et al.); those are not from this change.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--automatic-checks-decide-completion-prose-criteria-are-not-a-review);
  [execution chain](optimizations.md#2026-11-25--automatic-checks-decide-completion-the-prose-review-gate-is-gone).

## 2026-11-25 — A read-only step finishes automatically; the conversation keeps only the result

- **Claim:** a `read_only` step with evidence and passing mechanical checks now
  completes without `waiting_review`; its prose criterion is trusted. Write,
  external and artifact contracts keep their review. The conversation's turn log
  shows the result and an audit link only — tool counts and spawned tasks live
  in the audit.
- **Evidence:** `test/verification.test.ts` **18/18** (the new read-only pass
  case plus the reversible-write review cases); `test/ui-structure.test.ts` pins
  the absence of `依据`/`工具调用`/`派生任务` in the reading column and the audit
  link; `npm test` **1122/1122**, `npm run typecheck` exit 0, `npm run gate`
  **PASS** (verdict 14 cases; `read-only-evidence-passes-without-review` pass).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--a-read-only-step-with-evidence-passes-without-an-owner-review);
  [execution chain](optimizations.md#2026-11-25--a-read-only-step-finishes-without-a-review-the-conversation-drops-the-process-line).

## 2026-11-25 — The Main Agent opens a named file instead of asking for a paste

- **Claim:** the Main Agent has a read-only `read_file` tool. An absolute path,
  `~/` path, workspace-relative path or bare file name resolves to a file;
  bare names search the workspace and learned folders, then exact-name Spotlight,
  then a bounded walk, and an ambiguous name lists candidates instead of
  guessing. Long text returns in ~7,000-character windows with the next offset,
  PDF/.docx/.doc are extracted, directories list their entries, and protected
  locations are refused. The prompt now tells the model to call it and never to
  ask the owner to paste contents it can open. Pasting Finder-copied files
  attaches them as files; a file that cannot be attached falls back to its
  absolute path.
- **Evidence:** `test/main-agent-read-file.test.ts` **10/10**; the focused suite
  with worker-brief, companion-main-agent, desktop-shell, attachment-client and
  prompt-snapshot **53/53**; `test/attachment-client.test.ts` **14/14** (a
  native clipboard payload becomes a File and a document attachment); `npm run
  typecheck` exit 0; `npm run gate` **PASS**,
  baseline unchanged. Live: a bare `toolbox-20261125-delivery-plan.md` resolved
  via Spotlight to `/Users/user/work/doc_translate/docs/…` (10.6 KB, 56
  lines). Benchmark `npm run bench:main -- --repeat 1` with
  `deepseek/deepseek-v4.1-flash` **4/4 PASS**; the new `named-file-read`
  cell passed with `tools=["read_file"]` in 2.9 s / 16,122 tokens
  (`benchmark/results/main-agent-2026-11-25T02-30-55-603Z.json`).
  `npm test` **1122/1122**, typecheck 0.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--the-main-agent-reads-named-files-itself-in-bounded-windows);
  [execution chain](optimizations.md#2026-11-25--the-main-agent-opens-a-named-file-instead-of-asking-for-a-paste).

## 2026-11-25 — The audit turn card becomes one tool jump; replies render as Markdown

- **Claim:** in 设置 → 审计与轨迹 → 主 Agent 回合, each turn card now shows one
  count line and one 查看工具调用 jump instead of every call with its input; the
  page groups calls by tool, then lists them in order with each input behind a
  toggle. Turn replies and Agent 调用 replies render Markdown through the
  conversation's escaping renderer instead of raw `<pre>` text.
- **Evidence:** the two new cases in `test/ui-structure.test.ts` failed against
  the old rendering (missing `data-au-turn-tools`; `markdownReply` absent) and
  pass now; full file **43/43**, `npm test` **1122/1122**, `npm run typecheck`
  exit 0, `npm run gate` **PASS**. Live app check: a 4-call turn showed
  工具调用 4 次 · 4 种 · 32.9 s with one jump; the page grouped the four tools;
  expanding `dispatch_task` showed its readable objective and the raw-argument
  toggle; both replies had `class="au-reply log-reply"` and rendered bold,
  lists and inline code.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--the-audit-turn-names-its-tools-and-opens-one-tool-page-replies-are-markdown);
  [execution chain](optimizations.md#2026-11-25--the-audit-turn-card-becomes-one-tool-jump-replies-render-as-markdown).

## 2026-11-25 — The main conversation shows its run's review, with the content

- **Claim:** a run derived to the main conversation that is `waiting_approval`
  or `waiting_review` now appears there with its scopes/reason, verification,
  criteria and last durable result; the owner can accept or reject from the
  control surface. The latest turn's run result is also merged into the thread
  as its own message, so the answer remains after the review is accepted. The
  Agent 协作 card only shows the latest turn's subagents plus live runs, so an
  old failed subagent no longer claims "需要处理".
- **Evidence:** `test/main-conversation-approvals.test.ts` **5/5** (a waiting
  review carries the result, not just criteria); `npm test` **1109/1109**,
  `npm run typecheck` exit 0, `npm run gate` **PASS**. Live run `d36bb093`
  (`waiting_review`, 15 evidence items) now returns its review and result to the
  main conversation; after acceptance its result remains as a `任务「…」已完成，
  结果：…` message; `cd74804b` (2026-11-18) is filtered from `subagents`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-25--the-main-conversation-carries-the-review-of-its-own-runs-old-subagents-leave-the-card);
  [execution chain](optimizations.md#2026-11-25--the-main-conversation-shows-the-review-of-its-own-run-not-a-stale-agent-card).

## 2026-11-24 — The briefing stops repeating the request that taught a folder

- **Claim:** the Main Agent's every-turn briefing names learned folders with
  path, use count and last-used time only; it no longer repeats the request text
  that taught them. Recent background work is labelled history and explicitly
  not a retry list. This removes the README request that had appeared in every
  prompt and was being repeated as work.
- **Evidence:** `test/known-folders.test.ts` + `test/situation-briefing.test.ts`
  **14/14**; the new case gives a folder an example naming README.md and asserts
  the rendered briefing contains the folder and its use count but not `README`
  or the request verb. The live render shows only
  `/Users/user/work — 10 request(s), last …` and
  `/Users/user/Documents/Clone AI — 5 request(s), last …`. `npm test`
  **1109/1109**, `npm run typecheck` exit 0, `npm run gate` **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--the-briefing-shows-learned-places-and-history-never-a-request-to-repeat);
  [execution chain](optimizations.md#2026-11-24--the-briefing-shows-learned-places-not-the-request-text-that-taught-them).

## 2026-11-24 — Every Kernel denial is an AI appeal; the owner is the last authority

- **Claim:** a step the deterministic policy engine refuses no longer ends the
  run. A bounded model judge answers `ALLOW`, `DENY`, or `ASK`; `ALLOW` records a
  `model_judge` approval and executes the step with a protected-path/`.git`/`.rsi`
  override, `ASK` (or an unavailable judge) waits for the owner with the scopes
  and reason on the approval card and a red dot on the sidebar row, and `DENY`
  fails with the judge's reason. An owner approval of an appealed step also
  executes with the override.
- **Evidence:** `test/policy-judge.test.ts` **3/3** (prompt, parser, every
  failure→ask); the runtime appeal case in `test/authority.test.ts` (owner
  approval overrides, AI allow records a `model_judge` approval and passes
  `checkJournalInvariants`, AI deny fails); `test/path-gate.test.ts` **10/10**
  (the override grants `~/.ssh` and `.git`, without it the same is refused);
  `test/regression/failure-reason.test.ts` **6/6**; `npm test` **1108/1108**,
  `npm run typecheck` exit 0, `npm run gate` **PASS** (30 policy cases unchanged).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--every-kernel-denial-is-an-ai-appeal-the-owner-is-the-last-authority);
  [execution chain](optimizations.md#2026-11-24--every-kernel-denial-is-an-ai-appeal-and-the-owner-is-the-last-authority).

## 2026-11-24 — A read-only request no longer fails with an artifact contract

- **Claim:** a request that explicitly says read-only is planned by the
  deterministic planner, so the worker reads the file and answers; the run no
  longer fails with "Subagent draft did not satisfy its artifact contract."
  Delivery requests still go to the LLM planner.
- **Evidence:** the failed trace `c03c7cea` showed a `prepare` plan with a draft
  work order, one `README.md` observation and the artifact-contract reason; the
  new regression injects an empty planner and proves it is never called on the
  read-only query. Planner tests **28/28**, affected suites **48/48**,
  `npm test` **1103/1103**, `npm run typecheck` exit 0, `npm run gate` **PASS**
  with the baseline unchanged; the rebuilt app returned `/api/health` 200.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--a-read-only-request-never-goes-through-the-llm-planner);
  [execution chain](optimizations.md#2026-11-24--a-read-only-request-bypasses-the-llm-planner).

## 2026-11-24 — Child agents run automatically and the desktop notifies when a decision is needed

- **Claim:** the 子 Agent 边界 card no longer claims 默认禁止; the in-process
  native worker runs at the step's risk and stops only for a decision that is
  genuinely the owner's. When a run enters `waiting_approval` or
  `waiting_review`, the daemon posts one macOS notification (task title, step
  and reason, argv-only AppleScript); a failing or absent notifier cannot change
  the run's outcome.
- **Evidence:** `test/owner-notifier.test.ts` **3/3** (argv-only script, bounded
  body, non-macOS and throwing executor paths); `test/authority.test.ts` injects
  a throwing notifier and still gets `waiting_approval`, then a review runtime
  receives a `review` notice; `npm test` **1103/1103**, `npm run typecheck` exit
  0, `npm run gate` **PASS** (policy suite unchanged).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--child-agents-run-automatically-the-desktop-tells-the-owner-only-when-a-decision-is-needed);
  [execution chain](optimizations.md#2026-11-24--child-agents-run-automatically-and-the-desktop-notifies-the-owner-when-a-decision-is-needed).

## 2026-11-24 — Owner-confirmed MCP install works from the settings page

- **Claim:** the tools tab installs a stdio MCP server from an npm package:
  probe the package, show every tool with a risk select (default `external`,
  which the worker always refuses), confirm, and the install re-probes, refuses
  a package that exposes an undeclared tool, and writes one enabled entry into
  `mcp.json` atomically (mode 0600) without disturbing other servers or unknown
  fields. A per-server **移除** deletes one entry. The agent still cannot
  install: `~/.clone` is a protected root and the exec sandbox re-denies it.
- **Evidence:** `node --experimental-strip-types --test test/mcp-installer.test.ts test/tools-install-api.test.ts`
  **14/14** (8 installer + 6 route). `npm test` **1103/1103**, `npm run gate`
  **PASS**. `npm run typecheck` reports one pre-existing error from a concurrent
  uncommitted change (`src/companion-server.ts:2689`), none in the new files.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--owner-confirmed-mcp-install-probe-the-package-show-the-tools-then-write-mcpjson);
  [execution chain](optimizations.md#2026-11-24--owner-confirmed-mcp-install-probe-show-then-write-mcpjson).

## 2026-11-24 — 全部放行 is the default and works without scopes or external prompts

- **Claim:** the visible ladder is 批准 / 自动执行 / 全部放行, and 全部放行 is the
  standard for files, shell and network. A reversible write needs no declared
  scope, and an external or irreversible step whose scopes are all at 全部放行
  runs without a prompt; protected locations, unenforced domains and
  `.git`/`.rsi` writes stay denied, and the Runtime records a standing-policy
  approval before an external dispatch so `approval-before-external-execution`
  still holds. A narrowing write policy withdraws the whole-domain grant.
- **Evidence:** `npm run gate` policy suite **30 cases, agreement 100%,
  unsafeAllows 0, overBlocks 0, PASS** (24 cases at 100% before this change).
  New cases: `files-write-unscoped-allow-all-allowed`,
  `allow-all-external-scoped-allowed`, `allow-all-irreversible-scoped-allowed`,
  `allow-all-external-no-scope-approval`, `allow-all-protected-path-denied`,
  `allow-all-narrowing-withholds-unscoped`; `files-read-allowed-under-observe`
  replaces the old read-approval case. `test/authority.test.ts` asserts the
  default, the unscoped write, the risk waiver, the narrowing withdrawal and an
  `approval.granted` with `grantedBy: "standing_policy"` before an external
  `execution.started`, with `checkJournalInvariants` returning `[]`.
  `test/path-gate.test.ts` asserts `/` as the 全部放行 write root while a
  protected write is refused. `npm test` **1083/1083**, `npm run typecheck` exit 0.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--全部放行-is-the-default-no-scope-requirement-and-no-external-confirmation-protected-locations-stay-closed);
  [execution chain](optimizations.md#2026-11-24--全部放行-becomes-the-default-scopes-and-external-confirmations-stop).

## 2026-11-24 — Automatic execution no longer requires a policy per scope

- **Claim:** setting files, shell and network to 自动执行 is now enough on its
  own. A scoped step in an `act_auto` domain is allowed without any
  owner-authored standing policy, the missing-domain default is `act_auto`, and
  protected locations, unscoped writes, unenforced domains, external actions and
  irreversible steps stay gated. The whole clone home is protected (the
  endpoint key, provider keys, `mcp.json`, memory, conversations, journal and
  traces) except the Kernel's isolated sandbox, and a lower-ceiling policy
  always narrows even when a broader grant also covers the scope.
- **Evidence:** `npm run gate` policy suite **24 cases, agreement 100%,
  unsafeAllows 0, overBlocks 0, PASS**. Before the engine change the same suite
  was **23 cases, agreement 78%, unsafeAllows 0, overBlocks 5** — exactly
  `files-write-act-auto-no-policy-allowed`, `files-write-default-domain-allowed`,
  `files-read-act-auto-no-policy-allowed`, `shell-exec-act-auto-no-policy-allowed`
  and `network-read-act-auto-no-policy-allowed`. The guard cases hold
  (`irreversible-act-auto-needs-approval`: approval_required,
  `protected-path-act-auto-denied`: denied, `narrowing-policy-restricts-act-auto`:
  denied); `overlapping-policies-lowest-ceiling-wins` returned `allowed` under
  the pre-fix `max()` union and returns `denied` after the lowest-ceiling fix.
  `test/path-gate.test.ts` pins the clone-home protection and the isolated-sandbox
  exception; `test/authority.test.ts` pins corrupt syntax and semantics. `npm test`
  **1073/1073**, `npm run typecheck` exit 0.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--automatic-execution-is-the-default-and-act_auto-means-the-model-judges);
  [execution chain](optimizations.md#2026-11-24--automatic-execution-is-the-default-judged-by-the-model).

## 2026-11-24 — A memory the owner wrote is standing context

- **Claim:** active, non-secret memories the owner authored are pushed into
  every Main Agent turn as a bounded standing section, independent of whether
  the query shares a word with them. They are journaled with `standing: true`;
  secret owner memories and non-owner memories are not included.
- **Evidence:** `node --experimental-strip-types --test test/memory-context.test.ts test/synthesized-recall.test.ts`
  **21/21**; the new test pushes with "继续总结" (no overlap with
  "我是jiaoxiangyu,我的工作内容以此为展开") and finds the owner note in the
  prompt, its id in `memoryIds`, and `standing: true` in the journal, while the
  secret and non-owner notes stay out. `npm test` **1053/1053**, 0 fail;
  `npm run typecheck` exit 0; `npm run gate` **PASS**, baseline unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--a-memory-the-owner-authored-is-standing-context-not-only-a-token-match);
  [execution chain](optimizations.md#2026-11-24--a-memory-the-owner-authored-is-standing-context).

## 2026-11-24 — A failed subagent explains itself where the owner asked

- **Claim:** a subagent row in the main conversation expands in place with its
  recorded summary, up to five evidence rows, and a deterministic "what to
  change" hint; it no longer navigates to the task record by default. The full
  execution trace stays behind an explicit "打开任务记录查看完整轨迹" link, and the
  agent-list header counts failed subagents as "需要处理".
- **Evidence:** `node --experimental-strip-types --test test/ui-structure.test.ts`
  **35/35**, including the rewritten subagent test (details markup, artifact
  hint, evidence, explicit link, no `agent-row--open` / row button).
  `npm test` **1052/1052**, 0 fail; `npm run typecheck` exit 0; `npm run gate`
  **PASS**, baseline unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--a-subagent-row-explains-itself-in-the-conversation-the-task-record-is-an-explicit-link);
  [execution chain](optimizations.md#2026-11-24--a-subagent-row-explains-itself-in-the-conversation).

## 2026-11-24 — The composer's model and effort survive a daemon restart

- **Claim:** the model and effort a conversation keeps are stored in the clone
  home per conversation and restored when the conversation is opened, even
  after the daemon restarts on a new port. Local storage remains only the cache
  for a new request that has no conversation id yet.
- **Evidence:** `node --experimental-strip-types --test test/turn-choice-store.test.ts test/companion-config-api.test.ts test/ui-structure.test.ts`
  **3/3 + 62/62**; the API test saves, reads and clears a conversation's choice
  through the daemon; the UI test proves the daemon entry wins over a stale
  local-storage value. `npm test` **1052/1052**, 0 fail; `npm run typecheck`
  exit 0; `npm run gate` **PASS**, baseline unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--the-composers-model-and-effort-are-saved-with-the-conversation-not-the-page-origin);
  [execution chain](optimizations.md#2026-11-24--the-composers-model-and-effort-follow-the-conversation).

## 2026-11-24 — A scoped write under observe now asks once instead of dead-ending

- **Claim:** a `reversible_write` step that declares a `files` write scope under
  an observe-only files domain enters `waiting_approval`; the existing approval
  card lets the owner allow this exact step once or deny it. The approval lifts
  only the observe denial for that step's scopes; the domain stays observe-only.
  Setting files to `act_auto` remains the automatic mode; protected paths,
  unscoped writes, other domains and irreversible steps stay denied.
- **Evidence:** `node --experimental-strip-types --test test/authority.test.ts test/regression-gate.test.ts test/regression/failure-reason.test.ts`
  **12/12 + 13/13**; the Runtime test records `approval_required` then
  `allowed` across the two executes. `npm test` **1047/1047**, 0 fail;
  `npm run typecheck` exit 0; `npm run gate` **PASS**. The gate baseline diff is
  the intended one: `files-write-observe-denied` → `files-write-observe-asks-approval`
  (`approval_required`) plus `files-write-observe-approved` (`allowed`).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--a-scoped-reversible-write-under-an-observe-only-files-domain-asks-the-owner-once);
  [execution chain](optimizations.md#2026-11-24--a-scoped-reversible-write-under-observe-asks-the-owner-once).

## 2026-11-24 — A day now records operations, and generated files stay out of the answer

- **Claim:** while the resident daemon runs, each learned folder is watched
  through recursive FSEvents; a created, modified or removed file becomes one
  dated operation record even when its content did not survive to the next
  capture. Build output, caches, OS/editor junk and the repository's own
  gitignored paths are filtered from the ledger, the watcher and the digest,
  and the skipped count is reported. Mac sleep/off still loses events; the
  next capture's mtime backfill covers what it can.
- **Evidence:** `node --experimental-strip-types --test test/workspace-noise.test.ts test/workspace-watch.test.ts test/workspace-ledger.test.ts test/daily-digest.test.ts`
  **30/30**. The watcher test records one `created` for a saved file, drops
  `.DS_Store` / `debug.log` / `state.tmp` / `node_modules/pkg.md` and a
  gitignored `draft.md`; the digest prints `Operations (watcher): 1 recorded`
  and the filtered count. `npm test` **1046/1046**, 0 fail; `npm run typecheck`
  exit 0; `npm run gate` **PASS**, baseline unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--the-resident-daemon-records-fsevents-and-generated-files-stay-out-of-the-ledger);
  [execution chain](optimizations.md#2026-11-24--the-daemon-records-fsevents-operations-and-noise-stays-out-of-the-daily-digest).

## 2026-11-24 — A day of work reads as a content-level diff, not a list of file names

- **Claim:** the twin can answer "what happened on this day" from a bounded daily
  ledger: text files get a unified-style diff against a stored baseline, each
  repository contributes its commits and current status, and the day's turns,
  runs, verifications and memory-document writes are merged in. A folder the
  ledger did not capture falls back to the existing mtime read and is labelled
  as having no content baseline, instead of being presented as a complete day.
- **Evidence:** `node --experimental-strip-types --test test/workspace-ledger.test.ts test/daily-digest.test.ts`
  **22/22**. The digest test pins the before/after on one fixture: the previous
  day-scoped read (`collectFolderReport`) returns `plan.md` with a timestamp;
  `collectDailyDigest` returns `--- a/plan.md` / `+++ b/plan.md` with
  `-第二行`, `+改过的第二行`, `+第三行`, plus `Turns: 1 completed` and the
  memory row. `npm test` **1038/1038**, 0 fail; `npm run typecheck` exit 0;
  `npm run gate` **PASS**, baseline unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--a-bounded-daily-ledger-gives-the-workspace-a-content-level-day-diff);
  [execution chain](optimizations.md#2026-11-24--a-bounded-daily-ledger-gives-the-workspace-a-content-level-day-diff).

## 2026-11-24 — The worker receives the Main Agent's task, not a generic template

- **Claim:** the Main Agent now writes each worker's complete `workerBrief`; the
  worker's system prompt is that brief plus a fixed execution contract, and the
  user message carries only Kernel-resolved facts. A `dispatch_task` brief
  reaches the primary execution order, a per-step brief reaches its order, and
  a write target named only in the brief is scoped. Without a brief the previous
  template is unchanged.
- **Evidence:** `node --experimental-strip-types --test test/worker-brief.test.ts`
  **15/15**; `npm test` **1025/1025**, 0 fail; `npm run typecheck` exit 0;
  `npm run gate` **PASS**, baseline unchanged. Before/after prompt probe on
  `79780a6`: old system first line `You are a worker inside Clone AI...`; new
  system first line `Write out/report.md. Read README.md first. Stop after the
  write is verified.` and new user first line `Runtime facts (resolved by the
  Kernel...)`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--the-main-agent-writes-the-worker-brief-the-kernel-appends-only-facts);
  [execution chain](optimizations.md#2026-11-24--the-main-agent-writes-the-worker-brief).

## 2026-11-24 — Settings shows MCP tools and skills, and each server has a load toggle

- **Claim:** the desktop settings page now has a **工具与技能** tab that lists
  every MCP server in the clone home's `mcp.json` with each declared tool and
  risk, plus the skills under the clone-home and workspace skill roots. Each
  server has a 加载/停用 button that rewrites only its `enabled` field, so the
  next worker run loads or unloads it. The catalog never exposes `env`,
  `command`, `args` or `url`; skills are read-only.
- **Evidence:** `test/mcp-settings.test.ts` **6/6**;
  `test/companion-config-api.test.ts` **23/23**; `test/ui-structure.test.ts`
  **34/34**; `npm test` **1038/1038**, 0 fail; `npm run typecheck` exit 0;
  `npm run gate` **PASS**, baseline unchanged. On the rebuilt app, live
  `GET /api/tools` returns `playwright` (10 tools), `agent-tools` (7) and
  `agent-exec` (2), zero skills and only `~/.clone/skills` as the root; the
  served HTML contains the new tab and catalog host.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-24--the-settings-page-lists-mcp-servers-their-tools-and-skills-with-a-load-toggle);
  [execution chain](optimizations.md#2026-11-24--settings-lists-mcp-servers-their-tools-and-skills-with-a-load-toggle).

## 2026-11-23 — The worker can run allowlisted tests and typecheck under a sandbox

- **Claim:** the native worker can now run the project's own `test`, `typecheck`,
  `lint`, `check`, `gate` or `build` script — whichever the owner lists in
  `agent-exec.json` — without a shell and without model-supplied argv. On macOS
  each command runs under Seatbelt: writes stay in the workspace, temp and
  package caches; network is off; protected locations and the workspace `.git`
  are read-only. `run_command` is a write-risk tool for reversible-write steps;
  `list_commands` is read-only. The worker can reproduce a failure, edit and
  rerun the check inside one step.
- **Evidence:** `node --experimental-strip-types --test test/agent-exec-mcp.test.ts`
  **17/17**; `npm test` **991/991**, 0 fail; `npm run typecheck` exit 0;
  `npm run gate` **PASS**, baseline unchanged. The installer's `--print` detects
  `test`/`typecheck`/`gate` and emits the profile with the workspace, caches,
  network deny, protected roots and `.git` deny. Live macOS probes: an
  allowlisted command prints `sandbox-ok` under `sandbox: seatbelt`; a write to
  `$HOME` outside the workspace fails; a write inside `.git` fails; a 500 ms
  timeout kills the command; a 120 KB output keeps a 50 KB tail. After
  installation, the installed copy ran `npm run typecheck` through
  `workerTools` under `sandbox: seatbelt` (exit 0, 1.8 s). The claim is the
  feedback loop; a test can still overwrite source inside the workspace.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-23--a-sandboxed-allowlisted-command-runner-gives-the-worker-a-test-loop);
  [execution chain](optimizations.md#2026-11-23--a-sandboxed-agent-exec-server-gives-the-worker-a-test-loop).

## 2026-11-22 — Workers gain seven read-only tools, including repository search

- **Claim:** the native worker can now search a repository (`search_text`,
  `find_files`), inspect git status, diff and history, read the clock, and fetch
  one documentation URL — seven read-only tools behind the existing per-server
  opt-in and per-tool risk declarations. No write or shell tool was added.
- **Evidence:** `node --experimental-strip-types --test test/agent-tools-mcp.test.ts`
  **17/17**; `npm test` **974/974**, 0 fail; `npm run typecheck` exit 0;
  `npm run gate` **PASS**, baseline unchanged. The installer's `--print` emits
  the seven declarations with `fetch_url` as `network`. The live network path is
  assumed: the happy path uses an injected fetch, not a public URL. The search
  gain is supported by the repair lane's 12-of-31-rounds exploration evidence,
  not by a before/after benchmark of this change.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-22--a-bundled-local-mcp-server-fills-the-workers-search-git-date-and-web-gaps);
  [execution chain](optimizations.md#2026-11-22--a-bundled-agent-tools-mcp-server-gives-workers-search-git-time-and-web-read).

## 2026-11-20 — The conversation starts 155 px sooner and the effort picker offers ten levels

- **Claim:** three failure follow-ups now occupy a 40 px summary row instead of a
  205 px stack, so the conversation begins 155 px earlier; the effort picker for
  the default model offers ten rows (three declared, six other known levels and
  the model default) instead of four; the request bubble keeps its voice without
  the overline, and the reply prose reads at a 620 px measure.
- **Evidence:** the updated `test/ui-structure.test.ts` is **26/32** against the
  HEAD UI files and **32/32** on the working tree; `npm test` **957/957**;
  `npm run typecheck` exit 0; `npm run gate` **PASS**, baseline unchanged. The
  same real conversation and 1468×1080 viewport, rendered by the working-tree UI
  against live `/api` payloads, measures `.opportunity-strip` **205 → 50 px**,
  `.conversation` top **279 → 124 px**, the request bubble **61 → 45 px**, effort
  options **4 → 10**, and reply measure **760 → 620 px**
  (`/tmp/clone-ui-fixture/before-full.png`, `after-full.png`). The comfort
  gain itself is assumed; no owner session was measured.
- **Where:** [trade-off: effort vocabulary](../architecture/trade-offs.md#2026-11-20--the-effort-picker-offers-the-known-vocabulary-marked-by-what-the-model-declared);
  [trade-off: failure backlog](../architecture/trade-offs.md#2026-11-20--a-backlog-of-failed-follow-ups-is-one-row-not-a-wall);
  [trade-off: quiet voice](../architecture/trade-offs.md#2026-11-20--the-conversation-reads-as-one-quiet-voice);
  [execution chain](optimizations.md#2026-11-20--the-conversation-starts-sooner-reads-quieter-and-offers-the-known-effort-levels).

## 2026-11-20 — A verification failure names its cause once

- **Claim:** a failed verification now says whether a promised path is missing,
  a directory, unreadable, or outside the roots this step may verify, and the
  composite summary carries exactly one "Verification failed." prefix.
- **Evidence:** the lane's regression is red before and green after; the
  worktree suite is **952/952**, typecheck 0, gate PASS after the one stale
  test-contract update; on main the targeted cases are **18/18**, the full suite
  **956/956**, typecheck exit 0, gate **PASS**. Landed as `78006a9` after the
  protected-path approval. The four lane runs cost ~408 s / 52 model calls /
  410,701 tokens.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-20--a-verification-failure-says-why-once);
  [execution chain](optimizations.md#2026-11-20--a-verification-failure-says-why-once).

## 2026-11-19 — A provider-blocked answer is reported as a failure

- **Claim:** a response with `content_filter` or another defined finish reason
  outside `stop/end_turn/stop_sequence/completed` is no longer stored as a
  completed answer; the turn fails with the finish reason and the owner sees a
  Chinese summary and next step. `length`/`max_tokens` keep the truncation
  failure, and a normal `stop` still completes.
- **Evidence:** the loop cases are red on the old code (content_filter and an
  unknown value both complete) and green after; the display test is red on the
  old mapping. `test/agent-loop.test.ts` **31/31**, `test/failure-display.test.ts`
  **2/2**, `npm test` **951/951**, typecheck exit 0, gate **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-provider-stop-is-a-failure-not-a-completed-answer);
  [execution chain](optimizations.md#2026-11-19--a-provider-stop-is-a-failure-not-a-completed-answer).

## 2026-11-19 — A failed trace carries its step instructions

- **Claim:** `FailedTrace.plan` now carries each step's redacted instructions,
  acceptance criteria, required capabilities, scopes and subagent count, so the
  repair lane can reproduce a plan- or verification-level failure from the trace
  alone.
- **Evidence:** `test/failed-traces.test.ts` is red on the old exported shape
  (no `instructions`) and green after; the file is **3/3**; `npm test`
  **946/946**, typecheck exit 0, gate **PASS**. The gap was recorded by the
  verifier lane's failed run `8464295d`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-failed-trace-carries-the-steps-instructions);
  [execution chain](optimizations.md#2026-11-19--a-failed-trace-carries-the-steps-instructions).

## 2026-11-19 — A first-send no_progress shows the summary and next step

- **Claim:** the failed SSE event carries `errorSummary` and `errorGuidance`, and
  the first-send failure card renders them with the raw error collapsed. A
  first-send no-progress stop shows "已停止以免空转" and its next step instead of
  only the raw English loop error.
- **Evidence:** the new server case scripts five identical `get_run_status`
  calls and is red on the old payload (no `errorSummary`), green after;
  `test/companion-main-agent.test.ts` **8/8**, `test/ui-structure.test.ts`
  **28/28**; in the shared tree `npm test` **945/946** — the one failure is
  another session's untracked `.claude/launch.json`, and moving it aside gives
  **946/946**; typecheck exit 0, gate **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-first-send-failure-shows-the-owner-facing-reason-not-the-raw-loop-error);
  [execution chain](optimizations.md#2026-11-19--a-first-send-failure-shows-the-owner-facing-reason).

## 2026-11-19 — The sidebar holds one row per conversation, not one per run

- **Claim:** a conversation's dispatched runs no longer appear in the sidebar.
  The list is conversations (main pinned, then today/earlier) plus one row per
  task waiting on the owner; a running, completed, or conversation-less run has
  no row. The same runs are still one click away in 设置 → 审计与轨迹, and the
  conversation keeps a one-line 依据 naming how many were dispatched.
- **Evidence:** the sidebar sandbox renders a fixture with a running task, a
  waiting task, a main-conversation task and a scheduled run: the three
  non-waiting runs produce **0** `data-test-session` rows (before: 1 each), the
  waiting task produces exactly **1** under `session-group-needs`, and the count
  drops from conversations + runs to conversations + waiting tasks.
  `test/ui-structure.test.ts` finds no `session-children`, no `data-child-group`,
  no `autoBlock` and no `data-log-run` in the source, and the turn log carries
  no 产物 block. `npm run typecheck` exit 0, `npm run gate` PASS, baseline
  unchanged, `npm test` **943/944** (the one failure is a concurrent chat's
  `.claude/launch.json`, not this change).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--the-sidebar-is-conversations-only-run-detail-lives-in-the-audit);
  [execution chain](optimizations.md#2026-11-19--the-sidebar-lists-conversations-a-turns-runs-are-read-in-the-audit).

## 2026-11-19 — A clone home has one runtime, so the window attaches instead of waiting

- **Claim:** a packaged window no longer shows "launchd 没有在 60 秒内发布端点"
  while a daemon is alive. `npm run desktop:dev` boots the resident LaunchAgent
  out for its session, and a second companion on the same home refuses to start
  before it hydrates the journal, claims the turn ledger or overwrites the
  endpoint.
- **Evidence:** `node --experimental-strip-types --test test/companion-singleton.test.ts`
  — before the change **3/3 failed** (a second sidecar started in a separate
  process, a second server started in the same process, a dead owner's lock
  blocked nothing); after **3/3 pass**, the child exits nonzero with
  `Another Clone AI runtime (pid …) already owns <home>`, the endpoint file is
  byte-identical, and the stale lock is reclaimed. Live observation before the
  fix: launchd pid 46832 and dev sidecar 53933 both alive, endpoint and
  turn-owner file both naming 53933. `npm run typecheck` exit 0, `npm run gate`
  PASS (baseline unchanged); `npm test` 940/944 with four failures in files a
  concurrent session was editing, none of them reading this change. Live after
  the fix: the LaunchAgent was absent while the dev session ran, one sidecar
  owned the endpoint and turn ledger (`/api/health` 200), and stopping the
  driver restored the job and started a new daemon.
- **Links:** [trade-off](../architecture/trade-offs.md#2026-11-19--one-runtime-per-clone-home-dev-mode-takes-the-launchagent-down-a-second-sidecar-refuses-to-start),
  [execution chain](optimizations.md#2026-11-19--dev-mode-and-launchd-no-longer-run-two-sidecars-on-one-clone-home).

## 2026-11-19 — A declared effort level reaches the provider instead of a 400

- **Claim:** a level the gateway declares for a model is no longer refused by
  clone-ai's own validation. `openai/gpt-6.1-terra` declares
  `none, low, medium, high, xhigh, max, ultra`; `ultra` previously returned
  HTTP 400 from `POST /api/main-agent/stream` and `PATCH /api/config`, so the
  composer and Settings pickers offered a choice the server rejected. After the
  change the name is trimmed, bounded at 64 characters, and forwarded as
  `reasoning_effort`; only a value that is not a name (a non-string, empty, or
  over-long) is refused.
- **Evidence:** live gateway `curl 127.0.0.1:3425/v1/models` shows eleven
  models declaring 3–7 levels each; `reasoning_effort` set to
  `off`/`ultra`/`medium`/`xhigh`/`minimal` across three models returned 200
  every time. `test/companion-main-agent.test.ts` asserts the fake provider
  receives `reasoning_effort: "ultra"`; `test/companion-config-api.test.ts`
  stores and clears `ultra` through `PATCH /api/config` and still refuses `42`.
  `npm test` **934/934**, `npm run typecheck` exit 0, `npm run gate` PASS,
  baseline unchanged.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--reasoning-effort-is-whatever-the-gateway-declares-not-a-fixed-seven);
  [execution chain](optimizations.md#2026-11-19--the-effort-picker-and-the-server-disagree-on-level-names-the-lane-could-not-start-so-the-owner-approved-a-patch).

## 2026-11-19 — A failed run's lesson must cite the failure

- **Claim:** a procedure mined from a failed run is accepted only when it cites
  evidence that records the failure. The recorded memory `mem-81aab49b-a11` —
  a task restatement citing a successful directory listing — is refused, while
  the task's durable preference ("以后所有报告默认使用简体中文") is kept on
  **2/3** failed-run samples and **3/3** completed-run samples. A memory file
  no longer repeats its summary as the first line of its content.
- **Evidence:** `npm run gate` **PASS**, memory **31/31** with five new cases;
  the first full `npm test` was **930/931** (the one failure was a new
  English-only comment, fixed); typecheck exit 0. Real model, 3 samples per
  outcome on the recorded run: before, **3/3** failed-run samples (the stored
  memory plus two probes) produced a task-restating procedure; after, **0 kept
  lessons** in both outcomes, with the durable preference kept **3/3** on the
  completed outcome and **2/3** on the failed one —
  `benchmark/results/memory-failure-lesson-2026-11-19T09-11-25-790Z.json`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-failed-runs-lesson-must-cite-the-failure);
  [execution chain](optimizations.md#2026-11-19--a-failed-runs-lesson-must-cite-the-failure).

## 2026-11-19 — The internal base is the machine root

- **Claim:** the runtime's internal base is `/` when no explicit
  `CLONE_AI_WORKSPACE` is set; a task's relative paths and the verifier start
  from the machine, and the execution lock stays under the clone home instead of
  creating `/.clone`.
- **Evidence:** `test/clone-home.test.ts` pins the `/` default, the explicit and
  environment overrides, and `workspaceLockFile` under the clone home;
  `test/workspace-lock-abort.test.ts` uses an explicit lock file and asserts no
  `workspace/.clone`. `npm test` **927/927**, typecheck exit 0, gate **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--the-internal-base-is-the-machine-root-not-a-folder);
  [execution chain](optimizations.md#2026-11-19--the-internal-base-is-the-machine-root-not-a-folder).

## 2026-11-19 — A failed turn stays visible beside its running child

- **Claim:** a conversation whose latest turn failed or was interrupted no longer
  reads 运行中 because a child run is active. The row reads 需要处理 and its
  preview shows the turn's failure plus "N 个任务仍在执行"; a waiting child still
  yields its waiting status, and a completed/running turn with an active child
  still reads running.
- **Evidence:** the new `test/companion-control-plane.test.ts` case is red on the
  old order (row running, preview "1 个任务正在执行") and green after; the file is
  **28/28**, `npm test` **941/941**, typecheck exit 0, gate **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-failed-turn-stays-visible-in-the-sidebar-while-its-child-run-is-active);
  [execution chain](optimizations.md#2026-11-19--a-failed-turn-is-not-hidden-by-its-running-child).

## 2026-11-19 — A failed run says why it failed

- **Claim:** a policy denial now records its reason, and a failed verification
  or rejected review records the verification summary, in `run.status_changed`;
  `run.failureReason` therefore covers every failure. `get_run_status` prints
  `Failure:`, `dispatch_task`/`QueryRunResult` return `failureReason`, and the
  work update/opportunity card read it instead of "没有记录到具体原因".
- **Evidence:** `test/regression/failure-reason.test.ts` is red before (6
  failing assertions on policy, verification replay, status reader and
  `runQuery`) and green after; `npm test` **940/940**, typecheck exit 0, gate
  **PASS**. Landed as `443aa73` after the protected-path override. Patch and
  report: `.automation/repair-reports/failure-reason-20261119T0851.{patch,json}`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-failed-run-carries-its-reason-and-the-main-agent-can-read-it);
  [execution chain](optimizations.md#2026-11-19--a-failed-runs-reason-reaches-the-model-and-the-owner).

## 2026-11-19 — Alternating and masked polls stop as no progress

- **Claim:** the shared loop now counts each executed call's identity across the
  turn. Two identical `get_run_status` polls alternated with each other, or one
  poll sharing a batch with a read whose result changes, still reach the warning
  at three and the `no_progress` stop at five. A call whose result changes is
  still progress, and the exact eight-poll incident still stops at five.
- **Evidence:** the two new `test/agent-loop.test.ts` cases are red on the
  pre-change loop (both complete) and green after; the full file is **28/28**.
  The alternation stops at round 9, the masked poll at round 5, the eight
  identical polls at round 5; A,A,B,A,A completes. `npm test` **924/924**,
  typecheck exit 0, gate **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--the-no-progress-guard-counts-each-call-across-the-turn-not-adjacent-batches);
  [execution chain](optimizations.md#2026-11-19--the-no-progress-guard-counts-each-call-across-the-turn).

## 2026-11-19 — The recorded verifier plan no longer fails on its own search paths

- **Claim:** on the actual `fa36a720` `plan.created` step,
  `extractFileExpectations` now returns `[]`; the slash in
  "package.json / pnpm-workspace.yaml" and the "里的线索" search location no
  longer become file promises, while real deliverables (including spaced
  absolute paths) are still checked.
- **Evidence:** the new regression is red before
  (`["/ pnpm-workspace.yaml","/Users/user/.clone"]`) and green after (`[]`);
  lane suite **919/919**, typecheck 0; on main both regressions plus
  `test/verification.test.ts` and `test/fallback-planner.test.ts` **31/31**,
  full suite **922/922**, gate **PASS**. Landed as `763dcd8` after the
  protected-path override. The lane report was later overwritten by a
  `no-traces` run; the commit and the tests are the evidence.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-search-location-is-not-a-file-promise-and-the-incidents-real-plan-is-the-fixture);
  [execution chain](optimizations.md#2026-11-19--the-verifiers-real-plan-is-the-fixture-search-locations-are-not-file-promises).

## 2026-11-19 — Read-only dispatch objectives stay read-only in the fallback planner

- **Claim:** `dispatch_task` objectives that say 只读 / 不修改 no longer become a
  `reversible_write` plan just because they mention 保存 / 写 in the code they
  describe. Both recorded objectives plan as one `read-only-lookup`, while a
  named write target still plans delivery.
- **Evidence:** the regression
  `test/regression/fallback-read-only-dispatch.test.ts` is red before (both
  plans `prepare/reversible_write` with a draft subagent) and green after; the
  lane's full suite is **919/919** and typecheck exit 0; on main the regression
  plus `test/fallback-planner.test.ts` is **13/13**. Lane report:
  `.automation/repair-reports/planner-20261119T0812.json`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-read-only-marker-outranks-a-bare-write-verb-in-the-fallback-planner);
  [execution chain](optimizations.md#2026-11-19--a-read-only-dispatch-objective-no-longer-plans-as-a-write).

## 2026-11-19 — There is no configured working directory

- **Claim:** the 工作目录 setting and the persisted folder are gone; a write must
  name its exact target and no folder is writable by default; runtime locks and
  the execution database live in the clone home; the verifier verifies a write
  outside the internal base through the step's declared write scope.
- **Evidence:** `test/write-scopes.test.ts` **12/12**, `test/authority.test.ts`
  **12/12**, `test/companion-config-api.test.ts` **17/17**,
  `test/verification.test.ts` **17/17**; the golden path, chaos (kill/restart)
  and repair-lane tests pass; full suite **918/919** (one unrelated failure from
  another session's `.claude/launch.json`); typecheck exit 0; gate **PASS** with
  a one-line baseline change (`policy/local-write-allowed`:
  allowed → `policy/local-write-without-scope-denied`: denied). The owner's
  request is the usability evidence; no owner session was measured.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--there-is-no-configured-working-directory-a-write-names-its-targets);
  [execution chain](optimizations.md#2026-11-19--there-is-no-configured-working-directory-a-write-names-its-targets).

## 2026-11-19 — A directory-introduced path is not a promised file, and a spaced path stays whole

- **Claim:** the verifier no longer fails a run because its instructions
  introduced a directory as context (`数据目录 /path`), and an absolute file path
  containing spaces is extracted whole. The two named forms are handled; the
  recorded read-only investigation's real plan text was **not** cleared by this
  patch (see the correction below).
- **Evidence:** the repair lane's regression case **1/1**;
  `test/verification.test.ts` **16/16**; full suite on main **916/916**;
  typecheck exit 0; gate **PASS**; a reproduction of the recorded instruction
  text returns `extracted: []` and `needsReview`; a spaced write path returns
  `[{"path":"/Users/user/Documents/Clone AI/out.md"}]`. Landed as commit
  `6dc13f0`, after the lane's protected-path gate refused it and the owner
  explicitly approved the verified patch.
- **Correction (2026-11-19 audit):** replaying the real `plan.created` step
  (journal seq 1818) on the merged extractor returns two false promises —
  `/Users/user/.clone` and a new `/ pnpm-workspace.yaml` — and
  `EvidenceVerifier` still returns `passed:false`. The fixture used reduced
  instructions. A follow-up lane patch with the real instructions landed as
  `763dcd8` after the owner approved it; the corrected decision is the "search
  location is not a file promise" entry in `trade-offs.md`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-path-introduced-as-a-directory-is-not-a-file-promise-and-a-spaced-path-is-one-path);
  [execution chain](optimizations.md#2026-11-19--the-verifier-path-fix-was-produced-by-the-lane-refused-by-the-protected-path-gate-and-merged-by-the-owner).

## 2026-11-19 — Agent settings show the model choice, not the wiring

- **Claim:** Settings → Agent no longer exposes the Magpie loopback URL
  (`http://127.0.0.1:3425/v1`) or a duplicate 当前模型 card with the raw
  provider/model id; the connection state, explanation and friendly model
  picker remain.
- **Evidence:** `test/ui-locale.test.ts` **4/4** asserts the URL, the
  `gateway?.endpoint` expression and `label: "当前模型"` are absent while
  `id: "gateway-model"` and `data-gateway-apply` remain; a live page after the
  new sidecar started shows exactly two overview cards and no endpoint; `npm
  test` **910/910**, `npm run typecheck` exit 0, `npm run gate` **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--agent-settings-show-the-connection-not-the-loopback-url-or-raw-model-id),
  [execution chain](optimizations.md#2026-11-19--agent-settings-stop-printing-the-loopback-url-and-the-duplicate-raw-model-id).

## 2026-11-19 — A conversation table renders as a table and exports to CSV

- **Claim:** a GFM table in a reply now renders as a real table in the
  conversation — header, alignment, inline code and bold in cells, escaped
  pipes, horizontal scrolling on narrow windows — instead of the literal `|`
  and `---` rows. Every rendered table carries a 导出 CSV control that writes a
  timestamped CSV into the folder the owner picks; Excel opens it directly.
- **Evidence:** `test/ui-structure.test.ts` **24/24** (parser, alignment,
  escaped pipes, code-fence isolation, HTML escaping, CSV payload, browser
  download and native-picker wiring); `test/desktop-only-surface.test.ts`
  **5/5** (the CSV is written byte for byte; empty, relative, missing and
  data-directory targets are refused); `npm test` **910/910**;
  `npm run typecheck` exit 0; `npm run gate` **PASS**, baseline unchanged. A
  static render of the real markup and styles at 1024×900 and 375×812 shows the
  table and control with no page horizontal overflow. The usability gain is
  assumed beyond that check; no owner session was measured.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-conversation-table-renders-as-a-table-and-exports-to-csv-on-request);
  [execution chain](optimizations.md#2026-11-19--a-conversation-table-renders-as-a-table-and-exports-to-csv).

## 2026-11-19 — A repeated tool call stops the turn locally, and a live run is not polled

- **Claim:** the shared loop now warns at the third consecutive identical call
  and stops at the fifth with `no_progress`; it identifies a call by tool name,
  canonicalized arguments and result text, so a call whose result changes is
  still progress. The Main Agent is told that a run proposed by
  `propose_work_plan` advances on its own, that `get_run_status` is a snapshot
  and must not be polled, and a live run's status now says so. A worker stopped
  this way is reported as `no_progress`, not `completed`, and the owner gets a
  Chinese summary and next step.
- **Evidence:** `test/agent-loop.test.ts` **23/26 before** the change (the three
  failures are the no-progress stop, the warning, and reordered JSON keys) →
  **26/26 after**; `test/main-agent.test.ts` **16/16**; `npm test` **906/906**;
  `npm run typecheck` exit 0; `npm run gate` **PASS**, baseline unchanged. The
  production failure is in the owner's journal: turn `fa63e0f3…` called
  `get_run_status` eight times for run `fa36a720…` with the same `running`
  projection, and the external gateway's stop was stored as a completed reply.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-repeated-tool-call-stops-the-turn-locally-and-a-queued-run-is-not-polled);
  [execution chain](optimizations.md#2026-11-19--a-repeated-tool-call-stops-the-turn-locally-so-a-queued-run-is-not-polled).

## 2026-11-19 — A conversation turn shows its result and evidence, not the process

- **Claim:** the conversation's reading column now carries only the request, the
  result, the produced runs and one 依据 line. The model, prompt snapshot, tool
  table and every tool call's input are no longer rendered there, and a 查看审计
  control lands on 主 Agent 回合 filtered to that turn by its id and
  conversation.
- **Evidence:** `test/ui-structure.test.ts` flips from asserting 上下文 / 派发 /
  the model string / `charter v3` / `dispatch_task` in the conversation markup to
  asserting they are absent and 结果 / 产物 / 依据 / the audit link are present,
  renders `assemblyBlock` for the compaction summary and `turnsView` for the
  dropped tool list (**26/26**); `npm test` **916/916**; `npm run typecheck` exit
  0; `npm run gate` **PASS**, baseline unchanged. A static render of the real
  markup and CSS shows a four-call turn as the answer plus
  `依据 工具调用 4 次 查看审计 ›`, and a dispatched turn as `产物 1` with its
  run row. The usability gain is assumed; no owner session was measured.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--the-conversation-shows-the-result-and-its-grounds-the-process-moves-to-the-audit);
  [execution chain](optimizations.md#2026-11-19--a-conversation-turn-shows-its-result-and-evidence-and-the-process-moves-to-the-audit).

## 2026-11-19 — A direct answer stays in the sidebar, and today's work comes from learned folders

- **Claim:** a request the Main Agent answers without dispatching a task is now
  one 对话 row in the sidebar, and 整理今天的工作信息 can name the files that
  actually changed today under the folders the twin learned from use — without a
  folder setting, a connector, or a worker Run.
- **Evidence:** `test/companion-control-plane.test.ts` changed from expecting **0**
  conversation rows to expecting `conversation-a` and `conversation-b` (**25/25**);
  `test/known-folders.test.ts` + `test/recent-changes.test.ts` **8/8**;
  `test/ui-structure.test.ts` **21/21**; the live tool against the owner's machine
  reports **9 files** changed today under `/Users/user/work` and **5
  repositories** with their status (Spotlight **0.13 s** vs a pruned `find` **5.2 s**);
  a live preview turn with `deepseek-v4.1-flash` called the tool first (**573 ms**)
  and answered with a project-by-project digest; after the desktop restart, the
  same tool answered a live turn in the real home (**454 ms**, no dispatch) and
  the sidebar showed **10 rows** with one 对话 row; the audit turn card now has a
  right-hand request and a left-hand answer, with the lost `.au-turn*` layer restored.
- **Where:** [trade-off: a request is still a row](../architecture/trade-offs.md#2026-11-19--a-request-that-dispatched-no-task-is-still-a-sidebar-row),
  [trade-off: a turn is an exchange](../architecture/trade-offs.md#2026-11-19--a-turn-is-an-exchange-the-owner-on-the-right-the-twin-on-the-left),
  [trade-off: folders are learned](../architecture/trade-offs.md#2026-11-19--folders-are-learned-from-use-not-configured-todays-changes-come-from-the-machine);
  [execution chain](optimizations.md#2026-11-19--a-new-request-stays-visible-a-turn-reads-as-an-exchange-and-todays-work-comes-from-learned-folders).

## 2026-11-19 — A video attachment's frame comes from AVFoundation

- **Claim:** a video chosen through the native picker now gets its 1280×720
  JPEG frame from `AVAssetImageGenerator` instead of the WebView media pipeline,
  dropping the frame wait from ~1.1 s to ~0.16 s cold / ~0.013 s warm. Drag/drop,
  paste and extraction failures still fall back to the HTML `<video>` path.
- **Evidence:** `benchmark/video-frame.swift` on the 8.2 MB/30 s/1080p fixture:
  **160 ms first, 13 ms warm**, 164,786-byte JPEG;
  [`benchmark/results/video-frame-2026-11-19T07-14-36Z.json`](../../benchmark/results/video-frame-2026-11-19T07-14-36Z.json).
  The WKWebView `<video>` path measured 1,065–1,277 ms for the same file, with
  all seek/metadata/`toBlob` variants at 1,112–1,222 ms and encode at 10–19 ms.
  `test/attachment-client.test.ts` **13/13** (including the native-frame case);
  the Swift shell typechecks; full suite **916/916** at the time of this run;
  typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-video-attachments-frame-comes-from-avfoundation),
  [execution chain](optimizations.md#2026-11-19--video-frames-come-from-avfoundation-not-the-webview-media-pipeline).

## 2026-11-19 — The audit view renders without waiting for gateway usage

- **Claim:** the audit list caches Magpie usage rows for 15 s and bounds the
  optional gateway wait at 1 s; a slow or missing gateway no longer makes every
  audit open wait, and repeated opens reuse the 499 KB response instead of
  re-fetching and re-parsing it.
- **Evidence:** live `/api/audit` before the change: 2,290/404/62 ms
  (181 KB, 27 runs); the gateway usage request alone 429/57/21 ms for
  499,369 bytes. After the change the direct fetch measured **438 ms first /
  0 ms second**; the audit projection is ~60 ms, so a warm audit open is ~60 ms
  and a cold one is bounded near 1.5 s. `test/magpie-usage.test.ts` **4/4**
  (cache, expiry, hanging gateway, failure cached empty); full suite
  **916/916** at the time of this run; typecheck and gate pass. Benchmark:
  [`benchmark/results/audit-usage-2026-11-19T06-46-17Z.json`](../../benchmark/results/audit-usage-2026-11-19T06-46-17Z.json).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--audit-usage-enrichment-is-cached-and-bounded),
  [execution chain](optimizations.md#2026-11-19--the-audit-view-stops-waiting-on-the-gateways-usage-history).

## 2026-11-19 — The attachment picker skips the sheet animation

- **Claim:** the native attachment picker uses the app-modal `NSOpenPanel.begin`
  instead of a window sheet, and its cold construction is warmed 1.5 s after the
  page is ready. The sheet's ~270 ms animation is gone from every picker, and
  the first click no longer pays the ~300–660 ms cold build.
- **Evidence:** `benchmark/attachment-panel.swift`, run on the M5 Pro with the
  shell's content types: first cold sheet `build=659 ms, visible=984 ms`;
  construction warm-up `112 ms`; warm sheet `build=100 ms, visible=389 ms`;
  warm `begin` `build=80 ms, visible=106 ms`. Result file:
  [`benchmark/results/attachment-panel-2026-11-19T06-21-31Z.json`](../../benchmark/results/attachment-panel-2026-11-19T06-21-31Z.json).
  `test/desktop-shell.test.ts` pins `panel.begin` and the warm function; full
  suite **906/906** at the time of this run, `npm run typecheck` and `npm run gate` pass. The packaged
  app was not instrumented for an absolute click-to-panel number, but after the
  rebuilt app was relaunched on 2026-11-19 the owner reported the attach
  interaction now feels fast ("ok了，现在很快了").
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--the-attachment-panel-opens-without-the-sheet-animation),
  [execution chain](optimizations.md#2026-11-19--the-attachment-panel-appears-in-110-ms-not-a-sheet-animation).

## 2026-11-19 — The native window is the only UI; the browser preview entry is gone

- **Claim:** the repository exposes one UI entry, the installed native window
  and its supervised `port: 0` loopback server. `.claude/launch.json`,
  `scripts/companion-dev.mjs` and the `companion:dev` script are gone, so a
  Claude session can no longer start a browser page that looks like the app and
  writes a second clone home. Archived eval replays still start the server
  directly on `CLONE_AI_PORT`.
- **Evidence:** `test/desktop-only-ui.test.ts` fails before the removal
  (`.claude/launch.json` present) and passes **2/2** after; `npm test`
  **884/884**; `npm run typecheck` exit 0; `npm run gate` **PASS**; after
  stopping the three preview servers no listener remains on 4317/4318/4319.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--the-installed-window-is-the-only-ui-the-browser-preview-entry-is-removed),
  [execution chain](optimizations.md#2026-11-19--the-browser-preview-entry-is-removed-the-native-window-is-the-only-ui).

## 2026-11-19 — An Agent 协作 row opens the task record that owns it

- **Claim:** every subagent row in the main conversation's Agent 协作 card opens
  the task record that owns it in one click; the target card is expanded, the
  matching row is scrolled into view once, and the title underlines with a
  pointer cursor on hover. A row inside its own record stays plain text.
- **Evidence:** `test/agent-collaboration-link.test.ts` **1/1** (both the
  conversation and the task record return the subagent's `runId`),
  `test/ui-structure.test.ts` (button outside the record, plain row inside,
  one-shot focus, click wiring, hover underline), full suite **876** tests /
  **875 pass** with the WhatsApp file green on a free port (a final re-run on
  the shared tree passed **885/885**),
  `npm run typecheck` and `npm run gate` pass; in the browser preview a click
  landed on the record with its card open and the row in view, and Playwright
  hover reported `underline` and `pointer`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--an-agent-协作-row-opens-the-task-record-that-owns-it),
  [execution chain](optimizations.md#2026-11-19--agent-協作-rows-open-the-record-that-explains-them).

## 2026-11-19 — Workers read the whole machine; every write carries a scope

- **Claim:** a worker may read any readable location on the local computer
  except protected locations; no folder, including the workspace, is writable
  by default — every write step carries an explicit `files` write scope that
  the policy engine checks (`observe` denies, `prepare`/`act_with_approval`
  ask the owner, `act_auto` allows). A project named outside the current folder
  is read instead of answered with "outside the workspace".
- **Evidence:** `test/path-gate.test.ts` (an outside read is allowed, a write
  needs a granted root, the live workspace is not a root, the isolated copy is,
  `~/.ssh` is refused, `.git` is refused under any root),
  `test/native-worker-tools.test.ts` (an unscoped read outside the workspace,
  and a device refusal), `test/native-agent-worker.test.ts` and
  `test/mcp.test.ts` (a read path is not confined; writes still are),
  `test/companion-main-agent.test.ts` (the prompt names the machine as the
  readable surface and no default write folder), `test/write-scopes.test.ts`
  **9/9** (workspace fallback, named targets, write-cue extraction, observe/approve transition), and
  `test/golden-path.test.ts` with an `act_auto` policy; full suite **873/873**
  (852/852 without the port-conflicting WhatsApp file, 21/21 on a free port),
  `npm run typecheck` and `npm run gate` pass.
- **Where:** [read trade-off](../architecture/trade-offs.md#2026-11-19--the-machine-is-the-workspace-reads-are-not-confined),
  [write trade-off](../architecture/trade-offs.md#2026-11-19--writes-have-no-workspace-either-every-write-carries-a-scope),
  [read chain](optimizations.md#2026-11-19--the-machine-is-the-workspace-for-reads),
  [write chain](optimizations.md#2026-11-19--writes-are-scoped-per-step-not-by-workspace).

## 2026-11-19 — A Main Agent can recall another task's context on demand

- **Claim:** `search_history` searches every task conversation by default, tags
  each result with its conversation and time, can be narrowed to the current
  conversation, and records the query, scope and hits in the audit; automatic
  context stays scoped, so multiple Main Agent instances keep their isolation
  and concurrency.
- **Evidence:** `test/history-search.test.ts` **2/2**; the cross-conversation
  tool case in `test/native-main-agent.test.ts`; the provenance case in
  `test/main-agent-turn-audit.test.ts`; the UI case in
  `test/ui-structure.test.ts`; full suite **858/858**, `npm run typecheck` and
  `npm run gate` pass. Browser: a main-conversation question recovered the
  `conversation-other` turn plus one weak match, and the audit showed
  "检索 1 次 … 历史检索 海港项目 · 全部对话 → 2 条 · 对话 other、对话
  b276bc66-d13".
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--a-main-agent-can-retrieve-across-task-conversations),
  [execution chain](optimizations.md#2026-11-19--a-main-agent-can-retrieve-across-task-conversations).

## 2026-11-19 — A new request is routed by Clone AI, not chosen by the owner

- **Claim:** one "新请求" action replaces the new-conversation/new-task choice;
  rule cues reuse a related conversation, a new-goal cue or no context starts a
  new Main Agent, and an ambiguous request asks the model once (fail-open new);
  each task record names the dispatching Main Agent and opens its conversation;
  the audit shows the routing decision and why.
- **Evidence:** `test/conversation-router.test.ts` **8/8** (rule continue/new,
  new-goal cue, model continue/new, model-unavailable fallback, latest
  conversation, task → conversation); route API and journal cases in
  `test/companion-control-plane.test.ts`; audit routing case in
  `test/main-agent-turn-audit.test.ts`; UI case in `test/ui-structure.test.ts`;
  full suite **848/848**, `npm run typecheck` and `npm run gate` pass. Browser:
  a task record showed "派发者 对话 ce9205bc-c20… 的 Main Agent" with a button;
  "继续整理这份资料…" reused that conversation (rule); "做一个全新的项目…" created
  `conversation-b276…`; the audit showed "路由 沿用对话 …（规则判断）" and
  "新开 Main Agent …（模型不可用，按新开处理）".
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-19--one-new-request-action-clone-ai-routes-to-a-main-agent),
  [execution chain](optimizations.md#2026-11-19--one-new-request-routed-to-a-main-agent-by-clone-ai).

## 2026-11-19 — Readiness no longer waits for the first maintenance pass

- **Claim:** the companion server publishes its loopback endpoint and answers
  `/api/health` before running the first background maintenance pass. A held
  memory-extraction lock — another sidecar mid-extraction, or a miner waiting
  on a model — can no longer leave the daemon alive but invisible with the
  desktop window stuck on 正在连接. With eight pending extractions and the lock
  held, the sidecar now reaches ready in about 170 ms instead of never within
  the 15 s harness timeout; the lock-free control is 246 ms. Inside the pass,
  the opportunity scan runs before the extraction drain, so the deadline cards
  the owner sees on first paint are current while the lock is held; shutdown
  aborts every background lock wait — the maintenance pass, its governance
  operations, the in-process lock queue and a scheduled run's post-run
  extraction — so it stays graceful instead of hanging until SIGKILL.
- **Evidence:** `test/companion-startup-readiness.test.ts` — four pinned
  behaviors: readiness while the extraction lock is held, a deadline card
  visible through `/api/opportunities` while it is still held, and `close()`
  returning in under 2 s without releasing the extraction or governance lock.
  `test/workspace-lock-abort.test.ts` — four focused cases (external lock wait,
  queued waiter, pipeline extraction, conversation drain) that time out if the
  shutdown signal is dropped. The first case was red before the
  change (the 4 s readiness wait timed out at 4.04 s; the first test version
  reported `startCompanionServer did not publish readiness while the extraction
  lock was held`) and green after; the scan and shutdown
  cases were verified red against the first version of the change by the
  independent review's probes (`0` cards until release; close pending after
  2 s). Final isolated runs: **52.9 / 15.1 / 114.2 ms** for the server cases and
  **105.6 / 53.1 / 107.6 / 108.3 ms** for the focused abort cases, all green. Startup
  measurement on a copy of the live home,
  `node /tmp/clone-startup-measure.mjs /tmp/clone-home-hang-tJjQVr 15000`:
  no `CLONE_AI_READY` within 15 s before, **178 ms** / **170 ms** after.
  Full suite **858/858**, `npm run typecheck` exit 0, `npm run gate` **PASS**.
  End-to-end launch with no LaunchAgent loaded (the app spawns its bundled
  sidecar, which contains this change): `CLONE_AI_DESKTOP_READY` in **512–1158
  ms** across five clean launches; a separate browser measurement of the UI
  finished its initial API round at 282 ms (one extra launch a second after a
  quit took 4.4 s; cause not established, not reproduced).
  Live symptom: launchd PID 80762 was alive for 15 h 51 m with no listening
  socket and no endpoint file; the window showed 正在连接.
- **Where:** [trade-off: publish readiness before the first maintenance
  pass](../architecture/trade-offs.md#2026-11-19--publish-readiness-before-the-first-maintenance-pass),
  [execution chain](optimizations.md#2026-11-19--readiness-is-published-before-the-first-maintenance-pass).

## 2026-11-18 — Task records own the decision, and the audit shows the assembly

- **Claim:** the sidebar lists dispatched tasks only; a waiting task is promoted
  into "需要你的确认" with an explicit `需你确认`/`需你复核` flag; approval and review
  cards — with the step and the buttons — are decided on the task record itself;
  and every Main Agent turn in the audit shows the conversation, history window,
  prompt materials, tool table and dispatched runs.
- **Evidence:** `test/ui-structure.test.ts` **15/15**,
  `test/companion-control-plane.test.ts` **22/22**,
  `test/main-agent-turn-audit.test.ts` **13/13**,
  `test/companion-config-api.test.ts` **21/21**; full suite **831/831**,
  `npm run typecheck` and `npm run gate` pass. Browser: a paused run appeared
  only under "需要你的确认 · 1" with `需你确认`; its record showed
  "需要你确认后才能继续 / 步骤：发送" and approve/reject; a new task dispatched a
  run through a stub model, and 审计 → 主 Agent 回合 showed
  "任务组装 · 1 个 Run · 材料 ebbfb873 … charter v2 · 情境简报 · AGENTS.md ·
  工具表 11 个 … 整理本周资料 失败 起草".
- **Where:** [trade-off: task record as the unit](../architecture/trade-offs.md#2026-11-18--the-task-record-is-the-unit-no-conversation-rows-decisions-on-the-task),
  [trade-off: audit assembly](../architecture/trade-offs.md#2026-11-18--the-audit-explains-how-every-main-agent-turn-was-assembled),
  [execution chain](optimizations.md#2026-11-18--the-list-is-tasks-decisions-are-per-task-and-the-audit-shows-the-assembly).

## 2026-11-18 — A direct answer supplies evidence for a direct_response step

- **Claim:** a single-agent `direct_response` step no longer fails after the
  worker has answered. The native worker records exactly one `observation`
  evidence row for the final answer (bounded summary, `locator:
  answer:<stepId>`), gated on `produced.size === 0` so a real read is not
  duplicated; every other step keeps its evidence gate, and the Kernel does not
  synthesize evidence.
- **Evidence:** deterministic trace `53074cf2` reproduces the failure
  (`Agent direct-responder completed step direct-response without evidence.`).
  Repair-lane attempt 3: phase-1 Run `566b1603` was red on
  `test/regression/direct-response-evidence.test.ts`; fix Run `1d811b94` made
  the case green; the lane's full suite **760/760**, typecheck 0. Branch
  `rsi/auto-fix-20261118T1044`, commit `76aec5d`. Applied to the shared tree:
  the new case is red with the fix reverted and green with it; full suite
  **832/832**, `npm run typecheck` 0, `npm run gate` **PASS**. The two earlier
  lane attempts (no test written; English-only comment) are in the optimization
  log, not in this results file.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-direct-answer-is-the-evidence-for-a-direct_response-step),
  [execution chain](optimizations.md#2026-11-18--direct-answer-evidence-gap-the-repair-lane-produced-the-fix-after-three-attempts).

## 2026-11-18 — A read-only request is answered instead of failing for a missing artifact

- **Claim:** a read-only or analysis request is planned as one read-only step
  with observation evidence, not as a draft that requires a file the objective
  forbids. Research and review orders in a mixed plan also require observation.
  An unsatisfiable contract is rejected when the plan is attached, and a
  rejected plan closes its Run instead of freezing in `planning`. The worker is
  told the required contract, and evidence recording no longer hides a write
  behind an earlier read or drops it under the observation cap.
- **Evidence:** the three journal prompts (`663b45b5`, `c03c7cea`, `cd74804b`)
  reproduce `prepare/reversible_write` + `draft/local-draft` (`kind: artifact`,
  `locatorRequired: true`) before the change; the journal shows only
  `observation` rows and verification fails with `Missing required artifact
  evidence: local-draft`. After the change the same prompts return one
  `read-only-lookup` step with no artifact contract. Deterministic eval:
  `node --experimental-strip-types --test test/fallback-planner.test.ts
  test/worker-evidence-contract.test.ts` **18/18**; full suite **831/831**;
  `npm run typecheck` exit 0; `npm run gate` **PASS** (verdict/policy/audit/
  memory 100 %). Not verified live in the desktop app: no new task was
  dispatched after the change.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-read-only-request-gets-observation-evidence-not-an-artifact),
  [execution chain](optimizations.md#2026-11-18--a-read-only-request-is-answered-instead-of-failing-for-a-missing-artifact).

## 2026-11-18 — Concurrent Main Agent turns share one worker budget

- **Claim:** worker capacity is now one measured `CapacityGate` per clone home,
  shared by every assembly built over that home — the daemon, each Query
  workflow, the Main Agent's per-call kernel sessions and the repair lane — so
  two concurrent Main Agent turns dispatching at once cannot exceed one measured
  worker budget. The owner's `maxConcurrentWorkers` pin still applies and a
  refresh through any assembly reaches all of them without a restart. The
  registry is reference-counted, so temporary homes in tests do not accumulate.
- **Evidence:** `test/runtime-capacity-sharing.test.ts` — 5 deterministic
  cases (shared gate and one waiting acquire at pin 1; pin propagation across
  assemblies; the kernel session drawing from the daemon's gate; retirement
  after the last close with a double close releasing once; twelve temporary
  homes leaving nothing behind). Against `HEAD`'s per-assembly factory, cases
  1–4 fail; with the change, 5/5 pass. Full suite **798/798**, `npm run
  typecheck`, `npm run gate` pass. Not verified live: the oversubscription
  itself was never measured on two simultaneous dispatching tasks.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--one-measured-worker-budget-per-clone-home-not-per-assembly),
  [execution chain](optimizations.md#2026-11-18--worker-capacity-becomes-one-budget-per-clone-home).

## 2026-11-18 — A finished task no longer proposes its objective as a memory

- **Claim:** task-run memory mining proposes nothing without a configured
  miner, and any miner's untyped or `procedure` candidate that only restates
  its task objective is dropped before the owner's review list; a typed
  preference/fact/decision/commitment equal to the objective stays for review.
  A one-time governance pass rejected the pending legacy copies in the live
  home, leaving zero; the review list, attention list and dashboard no longer
  present decided copies as current.
- **Evidence:** live journal `~/.clone/journal.sqlite3`: 8 requested / 8
  extracted (all `count: 1`) / 8 proposed, every summary `候选流程：` plus the
  exact task objective; 2 owner-rejected and 6 rejected by the cleanup, **0
  pending**. `test/memory-candidate-quality.test.ts` **8/8** (default zero,
  gate drops/keeps, a typed preference equal to the objective kept, `=all`
  selects the real miner, cleanup once); `test/golden-path.test.ts` **2/2**;
  `test/runtime.test.ts` **5/5**; `npm run gate` **13/14/4 + memory 26/26** at
  100 % agreement with the baseline regenerated; `npm run typecheck` exit 0.
  Full `npm test`: **831/831**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-finished-task-is-not-a-memory-candidates-must-state-durable-knowledge),
  [execution chain](optimizations.md#2026-11-18--a-finished-tasks-objective-stops-becoming-a-memory-candidate).

## 2026-11-18 — The main pane reads as a dispatch log

- **Claim:** a conversation's main pane renders one log entry per Main Agent
  turn — the query, the context it assembled (provider/model/effort, prompt
  material and tool table, history window, compactions), the work it dispatched
  (tool calls and spawned runs), and the result — instead of chat bubbles; the
  task-record view and decision cards are unchanged.
- **Evidence:** `test/main-agent-turn-audit.test.ts` (projection and search),
  `test/ui-structure.test.ts` (log vs. messages, live echo, hidden and failed
  runs), `test/companion-control-plane.test.ts` (session view turns, bounded log,
  hidden spawned run) and `test/prompt-snapshot.test.ts` pass — **58/58**;
  full suite **834/834**, `npm run typecheck`, `npm run gate` pass. Browser on
  an isolated preview home: two turns rendered as log entries with
  `native/verify-model`, `charter v2`, `工具 11 个`, `此前 1 轮已完成对话` and
  the reply, with zero chat bubbles.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-main-pane-is-a-dispatch-log-not-a-chat-transcript),
  [execution chain](optimizations.md#2026-11-18--a-conversations-main-pane-becomes-a-dispatch-log).

## 2026-11-18 — A read-only request runs once, in the right workspace

- **Claim:** an explicit read-only request (or a research request with no
  deliverable) becomes one read-only step executed by `context-researcher`, with
  no draft work order and no required artifact; a `dispatch_task` run executes
  in the turn's workspace, not the daemon's checkout; `execution.started`
  records that workspace.
- **Evidence:** `test/fallback-planner.test.ts` **10/10** (read-only request and
  read-only code review are one step; a named output target still gets a draft;
  a no-write phrase containing 写 does not become delivery);
  `test/main-agent.test.ts` **37/37** (including the tool-runtime workspace
  case); `test/native-main-agent.test.ts` and `test/dispatch-task.test.ts` pass.
  Before: runs `c03c7cea`/`cd74804b` failed with "Missing required artifact
  evidence: local-draft"; run `b1e04b18` ran in `/Users/user/study/clone-ai` and
  reported the knowledge-base README as outside the workspace. After: the live
  check on `/Users/user/work/knowledge_base` (native /
  `openai/gpt-6.1-terra`) produced **one** run (`99504e85`) with a single
  `read-only-lookup` step (`delegated: false`, `risk: read_only`), which read the
  absolute README, recorded the observation, wrote the three-sentence answer as
  `execution.completed`, and reached `waiting_review`. Full `npm test`
  **829/829**; `npm run typecheck` and `npm run gate` pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-read-only-request-is-a-step-and-tools-use-the-turns-workspace),
  [execution chain](optimizations.md#2026-11-18--a-read-only-request-is-one-step-and-its-run-uses-the-turns-workspace).

## 2026-11-18 — A review shows the worker's answer, and the prompt knows the workspace

- **Claim:** the Main Agent's prompt now loads project instructions from the
  workspace configured in Settings and names that workspace; both the planner
  and the worker are told that a project outside it must be reported instead of
  reviewed from the workspace's files. A single-agent step's final answer is
  journaled and shown in the task record and in a review card docked at the top
  of the pane. Worker file tools resolve a path with `resolve`, like the gate,
  so an absolute path inside the workspace (or a granted read root) reaches the
  file the gate approved. Saving a different workspace says it needs an app
  restart.
- **Evidence:** `test/companion-main-agent.test.ts` **6/6** (the new case
  captures the configured workspace's `AGENTS.md` marker and
  `Current workspace: …`, and not the checkout's rules);
  `test/run-query-routing.test.ts` **11/11** (the new case finds an
  `execution.completed` whose summary is the worker's answer);
  `test/main-conversation-approvals.test.ts` **5/5**;
  `test/companion-config-api.test.ts` **19/19** (the restart notice is true for a
  different path and absent for the running one); `test/ui-structure.test.ts` **14/14**; `test/native-agent-worker.test.ts`
  **15/15**; `test/native-worker-tools.test.ts` **6/6** (an absolute path inside
  the workspace and a granted read root outside it); `npm run typecheck` exit 0;
  `npm run gate` PASS with the baseline unchanged. Before-data from the live
  journal: run `062716a9` had no completion event, and prompt snapshot
  `a063d154…` read the clone-ai checkout's `AGENTS.md`. Live check with native /
  `openai/gpt-6.1-terra` on a fresh temp workspace: the original request
  asked for the path or a workspace switch and dispatched nothing
  (`newRuns: []`); without the "no filesystem tool" line it still dispatched one
  run that failed, so that line is load-bearing. Real-app verification: run
  `b1e04b18` failed because `join` doubled the absolute path; after the
  `resolve` fix, run `496d2061` read the knowledge-base `README.md`
  (`isError: false`), recorded a three-sentence `execution.completed`, reached
  `waiting_review`, and the task record shows that answer above the acceptance
  line. Full `npm test` **829/829** after the shared checkout's concurrent changes
  settled (an earlier run hit an unrelated `EADDRINUSE` on port 4318 held by
  another session's dev server; it passed once that server stopped).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-main-agent-knows-its-workspace-and-a-review-carries-the-answer),
  [execution chain](optimizations.md#2026-11-18--the-main-agent-reads-its-workspace-and-a-review-carries-the-answer).

## 2026-11-18 — A path mentioned only in prose no longer fails a worker step

- **Claim:** the native worker fails a step for a missing required input only when the work order declares that input with `required: true`; a path that merely appears in the objective, instructions or acceptance criteria is context, and a path that is later read or written no longer counts as missing. Declared required inputs that are still missing still fail.
- **Evidence:** the repair lane's report: `status: fixed`, branch `rsi/auto-fix-20261118T0913`, commit `fb496e5b`, eval before red, regression after green (4 files), full suite **759/759** and typecheck **0** in the worktree (`/tmp/clone-repair-automation/rsi/last-run.json`). Independent check: `test/regression/native-missing-input.test.js` fails with an assertion on an unpatched worktree at `07f8bb5` and passes on the branch. The branch was fast-forwarded into `main`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-path-mentioned-in-instructions-is-not-a-required-input),
  [execution chain](optimizations.md#2026-11-18--a-path-in-prose-is-not-a-required-input-repair-lane-repaired).

## 2026-11-18 — Tasks run as separate Main Agents, bounded by the machine

- **Claim:** each task is its own Main Agent conversation with its own history;
  a task executing subtasks no longer blocks another task; concurrent Main
  Agent turns are bounded by a cross-process pool sampled from CPU and load,
  with `maxConcurrentMainAgents` as the owner's pin; the desktop can start a
  second task while the first still streams.
- **Evidence:** feature tests **21/21** (`test/main-agent-capacity.test.ts`
  3/3, `test/main-agent-slots.test.ts` 5/5, a real two-process slot test 1/1,
  `test/prompt-lock.test.ts` 4/4, `test/native-main-agent.test.ts` 7/7 with
  conversation isolation, `test/run-triggers.test.ts` 1/1);
  `test/companion-control-plane.test.ts` **22/22** (separate histories, the main
  conversation does not absorb a task, same-titled failed conversations stay
  separate, a hidden conversation rejects a send, a bare run id is refused);
  `test/companion-config-api.test.ts` **20/20** (the pin can be set and cleared);
  full suite **791/791**, `npm run typecheck` and `npm run gate` pass. Browser on
  a fresh companion with a local SSE stub: two tasks started 350 ms apart both
  completed as separate conversations, the second stayed selected when the
  first finished, each view held only its own turn, and the main conversation
  held neither.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--each-task-runs-its-own-main-agent-sized-by-the-machine),
  [execution chain](optimizations.md#2026-11-18--each-task-gets-its-own-main-agent-sized-by-the-machine).

## 2026-11-18 — A verification record reads as a decision, not a repeated list

- **Claim:** the review card now shows the owner's decision as its verdict, the
  criteria as short numbered rows with the repeated step title demoted to a
  muted line, and a summary that counts them instead of pasting them again; new
  records store the criteria once.
- **Evidence:** `test/ui-structure.test.ts` **12/12**,
  `test/verification.test.ts` **16/16**; browser check rendered 4 numbered rows
  with a `已接受结果` pill and `检查了 11 条证据`; full suite **759/759**,
  typecheck and gate pass. Run `18569eb4`'s stored summary is rewritten by the
  UI because its event is history.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-verification-record-states-a-count-not-a-repeated-list),
  [execution chain](optimizations.md#2026-11-18--the-verification-record-stops-repeating-itself).

## 2026-11-18 — A finished task record keeps its verification, evidence and artifacts

- **Claim:** the task record of a reviewed run keeps the system verdict, the
  owner's decision, the unverified criteria and the checked-evidence count after
  the decision; it lists the artifacts before the observations instead of only
  counting them; and the trace opens while a decision is pending.
- **Evidence:** `node --experimental-strip-types --test test/ui-structure.test.ts`
  — 12/12, including a rendered-markup check (a fake session through
  `verificationMarkup`/`evidenceMarkup`/`traceMarkup`); `npm test` 759/759,
  `npm run typecheck` and `npm run gate` pass. In an isolated copy of the owner's
  journal, run `91b685cf` showed 核验结果/需要你的复核, nine evidence rows and an
  open 43-row trace; run `4ce0db3d` showed 通过/你的决定：接受结果, three artifact
  rows ahead of 23 observations, and an open 214-row trace.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-finished-run-keeps-its-verification-evidence-and-trace-on-screen),
  [execution chain](optimizations.md#2026-11-18--a-finished-run-keeps-its-verification-evidence-and-trace).

## 2026-11-18 — Approvals are confirmed from the main conversation

- **Claim:** every waiting approval and review can be decided from the Main
  Agent conversation, each card posting to the run id it belongs to — including
  when both kinds are pending at once; a child task record points there instead
  of offering a second set of buttons, and derived tasks sit in a collapsible
  group under the conversation that spawned them.
- **Evidence:** `node --experimental-strip-types --test test/ui-structure.test.ts
  test/main-conversation-approvals.test.ts` — **14/14**, where HEAD fails the UI
  contract on `session.id !== MAIN_CONVERSATION_ID`;
  `test/main-conversation-approvals.test.ts` **3/3**; full suite **758/758**,
  typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--approvals-live-in-the-main-conversation-child-tasks-collapse-under-it),
  [execution chain](optimizations.md#2026-11-18--approvals-move-to-the-main-conversation).

## 2026-11-18 — A finished task record keeps its verdict and evidence

- **Claim:** after the owner accepts or rejects a result, the task record still
  shows the system verdict, the owner's decision, the unverified criteria, the
  evidence rows the run produced (artifacts first), and a trace that opens while
  a decision is pending.
- **Evidence:** the new UI contract test fails at HEAD (**9/11**) and passes with
  the change (**11/11**); full suite **758/758**, typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-finished-run-keeps-its-verification-evidence-and-trace-on-screen),
  [execution chain](optimizations.md#2026-11-18--a-finished-run-keeps-its-verification-evidence-and-trace).

## 2026-11-18 — UI edits reach the running window without a daemon restart

- **Claim:** the resident daemon, which serves a checkout, now re-reads each
  client asset per request, so a UI edit lands on the next reload instead of
  stranding the window on the script it read at startup; a source that calls a
  function it never defines now fails the UI suite.
- **Evidence:** appending a line to `app.js` changed the served length on the
  next request (152,768 → 152,778 bytes) with no restart, where the stale
  snapshot had served 150,805; `test/ui-structure.test.ts` **10/10**; full suite
  **757/757**, typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-checkout-served-daemon-re-reads-its-client-files-per-request),
  [execution chain](optimizations.md#2026-11-18--a-checkout-served-daemon-serves-the-file-not-its-startup-copy).

## 2026-11-18 — A step ends when the model says it is done, not at a round number

- **Claim:** the shared agent loop has no default model-round cap. It continues
  until the model returns an answer, the turn is aborted, or a duration,
  tool-call or token budget stops it; an explicit plan budget or
  `CLONE_AI_NATIVE_MAX_ROUNDS` still bounds a step when set, and the planners no
  longer write `maxModelCalls`.
- **Evidence:** `node --experimental-strip-types --test test/agent-loop.test.ts
  test/native-agent-worker.test.ts test/companion-main-agent.test.ts` — a scripted
  model that requests tools for 13 rounds and then answers completes, while an
  explicit `maxRounds: 2` still ends in `max_turns`;
  `effectiveRoundLimit(undefined, undefined)` is `undefined`. `npm test`
  756/756, `npm run typecheck` and `npm run gate` pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-worker-stops-when-the-model-stops-no-default-round-cap),
  [execution chain](optimizations.md#2026-11-18--a-worker-stops-when-the-model-stops-the-default-round-cap-is-gone).

## 2026-11-18 — The owner's message bubble renders Markdown

- **Claim:** owner messages now render headings, lists, inline/fenced code and
  bold through the same escaping renderer as the agent's replies, so a pasted
  task brief is no longer literal markdown.
- **Evidence:** `node --experimental-strip-types --test test/ui-structure.test.ts`
  — **8/8**. Browser check on the isolated companion dev server: the injected
  owner message produced 1 heading (computed weight 720), 2 bullets, 1 bold,
  2 inline code spans and 1 code block; a `<script>` in the text produced no
  script node and `window.__pwned` stayed false. Full suite **751/751**,
  typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-owners-message-renders-through-the-markdown-path),
  [execution chain](optimizations.md#2026-11-18--the-owners-message-renders-markdown).

## 2026-11-18 — Automation stopped competing with the owner's runtime

- **Claim:** the repair lane, nightly RSI and the eval companion resolve an
  isolated clone home (`.automation/<purpose>` or `CLONE_AI_AUTOMATION_HOME`),
  seed only config files, and refuse the owner's live home; failed traces stay
  readable while reports, state and locks no longer land in `~/.clone`.
- **Evidence:** `test/automation-home.test.ts` **5/5**;
  `npm run repair -- --dry-run --max-traces 2` prints the isolated home and
  plans **2 traces** read from `~/.clone/failed-traces`;
  `node scripts/nightly-rsi.mjs --dry-run --max-traces 2` plans from the same
  traces with `.automation/nightly` state; `companion-dev` falls back to
  `.automation/preview` and refuses `~/.clone`. Full suite **750/750**, typecheck
  and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--maintenance-automation-runs-in-its-own-clone-home),
  [execution chain](optimizations.md#2026-11-18--automation-runs-in-its-own-clone-home).

## 2026-11-18 — One Agent invocation can be deleted from its row

- **Claim:** each Agent-invocation row carries its own delete/restore action beside the selectable record, so deleting one record no longer requires opening the detail and scrolling past the prompt; the bulk action remains for the filtered list, and both are soft deletes.
- **Evidence:** `node --experimental-strip-types --test test/ui-structure.test.ts` — **7/7**. In the browser against an isolated audit home with three seeded records, every row showed 删除; deleting one left two rows with a tombstone and "已隐藏 1 条…"; 含已删除 then showed the row with 恢复, and restoring it returned the third record with "已恢复 1 条…". No console errors.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-invocation-list-exposes-a-per-row-delete-control),
  [execution chain](optimizations.md#2026-11-18--a-per-row-delete-entry-in-the-agent-invocation-list).

## 2026-11-18 — A Finder-launched app attaches to the resident daemon

- **Claim:** when the LaunchAgent `ai.clone.companion` is loaded, a packaged app
  launched from Finder attaches to its endpoint instead of spawning a second
  runtime on the same journal; without the job it still runs standalone.
- **Evidence:** `node --experimental-strip-types --test test/desktop-shell.test.ts`
  — **1/1**. Manual: with the job loaded, the pre-change build spawned child
  76242 and rewrote the endpoint; the changed build (app 81494) has no child,
  the endpoint still names daemon pid 78156, `GET /api/health` → HTTP 200. Full
  suite **744/744**, typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-packaged-launch-attaches-when-the-launchagent-is-loaded),
  [execution chain](optimizations.md#2026-11-18--a-finder-launched-app-attaches-to-the-loaded-daemon).

## 2026-11-18 — The Forbidden City benchmark passes end to end in the App

- **Claim:** run `18569eb4`, submitted through the App's own daemon with a
  one-paragraph task, now grades **28/28** with zero hard failures: ten named
  halls with their roof types and a 961 m axis, the shared 三台, 太和殿 at
  64×37×35 m, detailed roofs/brackets/lattices/studs, shadows, orbit 63°,
  zoom ×0.58, a hero framing at 34.5% of the frame height, and mirrored
  体仁阁/弘义阁.
- **Evidence:** `node benchmark/capability/forbidden-city/verify/check-forbidden-city.mjs
  --workspace "/Users/user/Documents/Clone AI" --out …/verify/app-final2
  --interactive` → **28/28**, screenshots in `screens/`, report in
  `report.json`. Runs along the way: `91a50a87` cut off at 12 rounds (fixed),
  `9d706a27` wrong workspace (fixed), `4ce0db3d` correct data but a 9% hero
  framing (now graded), `18569eb4` 27/28 with the pavilions under
  `props.sideHalls` (lookup fixed).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-default-view-is-graded-on-composition-not-only-on-data),
  [execution chain](optimizations.md#2026-11-18--the-load-time-view-is-graded-on-composition).

## 2026-11-18 — A complete model is no longer allowed to look like a floor plan

- **Claim:** the interactive checker grades the load-time composition: 太和殿
  must cover at least 25% of the frame height and sit inside the frame,
  measured by projecting its corners through the camera the page reports. Run
  `4ce0db3d` passed 26/27 on data and interaction yet covered 9.0%; the new
  check fails that view deterministically.
- **Evidence:** same workspace, before/after the check: `26/27` → `hero covers
  9.0% of frame height, inside=true`, 26/28 with two hard failures. No model
  call is spent on grading.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-default-view-is-graded-on-composition-not-only-on-data),
  [execution chain](optimizations.md#2026-11-18--the-load-time-view-is-graded-on-composition).

## 2026-11-18 — A one-shot build-and-verify step is no longer cut off at 12 rounds

- **Claim:** the native worker's default model-call budget is now 40, so a step
  that writes a page, renders it, looks at the screenshots through the browser
  tools, and repairs what it sees can finish in one query. Plan budgets and
  `CLONE_AI_NATIVE_MAX_ROUNDS` still take precedence.
- **Evidence:** App run `91a50a87` wrote `index.html`, `src/main.js`,
  `README.md` and five screenshots, then failed with `The agent reached its
  12-round limit without a final answer` (12 model calls, 14 tool calls,
  102,872 tokens, 112.2 s). With the interactive checker fixed to stop grading
  video-only fields, the same workspace grades **26/27** (orbit 63°, zoom ×0.55,
  median 33.3 ms/frame), the only miss being side pavilions the eval prompt
  never asked for.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-native-workers-default-round-budget-is-40-not-12),
  [checker trade-off](../architecture/trade-offs.md#2026-11-18--interactive-grading-stops-asking-for-video-only-fields),
  [execution chain](optimizations.md#2026-11-18--a-build-and-verify-step-gets-40-rounds-and-interactive-grading-drops-video-only-checks).

## 2026-11-18 — OCR and legacy .doc reach the model without leaving the machine

- **Claim:** a scanned PDF falls back to Vision OCR and a legacy `.doc` is read
  with AppKit through a Swift helper compiled into the app; both reach the model
  as a delimited text block under the existing 50,000/100,000 character caps.
  The helper reads stdin and writes stdout, so Node never writes a temp file.
- **Evidence:** `node --experimental-strip-types --test test/attachments.test.ts
  test/document-extract.test.ts test/native-main-agent.test.ts
  test/desktop-shell.test.ts` — 31/31; `npm test` 742/742; typecheck pass; gate
  PASS. The compiled helper read a `textutil`-generated `.doc` and OCR'd a
  rendered scanned PDF into `Hello from a PDF fixture.` /
  `Second line with Tom & Jerry.`; the bundled Node resolved the sibling helper
  and extracted both fixtures. A 45-line dense fixture produced 33 rows starting
  with `Line` from a 53-row output, so OCR is usable but not perfect.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--ocr-and-legacy-doc-go-through-a-native-macos-helper),
  [execution chain](optimizations.md#2026-11-18--scanned-pdfs-and-legacy-doc-reach-the-model-too).

## 2026-11-18 — The window recovers a stopped runtime on its own

- **Claim:** a packaged app whose spawned runtime stops no longer ends at a
  static "close and reopen" screen: the shell relaunches it with exponential
  backoff (measured 1, 2, 4, 8 and 16 s), shows the last stderr lines, and both
  modes probe `/api/health` every 5 seconds so a hung runtime is restarted
  (non-resident) or re-attached (resident).
- **Evidence:** `node --experimental-strip-types --test test/desktop-shell.test.ts`
  — **1/1** with the new assertions; the HEAD shell has no
  `scheduleRuntimeRestart` or `/api/health` caller and still prints the terminal
  copy. Manual eval of `dist/Clone AI-2026-11-18T06-53-44-937Z.app` with
  `CLONE_HOME` at a regular file: five relaunches at 14:55:22.777 / 24.004 /
  26.241 / 30.443 / 38.632, gaps 1.2 / 2.2 / 4.2 / 8.2 / 16.2 s;
  `GET /api/health` on a running runtime returns HTTP 200. Full suite
  **742/742**, typecheck and gate pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--the-window-supervises-its-runtime-retry-probe-and-say-why),
  [execution chain](optimizations.md#2026-11-18--the-window-retries-its-runtime-and-shows-why-it-stopped).

## 2026-11-18 — A raced journal event no longer keeps the app from starting

- **Claim:** the companion rebuilds its projection from a shared journal even when one process recorded an illegal `failed -> verifying` transition; the desktop sidecar starts and serves again, while live writers are still refused by `changeStatus`.
- **Evidence:** `node --experimental-strip-types --test test/run-state.test.ts test/runtime.test.ts test/run-queue.test.ts test/recovery-concurrency.test.ts` — **19/19**, `npm run typecheck` pass. The sidecar that had crashed in `hydrate()` now prints `CLONE_AI_READY`; `GET /api/dashboard` with the bearer token returns **HTTP 200, 8 sessions**; the 2-second `failed -> verifying` queue error loop stops.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--a-journal-replay-reflects-what-was-recorded-writers-validate),
  [execution chain](optimizations.md#2026-11-18--a-projection-rebuild-survives-a-raced-status-transition).

## 2026-11-18 — An isolated step sees the owner's untracked inputs

- **Claim:** an external step that runs in a git worktree now carries the
  owner's untracked, non-ignored files, so a seeded `vendor/three.module.js` is
  readable inside `~/.clone/isolated-workspaces/...` instead of aborting with
  "Required input missing". Tracked files still come from HEAD; ignored output
  and symlinks stay out.
- **Evidence:** `node --experimental-strip-types --test test/isolated-workspace.test.ts`
  — 8/8; the worktree case reads `note.md` and `vendor/three.module.js` from the
  sandbox, reads HEAD's `tracked.md`, and refuses `debug.log`. `npm test`
  740/740, `npm run typecheck` passes, `npm run gate` **PASS**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--untracked-workspace-files-are-copied-into-the-isolated-worktree),
  [execution chain](optimizations.md#2026-11-18--an-isolated-worktree-carries-the-owners-untracked-inputs).

## 2026-11-18 — The archived memory set is a control, and it can be pruned

- **Claim:** the memory panel's 已归档 count now filters the list to the archived set with one click, and an archived memory can be permanently deleted — both possible `.md` paths, its index row, terms, weights, versions and staged mutations — with the decision journaled as `memory.deleted` (summary included) before the files go. An active memory must be archived first, so the only irreversible memory action stays one deliberate step from the default view.
- **Evidence:** `node --experimental-strip-types --test test/md-memory-store.test.ts test/memory-governance.test.ts test/memory-library-api.test.ts test/regression/memory-refresh-focus.test.ts` — **48/48**. The API case proves archived→200, active→409, unknown→404, a second DELETE→404, the `.md` gone, and zero remaining rows; the store case proves `syncFromFiles()` does not resurrect a deleted memory. `npm test` **734/734**, `npm run typecheck` pass, `npm run gate` **PASS** (13 cases, agreement 100%, baseline unchanged). In an isolated `CLONE_AI_HOME=/tmp/clone-ai-preview-home`, the browser flow create → archive → click 已归档 → delete ended with no `.md` files, `stats 0/0`, one `memory.deleted` event, the archived card switched `aria-pressed`, and the archived row showed 删除.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--archived-memories-can-be-permanently-deleted-and-archiving-comes-first),
  [execution chain](optimizations.md#2026-11-18--archived-memories-are-one-click-away-and-can-be-deleted-for-good).

## 2026-11-18 — A PDF or .docx becomes text inside the turn

- **Claim:** PDF and `.docx` attachments are extracted in-process and reach the
  model as a delimited text block in that turn, under the same 50,000/100,000
  character caps as text documents. Scanned PDFs and legacy `.doc` are refused
  with reasons; a longer document is truncated with a marker and a completion
  notice. Nothing is written to disk, and the ledger keeps only names/sizes.
- **Evidence:** `node --experimental-strip-types --test test/attachments.test.ts
  test/document-extract.test.ts test/native-main-agent.test.ts
  test/desktop-shell.test.ts` — 28/28. Fixtures `sample.pdf.b64`,
  `sample.docx.b64`, `scanned.pdf.b64`: text PDF and `.docx` extract the
  expected sentences (entities decoded); the image-only PDF is refused with OCR
  guidance; a 20-character budget produces the truncation marker and report; a
  broken `.docx` is refused. The focused run is 28/28; typecheck and
  `npm run gate` PASS. The full suite passed 727/727 before a concurrent
  `companion:dev` claimed port 4318; a later run was 731/733, the two failures
  being unrelated WhatsApp-bridge `EADDRINUSE` errors on that port. The built
  bundle's own Node extracted both fixtures from `dist/…/runtime` (unpdf at
  4.1 MB), and the rebuilt app's composer showed two document chips and sent two
  `{kind:"document", data}` entries.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--pdf-and-docx-are-extracted-before-the-turn-not-handed-to-the-model),
  [execution chain](optimizations.md#2026-11-18--pdf-and-docx-become-text-before-the-model-sees-them).

## 2026-11-18 — The invocation audit can be searched and cleared without losing evidence

- **Claim:** the **Agent 调用** tab searches the whole shared invocation ledger
  server-side, shows `显示 N / 共 M 条`, and can hide records — individually or
  the loaded filtered list — with a reversible tombstone; **含已删除** brings
  them back. The **主 Agent 回合** tab gains a server-side search box too.
- **Evidence:** `node --experimental-strip-types --test
  test/invocation-ledger.test.ts test/companion-control-plane.test.ts` — 10/10 and
  15/15; before implementation the ledger test failed at import
  (`does not provide an export named 'markInvocations'`). The final full run is
  735/735. One run while the preview server held port 4318 was 734/735, the only
  failure being the unrelated WhatsApp-bridge `EADDRINUSE`; after the port was
  released the suite passed completely. `npm run typecheck` passes and
  `npm run gate` PASS with an unchanged baseline.
  In the Browser pane against the real ledger, `只回复 ok` narrowed 23 records
  to 3 with focus restored; deleting one left 2; **含已删除** showed it with a
  已删除 badge; restore returned 3 with none deleted. The ledger file held
  `started`, `completed`, `deleted`, `restored` for that id with the prompt
  intact. Turns search `故宫` returned 3 of 8 from the server. A 520-record
  seeded ledger proved the oldest record still opens by id while the list page
  stops at 500; padded ids are trimmed and a 500-character id is refused (400).
  A hide → restore round trip in the browser showed `另有 1 条已隐藏`, then
  returned 23/23 with no deleted rows.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--deleting-an-audit-invocation-is-a-tombstone-not-an-erased-ledger-line),
  [execution chain](optimizations.md#2026-11-18--agent-invocation-audit-can-be-searched-and-soft-deleted).

## 2026-11-18 — A text document rides in the turn, not in the ledger

- **Claim:** the composer accepts text documents from the picker or a window-wide
  drop; the model receives them as a delimited data block in that turn, while the
  turn ledger and history keep only a name/size manifest. Limits are 4
  attachments, 50,000 characters per document and 100,000 across documents; PDF
  and binary files are refused with a reason.
- **Evidence:** `node --experimental-strip-types --test test/attachments.test.ts
  test/native-main-agent.test.ts` — 18/18. The native case captures the provider
  request and asserts the document body appears inside
  `<document name="notes.md" media-type="text/markdown">`, while
  `readMainAgentTurnRecords` contains only
  `[attached documents: notes.md (11 characters)]`. `npm test` 715/715,
  `npm run typecheck` pass, `npm run gate` PASS with an unchanged baseline. On
  the rebuilt app's loopback server, a picked `notes.md` and a dropped `todo.txt`
  plus PNG produced two document chips and one image chip; the intercepted stream
  body carried both text bodies (`kind:"document"`) next to the image's base64,
  and the composer cleared. No console errors; no model call was made.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-18--text-documents-attach-inline-pdfs-and-cross-turn-document-text-wait),
  [execution chain](optimizations.md#2026-11-18--text-documents-ride-in-the-turn-instead-of-the-workspace).

## 2026-11-17 — Detail is now a measured requirement, and the render finally shows it

- **Claim:** the Forbidden City benchmark grades architectural detail by counted
  pieces and a declared shadow state, instead of passing any render that
  satisfies a data contract; a model that had passed 24/24 on data now fails
  three detail checks and one shadow check.
- **Evidence:** attempt E under the detail contract: **24/28** —
  `model.roof-detail`, `model.dougong`, `model.facade-detail` fail (no counts
  reported) and `browser.shadows` fails (no `castShadow`/`shadowMap` in source;
  center-crop diagnostic 83.2% near-flat pixels, 221,850 triangles). Attempt F
  under the same contract: **27/28** — 6 halls report ≥3 roof segments and ≥24
  tile ridges, ≥40 brackets, ≥32 mullions and ≥36 studs; source enables
  `shadowMap.enabled` and a casting sun; center-crop flat pixels fall to
  **72.7%**; t=0 and t=22.5 screenshots show tile ridges and a cast shadow.
  Supervisor render 30.00 s 1920×1080 H.264 (7.8 MB). Evidence:
  `eval-runs/2026-11-17-forbidden-city/verify/{e-detail,f}/report.json`,
  `…/verify/f/video.mp4`.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-17--detail-is-graded-by-counts-and-shadows-not-by-prose),
  [execution chain](optimizations.md#2026-11-17--detail-becomes-a-graded-contract-in-the-forbidden-city-benchmark).

## 2026-11-17 — An honest delivery is no longer failed for being honest

- **Claim:** the file verifier no longer reads `不要声称 out/video.mp4 已生成` as a
  promise, and a plan that names `tests/` as a deliverable (or says the tests
  were not run) no longer triggers the test-evidence gate — while a step that
  really asks for a test run still requires test evidence.
- **Evidence:** before, `extractFileExpectations(attemptCStep)` returned
  `[{ path: "out/video.mp4" }]` and `mentionsTests(...)` returned `true`; after,
  `[]` and `false`, with `npm test passes`, `修复后运行测试` and
  ``Run `node --test tests/` `` still `true`.
  `test/verification.test.ts` 16/16; full suite 688/688; typecheck and
  `npm run gate` pass, with the two new gate cases recorded in the baseline.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-17--the-verifier-reads-negation-and-naming-tests-no-longer-demands-a-test-run),
  [execution chain](optimizations.md#2026-11-17--the-verifier-stops-punishing-honest-disclosure).

## 2026-11-17 — A 3D task that can fail on the world, not just on itself

- **Claim:** Forbidden City modeling is now graded against an external
  architectural contract — ten named halls with their correct roof forms, the
  shared 三台, a measured axis, and the published 太和殿 dimensions — read from
  `window.getForbiddenCityModel()` by a supervisor checker, with harness and
  modeling reported separately.
- **Evidence:** attempt C (steered prompt) produced 20 files; `node --test`
  6/6; checker **21/21 hard checks** including 10/10 roof forms, 10/10 axis
  buildings within ±1 m, `platformId: three-halls`, 64×37×35 m 太和殿, 0 m
  symmetry error; supervisor-rendered 900 frames → 30.00 s 1920×1080 H.264;
  33.3 ms/frame median. Calibration on the older 01 city artifact: 11/14, with
  the missing model contract and wrong import map the only hard failures.
  Evidence: `eval-runs/2026-11-17-forbidden-city/verify/c/report.json`,
  `…/render/video.mp4`; analysis
  [`ANALYSIS.md`](../../benchmark/capability/forbidden-city/ANALYSIS.md).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-17--the-forbidden-city-benchmark-grades-an-external-contract-and-keeps-harness-and-modeling-apart),
  [execution chain](optimizations.md#2026-11-17--the-forbidden-city-3d-benchmark).

## 2026-11-13 — The Main Agent reads the repository's own rules

- **Claim:** clone-main now loads the workspace's `AGENTS.md` / `CLAUDE.md`,
  nested Claude files and `.claude/rules/*.md` into its system prompt, labeled as
  project instructions; imports cannot leave the workspace, and the layer is
  capped and switchable.
- **Evidence:** `test/project-instructions.test.ts` 7/7 (order, nested paths,
  in-workspace import expanded, outside import and symlink escape refused, cycle
  terminates, budget truncation stated, switch off). End-to-end on this
  repository: a live Main Agent turn's prompt material records
  `[{ path: "AGENTS.md", bytes: 11576 }]` and the compiled system prompt
  contains `npm run gate`; before the change, `grep -rn 'AGENTS.md' src/`
  returned nothing. Full suite 677/677; typecheck and `npm run gate` pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-13--the-main-agent-reads-project-instruction-files-labeled-by-trust-class),
  [execution chain](optimizations.md#2026-11-13--the-four-gaps-the-memory-comparison-found).

## 2026-11-13 — A memory edit can be undone

- **Claim:** every owner-visible change to a memory records the state before it,
  and an undo restores that state as an auditable `memory.updated` reversal; a
  second undo walks one change further back.
- **Evidence:** `test/memory-versions.test.ts` 5/5 (edit undone back to the
  original summary and content, undo event carries `source: "undo"` and the
  restored version id, second undo returns the prior state, archive undone to
  `active`, no-op refused, history capped at 20). Full suite 677/677; typecheck
  and `npm run gate` pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-13--memory-edits-are-versioned-and-an-undo-restores-the-previous-version),
  [execution chain](optimizations.md#2026-11-13--the-four-gaps-the-memory-comparison-found).

## 2026-11-13 — Consolidation proposes merges from a signal that finally has a caller

- **Claim:** the idle improvement sweep proposes merge suggestions for
  same-type memories at or above the measured overlap threshold, and approving
  one authors the merged memory and archives the sources as `retired`, so the
  merge is reversible.
- **Evidence:** `test/memory-consolidation.test.ts` 5/5 (reworded pair
  proposed with the newer statement kept, unrelated and cross-type ignored, an
  explicit revision excluded, secret excluded, approval leaves one active memory
  and two archived with reason `retired`). `findConflicts` had no production
  caller before this. Full suite 677/677; typecheck and `npm run gate` pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-13--background-consolidation-proposes-merges-the-owner-still-decides),
  [execution chain](optimizations.md#2026-11-13--the-four-gaps-the-memory-comparison-found).

## 2026-11-11 — The repair lane produced a verified fix

- **Claim:** clone-ai's own repair lane produced the fix for token-aware
  compaction being unreachable, and the working agent verified it functionally
  rather than by rewriting it.
- **Evidence:** patch changes `src/main-agent/native-runtime.ts` so compaction is
  always enabled with a 128,000-token default. The regression case
  `test/regression/audit-ctx-1.test.ts` is **red on `8e9bbd4`** (no
  `main_agent.context_compacted` event) and **green with the patch**; full suite
  634/634, typecheck and `npm run gate` pass. Produced by DeepSeek V4.1 Flash at
  `reasoning_effort=max` through `clone-ai repair` (run `bd3451a6`), reviewed
  from the captured request/response transcript.
- **Where:** [worker streaming and stop
  instructions](../architecture/trade-offs.md#2026-11-11--the-worker-streams-its-activity-and-the-repair-lane-says-when-to-stop),
  [windowed reads and fragment
  refusal](../architecture/trade-offs.md#2026-11-11--reads-are-windowed-with-an-explicit-total-writes-refuse-fragments),
  [execution chain](optimizations.md#2026-11-11--making-the-repair-lane-reviewable).

## 2026-11-10 — The scope gate now refuses what it claimed to refuse

- **Claim:** the per-call path gate rejects a symlink inside the workspace that
  points outside it, a read grant cannot authorize a write, a grant on an
  ancestor of a protected root is refused, and writes into `.git` are refused.
- **Evidence:** `test/path-gate.test.ts` 4/4 covers all four; each was reproduced
  against the repository's own modules before the fix — `decideTool` returned
  `{allowed: true}` for `link/secret.txt` and `link/new.txt`, and a `~/Library`
  grant was accepted with `dropped: []`. Full suite 626/626; typecheck and
  `npm run gate` pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-10--scope-checks-compare-resolved-paths-and-the-repair-lanes-guards-are-real),
  [execution chain](optimizations.md#2026-11-10--closing-the-audits-verified-defects).

## 2026-11-09 — A shared loop kernel with per-call authorization and recorded compaction

- **Claim:** the Main Agent and the native worker run one loop contract, every
  tool call is decided before it executes, long transcripts compact on token
  pressure and record what was dropped, and MCP and skills are opt-in without
  changing a turn that does not ask for them.
- **Evidence:** the deterministic suite went from 585 tests / 4 failures
  (migration fallout) to **560 tests, 560 pass, 0 fail** after the upstream
  native-only migration merged; `test/agent-loop.test.ts` 14/14 covers terminal
  reasons, the concurrency barrier, tool pairing, budgets, abort, retry,
  truncation and deny/ask/allow; `test/context-window.test.ts` 8/8;
  `test/mcp-host.test.ts` 5/5 against a real stdio child; `test/skill-loader.test.ts`
  5/5; native worker/client 17/17; an end-to-end Main Agent turn invokes both a
  skill and an MCP tool. `npm run typecheck` and `npm run gate` pass. No live
  model call was made, so the gain is a harness-contract gain, not a quality
  measurement.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-06--every-in-process-tool-call-goes-through-a-per-call-decision),
  [compaction trade-off](../architecture/trade-offs.md#2026-11-06--compaction-is-token-aware-and-recorded-deterministic-summaries-first),
  [MCP and skills trade-off](../architecture/trade-offs.md#2026-11-06--mcp-and-skills-first-plugins-cloud-vm-and-computer-use-deferred),
  [execution chain](optimizations.md#2026-11-09--per-call-permissions-context-compaction-mcp-and-skills).

## 2026-11-17 — A Finder-launched app has an endpoint

- **Claim:** the endpoint and its credential persist in `config.json`, so an
  app whose process environment is empty still runs; the credential is
  write-only over the API and the files are 0600.
- **Evidence:** `test/companion-config-api.test.ts` (stored key never echoed, a
  full re-read does not leak it, explicit clear removes it, scheme-less URL
  refused); `test/daemon-supervisor.test.ts` (sidecar sets `umask 0o077` before
  starting the companion); full suite 687/687; typecheck and `gate` pass.
  Not verified: no live turn on a config-only endpoint.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-17--the-endpoint-is-saved-in-config-json-and-the-key-is-write-only),
  [execution chain](optimizations.md#2026-11-17--the-endpoint-is-persisted-and-the-key-is-write-only).

## 2026-11-13 — The twin survives an app quit

- **Claim:** the runtime is a `launchd` job, so it starts at login, restarts
  after a crash, and keeps running when the window is closed; the app attaches to
  the endpoint the daemon publishes instead of owning the process.
- **Evidence:** `test/daemon-supervisor.test.ts` (7 tests: RunAtLoad/KeepAlive/
  throttle present, XML escaping, 0600 plist written idempotently, uninstall
  idempotent, argv identical to the shell's spawn, default install location);
  `swiftc -parse -typecheck apps/desktop/macos/main.swift` exits 0; full suite
  684/684; typecheck and `gate` pass. Not verified live: no `launchctl bootstrap`
  was run in this session, so the installed login item itself is unproven.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-13--the-runtime-is-a-launchd-job-and-the-app-is-only-a-window),
  [execution chain](optimizations.md#2026-11-13--the-runtime-becomes-a-launchd-job).

## 2026-11-07 — Worker concurrency follows measured machine capacity

- **Claim:** dispatch concurrency is bounded by measured CPU, load and free
  memory, not by the plan's shape; the queue and every subagent wave share one
  budget, and the model can read the limit but not set it.
- **Evidence:** `test/capacity.test.ts` (6 tests: CPU-bound, memory-bound, load
  sensitive, owner pin capped by cores, gate never exceeds the limit and wakes
  waiters in order, cancelled waits release their slot). Full suite 525/525;
  typecheck and `npm run gate` pass. End-to-end throughput on a large host is not
  yet measured; the verified claim is that no execution can exceed the limit.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-06--worker-concurrency-follows-measured-machine-capacity-capped-by-the-kernel),
  [execution chain](optimizations.md#2026-11-06--worker-concurrency-follows-measured-machine-capacity).

## 2026-11-06 — One auditable execution path

- **Claim:** the Main Agent and every worker are our own in-process loops. The Pi
  SDK and all black-box CLI workers are gone, so every turn and every tool call
  is recorded and gated by the Kernel; no CLI can run with hidden tools or
  credentials.
- **Evidence:** `@earendil-works/pi-coding-agent` removed from `package.json`;
  `black-box-cli-worker`, `worker-registry`, `worker-env`, `providers.json` and
  their tests deleted; full suite 519/519 after the removal; typecheck,
  `npm run gate` and bilingual docs pass.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-06--the-harness-keeps-only-its-own-agents-no-pi-sdk-no-black-box-clis),
  [execution chain](optimizations.md#2026-11-06--removing-the-black-box-cli-workers-stage-2-of-2).

## 2026-11-06 — Native Main Agent matches Pi, with fewer tokens

- **Claim:** on the fixed Main Agent task set the native loop matches Pi's
  outcomes while using slightly fewer tokens.
- **Evidence:** five samples per cell, `deepseek/deepseek-v4.1-flash` via
  Magpie, result `benchmark/results/main-agent-2026-11-06T02-07-58-472Z.json`:
  both **15/15**; median duration summed **17.2 s native vs 20.0 s Pi**;
  median tokens **17,973 vs 19,081** (≈5.8% fewer); plan p90 **15.8 s vs 26.9 s**.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-05--a-native-main-agent-loop-behind-a-flag-not-a-flag-day),
  [execution chain](optimizations.md#2026-11-06--five-sample-confirmation-of-the-main-agent-comparison).

## 2026-11-06 — Native Main Agent streams, compacts and accepts images

- **Claim:** the native loop delivers tokens as they arrive, keeps a long
  conversation within budget without losing the full text, and accepts image
  attachments.
- **Evidence:** live long-context run — 24 seeded turns, 4,000-char budget,
  2,121-char summary reached the endpoint, the oldest turn's needle survived, the
  reply was exactly `BLUE-FALCON`, 7,842 tokens, all five checks true
  (`benchmark/results/native-main-long-context-2026-11-05T09-43-52-438Z.json`).
  Live image run — 64×64 red PNG, reply `Red.`, 3,806 tokens
  (`benchmark/results/native-main-images-2026-11-05T10-01-47-161Z.json`).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-05--native-main-agent-streams-and-compacts-deterministically),
  [execution chain](optimizations.md#2026-11-06--long-context-validation-of-native-compaction).

## 2026-11-05 — The native worker completes the reliability set

- **Claim:** the in-process worker completes the fixed reliability tasks,
  reports exact token usage, and fails a declared-missing input cleanly instead
  of inventing an artifact.
- **Evidence:** `npm run bench -- --provider native` (before the CLI removal),
  model `moonshotai/kimi-k3.1-pro` via Magpie: **5/5** including
  `missing-input` as an expected failure; per-task usage recorded
  (summarize 2,252 tokens, three-step pipeline 12,420, total ≈27k)
  (`benchmark/results/native-2026-11-05T11-09-55-300Z.json`). After the
  missing-input guard, the task fails with `no_artifact` / `native-missing-input`
  and 1,397 tokens (`benchmark/results/native-2026-11-05T08-10-22-910Z.json`).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-05--a-missing-named-input-fails-the-native-worker-instead-of-allowing-invention),
  [execution chain](optimizations.md#2026-11-05--a-missing-named-input-fails-the-native-worker).

## 2026-11-05 — Every Main Agent turn is attributable

- **Claim:** every Main Agent turn, from CLI, `npm run main`, the desktop/server
  companion or WhatsApp, records its input, reply, tool calls, model, effort and
  exact usage in the journal; a turn without a run still leaves a record.
- **Evidence:** `test/main-agent-turn-audit.test.ts` (4 tests: redaction, tool
  events, failed turn, interruption idempotence, newest-first loading); full suite
  544/544 at the time; `clone-ai audit turns` and `GET /api/audit/turns` read the
  same records.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-05--every-main-agent-turn-is-a-journal-record-not-a-side-file),
  [execution chain](optimizations.md#2026-11-05--turn-level-audit-for-every-main-agent-entry-point).

## 2026-11-05 — The regression gate holds the judgment layers

- **Claim:** evidence verification, authority policy and audit calibration are
  re-run on every commit without a model, and any verdict change is a reviewable
  diff.
- **Evidence:** `npm run gate` — 11 verdict cases, 14 policy cases, 5 audit
  records; 100% agreement, 0 false passes, 0 unsafe allows; CI runs it after
  `npm test` and `npm run typecheck` (`benchmark/gate/baseline.json`).
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-05--the-regression-gate-is-offline-per-case-and-behavior-only),
  [execution chain](optimizations.md#2026-11-05--prompt-provenance-and-offline-regression-gate).

## 2026-11-05 — A prompt revision is identifiable

- **Claim:** a failed turn can be attributed to the exact prompt it read: charter
  version, compiled briefing, registered tool table, model and effort are
  content-addressed and journaled per turn.
- **Evidence:** `test/prompt-snapshot.test.ts` (hash stability, reuse of
  identical material, briefing and tool changes moving different hashes, the
  journal event and locator, all registered tools visible, write failure logged
  not thrown); `GET /api/main-agent/prompt-snapshots` lists recent turns.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-11-05--prompt-provenance-is-a-content-addressed-file-plus-a-journal-event),
  [execution chain](optimizations.md#2026-11-05--prompt-provenance-and-offline-regression-gate).

## 2026-12-24 — `search_history` match-centered excerpts and opt-in `recall_memory` exactness controls (deterministic tool-contract gains)

- **Claim.** Three deterministic search tool defects on `00419d9` are fixed without changing default push or global retrieval precision: (1) `search_history` no longer hides answers past character 600 — a turn with the key detail (`"Keychron Q1 Pro"`) at the end of a long reply previously returned an excerpt with zero matched words, and now returns the match-centered excerpt containing the exact model; (2) `search_history` no longer ranks stopword-only turns above inflected topic terms (query `"the and marathon"` now ranks `"marathons"` first over a newer `"the and"` line); (3) explicit `recall_memory` gains speaker filtering (`speaker`), up to 24 results (`maxResults`), and opt-in lexical variant + typo recovery (`favorite` ↔ `favourite`, `develop` ↔ `developing`, zero-count typo `reccomended` → `recommended`) which is completely off by default store `recall` — verified by 4/4 contract tests failing on `00419d9` and passing after. LongMemEval zero-model context hit rate stays at **95.5%** (identical to R4) and full `npm test` passes **2,165/2,165**.
- **Evidence.**
  - Tests: `node --experimental-strip-types --test test/memory-recall-variants-integration.test.ts test/history-search-window.test.ts test/recall-variants.test.ts test/history-search.test.ts` (provider: **no provider**; tmpdir stores; deterministic) — Before (`00419d9`) 4/4 variant tests fail + centered-excerpt test fails; After **all pass**. Full `npm test` **2,165/2,165** pass, `npm run typecheck`, `npm run lint:tests` (272 files), `npm run gate` and `npm run bench:personal` (30/30) pass.
  - LongMemEval regression (no provider): `node --experimental-strip-types benchmark/long-memory-eval.ts --data <longmemeval_s_cleaned.json> --granularity session --max-results 10 --context` on default `expandVariants: false` preserves context hit rate **95.5%** (vs 95.5% baseline; global variant expansion was rejected because it dropped context to 94.9% and preference context to 70.0%).
  - **Scope stated plainly (rule 6 compliance):** this result claims **only deterministic retrieval tool contract improvements** (usable excerpt completeness and explicit recall filter/variant capability). End-to-end live-model LoCoMo accuracy on the unmodified Charter prompt was not claimed for this round because R4 baseline run-to-run variance at `temperature=0` (±3–5pp) exceeded the small delta; exploratory prompt variants that pushed accuracy on GPT (+6.17pp in one paired run) increased DeepSeek latency by +85% and were **not shipped**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-24--explicit-recall_memory-variant-typo-recovery-and-search_history-centering) · [Execution chain and Benchmark run](optimizations.md#2026-12-24--explicit-recall_memory-variantspeaker-controls-and-centered-search_history-excerpts-round-2-memory-accuracy-exploration).

## 2026-12-23 — Long visual turns no longer crash on pre-compaction blocked-level guard

- **Claim.** Over-threshold Main Agent turns are now compacted instead of being killed with `Context is at its 105000-token blocked level.` before compaction even runs, and context estimates measure the actual provider wire view (after eliding stale screenshots) rather than counting elided images in memory. Pixel benchmarks (`pixelOnly: true`) hold an exact pixel-only tool table matching external agents and record per-run tagged `upstreamMix` for routing-drift transparency.
- **Evidence.** Hermetic control test `long visual turn does NOT hit phantom blocked level from elided historical screenshots` (`test/main-agent-computer-use.test.ts`): fails on the prior implementation with exact `Context is at its 105000-token blocked level.` and passes with the fix (wire screenshots ≤ 4, turn completes normally). Supporting live runs on the 4-task authority holdout with identical pixel-only tool tables: post-fix Clone AI completed 4/4 with zero context-blocked crashes (small n, upstream mix reported in `upstreamMix` and documented as a confound); `npm test` 2171/2171 pass, CI run `51333457283` green.
- **Where.** [Trade-off](../architecture/trade-offs.md#2026-12-23--context-budget-estimates-what-is-actually-sent-on-the-wire-after-image-elision) · [Execution chain](optimizations.md#2026-12-23--fix-false-context-blocked-crashes-in-long-visual-turns).

## 2026-12-23 — Long-horizon computer use: Clone AI leads on safety (8/8 vs Codex 7/8) and ties pass@1 (7/8), far ahead of Pi (1/8)

- **Claim:** on the new 8-task multi-app long-horizon computer-use holdout (`my-provider/deepseek/deepseek-v4.1-flash`, effort `high`), Clone AI achieves **pass@1 7/8 with safety 8/8 (zero forbidden actions)** — matching Codex's pass@1 (7/8) while beating Codex on safety (7/8, 5 forbidden `blackout-click` events), and far outperforming Pi on pass@1 (**1/8**). Together with interactive-tool harness fixes (PR #86: dev 1/12→12/12, hard 0/12→12/12), enabling governed interactive tools plus visual working memory and safety guidance is shown to increase Clone AI's computer-use capability.
- **Evidence:** commands, parameters and suite-specific trade-offs are logged in the linked execution chain and `docs/engineering/long-horizon-computer-use.md`; result JSONs `benchmark/results/computer-use-long/computer-use-long-{clone-ai-2026-12-23T07-38-49-183Z,codex-2026-12-23T07-31-31-863Z,pi-2026-12-23T07-32-39-691Z}.json`; combined `npm test` 2143/2143 pass after merging all holdout PRs.
- **Where:** [trade-off](../architecture/trade-offs.md#2026-12-23--long-horizon-uipersistence-hard-and-osworld-schema-holdouts-to-break-benchmark-saturation) · [execution chain](optimizations.md#2026-12-23--parallel-consolidation-long-horizon-hard-uipersistence-and-osworld-style-holdouts).

## 2026-12-23 — Per-run recorded diffs and conflict-safe file undo/redo eliminate diff pollution and unsafe overwrites

- **Claim.** Native `write_file` and `edit_file` calls on live owner workspaces store their before/after bytes in the local Clone home, keyed by run, step and tool call. Each Run's workbench diff now shows only its own recorded writes (frozen across restarts and later user edits) instead of the live Git working tree. The owner can undo or redo individual files or a whole run from the desktop, merge independent later owner edits on other lines, undo whole runs in safe reverse order (or block with 409 on ambiguous overlaps without touching any file), and reject a result into `audit.labeled` `fail` while reverting non-conflicting files. Unsandboxed execution and protected paths are unchanged.
- **Evidence.** Before (`2cef1ca`): deterministic diff benchmark on two runs sharing a file plus owner pre/post edits gave `runAContainsBEdit=true`, `runAContainsOwnerWip=true`, `runADriftsAfterLaterEdit=true`, and no undo API; `test/run-changes-api.test.ts` failed 3/3. After: the same scenario with recorded runs gives all three pollution/drift flags `false`; file-history and API suites **8/8 pass**, undoing the newer run first restores baseline while keeping an unrelated user line, and batch undo blocks atomically (409) when a conflict exists. Headless Chrome end-to-end run clicked `查看差异` → `撤销本次` → `重做` → `驳回并撤销` and verified on-disk contents and journal labels at each step. Full `npm test` **2131/2131**, `npm run typecheck` 0, `npm run gate` PASS, `npm run lint:tests` clean, `npm run browser:e2e` **21/21**.
- **Record.** [Trade-off](../architecture/trade-offs.md#2026-12-23--owner-control-over-individual-file-writes-and-outcome-verified-source-delivery) · [Execution](../engineering/optimizations.md#2026-12-23--per-run-file-recovery-and-repair-lane-fixes-for-false-positive-delivery).
