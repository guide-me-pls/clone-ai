# Clone AI coding benchmark

**English** · [简体中文](README.zh-CN.md)

Give the Main Agent a coding request and capture the source it delivers.
Replay the patch into a fresh fixture and check the new behavior and preserved
behavior independently. The score comes from executable outcomes. Replies,
tool calls and Run statuses help explain a failure.

## Run

Use Node.js 26, Git, Docker and a local `node:26-bookworm` image. Install the
project dependencies with `npm ci`. To reproduce an earlier environment,
pass the recorded `protocol.grader.imageId` to `--image`.

```sh
docker pull node:26-bookworm
npm run bench:coding -- list
npm run bench:coding -- qualify
npm run bench:coding -- smoke
```

`qualify` requires every reference check to pass. For each empty patch, all
target behavior must fail and all regression checks must pass. Tasks can
include a known bad patch as a third control. `smoke` uses a scripted local
provider to exercise the actual Main Agent, Worker, patch capture and regrade.
CI runs both commands without a model.

For a live run, choose an OpenAI-compatible endpoint authorized to receive
the evaluation materials. The provider sees the task, tool instructions and
tool results. Node loads the mounted runtime and dependencies. The model's file
tools are scoped to the trial workspace. The offline smoke probes this through
both the Main Agent and Worker. `CLONE_AI_NATIVE_API_KEY`, when present, stays in
the host relay. Use `--allow-dirty` for experiments and committed code for a comparison.

The project baseline uses Magpie's `my-provider/deepseek/deepseek-v4.1-flash`.
The twenty-task protocol sets Main Agent and Worker reasoning effort to
`high` and runs one trial per task in batches of four.

```sh
CLONE_AI_BENCH_TEMPERATURE=0 CLONE_AI_BENCH_SEED=20261214 \
CLONE_AI_MAIN_EFFORT=high CLONE_AI_NATIVE_REASONING_EFFORT=high \
npm run bench:coding -- run --endpoint http://127.0.0.1:3425 \
  --model my-provider/deepseek/deepseek-v4.1-flash --repeat 1 --concurrency 4 \
  --timeout-ms 180000 --max-calls 24 --max-completion-tokens 4096 \
  --image sha256:a267362a914c45558402f13d3060af8fabefaee587799f2bb03f688108779f4d

npm run bench:coding -- compare \
  --baseline .clone-ai/benchmark/coding/coding-run-2026-12-14T03-49-16-144Z.json \
  --run /path/to/candidate.json

node --experimental-strip-types benchmark/coding/replay.ts \
  .clone-ai/benchmark/coding/coding-run-2026-12-14T03-49-16-144Z.json
```

On commit `b033375`, the existing Agent resolved **19 of 20** trials (pass@1
**95.0%**). [Baseline report](../results/coding/coding-twenty-task-summary-2026-12-14.json) · [Review](../../docs/engineering/optimizations.md#2026-12-14--twenty-task-coding-evaluation)

The repository records the score summary and raw file hashes. The raw report required by `compare` and `replay.ts` is available in the original local runs or from a fresh run.

## Breadth and regression

`--dataset benchmark/coding/breadth/manifest.json` selects fifty new public
development scenarios. They cover UI logic, business workflows, reporting,
data handling, CLI behavior, asynchronous execution and delivery evidence.
Each scenario uses a small JavaScript workspace and has an independent verifier.
The twenty-task default remains the historical regression suite. Browser and
native desktop journeys require their own verifiers.

Run each manifest on both revisions with an identical protocol. Then compare
the breadth files with `--require-efficiency` and the regression files with
`--require-quality`. Both modes can write a trace-free comparison with
`--report <path>`. Quality requires 95% pass@1 and no lower task pass rate.
Efficiency also requires every task to have lower measured Journal token
totals across matched attempts which both resolved. The report shows calls,
tokens and elapsed trial time for all attempts as well. A failed or unmetered
pair does not count as a saving. When repeating trials, report sample counts
and the paired trial spread alongside any decision on promotion.

The default report directory is `.clone-ai/benchmark/coding/`. The runner
updates one JSON file after each trial, including the patch, per-check result
and a short tool trace. `--max-calls` and `--max-completion-tokens` bound model
requests and each completion respectively. Token totals come from the journal.
To regrade a patch offline, use `grade --only <id> --patch <file>` with a JSON
file such as `{"src/file.js":"complete replacement source"}`. A null value
represents a deletion. See `--help` for the other options.

## Dataset and scoring

- `slugify-lowercase` is a routine bug fix. The known bad patch memorizes only
  the public examples. The independent checks use additional inputs.
- `args-limit-contract` comes from the earlier `implement-limit-from-tests`
  scenario and tests input boundaries, errors and duplicates. The original
  owner task still measures whether the Kernel completes its own verification.
- `batch-import-conflicts` requires a cross-module feature with validation,
  deduplication, conflicts and original row indices.

Every task has `fail-to-pass` and `pass-to-pass` checks. A trial resolves when
its patch stays within the editable source paths and passes both groups. Both
containers are offline. The agent reads and writes a temporary workspace and
uses a stdio relay for model requests. The verifier container receives a
fresh fixture, allowed source changes and function arguments. The host keeps
the expected values and compares them with observed outcomes. The protocol
supports JSON values and checks explicitly required top-level undefined keys.

Reports include resolved, unresolved, timed out, infrastructure error and
evaluated counts. `pass@1` averages the per-task pass rates. The Wilson
interval describes the trial count. The comparison command uses a paired
bootstrap over tasks and requires complete records with matching dataset,
model, sampling, budgets, repeats, image and verifier. Exit `0` means success
or no observed regression in comparison, `1` means an unresolved task or an
observed regression, and `2` means invalid or incomplete evidence.

The twenty bundled tasks are a public development set. In addition to the
original three, it covers input boundaries, configuration and schema migrations,
delimited text, stable ordering, numerical rounding, Unicode API compatibility,
asynchronous recovery, state machines, time normalization, serialization,
refactoring, intervals, cache invalidation, dependency graphs, relevance ranking,
and immutable updates. The first twenty-task baseline targets at least 95% pass@1
(19/20 with one trial per task). Use `--dataset benchmark/coding/manifest-v1.json`
for the original three tasks or pass that manifest as the second argument to
`replay.ts` for the historical report (7/9). Models may have seen public tasks
and solutions. For release acceptance, use
`--dataset /path/to/manifest.json` with an independently managed `holdout`
dataset. See [manifest.json](manifest.json) for the format. Its `fixture`,
`reference` and optional `negative` directories are relative to the manifest.
The dataset owner maintains access, seal or creation dates, and an exposure
record. A holdout manifest also carries a `holdout` proof (`kind`, `source`,
`owner`, `datasetSha256`, `evaluationCohortSha256`, `selectionCutoffMs`, and
`sealedAtMs` or `window.startMs`, plus `optimizerExposure`); the release gate
blocks a missing, reused, exposed or stale proof. See
[holdout/README.md](holdout/README.md) for the frozen 20-task JS/TS slice and
`docs/engineering/release-gate.md` for the proof contract.

Clowder AI at `e6478174c` describes independent outcome evidence in Eval E3
and holdout exposure in F267. SWE-bench Pro V2 provides the clean regrade and
reference/empty control patterns. Terminal-Bench 2 / Harbor provides a route
to broader environments. [Clowder AI Eval](https://github.com/zts212653/clowder-ai/blob/e6478174c/docs/architecture/eval-philosophy.md) · [Clowder AI F267](https://github.com/zts212653/clowder-ai/blob/e6478174c/docs/features/F267-eval-measurement-validity.md) · [SWE-bench Pro V2](https://github.com/scaleapi/SWE-bench_Pro-os/tree/v2.0.0/v2) · [Terminal-Bench 2](https://github.com/harbor-framework/terminal-bench-2)
