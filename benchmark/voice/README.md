# Clone AI Voice Input Eval / 语音输入评测

Deterministic, zero-model-API evaluation for the macOS dictation pipeline:
SFSpeechRecognizer preview plus the local MLX Whisper final pass
(`src/desktop/voice-whisper-worker.py`).

面向 macOS 听写链路（SFSpeechRecognizer 预览 + 本地 MLX Whisper 终稿）的确定性、零模型 API
评测。所有音频在本机合成，所有转写在本机完成，不调用任何云端模型。

## Files / 文件

- `manifest.json` — 20 cases: 10 Chinese (`zh-CN`), 5 English (`en-US`), 5 mixed zh/en. Each case has `id`, `locale`, `voice`, `text` (what `say` speaks), `ref` (expected transcript), `terms` (technical terms expected verbatim), `bucket`, `difficulty`, `provenance`.
- `glossary.json` — the 12 technical terms and the `initial_prompt` sentence templates (zh / en / mixed).
- `score.mjs` — pure scoring functions: CER, WER, technical-term hit rate, format-violation count, absolute and paired acceptance summaries.
- `run.mjs` — CLI that synthesizes audio with `say` + `afconvert`, drives the persistent Whisper worker, scores outputs, writes a result JSON (no raw audio), and prints a summary table.
- `benchmark/results/voice-*.json` — recorded runs: `voice-baseline.json` (pre-change worker, no prompt), `voice-normalize-only.json` (new worker, no prompt), `voice-prompt.json` (new worker + glossary prompt).

## Commands / 命令

```bash
# Baseline (no initial_prompt)
node --experimental-strip-types benchmark/voice/run.mjs \
  --variant baseline \
  --out benchmark/results/voice-baseline.json

# Candidate with glossary prompt (paired against baseline)
node --experimental-strip-types benchmark/voice/run.mjs \
  --variant prompt \
  --out benchmark/results/voice-prompt.json \
  --baseline benchmark/results/voice-baseline.json

# Ablation: new worker without the prompt (normalization only)
node --experimental-strip-types benchmark/voice/run.mjs \
  --variant baseline \
  --out benchmark/results/voice-normalize-only.json

# Debug a subset
node --experimental-strip-types benchmark/voice/run.mjs --variant baseline --limit 5
node --experimental-strip-types benchmark/voice/run.mjs --variant baseline --only zh-doc-translate-pdf
```

Optional flags: `--model <path>`, `--python <path>`, `--worker <path>`,
`--timeout-ms <ms>`, `--startup-timeout-ms <ms>`, `--keep-audio`, `--help`.
Defaults point at `/Users/qihoo/.cache/clone-ai/models/whisper-large-v3-turbo`
and `/Users/qihoo/.cache/clone-ai/voice/mlx-whisper/bin/python`.

可选参数：`--model`、`--python`、`--worker`、`--timeout-ms`、
`--startup-timeout-ms`、`--keep-audio`、`--help`。默认使用本机缓存中的
`whisper-large-v3-turbo` 模型和 mlx-whisper 虚拟环境 Python。

On macOS, `say` and the Metal-backed Whisper worker may need to run outside the
sandbox (`sandbox_permissions: "require_escalated"`). If `say` is sandboxed it
can exit 0 while writing an empty AIFF; the runner detects the empty WAV and
reports a synthesis error instead of scoring silence.

在 macOS 上，`say` 与使用 Metal 的 Whisper worker 可能需要脱离沙箱运行
（`sandbox_permissions: "require_escalated"`）。`say` 在沙箱内可能返回 0 但写出空
AIFF；runner 会检测空 WAV 并报合成错误，而不是把静音当转写结果打分。

## Metrics / 指标

- **CER** (`zh-CN` and `mixed` primary): character Levenshtein distance divided by reference characters. Normalization applies NFKC, lowercases, and drops whitespace, punctuation and symbols, so CER measures spoken content rather than casing or separators.
- **WER** (`en-US` primary): word Levenshtein distance divided by reference words. Tokens are whitespace-separated, NFKC-normalized and lowercased with edge punctuation stripped; internal punctuation such as `doc_translate` vs `doc.translate` is preserved.
- **Technical-term hit rate**: case-sensitive exact match of each expected term in the output, with ASCII word boundaries (`API` does not match inside `CAPITAL`; `Clone AI的` does match).
- **Format violations**: an expected term is absent verbatim but appears in a loose variant (case-insensitive, separators/camelCase normalized), e.g. `doc_translate` written as `doc.translate`, `doc translate`, `DocTranslate` or `doc-translate`.
- **Warm latency**: per-request `elapsedMs` reported by the worker after warm-up; p50/p95 use nearest-rank percentiles. Warm-up time is reported separately.
- **Overall**: `overallCer` is micro CER over all cases; `overallWer` is micro WER over `en-US` cases. `zhCer`, `mixedCer` and `enWer` are micro rates per locale group. Term hit rate is micro over all expected term occurrences.
- **Mixed locale**: `mixed` is an eval category, not a worker locale. Mixed cases are sent to the worker as `zh-CN` (a Chinese user mixing English terms still dictates in `zh-CN`), so the worker forces Chinese decoding and applies t2s normalization; scoring still groups them as `mixed`.

## Acceptance bars / 验收门槛

Paired candidate vs baseline (`--baseline`):

- Technical-term hit rate **≥ 95%** and **+10pp** over baseline.
- Chinese CER **≤ 2%**; English WER **≤ 5%**.
- No CER/WER regression **> 0.5pp** (zh, mixed, en).
- Warm p95 **≤ 1 s**.
- **0** timeouts, crashes or synthesis/worker errors.

`score.mjs` exports `pairedSummary(baseline, candidate)` and
`absoluteAcceptance(summary)` with these bars as explicit booleans.

## Cost / 成本

- **Zero model API**: no cloud provider, no tokens, no network calls.
- Local only: `say` + `afconvert` + the existing local MLX Whisper worker.
- 20 short utterances, one persistent worker: warm-up ~3.4 s plus ~0.3–0.4 s per
  utterance, typically **15–30 s** total.
- Audio lives in a temporary directory and is deleted after the run; result JSON
  stores transcripts and metrics only, never raw audio.

## Feeding the repair / RSI loop / 接入修复与 RSI 回路

1. Run baseline and candidate; keep both JSON files under `benchmark/results/`.
2. Failed cases carry `id`, `ref`, `output`, `missingTerms`, `violations`, and
   `provenance`, so a failure can be exported as a trace or turned into a
   deterministic test without re-synthesizing audio.
3. For deterministic scoring regressions, add a test that imports
   `benchmark/voice/score.mjs` and asserts on fixed `(ref, output)` pairs
   (no audio, no model, no Metal needed).
4. For pipeline/prompt changes, use the paired summary as the eval evidence in
   `docs/engineering/optimizations.md`; failed cases can be re-run in isolation
   with `--only <id>` and exported through `npm run traces -- export` for the
   gated repair lane (`npm run repair`).
5. Self-optimization loop: baseline → prompt/glossary change → paired eval →
   keep only changes that pass the bars, then add the failing case as a
   permanent regression in `manifest.json` or a deterministic scorer test.

## Caveat / 注意事项

`--variant prompt` sends `initial_prompt` built from `glossary.json`. The
current `src/desktop/voice-whisper-worker.py` ignores unknown request fields, so
until the worker accepts `initial_prompt` the prompt variant behaves exactly like
baseline. The runner records `config.initialPromptByLocale` so the prompt is
auditable when the worker change lands.

`--variant prompt` 会发送由 `glossary.json` 生成的 `initial_prompt`。当前
`src/desktop/voice-whisper-worker.py` 会忽略未知字段，因此在 worker 接受
`initial_prompt` 之前，prompt 变体的行为与 baseline 完全一致。runner 会在结果中
记录 `config.initialPromptByLocale`，便于 worker 改动落地后审计。

## Model cleanup pass / 模型校对

After the local Whisper final pass, the native transcriber posts the final
transcript to `POST /api/voice/refine` on the local companion server
(`src/desktop/voice-refine.ts`). The server asks the configured Main Agent
endpoint (`reasoning_effort: low`, 6 s timeout) to remove fillers/repetitions
and fix obvious homophone errors while keeping technical terms verbatim, and
appends every request to `<clone home>/voice/transcripts.jsonl` (raw, live
preview, refined text, model, ms, fallback reason). Any failure falls back to
the raw transcript.

本地 Whisper 终稿之后，原生转写器把终稿 POST 到本地 Companion Server 的
`POST /api/voice/refine`（`src/desktop/voice-refine.ts`）。服务端向已配置的主 Agent
端点请求校对（`reasoning_effort: low`、6 秒超时）：删除口癖与重复、修正明显的同音字错误，
技术术语原样保留；每次请求追加到 `<clone home>/voice/transcripts.jsonl`（原始、实时预览、
校对文本、模型、耗时、兜底原因）。任何失败都回退到原始转写。

- `refine-manifest.json` — 24 curated raw→clean cases (fillers, repetitions, homophones such as `幸福`→`修复`, technical terms that must stay verbatim, no-op clean sentences). Each case carries `raw`, `prompt` (= raw), `expected`, `mustContain`, `mustNotContain`, `bucket`, `difficulty`, `provenance`.
- `refine-eval.mjs` — runs `refineVoiceTranscript` on the manifest, scores the raw transcript as the baseline with the same rules, and writes `benchmark/results/voice-refine.json` (pass/fail, fixed/broken counts, exact matches, latency p50/p95, tokens).
- `export-trace.mjs` — turns failed cases into `FailedTrace` JSON files under `<clone home>/failed-traces/` (naming `src/desktop/voice-refine.ts` and `test/voice-refine.test.ts` in `failure.reason`), so `npm run repair` can consume them.
- `npm run voice:log -- [--limit N] [--json]` — prints the local recording log (`<clone home>/voice/transcripts.jsonl`); no provider call.

```bash
# Refinement eval against the configured endpoint (persisted config or env)
node --experimental-strip-types benchmark/voice/refine-eval.mjs \
  --out benchmark/results/voice-refine.json

# Compare another model for one run
node --experimental-strip-types benchmark/voice/refine-eval.mjs \
  --model my-provider/moonshotai/kimi-k3.2-flash \
  --out benchmark/results/voice-refine-kimi.json

# Feed failed cases into the gated repair lane
node --experimental-strip-types benchmark/voice/export-trace.mjs \
  --result benchmark/results/voice-refine.json
npm run repair -- --max-traces 5

# Print the recording log
npm run voice:log -- --limit 10
```

Self-RSI loop / 自我 RSI 回路: `refine-eval.mjs` measures the cleanup pass on
the manifest → `export-trace.mjs` writes a FailedTrace for each failed case →
`npm run repair` (gated repair lane) writes a regression test and fixes
`src/desktop/voice-refine.ts` in an isolated worktree → the eval is re-run to
confirm the case is fixed and no clean case broke.

`refine-eval.mjs` 在清单上测量校对 → `export-trace.mjs` 为每个失败用例写 FailedTrace →
`npm run repair`（带闸门修复通道）在隔离 worktree 中补回归测试并修 `src/desktop/voice-refine.ts`
→ 重跑评测确认该用例修好且没有破坏原本通过的用例。
