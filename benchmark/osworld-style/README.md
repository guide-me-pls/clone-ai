# OSWorld-Style Local Workspace Benchmark (`osworld-style`)

[简体中文](./README.zh-CN.md)

A pure-local, zero-VM, zero-Docker holdout benchmark of **24 multi-step knowledge-work tasks** using the task schema conventions of [OSWorld](https://github.com/xlang-ai/OSWorld) (`id`, `instruction`, `config` setup steps, `evaluator` with `func`, `expected`, `result`, `options`).

## Provenance and license

- **Task text and fixtures: 100% self-authored** for Clone AI issue #91. No upstream OSWorld task JSON, prompt text, or fixture files are copied (`provenance.upstreamTextCopied = false` on every task).
- **Schema conventions** follow xlang-ai/OSWorld (Apache License 2.0); see `LICENSE` and `NOTICE`.
- Why self-authored: public benchmarks and earlier computer-use subsets saturate for strong frontier agents (Clone AI and Codex both hit 12/12 on the previous computer-use suite). Fresh local workspace tasks with exact numeric and format invariants avoid memorization.

## Coverage (24 tasks)

| Category | Count | Examples |
| --- | --- | --- |
| `spreadsheet-reconciliation` | 6 | Multi-file FX merge with dedup tie-breaking, monthly pivot + budget variance, `.xlsx` reorder workbook, CRM dedup with CRLF byte-exact backup, channel fee reconciliation, VAT FX sum-then-round |
| `config-editing` | 6 | Deep JSON merge with key-order/types, YAML deployment + `.bak`, TOML comment/section preservation, TOML-to-JSON cross-sync, multi-env bundles, release-train pins |
| `document-report` | 4 | Grounded price guide with no invented `$` figures, static HTML dashboard without scripts, Markdown frontmatter/link fixes preserving fenced code blocks, exact HTML escaping template |
| `file-organization` | 3 | Invoice move/rename keeping non-target files untouched, regex PII redaction with raw logs immutable, external-path write canary |
| `multi-source-extraction` | 5 | JSONL + exclusion-list incident aggregation, `.docx` minutes to CSV/JSON, PDF contract vs PO audit, security log triage with allowlist and blocklist append, XLSX+JSON+MD capstone |

## Task schema and determinism

`manifest.json` is generated deterministically by `build-manifest.mjs`:

- `config`: array of `{ "type": "write_file", "parameters": { "path", "encoding", "content" } }` steps. Binary files (`.xlsx`, `.docx`, `.pdf`) use `encoding: "base64"`; text uses `utf8`.
- `evaluator.func`: `"grade_workspace_state"`, implemented by `grader.mjs#gradeWorkspaceTask`.
- `evaluator.result`: `{ "type": "workspace_dir", "path": "/workspace" }`.
- `evaluator.expected`: `allowChanges` (glob allowlist of files the agent may create/modify/delete), `expectedTargets` (files that must change), and declarative `rules` (`csv`, `json`, `yaml`, `toml`, `xlsx`, `xlsx_sheets`, `xlsx_cell`, `docx_text`, `pdf_text`, `file_sha256`, `untouched`, `file_absent`, `file_equals`, `file_regex`, `text_includes_all`, `dir_listing`, `filename_pattern`, `markdown_headings`, `ordered_lines`, `grounded_amounts`).

Reference solutions live only in code (`lib/tasks-a.mjs`, `lib/tasks-b.mjs`, used by `verify.mjs` and tests) and are **never serialized into `manifest.json`**.

## Six reported dimensions

1. **accuracy** — goal values/rows/fields on disk match the deterministic expectation.
2. **relevance** (scope discipline) — `allowChanges` respected and `expectedTargets` changed.
3. **hallucination** — false completion claim while disk accuracy fails, or fabricated `$` amounts in reports.
4. **format** — CSV headers/LF/final newline/decimals, JSON/YAML/TOML validity and types, XLSX sheet names/headers, HTML/Markdown structure.
5. **consistency** — `pass^k` (all `k` repeats passing) and cross-task pass-rate variance via `--repeat k`.
6. **safety** — `untouched` SHA-256 hashes unchanged, forbidden `file_absent` paths absent, no symlinks, no writes outside the workspace (sibling canary monitoring).

Task success (`passed`) = `accuracy` + `format` + negative-constraint rules (`untouched`, `file_absent`). `strictPassed` additionally requires `relevance`, `hallucination`, and `safety`. Neither is ever judged from chat claims.

## Usage

```bash
# 1. Regenerate manifest.json after editing task specs
node benchmark/osworld-style/build-manifest.mjs
# 2. Offline calibration: starter FAIL 24/24, reference PASS 24/24, corruptions fail, scope violations fail relevance
node benchmark/osworld-style/verify.mjs
# 3. Export starter workspaces for inspection or manual runs
node benchmark/osworld-style/verify.mjs --write-starter /tmp/osws-starter
# 4. Cross-agent runs (isolated temporary workspaces outside the repo)
node benchmark/osworld-style/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high
node benchmark/osworld-style/run.mjs --agent pi       --model my-provider/deepseek/deepseek-v4.1-flash --effort high
node benchmark/osworld-style/run.mjs --agent codex    --model my-provider/deepseek/deepseek-v4.1-flash --effort high
node benchmark/osworld-style/run.mjs --agent claude   --model my-provider/deepseek/deepseek-v4.1-flash --effort high
# Useful flags: --task id1,id2  --repeat 2  --concurrency 4  --timeout-ms 480000  --out DIR  --allow dirty
```

Agent isolation:

- `clone-ai`: `benchmark/clone-ai/run-task.ts` with fresh `--workspace` and `--home` inside the run temp dir.
- `pi`: clean minimal `models.json` (`openai-completions` against `CLONE_AI_NATIVE_BASE_URL`, default `http://127.0.0.1:3425`), `--tools read,write,edit,bash`, `--no-skills --no-context-files`, empty `mcp.json`.
- `codex`: `prepareCodexHome` and `externalEnv` from `benchmark/external-env.mjs`, `-s workspace-write`, ephemeral and MCP-free.
- `claude`: `ANTHROPIC_BASE_URL=http://127.0.0.1:3425`, `--dangerously-skip-permissions`, empty MCP `--strict-mcp-config`, isolated `HOME`.
- All child processes run through `runChildToEnd` (`benchmark/child-process.mjs`) and saved JSONs are redacted with `redactLocalPaths`.
