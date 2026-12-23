# UI benchmark

**English** · [简体中文](README.zh-CN.md)

Twenty browser-checked UI tasks spanning responsive layout, accessibility and
keyboard interaction, forms and validation, stateful widgets, persistence,
data visualization, timed state and safe Markdown rendering. Each task has a
starter fixture, a reference implementation and a check script. Checks run in
headless Chrome through `check.mjs`; no npm dependency is added.

```bash
node benchmark/ui/verify.mjs
node benchmark/ui/run.mjs --agent clone-ai --model <id> --effort high --repeat 2
node benchmark/ui/run.mjs --agent claude --model <id> --task tabs-panel --out .clone-ai/benchmark/ui
```

`verify.mjs` qualifies the suite without a model: every reference must pass
its desktop and mobile checks, and every starter fixture must fail. The runner
records per-check dimension results, Wilson intervals, pass^k consistency and
the task-level pass rate.

## Holdout split

`holdout/manifest.json` contains fourteen tasks that were never used to tune a
prompt, check or fixture. Report them separately from the 20-task development
suite; a task that informs a change moves to the development split and is
replaced before it can be cited as holdout evidence again.

```bash
node benchmark/ui/verify.mjs --manifest benchmark/ui/holdout/manifest.json
node benchmark/ui/run.mjs --agent clone-ai --model <id> --effort high --manifest benchmark/ui/holdout/manifest.json --out /tmp/ui-holdout
```

Requirements: Node 26 and Chrome at `/Applications/Google Chrome.app` (or
`CHROME_PATH`). Tasks prohibit external libraries and network resources.
