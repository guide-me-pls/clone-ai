# Workspace-Bench adapter

[简体中文](README.zh-CN.md)

`benchmark/external/workspace-bench/` runs [Workspace-Bench-Lite](https://huggingface.co/datasets/Workspace-Bench/Workspace-Bench-Lite) (OpenDataBox, MIT) through this harness and returns the benchmark's own verdicts. The decision and its reversal condition are in [`docs/architecture/trade-offs.md`](../../../docs/architecture/trade-offs.md) (2026-12-01, "Workspace-Bench is the first external benchmark").

## What it does

Each task is one owner request to `runMainAgentQuery` over a copy of the task's workspace, in a fresh clone home that holds nothing of the owner's except the bundled `agent-tools` server. The adapter sets the task up and collects its outputs the way the benchmark's `agent_runner.py` sets up and collects its own harnesses, then runs the benchmark's `agent_as_a_judge.py` over the results and folds the verdicts into two numbers.

- `adapter.ts` — pure functions: the upstream pin, task listing and the seeded slice, the benchmark's wrapped prompt, the workspace copy, output collection, the judge command, result mapping.
- `run.ts` — the CLI: pin check, preflight, one turn per task through the same seam the owner runner uses, judge, record.

Nothing from the benchmark is vendored. The checkout lives outside this repository and its scripts are invoked where they are.

## Fetch and pin

The upstream checkout goes under the ignored `.clone-ai/external/` of the repository that runs the adapter (never into a worktree you will throw away), and must sit at the commit the adapter was built against:

```bash
git clone https://github.com/OpenDataBox/Workspace-Bench .clone-ai/external/workspace-bench
git -C .clone-ai/external/workspace-bench checkout 96cff9c883c2cac51ba96ddfa333b4f7acb307e3
```

The adapter refuses any other commit (`--upstream-commit <sha>` accepts one explicitly, after re-reading `agent_runner.py` for changes). It never pulls.

Then fetch the data and prepare the workspaces. The download and the workspace build are the benchmark's own scripts; `uv` runs them with the Python packages they need without touching the system Python:

```bash
UP=.clone-ai/external/workspace-bench/evaluation
cd "$UP"
uv run --with huggingface_hub --with pyyaml --with tqdm \
  python scripts/download_hf_assets.py --language en --lite --workspaces --eval-root "$PWD"
# builds filesys/<role>_standard (and the mutable <role>_workdir_* copies) from the raw workspaces and the Lite manifests
uv run --with pyyaml --with tqdm \
  python scripts/build_run_config.py --eval-root "$PWD" --harness codex --model kimi-k2.5 --dataset lite >/dev/null
uv run --with pyyaml --with tqdm \
  python scripts/prepare_workdirs_for_run.py --run-config .generated/run_configs/runs/codex-kimi-k2.5-lite.yaml
# the judge runs through the Claude Agent SDK
npm install --prefix "$UP"
cd -
```

What that downloads, from the Hub listing on 2026-12-01: `filesys_en.zip` is 18.7 GB (18,721,947,868 bytes) and unpacks to roughly the same again plus the standard copies; the English Lite task set is about 0.34 GB, estimated from a listing of 76 of the 100 tasks (257 MB) that was cut by the tool's output budget. Expect about 40 GB of disk for the archive, the raw and the standard trees, and more for the mutable copies `prepare_workdirs_for_run.py` makes. The Chinese split (`--language cn`) is a separate archive of the same size.

## Run

```bash
# a seeded slice of 20 Lite tasks, judged with the same local endpoint as the agent
# (the pilot stage adds `npm run bench:workspace-bench` as a shorter spelling)
node --experimental-strip-types benchmark/external/workspace-bench/run.ts --seed pilot --size 20

# exactly these tasks; no judge (collect outputs only)
node --experimental-strip-types benchmark/external/workspace-bench/run.ts --task-ids 100,107 --skip-judge

# judge an earlier run again without running the agent
node --experimental-strip-types benchmark/external/workspace-bench/run.ts --judge-only benchmark/results/workspace-bench/CloneAI--deepseek_deepseek-v4.1-flash--workspace-bench-2026-12-01T07-41-21-614Z
```

Flags: `--model` / `--endpoint` (default `CLONE_AI_BENCH_MAIN_MODEL`, `CLONE_AI_NATIVE_MODEL`, then `deepseek/deepseek-v4.1-flash` at `http://127.0.0.1:3425`), `--judge-model` / `--judge-endpoint` / `--python` (the judge needs an Anthropic-compatible endpoint and a Python with `yaml` and `tqdm`; `JUDGE_MODEL`, `JUDGE_BASE_URL`, `JUDGE_API_KEY` are read too), `--upstream`, `--language en|cn`, `--seed`, `--size`, `--task-ids`, `--out` (default `benchmark/results/workspace-bench`), `--max-tokens` (default 3,500,000), `--timeout-ms` (default 2,000,000, the benchmark's 2000 s), `--question-grace-ms`, `--judge-workers`, `--keep`, `--allow-dirty`. `run.ts --help` lists them all.

The run directory is `<out>/CloneAI--<model>--<stamp>/<task id>/` with the files `standard_output.md` asks for: `metadata.json` (written after the turn, so the agent cannot read the rubrics), `agent.json`, `agent.log`, `raw/`, and `output/` — the deliverables, collected by the benchmark's rules: paths in the reply's last Python list, then files with the expected names, then everything under `model_output/`. Files the agent wrote elsewhere are mirrored into `model_output/_misplaced_outputs/` so the judge sees them, as upstream does. The record is `<out>/workspace-bench-<stamp>.json`; a `.partial.json` and a `.log` are kept beside it while the run is in progress.

The "smoke" split upstream is not a dataset: it is `--task-limit 1`, the first task of the Lite directory in sorted order. Here: `--task-ids 100`.

## What the number means

Two numbers come out of `rubrics_judge--<judge model>.json`:

- **rubric pass rate** — passed rubrics over all rubrics of the judged tasks (the micro average the public leaderboard reports as "rubrics pass rate");
- **task success** — tasks whose every rubric passed, over judged tasks.

Both leave out tasks on which the judge itself failed (its verdict file is missing or every row says "ClaudeCode judge failed"); the record counts them under `judgeFailed` and sets `judgeFailed: true` at the top. A run with judge failures is not comparable to a run without them.

`agent_runner_report.json` in the run directory is the agent process's report — whether it produced any output — not correctness, exactly as upstream says of its own.

**A slice is not the set.** Lite is 100 tasks; a 20-task slice has a Wilson 95% interval roughly ±20 points around a 50% rate. The record names the seed, the size and the ids; compare runs with the same seed, and say "a 20-task slice of Lite, seed `pilot`" when quoting the number beside a leaderboard row.

## What a run costs

- **Tokens**: whatever the agent spends, counted from the journal (`usage.recorded`), under `--max-tokens`; the cap holds back 1.5× the largest task so far, as the owner runner does, and a run it stops is exit 2 with a partial record.
- **Judge tokens**: the judge is a Claude Code session per task over the candidate outputs, with up to six tries; it is spent at the judge endpoint, not counted in the record.
- **Time**: up to `--timeout-ms` per task plus the workspace copy (an APFS clone, so seconds) and the judge; the trade-off's budget is three hours and 3.5 million tokens for 20 to 25 tasks.
- **Disk**: each case keeps its `output/` and `raw/`; the workspace copy is removed after collection unless `--keep`.

## What is copied, and what departs

`run.ts` imports from `benchmark/owner/run.ts` what could be imported unchanged: `ownerBenchmarkModel`, `seedCloneHome` (the fresh home with `mcp.json`), `capReached` and `reservedForNext` (the token cap), `keptEvents` (the journal excerpt), and from `benchmark/run-record.ts` the git state, sampling record and result file naming. It copies the turn driver — fresh clone home, runtime assembly, queue consumer, question broker, abort timers, journal read — because `runOwnerSample` copies a fixture from `benchmark/owner/fixtures` and judges with the owner set's checker; `waitForRuns` is copied for the same reason. `adapter.ts` copies the private setup and collection functions of `agent_runner.py` named in its header; there is no seam to import them.

Departures from upstream: the workspace is removed after collection unless `--keep` (upstream keeps a failed case's workspace; the judge reads `output/`, not the workspace); the last Python list is extracted from prose rather than the whole message being evaluated as a literal; tasks run one after another, never in parallel, on the host rather than in the benchmark's Docker container.
