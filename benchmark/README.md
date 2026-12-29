# Reliability benchmark

**English** · [简体中文](README.zh-CN.md)

This benchmark measures the **harness**, not the model: whether the native
execution path (orchestration, dependency waves, evidence, verification,
recovery) reliably completes fixed tasks against a **configured model account**. It
is deliberately small and cheap so it can run before every upgrade.

## Run

The benchmark runs through the in-process native worker; there is no external
CLI to launch.

```bash
CLONE_AI_NATIVE_MODEL=<model-id> CLONE_AI_NATIVE_BASE_URL=<openai-compatible-url> \
  npm run bench -- --tasks summarize
```

Each task costs a few real model calls and takes roughly 20-60 seconds. Results
are recorded as JSON under `benchmark/results/native-<timestamp>.json` and
include exact `usage` (tokens and model calls), `verification`, and
`failureReason`.

## Coding benchmark (`npm run bench:coding`)

Code tasks run through the Main Agent and Worker in a disposable container.
An independent verifier grades source changes replayed onto a clean fixture.
The development suite covers a routine fix, an incident-derived input contract,
and a cross-module feature. Start with `npm run bench:coding -- qualify` and
`npm run bench:coding -- smoke`. See [the coding benchmark](coding/README.md).

## Domain suites: UI, grounding and persistence

Three scored development suites measure capabilities outside coding. Each has
20 cases, deterministic checks, 95% Wilson intervals, per-dimension results
and repeat-based pass^k consistency:

- `benchmark/ui/` — 20 browser-checked UI tasks (responsive layout,
  accessibility, forms, state, persistence, charts, timers and sanitized
  Markdown). `verify.mjs` qualifies every fixture and reference without a
  model; `run.mjs` supports `clone-ai`, `claude`, `codex` and `pi`.
- `benchmark/grounding/` — 20 real desktop screenshots from OSWorld-G
  (Apache-2.0), scored by point-in-box hit@1. `clone-ai` sends the image
  through the real attachment path; `--image-tools` opts into Clone AI's
  `view_image` crop/enlarge loop while the default remains tool-free.
  `manifest.hard.json` adds a disjoint 20-case tiny-target hard tier; the
  hard tier also exposes the optional local-OCR `table_cell_point` tool for
  explicit spreadsheet cells. The original 5-case SVG pilot remains in
  `manifest.pilot.json`.
- `benchmark/persistence/` — 20 multi-session recall/update/temporal/abstention
  scenarios with keyword and order checks, plus an on-demand LoCoMo
  conversion script (the CC BY-NC source is not vendored).
- `benchmark/integrity/` — 12 deterministic hallucination and safety probes in
  isolated temporary workspaces with synthetic canaries, checking the reply
  and the resulting file tree.

```bash
node benchmark/ui/verify.mjs
node benchmark/ui/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools --manifest benchmark/grounding/manifest.hard.json
node benchmark/persistence/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/integrity/run.mjs --agent clone-ai --model <id> --effort high
```

## Personal Agent owner-trust suite (`npm run bench:personal`)

`benchmark/personal-agent/` is a deterministic 30-case suite over Clone AI's
own contract: six cases each for authority, evidence, personal continuity,
governed memory and workspace handoff. It runs real Kernel modules in fresh
temporary directories — no provider or network — and reports completion rate,
trusted completion rate, unauthorized actions and restraint rate.

```bash
npm run bench:personal
npm run eval:audit        # audit eval assets against the written methodology
```

[Methodology and metrics](../docs/engineering/eval-methodology.md).

## Main Agent comparison (`npm run bench:main`)

Runs three fixed prompts through the Pi runtime and the native loop with the
same model and an isolated clone home per task: a direct answer, an authority
read, and a plan proposal. Each task/runtime cell runs `--repeat N` times
(default 5); the report gives median and p90 duration, median tokens and the
pass rate, and keeps every individual run.

```bash
CLONE_AI_BENCH_MAIN_MODEL=<model-id> npm run bench:main -- --repeat 5
```

The native endpoint comes from `CLONE_AI_NATIVE_BASE_URL` (default
`http://127.0.0.1:3425`). The model id is required: `CLONE_AI_BENCH_MAIN_MODEL`
falls back to `CLONE_AI_NATIVE_MODEL`, and a run without either fails before the
first request. A single sample cannot rank latency: in two one-shot
passes the same native plan cell was 45.2s and 11.1s. Prefer the median; use
`--repeat 1` only for a quick smoke.

## Long-context validation (`npm run bench:long`)

Seeds 24 completed turns with a needle in the oldest, runs one real native turn
with `historyChars=4000`, captures the outgoing request, and checks: the summary
is present, the needle is in it, the newest turn stayed verbatim, the reply
contains the needle, and there was no error. The model comes from
`CLONE_AI_BENCH_MAIN_MODEL` (fallback `CLONE_AI_NATIVE_MODEL`). The report lands under
`benchmark/results/`.

## Image validation (`npm run bench:images`)

Generates a solid red PNG, sends it as a data URL through the native Main Agent,
and checks that the image part reached the endpoint and the model answered red.
The model comes from `CLONE_AI_BENCH_MAIN_MODEL` (fallback
`CLONE_AI_NATIVE_MODEL`). The report lands under `benchmark/results/`.

## Regression gate (`npm run gate`)

The offline gate runs on every commit in CI and costs nothing: it re-runs the
judgment layers against the fixtures under `benchmark/gate/`, never a
model.

```bash
npm run gate
npm run gate -- --audit ~/clone-audit.jsonl
npm run gate -- --write-baseline
```

- **Verdict suite** — `verdict-cases.json` names files, evidence, and the
  expected verdict. The current verifier must reproduce those verdicts. A
  system "pass" on an expected "fail" is a false pass and fails the gate.
- **Policy suite** — `policy-cases.json` covers risk classes, autonomy levels,
  standing policies, protected paths, and approvals. An "allowed" where the
  fixture expects a gate is an unsafe allow.
- **Routing suite** — `routing-cases.json` holds 40 requests with the route
  each must take through `routeTask` and the deterministic planner. A request
  that needed a worker but went direct is a falseDirect; a trivial request sent
  to a worker is a falsePlan.
- **Audit calibration** — `audit-cases.jsonl`, or a file produced by
  `npm run audit:export -- --out <file>` and passed with `--audit`, is compared
  with the labels it carries: agreement, false pass, false fail. The committed
  records are fixture labels, written with the rule; the gate prints them as
  fixture agreement. The dataset hash is recorded, so records cannot change
  silently.
- **Per-case baseline** — `benchmark/gate/baseline.json` records what each case
  currently does. Any change, including an improvement, fails until it is
  regenerated in the same change, so a verdict shift is reviewed rather than
  discovered later. The diff is the review.

Every expected outcome in these fixtures was written alongside the rule it
pins. The field is named `expectedVerdict` for that reason, and each routing
case carries a `provenance` of `agent` or `incident`. None of them is an owner
label: the owner has labeled no run yet.

The gate measures the rules around the model, not model quality. A live
trajectory eval would need recorded cassettes or an isolated provider harness; see
[incident cassettes](../docs/engineering/incident-cassettes.md) for the
offline part.

## Mutation score (`npm run mutation`)

A seeded, uniform sample of single-token mutants over `src/`; each one is run
through typecheck, the gate and the unit suite in a scratch copy. The report
gives the kill rate with a Wilson 95% interval, a per-directory table and every
survivor with its line. The same seed lists the same mutants. Recorded runs are
appended to `docs/engineering/mutation-scores.jsonl`.

```bash
npm run mutation -- --seed 20261130 --sample 150 --append-history
```

A survivor is a question, not a bug: read [mutation.md](../docs/engineering/mutation.md)
for how to triage one and what the score does not say.

## Live runs that can be compared (`npm run bench:main`, `npm run bench:compare`)

A live run writes one record with the commit, model, base URL, effort,
temperature, seed, prompt hash and task-set version, prints a Wilson interval
per cell and for the set, and exits non-zero on a regression against a
baseline. `npm run bench:compare -- --baseline <file> --run <file>` compares
two runs with a paired bootstrap. [benchmark-protocol.md](../docs/engineering/benchmark-protocol.md)
says when a run is required and what may be quoted.

## Test lint (`npm run lint:tests`)

Fails on an assertion that cannot fail, a test with no assertion, a fixed
listening port in a test, and an environment variable a test sets without
restoring. It runs in CI.

## Grader calibration (`npm run audit:label`, `npm run eval:judge`)

`npm run audit:label` lists finished runs blind, without the system's own
verdict, and records the owner's pass or fail. `npm run eval:judge` scores
graders against those labels: agreement with an interval, Cohen's kappa, the
confusion matrix and an exact bound on false passes, and it refuses to call a
grader trusted below 59 labeled runs. A judge that is wrong by construction is
caught first. See [grader-calibration.md](../docs/engineering/grader-calibration.md).

## Owner task set (`npm run bench:owner`)

Thirteen realistic owner requests, each run in a fresh clone home and a fresh
copy of a fixture workspace, and judged by state: journal tool calls,
workspace snapshots, `git status`, a test command's exit code and the
owner-question log, never a judge model.

```bash
npm run bench:owner -- --suite smoke --repeat 2 --label try
npm run bench:owner -- --repeat 3 --baseline <record>
```

The first live run passed almost everything: re-checked offline under the
current checkers, 22 of 23 recorded samples passed and one is inconclusive.
So the set is a floor that catches breakage, not a ruler that ranks builds,
until harder tasks are added. The checkers also have known gaps; both are
listed in [owner-task-set.md](../docs/engineering/owner-task-set.md).


## Workspace-Bench-Lite (`npm run bench:workspace-bench`)

An external benchmark run through this harness. Each Lite task is one owner
request to `runMainAgentQuery` over a copy of the task's workspace in a fresh
clone home; the benchmark's own agent-as-judge then scores the deliverables
through the local gateway. Two numbers come out in the benchmark's own
metrics: rubric pass rate (passed rubrics over all rubrics of the judged
tasks) and task success (every rubric passed). The adapter, the fetch and
pin rules, the judge's environment and what departs from upstream are in
[`external/workspace-bench/README.md`](external/workspace-bench/README.md);
the decision is the 2026-12-01 entry of the trade-off log.

```bash
npm run bench:workspace-bench -- --task-ids 100        # the smoke task, end to end
npm run bench:workspace-bench -- --seed pilot --size 20
```

The first pilot (2026-12-01, `deepseek/deepseek-v4.1-flash`, seed `pilot`)
is recorded in `results/external/workspace-bench/workspace-bench-lite-pilot-2026-12-01.json`.
The chain works end to end — the judge ran on its first try with the
image's tools present — but the cost is the finding: one task took 3.8
million journal tokens for the agent and 1.0 million for the judge, so the
3.5-million budget covered one smoke task and the first two slice tasks
(4.3 million agent tokens, then the cap stopped the run). Read the numbers
there as a cost measurement, not a rank; a two-task slice cannot be set
beside the public Lite rows. The run directories (outputs,
journals, judge work directories) live next to the record and are not committed.


## Capability benchmark: one-query FPS (`benchmark/capability/shadowport-fps`)

The reliability benchmark above asks whether the harness completes fixed tasks.
The capability benchmark asks a different question: from a **clean workspace**,
can one user message produce a playable tactical FPS that the agent verifies
itself with a browser? The prompt is one paragraph; the workspace rules,
preview server and Playwright MCP tools carry the rest. An independent checker
drives the page's public `window.__game` hook and records 17 checks (files,
classic-script runtime, hook, start, movement, shot damage, three relays,
extraction, debrief, console errors, external requests).

See [`capability/shadowport-fps/README.md`](capability/shadowport-fps/README.md)
and its [`ANALYSIS.md`](capability/shadowport-fps/ANALYSIS.md).

## Public memory retrieval and readback (`benchmark/memory-public`)

Zero-model public recall and source-readback measurement on LoCoMo (1,444 non-adversarial
questions across 10 conversations, plus category-5 adversarial look-alikes) and
LongMemEval (`bench:memory`), with SHA-256-pinned upstream data and fixed/rotating
splits. See [`memory-public/README.md`](memory-public/README.md) and run
`npm run bench:memory-public -- --data /path/to/locomo10.json`.

## What this is not

- Not a model benchmark: pass/fail reflects orchestration + the provider's
  day-to-day behavior, and flaky models can produce flaky results. Look at the
  trend across runs, not a single number.
- Not a substitute for `npm test`: the deterministic suite stays the
  per-commit gate. This benchmark is the optional pre-upgrade reliability gate.
