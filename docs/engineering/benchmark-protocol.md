# Benchmark protocol: live runs that can be reproduced, carry an interval, and gate a change

**English** · [简体中文](benchmark-protocol.zh-CN.md)

A live benchmark run (a model answering the Main Agent task set through a real
endpoint) costs money and varies from one run to the next. These are the rules
for when such a run is required, how it is invoked, how its interval and
decision are read, and what may be quoted from it. They implement AGENTS.md
rule 2 (every optimization carries an eval) and rule 5 (every benchmark run is
written down).

## When a live run is required

- **Before and after an orchestration change.** A change to the Main Agent
  prompt, tools, routing, memory or policy is a provider or orchestration
  change under AGENTS.md rule 2, and its eval is a task under `benchmark/`.
  Run the task set once on the commit before the change and once on the commit
  after it, with the same model, endpoint, repeat count and sampling
  parameters, and compare the two records.
- **A deterministic judgment change does not need a live run**: its eval is a
  case in `benchmark/gate/`. A live run may still be quoted as a signal, with
  the rules below.
- **A repair or a revert** is compared against the record the original change
  produced, when there is one.

## The exact commands

```sh
# 1. The baseline: the commit before the change, on a clean tree.
CLONE_AI_BENCH_MAIN_MODEL=<model-id> npm run bench:main -- --label before-<change>
#    -> benchmark/results/main-agent-<timestamp>.json, exit 0 unless the harness failed

# 2. The change: the same model, endpoint, repeat and sampling, compared with the baseline.
CLONE_AI_BENCH_MAIN_MODEL=<model-id> npm run bench:main -- --baseline benchmark/results/main-agent-<baseline>.json
#    -> exit 0 NO_CHANGE or IMPROVEMENT, exit 1 REGRESSION, exit 2 the baseline cannot be compared

# 3. Any two records, at any time later, without a model call.
npm run bench:compare -- --baseline <baseline.json> --run <run.json>
```

`npm run bench:main` runs `benchmark/main-agent.ts`. Its flags:

| flag | meaning |
| --- | --- |
| `--repeat <n>` | samples per task cell (default 5, 1..20) |
| `--only <ids>` | run only these task cells, comma-separated |
| `--baseline <file>` | compare with an earlier record; the exit code is the decision |
| `--label <name>` | an exploratory run: exit 0 unless the harness itself failed |
| `--allow-dirty` | run on a tree with uncommitted changes; the record says `dirty: true` |
| `--out <dir>` | where to write the record (default `benchmark/results`) |
| `--help` | the flags, without a model |

Sampling parameters are environment variables, read by the runtime on every
call: `CLONE_AI_BENCH_TEMPERATURE=0.5 CLONE_AI_BENCH_SEED=42`. Unset, the
request body carries neither field and the provider's default applies; the
record stores which of the two happened (`temperature: 0.5` or
`"provider-default"`, `seed: 42` or `"not-sent"`). The reasoning effort is
`CLONE_AI_MAIN_EFFORT`, recorded the same way.

### Exit codes

| code | without `--baseline` | with `--baseline` | with `--label` |
| --- | --- | --- | --- |
| 0 | every sample passed | NO_CHANGE or IMPROVEMENT | the harness ran |
| 1 | at least one sample failed | REGRESSION | the harness failed |
| 2 | invalid run: dirty tree without `--allow-dirty`, no model, unusable baseline, unknown task id | same | same |

The harness failed when no sample completed a model call (the endpoint is
down, or the model id is rejected); the runner says so and no label can hide
it. A model that answers badly is a FAIL, not a harness failure.

## What a record carries

Every run writes one JSON file with, besides the per-sample `records` and
per-cell `cells` of earlier runners:

`gitCommit`, `dirty`, `model`, `baseUrl`, `effort`, `temperature`, `seed`,
`nodeVersion`, `taskSetVersion` (a hash of every task's id, prompt and seed),
`promptHashes` (sha256 per task), `repeat`, `startedAt`, `finishedAt`,
`label`, `baseline`, the whole-set `summary` (passed, samples, tokens, model
calls, Wilson interval) and the `decision`.

A record with `dirty: true` cannot be reproduced from its commit; quote it
only as a signal. Result files written before 2026-11-30 still load, but they
have no commit and no task-set version, so they are refused as a baseline.

## How to read the interval and the decision

- **Per cell and for the set: a Wilson 95% interval.** With 5 samples per
  cell, 5 of 5 passed is 57 to 100 percent, and 0 of 5 is 0 to 43 percent. A
  single cell at the default repeat count therefore cannot decide anything;
  it is reported as a signal. The set-level interval narrows with the number
  of samples, not the number of cells.
- **Against a baseline: a paired bootstrap over per-task rates.** Both records
  are resampled by the same task indices, 2000 replicates by default with seed
  20261130, so the same two files always give the same interval. The table
  gives each task's baseline rate, run rate and delta; the line below gives
  the mean per-task difference and its 95% interval.
- **The decision** is REGRESSION when the interval lies entirely below zero,
  IMPROVEMENT when entirely above, and NO_CHANGE when it straddles zero (an
  endpoint exactly at zero counts as straddling). With one task the interval
  is degenerate — it is the difference itself — which is honest: one task can
  only say which way it moved. With several tasks, one task moving while the
  others hold leaves the interval touching zero: a NO_CHANGE with a visible
  per-task delta, which is the signal the trade-off asks for.
- **What may be quoted:** the decision with both record paths, both commits,
  the model, the repeat count and the sampling parameters, in the
  `Benchmark run` block of the optimization log entry. A pass rate without
  its record path is an anecdote. A labelled run's exit code is never a gate;
  its record may be quoted as a signal with the label named.
- **What blocks a merge:** a REGRESSION against a baseline produced on the
  parent commit with the same task set and repeat count. Nothing else in the
  exit code does.

## Reproducing a run

Check out the record's `gitCommit`, confirm the tree is clean, set the same
`CLONE_AI_BENCH_MAIN_MODEL`, `CLONE_AI_NATIVE_BASE_URL`, effort, temperature
and seed, and run with the same `--repeat` and `--only`. The new record's
`taskSetVersion` must equal the old one; `npm run bench:compare` refuses
otherwise and says which field differed.
