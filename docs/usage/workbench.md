# Workbench

**English** · [简体中文](workbench.zh-CN.md)

The workbench is only the starter picker: pick a starter, send it from the
composer, and let Cloudark run it. When a turn succeeds, the generated result's
actual effect appears directly in the conversation instead of requiring a
separate page. It is one authenticated entry over facts the runtime already
owns; it is not a second artifact store.

## What it shows

Open **工作台 / Workbench** in the left rail. The dialog shows the six curated
starter cards directly, with no product tabs and no global deliverables gallery
or runtime-health dashboard. Clicking a starter only fills the composer and
focuses it. Sending remains the owner's action.

Runtime health remains available through `GET /api/health` and Settings/audit
diagnostics. The full deliverables projection remains on `GET /api/workbench`
for the developer drawer's trace-outcome links and compatibility consumers.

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
the path in the prompt.

## Inline results in the conversation

After a successful turn, the conversation renders the effect of each
user-facing deliverable directly beneath the final reply, up to six items:

- **Images** render inline, **videos** use the browser's native player, and
  **HTML pages** render in an opaque-origin iframe with
  `sandbox="allow-scripts"`.
- **Markdown** uses the existing escaped `richText` renderer; **plain text and
  data** render as bounded readable previews.
- Binaries that cannot be previewed inline show a compact fallback with
  **Show in Finder**.
- Videos larger than 8 MB show a **Load video** button so one turn does not pull
  several large data URLs at once.

The conversation uses the existing `GET /api/workbench/deliverables/:id/preview`
route; there is no second read path. A deliverable still comes from a Journal
`evidence.recorded` event whose `kind` is `artifact` and whose `locator` is a
workspace-relative path. It is surfaced only when the producing step's plan
declares a `files` write scope that covers the path. `sourceWorkspace` narrows
the project but is not a write grant, and a fabricated or buggy locator cannot
turn the preview into a read capability outside the step's authority.

Text previews are capped at 64 KB; images are inlined only below 5 MB; videos
return data URLs only below 25 MB; every other binary is metadata only.
Symlinks, hardlinks, FIFOs and devices are refused, and protected locations are
checked before any bytes are read. The workbench refuses `/` or the owner's home
directory as a workspace; use a concrete project folder or an isolated
workspace. The conversation and list never show absolute paths; the Finder
action uses the absolute path from the authenticated preview response.

## Safety and limits

The workbench keeps the tool capability boundary: workspace path gates, write
scopes, risk classes, approvals and evidence verification. It is local-only and
authenticated with the companion token; it is not a multi-user or remote
service.

HTML and SVG are not executed as active trusted content. Inline HTML runs only
inside the opaque-origin sandbox iframe; text goes through escaping and the
safe Markdown renderer. A future download surface must add
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and a
restrictive CSP.

## API

- `GET /api/workbench` — starter catalog (keeping the deliverables and health
  projections used by the developer drawer and compatibility consumers).
- `GET /api/workbench/deliverables/:id/preview` — bounded text, image/video data
  URL or binary metadata for one recorded artifact, used directly by inline
  conversation results.

Both routes require the companion bearer token. The raw health payload remains
on `GET /api/health`.

## Status

The workbench is a Beta product surface. It has deterministic tests for path
containment, write-scope authorization, preview bounds, starter availability
and health thresholds; the dialog now keeps only starters and successful
results render inline in the conversation. Multi-user scoping, remote
workbenches, full Office document preview and a native open-file action remain
future work.
