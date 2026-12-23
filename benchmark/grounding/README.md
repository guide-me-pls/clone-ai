# Grounding benchmark (OSWorld-G slice)

**English** · [简体中文](README.zh-CN.md)

Measures visual grounding: given a screenshot and an instruction, the agent
replies with a click point `[x, y]`. A hit means the point lies inside the
annotated bounding box; the score is `hit@1`, a 95% Wilson interval,
`formatOkRate` and repeat consistency.

`manifest.json` is a 20-case development slice of **OSWorld-G**
(Apache-2.0, pinned commit in [NOTICE.md](NOTICE.md)): 20 distinct real desktop
screenshots covering banners, toolbars, sidebars, checkboxes, dialog controls
and icon-only targets. Boxes are converted from the upstream
`[x, y, width, height]` format to inclusive `[x1, y1, x2, y2]` image pixels.
The five original hand-drawn SVG cases remain in `manifest.pilot.json` for
fast schema smoke tests and are not part of the 20-case score.

`manifest.hard.json` is a disjoint 20-case hard tier from the same pinned
commit: one target per previously unused screenshot, with 6–16 px minimum
sides and roughly 80–305 px² boxes (median area 146.06 px² versus 836.35 px²
for the development slice). It covers text-cursor placement, slider ends,
table-cell corners, tiny close buttons, checkboxes and dense toolbars. Use
`--manifest benchmark/grounding/manifest.hard.json` to run it.

`manifest.brutal.json` is a third disjoint 20-case tier selected from 60
visually reviewed, previously unused screenshots. It keeps upstream
instructions and boxes, rejects 1–3 px label noise, and targets semantic edges:
exact text insertion, scroll-trigger strips, panel-collapse arrows, sliders and
grips, dense table row/column headers, nested menus and duplicate-looking
controls. `brutal-selection.json` records the reviewed instruction set and
`build-brutal.mjs` deterministically rebuilds the manifest from the pinned
upstream annotation file. The initial Clone AI repeat-2 baseline is **14/20
hit@1 (70%)** and **29/40 attempts (72.5%)**, so the tier has real headroom.

```bash
node benchmark/grounding/score.mjs --task OH23HT37NP-0 --point "1495,227"
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools --manifest benchmark/grounding/manifest.hard.json
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools --manifest benchmark/grounding/manifest.brutal.json
node benchmark/grounding/run.mjs --agent claude --model <id> --effort high --repeat 2
node benchmark/grounding/run.mjs --manifest benchmark/grounding/manifest.pilot.json --task settings-gear --agent clone-ai --model <id>
```

`--agent clone-ai` sends the screenshot through Clone AI's real image
attachment path (`run-task.ts --image`); `claude`, `codex` and `pi` work in a
neutral temporary directory where the screenshot is copied as `screenshot.png`
(never exposing the repository manifest). External Codex runs use a minimal
temporary `CODEX_HOME` with only the Magpie provider and strip nested
`CODEX_*` session/sandbox variables. Grounding is single-turn: the prompt
forbids shell/filesystem tools and Pi runs with tools disabled. Without
`--image-tools`, Clone AI runs with `--no-image-tools` so its raw single-turn
baseline does not receive `view_image`.

`--image-tools` is an opt-in Clone AI harness mode. The model may call its
read-only `view_image` tool on the current in-memory attachment; the tool clamps
and expands tiny or narrow crops, preserves explicit crops down to 64 px per
side, enlarges PNG output to at most 1024 px on the long side, returns the
exact display-to-original coordinate mapping, and stops offering the tool after
three crops. Only the newest crop stays as an image part on the provider wire;
earlier crops keep their mapping text. The
report records `imageTools`, `hit@1`, the attempt-level pass rate, Wilson
intervals, parse-format rate, `toolCallRate`, `averageToolCalls`, `toolErrors`,
`averageDurationMs`, `p50DurationMs`, per-dimension checks and pass^k
consistency.

For an explicit spreadsheet cell request (`I27`, or “9th column, 27th row”),
Clone AI can also use `table_cell_point`. It feeds the PNG bytes to a locally
installed Tesseract through stdin, reads row-number and column-header boxes from
TSV, fits missing headers and returns the cell's lower-right corner. OCR is
optional: if the binary or labels are unavailable, the tool returns a clear
error and the model falls back to `view_image`. No temporary image, path or
network request is created. A Finder-launched app may not inherit Homebrew's
PATH, so the tool checks common macOS install locations and accepts an
authoritative `CLONE_AI_TESSERACT_BIN=/absolute/path/to/tesseract` override.

For whole-row/column selection, a row selected by a value in a named column, or
a named column header, `table_label_point` merges Tesseract layout and sparse
passes, maps the label to the printed row/column handle, and returns the point.
Explicit non-cell label requests run this OCR preflight before the model. Once
either deterministic tool succeeds, later point tools are denied and a
coordinate-only request is rendered from that point. Reports also expose
`timeoutCount` and `timeoutRate`; a hard timeout settles even if the child never
emits `close`.

For explicit left/right panel or tool-menu edge collapse arrows,
`vertical_handle_point` detects the paired mid-gray bar segments around a
bright arrow gap in pure Node and preflights a unique handle on that side before
the model. Title-bar folding, border dragging and ambiguous handles fall back
to `view_image`.

## Upstream sources

- OSWorld-G (<https://github.com/xlang-ai/OSWorld-G>), Apache-2.0 — used for
  the 20-case development, hard and brutal slices with attribution in
  [NOTICE.md](NOTICE.md).
- ScreenSpot / ScreenSpot-Pro, OSWorld-G and OSWorld — the schema remains
  compatible with their annotations for future slices.
