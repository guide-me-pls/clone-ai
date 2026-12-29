# clone-ai Desktop Client

**English** · [简体中文](README.zh-CN.md)

This directory is the boundary for the installed `clone-ai` client. It is not
a SaaS frontend and it does not own the user's state. The desktop client is in
**Beta**.

## Responsibilities

- present the local work surface, approvals, activity trace, and verified results;
- provide native presence on macOS: menu bar status item, owner-decision notifications,
  global shortcut, and a launchd-supervised resident runtime;
- start and stop the local daemon as a supervised child process;
- communicate with the daemon over a local-only IPC or loopback boundary.

## Explicit non-responsibilities

- it does not decide authority or policy;
- it does not accept an agent's completion claim;
- it does not write durable memory directly;
- it does not expose the local daemon to the network.

```text
Desktop shell
  -> local IPC / loopback
      -> Clone AI daemon
          -> journal, policy, supervisor, memory, adapters
```

`ui/` contains the internal WebView assets. The native Tauri shell starts the packaged
Node daemon as a supervised sidecar, waits for its ready event, then navigates the native
window to an available loopback port. The port is selected dynamically, so a
fixed port left by another process cannot block the desktop client.

The WebView assets are an internal implementation detail of the installed window. Clone AI
does not expose a supported browser UI, browser preview command, or Chrome app window.

On Windows, `npm run desktop:build` creates a directly runnable Tauri preview executable at
`src-tauri/target/x86_64-pc-windows-msvc/release/clone-ai-desktop.exe`. A distributable
installer, tray behavior, notifications, global shortcut and native approval flow remain
beta hardening work.

On Apple Silicon macOS, `npm run desktop:mac:build` creates a self-contained
`dist/Clone AI.app`, a compressed `dist/Clone AI-macOS-arm64.zip`, and a
`dist/Clone AI-macOS-arm64.dmg`. The native Swift shell hosts a WebKit window and starts
the bundled Node runtime as a supervised child, waiting for its loopback ready event. The
default workspace is `~/Documents/Clone AI`; the owner can change it in Settings. This is
an ad-hoc signed local build, not a notarized App Store or internet-distribution artifact.
The build needs a self-contained arm64 Node.js 26+ runtime: one whose `node` links only
`/usr/lib/` and `/System/Library/` libraries, so not Homebrew's. Unpack the official
tarball from nodejs.org into `~/.cache/clone-ai/` as `node-v<version>-darwin-arm64`; the
build takes the highest version there. Set `CLONE_AI_MAC_NODE` to an explicit executable
to choose another.

Run `npm run hooks:install` once per clone: a tracked pre-push hook rebuilds the bundle on
every push to `main` that changes `src/`, `apps/desktop/`, the package manifest, or
`scripts/build-macos-app.mjs`. A running window keeps the old code until it is reopened.

For development, run `npm run desktop:dev`. It still opens the real native `.app`, but the
app reads TypeScript and WebView assets directly from this workspace. Changes under `src/`
or `apps/desktop/ui/` automatically restart only the supervised sidecar and reload the
window. Changes to the Swift shell rebuild the `.app` and relaunch it. Keep the command
running while editing; press `Ctrl+C` to stop both the watcher and the app.

The window has no native toolbar; the sidebar owns navigation and runs to the top edge.
The Workbench dialog is the six-choice starter picker, and successful results render
inline in the conversation. The macOS menu bar provides File, Edit, View, and Window
menus, with keyboard shortcuts for the same destinations. No browser window is exposed.

The macOS shell also installs a menu bar status item with **Show Window** and **Quit**
actions. Show Window reopens, restores, or activates the existing window; Quit goes
through the normal application termination path, so a launchd-owned resident daemon is
detached rather than killed.

The macOS shell registers **Command+Shift+Space** as a global shortcut through Carbon,
so the resident window can be summoned from any app without an Accessibility grant.
Registration is best-effort: a conflicting shortcut leaves the app running without the
hotkey instead of crashing.

The macOS shell follows standard persistent-app behavior: closing the last window keeps
the local runtime alive, and reopening from the Dock shows the existing window again.
Only an explicit Dock-menu **Quit** (or operating-system shutdown) stops the supervised
runtime.
