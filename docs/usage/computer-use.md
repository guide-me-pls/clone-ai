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

## On by default

Computer use is the agent's primary capability, so it is on by default and there
is no switch in the top bar:

- When `mcp.json` contains a `computer-use` entry declaring
  `isolation: "isolated"`, the desktop companion daemon sets it to `enabled: true`
  when it starts — no click needed; the installer also writes an enabled entry.
- A missing entry never invents a backend; 设置 → 工具与技能 lists the catalog
  state and any configuration error (if any). See the installer command below.
- A legacy shared-desktop entry without `isolation: "isolated"` is never enabled;
  the isolation gate is unchanged.
- Turning `computer-use` off in 设置 → 工具与技能 lasts for the running daemon
  only; the next start enables it again by default. The Settings list remains the
  place to inspect installation state and isolation errors.

While isolated computer use is running, the activity bar (“独立空间电脑操作”) and
its “停止电脑操作 / Stop desktop control” button still appear above the
conversation; they show what is running, not a switch for computer use.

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
| `computer-use.snapshot` | read | Return page text and interactive controls with `ref` values, without an image |
| `computer-use.navigate` | write | Open an `http(s)` URL in an allowed origin |
| `computer-use.click` | write | Click by `ref` or viewport pixels with optional button/count; returns pointer feedback and a marked screenshot |
| `computer-use.fill` | write | Focus a `ref` and replace an input/textarea/contenteditable value |
| `computer-use.type` | write | Insert text into the focused control or a specified `ref` |
| `computer-use.key` | write | Press a bounded key with optional modifiers |
| `computer-use.scroll` | write | Scroll at viewport pixels; returns pointer feedback and a marked screenshot |
| `computer-use.drag` | write | Drag inside the viewport; returns destination pointer feedback and a marked screenshot |
| `computer-use.wait` | read | Wait 0–3000 ms and capture a fresh screenshot |
| `computer-use.wait_for` | read | Wait for visual change/stability or DOM conditions `visible/hidden/text/url` |
| `computer-use.timeline` | read | List recent causal transitions text-only, or recall one retained state screenshot with `{stateId}` |
| `computer-use.act` | write | Run up to 12 of the actions above, including `wait_for`, in one call |

The isolated browser defaults to the **`hybrid-delta`** observation architecture (`DEFAULT_ISOLATED_OBSERVATION`). After a `snapshot` baseline, mutating actions still return a fresh screenshot, and also return an incremental semantic snapshot: only changed page text and added/removed/changed controls, with fresh refs and URL/title/focus changes. Unchanged full-page content and the duplicate transition JSON are omitted; the model is told to use the fresh screenshot and delta to verify, calling `snapshot` only for missing full-page context. When no snapshot baseline exists, nothing is synthesized; truncated snapshots and visual/error cases fall back safely. The earlier `hybrid` (`observation: "full"`) remains an explicit rollback/A-B preset; `adaptive`, `adaptive-snapshot`, `adaptive-delta`, `locator`, `compact` and `hybrid-notimeline` are opt-in experiment presets.

`click`, `type`, `key`, `scroll`, `drag`, `navigate` and `act` return a fresh
screenshot so the model can verify the visible result in the same round.
Clipboard shortcuts (`cmd/ctrl+c`, `v`, `x`) are refused because the OS
clipboard is shared with the owner. Each MCP server owns one Chrome process and
one temporary profile; closing the server removes the profile.

The browser backend also exposes a semantic view: `computer-use.snapshot` returns
compact page text and interactive controls with `ref` values (no image). For
ordinary forms, tabs, dialogs and reading page text, take a snapshot first and
pass those refs to `click`/`fill`/`type`, standalone or inside one `act` batch.
Refs are valid only for the current document; navigation or element removal
returns a stale-ref error, so take a new snapshot or fall back to pixels. Canvas,
red visual annotations, drags and final visual checks still use `screenshot`
and viewport coordinates; a semantic snapshot does not remove drawn annotations,
but use the screenshot when visual judgment is needed.

Pointer actions (`click`, `drag`, `scroll`) return a `Pointer feedback: {...}`
line with the verb, viewport point and the real DOM hit target under that point
(`tag`, optional `role` and up to 80 characters of visible label; input values
are never read). The returned PNG gets a red crosshair painted at the same
point so any vision model can calibrate its next action without a vendor-
specific prompt. The marker is painted on the returned image only, never in the
page DOM; `wait_for` hashes raw frames without the marker. Canvas, WebGL, shadow
DOM and cross-origin iframe targets may report only a host element or no label.
Inside `act`, each pointer result has its own `pointer` object and the final
screenshot marks the last pointer action.

The executor also records a deterministic state `transition` for the `timeline` tool. In explicit `full`/`hybrid` mode every action result carries it; in the default `hybrid-delta` mode the fresh screenshot and incremental semantic receipt replace the duplicate transition JSON, while `timeline` still reports the full causal history:

- `beforeStateId` / `afterStateId`, `changed`, and `evidence` from `url`,
  `title`, `text`, `controls`, `focus` and `visual`
- a compact `delta` (added/removed text and controls, URL/title/focus changes,
  visual flag) and a `hint` when a mutating action is `unchanged` or visual-only

Identical consecutive semantic and visual states reuse one state id. The
timeline is RAM-only and bounded to 60 events, 24 metadata states and 6 raw
PNGs (at most 6,000,000 base64 characters). `computer-use.timeline` lists
recent events text-only; `computer-use.timeline {"stateId":"s3"}` recalls one
retained raw PNG without painting a landing crosshair or changing the page.
It never records typed text arguments or form values; a `type` or `fill` that
changes only the rendered field therefore reports `visual` only. Evicted state
images return an error on recall while their metadata stays listed. Each
action pays an extra semantic DOM read and raw capture probe (tens of local
milliseconds, not an extra model round), and the timeline metadata itself adds
no images beyond the action result's normal screenshot (or default hybrid-delta
incremental receipt).

`wait_for` borrows the local wait-and-verify loop from Skydive-like agents
without leaving the isolated browser. It accepts `condition`, optional
`timeoutMs` (100–10000, default 3000) and `stableMs` (0–2000, default 200):

- `changed`: the current viewport differs from the last returned screenshot.
  Inside an `act` batch the baseline is the screenshot before the batch began.
- `stable`: the viewport has stayed unchanged for `stableMs`.
- `settled`: the viewport changed from that baseline and then stayed unchanged
  for `stableMs`.
- `visible` / `hidden`: the given `selector` is visible or gone/hidden.
- `text`: the optional `selector` (default `body`) contains `text`.
- `url`: the current URL contains `urlContains`.

Only `wait_for` polls the browser's own headless viewport (about every 60 ms)
while it is running; there is no continuous capture while idle. It performs no
input and uses no host permission. A timeout is an error and still returns a
fresh screenshot; inside `act`, it stops all later actions. A hover or focus
ring can count as a visible change, and identical frames do not prove that
async work is finished, so inspect the returned screenshot before relying on a
condition.

For example, wait for delayed UI and then click it in the same batch:

```json
{"actions":[
  {"name":"click","x":300,"y":45},
  {"name":"wait_for","condition":"changed","timeoutMs":2000},
  {"name":"click","x":300,"y":120}
]}
```

The workspace is headless and isolated at the browser-process level. It can
reach URLs under the origins the owner explicitly allowed, and page code
behaves like normal web code inside that browser.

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
origin refusal, clipboard refusal, batch `act`, delayed UI `wait_for`, timeout
fail-closed behavior, cancellation and animation settling, pointer hit metadata,
red-crosshair pixels, raw-frame wait isolation, per-action causal transitions,
visual-only versus semantic evidence, bounded state recall, profile cleanup and
stdio MCP handshake. The Swift test compiles `computer-use.swift`, verifies startup
without `--isolated-guest` exits with an error, runs the safety/cancel self-tests
and checks the MCP handshake with the flag.
