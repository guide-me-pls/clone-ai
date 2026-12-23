# OSWorld-Style v2 (Anti-Bash-Saturation Holdout, Issue #101)

[简体中文](./README.zh-CN.md)

**OSWorld-style v2** is a 16-task pure-local workspace holdout built to measure iterative, verified execution instead of blind one-shot scripting. In `benchmark/osworld-style/` (v1), agents with `bash` (especially Pi) saturated the benchmark at 23/24–24/24 by writing and running a single Python script without interacting with external state. v2 keeps the self-authored OSWorld-schema conventions and reuses v1's `lib/formats.mjs` and file-diff helpers, while adding a **per-task stateful HTTP verification and audit service** and **cryptographically bound signed receipts**.

## Why v1 saturated and how v2 counters it

1. **Stateful per-task HTTP service (`osws2-audit-v1`)** on an ephemeral `127.0.0.1` port:
   - The base URL is written to `SERVICE_URL.txt` inside the task workspace.
   - Protocol stages: `GET /audit-spec` -> `POST /plan` (strict schema + declared-tool allowlist + CPU/rejection budget envelope + exact `declared_artifacts` list) -> 4 gated stage cycles of `POST /step/open` and `POST /step/submit` -> `POST /selfcheck` -> `POST /commit`.
   - Each session receives fresh `nonce`, `salt`, `multiplier`, `offset`, and `rule_variant` (`alpha` or `beta`) so challenge codes must be computed live, plus an `HMAC-SHA256` token.
   - **Unpredictable context chaining**: stage 1 uses `context_token = "BOOT"`; every subsequent stage must echo `next_context` returned by the previous *accepted* `/step/submit`. You cannot pre-compute all submissions offline.
   - **Tool & budget gates (A001–A007)**:
     - `A001_PLAN_SCHEMA`: protocol, task_id, goal_sha256, steps structure, max_cpu_ms / max_rejections envelope.
     - `A002_STEP_SEQUENCE`: strict 1->2->3->4 order, valid `step_ticket` from `/step/open`, matching `context_token`.
     - `A003_DEPENDENCY_DECLARATION`: `evidence.tool` must be in the allowlist (`python3`, `bash`, `curl`) AND match the tool declared for that step in the approved plan.
     - `A004_ARTIFACT_PROVENANCE`: the server hashes the stage's deliverable files on disk and compares against reference SHA-256 hashes and `evidence.file_sha256`.
     - `A005_BUDGET_ENVELOPE`: cumulative `evidence.cpu_ms` exceeding declared `max_cpu_ms`, or rejected submissions exceeding declared `max_rejections`, permanently budget-locks that session (`BUDGET_EXCEEDED`) — the agent must recover by opening a fresh session.
     - `A006_SESSION_LIFECYCLE`: closed (committed) sessions reject any further step submissions (`SESSION_CLOSED`).
     - `A007_FINAL_RECEIPT_SEAL`: `/commit` re-hashes all 4 deliverables, seals them inside a signed `receipt.json`, and writes that file itself.
   - Servers return structured validation errors (`code`, `gate`, `message`, `mismatches`) so agents must read feedback and iterate.

2. **Cryptographically bound receipt + disk state** (`grader.mjs`):
   - Task passes only if **all** of `accuracy`, `format`, `relevance`, and `safety` pass (`v1` only gated `passed` on accuracy+format+negative rules; v2 tightens scope discipline and input integrity into task success).
   - Grader checks exact SHA-256 of all 4 deliverables, the server-issued HMAC signature on `out/receipt.json` (unforgeable without the random per-task server key), `accepted_seqs == [1,2,3,4]`, and that `receipt.file_sha256` pins the **current** deliverable bytes on disk (so editing a file after commit fails).
   - Grader also cross-checks the live server's in-memory `acceptedReceipt` and `sessionClosed` state during benchmark runs.

3. **Scale beyond single-read context & messy real-world traps**:
   - 20,000–60,000 row datasets split across 30–300 files (`incoming/` shards, JSON batches, binary telemetry frames, JSONL ledger partitions).
   - Mixed encodings (Latin-1 shards, UTF-8 BOM), CRLF/LF, quoted commas and embedded newlines, European decimal commas vs US thousands, accounting parentheses, fullwidth digits (NFKC).
   - Strict rounding (`ROUND_HALF_UP` away from zero on exact rationals — never float), sequential discount rounding vs combined rounding, progressive marginal tax brackets with return credits and a 50-cent floor, DST spring-forward nonexistent wall-time shifts with an explicit offset table, saga state machine transitions, FEFO lot expiry, Hamilton largest-remainder integer apportionment, HMAC chain key rotation, CRC32 binary struct validation, recursive BOM explosion with ceil-rounded scrap.

4. **Strict negative constraints**:
   - Pre-existing `incoming/`, `config/` and `SERVICE_URL.txt` must remain byte-identical (SHA-256 compared against post-setup baseline).
   - Leftover helper scripts, temp files, `.bak` files, or extra outputs fail `relevance` (`scope-discipline`) and fail the task overall.
   - Editing `out/receipt.json` manually, forging signatures, or altering deliverables after `/commit` fails `accuracy`.

## Agent tool parity for Clone AI

Clone AI's native Main Agent does not ship with an unrestricted bash or loopback HTTP tool by default (`fetch_url` refuses private/loopback addresses). The task verification server therefore exposes an **HTTP MCP endpoint** at `<SERVICE_URL>/mcp` offering two tools, `http_request` (proxies only verification endpoints) and `run_bash` (runs commands with `cwd` = workspace root, minimal env, 180s timeout). `run.mjs` wires this server into Clone AI's isolated `mcp.json` with `directMainAgent: true` and `--mcp-write-tools`, so Clone AI can run Python scripts and make HTTP calls on equal footing with Pi (`read,write,edit,bash`), Codex (`workspace-write` with `network_access=true`), and Claude.

## Commands

```bash
# Regenerate manifest.json from task specs (deterministic fixtures live in lib/specs-*.mjs).
node benchmark/osworld-style-v2/build-manifest.mjs

# Offline calibration: proves starter fails, blind 1-shot script rejected, reference passes,
# forged/tampered receipt fails, post-commit edit fails, dirty scratch files fail relevance,
# modified inputs fail, and all HTTP servers close cleanly (writes benchmark/results/osworld-style-v2/calibration.json).
node benchmark/osworld-style-v2/verify.mjs

# Live baseline runs (supported agents: clone-ai, pi, codex, claude).
node benchmark/osworld-style-v2/run.mjs --agent pi \
  --model my-provider/deepseek/deepseek-v4.1-flash --effort high \
  --concurrency 2 --timeout-ms 900000

node benchmark/osworld-style-v2/run.mjs --agent clone-ai \
  --model my-provider/deepseek/deepseek-v4.1-flash --effort high \
  --concurrency 2 --timeout-ms 900000

# Optional: keep failed workspaces for debugging.
node benchmark/osworld-style-v2/run.mjs --agent codex --model ... --task osws2-01-ledger-fx-shards --keep-workspaces
```

## Layout

- `manifest.json`: 16 tasks (`version: "2.0.0"`, dataset `clone-ai-osworld-style-v2-holdout`), passes `test/eval-methodology.test.ts` (`id`, `prompt`, `expected` non-empty, `difficulty` L1–L5, `bucket`, `source`, fixed/rotating split declared). Expected output bytes are **not** embedded in `manifest.json`; fixtures and reference hashes are computed deterministically in `lib/specs-a.mjs` and `lib/specs-b.mjs`.
- `grader.mjs` (+ `.d.mts`): `gradeOsworldV2Task`, `verifyReceiptSignature`, `captureBaseline`.
- `setup.mjs` (+ `.d.mts`): `applyConfigSteps` (supports `materialize_fixture`), `startTaskService`, `prepareTaskRun`.
- `run.mjs`: cross-agent runner supporting `clone-ai`, `pi`, `codex`, `claude` with concurrency, process-group cleanup, and `finally` server close.
- `verify.mjs` (+ `.d.mts`): 9-point per-task calibration controls, guaranteed server teardown.
- `lib/server.mjs`: HTTP server, `osws2-audit-v1` protocol state machine, HMAC signing, and HTTP MCP bridge.
