# Local setup guide

**English** · [简体中文](local-setup.zh-CN.md)

Clone AI is a local-first desktop application for macOS and Windows (Beta). The
window is served by a resident local runtime (`src/desktop-sidecar.ts`) over
loopback; the runtime owns the journal, memory, scheduling, approvals and
Cloudark. Nothing leaves the device unless you configure an external model or
integration.

**Naming:** 云舟（Cloudark）is Clone AI's orchestrator; internal event and config identifiers such as `main_agent.turn_*` and `maxConcurrentMainAgents` keep their historical names.

## 1. Requirements

- macOS 13.5+ on Apple Silicon with Xcode Command Line Tools (`swiftc`,
  `codesign`), or Windows with the Tauri build prerequisites.
- Node.js 26+ — the runtime runs TypeScript directly, with no build step.
- Git.

## 2. Build and launch

```bash
git clone https://github.com/guide-me-pls/clone-ai.git
cd clone-ai
npm install --ignore-scripts
npm run desktop:mac:build
open "dist/Clone AI.app"
```

`npm run desktop:dev` builds the native shell on demand and launches the live
source; use it while changing the UI or the runtime.

## 3. The resident runtime

The window is not the runtime. Install the per-user LaunchAgent once:

```bash
node scripts/install-daemon.mjs            # installs and loads ai.clone.companion
node scripts/install-daemon.mjs --uninstall
```

After that the twin starts at login, restarts after a crash, and keeps running
when you close the window — the app attaches to the endpoint the daemon
publishes (`~/.clone/companion-endpoint.json`). Re-run the installer after a
node upgrade, because the plist pins an absolute node path.

### Maintenance automation

`npm run repair`, `scripts/nightly-rsi.mjs` and the eval companions run in
their own clone home (`<repo>/.automation/<purpose>`, or
`CLONE_AI_AUTOMATION_HOME`). It is seeded once with
`config.json`/`settings.json`/`providers.json`/`mcp.json`/`policies.json` from
`~/.clone`; the journal, memory, sessions, token, endpoint and locks are never
copied. The repair lane reads failed traces from the owner's home read-only.
`CLONE_AI_AUTOMATION_REFRESH=1` re-seeds the config copy;
`CLONE_AI_ALLOW_OWNER_HOME=1` is the explicit escape hatch for sharing the live
home. There is no browser preview: the installed window is the only UI. Use
`npm run desktop:dev` for live-source UI work.

## 4. Configure the model

Open **设置 → 模型与账号** to import a subscription account, add an API-key
profile, or connect the local Magpie gateway. **设置 → Agent** keeps the gateway,
built-in worker and runtime connection. Keys are write-only: after saving, the app
shows only that they are stored. `CLONE_AI_NATIVE_MODEL`,
`CLONE_AI_NATIVE_BASE_URL` and `CLONE_AI_NATIVE_API_KEY` remain available for
development.

### Cloudark runtime

The native in-process runtime is the only Cloudark runtime. It writes the same
`main_agent.turn_*`, `agent.tool_*` and `usage.recorded` events, uses the turn
ledger as its transcript, and answers `search_history` from that ledger. It
streams tokens as they arrive and compacts a long transcript deterministically:
the newest turns stay verbatim within a 12,000-character budget, older turns
become a bounded summary, and the full text stays in the turn ledger. Image
attachments are sent as OpenAI-style data URLs in the current message; they are
per-turn and not stored in the ledger.

## 5. Owner controls in the app

- **对话** — ask, approve or reject an external action, and accept or reject a
  result that needs review. When Cloudark needs a choice it asks with
  2–4 buttons in the chat; your click resumes the same turn. Pending approvals
  and reviews from every task are docked at the top of the conversation you are
  reading; no task page has to be opened.
- **设置 → 模型与账号** — subscription login, API import, local model profiles
  and connection status.
- **设置 → Agent** — gateway, built-in worker and runtime connection.
- **设置 → 工具与技能** — MCP servers, skills and computer-use installation state.
- **设置 → 权限与安全** — per-domain autonomy and owner-written standing
  policies. Every change is journaled.
- **设置 → 记忆与数据** — the memory library, governed changes and undo, and
  **导出全部数据**: pick a folder and the runtime writes a timestamped archive
  (manifest + copied data) outside the clone home.
- **设置 → 上下文** — compactions and full-history search.
- **设置 → 情境与配置** — current situation and configuration.
- **设置 → 审计与轨迹** — runs, Cloudark turns, Agent invocations, bad cases,
  self-check rounds, improvement suggestions, and cancellation of an active run.

## 6. Workers

Clone AI has one execution provider: the in-process native worker. It is not a
CLI; every tool call is checked against the step's scopes at the moment it is
made, and its token usage is recorded exactly.

| Worker | How it runs | Set up |
| --- | --- | --- |
| Native worker | In-process loop against the selected model account | Configure it in 设置 → 模型与账号 / Agent |

Black-box CLI workers (Claude Code, Codex, the Pi CLI, opencode) were removed.
A CLI hides its tool calls and credentials from the Kernel, so the harness can
neither audit nor gate them. The `external` role has no default provider;
external actions run through a configured governed action connector after
exact owner approval.

### Governed action connectors

The SMTP email action connector is configured in `<clone home>/connectors.json`
under `actions`; credentials are named by environment variable, never stored:

```json
{
  "actions": [{
    "id": "email-action",
    "enabled": true,
    "kind": "smtp",
    "host": "smtp.example.com",
    "port": 587,
    "from": "owner@example.com",
    "to": "owner@example.com",
    "user": "owner",
    "passwordEnv": "CLONE_AI_SMTP_PASSWORD",
    "startTls": true
  }]
}
```

The Main Agent sees the configured action in its briefing. A worker receives
the generated `connector_action` tool only after the owner approves an
`external_side_effect` step whose scope covers `network:<host>:write`; the
Kernel re-checks the approval and scope and records the receipt. Calendar and
third-party action connectors are not wired yet.

For desktop setup, open **Settings → Tools → 连接邮箱**. Choose Gmail/Google,
Outlook/Microsoft, QQ Mail, 163 Mail, iCloud or custom SMTP; the wizard opens
the provider login and authorization-code page, pre-fills host/port/TLS, and
saves the declaration to `connectors.json` while keeping the authorization code
in a 0600 `connectors-secrets.json` file. The status API never returns the
code.

### Worker concurrency

The Kernel decides how many workers may run at once from measured machine
capacity: CPU cores, the 1-minute load average, and free memory. You do not
configure that, and neither does Cloudark — it can only read it
(`get_capacity`) to size a plan.

To pin a ceiling yourself, set `maxConcurrentWorkers` in `config.json`. `0` or
unset means auto. The pin is capped at the core count, and it is re-read on
every dispatch, so a change applies without a restart.

### Cloudark concurrency

Each task is its own Cloudark conversation, with its own transcript. A task
that is executing subtasks does not stop another task from starting. The number
of Cloudark turns running at once is measured from the machine on every
acquisition from CPU and load: half the CPU cores (two when the machine has
room), halved when the 1-minute load is at or above half the cores, never above
eight, and reducible to one under load. Memory is not a bound here — worker
memory is gated where workers run. A turn above the limit waits for a slot; two
prompts for the same task still collide and return 409.

To pin a ceiling yourself, set `maxConcurrentMainAgents` in `config.json`. `0`
or unset means auto; the pin is capped at the core count and applies to the next
turn without a restart.

## 7. Where your data lives

| Item | Location |
| --- | --- |
| Clone home | `~/.clone` (or `CLONE_AI_DATA_DIR`) |
| Journal | `<clone home>/journal.sqlite3` (legacy `journal.jsonl` imported once; `CLONE_AI_JOURNAL=jsonl` for compatibility) |
| Memory | `<clone home>/memory-index.db` + `<clone home>/memory/*.md` |
| Bad cases | `<clone home>/reporting/bad-cases.md` |
| Authority | `<clone home>/policies.json` |
| Failure taxonomy | `<clone home>/outcomes/failures.json` |
| Agent worktrees | `<clone home>/isolated-workspaces/` |
| Owner export | The folder you choose in 设置 → 记忆与数据 |
| Env template | `.env.example` in the repo (names only, never secret values) |

## 8. Platform notes

- **macOS**: MCP server and command child processes run in their own POSIX
  process group and are terminated as a group. The app requires Xcode Command
  Line Tools to build.
- **Windows**: the Tauri shell is still buildable with
  `npm run desktop:build`; `.cmd` shims are resolved to their real executables,
  and child process trees are terminated with `taskkill /T` on timeout.

## 9. First-run checklist

1. `npm run desktop:mac:build` then `open "dist/Clone AI.app"` → the window opens.
2. 设置 → 模型与账号: configure a model account, then send one message → Cloudark replies.
3. 审计与轨迹 → 运行记录 shows the run.
4. 设置 → 权限与安全: domains default to Auto (`act_auto`); protected locations stay closed and external or irreversible work still follows the approval gate unless you explicitly choose 完全允许 (`allow_all`). Choose 批准 (`ask`) for scoped approvals or 观察 (`observe`) to deny writes.
5. 设置 → 记忆与数据 → 导出全部数据: export once, inspect `manifest.json`, then
   move the folder somewhere you can keep.
6. 审计与轨迹 → 坏案例 starts accumulating failures — that file drives your
   optimization loop.

## 10. Maintenance entry points

These are automation scripts, not a product CLI. The desktop app remains the
owner interface.

```bash
npm run traces -- list | export | show <runId> | clear --yes
npm run selfcheck -- [--full] [--repair]
npm run repair -- [--dry-run] [--keep] [--max-traces N] [--agent <id>] [--base <ref>]
npm run audit:export -- [--out <file>]
npm run bench
```
