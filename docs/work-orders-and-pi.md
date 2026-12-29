# Work orders and the native worker

**English** · [简体中文](work-orders-and-pi.zh-CN.md)

This page keeps the historical filename, but the execution boundary has
changed: the in-process native worker is the only execution provider. Pi,
Claude Code, Codex, and opencode CLI workers were removed.

## WorkOrder contract

A `SubagentWorkOrder` declares:

- objective, inputs, and acceptance criteria;
- required capabilities and an optional routing hint;
- expected artifacts;
- risk class and execution budget;
- dependency edges and retry limit.

The Main Agent or planner may propose this object. The Kernel validates the
DAG, risk, budgets, artifact contract, capabilities, and approval requirements
before anything is dispatched. A Worker cannot modify the WorkOrder or close
the parent Run.

## One boundary for every WorkOrder

```text
WorkOrder
  -> Kernel policy / capability / approval
  -> native worker (in-process)
       per-call scope gates · timeout · cancellation
       tool events · observed artifacts · usage
  <- evidence + verification + Run projection
```

The native worker does not hide its tool loop. Every read, write, command and
MCP call is checked against the step's declared scope and risk class. A zero
exit or a worker's `completed` message is not completion; the Runtime verifies
the artifact contract and evidence independently.

## Recovery after a crash

The supervisor persists a Workspace checkpoint before the first attempt. If a
process dies or the supervisor restarts while a WorkOrder is running, the
Kernel compares that checkpoint with the current Workspace:

- no change -> rerun in a new session;
- enough added/modified required artifacts -> reconcile the observed artifacts
  and avoid repeating the work;
- deletion, unexpected write, incomplete artifact, or missing checkpoint ->
  emit a structured recovery failure and wait for owner intervention.

Recovery is an external arbitration decision, not a request for the Agent to
remember where it was.

## Workspace concurrency

Ready WorkOrders may be planned together, but execution against one Workspace
uses an exclusive lease. This prevents two workers from concurrently modifying
the same project and prevents a reader from observing a write halfway through.
The lease is process-local queueing plus a SQLite lock that the OS releases
when a process dies.

## Failure JSON

Failures use stable categories such as `launch_failed`, `timeout`,
`missing_credential`, `missing_input`, `network`, `partial_side_effect`,
`unexpected_side_effect`, and `recovery_blocked`. The report includes a
normalized signature and redacted detail. Independent providers failing with
the same diagnostic category corroborate a task/environment obstacle, so the
Kernel stops spending attempts on it.

## Code map

```text
src/core/contracts.ts
  WorkOrder, RuntimeAdapter, normalized events, failure/recovery payloads

src/core/runtime.ts
  policy, DAG waves, workspace recovery arbitration, verification

src/core/workspace-evidence.ts
  snapshots, diffs, durable JSON checkpoints

src/core/workspace-lock.ts
  exclusive Workspace lease and stale-owner recovery

src/workers/native-agent-worker.ts
  in-process tool boundary, per-call gates, observed evidence

src/main-agent/native-runtime.ts
  Main Agent turn loop and tool dispatch
```
