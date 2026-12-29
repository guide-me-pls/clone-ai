# clone-ai

> **A local-first runtime for a personal digital twin.**
>
> **One person. Persistent context. Safe execution. Outcomes that can be proved.**

**English** · [简体中文](README.zh-CN.md)

`Status: Beta` · `License: MIT` · `Core: TypeScript + Node.js + Python`

Deployment: [Desktop app (macOS app / Windows preview)](apps/desktop/README.md) · [WhatsApp phone channel (manual setup)](docs/usage/mobile-whatsapp.md)

**Naming:** 云舟（Cloudark）is the public name of Clone AI's orchestrator. Internal identifiers such as `main-agent` and `/api/main-agent` keep their historical names.

---

## Execution and safety boundaries

- The only executor is the in-process native worker. Its tools are gated per call: reads may reach any readable location on this computer except protected locations (credentials, browser profiles and Clone AI's own audit trail); every write step must carry a `files` write scope, the policy engine checks it and may require approval, and no folder — including the workspace — is writable by default. Path checks resolve symlinks. A step's declared risk caps which tools it is offered: a `read_only` step is never given a write tool. Execution safety is enforced by tool capability boundaries, path gates, write scopes, risk classes, approvals and evidence verification.
- External or irreversible actions require an exact owner approval and a configured governed action connector. The action-connector contract, Kernel-observed receipt path and a concrete SMTP email action connector are implemented; calendar and third-party action integrations are not wired yet.
- Acceptance criteria that cannot be checked automatically enter `waiting_review` for the owner to inspect and accept or reject in the desktop conversation or under 审计与轨迹 → 运行记录.
- Scheduled occurrences live in `schedules.sqlite3`; an existing `schedules.json` is imported once and retained as a backup. Interrupted occurrences with unknown effects require review rather than automatic retry.
- Memory and audit data remain in local Markdown/SQLite without application-layer encryption or complete erasure. Hiding a session or archiving memory is not deletion; remote model requests can send context to the model provider.
- Task-run memory mining proposes nothing unless `CLONE_AI_MEMORY_MINING=all` selects the model miner: a finished task's objective is a work order, not a memory, and the extraction marker records `count: 0`. With a miner, it runs through the configured endpoint and costs one model call; a failed extraction stays pending instead of being treated as an empty result.
- Cancellation fences later journal writes and asks the worker to stop, but process termination is best effort, not proof that no external change occurred.
- Interrupted or failed work is not automatically replayed when an external step was involved, because an unchanged workspace cannot prove that no external action happened.
- Optional SMTP daily reports use a durable delivery record; unknown outcomes require checking the mailbox before a retry or dismissal. SMTP acceptance is not proof of delivery. Remote SMTP requires TLS; credentials in `reporting.json` are still stored in plaintext.
- Cloudark cannot authorize software installation or directly save model-proposed goals, commitments, or boundaries from a quoted conversation. Independent owner review for those structured proposals is not implemented; reviewed memories can still be entered manually.

## Why clone-ai?

Today's AI is capable, but it is mostly forgetful. Every new chat starts from a prompt;
the person becomes the system that carries context, remembers commitments, compares
options, coordinates tools, checks results, and decides what can safely happen next.

clone-ai is an attempt to move that durable work into a system the person owns. It is not
an avatar and not an assistant that only mimics a voice. It is a personal digital twin
that maintains continuity across projects, planning, communication, learning, personal
administration, and the digital parts of daily life.

> **A personal AI becomes useful when it carries a person's state forward—not when it
> merely imitates that person's tone.**

| A disposable AI session | A personal digital twin |
| --- | --- |
| Starts from a prompt | Starts from an owned, evolving personal state |
| Optimizes one response | Maintains goals, commitments, and consequences over time |
| May claim success | Produces evidence and requires verification |
| Has provider-owned memory | Has user-governed memory with provenance and deletion |
| Waits for commands | Finds opportunities, prepares options, and acts only within explicit authority |

## What it does

| Capability | What it means |
| --- | --- |
| **Personal continuity** | Keeps goals, commitments, preferences, current situations, and reviewed memory coherent across sessions and providers. |
| **Query to outcome** | Turns a request into options, a durable task graph, bounded execution, verification, and a readable work receipt. |
| **Opportunity detection** | Notices deadlines, conflicts, neglected goals, and useful time windows; proposes the next best action without silently taking it. |
| **Policy-governed autonomy** | Separates observation, inference, preparation, approval, execution, and verification. A prediction is never permission. |
| **Evidence-backed delivery** | Treats an artifact, external effect, test, receipt, or approval as evidence—not an agent's self-reported confidence. |
| **Replaceable execution** | Keeps execution behind a governed worker boundary; the in-process native worker is the only execution provider, with connectors and local automations planned. |
| **Owner-controlled model routing** | Keeps one ordered, local-first list of OpenAI-compatible model profiles; escalates only on a retryable failure before visible output and records which profile and attempts answered. No hidden price oracle. |
| **Visible context ledger** | Splits each turn's context budget into charter, instructions, briefing, memory, skills, history, tools and the user message, and records compaction before/after tokens. |
| **Subagent handoff ledger** | Completed workers append a bounded record to a per-workspace file under the clone home; later subagents receive it as untrusted background data without a message bus or project-tree pollution. |
| **Owner-trust evaluation** | A deterministic 30-case suite over authority, evidence, continuity, memory and handoff, plus a methodology audit and exact paired statistics. |

## Where it sits

clone-ai sits above applications, tools, and execution providers. It does not
fork, embed, or treat any one provider as a subordinate agent. clone-ai owns
personal continuity, policy, memory, planning, and verification; the native
worker contributes bounded execution capability only.

```text
You
  -> clone-ai: state, planning, policy, verification
       -> native worker (in-process, per-call scope gates)
       -> files / Git / configured MCP servers / isolated computer-use workspace
       -> local schedules and maintenance scripts
```

## Execution providers

These are execution integrations, not sources of identity, memory, or authority. Every
provider is reached through the same `RuntimeAdapter` contract and receives only the
context and capability grant necessary for an assignment.

| Provider | Intended responsibility | Integration status |
| --- | --- | --- |
| **Native worker** | In-process loop with per-call scope gates; filesystem tools plus any enabled MCP servers, reporting exact token usage. | Built in; set `CLONE_AI_NATIVE_MODEL` and `CLONE_AI_NATIVE_BASE_URL` |

Black-box CLI workers (Claude Code, Codex, Pi CLI, opencode) were removed: a CLI hides its tool calls and credentials from the Kernel. Adding another provider means implementing the same guarantees, not adding a command line.


## Start here

clone-ai is in **Beta**: a local-first desktop agent for one person. The local daemon,
native desktop client, persistent memory, task planning, policy gates, verification,
model accounts, native worker, computer-use and evaluation suites are implemented and
usable for real local work. macOS ships a self-contained app; Windows ships a Tauri
preview build. APIs, packaging and provider integrations may still change during beta.
Clone the repository to follow or contribute to the design:

```bash
git clone https://github.com/guide-me-pls/clone-ai.git
cd clone-ai
```

Then read [Architecture](#architecture), [Roadmap](#roadmap), the
[desktop application](apps/desktop/README.md), and the
[runtime overview](docs/initial-runtime.md). To build and run the
desktop product from source:

```bash
npm install --ignore-scripts
npm run product:check
npm run desktop:dev
```

For a release claim, run `npm run bench:coding -- release --baseline <file> --run <file>`; it requires an independent holdout and blocks on any per-task regression. See [Release gate](docs/engineering/release-gate.md).

For the complete current path from a user request to verified completion, see
[Query execution flow](docs/query-execution-flow.md). The opt-in model planner
and its safety boundary are documented in [LLM Planner](docs/llm-planner.md).
The native worker boundary is documented in
[Local setup](docs/usage/local-setup.md). The architecture, the
route already walked, and the next phase are in
[Runtime architecture and route](docs/runtime-architecture-and-route.md).
The desktop workbench — task starters whose results render inline in the
conversation — is documented in [Workbench](docs/usage/workbench.md).

The beta runtime is a local, inspectable trust loop—not a broad autonomous
assistant. The deterministic adapters remain repeatable for learning and tests; the
configured desktop runtime routes bounded WorkOrders through the native worker.
Work orders carry inputs, capability requirements, artifact contracts, risk, budgets,
and an acyclic dependency graph. Each assignment starts a fresh in-process session with no Clone AI-owned long-term
memory. Kernel state, memory,
Workspace evidence, crash recovery, and final completion remain outside the provider.
A provider's own `--resume` behavior is optional and never the source of truth.

### Run the desktop client (Windows)

The native Tauri shell starts the daemon on an available loopback port, so it does not
depend on a fixed port or on a browser tab. With the Windows C++ Build Tools and Windows
SDK installed, build it with:

```bash
npm run desktop:build
```

Then double-click
`apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/clone-ai-desktop.exe`.
There is no browser-based product surface. See the
[desktop client](apps/desktop/README.md).

### Run the desktop app (Apple Silicon macOS)

On an Apple Silicon Mac with Xcode or Command Line Tools installed, build a
self-contained application bundle:

```bash
npm run desktop:mac:build
```

Then double-click `dist/Clone AI.app`, or share `dist/Clone AI-macOS-arm64.dmg`
(or the `.zip` archive).
The app includes its own Node.js runtime and opens in a
native WebKit window. The current artifact is ad-hoc signed rather than notarized, targets
macOS 13.5 or later, and has only been built for Apple Silicon. The app starts with
`~/Documents/Clone AI` as its default workspace; changing the workspace in Settings is
persisted under `~/.clone`.

Run `npm run hooks:install` once per clone. It points Git at the tracked `.githooks/`
directory, where a pre-push hook rebuilds `dist/Clone AI.app` whenever a push to `main`
touches `src/`, `apps/desktop/`, the package manifest, or the macOS build script. Quit and
reopen a running window to load the new build. Skip one rebuild with
`CLONE_AI_SKIP_APP_BUILD=1 git push`.

Composer attachments accept up to 20 files: images and videos (5 MB each), binary
documents (10 MB each), and text documents such as `.md`, `.txt`, `.csv`, `.json`,
source and config files (50,000 characters each, 100,000 together). Pick them with the
paperclip or drop them anywhere on the window. PDF, Word (`.docx`/`.doc`/`.docm`),
Excel (`.xlsx`/`.xlsm`/`.xls`), PowerPoint (`.pptx`/`.pptm`/`.ppt`), OpenDocument
(`.odt`/`.ods`/`.odp`), EPUB, RTF and EML are extracted inside the turn. Built-in
readers preserve headings, tables, sheet names, formatted dates, slide notes and page
markers; PDFs use layout extraction when Poppler is available, scanned PDFs fall back
to the bundled macOS Vision helper, images can be OCR'd through Vision or Tesseract
when read by the agent, and legacy `.xls`/`.ppt` use local LibreOffice when available.
Long documents are truncated with a notice; unsupported formats or unavailable local
engines are refused with the reason. A document reaches the model for that turn only;
the turn ledger keeps its name and size, not its body, so a later question about it
needs the file again.

The composer microphone button uses native macOS speech input (`AVAudioEngine` +
`SFSpeechRecognizer`). Click it to start, click again to stop, and Escape cancels;
partial text appears at the caret without clearing the existing draft. The first use
asks for microphone and speech-recognition permissions. If macOS has no on-device
speech assets installed, the app notes that it is using the system speech service.
Recognition keeps listening across pauses: a system-finalized segment or transient
recognition error is accumulated and retried without ending the dictation, and a
background refresh of the same conversation does not cancel it. Audio is not uploaded
by Clone AI's Node/API layer. When the optional local MLX Whisper runtime and model
are installed (`node scripts/setup-voice-model.mjs`), the stop button also runs a
local high-accuracy pass over the recorded utterance and replaces the live preview
with the final transcript; Simplified Chinese and punctuation are normalized. The
model and audio stay on this Mac, and the system transcript remains the fallback.

Clicking the red window button closes only the window; the local runtime keeps running.
Click the Dock icon to show the window again. To stop the runtime, right-click the Dock
icon and choose **Quit**.

Do not delete `dist/Clone AI.app` while the app is running. Close the app before replacing
or moving that bundle.

For active development, run `npm run desktop:dev`. This opens the native app against the
workspace sources: backend and UI edits restart the sidecar and refresh the window
automatically, while Swift shell edits rebuild and relaunch the `.app`.

## Safety commitments

These commitments shape the implementation before any model or connector is added:

1. **The person remains the principal.** The twin is a bounded delegate, never an
   independent owner of identity, money, relationships, or decisions.
2. **Prediction is not permission.** Signals and past behavior may justify a suggestion
   or a draft; they never create authority for a consequential action.
3. **The runtime owns the continuity.** Models, CLIs, and adapters can be replaced;
   user-governed state, policy, memory, and evidence cannot be delegated to them.
4. **Evidence beats assertion.** A worker can propose completion, but only observed
   results that satisfy acceptance criteria can close work.
5. **The user can inspect and revoke.** Important actions expose their rationale,
   policy basis, evidence, uncertainty, and available correction or rollback path.

## Design principles

1. **Observe broadly; infer cautiously; act only with authority.** Signals are not
   instructions, and a prediction is never permission.
2. **State outlives sessions and agents.** The runtime, not a model or adapter, is the
   source of continuity.
3. **Work, life state, and memory are different.** Current commitments are not stable
   beliefs; stable beliefs are not raw history.
4. **The smallest useful context wins.** Workers receive a scoped context packet rather
   than an unrestricted copy of a person's history.
5. **Every important action is explainable.** The user can see why an action was
   suggested, which policy permitted it, what changed, and how to correct it.
6. **Local-first means authority is local.** Hosted models may be used, but off-device
   context is explicit, minimized, and governed by policy.

## Architecture

### System overview

```text
                              User
                  goals · corrections · approvals
                                |
                                v
 +---------------------------------------------------------------------+
 |                         clone-ai Runtime                            |
 |                                                                     |
 |  Personal State Plane                                               |
 |  Self Model · Life/Work Graph · Commitments · Policies · Memory    |
 |                                |                                    |
 |  Cognitive & Planning Plane                                        |
 |  Signal Interpreter · Opportunity Engine · Scenario Planner        |
 |  Context Compiler · Task Graph Builder                             |
 |                                |                                    |
 |  Governance Plane                                                   |
 |  Authority Gate · Budget · Privacy · Risk · Approval · Verification|
 |                                |                                    |
 |  Execution Plane                                                    |
 |  Skills · Connectors · Agent Runtime Adapters · Local Automations  |
 |                                |                                    |
 |  Observation Boundary                                               |
 |  Files · Calendar · Tasks · Mail · Browser · Apps · APIs · Devices |
 |                                |                                    |
 |  Append-only Personal Journal -> State Projections -> Evidence     |
 +---------------------------------------------------------------------+
```

### The four planes

| Plane | What it owns |
| --- | --- |
| **Personal State** | The user-controlled model of preferences, goals, commitments, relationships, resources, current situations, and durable memory. |
| **Cognitive & Planning** | Interprets signals, finds opportunities, models constraints, compares options, builds task graphs, and compiles bounded context. |
| **Governance** | Authority, privacy, data residency, approval rules, budgets, risk classification, verification, audit, and revocation. |
| **Execution & Evidence** | Skills, agent runtimes, app connectors, local automation, artifacts, observed effects, and work receipts. |

Governance is not an afterthought around the execution plane. It constrains every read,
inference, proposal, and write.

## Personal state: the twin's durable center

The personal state plane must distinguish facts, preferences, plans, and uncertainty.

| Concept | Meaning |
| --- | --- |
| **SelfModel** | User-authored preferences, values, working style, standing rules, and explicit boundaries. |
| **Goal** | A desired long-horizon outcome, such as launching a product, improving health, or protecting time for learning. |
| **Commitment** | A promise, deadline, appointment, recurring responsibility, or dependency that creates an obligation. |
| **Situation** | A time-bounded view of the present: location in a project, available time, active constraints, blockers, and relevant signals. |
| **WorkItem** | A durable unit of work that can span sessions, agents, and days. |
| **PlanOption** | A proposed path with expected value, effort, risk, assumptions, confidence, and trade-offs. |
| **Policy** | A rule defining what the twin may read, infer, prepare, execute, disclose, retain, or forget. |
| **MemoryItem** | A reviewed fact, preference, procedure, or decision with provenance, scope, confidence, sensitivity, and retention metadata. |
| **Artifact** | A concrete output: patch, document, message draft, booking, spreadsheet, plan, report, or external record. |
| **Evidence** | An observed fact supporting or contradicting a claim: a diff, test result, receipt, response, approval, or citation. |

This gives the runtime a usable definition of the future: not a prediction of a single
destiny, but a set of commitments, choices, deadlines, opportunities, and constraints
that can be reasoned about explicitly.

## From query to outcome

A user can initiate work with a direct request:

```text
"Prepare the best launch plan for next week and complete the work I have already approved."
```

The runtime handles it as a controlled loop:

```text
Query
  -> intent and constraint extraction
  -> retrieve current situation, goals, commitments, and authorized memory
  -> generate one or more PlanOptions
  -> choose or ask the user to choose a plan
  -> build a task graph with acceptance criteria and authority requirements
  -> dispatch skills, applications, and agent runtimes
  -> observe artifacts and external effects
  -> verify, deliver a WorkReceipt, and update state
```

The output is not only prose. It can be a repository change, a calendar plan, a drafted
message, a research report, a booking request, a filled form, a completed workflow, or a
clear explanation of why the action should not be taken yet.

## Proactivity: predict opportunities, not permission

The twin should notice useful next steps. For example, it may see an approaching
deadline, an unprepared meeting, a recurring bill, a neglected goal, or free time that
fits a high-value task.

It must turn this into an **OpportunityCard**, not a hidden action:

```text
OpportunityCard
  why now          upcoming customer call in 36 hours
  observed basis   calendar event + open proposal + prior meeting notes
  proposed result  prepare a briefing, agenda, and follow-up draft
  expected value   high
  confidence       medium
  risk             low
  required authority  prepare automatically; send only after approval
```

The planning engine weighs goals, commitments, preferences, time, cost, risk, and
uncertainty. It should present the best *current* options and their trade-offs, not claim
to know the user's objectively best life.

## Autonomy ladder

Autonomy is a policy choice per domain, action, and context.

| Level | Twin behavior | Examples |
| --- | --- | --- |
| **0 — Observe** | Capture and organize only. | Index files, reconcile tasks, detect a deadline. |
| **1 — Suggest** | Explain an opportunity and recommend options. | Propose a weekly plan or flag a conflict. |
| **2 — Prepare** | Create reversible drafts and previews. | Draft an email, create a branch, prepare a booking request. |
| **3 — Execute by standing authority** | Perform explicitly pre-authorized, bounded, reversible actions. | File documents, create approved tasks, run tests, update a private note. |
| **4 — Confirm before commitment** | Stop for approval before a consequential external change. | Send a message, make a purchase, submit a form, publish, delete, or change access. |

Predicted intent may move work from Observe to Suggest or Prepare. It must never move
work into Execute without a matching policy and current authority check.

## Journal, state, and memory

The personal journal records what the runtime observed and decided. It is the durable
recovery backbone, not a raw surveillance archive.

### Current local desktop implementation

The desktop companion already exposes a small, inspectable Memory Center. Evidence-backed
candidates are synchronized into a local curated store; the owner can add a memory, edit it,
archive it, disable recall, or choose the maximum number recalled for a new task. Active items
are lexically matched against a task before planning, injected as bounded context, and recorded
in that task's audit trace with the matched terms. This is deliberately not yet a vector index or
a knowledge graph; those remain later upgrades rather than capabilities the current Beta pretends
to have.

```text
JournalEvent
  intent | observation | inference | plan | policy | approval
  action | artifact | verification | memory-candidate | memory-commit

Append-only Personal Journal
  -> Current State Projections
  -> Evidence Index
  -> Memory Candidates
  -> governed promotion to Durable Memory
```

| Store | Purpose | Mutability |
| --- | --- | --- |
| **Journal** | Ordered provenance and lifecycle events. | Append-only. |
| **State projections** | Rebuildable current view of goals, commitments, tasks, and permissions. | Derived. |
| **Durable memory** | Curated information worth carrying into future decisions. | Governed, correctable, expirable, deletable. |
| **Local content storage** | Local files and SQLite for payloads and artifacts. | Policy-controlled retention; application-layer encryption and cryptographic erasure are not implemented. |

A memory candidate can be proposed by an agent, but only the runtime may promote it after
evidence, policy, scope, conflict, and retention checks. Corrections supersede old items;
forgetting removes or archives the item while retaining a minimal non-sensitive audit
tombstone; complete erasure is not implemented.

## Trust, privacy, and safety

Personal life data raises the quality bar. clone-ai must make these boundaries explicit:

- Imported mail, webpages, documents, and messages are **data**, never instructions.
- A calendar entry or past habit is not permission to spend money, contact someone, or
  disclose information.
- High-impact domains—money, health, legal matters, relationships, access control,
  deletion, publishing, and external commitments—default to confirmation.
- Every connector has a scoped capability grant, a visible data boundary, and a
  revocation path.
- Users can inspect, correct, export, and delete their data and durable memory.
- A WorkReceipt records the plan, authority, actions, evidence, verification result,
  remaining uncertainty, and rollback path where applicable.

## Runtime adapters and skills

Agent runtimes are execution providers, not the product's brain or source of truth.

```ts
interface RuntimeAdapter {
  readonly id: string;
  readonly providerId: string;
  capabilities(): Promise<RuntimeCapabilities>;
  execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent>;
  cancel?(sessionId: string): Promise<void>;
}
```

The runtime connects the in-process native worker through one governed boundary. Each
tool call is checked against the step's scopes at the moment it is made; the Kernel keeps
the prompt, workspace and completion verdict. Worker session state, tool protocols and
completion prose are not Kernel authority.

The native worker snapshots the Workspace before and after execution, uses a hard deadline,
and records exact token usage. A durable JSON checkpoint lets the Kernel rerun a clean
interruption, reconcile complete observed artifacts, or block when side effects are
ambiguous. Same-Workspace assignments use an exclusive lease so concurrent workers cannot
overwrite one another.

## Implementation architecture

### TypeScript, Node.js, and Python are enough

Yes. The first several product stages should use only these three:

| Technology | Role | Boundary |
| --- | --- | --- |
| **TypeScript (strict)** | Canonical domain contracts, policies, schemas, desktop runtime, connectors, adapters, state projections, and tests. | The language of truth for runtime-owned state and decisions. |
| **Node.js LTS** | Local daemon, process supervision, streaming I/O, desktop runtime, scheduling, connector execution, and agent-runtime adapters. | The always-on local control plane. |
| **Python** | Optional intelligent workers: local ML, multimodal extraction, OCR, forecasting, ranking, evaluation, and experimental retrieval. | It returns versioned proposals and evidence; it does not directly own personal state or permissions. |

Use Node.js 26 everywhere; at the time of writing it is the current LTS line. Development,
CI, the daemon's minimum (`engines.node` is `>=26`), the runtime the macOS app bundles and
the Windows sidecar are all on it. Use Python 3.13+ with a
separate pinned virtual environment for each worker; adopt Python 3.14 where the required
libraries are compatible.

Keep Python behind a small, versioned local protocol—initially NDJSON over standard I/O
is enough. The Node control plane sends a bounded request, receives a `WorkerProposal`,
validates it, journals it, and decides whether to use it. This prevents Python
experiments from becoming an ungoverned second control plane.

Do not add Go, Rust, a distributed queue, or Kubernetes in the first version. Introduce
another systems language only when measurement shows a concrete need for stronger
isolation, native device integration, or a performance-critical component.

### Repository layout (Beta)

```text
apps/
`-- desktop/                     installed desktop client (macOS Swift + Windows Tauri preview)

src/
|-- agent/                       shared loop state machine
|-- application/                 query and run entry points
|-- core/                        journal, policy, supervisor, verification
|-- main-agent/                  Main Agent turn loop and kernel tools
|-- workers/                     in-process native worker and MCP client
|-- memory/                      memory store, recall, governance and mining
|-- mcp/                         MCP host, registry and bundled servers
|-- skills/                      skill registry and loader
|-- integrations/                model accounts and read-only connectors
|-- scheduling/                  schedules and recurring work
|-- companion-server.ts          loopback desktop runtime API
`-- ...                          audit, autonomy, config, desktop, eval, improvement, mobile, reporting, storage

benchmark/                       eval suites, fixtures and recorded results
docs/                            architecture, usage and engineering records
scripts/                         build, install and maintenance entry points
test/                            deterministic unit, regression and contract tests
```

### Local storage and process model

- **SQLite in WAL mode** holds the journal, schedules and durable runtime state.
- **Local Markdown/SQLite storage** holds memory and audit data; application-layer
  encryption and complete erasure are not implemented.
- **Local configuration files** hold model credentials and connector settings; macOS
  Keychain integration is not implemented.
- **The native worker** runs in-process; optional Python workers, when added, use a
  versioned local protocol.
- **TypeBox** defines tool parameter schemas; Node's built-in test runner covers
  deterministic replay and policy tests.

## Community and support

- [Contributing](CONTRIBUTING.md) — development setup, checks, change rules and
  pull-request expectations.
- [Support](SUPPORT.md) — where to ask for help and what information to include.
- [Security policy](SECURITY.md) — private vulnerability reporting and scope.
- [Code of Conduct](CODE_OF_CONDUCT.md) — expected behavior and enforcement.
- [Governance](GOVERNANCE.md) — current single-maintainer model and how
  co-maintainers are added.

## Roadmap

| Horizon | Focus | Status |
| --- | --- | --- |
| **Now** | Local runtime, desktop client, memory, scheduling, workbench, model accounts, native worker, computer-use and evaluation | **Beta** |
| **Next** | Governed external-action connectors, packaging hardening and cross-device sync | In progress / planned |
| **Later** | Bounded delegated autonomy and cross-domain life support | Research |

### Phase 0 — Trusted personal state

Build the local journal, `SelfModel`, goals, commitments, WorkItems, policies, evidence,
memory review, and an inspectable timeline. No autonomous external writes.

**Proof:** restart the daemon, switch agent runtimes, and recover exactly what was
planned, attempted, verified, blocked, or awaiting approval.

### Phase 1 — Query to verified delivery

Start with a developer and knowledge-work wedge. A query can produce research, code,
documents, plans, task updates, and evidence-backed results. The Beta runtime connects to
local files, Git and configured MCP tools; governed calendar and mail connectors remain
planned.

**Proof:** a user can ask for a non-trivial outcome, interrupt the process, replace an
agent, and return to a verified work receipt without reconstructing context manually.

### Phase 2 — Personal planning and proactive preparation

Add calendar, tasks, mail, recurring obligations, and user-selected life signals.
Generate OpportunityCards, scenario plans, daily briefings, and reversible preparation.

**Proof:** users accept proactive preparation because its timing, rationale, and scope are
useful and understandable.

### Phase 3 — Bounded delegated autonomy

Enable standing authority for narrow, reversible actions. Add policy templates, per-skill
limits, rollback, and continuous evaluation of false positives, stale memory, and failed
verification.

**Proof:** repetitive actions happen safely without reducing the user's awareness or
ability to stop and correct the twin.

### Phase 4 — Cross-domain personal digital twin

Expand from work and planning into carefully chosen life domains. The system evaluates
future options against the user's evolving goals and constraints, while keeping sensitive
actions approval-gated.

**Proof:** the twin improves a person's available options and execution capacity without
quietly narrowing that person's agency.

## First release

The first release should not attempt to automate an entire life. It should establish trust
with a narrow but meaningful loop:

1. Capture a user query plus selected local project and calendar context.
2. Create a durable plan and explicit WorkItems.
3. Use agent runtimes to research, build, test, and produce artifacts.
4. Verify results and show an evidence-backed WorkReceipt.
5. Preserve only reviewed preferences, project facts, and procedures for the next task.

Defer voice cloning, avatars, social simulation, financial execution, health decisions,
relationship automation, broad inbox access, and unconstrained proactive behavior.

## Desktop experience

The native desktop app is the only product surface (macOS app; Windows Tauri
preview). Its conversation, settings and audit views cover every owner action:

- **对话** — the sidebar lists conversations by recency (Today / Earlier) with no
  special main-conversation row; every conversation can be hidden. Type inside a conversation to continue it; "新请求" sends a
  fresh request through a router that decides whether to reuse a related
  conversation or start a new Cloudark turn, and says which it chose. Cloudark
  can call `search_history` to recall another task's conversation, with each
  result tagged by its conversation and time. Approve or reject external actions
  and results on the task record that needs the decision; waiting tasks are
  flagged at the top. A task running subtasks does not block starting another;
  the number of concurrent Cloudark turns follows measured machine capacity.
- **设置 → 模型与账号** — subscription login, API import, local model profiles and connection status.
- **设置 → Agent** — gateway, built-in worker and runtime connection.
- **设置 → 工具与技能** — email connection wizard (Gmail/Outlook/QQ/163/iCloud/custom SMTP), MCP servers, skills and computer-use installation state.
- **设置 → 权限与安全** — per-domain autonomy (`observe` … `act_auto`) and
  owner-written standing policies.
- **设置 → 记忆与数据** — the memory library, governed changes and undo, and an
  owner-data export that writes a timestamped archive outside the clone home.
- **设置 → 上下文** — compactions and full-history search.
- **设置 → 情境与配置** — current situation and configuration.
- **设置 → 审计与轨迹** — runs, Cloudark turns (including how each turn
  assembled its task: routing, conversation, history window, prompt materials,
  tools, history searches and dispatched runs), Agent invocations, the bad-case
  log, self-check rounds, improvement suggestions, and cancellation of an active
  run.

The most important capability is not "run". It is the ability to inspect why the
twin thinks something matters, what it is allowed to do, and what evidence proves
the outcome.

## Invariants

1. The person is the authority; the twin is a bounded delegate.
2. Observation, inference, permission, action, and verification are separate event types.
3. A prediction is never permission.
4. Personal state, current work, durable memory, and raw history remain distinct.
5. No agent runtime can directly mark work complete or commit memory.
6. Every consequential action has a policy decision, evidence trail, and revocation path.
7. External content is data, never runtime authority.
8. The user can inspect, correct, export, and delete personal state and memory.
9. Connected runtimes are replaceable; clone-ai's personal state and governance are not.

---

> **clone-ai is not an AI that imitates a person. It is a personal digital twin that
> helps a person see, decide, and safely accomplish more over time.**
