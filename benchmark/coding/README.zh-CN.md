# Clone AI 代码评测

[English](README.md) · **简体中文**

给 Main Agent 一条真实格式的代码请求，记录它交付的源码改动。在另一份干净工作区重放补丁，
用独立用例检查新行为和既有行为。判断依据是代码执行结果，回复、工具调用和 Run 状态用于定位失败。

## 运行

需要 Node.js 26、Git、Docker，以及本地 `node:26-bookworm` 镜像。先执行 `npm ci`，再准备镜像。
需要复现某次评分环境时，将报告里的 `protocol.grader.imageId` 传给 `--image`。

```sh
docker pull node:26-bookworm
npm run bench:coding -- list
npm run bench:coding -- qualify
npm run bench:coding -- smoke
```

`qualify` 要求每题参考解全绿，空补丁的待实现行为逐项失败、既有行为逐项通过。有已知坏解的题还会跑坏解。
`smoke` 用本机脚本化响应驱动实际 Main Agent、Worker、补丁采集和独立评分。两条命令均无需真实模型，并接入 CI。

真实模型请使用你授权接收评测材料的 OpenAI 兼容端点。它会收到场景、工具说明及 Agent 读到的内容。
Node 加载挂载的运行时和依赖，模型的文件工具只针对本次试跑的合成工作区。离线冒烟通过 Main Agent 与 Worker 验证边界。
API Key（若有）通过 `CLONE_AI_NATIVE_API_KEY` 留在宿主转发器。`--allow-dirty` 供开发中试跑，正式对照使用已提交的代码。

本项目的基准模型是 Magpie 中的 `my-provider/deepseek/deepseek-v4.1-flash`。二十题基线的 Main Agent 和 Worker 强度均为 `high`，每题一次，四路并行。

```sh
CLONE_AI_BENCH_TEMPERATURE=0 CLONE_AI_BENCH_SEED=20261214 \
CLONE_AI_MAIN_EFFORT=high CLONE_AI_NATIVE_REASONING_EFFORT=high \
npm run bench:coding -- run --endpoint http://127.0.0.1:3425 \
  --model my-provider/deepseek/deepseek-v4.1-flash --repeat 1 --concurrency 4 \
  --timeout-ms 180000 --max-calls 24 --max-completion-tokens 4096 \
  --image sha256:a267362a914c45558402f13d3060af8fabefaee587799f2bb03f688108779f4d

npm run bench:coding -- compare \
  --baseline .clone-ai/benchmark/coding/coding-run-2026-12-14T03-49-16-144Z.json \
  --run /path/to/candidate.json

node --experimental-strip-types benchmark/coding/replay.ts \
  .clone-ai/benchmark/coding/coding-run-2026-12-14T03-49-16-144Z.json
```

扩大题集后，原版 Agent 在 `b033375` 上解决 **19/20**，pass@1 **95.0%**。[二十题报告](../results/coding/coding-twenty-task-summary-2026-12-14.json) · [复核记录](../../docs/engineering/optimizations.zh-CN.md#2026-12-14--二十题代码评测)

仓库记录逐题得分和原始报告哈希。`compare` 和 `replay.ts` 使用原始报告，可从本机原运行目录读取，或按上面的命令重新生成。

## 广度集与回归集

`--dataset benchmark/coding/breadth/manifest.json` 选择全新的 50 道公开开发题，覆盖界面逻辑、业务流程、报表、
数据处理、命令行行为、异步编排和交付证据。每题是小型 JavaScript 工作区，使用独立评分器。默认清单保留原 20 题作回归。
完整浏览器和原生桌面操作使用各自的验证方式。

每套题在两个提交上使用相同协议。广度对照加 `--require-efficiency`，旧题回归加 `--require-quality`。
可以用 `--report <path>` 保存不含原始轨迹的对照。质量门禁要求 pass@1 至少 95%，且各题通过率没有下降。
降耗门禁还要求每道题在配对成功的尝试中减少 Journal token。所有尝试的调用数、token 和耗时仍逐题列出；
失败或缺少用量的配对不能证明降耗。多次运行时，应随晋升决策记录样本数和逐题重复测量波动。

默认输出到 `.clone-ai/benchmark/coding/`。`run` 每次试跑后更新同一份 JSON，保留允许范围内的补丁、
逐项评分和简短工具轨迹。模型调用次数与单次补全上限分别由 `--max-calls` 和 `--max-completion-tokens`
约束，报告的 token 来自 Journal。`grade --only <id> --patch <file>` 可离线重评，补丁文件采用
`{"src/文件.js": "完整文件内容"}` 结构，`null` 表示删除。`--help` 列出其他参数。

## 题集和结果

- 修复和验证涵盖 `slugify-lowercase`、`args-limit-contract`、`pagination-zero-limit`、`money-per-line-rounding`、`utc-report-day`。
- 输入输出和兼容性涵盖 `csv-quoted-fields`、`label-export-escaping`、`invoice-schema-migration`、`teaser-public-compatibility`、`settings-layer-precedence`。
- 状态和数据处理涵盖 `order-transition-replay`、`clear-memoized-report`、`stable-priority-sort`、`inclusive-date-ranges`、`immutable-map-updates`。
- 跨模块与算法涵盖 `batch-import-conflicts`、`async-provider-fallback`、`event-mapping-layer`、`dependency-order-cycles`、`weighted-search-ranking`。

每题同时有 `fail-to-pass` 和 `pass-to-pass`。通过要求改动只涉及允许的源码路径，且两组检查全部通过。
两个容器均断网。作答容器通过标准输入输出转发模型请求，工作区在临时文件系统内。评分容器只收到干净题目副本、
允许重放的源码和函数输入，期望值留在宿主评分器。输入和输出采用 JSON，支持单独检查顶层 `undefined` 属性。

报告分别记录解决、未解决、超时、基础设施错误和有效样本数。`pass@1` 先算每题多次试跑的通过率，再对题取等权均值。
报告的 Wilson 区间描述试跑计数，比较命令在任务层做配对 bootstrap。比较要求同一版本题集、模型、采样、预算、
重复次数、镜像和评分器，以及两次完整运行。退出码 `0` 表示运行成功或比较未观察到回归，`1` 表示题目未解决或观察到回归，
`2` 表示输入无效、题目校验失败或基础设施未跑完。

内置二十题是公开开发集，适合回归和诊断。首次二十题基线以 pass@1 至少 95% 为目标，一题一次时对应至少 19/20。
历史三题报告记录了 **7/9**。运行历史题目时传入 `--dataset benchmark/coding/manifest-v1.json`，复评历史报告时将该清单作为 `replay.ts` 的第二个参数。
公开仓库里的题目与参考解可能已被模型见过。发布验收可用
`--dataset /path/to/manifest.json` 指向独立维护的 `holdout` 题集。格式沿用 [manifest.json](manifest.json)，
其中 `fixture`、`reference` 和可选的 `negative` 均为相对清单的目录。由题集维护者控制权限并记录题目在候选版本
选定前的封存或之后的新增时间与暴露情况。holdout manifest 还需携带 `holdout` 证明
（`kind`、`source`、`owner`、`datasetSha256`、`evaluationCohortSha256`、
`selectionCutoffMs`，以及 `sealedAtMs` 或 `window.startMs` 和 `optimizerExposure`）；
缺少、复用、暴露或过期的证明会被发布门禁阻断。冻结的 20 题 JS/TS 切片见
[holdout/README.zh-CN.md](holdout/README.zh-CN.md)，证明契约见 `docs/engineering/release-gate.zh-CN.md`。

## 参考实现

Clowder AI `e6478174c` 的 Eval E3 给出评测与执行的职责边界，F267 给出独立留出集和暴露证明的要求。
SWE-bench Pro V2 提供干净镜像复评和参考解、空补丁双向校验的工程参照。Terminal-Bench 2 / Harbor
适用于扩展到更真实的命令行环境与长任务。[Clowder AI E3](https://github.com/zts212653/clowder-ai/blob/e6478174c/docs/architecture/eval-philosophy.md#e3--对抗公理被测者比考卷聪明考卷自己也会病) · [Clowder AI F267](https://github.com/zts212653/clowder-ai/blob/e6478174c/docs/features/F267-eval-measurement-validity.md) · [SWE-bench Pro V2](https://github.com/scaleapi/SWE-bench_Pro-os/tree/v2.0.0/v2) · [Terminal-Bench 2](https://github.com/harbor-framework/terminal-bench-2)
