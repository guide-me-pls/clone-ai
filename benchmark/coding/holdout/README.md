# Sealed holdout slice: SWE-bench-Live MultiLang (JS/TS)

`swe-bench-live-multilang-js-ts-20.json` is a frozen, 20-task external holdout
slice for the coding release gate. It is **not** a Clone AI `CodingDataset`
manifest: the tasks are repository-level issues with their own Docker images
from `SWE-bench-Live/MultiLang`, not self-contained `fixture` / `reference` /
`cases` directories.

## What was frozen

- Source: `SWE-bench-Live/MultiLang`, Hugging Face revision
  `53ffb1204a2772b1715ebd04c73b1eb90fdcf070`, MIT licence.
- 20 tasks: 10 TypeScript + 10 JavaScript, one task per repository, all 20
  repositories distinct.
- Selection rule: `created_at >= 2025-07-01T00:00:00Z`, 1–20 `FAIL_TO_PASS`
  checks, at most 4,000 `PASS_TO_PASS` checks, a nonempty `docker_image`,
  sorted by `created_at` descending then `instance_id` descending, newest 10
  per language.
- `datasetSha256` is SHA-256 over the canonical JSON of the selected
  `[{ instance_id, rowSha256 }]` list sorted by `instance_id`; `rowSha256` is
  SHA-256 over canonical JSON of the full upstream row.
- `holdout` is a Clowder-style sealed proof: `sealedAtMs` is strictly before
  `selectionCutoffMs`, `evaluationCohortSha256` covers the development coding
  manifests listed in `evaluationCohortSources`, and both optimizer-exposure
  flags are `not_exposed`.

The slice is an **external anchor** as well as a sealed local record: the
upstream tasks are public, so do not claim they were private. Do not use these
instance ids or patches to choose prompts, tools, rubrics or candidate builds.

## Running it

The current `npm run bench:coding` runner cannot execute this manifest
directly. Materialize the 20 tasks with the SWE-bench-Live harness
(<https://github.com/microsoft/SWE-bench-Live>), produce a patch for each task
with Clone AI, and convert the per-trial outcomes into a `coding-run` record:

- `dataset.name` = manifest `name`
- `dataset.split` = `"holdout"`
- `dataset.version` = manifest `datasetSha256` (this becomes the proof hash)
- `dataset.holdout` = manifest `holdout`
- `dataset.tasks` = the 20 `instance_id`s
- `protocol.repeat` ≥ 3, `git.dirty` false, a committed `gitCommit`, and a real
  `openai-compatible` provider
- a baseline run on the **same** dataset and repeat count

Then run the deterministic gate:

```sh
npm run bench:coding -- release \
  --baseline "$BASELINE" \
  --run "$RUN" \
  --report benchmark/results/coding/release-gate.json
```

The gate does not run the tasks or fetch the images. The SWE-bench-Live
images are `x86_64`; on this Apple Silicon host, Docker emulation or a Linux
runner is required. A release run is 20 tasks × at least 3 repeats = 60
trials.

## License and attribution

The slice metadata and selection are released under this repository's MIT
licence. The upstream dataset is MIT; each repository's own licence still
applies to its code and test patches. See
<https://huggingface.co/datasets/SWE-bench-Live/MultiLang>.
