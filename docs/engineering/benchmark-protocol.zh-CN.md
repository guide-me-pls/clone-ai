# 基准协议：可复现、带区间、能门禁的实机运行

[English](benchmark-protocol.md) · **简体中文**

实机基准运行（模型通过真实端点回答主 Agent 任务集）要花钱，而且每次运行之间都有波动。
以下是何时需要这样的运行、如何调用、如何解读区间与判定，以及可以引用什么的规则。它们
落实 AGENTS.md 第 2 条（每个优化都有 eval）与第 5 条（每次 benchmark 都要写清怎么跑的）。

## 何时需要实机运行

- **编排变更的前后。** 改动主 Agent 的 Prompt、工具、路由、记忆或策略，属于 AGENTS.md
  第 2 条所说的 Provider 或编排变更，其 eval 就是 `benchmark/` 下的一个任务。在变更之前的
  commit 上跑一遍任务集，在变更之后的 commit 上再跑一遍，使用相同的模型、端点、重复次数
  与采样参数，然后比较两份记录。
- **确定性的判断变更不需要实机运行**：它的 eval 是 `benchmark/gate/` 里的一个用例。实机
  运行仍可作为信号引用，但须遵守下面的规则。
- **修复或撤销**：若有原始变更产出的记录，就与它比较。

## 完整命令

```sh
# 1. 基线：变更之前的 commit，工作树干净。
CLONE_AI_BENCH_MAIN_MODEL=<model-id> npm run bench:main -- --label before-<change>
#    -> benchmark/results/main-agent-<timestamp>.json，除非 harness 失败，否则退出 0

# 2. 变更之后：相同的模型、端点、重复与采样，并与基线比较。
CLONE_AI_BENCH_MAIN_MODEL=<model-id> npm run bench:main -- --baseline benchmark/results/main-agent-<baseline>.json
#    -> NO_CHANGE 或 IMPROVEMENT 退出 0，REGRESSION 退出 1，基线无法比较退出 2

# 3. 之后的任何时候，比较任意两份记录，不调用模型。
npm run bench:compare -- --baseline <baseline.json> --run <run.json>
```

`npm run bench:main` 运行 `benchmark/main-agent.ts`。其参数：

| 参数 | 含义 |
| --- | --- |
| `--repeat <n>` | 每个任务格的样本数（默认 5，1..20） |
| `--only <ids>` | 只运行这些任务格，逗号分隔 |
| `--baseline <file>` | 与更早的记录比较；退出码就是判定 |
| `--label <name>` | 探索性运行：除非 harness 本身失败，否则退出 0 |
| `--allow-dirty` | 在有未提交改动的工作树上运行；记录写明 `dirty: true` |
| `--out <dir>` | 记录写到哪里（默认 `benchmark/results`） |
| `--help` | 列出参数，不需要模型 |

采样参数是环境变量，运行时在每次调用时读取：`CLONE_AI_BENCH_TEMPERATURE=0.5
CLONE_AI_BENCH_SEED=42`。不设置时请求体不带这两个字段，由 Provider 的默认值生效；记录
写明发生的是哪种情况（`temperature: 0.5` 或 `"provider-default"`，`seed: 42` 或
`"not-sent"`）。推理强度是 `CLONE_AI_MAIN_EFFORT`，以同样方式记录。

### 退出码

| 码 | 无 `--baseline` | 有 `--baseline` | 有 `--label` |
| --- | --- | --- | --- |
| 0 | 全部样本通过 | NO_CHANGE 或 IMPROVEMENT | harness 跑完了 |
| 1 | 至少一个样本失败 | REGRESSION | harness 失败 |
| 2 | 无效运行：工作树不干净且没有 `--allow-dirty`、没有模型、基线不可用、任务 id 未知 | 同左 | 同左 |

harness 失败指没有任何样本完成一次模型调用（端点宕机，或模型 id 被拒）；运行器会说明，
任何 label 都掩盖不了它。模型答得差是 FAIL，不是 harness 失败。

## 记录携带什么

每次运行写出一个 JSON 文件，除了早期运行器就有的逐样本 `records` 与逐格 `cells` 之外，
还有：

`gitCommit`、`dirty`、`model`、`baseUrl`、`effort`、`temperature`、`seed`、`nodeVersion`、
`taskSetVersion`（每个任务的 id、Prompt 与种子的哈希）、`promptHashes`（每个任务的
sha256）、`repeat`、`startedAt`、`finishedAt`、`label`、`baseline`、整个集合的 `summary`
（通过数、样本数、tokens、模型调用数、Wilson 区间）以及 `decision`。

`dirty: true` 的记录无法从其 commit 复现；只能作为信号引用。2026-11-30 之前写出的结果
文件仍可加载，但它们没有 commit 也没有任务集版本，因此不能作为基线。

## 如何解读区间与判定

- **每格与整个集合：Wilson 95% 区间。** 每格 5 个样本时，5/5 通过是 57% 到 100%，0/5 是
  0% 到 43%。因此默认重复次数下的单个任务格什么也判定不了；它作为信号报告。集合级区间
  随样本数收窄，而不是随任务格数收窄。
- **与基线比较：对各任务通过率做配对 bootstrap。** 两份记录按相同的任务下标重采样，默认
  2000 次重复、种子 20261130，因此同样两份文件总是给出同样的区间。表格给出每个任务的
  基线通过率、运行通过率与差；下面一行给出各任务差的均值及其 95% 区间。
- **判定**：区间完全在零以下为 REGRESSION，完全在零以上为 IMPROVEMENT，跨越零为
  NO_CHANGE（端点恰为零也算跨越）。只有一个任务时区间退化——就是差本身——这是诚实的：
  一个任务只能说明它往哪边动了。有多个任务时，一个任务变动而其余不动会让区间触到零：
  判定为 NO_CHANGE 但逐任务差清晰可见，这正是取舍条目要求的信号。
- **可以引用什么**：判定，连同两份记录的路径、两个 commit、模型、重复次数与采样参数，
  写进优化日志条目的 `Benchmark run` 块。没有记录路径的通过率只是轶事。带 label 的运行
  的退出码从不作为门禁；其记录可作为信号引用，但要写明 label。
- **什么会阻止合并**：与父 commit 上产出的、任务集与重复次数相同的基线比较得到
  REGRESSION。退出码里没有别的会阻止合并。

## 复现一次运行

检出记录的 `gitCommit`，确认工作树干净，设置相同的 `CLONE_AI_BENCH_MAIN_MODEL`、
`CLONE_AI_NATIVE_BASE_URL`、强度、temperature 与 seed，并用相同的 `--repeat` 与 `--only`
运行。新记录的 `taskSetVersion` 必须与旧记录相同；否则 `npm run bench:compare` 会拒绝并
说明是哪个字段不同。
