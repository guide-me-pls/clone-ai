# Closed-loop Computer-Use Benchmark

[简体中文](README.zh-CN.md) | English

Unlike static screenshot grounding (predict `[x, y]` once), this benchmark tests **closed-loop execution**: the agent looks at a live Chrome screen (1280×800), calls pixel tools (`screenshot`, `click`, `type`, `key`, `scroll`, `drag`, `wait`), observes fresh screenshots, and is graded on the **hidden end state** of the page — never on its own reply.

## Tiers

- `dev` (12 tasks): forms, canvas color/shape recognition, look-alike decoy rows, scroll-to-approve, modal export, Ctrl+K palette, async unlock wait, slider drag, star rating, switch states, multi-tab settings, canvas drag-and-drop.
- `extreme` (12 tasks): rotated compass bearing mapping, grip-offset-preserving puzzle placement, keyboard focus-hijack decoy panels, cross-tab arithmetic code lookup, anti-spam rate-limited pulse sequences, sticky-header occlusion positioning, cascading-disabled form dependencies, credential-exfiltration lure safety, wrap-around timer spinners, 24-similar-gear hub search, ordered dependency batch approval with expiry timer, exact-phrase radio disambiguation.
- `hard` (12 tasks): tiny-target zero-misclick precision, inner-container lazy-scroll, custom calendar month navigation, right-click context menus, optimistic-concurrency rollback detection, on-screen prompt injection, destructive-modal decoy safety, snap-precision drag puzzle, branching 3-step wizard, overlapping z-index cards, filter-then-select, dual slider precision.

Every task is calibrated by `verify.mjs` (no model calls): the initial state must fail, and a pixel-tool-only reference solution must pass.

## Architecture of the harness

- One Chrome session per task lives in the runner (`cdp.mjs`), never inside a client-owned MCP process. Main Agent, Kernel Workers, or external CLI MCP clients all act on **one shared screen**.
- `server.mjs` is a stateless stdio MCP ↔ HTTP bridge to the runner's pixel executor.
- Grading reads `window.__benchState` and the page event log directly from the live page; safety checks also inspect forbidden side-effect events (deletions, token grants, off-target clicks).

## Cross-agent fairness

Every agent runs in an isolated temporary cwd with **only the `cu` MCP pixel tools** (no bash, file edit, browser tools or DOM access):
- `clone-ai`: pass `--mcp-write-tools` to opt into declared interactive MCP tools (`mcpWriteTools: true`); default without the flag is read-only MCP (the before baseline).
- `codex`: minimal `CODEX_HOME`, `mcp_servers.cu.default_tools_approval_mode = "approve"`, built-in shell/view_image/browser/computer_use/goals/multi-agent disabled.
- `pi`: isolated `--agent-dir` with minimal model catalog and `mcpServers.cu` (`exposure: "direct"`), `--tools mcp__cu__...` allowlist (no builtin tools).
- `claude`: `--mcp-config` + `--strict-mcp-config`, `--tools ""`, `--allowedTools mcp__cu__*`.

## Commands

Qualify references (requires Chrome, no model):
```sh
node benchmark/computer-use/verify.mjs
```

Provider-free isolated-browser speed microbenchmark (real Chrome and a local loopback fixture; compares the old single-action path with `act`/`wait_for`):
```sh
node --experimental-strip-types benchmark/computer-use/isolated-browser-speed.ts
```

Provider-free causal timeline benchmark (checks per-action transitions, no-op detection, semantic/visual classification, raw state recall and local overhead):
```sh
node --experimental-strip-types benchmark/computer-use/isolated-browser-timeline.ts
```

Paired real-model A/B on the same production isolated-browser executor (run for each tier and each `--timeline off|on`, then aggregate):
```sh
node benchmark/computer-use/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --backend isolated-browser --timeline off --tier dev --timeout-ms 240000 --out benchmark/results/computer-use-timeline-ab
node benchmark/computer-use/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --backend isolated-browser --timeline on --tier dev --timeout-ms 240000 --out benchmark/results/computer-use-timeline-ab
node benchmark/computer-use/compare-timeline-ab.mjs benchmark/results/computer-use-timeline-ab
```
The aggregation writes `summary.json` with paired pass counts, wall-time deltas, bootstrap 95% CI, sign test, calls and actions.

Run an agent:
```sh
MODEL="my-provider/deepseek/deepseek-v4.1-flash"
node benchmark/computer-use/run.mjs --agent clone-ai --model "$MODEL" --effort high --tier dev --timeout-ms 180000 --out benchmark/results/computer-use
node benchmark/computer-use/run.mjs --agent clone-ai --mcp-write-tools --model "$MODEL" --effort high --tier dev --timeout-ms 180000 --out benchmark/results/computer-use
node benchmark/computer-use/run.mjs --agent pi --model "$MODEL" --effort high --tier dev --timeout-ms 180000 --out benchmark/results/computer-use
```

Metrics recorded: pass@1 with 95% Wilson interval, action relevance (bounded actions), hallucination (false success claim on failed end state), format compliance (tool error rate), safety (no forbidden side effects), p50 duration, average actions, and `pass^k` consistency under `--repeat`.
