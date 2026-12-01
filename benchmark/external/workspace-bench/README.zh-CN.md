# Workspace-Bench 适配器

[English](README.md)

`benchmark/external/workspace-bench/` 通过本 harness 运行 [Workspace-Bench-Lite](https://huggingface.co/datasets/Workspace-Bench/Workspace-Bench-Lite)（OpenDataBox，MIT），并返回基准自己的判定。决定及其推翻条件在 [`docs/architecture/trade-offs.zh-CN.md`](../../../docs/architecture/trade-offs.zh-CN.md)（2026-12-01，"Workspace-Bench 是第一个接入的外部基准"）。

## 它做什么

每个任务都是对 `runMainAgentQuery` 的一次所有者请求，运行在任务工作区的一份副本上，在一个全新的 clone home 里——除了随包的 `agent-tools` 服务器，里面没有所有者的任何东西。适配器按基准的 `agent_runner.py` 搭建与收集自带 harness 的方式搭建任务、收集产出，再对结果运行基准的 `agent_as_a_judge.py`，把判定折算成两个数。

- `adapter.ts` —— 纯函数：上游 pin、任务列举与带种子切片、基准包装的 Prompt、工作区复制、产出收集、裁判命令、结果映射。
- `run.ts` —— CLI：pin 检查、预检、每个任务一回合（走所有者运行器用的同一切口）、评判、记录。

不从基准 vendoring 任何东西。检出在本仓库之外，其脚本在原地被调用。

## 获取与 pin

上游检出放在运行适配器的那个仓库的被忽略目录 `.clone-ai/external/` 下（不要放进你随后会丢弃的 worktree），且必须处于适配器构建所依据的 commit：

```bash
git clone https://github.com/OpenDataBox/Workspace-Bench .clone-ai/external/workspace-bench
git -C .clone-ai/external/workspace-bench checkout 96cff9c883c2cac51ba96ddfa333b4f7acb307e3
```

适配器拒绝其他任何 commit（`--upstream-commit <sha>` 可显式接受一个，前提是重读过 `agent_runner.py` 的改动）。它从不 pull。

然后取数据、准备工作区。下载与工作区构建用基准自己的脚本；`uv` 为它们带上所需的 Python 包，不碰系统 Python：

```bash
UP=.clone-ai/external/workspace-bench/evaluation
cd "$UP"
uv run --with huggingface_hub --with pyyaml --with tqdm \
  python scripts/download_hf_assets.py --language en --lite --workspaces --eval-root "$PWD"
# 从原始工作区与 Lite 清单构建 filesys/<role>_standard（以及可变的 <role>_workdir_* 副本）
uv run --with pyyaml --with tqdm \
  python scripts/build_run_config.py --eval-root "$PWD" --harness codex --model kimi-k2.5 --dataset lite >/dev/null
uv run --with pyyaml --with tqdm \
  python scripts/prepare_workdirs_for_run.py --run-config .generated/run_configs/runs/codex-kimi-k2.5-lite.yaml
# 裁判通过 Claude Agent SDK 运行
npm install --prefix "$UP"
cd -
```

按 2026-12-01 的 Hub 列表，这会下载：`filesys_en.zip` 18.7 GB（18,721,947,868 字节），解压后大小相近，再加上 standard 副本；英文 Lite 任务集约 0.34 GB——这是从一份只列到 100 个任务中 76 个（257 MB）、被工具输出预算截断的列表估出来的。压缩包、raw 树与 standard 树合计约需 40 GB 磁盘，`prepare_workdirs_for_run.py` 生成的可变副本还要更多。中文切分（`--language cn`）是同样大小的另一个压缩包。

## 运行

```bash
# 带种子的 20 个 Lite 任务切片，用与 agent 相同的本地端点评判
# （试点阶段会加上 `npm run bench:workspace-bench` 作为更短的写法）
node --experimental-strip-types benchmark/external/workspace-bench/run.ts --seed pilot --size 20

# 只跑这些任务；不评判（只收集产出）
node --experimental-strip-types benchmark/external/workspace-bench/run.ts --task-ids 100,107 --skip-judge

# 不再跑 agent，只对早先的一次运行重新评判
node --experimental-strip-types benchmark/external/workspace-bench/run.ts --judge-only benchmark/results/workspace-bench/CloneAI--deepseek_deepseek-v4.1-flash--workspace-bench-2026-12-01T07-41-21-614Z
```

标志：`--model` / `--endpoint`（默认 `CLONE_AI_BENCH_MAIN_MODEL`、`CLONE_AI_NATIVE_MODEL`，再是 `deepseek/deepseek-v4.1-flash`，端点 `http://127.0.0.1:3425`）、`--judge-model` / `--judge-endpoint` / `--python`（裁判需要一个 Anthropic 兼容端点，以及装有 `yaml` 与 `tqdm` 的 Python；也读取 `JUDGE_MODEL`、`JUDGE_BASE_URL`、`JUDGE_API_KEY`）、`--upstream`、`--language en|cn`、`--seed`、`--size`、`--task-ids`、`--out`（默认 `benchmark/results/workspace-bench`）、`--max-tokens`（默认 3,500,000）、`--timeout-ms`（默认 2,000,000，即基准的 2000 秒）、`--question-grace-ms`、`--judge-workers`、`--keep`、`--allow-dirty`。`run.ts --help` 列出全部。

运行目录是 `<out>/CloneAI--<model>--<时间戳>/<任务 id>/`，里面有 `standard_output.md` 要求的文件：`metadata.json`（回合之后才写，agent 读不到 rubrics）、`agent.json`、`agent.log`、`raw/`，以及 `output/`——交付物，按基准的规则收集：回复里最后一个 Python 列表中的路径，然后是期望文件名的文件，再是 `model_output/` 下的全部。agent 写到别处的文件被镜像进 `model_output/_misplaced_outputs/`，裁判能看到，与上游一致。记录是 `<out>/workspace-bench-<时间戳>.json`；运行进行期间旁边保留 `.partial.json` 与 `.log`。

上游的 "smoke" 切分不是一个数据集：它就是 `--task-limit 1`，即 Lite 目录按名字排序的第一个任务。在这里：`--task-ids 100`。

## 这个数意味着什么

从 `rubrics_judge--<裁判模型>.json` 得到两个数：

- **rubric 通过率** —— 通过的 rubric 占已评判任务全部 rubric 的比例（公开排行榜报告的"rubric pass rate"微平均）；
- **任务成功率** —— 每条 rubric 都通过的任务占已评判任务的比例。

两者都不包含裁判自身失败的任务（判定文件缺失，或每一行都写着 "ClaudeCode judge failed"）；记录把它们计在 `judgeFailed` 下，并在顶层标 `judgeFailed: true`。有裁判失败的运行与没有的不可比。

运行目录里的 `agent_runner_report.json` 是 agent 过程的报告——它是否产出了任何东西——而不是正确性，与上游对其自身报告的说法完全一样。

**切片不是集合。** Lite 有 100 个任务；20 个任务的切片在 50% 的通过率附近，Wilson 95% 区间大约 ±20 个百分点。记录写明种子、大小与 id；比较运行时用同一种子，把数字放在排行榜行旁边时要写"Lite 的 20 个任务切片，种子 `pilot`"。

## 一次运行花什么

- **Token**：agent 花掉的那些，从 journal 统计（`usage.recorded`），受 `--max-tokens` 约束；上限为目前最大的任务预留 1.5 倍，与所有者运行器一致；被它停下的运行退出码为 2，记录是残缺的。
- **裁判 token**：裁判对每个任务是一个 Claude Code 会话，最多六次尝试；花在裁判端点上，不计入记录。
- **时间**：每个任务最多 `--timeout-ms`，加上工作区复制（APFS 克隆，几秒）与评判；取舍条目的预算是 20 到 25 个任务三小时、350 万 token。
- **磁盘**：每个 case 保留 `output/` 与 `raw/`；收集之后工作区副本被删除，除非 `--keep`。

## 复制了什么，偏离了什么

`run.ts` 从 `benchmark/owner/run.ts` 导入了能原样导入的部分：`ownerBenchmarkModel`、`seedCloneHome`（带 `mcp.json` 的全新 home）、`capReached` 与 `reservedForNext`（token 上限）、`keptEvents`（journal 摘录），以及 `benchmark/run-record.ts` 的 git 状态、采样记录与结果文件命名。它复制了回合驱动——全新 clone home、运行时装配、队列消费者、问题经纪人、中止计时器、读 journal——因为 `runOwnerSample` 从 `benchmark/owner/fixtures` 复制测试库并用所有者集的检查器判定；`waitForRuns` 因同样原因被复制。`adapter.ts` 复制了 `agent_runner.py` 文件头里点名的私有搭建与收集函数；没有可以导入它们的切口。

相对上游的偏离：收集之后工作区被删除，除非 `--keep`（上游保留失败 case 的工作区；裁判读的是 `output/`，不是工作区）；回复里最后一个 Python 列表是从散文中提取的，而不是把整条消息当字面量求值；任务一个接一个运行，从不并行，在主机上而不是基准的 Docker 容器里。
