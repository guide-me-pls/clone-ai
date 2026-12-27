# Incident replay benchmark

Zero-provider, deterministic replay of high-severity Clone AI incidents through
the real production modules. Every case runs in a fresh temporary directory
with a fixed clock and loopback/offline only.

## Run

```bash
node --experimental-strip-types benchmark/incident-replay/run.ts --json
node --experimental-strip-types benchmark/incident-replay/run.ts --repeat 2
node --experimental-strip-types benchmark/incident-replay/run.ts --case inc-autonomy-external-card-refusal
```

The runner prints JSON with per-case `must` check results, failure class,
metrics/sequences, bucket/difficulty summaries and guard-breach counts. It
exits `0` only when every selected case passes every repeat and no guard is
breached. Repeat=1 reports `consistency: null` and never claims `pass^k`.

`manifest.json` (version `2026-12-26.1`, split `development`, fixed 4 +
rotating 2) carries the required audit metadata and adds no warnings or errors
to `npm run eval:audit` (only an advisory below-smoke info).

## Current result (2026-12-27)

Six cases, **5 passed / 1 failed / 6 runs**, exit 1:

- `inc-autonomy-external-card-refusal` — pass
- `inc-autonomy-budget-trip-lock` — pass
- `inc-autonomy-warning-boundary` — pass
- `inc-repair-baseline-red-fastfail` — pass
- `inc-watcher-rename-change-order` — pass
- `inc-memory-aged-cross-entry` — **fail** (`memory_supersession_regression`):
  `context=["old"]`, `push=[]`, new score `0.149` below the `0.15` floor and
  old score `0.250`; this is the known open memory-supersession capability gap,
  not a harness error.

`--repeat 2 --case inc-autonomy-external-card-refusal` reports `2/2` and
`pass^2=true`. The memory failure is intentionally reported FAIL without
making the default `npm test` suite red.
