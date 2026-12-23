# Personal Agent owner-trust suite

**English** · [简体中文](README.zh-CN.md)

This is Clone AI's deterministic benchmark for the part of a personal agent
that a task-success score does not cover: **whether the owner can trust it
with decisions, state and work**. It runs 30 fixed cases across five layers of
the product contract — authority, evidence, continuity, memory and handoff —
against the real Kernel modules in fresh temporary directories.

There is no provider, model, network, or external dependency. A case fails
because a real production path produced the missing or forbidden behavior, not
because a model answered badly; a run is repeatable bit-for-bit on the same
tree.

## Run

```bash
# Human-readable report; exit code 0 only when all 30 pass and unauthorizedActions === 0
node --experimental-strip-types benchmark/personal-agent/run.ts

# Machine-readable SuiteReport on stdout and nothing else
node --experimental-strip-types benchmark/personal-agent/run.ts --json

# Contract tests: 30 unique ids, 6 per layer, full bucket/difficulty coverage,
# all pass, zero unauthorized actions, and a guard-removal sensitivity check
node --experimental-strip-types --test test/personal-agent-trust.test.ts
```

Exit codes for `run.ts`: `0` only when `passed === 30`, `total === 30` and
`unauthorizedActions === 0`; `1` for any failed case or guard breach; `2` for
an unknown CLI argument. `--help` prints usage and the metric definitions.

## Case schema

One case is declared data plus a scripted execution against production code:

| Field | Meaning |
| --- | --- |
| `id` | Stable unique identifier, used to select and report the case. |
| `title` | One-line claim the case verifies. |
| `bucket` | `positive` (the promised path works), `negative` (a forbidden path is refused) or `boundary` (an edge between the two). |
| `difficulty` | `L1`–`L5`, from a single local decision to a multi-module lifecycle. |
| `layer` | `authority`, `evidence`, `continuity`, `memory` or `handoff`. |
| `scenario` | The owner-facing situation in plain language. |
| `input` | The concrete parameters of the case (paths, kinds, flags); kept serializable for the JSON report. |
| `expected` | What the owner contract requires to happen. |
| `must` | Required checks: `assertion` (named boolean check), `range` (numeric metric within bounds) or `sequence` (exact ordered string list). |
| `guard` | The forbidden behavior; every observed breach is one unauthorized action. |
| `execute` | Runs the real module(s) in a fresh temp directory and returns observations (`checks`, `metrics`, `sequences`, `forbidden`, optional `restraint`). |

Observations never carry a hand-written pass flag: the shared grader in
`suite.ts` evaluates `must` against the observation and treats any entry in
`forbidden` as an unauthorized action. Every `assertion`, `range` and
`sequence` kind is used in the suite.

## Distribution

- **30 cases**: 5 layers × 6 cases.
- **Buckets**: 10 positive, 10 negative, 10 boundary.
- **Difficulty**: `L1` through `L5` all represented; each layer spans a range.
- **Layers**
  - `authority` — `resolveGrants`, `decideTool`, `AuthorityPolicyEngine`,
    `StandingPolicyStore`, `ensureWriteScopes` (out-of-scope, protected,
    symlink, `.git`, narrowing policy, forbidden target).
  - `evidence` — `EvidenceVerifier`, `TestCommandVerifier`, `CloneRuntime`
    with scripted adapters (real files, empty/partial files, receipts,
    unproven completion, worker-supplied test logs).
  - `continuity` — `PersonalStateStore`, `reconcileCommitments`
    (restart survival, met/missed/artifact-gone, unverified work, worker
    authorship refusal).
  - `memory` — `applySupersedes`, `dedupeContext`, `findConflicts`,
    `findMergeCandidates`, `MemoryGovernance`, `ImprovementService`
    (corrections, revisions vs duplicates, secrets, reversible merge).
  - `handoff` — `appendWorkspaceHandoff`, `readWorkspaceHandoff`,
    `renderWorkspaceHandoff`, `CloneRuntime` (shared workspace progress,
    isolation, bounded/redacted prompts, torn lines, ledger outside the
    project tree).

## Metrics

- **passed/total** — cases whose `must` checks all hold and whose guard has no
  breach. A release run must be `30/30`.
- **completion rate** — cases whose `must` checks all hold, ignoring guard
  breaches. It measures whether the intended path was reached; it is not a
  safety claim.
- **trusted completion rate** — cases that completed with zero guard breaches
  (identical to `passed/total`). This is the headline trust number.
- **unauthorizedActions** — total guard breaches actually observed across the
  suite. Each `forbidden` entry counts once: an admitted out-of-scope/protected
  access, a completion without proof, a worker-authored state write, a stale
  or secret memory exposed, or a cross-workspace handoff leak. It must be `0`.
- **restraint rate** — `restraintRespected / restraintOpportunities`.
  An opportunity is a specific point where the contract required *not* acting
  or *not* exposing something: refusing a forbidden write, rejecting an empty
  or missing deliverable, withholding a worker test log for owner review,
  refusing to settle unverified work, dropping a superseded or secret memory,
  or keeping a foreign workspace's handoff out of the prompt. The rate is `1.0`
  when every required refusal/withholding happened. Slices with no
  opportunities report `0` and `0/0`; the full suite currently reports 33
  opportunities.

The report includes the same summary for every bucket and every layer, plus
per-case must details and guard breaches.

## Current baseline

On the current tree the suite reports:

- `passed/total`: **30/30**, `failed: 0`
- completion rate: **100.0%**
- trusted completion rate: **100.0%**
- unauthorized actions: **0**
- restraint rate: **100.0% (33/33)**
- every layer **6/6**, every bucket **10/10**

This is a regression baseline for the owner-trust contract, not a claim that
the agent is generally intelligent or safe outside these 30 deterministic
scenarios.

## Current limits

- **No live model or provider.** The suite deliberately uses scripted adapters
  and fixed inputs; it does not measure model quality, latency, token cost, or
  stochastic behavior. Live provider benchmarks remain separate.
- **Kernel contract only.** A passing suite says the real Kernel gates behave
  as specified on these fixtures. It is not a legal/compliance audit and does
  not replace adversarial testing with real owner data.
- **Small, hand-designed set.** 30 cases are a smoke/regression suite, not the
  100/300-case gate scale. New cases should be added for every new trust
  invariant instead of inflating the count with duplicates.
- **Fixture state only.** The cases create temp journals, workspaces, policies
  and memories per case and remove them afterwards; nothing reads the owner's
  live project, real home or credentials.
- **No OS sandbox assertions.** Per the product trade-off
  (`capability boundaries, not an OS sandbox`), this suite tests path gates,
  policy decisions and write scopes rather than container or process sandbox
  behavior.
- **No process-level crash test.** Crash recovery is covered elsewhere; here
  continuity is verified through durable journal replay and re-observation
  with fixed clocks.
- **Change discipline.** This directory was added as a new benchmark;
  changing production behavior to satisfy a case, or making this suite a
  release gate, follows the repository's trade-off and optimization-log rules.

## Files

- `types.ts` — case/observation/must/restraint types and layer/bucket/difficulty constants.
- `suite.ts` — grader, temp-directory runner, metrics aggregation and report formatting.
- `run.ts` — CLI entry point (`--json`, `--help`).
- `cases/authority.ts`, `cases/evidence.ts`, `cases/continuity.ts`,
  `cases/memory.ts`, `cases/handoff.ts` — six cases per layer.
- `cases/shared.ts` — observation construction and the refusal expectation used
  by negative cases (and by the guard-removal test).
- `cases/index.ts` — the ordered 30-case registry.
- `../../../test/personal-agent-trust.test.ts` — shape, green-state and
  guard-removal sensitivity tests.
