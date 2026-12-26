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

## Long-task scorecard (journal + task spec)

`benchmark/real-coding/score-replay.mjs` turns a Clone AI SQLite journal and a
task spec into deterministic, zero-model reliability metrics. It reads only
journal events and spec text, never calls a model, and writes no raw summary
text to the output.

```sh
node --experimental-strip-types benchmark/real-coding/score-replay.mjs \
  --journal <path/to/journal.sqlite3> \
  --spec <path/to/TASK_SPEC.md> \
  [--reply <path/to/reply.txt>] \
  --out <path/to/scorecard.json>
```

The scorecard reports plan count and step occurrences, final run statuses,
verification totals (`passed`, `failed`, `needsReview`), AC coverage, rework
proxies, tokens (total/input/output, per run, per completed run, per referenced
AC), wall time and per-run duration, tool calls and errors, model calls, and a
false-green signal. AC coverage is a textual-reference heuristic: an AC id
counts only when it appears in a plan step's `instructions` or
`acceptanceCriteria`; it is not proof of implementation or test coverage. The
false-green signal scans `execution.completed` and `subagent.completed` summary
text for explicit failing-test evidence (`FAILED <node>`, `N failed`, nonzero
exit, or `N 个测试失败`) and reports `unknown` when a passed-verification run has
no summary.

On the attempt-6 `doc_translate` replay (2026-12-26) the scorecard reports:
11 plans, 11 runs (6 completed / 4 failed / 1 waiting_review), 12 distinct steps
over 21 occurrences, 10 verifications (6 passed / 3 failed / 1 needs_review),
13/14 AC ids referenced (AC-12 never referenced), 626,573,892 tokens
(623,368,626 input / 3,205,266 output), 10h 18m 25.492s wall time, 13,636 tool
calls with 454 errors, 5,810 execution-progress model calls, and 2 of 6
passed-verification runs flagged for a failing-test mention in their summary.

## 长任务记分卡（Journal + 任务书）

`benchmark/real-coding/score-replay.mjs` 把 Clone AI SQLite Journal 与任务书转换为确定性的
零模型长任务可靠性指标。它只读取 Journal 事件与任务书文本，不调用模型，也不把原始摘要文本
写入输出。

```sh
node --experimental-strip-types benchmark/real-coding/score-replay.mjs \
  --journal <journal.sqlite3 路径> \
  --spec <TASK_SPEC.md 路径> \
  [--reply <reply.txt 路径>] \
  --out <scorecard.json 路径>
```

记分卡输出计划数与步骤出现次数、Run 最终状态、验证总数（`passed`、`failed`、`needsReview`）、
AC 覆盖、返工代理指标、Token（总量/输入/输出、按 Run、按已完成 Run、按被引用 AC）、墙钟时间与
每个 Run 的持续时间、工具调用与错误、模型调用数，以及假绿信号。AC 覆盖是文本引用启发式：
只有 AC 编号出现在计划步骤的 `instructions` 或 `acceptanceCriteria` 中才算被引用，不代表已实现
或已测试。假绿信号扫描 `execution.completed` 与 `subagent.completed` 的摘要文本，寻找明确的
失败测试证据（`FAILED <node>`、`N failed`、非零退出码或 `N 个测试失败`）；若通过验证的 Run
没有摘要，则报告 `unknown`。

在第 6 次 `doc_translate` 回放（2026-12-26）上，记分卡输出：11 个计划、11 个 Run（6 完成 /
4 失败 / 1 等待复核）、12 个不同步骤共 21 次出现、10 次验证（6 通过 / 3 失败 / 1 需复核）、
14 个 AC 中引用 13 个（AC-12 未被引用）、626,573,892 Token（输入 623,368,626 / 输出 3,205,266）、
墙钟 10 小时 18 分 25.492 秒、13,636 次工具调用（454 次错误）、5,810 次 execution.progress
模型调用，以及 6 个通过验证的 Run 中有 2 个因摘要提到失败测试被标记。
