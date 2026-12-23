# UI Hard Holdout (`benchmark/ui-hard`)

**English** · [简体中文](README.zh-CN.md)

An 18-task hard holdout tier for browser UI build-and-verify evaluation, kept in
a separate directory so `benchmark/ui` and its manifests stay untouched. It
addresses saturation reported in issue #90 / #35.

Each task supplies a minimal starter `index.html` (in `fixtures/<id>/`), a
reference solution (`reference/<id>/`), and a Chrome check script
(`checks/<id>.mjs`, with `.tablet.mjs` and `.mobile.mjs` variants for responsive
tasks). `run.mjs` copies the fixture into a fresh temporary workspace, runs one
agent CLI (`clone-ai`, `pi`, `codex`, or `claude`), then serves the workspace and
runs headless Chrome `--dump-dom` via `check.mjs`.

Hard dimensions covered:

- Roving `tabindex` listbox with wrap, Home/End, typeahead, and focus vs selection separation
- Nested modal dialogs with focus traps, top-only Escape, and focus restoration
- Debounced async search with stale-response race protection and cancellation
- ARIA combobox with `aria-activedescendant`, clamped arrows, and Escape semantics
- CSS Grid responsive breakpoints (12 / 6 / 1 columns at 1280 / 800 / 375 px)
- HTML/XSS sanitization (svg/math removal, entity-obfuscated `javascript:` URLs, attribute allowlists)
- HTML5 drag-and-drop with `DataTransfer`
- Windowed virtualization of a 10,000-row list
- `localStorage` v1 -> v2 and legacy key schema migration plus corrupt-JSON fallback
- Undo/redo stacks with branch invalidation and keyboard shortcuts
- Conditional multi-step wizard validation
- Sticky header scroll spy, custom context-menu keyboard control, shortcut scope conflicts
- ARIA live regions on repeated saves, optimistic update rollback isolation
- Tri-state `indeterminate` checkbox trees and clamped dual-thumb range sliders

## Qualify without a model

Every starter must fail its checks and every reference must pass them:

```bash
node benchmark/ui-hard/verify.mjs
```

## Run an agent

```bash
node benchmark/ui-hard/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/ui-hard
node benchmark/ui-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/ui-hard
```

Prompts intentionally avoid phrasing that triggers Clone AI's background source
work-order router (`proposeSourceDelivery`), so `clone-ai` executes interactive
agent turns on the benchmark workspace just like the external CLIs. Set
`CHROME_PATH` to override the default macOS Chrome binary location.
