# Incident cassettes

[简体中文](incident-cassettes.zh-CN.md)

An incident cassette is a recorded failure cut into a file the regression gate
can replay. It carries the plan step exactly as the run recorded it, the
evidence that step produced, the files the evidence pointed at, the verdict
the incident deserves on a correct tree, and the reference to the incident it
came from. The gate replays every cassette through its own verdict suite,
offline, and records the replayed verdict in the baseline under
`cassette/<id>`; a change in either direction fails with `behavior_changed`
until it is reviewed.

The trade-off that introduced them is item 7 of the 2026-11-30 entry in
[`trade-offs.md`](../architecture/trade-offs.md): the gate gains a routing
suite and cassettes cut from real incidents, each carrying the incident it
came from.

## Where they live

- Shipped cassettes: `benchmark/gate/cassettes/*.json`, one cassette per file,
  loaded by `npm run gate`. Only content that is already public in this
  repository belongs here.
- A cassette cut from a real run: `~/.clone/cassettes/<id>.json` by default,
  next to the journal and outside the repository. Only its digest may be
  quoted in a document or a log.
- The builder and the replay: `src/eval/cassette.ts`. The replay is the
  verdict suite from `src/eval/regression-gate.ts` with nested workspace
  paths allowed, because a cassette's locators are the ones the run produced.

## Shape

```json
{
  "schemaVersion": 1,
  "id": "fa36a720-directory-paths-are-not-file-promises",
  "title": "定位 clone-ai 源码仓库与「工作目录」设置实现",
  "incident": {
    "runId": "fa36a720",
    "traceId": "fa36a720",
    "date": "2026-11-19",
    "logEntry": "\"/Users/user/.clone\" was promised but does not exist on disk; …"
  },
  "plan": { "steps": [ { "id": "…", "title": "…", "instructions": "…", "risk": "read_only", "acceptanceCriteria": [] } ] },
  "workspace": { "out/report.md": "done\n" },
  "evidence": [ { "stepId": "…", "kind": "observation", "summary": "…", "locator": "out/report.md" } ],
  "expectedVerdict": "pass",
  "labelSource": "agent",
  "note": "…",
  "digest": "sha256 over the cassette without this field"
}
```

- `incident` is required. A file without `runId`, `traceId`, `date` and
  `logEntry` is refused by the loader, before anything is replayed: a verdict
  with no incident behind it is a fixture, and the verdict suite already has
  those. Where only a run-id prefix is public, the prefix is the reference and
  the note says so.
- `expectedVerdict` is the verdict the incident deserves on a correct tree,
  not the verdict the system gave on the day. `fa36a720` was failed wrongly,
  so its cassette expects `pass`; `560e7a43` produced no evidence because the
  worker aborted, so its cassette expects `fail`.
- `labelSource` says who wrote `expectedVerdict`. It is `agent` for every
  shipped cassette: the owner has labeled nothing yet, and the field exists so
  that a later owner label can be told apart from an agent's judgment.
- `digest` is checked when the file is loaded. An edited cassette is refused;
  rebuild it instead of editing it.
- Workspace keys are clean relative paths. An absolute path, a `..` segment or
  a Windows separator is refused.

## Cutting one

```
npm run traces -- export
npm run traces -- cassette --run <runId> --expect pass|fail [--out <file>] [--workspace <dir>]
```

`--expect` is required unless the exported trace carries an owner label; when
both exist they must agree, because a cassette may not contradict the one
person who saw the run. `--workspace` names the directory the evidence
locators were read from: every locator inside it is read into the workspace
map and rewritten relative to that root, and a locator outside it is dropped
and reported, never rewritten into a path the gate could open.

Hygiene is part of the builder, not a review step:

- home directories become `~` — this machine's, and `/Users/<name>`,
  `/home/<name>` and `C:\Users\<name>` for any user;
- email addresses, phone numbers and payment cards are redacted;
- anything that looks like a key or a token refuses the whole cassette with
  exit code 1 and names the field: `Refused: evidence[0].summary: matches the
  GitHub token pattern; a cassette never carries a credential.`

The command prints the replay verdict next to the expectation. A cassette
whose replay differs is red on the current tree: that is the cassette the
repair lane needs, and it is visible before anyone proposes it.

## What the gate prints

```
  routing   40 cases · agreement 100% · falseDirect 0 · falsePlan 0
  cassette   2 cases · agreement 100% · falsePass 0 · falseFail 0
  audit      5 records · 4 labeled · 4 fixture labels · fixture agreement 100% · …
```

The routing suite replays `routeTask`, `buildFallbackPlan` and
`isReadOnlyRequest` over `benchmark/gate/routing-cases.json`. Every case
carries `provenance: { kind, ref }`: `agent` names the test or trade-off that
first pinned the behavior, `incident` names the entry that documents the
recorded run, and `owner` is refused by the loader because the owner has
labeled nothing yet. `falseDirect` counts a request that needed a worker but
was answered directly; `falsePlan` counts a trivial request sent to a worker.

The audit line is the same honesty rule applied to labels. The committed
`audit-cases.jsonl` was written with the rule, so each of its labeled records
says `labelSource: "fixture"` and the line reads *fixture agreement*. A file
passed with `--audit` earns the word *owner* only when every label in it
carries `labelSource: "owner"`; otherwise the gate prints the agreement
without the word and a note saying how many labels carry no provenance.

## The shipped cassettes

| id | incident | source of the content | expected |
| --- | --- | --- | --- |
| `fa36a720-directory-paths-are-not-file-promises` | run `fa36a720`, 2026-11-19 | the real `plan.created` step, already in `test/regression/verifier-real-plan.test.ts`; the failure summary in `trade-offs.md` | `pass` |
| `560e7a43-prose-path-is-not-a-required-input` | runs `560e7a43`, `5909c705`, `87c526d5`, 2026-11-18 | the step from `test/regression/native-missing-input.test.js`; the failure text in `trade-offs.md` | `fail` |

## Known gap: a home replaced by `~` can split a spaced path

Replacing `/Users/user/Documents/Clone AI/.clone` with
`~/Documents/Clone AI/.clone` re-creates the very defect the `fa36a720`
incident fixed: the absolute-path pattern in `extractFileExpectations` starts
at `/`, so the tilde form is left to the bare pattern, which reads
`AI/.clone` as a promised file and the verifier fails a correct report. The
shipped cassette therefore keeps the `/Users/user` placeholder that the
repository already publishes, and pins the fixed incident rather than this
open one. A cassette cut from a real trace applies the `~` replacement and
prints the replay verdict, so the difference is visible before it is
proposed. The fix belongs to `src/core/verification.ts` and, under AGENTS.md
rule 4, to the repair lane; the reproduction is one call:

```
extractFileExpectations({ …, instructions: "已知数据目录 ~/.clone，日志里出现项目运行目录 ~/Documents/Clone AI/.clone。" })
// [{"path":"AI/.clone","mustContain":[]}]
```
