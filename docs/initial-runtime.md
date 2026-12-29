# Runtime overview

**English** · [简体中文](initial-runtime.zh-CN.md)

This is the beta runtime overview for `clone-ai`. It is a local control plane
for a personal digital twin, not a chatbot and not a hosted web product. It
uses an opt-in LLM Planner while keeping its deterministic local fallback, and
it establishes the supervision boundary that connected agents and workers must
obey.

```text
Desktop shell
  -> local Clone AI daemon
      -> trigger -> Task + durable Run -> plan
      -> policy gate -> child-agent work orders -> evidence
      -> independent verification -> memory-extraction request
```

## What works now

| Capability | Current behavior |
| --- | --- |
| Trigger ingress | Accepts `query`, `schedule`, `signal`, and `manual` triggers. |
| Task and Run | Creates a durable `Task` and `Run`; neither is an agent session. |
| Event journal | Uses the SQLite journal (`journal.sqlite3`) by default and rebuilds runtime state by replay; legacy JSONL journals are imported once and remain available as a compatibility fallback. |
| Policy gate | Allows local and reversible work by default; pauses external and irreversible work for exact approval. |
| Child-agent work orders | A plan step can dispatch bounded child work orders in parallel waves, then release dependent review work only after prerequisites return evidence. |
| Supervision | Child agents cannot change parent status, bypass policy, commit memory, or close a Run. They can only stream progress, evidence, failure, and an explicit local completion signal. |
| Durable recovery | Child-agent dispatch, progress, evidence, completion, and failure are journaled. A resumed Run skips work orders that already completed with evidence. |
| Verification | The Runtime independently checks that every planned step has observable evidence before it completes a Run. |
| Memory pipeline | A verified Run requests memory extraction asynchronously. A configured miner proposes candidates; high-confidence, resolved, non-secret candidates can auto-promote through the journaled governance path, while lower-confidence or unresolved candidates stay for owner review. It cannot write durable personal memory directly. |
| Desktop client | A native local companion starts the daemon as a supervised child process and exposes conversation, schedules, workbench, agents, memory, models, tools, permissions, context, situation and audit surfaces. macOS ships a self-contained app; Windows ships a Tauri preview build. |
| Model accounts | Supports subscription OAuth import and API-key profiles for OpenAI-compatible, Anthropic, Gemini, Kimi, GLM and Magpie endpoints, with local-first routing and recorded attempts. |
| Computer use | Uses an isolated browser workspace or a dedicated remote macOS guest through the `computer-use` MCP server. |
| Evaluation | Includes deterministic owner-trust, incident-replay, desktop-UI, coding, memory, grounding, integrity, persistence and UI suites, plus the eval-asset audit and offline regression gate. |

## Verification commands

Requires Node.js 26 or later.

```bash
npm install --ignore-scripts
npm run typecheck
npm run gate
npm run eval:audit
npm run product:check
```

`npm run product:check` runs typecheck, the offline regression gate, test lint
and the full unit suite, and writes an auditable readiness record under
`.clone-ai/product/`. The deterministic suites cover the supervision sequence:
parallel child work orders, evidence-based verification, approval before
external side effects, and memory extraction kept separate from completion.

The local journal defaults to `.clone-ai/journal.sqlite3`; a legacy
`.clone-ai/journal.jsonl` is imported once. Set `CLONE_AI_DATA_DIR` to use
another local directory.

## Desktop client

`clone-ai` is an installed local desktop companion, not a website. The macOS
client is a self-contained Swift/WebKit app that starts the bundled Node.js
runtime as a supervised child process, waits for its dynamic loopback address,
and opens the work surface in a native window. The Windows Tauri client is a
preview build that uses the same supervised-sidecar contract. The runtime
remains a local daemon; it is not moved into the UI process.

Run `npm run desktop:build` to create the directly runnable Windows preview
executable at
`apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/clone-ai-desktop.exe`.
On Apple Silicon macOS, `npm run desktop:mac:build` creates the self-contained
`dist/Clone AI.app`, zip and dmg. The installer, notarization and remaining
native hardening remain beta hardening work; the macOS shell already provides a
menu bar status item, owner-decision notifications and a global shortcut.
The assets in `apps/desktop/ui/` are internal to the installed window. There is
no supported browser preview or browser product surface.

```text
apps/desktop/                 installed client boundary (macOS Swift + Windows Tauri preview)
  ui/                         internal desktop app WebView assets

src/
  application/                query entry points, owner notifier, verification
  core/                       journal, policy, supervisor, verification
  main-agent/                 Main Agent loop, tools and prompts
  workers/                    native worker and provider clients
  connectors/                 observations and the governed action contract
  memory/                     asynchronous memory-candidate pipeline
  companion-server.ts         loopback desktop runtime API
```

## Runtime invariants

1. The Runtime, not an agent, owns Task and Run status.
2. A child work order is not a Task and has no independent authority.
3. Every child output is evidence or a claim, never an accepted result by
   itself.
4. An external action cannot pass the default policy without exact approval.
5. A Run becomes `completed` only after verification passes.
6. Memory extraction remains separate from task completion and cannot write
   durable personal memory directly.
7. Replaying the Journal rebuilds completed work orders and Runs after restart.

## Known beta gaps

- The governed action-connector contract, Kernel-observed receipt path and a
  concrete SMTP email action connector are implemented through `connectors.json`
  `actions`; calendar and third-party action integrations remain unwired.
- Notarized distribution and a finished installer; the macOS shell already
  provides a menu bar status item, owner-decision notifications and a global
  shortcut.
- Cross-device sync and a hosted service.
- Broader provider/connector coverage and production hardening.

Beta hardening focuses on connectors, packaging and real-work verification. See
[Runtime architecture and route](runtime-architecture-and-route.md).
