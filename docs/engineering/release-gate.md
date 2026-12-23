# Release gate

**English** · [简体中文](release-gate.zh-CN.md)

The release gate is a deterministic check over a completed coding run. It is
not a score and it does not call a model. A release claim is ready only when
every condition below holds:

- the dataset split is `holdout`, not `development`;
- at least 20 tasks ran;
- every task ran at least 3 repeats;
- the measured commit is known and the tree is clean;
- the provider is `openai-compatible`, not the scripted smoke provider;
- every task is qualified and there are no infrastructure errors;
- pass@1 is at least 95%;
- a baseline is present, its dataset name/version and repeat match, and no task
  regresses against it.
- the dataset carries a holdout proof that shows independence: its
  `datasetSha256` equals the measured dataset version, it does not reuse the
  evaluation cohort, it was not exposed to candidate or rubric selection, and
  it is either sealed before the selection cutoff or time-fresh after it.

## Holdout proof

The proof lives beside the dataset in the run record:

```json
{
  "holdout": {
    "kind": "sealed",
    "source": "SWE-bench-Live/MultiLang@53ffb1204a2772b1715ebd04c73b1eb90fdcf070",
    "owner": "owner:local",
    "datasetSha256": "deb8fc96f476be2238d60eec6df9216f679be3a9368dd75b42dd0f4bfdf90dd8",
    "evaluationCohortSha256": "4b4cda897f12e64d747ed62da7e2d5fe46e1ca88b0cf05f886d6c785bd7e7155",
    "selectionCutoffMs": 1797922019771,
    "sealedAtMs": 1797918419771,
    "optimizerExposure": {
      "candidateSelection": "not_exposed",
      "rubricSelection": "not_exposed"
    }
  }
}
```

For `kind: "sealed"`, `sealedAtMs` must be strictly less than
`selectionCutoffMs`. For `kind: "time_fresh"`, supply `window.startMs`
strictly greater than `selectionCutoffMs` (and no `sealedAtMs` requirement).
The proof follows Clowder AI F267's decision-proof conditions. The gate treats
a missing proof, a reused evaluation cohort, exposure to candidate or rubric
selection, a late seal, or a stale time-fresh window as blockers. The manifest
may omit `holdout` for development datasets; a development manifest that
carries one is rejected when loaded.

`benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json` is a frozen
20-task JS/TS slice from `SWE-bench-Live/MultiLang` with a sealed proof. It is
repository-level tasks and needs the SWE-bench-Live adapter; see that
directory's README.

## Run

```sh
npm run bench:coding -- release \
  --baseline "$BASELINE" \
  --run "$RUN" \
  --report benchmark/results/coding/release-gate.json
```

Exit `0` means ready, `1` means blocked, and `2` means the input could not be
read. The report is the gate result, not a second benchmark run.

## What it does not prove

The gate cannot create an independent holdout, hide task exposure, verify a
timestamp or source claim by itself, or replace a human release owner. The
proof fields are declarations checked for internal consistency; keep the
selection record and exposure history with the source. It also does not prove
that the model is good; it proves that this measured run satisfies the release
contract. A development run, a one-task run, or a dirty tree is an exploratory
result, not a release.
