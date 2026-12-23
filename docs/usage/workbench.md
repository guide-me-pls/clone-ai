# Workbench

**English** · [简体中文](workbench.zh-CN.md)

The workbench is the desktop product surface for the part of the loop that
happens after execution: finding what was produced, choosing a safe starting
point, and checking whether the runtime is healthy. It is one authenticated
view over facts the runtime already owns; it is not a second artifact store.

## What it shows

Open **工作台 / Workbench** in the left rail. The dialog has three tabs:

- **成果 / Deliverables** — files recorded as `artifact` evidence, with their
  run, step, producer, size and preview.
- **起点 / Starters** — six curated task starters that fill the composer. They
  never send a request on their own.
- **运行状态 / Health** — measured first-token latency, tokens, cost, queue,
  recovery, terminal runs, product readiness, and the decisions waiting for the
  owner.

## Deliverables

A deliverable is derived from a Journal `evidence.recorded` event whose
`kind` is `artifact` and whose `locator` is a workspace-relative path. The
workbench does not copy the file into a second database. It resolves the
locator against the current workspace and shows the newest evidence for each
path.

An artifact is surfaced only when the producing step's plan declares a
`files` write scope that covers the path. A `sourceWorkspace` narrows the
project but is not a write grant. A fabricated or buggy locator therefore
cannot turn the workbench into a read capability outside the step's authority.

The list shows the workspace-relative path, not the absolute path. Opening a
preview returns the absolute path to the authenticated renderer so the native
**Show in Finder** action can use it. Text previews are capped at 64 KB;
images are inlined only below 5 MB; every other binary is metadata only.
Symlinks, hardlinks, FIFOs and devices are refused, and protected locations
are checked before any bytes are read.

The workbench refuses a workspace of `/` or the owner's home directory.
Containment alone would otherwise authorize every readable file. Use a concrete
project folder or an isolated workspace.

## Starter scenarios

The catalog is intentionally small:

1. Research a decision in depth.
2. Turn source material into a reviewable document.
3. Locate and repair a repository issue.
4. Decide what actually moves today.
5. Review and correct stale memory.
6. Run a weekday morning briefing.

Each starter names the prerequisites it can actually check (model, network
tool, scheduler, mobile channel) and its safety boundary. Clone AI has no
preconfigured global workspace; when a task needs a directory, the owner names
the path in the prompt. Clicking a starter only fills the composer and focuses
it. Sending remains the owner's action.

## Runtime health

Health is a product view, not a score. It reports:

- Journal readability and queue depth.
- First-token p50/p95, with no sample shown as unknown rather than zero.
- Token and gateway-cost totals from `usage.recorded`.
- Recovery decisions and success rate; below 80% is degraded.
- Terminal runs and average duration.
- The newest `npm run product:check` record, when one exists.

The **Needs your attention** section links to the existing approval, review,
question, schedule and mobile-channel surfaces instead of duplicating them.

## Safety and limits

The workbench does not add an OS sandbox. The execution contract remains the
tool capability boundary: workspace path gates, write scopes, risk classes,
approvals and evidence verification. The workbench is local-only and
authenticated with the companion token; it is not a multi-user or remote
service.

HTML and SVG are not executed as active content. The renderer uses escaped
text and image data URLs; a future download surface must add
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and a
restrictive CSP.

## API

- `GET /api/workbench` — deliverables page, starter catalog and projected
  health view.
- `GET /api/workbench/deliverables/:id/preview` — bounded text, image data URL
  or binary metadata for one recorded artifact.

Both routes require the companion bearer token. The raw health payload remains
on `GET /api/health`; the workbench returns only the owner-facing projection.

## Status

The workbench is an initial product surface. It has deterministic tests for
path containment, write-scope authorization, preview bounds, starter
availability and health thresholds. Multi-user scoping, remote workbenches,
Office document preview and a native open-file action remain future work.
