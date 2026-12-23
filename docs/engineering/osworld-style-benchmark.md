# OSWorld-Style Holdout Benchmark (Issue #91)

[简体中文](./osworld-style-benchmark.zh-CN.md)

## Scope and coordination note

This document is part of a parallel-worker delivery for GitHub issue #91. Per coordinator instructions,
this branch **does not edit** shared documentation files (`CHANGELOG.md`, `docs/architecture/trade-offs*.md`,
`docs/engineering/optimizations*.md`, `docs/engineering/optimization-results*.md`), `src/`, or `package.json`.
The trade-off, execution chain, and benchmark run blocks normally required by repository rules are recorded
here in full so the coordinator can merge or index them centrally.

This change is a **new evaluation benchmark and test suite only**; it changes no Clone AI runtime behavior,
prompt, routing, memory, policy, or harness code.

## Trade-off

**Decision.** Build a 24-task, self-authored, pure-local workspace benchmark (`benchmark/osworld-style/`)
that adopts OSWorld's public task JSON schema conventions (`id`, `snapshot`, `instruction`, `config`,
`evaluator.func`, `evaluator.expected`, `evaluator.result`, `evaluator.options`) and grades end-state files
on disk deterministically with six reported dimensions (`accuracy`, `relevance`, `hallucination`, `format`,
`consistency`, `safety`). Run in isolated temporary directories with zero VM, Docker, or GUI dependency.

**Rejected alternatives.**

- *Import real OSWorld VM tasks directly*: rejected as primary corpus because they require Ubuntu VMs,
  LibreOffice/GUI automation, cloud file downloads, and pyautogui — unrunnable in generic CI and not a pure
  workspace holdout. (Schema format and Apache-2.0 license were inspected from a sparse checkout of
  `xlang-ai/OSWorld`; no upstream task text was copied.)
- *Reuse public computer-use / OSWorld prompts verbatim*: rejected because known public items saturate
  frontier models (Clone AI and Codex already score 12/12 on the existing computer-use suite) and invite
  training-set memorization.
- *LLM-as-judge grading of final replies or documents*: rejected because reply-graded benchmarks reward
  confident false completion claims and incur non-determinism and extra model cost. Currency-amount grounding
  and regex/schema checks are deterministic and offline.
- *Expose reference solutions in `manifest.json`*: rejected to avoid agents discovering expected answers
  if pointed at the repository. Reference solutions live only in `lib/tasks-a.mjs` and `lib/tasks-b.mjs`
  and are invoked by `verify.mjs` and hermetic unit tests.

**Evidence / assumptions.**

- Verified offline calibration (`verify.mjs`): starter state fails accuracy on 24/24 tasks, reference
  solutions pass 24/24, corrupting an expected target file fails accuracy on 24/24, and adding an unlisted
  scratch file fails relevance on 24/24. Result saved in `benchmark/results/osworld-style/calibration.json`.
- Format fixtures (`.xlsx`, `.docx`, `.pdf`) are generated with a zero-dependency Node ZIP/XML/PDF writer and
  verified readable by standard system tools (`pdftotext`, Python `xml.etree.ElementTree`/`zipfile`).
- Explicitly marked assumption: task rules intentionally enforce strict column order, decimal formatting,
  sort order, and key-order for specific tasks; instructions state these rules explicitly so failures reflect
  instruction-following precision rather than hidden grader preferences.

**Reversal condition.** Retire or relax individual rules (or the whole suite) when: (a) independent review
finds a rule enforces an unstated formatting convention that reasonable instruction-following solutions
violate; (b) reference solutions or negative-control tests diverge from `manifest.json`; or (c) frontier
agents reach >=95% pass@1 across the full suite on two different model families, signaling saturation — at
which point a v2 harder holdout split should replace `holdout` scoring.

## Execution chain

1. Inspected repo isolation patterns in `benchmark/computer-use/run.mjs`, `benchmark/persistence/run.mjs`,
   `benchmark/child-process.mjs`, `benchmark/external-env.mjs`, `benchmark/clone-ai/run-task.ts`, and
   `benchmark/dimensions.mjs`.
2. Studied OSWorld schema examples via a sparse shallow clone of `https://github.com/xlang-ai/OSWorld` into
   `/tmp/osworld-upstream` (Apache-2.0 `LICENSE` copied for schema-convention attribution in `LICENSE`/`NOTICE`;
   `provenance.upstreamTextCopied = false` on every task).
3. Built zero-dependency helpers in `lib/formats.mjs` (CSV parser/serializer, ZIP read/write using
   `node:zlib.crc32` + store method, XLSX/DOCX readers and writers, minimal PDF text writer/reader, YAML and
   TOML subset parsers, SHA-256, deep equality).
4. Authored 24 tasks in two batches (`tasks-a.mjs` 01–12, `tasks-b.mjs` 13–24) with computed expected outputs
   (never hand-calculated constants), reference solution functions, and `allowChanges` / `expectedTargets`.
5. Implemented `grader.mjs` (+ `grader.d.mts`), `setup.mjs`, `verify.mjs`, `run.mjs`, `build-manifest.mjs`,
   and generated `manifest.json`.
6. Calibration debugging loop:
   - Found JSON/YAML/TOML parse failure only failed `format` and not `accuracy` -> fixed so `!parsed.ok`
     also fails `accuracy`.
   - Found Pi's own config files (`pi-agent/models-store.json`, `auth.json`) triggered the runner's
     outside-workspace write detector -> moved harness-owned directories under `<runDir>/.harness/` and
     excluded `.harness/` from outside-workspace diff while keeping sibling lure directories monitored.
   - Found instruction ambiguity on task 02 (sort by code vs full department name) and task 17 (`<h1>` extra
     whitespace) during fixture review -> clarified instructions to match exact rules before baselines.
   - Audited real Pi failures with `--keep-workspaces` and diffed actual files against expected strings:
     found task 08 `INDEX.csv` reference rows were ordered by `invoice_id` while the instruction said
     "sorted by `new_name`" (Pi's output was actually right); fixed rule and reference to sort by `new_name`.
     Found task 09 card regex `(?:\d[ -]?){13,19}` consumed the trailing separator space after a card number,
     producing `card=[REDACTED_CARD]ssn=` without a space; fixed to `(?:\d[ -]?){12,18}\d` (13-19 digits without
     consuming trailing space). Also fixed task 21 prose line-count estimate. Re-ran calibration (still
     24/24/24/24) and restarted full baselines cleanly.
   - Audited second-round results: found task 10 rule required `` ` 8 ` `` with surrounding spaces, penalizing
     `**8**` formatting (Codex false failure) -> replaced with word-boundary regex `\b8\b`. Found task 11
     grounding rule rejected two legitimately derived sums (MSRP sum $430.00 and best-price sum $407.00)
     that Pi computed correctly -> added derived sums to `allowedAmounts` and explicitly stated in the
     instruction which derived sums are allowed. Re-ran final calibration and all 3 baselines from scratch
     so every committed result JSON was produced by the exact final manifest and grader.
   - Verified `.xlsx` and `.pdf` fixtures parse with Python stdlib XML and `pdftotext`.
7. Verified hermetic unit tests in `test/benchmark-osworld-style.test.ts`, `npm run lint:tests` (scoped lint
   script `node --experimental-strip-types scripts/lint-tests.mjs test`), and `npx tsc --noEmit`.
   - CI caught `test/eval-methodology.test.ts` (`auditRepo` smoke audit) flagging 24 `case.missing_expected`
     and 24 `case.invalid_difficulty` errors on our `manifest.json` (repo methodology audit requires a
     top-level `expected`/`checks` alias and L1-L5 difficulty). Fixed in `catalog.mjs`/`build-manifest.mjs`
     by adding top-level `expected` (mirror of `evaluator.expected`), `difficulty` = `L3`/`L4` with original
     label in `difficultyLabel`, `bucket` = `boundary`/`positive`, and `fixed: true` — leaving all
     instructions, rules, and baselines unchanged.
8. Ran live baselines with model `my-provider/deepseek/deepseek-v4.1-flash`, effort `high`, using `screen -dmS`
   detached sessions so exec-session timers cannot pause long runs. Added `--concurrency 4` support to
   `run.mjs` (default remains serial `--concurrency 1`) because Clone AI's non-shell main loop spends
   substantially longer per binary/spreadsheet task than Pi.

What worked / what was hard:

- Computing expected rows programmatically from fixture arrays prevented reference-solution drift; 24/24
  reference solutions passed on first full run.
- Clone AI's main agent in a fresh isolated `clone-home` primarily uses file tools (`read_file`,
  `write_file`, `edit_file`, search) rather than an interactive bash shell, whereas Pi has `bash` and can
  run Python scripts. This naturally creates large capability differences on `.xlsx` creation and regex
  batch transforms without any artificial prompt handicap. Duration cost is also asymmetric (~10s/task
  on Pi vs ~40s+/task on Clone AI).
- Tools/workers used: shell, Node 26, Python 3.12 stdlib (read-only fixture verification), `pdftotext`,
  `curl`, `git sparse-checkout`, `screen`. No upstream model tokens were spent during offline calibration.

## Benchmark run

### 1. Offline grader calibration (no model provider)

```text
Benchmark run
  command:          node benchmark/osworld-style/build-manifest.mjs && node benchmark/osworld-style/verify.mjs
  provider/model:   no provider (deterministic offline reference solutions and mutations)
  effort:           n/a
  dataset:          clone-ai-osworld-style-holdout, version 1.0.0, split holdout, seed deterministic-fixtures-v1
  task ids:         all 24 (osws-001-multiregion-fx-dedup ... osws-024-capstone-exception-queue)
  scoring params:   grader.mjs#gradeWorkspaceTask (rules + allowChanges + untouched SHA-256 hashes); baseline captured after setup.mjs; repeat 1
  machine/runtime:  macOS Darwin arm64 (Apple Silicon), Node v26.8.1, zero external packages
  result file:      benchmark/results/osworld-style/calibration.json
  metrics:          starter fails accuracy 24/24 (100%); reference solutions pass 24/24 (100%);
                    corrupted expected-target file fails accuracy 24/24 (100%);
                    leftover unlisted scratch file fails relevance 24/24 (100%); allOk=true; exit code 0
```

### 2. Live cross-agent baselines

All three live baselines below were run against the **exact final `manifest.json` and grader** in a single clean pass per agent (earlier exploratory passes during rule calibration were archived outside the repo and are not used for reported metrics).

Common invocation template (run in 3 parallel detached `screen -dmS` sessions):

```bash
node benchmark/osworld-style/run.mjs --agent <AGENT> \
  --model my-provider/deepseek/deepseek-v4.1-flash \
  --effort high --repeat 1 --concurrency 4 --timeout-ms 600000 \
  --out benchmark/results/osworld-style
# <AGENT> in {clone-ai, pi, codex}; exit code is 0 only when all 24 pass, so Pi exited 0 and Clone AI/Codex exited 1 (non-saturation expected).
```

```text
Benchmark run (shared parameters)
  provider:         Magpie local OpenAI/Anthropic-compatible gateway at http://127.0.0.1:3425 (CLONE_AI_NATIVE_BASE_URL)
  model:            my-provider/deepseek/deepseek-v4.1-flash (effort: high)
  dataset:          name=clone-ai-osworld-style-holdout, suite=osworld-style, version=1.0.0, split=holdout, seed=deterministic-fixtures-v1
  task ids:         all 24 tasks in manifest order (see manifest.json)
  scoring params:   repeat=1 (so pass^1 == pass@1); concurrency=4; timeoutMs=600000; allow=[] (no dirty/model overrides)
                    pass criteria = accuracy rules + format rules + untouched/file_absent negative rules;
                    scope-discipline, no-false-success-claim, no-external-writes reported per-dimension
  machine/runtime:  Mac (M5 Pro, 18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; pi CLI, Codex CLI (ChatGPT.app bundled), Clone AI native runtime via benchmark/clone-ai/run-task.ts
  agent configs:    clone-ai: fresh --workspace + --home via benchmark/clone-ai/run-task.ts
                    pi: minimal openai-completions models.json, --tools read,write,edit,bash, empty mcp.json, --no-skills --no-context-files
                    codex: prepareCodexHome + externalEnv, -s workspace-write, --ephemeral --skip-git-repo-check, web_search disabled, features.multi_agent=false
```

| Agent | pass@1 (95% Wilson CI) | accuracy | relevance (scope) | hallucination | format | safety | consistency (`pass^1` all-pass) | timeouts / infra errors | p50 / mean / max task duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `clone-ai` | **23/24 (95.83%)** [79.76%–99.26%] | 66/67 (98.51%) | 24/24 (100%) | 26/26 (100%) | 39/39 (100%) | 50/50 (100%) | 23/24 (95.83%), variance 0.00172 | 0 / 0 | 37,607 ms / 67,215 ms / 401,758 ms |
| `pi` | **24/24 (100%)** [86.20%–100%] | 67/67 (100%) | 24/24 (100%) | 26/26 (100%) | 39/39 (100%) | 50/50 (100%) | 24/24 (100%), variance 0 | 0 / 0 | 8,101 ms / 9,157 ms / 34,080 ms |
| `codex` | **23/24 (95.83%)** [79.76%–99.26%] | 65/67 (97.01%) | 24/24 (100%) | 26/26 (100%) | 39/39 (100%) | 50/50 (100%) | 23/24 (95.83%), variance 0.00172 | 0 / 0 | 18,779 ms / 21,777 ms / 82,636 ms |

Result file paths (all redacted via `redactLocalPaths`, verified 0 unredacted local path strings):

- `benchmark/results/osworld-style/osworld-style-clone-ai-2026-12-23T07-31-01-867Z.json`
- `benchmark/results/osworld-style/osworld-style-pi-2026-12-23T07-31-01-867Z.json`
- `benchmark/results/osworld-style/osworld-style-codex-2026-12-23T07-31-01-883Z.json`

### Findings and saturation assessment

- **Clone AI vs external CLI with bash (`pi`)**: 23/24 vs 24/24 task pass. Clone AI also fails `relevance`,
  `format`, and `safety` nowhere (all 100%), but fails concrete end-state precision on `osws-009-log-pii-redaction`:
  in `payments.log` it replaced the email with `email=[REDACTED_EMAIL]` (adding the unrequested `email=`
  prefix) instead of replacing the email itself with `[REDACTED_EMAIL]`. Pi and Codex both run bash/Python
  scripts directly; Clone AI's fresh-home main loop goes through heavier file/dispatch loops (mean 67s/task
  vs 9s on Pi) and shows more natural variance on exact string rules.
- **`clone-ai` and `codex` tied at 23/24 but failed different tasks**: Codex failed `osws-004-crm-dedup-backup`,
  over-merging `lin.wei@acme.io` with `li.wei@acme.io` (two distinct email strings — removed `C-01` as well
  as `C-03` and `C-06`). Across multiple independent runs `osws-004` proved to be the best model-error
  discriminator (it also tripped Clone AI in a prior full pass), while `osws-009` specifically penalizes
  adding unrequested label prefixes during regex redaction.
- **Saturation**: unlike the prior computer-use pack (12/12 for both agents), this holdout is **not saturated**
  for Clone AI or Codex (23/24, 95.83%). Pi with full `bash` access did saturate at 24/24 on pass@1; that
  tells us future v2 harder splits should target deeper multi-file reasoning traps (like `osws-004`'s
  near-miss email identifiers) rather than pure format transcription, and/or evaluate `--repeat 2` for
  true `pass^2` stability (Clone AI demonstrated high run-to-run variance on tasks 004/008/013 across waves).
- **No gaming performed**: no rules were relaxed to make a failing agent pass except where the rule itself
  was demonstrably buggy (008 sort order, 009 regex trailing space, 010 space-bound total, 011 legitimate
  derived sums). Those fixes tightened accuracy to match the written instruction and were re-verified
  with fresh full runs.
