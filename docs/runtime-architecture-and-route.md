# Runtime architecture and learning route

**English** · [简体中文](runtime-architecture-and-route.zh-CN.md)

This page describes the Beta execution boundary and a route for learning from
the code. The product vision is broader; the runtime's job is narrower: keep
authority, memory, evidence and recovery outside replaceable models and
executors.

## The planes

```text
Owner / Main Agent
  intent · proposals · corrections · approval requests
                 |
                 v
Kernel
  Journal · Policy · Approval · Memory · Verification
  Run state · retry · recovery arbitration · completion decision
                 |
                 v
Native worker (in-process)
  per-call path gates · write scopes · risk classes · approvals
  filesystem tools · enabled MCP servers · usage · evidence
```

The Main Agent may be persistent and conversational. A worker assignment is
not a provider session: it receives a bounded WorkOrder, a scoped memory
packet and only the tools its risk class permits. Black-box CLI workers were
removed because they hide their tool loop from the Kernel.

## The native-worker boundary

```text
WorkOrder
  -> policy / capability / approval
  -> Main Agent brief (or template) + Kernel facts + workspace
  -> native worker
       per-call tool gates · budget · deadline · cancellation
       tool events · observed artifacts · exact usage
  <- evidence + verification + Run projection
```

A zero exit or a worker's `completed` message is not completion. The Runtime
verifies the artifact contract and observable evidence independently. A step
that cannot be checked automatically enters `waiting_review` for the owner.

## Memory is Kernel-owned

The Kernel recalls a scoped packet from the local Memory Store, journals the
selected item ids, and injects summaries as background facts. The packet is
rebuilt for every assignment. Workers may propose memory candidates, but only
the Kernel's governance pipeline can promote them; high-confidence, resolved,
non-secret candidates can auto-promote, and the rest stay for owner review.

```text
Memory Store -> Kernel recall -> memory.recalled -> scoped packet
                                             -> native worker
```

## Recovery is external arbitration

The Kernel persists a durable Workspace checkpoint before the first attempt
and uses the Journal plus a fresh Workspace snapshot after an interruption:

| Observation | Decision |
| --- | --- |
| No changes | Rerun in a new worker session |
| Enough added/modified required artifacts | Reconcile observed artifacts; do not rerun |
| Deletion, read-only write, incomplete artifact, or missing checkpoint | Block and escalate to the owner |

Recovery does not depend on a provider's internal session model. A missing
checkpoint is a safety failure, not permission to blindly rerun.

## Workspace concurrency

A Workspace receives an exclusive lease while a WorkOrder is executing. This
serializes reads with writes as well as writes with writes, preventing an
observer from seeing a half-written project. The lease uses an in-process queue
and a SQLite lock, with stale-owner recovery after a supervisor crash.

## Model accounts

Model accounts are model connections, not execution providers. Subscription
OAuth and API-key profiles select which model answers; they do not grant tools
or bypass policy. Routing is local-first and records the selected profile and
attempts.

## Structured JSON diagnostics

Failures are stable JSON-shaped reports with a coarse category, normalized
signature, provider/agent identity, and redacted detail. The owner can edit
`<dataDirectory>/outcomes/failures.json` to add error patterns and guidance;
that file changes diagnostics, not authority. Categories distinguish launch,
timeout, authentication, input, network, artifact, unexpected-side-effect and
recovery failures.

## Learning route

| Step | Goal | Proof |
| --- | --- | --- |
| A1 | Kernel state, policy, verification and Journal | replay and invariant tests |
| A2 | Native worker tool boundary | path, scope, risk, approval and artifact tests |
| A3 | Durable interruption arbitration | checkpoint, partial-output and recovery tests |
| A4 | Workspace concurrency safety | competing assignment and stale-lock tests |
| A5 | Model accounts and local-first routing | subscription/API profile and routing tests |
| B | Main Agent proposal surface | agent tools can propose but not approve or complete |
| C | Personal state plane | owner-governed goals, commitments, situations and memory |

## What is intentionally not promised

- A worker's prose is not evidence of completion.
- A model account does not grant authority or contain a tool grant.
- A crash with unknown Workspace side effects is not automatically retried.
- OS-level sandboxing is not a product requirement; the execution contract is
  the per-call tool boundary.
- Cross-device sync and a hosted service are not part of the Beta runtime.

For the detailed WorkOrder contract see [Work orders and the native worker](work-orders-and-pi.md).
For execution providers see [Execution providers](coding-cli-adapters.md).
For the end-to-end path see [Query execution flow](query-execution-flow.md).
