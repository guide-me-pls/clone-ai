# macOS native app controls

[简体中文](computer-use.zh-CN.md)

`computer-use` is an optional Clone AI MCP server. It uses macOS Accessibility
to observe the current foreground window of an owner-selected app. It returns
semantic roles, text and temporary control references. A write-capable Worker
can press a button or set a non-secure text field by reference.

From the repository root, build the helper and preview the MCP configuration.

```sh
npm run desktop:mac:build
node --experimental-strip-types scripts/install-computer-use.mjs \
  --app-id com.apple.calculator --print
```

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
