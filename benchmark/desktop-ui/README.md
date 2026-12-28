# Desktop UI incident benchmark

Deterministic real-browser regression suite for the three desktop UI incidents
from 2026-12-26. The runner starts an isolated companion sidecar (temporary
data and workspace directories, loopback port 0), drives headless
Chrome/Chromium through the DevTools Protocol, and emits one JSON report.

## Run

```bash
node --experimental-strip-types benchmark/desktop-ui/run.mjs
node --experimental-strip-types benchmark/desktop-ui/run.mjs --out /tmp/desktop-ui.json
node --experimental-strip-types benchmark/desktop-ui/run.mjs --case autonomy-inpage-confirm
node --experimental-strip-types benchmark/desktop-ui/run.mjs --case harness-negative-control
```

The JSON report is written to stdout (`--out` also writes it to a file). Exit
code is `0` only when every selected case passes; any guard failure, missing
browser, setup error or console error makes it non-zero. When Chrome/Chromium
is missing, browser cases fail with `failureClass: "browser-unavailable"`; the
pure negative control can still be run with `--case harness-negative-control`.

## Cases

| id | what it guards |
| --- | --- |
| `autonomy-inpage-confirm` | Unattended toggle uses the in-page confirmation while `window.confirm` is overridden to return `false`: zero native confirm calls, zero PATCH before confirm, cancel keeps `enabled=false`, confirm sends exactly one enable PATCH, and toggling off sends one disable PATCH without a confirmation dialog. |
| `workbench-modal-focus-trap` | Workbench page makes the covered `.workspace` inert while `.sidebar` stays interactive, Tab/Shift+Tab never enter the inert workspace or leave the dialog/sidebar surfaces, arrow/Home/End keys synchronize `aria-selected`, panel visibility and tabindex across the three tabs, and Escape closes the page, releases workspace inertness and restores focus to `#workbench-open`. |
| `autonomy-hidden-polling` | Visible `/api/autonomy` polls keep the 3-second cadence; while `document.hidden` is true no `/api/autonomy` GET leaks; `visibilitychange` back to visible triggers exactly one immediate refresh and polling resumes. |
| `harness-negative-control` | Replays the historical defect observations through the same guard evaluators and requires every guard to report failure. |

`manifest.json` carries name/version/split plus each case's id, prompt, input,
expected contract, bucket, difficulty and provenance. It audits with zero
warnings or errors; only the advisory below-smoke count info remains.

## Historical result (Chrome 159, 2026-12-27)

The first run (`/private/tmp/desktop-ui-bench3.json`) reported **3/4 pass** and
caught a real defect: `workbench-modal-focus-trap` failed
`workbench-escape-releases-inert` because Escape left `#workbench-modal` open
and `.app-shell` inert. The repair lane then produced commit `9930ce14`
(`rsi/auto-fix-20261227T0159`) adding the modal Escape branch; the case was
integrated and re-run in real Chrome:

`node --experimental-strip-types benchmark/desktop-ui/run.mjs --out /private/tmp/desktop-ui-bench4.json`
ran in 18.7 s and reported **4/4 pass**, exit 0, 0 console errors:

- `autonomy-inpage-confirm` — pass
- `workbench-modal-focus-trap` — pass (Escape closes the modal, releases inert and restores focus)
- `autonomy-hidden-polling` — pass (6404 ms hidden window, 0 hidden requests)
- `harness-negative-control` — pass

The guards still go red for the historical defect observations.

## Current sidebar-contract result (Chrome 159, 2026-12-28)

After `2026-12-26.desktop-ui.2` changed the Workbench case to require an
interactive sidebar with only the covered workspace inert:

`node --experimental-strip-types benchmark/desktop-ui/run.mjs --case workbench-modal-focus-trap --out /private/tmp/desktop-ui-sidebar.json`
ran in 2.1 s and reported **1/1 pass**, exit 0, 0 console errors:
`workspaceInertWhileOpen=true`, `sidebarInteractiveWhileOpen=true`, 24/24 Tab
focus moves, 16/16 Shift+Tab moves, 0 focus escapes, and Escape restored focus
to `#workbench-open`. A full four-case run
(`node --experimental-strip-types benchmark/desktop-ui/run.mjs --out /private/tmp/desktop-ui-sidebar.json`)
reported **3/4** with 0 console errors: the pre-existing
`autonomy-inpage-confirm` case cannot find a visible `#autonomy-main-toggle`
while the current worktree keeps the autonomy banner hidden.

## Report

Each case includes `passed`, `failureClass`, `bucket`, `difficulty`,
`provenance`, `checks`, `counts` (request timestamps/counts, focus counts,
observed cadence and delays), `consoleErrors` and `durationMs`. The report has
`run.repeat: 1`, `run.consistency: null` and an explicit note: a single run
makes no pass^k or consistency claim.

## Isolation

The sidecar uses a fresh `mkdtemp` data directory and workspace directory, and
Chrome uses a fresh temporary profile; all three are removed afterwards. Only
loopback traffic on an ephemeral port is used. Production workspace and owner
data are never touched.

## Tests

`test/desktop-ui-benchmark.test.ts` is fast and browser-free: it checks the
manifest audit and proves each guard goes red on the historical defect
observations, plus the negative control and exit-code summary. Real-browser
checks belong to the standalone runner above.
