# Isolated computer-use workspaces

[简体中文](computer-use.zh-CN.md)

`computer-use` is an optional Clone AI MCP integration that runs validation in a
separate computer space, not on the owner's live desktop. Agent actions never
move the owner's cursor, send host keyboard events, activate the owner's
windows or draw overlays on the owner's screen. Two isolated backends are
available:

- **Isolated browser workspace (default).** A disposable headless Chrome
  process with its own temporary profile and fixed viewport. It can validate
  web/UI pages on explicitly allowed `http(s)` origins without Accessibility,
  Screen Recording, the owner's browser cookies, extensions, tabs or clipboard.
- **Remote macOS guest.** SSH starts the Swift helper with `--isolated-guest`
  inside an owner-provisioned dedicated macOS VM or remote Mac. That guest has
  its own desktop, applications and permissions; the local desktop is never
  touched.

## Runtime isolation gate

A server with id `computer-use` is admitted only when its `mcp.json` entry
declares:

```json
{ "isolation": "isolated" }
```

An older shared-desktop entry without that declaration is kept in the file but
marked disabled, and the loader reports a configuration error. Neither the Main
Agent nor a Worker receives its tools until it is reinstalled with an isolated
backend.

## Isolated browser backend

Preview the configuration:

```sh
node --experimental-strip-types scripts/install-computer-use.mjs \
  --url http://127.0.0.1:8135/ --print
```

Add `--allowed-origin https://app.example.test` (repeatable or comma-separated)
for additional origins, `--width` / `--height` for the viewport, `--chrome` for
an explicit browser binary, `--clone-home` for a separate test configuration,
and remove `--print` to install. The installer copies
`isolated-browser-computer-use.ts` into `<clone home>/mcp-servers/` and writes
the enabled `computer-use` entry with `isolation: "isolated"`.

The browser backend exposes pixel-level workspace controls:

| Tool | Risk | Use |
| --- | --- | --- |
| `computer-use.screenshot` | read | Capture the isolated viewport as PNG plus URL, title and size |
| `computer-use.navigate` | write | Open an `http(s)` URL in an allowed origin |
| `computer-use.click` | write | Click viewport pixels, with optional button and click count |
| `computer-use.type` | write | Insert text into the focused control |
| `computer-use.key` | write | Press a bounded key with optional modifiers |
| `computer-use.scroll` | write | Scroll at viewport pixels |
| `computer-use.drag` | write | Drag inside the viewport |
| `computer-use.wait` | read | Wait 0–3000 ms and capture a fresh screenshot |
| `computer-use.act` | write | Run up to 12 of the actions above in one call |

`click`, `type`, `key`, `scroll`, `drag`, `navigate` and `act` return a fresh
screenshot so the model can verify the visible result in the same round.
Clipboard shortcuts (`cmd/ctrl+c`, `v`, `x`) are refused because the OS
clipboard is shared with the owner. Each MCP server owns one Chrome process and
one temporary profile; closing the server removes the profile.

The workspace is headless and isolated at the browser-process level. It is not
a network sandbox: it can reach URLs under the origins the owner explicitly
allowed, and page code behaves like normal web code inside that browser.

## Remote macOS guest backend

For native macOS applications, use a dedicated macOS VM or a separate Mac as
the agent's computer. Build the helper, copy it into that guest, grant
Accessibility and Screen Recording there, and configure non-interactive SSH
key access from this machine. Example:

```sh
node --experimental-strip-types scripts/install-computer-use.mjs \
  --remote-host clone@mac-vm.local \
  --remote-helper /opt/clone/CloneAIComputerUse \
  --app-id com.apple.Calculator --app-id com.apple.TextEdit \
  --print
```

Omit `--print` to write the configuration. The installer creates an
`/usr/bin/ssh -T` stdio MCP server that runs:

```sh
'/opt/clone/CloneAIComputerUse' 'com.apple.Calculator,com.apple.TextEdit' --isolated-guest
```

The Swift helper refuses normal startup unless `--isolated-guest` is present,
and this installer rejects `--app-id` unless `--remote-host` is supplied.
Inside that guest it keeps the semantic `snapshot`, `press`, `set_text`,
`screenshot`, `click`, `scroll`, `press_key`, `highlight` and `act` tools, its
allowlist, secure-field refusal and foreground checks. Those restrictions now
apply only to the guest's own desktop, never to the installer host.

## Verification

```sh
node --experimental-strip-types --test \
  test/computer-use.test.ts test/isolated-browser-computer-use.test.ts test/mcp.test.ts
```

The browser test launches real headless Chrome against a loopback fixture and
checks separate profile/process launch, PNG screenshots, click, typing, scroll,
origin refusal, clipboard refusal, batch `act`, profile cleanup and stdio MCP
handshake. The Swift test compiles `computer-use.swift`, verifies startup
without `--isolated-guest` exits with an error, runs the safety/cancel self-tests
and checks the MCP handshake with the flag.
