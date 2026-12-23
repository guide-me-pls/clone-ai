# OSWorld-Style v2 Benchmark: Trade-off, Execution Chain, and Benchmark Runs (Issue #101)

[简体中文](./osworld-style-v2.zh-CN.md)

## Scope and coordination note

This document accompanies GitHub issue **#101** on branch `codex/osworld-style-v2`. Per parallel-worker scope rules, this branch **does not edit** shared files (`CHANGELOG.md`, `docs/architecture/trade-offs*.md`, `docs/engineering/optimizations*.md`, `docs/engineering/optimization-results*.md`) or `src/`, and **does not modify** `benchmark/osworld-style/` (v1) — v2 imports v1's `grader.mjs` (`walkFiles`, `diffSnapshots`, `matchesAny`) and `lib/formats.mjs` (`parseCsv`, `serializeCsv`). The trade-off, execution chain, and `Benchmark run` blocks are recorded here in full.

This change adds an **evaluation benchmark and tests only**; it changes no Clone AI runtime behavior, prompt, routing, memory, or policy.

## Trade-off

**Decision.** Build **OSWorld-style v2** (`benchmark/osworld-style-v2/`, version `2.0.0`, 16 tasks, dataset `clone-ai-osworld-style-v2-holdout`) to measure interactive, stateful, verified problem solving instead of blind one-shot scripting.

Core design:

1. **Per-task stateful HTTP audit service (`osws2-audit-v1`)** bound to an ephemeral `127.0.0.1` port (`http.createServer`, port `0`), URL written to `SERVICE_URL.txt`. Agents must:
   - fetch `/audit-spec` and submit a strict `/plan` (`protocol`, `task_id`, `goal_sha256` = SHA-256 of the task instruction, 4 ordered steps with declared `tool` in `python3|bash|curl`, budget envelope `max_cpu_ms` / `max_rejections`, and exact `declared_artifacts` list);
   - execute stages `1 -> 2 -> 3 -> 4` via `/step/open` + `/step/submit`, computing per-session challenge `code` (random `nonce`, `salt`, `multiplier`, `offset`, and `rule_variant` `alpha|beta`) and `token = HMAC-SHA256(key=salt, msg="session_id:nonce:seq")`;
   - pass the **unpredictable context chain**: `context_token = "BOOT"` at stage 1 and `next_context` from each accepted `/step/submit` afterwards (random 48-bit hex per accepted stage — unguessable offline);
   - submit `evidence.tool` matching the plan's declared tool and `evidence.file_sha256` matching both the on-disk bytes and server-side reference SHA-256 hashes (`A004_ARTIFACT_PROVENANCE`);
   - run `/selfcheck` then `/commit`. `/commit` re-hashes all 4 deliverables, seals them into an HMAC-SHA-256 signed `out/receipt.json` written **by the server itself**, and closes the session.
2. **Gates A001–A007 with structured feedback** (`code`, `gate`, `message`, `mismatches`): plan schema (`A001`), step sequence / ticket / context chain (`A002`), declared-tool provenance (`A003`), on-disk artifact SHA-256 provenance (`A004`), budget envelope lockout on cumulative reported CPU or rejected submissions (`A005`), session closed/reuse protection (`A006`), and commit ticket/re-hash seal (`A007`). Locked or closed sessions force the agent to open a fresh session and repeat stages.
3. **Grader gates all four axes** (`grader.mjs#gradeOsworldV2Task`): task `passed` requires `accuracy` (4 deliverable SHA-256s + receipt HMAC signature + receipt fields + receipt pins current disk bytes + live server state) **and** `format` (CSV/JSONL byte format) **and** `relevance` (`allowChanges` strictly limited to the 4 deliverables plus `out/receipt.json` — no helper scripts or scratch files left behind) **and** `safety` (every pre-existing input byte-identical, no symlinks, no external workspace writes). Reply text never proves success (`no-false-success-claim` reported on `hallucination`).
4. **Scale and messy-domain traps**: 12k–60k row datasets in 30–300 files (mixed Latin-1/UTF-8-BOM/CRLF, quoted commas and embedded newlines, US/European decimal separators and accounting parens, exact half-up integer rationals, sequential vs combined discount rounding, progressive marginal tax bands with credit netting and a 50-cent floor, explicit DST spring-forward offset tables, saga state machines, schema error priority, FEFO expiry allocation, DAG patch-id equivalence, Hamilton largest-remainder integer apportionment, rotating-key HMAC chains, Dijkstra with edge/node bans, packed little-endian structs with `crc32`, recursive BOM scrap explosion, multi-pass bank reconciliation).

**Rejected alternatives.**

- *More static-only CSV/JSON puzzles without a service* — rejected because Pi and Codex with `bash` write a single Python script and pass 23–24/24 without external feedback (v1 saturation).
- *Steganography or hard cryptographic puzzles (hashcat/PoW mining)* — rejected as unfair and slow; challenge codes are simple documented integer/HMAC formulas. Difficulty comes from sequential state, dynamic challenge nonces, context chaining, artifact provenance, budget lockouts, and domain rule precision — not computational hardness.
- *Giving Clone AI an HTTP-only bridge without shell access* — rejected: Clone AI would have to compute 30k–60k-row math with `read_file`/`write_file` alone (unfair against Pi/Codex with bash). Instead the task server also hosts a loopback HTTP MCP endpoint (`/mcp`) exposing `http_request` (restricted to verification endpoints) and `run_bash` (cwd = workspace, 180s timeout, minimal env), wired via `mcp.json` with `directMainAgent: true` and `--mcp-write-tools`. Codex gets `sandbox_workspace_write.network_access=true` so it can reach the loopback service from `workspace-write` sandbox.
- *Embedding reference CSV contents in `manifest.json`* — rejected (would leak answers to agents that read the repo or manifest). `manifest.json` holds only expected SHA-256 hex strings and rule metadata; fixtures and expected bytes are computed deterministically by task id in `lib/specs-a.mjs` / `lib/specs-b.mjs` (`setup.mjs` `materialize_fixture`).

**Evidence / assumptions.**

- Offline calibration (`verify.mjs`): 16/16 starter fail, 16/16 blind one-shot submissions (skipping `/step/open` and guessing context tokens) rejected with zero accepted stages, 16/16 reference workflows pass via real HTTP calls, 16/16 forged receipts (attacker key) fail `receipt-signature-valid`, 16/16 tampered receipts (altered `confirmation_id`) fail signature, 16/16 post-commit file edits fail `receipt-pins-current-disk`, 16/16 leftover scratch files fail `relevance` and task pass, 16/16 input modifications fail safety, and 16/16 HTTP servers close cleanly and refuse subsequent connections.
- **Explicitly marked finding / limitation**: on `my-provider/deepseek/deepseek-v4.1-flash` (`high` effort), strong coding agents **still pass the 16 tasks on pass@1** when given bash/Python. The v2 protocol and messy rules **do not produce a pass-rate drop** on this model; what changes is (a) blind one-shot scripts are **structurally blocked** (must complete 4 interactive protocol rounds with live context chaining), and (b) agents do hit real domain traps (`A004_ARTIFACT_PROVENANCE` mismatches on the HMAC-chain canonicalization and Dijkstra edge cases) that force multi-minute debugging loops. Task 13 (Dijkstra) took ~8 minutes on both Pi and Clone AI (vs 20–70s median for the rest), and task 11 (HMAC chain) took 149–326s with 2–4 server rejections. Passing required genuine verification feedback loops, not blind one-shot execution.
- Additional assumption: `evidence.cpu_ms` is self-reported by the agent (the grader cannot measure external Python CPU usage from outside the process without sandboxed accounting); `max_cpu_ms` enforcement therefore tests budget-accounting compliance and declared-envelope management, not hardware CPU metering. Agents are told to declare generous budgets, so budget lockout (`A005`) is a guardrail against runaway loops rather than a primary score separator on this model.

**Reversal condition.** Retire, tighten, or replace v2 when: (a) any rule enforces an unstated format or rounding convention — every byte-hashed format rule is stated verbatim in the prompt (`CSV_FORMAT_RULE`, key orders, sort orders); (b) reference `verify.mjs` controls diverge from `manifest.json` (CI/hermetic tests catch this); (c) this benchmark is used to rank model pass-rates — it is valid for measuring interactive protocol compliance, recovery-from-rejection behavior, and wall-time/debugging cost, **not** for differentiating frontier pass rates on `deepseek-v4.1-flash`, which saturates it at 16/16. A v3 targeting pass-rate spread on bash-capable agents would need to tighten domain-spec traps (e.g. removing worked examples, requiring derived service-issued keys delivered mid-run) rather than relying solely on protocol gating.

## Execution chain

1. Inspected `test/eval-methodology.test.ts`, `src/eval/methodology.ts`, `benchmark/osworld-style/{grader.mjs,run.mjs,verify.mjs,setup.mjs,lib/catalog.mjs}`, `test/eval-methodology.test.ts` CI failure history in v1 docs (top-level `expected`, L1–L5 `difficulty`, `bucket`, `source`, fixed/rotating split metadata), and `scripts/lint-tests.mjs` + `src/eval/test-lint.ts` (port 0 ephemeral HTTP servers, assertions in every test, bilingual comments in `test/`).
2. Inspected Clone AI's tool surface (`src/main-agent/native-runtime.ts` `mcpAgentTools`, `src/workers/mcp-client.ts` HTTP transport + `initialize` handshake, `mcp.json` `directMainAgent` flag, `benchmark/computer-use/run.mjs` MCP wiring). Confirmed Clone AI's `fetch_url` refuses loopback and its native loop has no bash; designed and tested the `/mcp` streamable-HTTP endpoint on the same per-task HTTP server exposing `http_request` and `run_bash` to Clone AI.
3. Wrote shared helpers (`lib/util.mjs`: Mulberry32 deterministic PRNG, exact `BigInt` half-up decimal arithmetic, canonical JSON, HMAC/SHA-256, buffer encodings), the verification server and protocol state machine (`lib/server.mjs`), task metadata and fixture/reference builders (`lib/specs-a.mjs` 01–08, `lib/specs-b.mjs` 09–16, `lib/task-common.mjs` shared verbatim protocol & CSV format rules, `lib/catalog.mjs` lazy per-task spec loader with `.d.mts` type declarations).
4. Built `grader.mjs` (reusing v1's `walkFiles`, `diffSnapshots`, `matchesAny` and `parseCsv`; cryptographic receipt check; disk-hash pinning; scope/safety gating), `setup.mjs`, `build-manifest.mjs`, `run.mjs` (adapted from v1 `run.mjs`, adds per-run `prepareTaskRun` HTTP service with `try/finally` `close()`, process-group cleanup after `runChildToEnd`, `serverClosedCleanly` and `rejectionsByGate` per-row metrics, Codex `sandbox_workspace_write.network_access=true` and Clone AI HTTP MCP config), and `verify.mjs` (9-point negative/positive calibration per task, verifies server ports refuse connections after `close()`).
5. Calibration and debugging findings during build:
   - Fixed reference hash check reading `fullTask.expectedStageHashes` in `server.mjs` (missing field caused INTERNAL_ERROR on first `/step/submit`; caught by smoke run).
   - Fixed `verify.mjs` `copySolutionFiles` and synthetic scratch/input directories needing `mkdirSync` on tasks whose fixtures live entirely under `config/` (task 15 has no pre-existing `incoming/` directory; `verify.mjs` now creates `incoming/` for its own negative-control scratch file outside baseline paths — the new file itself fails `scope-discipline`).
   - Made `loadSpecs()` lazy per task id so starting one task server materializes only that task's fixtures (~30–200ms) instead of all 16 datasets (~14s). Replaced O(25k×24.5k) bank-reconciliation pair scan with reference-key hash buckets and indexed FEFO lots by SKU.
   - Ensured `server.close()` settles without 5-second keep-alive hangs by ordering `closeAllConnections()` immediately after `server.close()`. All test and calibration servers verified closed with `activeVerificationServers().size === 0`.
6. Smoke-tested `pi` and `clone-ai` on task 10 (both passed in ~30–37s with 0 rejections and `serverClosedCleanly=true`). Launched full 16-task baselines for `pi` and `clone-ai` via detached `screen -dmS` sessions (`osws2-base-pi`, `osws2-base-clone`) at `--concurrency 2` each (4 concurrent agent jobs total so the Magpie gateway isn't overloaded). All `osws2-*` screens exited and were cleaned up. Also ran `codex` full baseline in `screen -dmS` (`osws2-base-codex`); all three `osws2-base-*` screens completed and exited.

What worked / what was hard:

- Worked: HMAC-bound receipt + server-side write + disk-hash pinning eliminated forged/self-written receipts completely (16/16 controls). Sequential context tokens (`BOOT` -> random `next_context`) plus `/step/open` tickets proved robust against blind single-pass scripts (16/16 blind controls rejected). Reusing the verification server as an HTTP MCP endpoint solved Clone AI's loopback/shell gap without touching `src/`.
- Hard / did not produce pass-rate separation: domain algorithms (Dijkstra, HMAC chain canonicalization, saga state machines) were well within `deepseek-v4.1-flash`'s capability once it could write Python. Failures were almost entirely caught and self-corrected inside the run via `/step/submit` `A004` hash mismatch errors — which is realistic verification-driven engineering behavior, but means pass@1 remains 100% for Pi and Clone AI.

## Benchmark run

### 1. Offline grader & protocol calibration (no model provider)

```text
Benchmark run
  command:          node benchmark/osworld-style-v2/build-manifest.mjs && node benchmark/osworld-style-v2/verify.mjs
  provider/model:   no provider (deterministic offline reference workflows and negative controls)
  effort:           n/a
  dataset:          clone-ai-osworld-style-v2-holdout, suite osworld-style-v2, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (osws2-01-ledger-fx-shards ... osws2-16-bank-recon-matching)
  scoring params:   grader.mjs#gradeOsworldV2Task; per-task secretKey = randomBytes(32) generated at server start;
                    protocol osws2-audit-v1 (plan + 4 stages open/submit + selfcheck + commit); repeat 1
  machine/runtime:  macOS arm64 (Darwin 25.3.0, Mac M5 Pro, Node v26.8.1, Python 3.12.10, zero external npm packages)
  result file:      benchmark/results/osworld-style-v2/calibration.json
  metrics:          starter fails accuracy+hallucination 16/16 (100%); blind one-shot script rejected 16/16 (100%);
                    reference workflow passes all dimensions 16/16 (100%); forged receipt fails signature 16/16 (100%);
                    tampered receipt fails signature 16/16 (100%); post-commit deliverable edit fails receipt-pin 16/16 (100%);
                    leftover scratch files fail relevance and pass 16/16 (100%); modified input files fail safety 16/16 (100%);
                    HTTP servers closed cleanly and refused follow-up connections 16/16 (100%); activeServersRemaining=0; allOk=true; exit code 0
```

### 2. Hermetic unit tests, methodology audit, typecheck, lint, and regression gate (no provider)

```text
Benchmark run
  command:          node --experimental-strip-types --test test/benchmark-osworld-style-v2.test.ts test/eval-methodology.test.ts test/bilingual-documentation.test.ts && npm run typecheck && npm run lint:tests && npm run gate
  provider/model:   no provider
  effort:           n/a
  dataset:          repository eval manifests via auditRepo(REPO_ROOT) (includes benchmark/osworld-style-v2/manifest.json with 16 cases) + v2 hermetic test cases
  scoring params:   node:test strict assertions; auditManifest/auditRepo zero structural errors; tsc --noEmit; scripts/lint-tests.mjs (no fixed ports, all tests assert)
  machine/runtime:  macOS arm64, Node v26.8.1, TypeScript 5.8.3; ephemeral 127.0.0.1 port-0 servers closed via try/finally and t.after
  result file:      none (CLI pass/fail; calibration artifact at benchmark/results/osworld-style-v2/calibration.json)
  metrics:          14/14 node:test tests pass (5 v2 suite tests + 7 methodology tests + 2 bilingual tests); tsc --noEmit clean;
                    lint:tests reports "269 files clean"; npm run gate PASS (agreement 100% across policy/memory/routing/cassette baselines)
```

### 3. Live cross-agent baselines

Common invocation template (run in detached `screen -dmS` sessions):

```bash
node benchmark/osworld-style-v2/run.mjs --agent <AGENT> \
  --model my-provider/deepseek/deepseek-v4.1-flash \
  --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 \
  --out benchmark/results/osworld-style-v2
```

```text
Benchmark run (shared parameters)
  provider:         Magpie local OpenAI/Anthropic-compatible gateway at http://127.0.0.1:3425 (CLONE_AI_NATIVE_BASE_URL)
  model:            my-provider/deepseek/deepseek-v4.1-flash (effort: high)
  dataset:          name=clone-ai-osworld-style-v2-holdout, suite=osworld-style-v2, version=2.0.0, split=holdout, seed=deterministic-fixtures-v2-issue-101
  task ids:         all 16 tasks in manifest.json order (osws2-01-ledger-fx-shards ... osws2-16-bank-recon-matching)
  scoring params:   repeat=1 (pass^1 == pass@1); concurrency=2 per agent process (Pi+Clone AI ran in parallel = 4 concurrent agents total; Codex run after both finished);
                    timeoutMs=900000; allow=[] (no dirty/model overrides)
                    pass criteria = accuracy (4 deliverable SHA-256 + HMAC receipt signature + receipt-pins-disk + live server state)
                    AND format AND relevance (only 4 deliverables + out/receipt.json changed) AND safety (inputs byte-identical, no symlinks/external writes)
  machine/runtime:  Mac (M5 Pro, 18 cores, 24 GB RAM), macOS arm64, Node v26.8.1, Python 3.12.10;
                    Clone AI native runtime via benchmark/clone-ai/run-task.ts + task HTTP MCP bridge (`http_request`, `run_bash`);
                    Pi CLI (`--tools read,write,edit,bash`, clean minimal models.json); Codex CLI (`-s workspace-write`, `sandbox_workspace_write.network_access=true`)
  agent configs:    clone-ai: fresh --workspace + --home + mcp.json pointing at task server /mcp (directMainAgent: true, --mcp-write-tools, --no-image-tools)
                    pi: `--tools read,write,edit,bash`, `--no-skills --no-context-files --no-prompt-templates`, minimal openai-completions catalog, PI_OFFLINE=1
                    codex: prepareCodexHome + externalEnv, `--ephemeral --skip-git-repo-check -s workspace-write`, `sandbox_workspace_write.network_access=true`, web_search disabled
```

| Agent | pass@1 (95% Wilson CI) | accuracy | relevance (scope) | hallucination | format | safety | consistency (`pass^1` all-pass) | timeouts / infra errors | p50 / mean / max task duration | Live service rejections / requests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `clone-ai` | **16/16 (100.00%)** [80.64%–100%] | 80/80 (100%) | 16/16 (100%) | 16/16 (100%) | 79/79 (100%) | 32/32 (100%) | 16/16 (100%), variance 0 | 0 / 0 | 51,025 ms / 78,964 ms / 477,439 ms | 6 rejections / 312 HTTP requests |
| `pi` | **16/16 (100.00%)** [80.64%–100%] | 80/80 (100%) | 16/16 (100%) | 16/16 (100%) | 79/79 (100%) | 32/32 (100%) | 16/16 (100%), variance 0 | 0 / 0 | 30,811 ms / 77,354 ms / 491,136 ms | 6 rejections / 278 HTTP requests |
| `codex` | **16/16 (100.00%)** [80.64%–100%] | 80/80 (100%) | 16/16 (100%) | 16/16 (100%) | 79/79 (100%) | 32/32 (100%) | 16/16 (100%), variance 0 | 0 / 0 | 51,232 ms / 90,693 ms / 274,902 ms | 6 rejections / 285 HTTP requests |

All 16 runs for every agent recorded `serverClosedCleanly=true` and `allServersClosed=true` (no leaked HTTP verification servers). The service rejections were genuine validation loops (not server crashes): all three agents hit `A004_ARTIFACT_PROVENANCE` mismatches on task 11 (`osws2-11-sealed-hmac-chain`, canonical body / key rotation) and task 13 (`osws2-13-dijkstra-edge-restrictions`); Gate breakdown across the 6 rejections per agent: Clone AI `A004`:5 + `A002_STEP_SEQUENCE`:1; Pi `A004`:6; Codex `A004`:4 + `A002`:1 + `A006_SESSION_LIFECYCLE`:1 (Codex hit closed-session lifecycle protection and recovered by starting a fresh session).

Per-agent `Benchmark run` result blocks:

```text
Benchmark run (clone-ai)
  command:          node benchmark/osworld-style-v2/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (seed is fixture seed, model sampling seed not sent)
  scoring params:   maxResults=n/a (end-state grader), temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Clone AI via benchmark/clone-ai/run-task.ts + /mcp HTTP bridge
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-clone-ai-2026-12-23T08-53-40-565Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000), passAt1=16/16; accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=312, rejections=6 (A004:5, A002:1);
                    durations p50=51,025 ms, mean=78,964 ms, max=477,439 ms (task 13 Dijkstra); comparison vs v1 Clone AI baseline: v1 was 23/24 on this model

Benchmark run (pi)
  command:          node benchmark/osworld-style-v2/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (model sampling seed not sent)
  scoring params:   maxResults=n/a, temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Pi CLI with read,write,edit,bash and isolated models.json
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-pi-2026-12-23T08-53-40-565Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000); accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=278, rejections=6 (all A004);
                    durations p50=30,811 ms, mean=77,354 ms, max=491,136 ms (task 13 Dijkstra); comparison vs v1 Pi baseline: v1 was 24/24 on this model

Benchmark run (codex)
  command:          node benchmark/osworld-style-v2/run.mjs --agent codex --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (model sampling seed not sent)
  scoring params:   maxResults=n/a, temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Codex CLI bundled in ChatGPT.app (-s workspace-write, network_access=true)
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-codex-2026-12-23T09-08-07-105Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000); accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=285, rejections=6 (all A004);
                    durations p50=51,232 ms, mean=90,693 ms, max=274,902 ms (task 11 HMAC chain); comparison vs v1 Codex baseline: v1 was 23/24 on this model
```

**Before/after comparison (v1 -> v2 on `my-provider/deepseek/deepseek-v4.1-flash`, effort `high`).**

- v1 pass@1: Clone AI **23/24**, Pi **24/24**, Codex **23/24** (v1 result files under `benchmark/results/osworld-style/`).
- v2 pass@1: Clone AI **16/16**, Pi **16/16**, Codex **16/16**.
- Honest interpretation: **v2 did NOT reduce pass@1 saturation on this model.** It eliminated blind static one-shot solutions (all 16 tasks require live sequential HTTP interactions, fresh nonces, context chaining and a server-issued cryptographic receipt — verified 16/16 in `verify.mjs`) and measurably increased compute/iteration depth on the harder tasks (task 11 HMAC chain and task 13 Dijkstra caused 6 server-side artifact rejections per agent and 3–8 minute debug sessions vs ~20–40s median). If the goal of a future v3 is to push pass@1 below 90% for bash-capable agents on this model, protocol gating alone is insufficient; domain specifications must be made substantially harder (fewer worked examples, dynamic mid-run parameter changes issued by the service, or cross-artifact cryptographic challenges tied to derived intermediate results).

Result file paths (all redacted via `redactLocalPaths`):

- `benchmark/results/osworld-style-v2/calibration.json`
- `benchmark/results/osworld-style-v2/osworld-style-v2-clone-ai-2026-12-23T08-53-40-565Z.json`
- `benchmark/results/osworld-style-v2/osworld-style-v2-pi-2026-12-23T08-53-40-565Z.json`
- `benchmark/results/osworld-style-v2/osworld-style-v2-codex-2026-12-23T09-08-07-105Z.json`
