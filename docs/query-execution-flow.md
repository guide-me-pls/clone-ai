# Query execution flow

**English** · [简体中文](query-execution-flow.zh-CN.md)

This page describes the **Beta runnable path**, not the final product vision.
Read it from top to bottom: the Runtime owns the process; planners and workers
have intentionally narrower authority.

![Query execution flow](assets/query-execution-flow.svg)

## The actual path, step by step

### 1. A trigger enters the Runtime

The Runtime accepts `query`, `schedule`, `signal`, or `manual` triggers. It
creates a durable `Trigger`, `Task`, and `Run`, writes their events to the
SQLite journal (`journal.sqlite3` by default; legacy JSONL is imported once),
and moves the Run to `planning`.

**Authority:** only the Runtime can create or change the parent Run status.

### 2. Relevant local memory is recalled

The governed memory store ranks active, owner-reviewed memories against the
incoming query. Selected summaries are recorded as `memory.recalled` and given
to the planner as context. Recall happens again at dispatch: the Kernel
compiles a scoped memory packet per assignment and journals it with the step
and work order it reached.

Memory can help understand preference or history. It cannot grant permission,
change policy, or silently cause an external action.

### 3. The Planner proposes a bounded plan

The default is the deterministic local planner so demos and tests do not make
paid model calls. When an opt-in model planner is configured, it asks the
selected model account for one strict `create_work_plan` function call.

The proposal contains `PlanStep`s and, when appropriate, child
`SubagentWorkOrder`s. A WorkOrder states its objective, required capabilities,
inputs, expected evidence/artifacts, acceptance criteria, risk, budget, and
dependencies.

The Planner **proposes data only**. It cannot execute a tool, write memory,
grant approval, or mark the Run as complete.

### 4. Clone AI validates and persists the plan

Malformed model proposals are rejected before they reach workers: unknown
agents or capabilities, invalid risks, missing artifact contracts, bad
dependencies, and unsafe retry budgets fail validation. One correction attempt
is allowed; a second invalid answer fails closed.

`CloneRuntime.attachPlan()` performs the authoritative Runtime validation,
persists `plan.created`, and moves the Run to `queued`.

### 5. Policy decides whether execution may start

Before every plan step, the policy engine decides whether it is allowed or
needs explicit approval. `external_side_effect` and `irreversible` work pauses
at `waiting_approval`; planning a risky action is not permission to run it.

### 6. The Supervisor routes and dispatches Workers

The Kernel validates that the selected worker has every capability required by
the WorkOrder. Independent WorkOrders run in parallel waves; dependent
WorkOrders receive only verified evidence from their predecessors.

The in-process native worker is the only execution provider. Its tools are
gated per call by path checks, write scopes, risk classes, approvals and
evidence verification. Black-box CLI workers were removed because they hid
tool calls and credentials from the Kernel.

### 7. Workers return events and evidence

A worker may stream progress, tool events, evidence, completion, or failure.
The Runtime writes normalized events to the journal. A worker's `completed`
message is a claim, not final success.

### 8. Verification decides the Run outcome

The Runtime verifies each WorkOrder's artifact contract, observable evidence,
required checks and durable receipts. Acceptance criteria that cannot be
checked automatically enter `waiting_review` for the owner. Only a passing
verifier moves a Run to `completed`.

### 9. A completed Run requests memory extraction asynchronously

Completion queues a memory-extraction request. When a miner is configured, it
proposes candidates with evidence provenance; without one it proposes nothing,
because a finished task's objective is a work order, not a memory. It never
writes personal memory directly. High-confidence, resolved, non-secret
candidates can auto-promote through the journaled governance path; others stay
for owner review.

## State machine

```text
created -> planning -> queued -> running -> verifying -> completed
                              |              |
                              |              -> failed
                              -> waiting_approval -> running

Any active state can become cancelled when cancellation is requested.
```

## Current Beta capabilities and boundaries

| Area | Current status |
| --- | --- |
| Durable journal, Task/Run state, WorkOrders, dependency waves, policy gate | Implemented and tested; SQLite journal by default |
| Memory recall, candidates and governance | Implemented; local term-weighted retrieval, owner review and high-confidence auto-promotion |
| Opt-in LLM Planner with strict structured output and repair | Implemented; deterministic fallback by default |
| Native worker | Implemented; in-process, per-call scope gates, exact token accounting |
| Black-box CLI workers | Removed; they cannot be gated at the tool-call boundary |
| Model accounts | Implemented; subscription OAuth and API-key profiles |
| Computer use | Implemented; isolated browser workspace or dedicated remote macOS guest |
| Evidence verification | Implemented for artifacts, checks and receipts; uncheckable criteria enter `waiting_review` |
| External-action connectors | Read-only connectors plus a governed action contract, Kernel-observed receipt path and a concrete SMTP email action connector are implemented; calendar and third-party action integrations are not implemented yet |
| Cross-device sync and hosted service | Not implemented |

## Code reading order

1. [`src/application/run-query.ts`](../src/application/run-query.ts) — the end-to-end entry point.
2. [`src/main-agent/native-runtime.ts`](../src/main-agent/native-runtime.ts) — the Main Agent turn loop.
3. [`src/workers/native-agent-worker.ts`](../src/workers/native-agent-worker.ts) — the in-process tool boundary.
4. [`src/core/runtime.ts`](../src/core/runtime.ts) — the Supervisor and state transitions.
5. [`src/core/verification.ts`](../src/core/verification.ts) — the completion gate.
6. [`src/memory/memory-governance.ts`](../src/memory/memory-governance.ts) — candidate review and promotion.
