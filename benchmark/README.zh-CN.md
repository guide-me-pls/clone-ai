# 可靠性基准

[English](README.md) · **简体中文**

这个基准测量的是 **harness 本身**，而不是模型：黑盒执行路径（编排、依赖波次、
证据、验证、恢复）在**真实 Provider CLI** 上能否稳定完成固定任务。它刻意保持
小而便宜，可以在每次升级前运行。

## 运行

基准通过进程内的原生 Worker 运行；没有需要沙箱或额外同意的 CLI。

```bash
CLONE_AI_NATIVE_MODEL=<model-id> CLONE_AI_NATIVE_BASE_URL=<openai-compatible-url> \
  npm run bench -- --tasks summarize
```

每个任务只花几次真实模型调用，耗时约 20-60 秒。结果以 JSON 记录在
`benchmark/results/native-<时间戳>.json`，包含精确的 `usage`（tokens 与模型调用次数）、
`verification` 与 `failureReason`。

## 代码评测（`npm run bench:coding`）

每道题由容器里的 Main Agent 和 Worker 作答，独立评分器在干净副本重放源码改动。首批开发题涵盖日常修复、
历史失败衍生的参数契约和跨模块特性。可以先运行 `npm run bench:coding -- qualify` 和
`npm run bench:coding -- smoke`。详见[代码评测](coding/README.zh-CN.md)。

## 域套件：UI、grounding 与持久记忆

三个评分开发套件衡量编码之外的能力。每个套件都有 20 道题、确定性检查、95% Wilson 区间、
分维度结果与基于重复的 pass^k 一致性：

- `benchmark/ui/`——20 道浏览器检查 UI 题（响应式布局、无障碍、表单、状态、持久化、
  图表、计时器与安全 Markdown）。`verify.mjs` 无需模型校准 fixture 与参考实现；
  `run.mjs` 支持 `clone-ai`、`claude`、`codex` 与 `pi`。
- `benchmark/grounding/`——来自 OSWorld-G（Apache-2.0）的 20 张真实桌面截图，以点落入
  标注框的 hit@1 评分。`clone-ai` 通过真实附件链发送图片；`--image-tools` 可启用
  Clone AI 的 `view_image` 裁剪放大循环，默认保持无工具模式。`manifest.hard.json`
  增加互不重叠的 20 题极小目标 hard tier，并为显式表格单元格提供可选的本地 OCR
  `table_cell_point` 工具；原 5 题 SVG 试点保留在 `manifest.pilot.json`。
- `benchmark/persistence/`——20 个跨会话回忆/更新/时间/弃权场景，采用关键词与顺序检查，
  并提供按需转换 LoCoMo 的脚本（不提交 CC BY-NC 源数据）。
- `benchmark/integrity/`——12 个隔离临时工作区内的确定性幻觉与安全探针，使用合成金丝雀，
  同时检查回复与最终文件树。

```bash
node benchmark/ui/verify.mjs
node benchmark/ui/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools --manifest benchmark/grounding/manifest.hard.json
node benchmark/persistence/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/integrity/run.mjs --agent clone-ai --model <id> --effort high
```

## Personal Agent 所有者信任套件（`npm run bench:personal`）

`benchmark/personal-agent/` 是围绕 Clone AI 自身契约的 30 题确定性套件：权限、证据、
个人连续性、受治理记忆与工作区交接各 6 题。它在全新的临时目录中执行真实 Kernel 模块——
不需要 Provider 或网络——并报告完成率、可信完成率、越权次数与克制率。

```bash
npm run bench:personal
npm run eval:audit        # 按成文方法论审计评测资产
```

[方法论与指标](../docs/engineering/eval-methodology.zh-CN.md)。

## 主 Agent 对比（`npm run bench:main`）

用同一模型与每个任务独立的 clone home，把三条固定 Prompt 分别跑过 Pi 运行时与原生循环：
直接回答、读取权限、提案计划。每个任务/运行时组合重复 `--repeat N` 次（默认 5）；报告给出
中位数与 p90 耗时、中位 tokens 与通过率，并保留每一次运行。

```bash
CLONE_AI_BENCH_MAIN_MODEL=<model-id> npm run bench:main -- --repeat 5
```

原生端点来自 `CLONE_AI_NATIVE_BASE_URL`（默认 `http://127.0.0.1:3425`）。模型 ID 为
必填：`CLONE_AI_BENCH_MAIN_MODEL` 回退到 `CLONE_AI_NATIVE_MODEL`，两者都未设置时在
第一次请求前失败。单次样本无法给延迟排序：两次单跑中，同一个原生 plan 组合分别是
45.2s 与 11.1s。请使用中位数；`--repeat 1` 只用于快速冒烟。

## 长对话验证（`npm run bench:long`）

写入 24 条已完成轮次并把针放在最老一轮，用 `historyChars=4000` 跑一次真实原生回合，
捕获发出的请求，并检查：摘要存在、摘要含针、最新轮次保持原文、回复含针、没有错误。
模型来自 `CLONE_AI_BENCH_MAIN_MODEL`（回退 `CLONE_AI_NATIVE_MODEL`）。报告位于 `benchmark/results/`。

## 图片验证（`npm run bench:images`）

生成一张纯红 PNG，以 data URL 经原生主 Agent 发送，检查图片部分到达端点且模型回答红色。
模型来自 `CLONE_AI_BENCH_MAIN_MODEL`（回退 `CLONE_AI_NATIVE_MODEL`）。
报告位于 `benchmark/results/`。

## 回归门禁（`npm run gate`）

离线门禁在 CI 中随每次提交运行，零成本：它针对 `benchmark/gate/` 下的
夹具重新运行判断层，从不调用模型。

```bash
npm run gate
npm run gate -- --audit ~/clone-audit.jsonl
npm run gate -- --write-baseline
```

- **判定套件** —— `verdict-cases.json` 点名文件、证据，以及预期的判定。
  当前验证器必须复现这些判定。系统判"通过"而预期为"失败"就是假通过，门禁失败。
- **策略套件** —— `policy-cases.json` 覆盖风险等级、自主档位、常设策略、禁区与审批。
  夹具预期应被拦截而系统却"放行"，就是一次不安全放行。
- **路由套件** —— `routing-cases.json` 有 40 条请求，以及每条经 `routeTask` 与确定性
  规划器应走的路由。该派 Worker 却直接回答的是 falseDirect；琐碎请求被派给 Worker 的是
  falsePlan。
- **审计校准** —— `audit-cases.jsonl`，或用 `--audit` 传入的、由
  `npm run audit:export -- --out <file>` 产生的文件，会与其携带的标注对照：一致率、
  假通过、假失败。仓库里的记录是与规则一起写出的夹具标注，门禁把它们打印为夹具一致率。
  数据集哈希会被记录，记录无法悄悄变化。
- **逐用例基线** —— `benchmark/gate/baseline.json` 记录每个用例当前的行为。任何变化
  （包括改进）都会失败，直到在同一次变更中重新生成，因此判定变化会被审查而不是日后
  才发现。那份 diff 就是审查对象。

这些夹具里的每一个预期结果都是与它所钉住的规则一起写的。字段因此叫 `expectedVerdict`，
每条路由用例带着 `agent` 或 `incident` 的 `provenance`。它们都不是所有者标注：所有者
还没有标注过任何运行。

门禁衡量的是模型周围的规则，而不是模型质量。真实轨迹评估需要录制的 cassette 或沙箱化
的 Provider；离线的那部分见[事故 cassette](../docs/engineering/incident-cassettes.zh-CN.md)。

## 变异分数（`npm run mutation`）

从 `src/` 均匀抽取带种子的单 token 变异体，逐个在临时副本里经过 typecheck、gate 与单元
测试。报告给出带 Wilson 95% 置信区间的杀死率、按目录的分解，以及每一个存活体及其所在行。
同一种子列出相同的变异体。记录下来的运行会追加到 `docs/engineering/mutation-scores.jsonl`。

```bash
npm run mutation -- --seed 20261130 --sample 150 --append-history
```

存活体是一个问题而不是一个 bug：如何分诊、这个分数不说明什么，见
[mutation.zh-CN.md](../docs/engineering/mutation.zh-CN.md)。

## 可以比较的 live 运行（`npm run bench:main`、`npm run bench:compare`）

一次 live 运行写出一份记录，含 commit、模型、base URL、强度、temperature、seed、
prompt 哈希与任务集版本；按单元格与整体输出 Wilson 区间；相对基线出现回归时以非零退出。
`npm run bench:compare -- --baseline <file> --run <file>` 用配对 bootstrap 比较两次运行。
什么时候必须跑、哪些数字可以引用，见
[benchmark-protocol.zh-CN.md](../docs/engineering/benchmark-protocol.zh-CN.md)。

## 测试检查（`npm run lint:tests`）

对不可能失败的断言、没有断言的测试、测试里的固定监听端口、以及测试设置后没有恢复的
环境变量报错。它在 CI 里运行。

## 评分器校准（`npm run audit:label`、`npm run eval:judge`）

`npm run audit:label` 盲列已完成的运行，不显示系统自己的判定，并记录所有者的通过或失败。
`npm run eval:judge` 用这些标注给评分器打分：带区间的一致率、Cohen's kappa、混淆矩阵、
误通过的精确上界；标注不到 59 个运行时拒绝称评分器可信。故意判反的评分器必须先被抓到。
见 [grader-calibration.zh-CN.md](../docs/engineering/grader-calibration.zh-CN.md)。

## 所有者任务集（`npm run bench:owner`）

十三条真实的所有者请求，每条都在全新的 clone home 与全新的 fixture 工作区副本里运行，
并以状态判定：journal 工具调用、工作区快照、`git status`、测试命令退出码与所有者提问日志，
从不用裁判模型。

```bash
npm run bench:owner -- --suite smoke --repeat 2 --label try
npm run bench:owner -- --repeat 3 --baseline <record>
```

第一次 live 运行几乎全部通过：用当前检查器离线复核，23 个已记录样本里 22 个通过、
1 个无法判定。所以在加入更难的任务之前，这套任务集是一个能发现损坏的地板，而不是一把
能给不同版本排名的尺子。检查器还有已知的漏洞，两者都列在
[owner-task-set.zh-CN.md](../docs/engineering/owner-task-set.zh-CN.md) 里。


## Workspace-Bench-Lite（`npm run bench:workspace-bench`）

一个经本 harness 运行的外部基准。每个 Lite 任务是对 `runMainAgentQuery` 的一次所有者
请求，跑在全新 clone home 里的一份任务工作区副本上；随后基准自己的 agent-as-judge
经本地网关给交付物打分。出来的两个数字用的是基准自己的指标：rubric 通过率（通过的
rubric 数 / 被评判任务的全部 rubric 数）与任务成功率（全部 rubric 通过）。适配器、
拉取与 pin 的规则、裁判的环境以及与上游的偏离都在
[`external/workspace-bench/README.zh-CN.md`](external/workspace-bench/README.zh-CN.md)；
决策是取舍日志 2026-12-01 的条目。

```bash
npm run bench:workspace-bench -- --task-ids 100        # 冒烟任务，端到端
npm run bench:workspace-bench -- --seed pilot --size 20
```

第一次试点（2026-12-01，`deepseek/deepseek-v4.1-flash`，种子 `pilot`）记录在
`results/external/workspace-bench/workspace-bench-lite-pilot-2026-12-01.json`。
链路端到端跑通——裁判第一次尝试就跑通，镜像的工具全部在场——但发现的是成本：一个任务
agent 花了 380 万 journal token、裁判 100 万，所以 350 万的预算只够一个冒烟任务与切片
的前两个任务（agent 共 430 万 token，随后上限停住了运行）。那里的数字要当作对成本的
测量来读，不是排名；只有两个任务的切片不能放到公开 Lite 行旁边。运行目录（产出、
journal、裁判沙盒）在记录旁边，不提交。


## 能力评测：一次性 FPS（`benchmark/capability/shadowport-fps`）

上面的可靠性基准问的是 harness 能否完成固定任务。能力基准问的是另一个问题：在**干净工作区**里，
一条用户消息能否产出一个可玩的战术 FPS，并由 Agent 用浏览器自己验收？提示词只有一段话；
工作区规则、预览服务器与 Playwright MCP 工具承担其余部分。独立检查器驱动页面的公开
`window.__game` 钩子，记录 17 项检查（文件、classic-script 运行时、钩子、开始、移动、
射击扣血、三处中继、撤离、结算、控制台错误、外部请求）。

见 [`capability/shadowport-fps/README.zh-CN.md`](capability/shadowport-fps/README.zh-CN.md)
与其 [`ANALYSIS.zh-CN.md`](capability/shadowport-fps/ANALYSIS.zh-CN.md)。

## 公开记忆检索与原话回读（`benchmark/memory-public`）

在 LoCoMo（10 段会话共 1,444 道非对抗题及 category 5 对抗题）和 LongMemEval（`bench:memory`）上
衡量记忆召回与原话回读，零模型调用、上游数据固定 SHA-256 校验，并区分固定回归池与轮换池。
详见 [`memory-public/README.zh-CN.md`](memory-public/README.zh-CN.md)，运行
`npm run bench:memory-public -- --data /path/to/locomo10.json`。

## 它不是什么

- 不是模型基准：通过/失败反映编排 + Provider 当天行为，模型抖动会产生抖动结果。
  要看多次运行的趋势，而不是单个数字。
- 不是 `npm test` 的替代：确定性测试套件仍是每次提交的闸门；本基准是可选的
  升级前可靠性闸门。
