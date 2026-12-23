# macOS native app controls

[简体中文](computer-use.zh-CN.md)

`computer-use` is an optional Clone AI MCP server. It uses macOS Accessibility
to observe the current foreground window of an owner-selected app. It returns
semantic roles, text, bounds and temporary control references. A write-capable
Worker can press a button or set a non-secure text field by reference.

The Skydive-inspired desktop loop adds a window screenshot (as a model image
block), reference or normalized-coordinate clicks, scroll, bounded key presses
and temporary screen highlights. `highlight` is a click-through overlay and
never takes the mouse. A write action is refused while you moved the mouse or
typed within the last 300 ms; frontmost and allowlist checks still apply.

`act` runs several actions in one call: each entry names a bounded action
(`press`, `set_text`, `click`, `scroll`, `press_key`) and its arguments, the
batch runs in order against the last snapshot, and the result carries one
entry per action plus a fresh snapshot. Every action keeps the checks it has
alone, the batch stops at the first failure and says which action failed and
what the earlier ones already did, and at most 12 actions run per call. Use it
when the sequence is already known: one call is one model round, while one
call per action spends a round on each.

From the repository root, build the helper and preview the MCP configuration.

```sh
npm run desktop:mac:build
node --experimental-strip-types scripts/install-computer-use.mjs \
  --app-id com.apple.calculator --print
```

Pass `--app-id` more than once to allow several apps. Only the frontmost app in
the list can be observed; switching to another app is an immediate takeover.
`screenshot` needs Screen Recording permission for the helper, in addition to
Accessibility. Without it the tool returns a clear error and semantic snapshots
continue to work. `click` accepts a snapshot `ref` or window-normalized `x` and
`y` in 0..1. `press_key` allows navigation keys plus cmd+a, cmd+c and cmd+v.

Omit `--print` to write the configuration. For a first trial, pass `--clone-home`
to use a separate test configuration. Authorize `CloneAIComputerUse` in System
Settings under Privacy & Security, Accessibility. Put the selected app in the
foreground. Start with `computer-use.snapshot` and refresh it after actions.
The tool rejects calls when the selected app is in the background. Disable it
in tool settings or revoke Accessibility access when you are finished.

Compilation, tool enumeration, lack of Accessibility permission and background
rejection were exercised on macOS arm64. Positive actions require an unlocked
desktop session. To verify an action after granting access, put Calculator in
Basic mode in the foreground and run the test below. It clears the current value
and calculates `2 + 3`.

```sh
node benchmark/macos-computer-use.mjs \
  'dist/Clone AI.app/Contents/Resources/CloneAIComputerUse' --calculator
```
