# Historical Python coding replay

Use qualified historical project tasks as a regression suite. Each task has
a failing parent revision, a passing reference revision and frozen acceptance
tests. The scorer tests a candidate in a fresh parent copy under macOS
Seatbelt, with networking disabled. It requires an in-scope Python source
edit and every qualified check to pass. Candidate tests do not enter scoring.

## Prepare and run

Keep the dataset in a local ignored directory. Use Python 3.12 or later and
install the project's test dependencies into the dataset's `python-deps`.
Each case directory has `spec.json` with `id`, `parent`, `known`, `editable`,
`test` and `selector` (a pytest `-k` expression or `null`). It also has a fresh
`before/` snapshot, `oracle.py`, `parent-files.json` with the SHA-256 of each
model-visible source file, and the passing and failing qualification records
`known.grade.json` and `before.grade.json`. Supply the allowed edits from the
known fix in `known/` to run the positive control. Strip local credentials
and deployment configuration from staged snapshots.

```sh
python3.12 benchmark/real-coding/replay.py freeze --dataset "$dataset" --manifest "$manifest"
python3.12 benchmark/real-coding/replay.py grade --dataset "$dataset" --manifest "$manifest" --out "$red" --control before
python3.12 benchmark/real-coding/replay.py grade --dataset "$dataset" --manifest "$manifest" --out "$green" --control known
python3.12 benchmark/real-coding/replay.py grade --dataset "$dataset" --manifest "$manifest" --out "$report"
```

Put each trial's model-visible files and submitted edits in its `candidate/`
tree. Keep the oracle and passing solution outside that tree. Use `--only`
for one or more individual case IDs. Each grading command uses a new result
directory and writes the subprocess outputs and a JSON report there. Exit 0
means all selected cases passed, 1 means an unresolved case, and 2 means a
grading error or timeout. A qualified empty control is expected to exit 1.

To compare Agent revisions, keep the frozen manifest, provider, model,
sampling, tools, request budget and workspace inputs the same. Save the
run trace with the grading report so source edits, test results and Agent
completion can be compared.

## 历史 Python 代码回放

每题封存修复前版本、历史修复版和独立验收测试。上面的 `freeze` 记录目录及测试哈希。
`grade --control before` 复现原失败，`grade --control known` 验证历史补丁。普通 `grade`
将允许范围内的改动重放到干净父版本，使用 macOS Seatbelt 断网评分。每题通过需要真实 Python
源码改动和全部验收测试通过。私有题面、项目源码及评分证据保存在本机忽略目录。

## Long-horizon refactor replay: doc_translate manual-runtime (2026-12-25)

A private `doc_translate` refactor (baseline `7c5f062`, reference `62a8f6b`:
395 files, +17,325 / −9,820 lines, AC-1…AC-14) replayed as one Clone AI turn
with `deepseek/deepseek-v4.1-flash` effort `max`. The case definition
(`spec.json`, `TASK_SPEC.md`, `TASK_PROMPT.md`), the isolated launcher
(`run/server.mjs`, `run/send.mjs`) and the attempt measurements live in the
ignored local dataset
`.clone-ai/benchmark/doc-translate-refactor-replay-20261225/`. Attempt 2
(before the 2026-12-25 harness fixes) ran 1 h 52 min, spent 80.9M tokens,
produced 13 files and ended with a 0-byte reply after three Worker runs were
cancelled at the 30-minute WorkOrder ceiling. Attempt 3 (after the fixes, with
the 2-hour ceiling) is recorded there as well.
