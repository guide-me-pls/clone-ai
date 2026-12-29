# Execution providers (Beta)

**English** · [简体中文](coding-cli-adapters.zh-CN.md)

Clone AI has one execution provider: the in-process **native worker**. Black-box
CLI workers (Claude Code, Codex, Pi CLI, opencode) were removed because they
hide tool calls and credentials from the Kernel. A CLI can report success
without exposing what it read, wrote, or sent; the Kernel cannot audit or gate
that internal tool loop.

## Current boundary

```text
WorkOrder -> policy + capability + approval
  -> Native worker (in-process)
       per-call path gates · write scopes · risk classes · approvals
       tool events · usage · evidence
  <- observed artifacts + verification + Run state
```

Every tool call is checked at the moment it is made. A `read_only` step never
receives a write tool; every write step must carry a `files` write scope; path
checks resolve symlinks; protected locations are refused; and external or
irreversible actions require the policy gate. Tool capability boundaries are
the execution contract.

Model accounts are not execution providers. Subscription OAuth and API-key
profiles only choose which model answers; they do not grant tools or bypass
policy.

## Adding another provider

A new provider must implement the same auditable boundary, not wrap a black
box:

- expose every tool call and its arguments to the Kernel;
- honor per-call path, write-scope, risk and approval checks;
- report exact token usage and structured failure categories;
- produce evidence the Runtime can verify independently;
- never let the provider write durable memory or close a Run.

## Recovery and workspace safety

Workspace checkpoints and diffs are observed by the Kernel, not trusted from
provider text. Interrupted or failed work with uncertain external effects is
not automatically replayed; the owner reviews it. A Workspace uses an exclusive
lease during a WorkOrder so concurrent workers cannot overwrite each other or
observe a half-written project.

## Failure JSON

Failures use stable categories such as `launch_failed`, `timeout`,
`nonzero_exit`, `no_artifact`, `missing_credential`, `missing_input`,
`permission_denied`, `network`, `partial_side_effect`,
`unexpected_side_effect`, `recovery_blocked`, and `unknown`. Reports carry
provider/agent identity, a normalized signature, and redacted detail; the
diagnostic file is never execution authority.

## Verified boundary

Deterministic tests cover workspace artifacts, claims without writes, missing
commands, deadlines, environment isolation, failure categories, checkpoint
arbitration, workspace locking, and cross-provider corroboration. The default
suite makes no paid provider request.
