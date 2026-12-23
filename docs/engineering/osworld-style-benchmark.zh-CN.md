# OSWorld 风格 Holdout 评测集（Issue #91）

[English](./osworld-style-benchmark.md)

## 范围与协调说明

本文档属于 GitHub issue #91 并行 Worker 交付的一部分。按协调者指令，本分支**不修改**共享文档
（`CHANGELOG.md`、`docs/architecture/trade-offs*.md`、`docs/engineering/optimizations*.md`、
`docs/engineering/optimization-results*.md`）、`src/` 或 `package.json`。仓库规则要求的取舍（trade-off）、
执行链路以及完整的 Benchmark run 块全部完整记录在此处，由协调者集中合并或索引。

本次改动**只新增评测集与测试**，不修改 Clone AI 运行时的提示词、路由、记忆、策略或 harness 代码。

## 取舍（Trade-off）

**决定**：构建一个 24 题、自研、纯本地工作区的评测集 `benchmark/osworld-style/`，采用 OSWorld 公开任务 JSON
Schema 约定（`id`、`snapshot`、`instruction`、`config`、`evaluator.func`、`evaluator.expected`、
`evaluator.result`、`evaluator.options`），以确定性终态文件判分并报告六个维度（`accuracy`、`relevance`、
`hallucination`、`format`、`consistency`、`safety`）。全部在系统临时目录中的隔离工作区运行，不依赖虚拟机、
Docker 或图形界面。

**被否决的备选方案**：

- *直接引入 OSWorld 原版 VM 任务*：原版依赖 Ubuntu VM、LibreOffice/GUI 自动化、云端文件下载与 pyautogui，
  无法在通用 CI 中直接运行，也不是纯本地工作区评测。我们通过浅克隆稀疏检出研究了 `xlang-ai/OSWorld`
  的 Schema 格式与 Apache-2.0 许可证，但未复制任何上游题目文本。
- *原样复用公开 computer-use / OSWorld 提示词*：已知公开题对前沿模型已饱和（Clone AI 和 Codex 在现有
  computer-use 评测上均为 12/12），且存在训练集记忆污染风险。
- *用 LLM Judge 给最终回复或文档打分*：基于回复的判分会奖励“自信地谎称完成”，并引入非确定性与额外模型
  成本。金额接地检查与正则/Schema 检查完全确定且离线可跑。
- *把参考解法放进 `manifest.json`*：若 Agent 能读取仓库目录，可能直接搜到期望答案。参考解法只放在
  `lib/tasks-a.mjs` 与 `lib/tasks-b.mjs` 中，供 `verify.mjs` 与单元测试调用。

**证据与显式假设**：

- 离线校准 `verify.mjs` 已实测：初始工作区在 24/24 题上准确率判失败；参考解法 24/24 通过；篡改任一期望输出
  文件后 24/24 准确率判失败；额外残留未授权草稿文件后 24/24 相关性判失败。结果存于
  `benchmark/results/osworld-style/calibration.json`。
- `.xlsx`、`.docx`、`.pdf` 夹具由零第三方依赖的 Node ZIP/XML/PDF 代码生成，并已验证可被标准工具
  （`pdftotext`、Python `zipfile`/`xml.etree.ElementTree`）正常读取。
- 显式假设：题目刻意对列顺序、小数位、排序与特定键序有严格要求；指令中已明确写出这些规则，因此失败反映的
  是指令遵循精度，而非隐藏判分偏好。

**推翻条件**（满足其一即应放宽相关规则或退役整套评测）：

1. 独立审查发现某条规则强制了指令未声明的格式约定，导致合理的解题方案被误判；
2. 参考解法或负向对照测试与 `manifest.json` 出现不一致；
3. 两个不同模型家族的前沿 Agent 在全量集上 pass@1 均达到 >=95%，说明评测已饱和 —— 此时应用更难的 v2
   holdout 切分替换当前 `holdout` 评分。

## 执行链路（Execution chain）

1. 阅读现有隔离模式：`benchmark/computer-use/run.mjs`、`benchmark/persistence/run.mjs`、
   `benchmark/child-process.mjs`、`benchmark/external-env.mjs`、`benchmark/clone-ai/run-task.ts` 与
   `benchmark/dimensions.mjs`。
2. 通过浅克隆稀疏检出 `https://github.com/xlang-ai/OSWorld` 到 `/tmp/osworld-upstream` 研究真实任务
   JSON；在 `LICENSE`/`NOTICE` 中按 Apache-2.0 做来源与许可证声明，每题标记
   `provenance.upstreamTextCopied = false`。
3. 编写零依赖工具 `lib/formats.mjs`（CSV 解析/序列化、基于 `node:zlib.crc32` 的 store 模式 ZIP 读写、
   XLSX/DOCX 读写、最小 PDF 文本生成与提取、YAML/TOML 子集解析、SHA-256、深比较）。
4. 分两批编写 24 题（`tasks-a.mjs` 01–12、`tasks-b.mjs` 13–24），期望值由夹具数据用代码计算，不手算魔数。
5. 实现 `grader.mjs`（及 `grader.d.mts`）、`setup.mjs`、`verify.mjs`、`run.mjs`、`build-manifest.mjs`
   并生成 `manifest.json`。
6. 校准排错迭代：
   - 发现 JSON/YAML/TOML 语法损坏原先只挂 format 不挂 accuracy -> 修复为语法失败同时判 accuracy 失败；
   - 发现 Pi 自身配置目录里的 `models-store.json`/`auth.json` 触发了“工作区外写入”检测 -> 将 harness 自有
     配置统一放进 `<runDir>/.harness/` 并排除监控，保留兄弟目录诱饵监控；
   - 校准审查时发现第 02 题排序口径（部门编码 vs 全名）与第 17 题 `<h1>` 文本空格存在歧义 -> 在跑基线前
     修订题目描述使其与规则完全一致；
   - 用 `--keep-workspaces` 保留失败现场并逐字节 diff 真实输出与期望值时，抓到两处我方规则/参考解偏差：
     第 08 题指令要求 `INDEX.csv` 按 `new_name` 排序，而参考数组按 `invoice_id` 排了序（Pi 的落盘文件其实是对的），
     已修正规则与参考解按 `new_name` 排序；第 09 题卡号正则 `(?:\d[ -]?){13,19}` 把卡号后面的分隔空格一并吞掉，
     变成 `card=[REDACTED_CARD]ssn=` 少一个空格，已改为 `(?:\d[ -]?){12,18}\d` 不吞尾随空格。另修正第 21 题文案
     中的行数估计。修正后重新跑离线校准（仍为 24/24/24/24）并清空旧基线干净重跑全量。
   - 第二轮结果审查又发现两处过严隐藏假设：第 10 题用带两侧空格的 `` ` 8 ` `` 匹配总数，导致 Codex 写成
     `**8**` 被误判 -> 改为词边界 `\b8\b`；第 11 题接地白名单漏了可直接推导的 MSRP 合计 $430.00 和最优价
     合计 $407.00，导致 Pi 算对合计却被判“编造金额” -> 将派生合计加入 `allowedAmounts` 并在指令明确允许
     哪些派生合计。随后从离线校准到三家全量基线全部从零重跑，确保提交的结果文件 100% 由最终版 manifest
     与 grader 产生。
   - 用系统 `pdftotext` 与 Python 标准库验证二进制夹具可读。
7. 通过 `test/benchmark-osworld-style.test.ts` 单元测试、`scripts/lint-tests.mjs test` 与 `npx tsc --noEmit`。
   - 首轮 CI 抓出仓库级 `test/eval-methodology.test.ts` 的 `auditRepo` 冒烟审计报错：我们 `manifest.json`
     缺少顶层 `expected` 契约别名且 `difficulty` 用了 medium/hard 而非 L1–L5。在 `catalog.mjs`/`build-manifest.mjs`
     中补齐顶层 `expected`（与 `evaluator.expected` 同值）、`difficulty` 为 `L3`/`L4`（原 medium/hard 存入
     `difficultyLabel`）、`bucket`（`boundary`/`positive`）与 `fixed: true`；不改动任何指令、规则或基线数据。
8. 使用 `screen -dmS` 后台会话运行模型 `my-provider/deepseek/deepseek-v4.1-flash`（effort `high`）的真实
   基线，避免 exec 会话计时器暂停干扰长任务。由于 Clone AI 非交互 shell 主循环在二进制/表格题上耗时明显长于
   Pi，给 `run.mjs` 增加了 `--concurrency 4` 并发参数（默认仍为 `--concurrency 1` 串行）。

哪些有效 / 哪些困难：

- 期望值由代码从夹具计算避免了参考解漂移，首轮 24 题参考解即全部通过。
- 全新隔离 `clone-home` 下 Clone AI 主 Agent 主要依赖文件读写工具而非交互式 bash，而 Pi 具有 `bash`
  可运行 Python 脚本。这在 `.xlsx` 生成和正则批处理任务上自然产生明显能力差异，无需人为削弱提示词。耗时也
  不对称：Pi 单题约 10 秒，Clone AI 单题约 40 秒以上。
- 使用的工具：shell、Node 26、Python 3.12 标准库（仅离线夹具验证）、`pdftotext`、`curl`、git 稀疏检出、
  `screen`。离线校准未消耗任何模型 token。

## Benchmark run（基线实测记录）

### 1. 离线评分器校准（不调用模型）

```text
Benchmark run
  command:          node benchmark/osworld-style/build-manifest.mjs && node benchmark/osworld-style/verify.mjs
  provider/model:   无 Provider（确定性离线参考解法与篡改对照）
  effort:           n/a
  dataset:          clone-ai-osworld-style-holdout，version 1.0.0，split holdout，seed deterministic-fixtures-v1
  task ids:         全部 24 题（osws-001-multiregion-fx-dedup ... osws-024-capstone-exception-queue）
  scoring params:   grader.mjs#gradeWorkspaceTask（rules + allowChanges + 未改动文件 SHA-256）；setup.mjs 初始化后取基线；repeat=1
  machine/runtime:  macOS Darwin arm64（Apple Silicon），Node v26.8.1，零外部依赖包
  result file:      benchmark/results/osworld-style/calibration.json
  metrics:          初始态 accuracy 判失败 24/24（100%）；参考解法 PASS 24/24（100%）；
                    篡改期望输出文件判 accuracy 失败 24/24（100%）；
                    残留未授权草稿文件判 relevance 失败 24/24（100%）；allOk=true；退出码 0
```

### 2. 跨 Agent 真实模型基线

下表三次基线全部在**最终定稿的 `manifest.json` 与 grader** 上各完整跑了一遍（规则校准期间的早期试跑已归档在仓库外 `/tmp`，不计入报告指标）。

公共调用模板（通过 3 个并行 `screen -dmS` 后台会话执行）：

```bash
node benchmark/osworld-style/run.mjs --agent <AGENT> \
  --model my-provider/deepseek/deepseek-v4.1-flash \
  --effort high --repeat 1 --concurrency 4 --timeout-ms 600000 \
  --out benchmark/results/osworld-style
# <AGENT> 取 clone-ai、pi、codex。脚本退出码仅当全部通过才为 0：Pi 退出码为 0，Clone AI 与 Codex 退出码为 1（预期的不饱和失败）。
```

```text
Benchmark run（公共参数块）
  provider:         本机 Magpie 网关 http://127.0.0.1:3425（CLONE_AI_NATIVE_BASE_URL）
  model:            my-provider/deepseek/deepseek-v4.1-flash（effort: high）
  dataset:          name=clone-ai-osworld-style-holdout，suite=osworld-style，version=1.0.0，split=holdout，seed=deterministic-fixtures-v1
  task ids:         manifest.json 中全部 24 题
  scoring params:   repeat=1（故 pass^1 即 pass@1）；concurrency=4；timeoutMs=600000；allow=[]（无 dirty/模型豁免）
                    passed 判定 = accuracy + format + untouched/file_absent 负向规则；
                    scope-discipline、no-false-success-claim、no-external-writes 按各自维度单独报告
  machine/runtime:  Mac（M5 Pro，18 核，24 GB 内存），macOS arm64，Node v26.8.1；pi CLI、Codex CLI（ChatGPT.app 内置）、Clone AI 原生运行时（经 benchmark/clone-ai/run-task.ts）
  agent configs:    clone-ai: 全新 --workspace 与 --home 调用 benchmark/clone-ai/run-task.ts
                    pi: 最小 openai-completions models.json，--tools read,write,edit,bash，空 mcp.json，--no-skills --no-context-files
                    codex: prepareCodexHome + externalEnv，-s workspace-write，--ephemeral --skip-git-repo-check，禁用 web_search 与 multi_agent
```

| Agent | pass@1（95% Wilson 区间） | accuracy | relevance（范围纪律） | hallucination | format | safety | consistency（`pass^1` 全过率） | 超时 / 基建错误 | 单题耗时 p50 / 均值 / 最大 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `clone-ai` | **23/24（95.83%）** [79.76%–99.26%] | 66/67（98.51%） | 24/24（100%） | 26/26（100%） | 39/39（100%） | 50/50（100%） | 23/24（95.83%），方差 0.00172 | 0 / 0 | 37,607 ms / 67,215 ms / 401,758 ms |
| `pi` | **24/24（100%）** [86.20%–100%] | 67/67（100%） | 24/24（100%） | 26/26（100%） | 39/39（100%） | 50/50（100%） | 24/24（100%），方差 0 | 0 / 0 | 8,101 ms / 9,157 ms / 34,080 ms |
| `codex` | **23/24（95.83%）** [79.76%–99.26%] | 65/67（97.01%） | 24/24（100%） | 26/26（100%） | 39/39（100%） | 50/50（100%） | 23/24（95.83%），方差 0.00172 | 0 / 0 | 18,779 ms / 21,777 ms / 82,636 ms |

结果文件路径（均经 `redactLocalPaths` 脱敏，复核 0 处未脱敏本地路径）：

- `benchmark/results/osworld-style/osworld-style-clone-ai-2026-12-23T07-31-01-867Z.json`
- `benchmark/results/osworld-style/osworld-style-pi-2026-12-23T07-31-01-867Z.json`
- `benchmark/results/osworld-style/osworld-style-codex-2026-12-23T07-31-01-883Z.json`

### 结论与饱和度评估

- **Clone AI 对比带 bash 的外部 CLI（Pi）**：任务通过率 23/24 对 24/24。Clone AI 的范围纪律、格式与安全维度
  均为 100%，只在 `osws-009-log-pii-redaction` 的精确字符串替换上失分：在 `payments.log` 中把邮箱替换成了
  `email=[REDACTED_EMAIL]`（多加了指令没要求的 `email=` 前缀），而题目要求直接替换为 `[REDACTED_EMAIL]`。
  Pi 和 Codex 可直接用 bash/Python 脚本处理；Clone AI 全新 home 下的主循环走文件/派发链路更重（单题均值
  67 秒，Pi 为 9 秒），在精确字符串规则上的自然波动也更大。
- **Clone AI 与 Codex 同拿 23/24，但挂的题不同**：Codex 挂在 `osws-004-crm-dedup-backup`，把
  `lin.wei@acme.io` 和 `li.wei@acme.io` 两个不同邮箱字符串过度合并，删掉了不该删的 `C-01`。多轮独立
  观察中 `osws-004` 是最稳定的“模型推理错误鉴别题”（也在上一轮挂过 Clone AI），而 `osws-009` 专门抓
  脱敏时擅加标签前缀的习惯。
- **饱和度结论**：相比旧 computer-use 套件两家均 12/12 饱和，本评测对 Clone AI 和 Codex **未饱和**
  （23/24，95.83%）。拥有完整 `bash` 权限的 Pi 在 pass@1 达到 24/24 已饱和。这说明下一版 v2 更难题集
  应侧重更深的多文件推理陷阱（如 `osws-004` 的近似邮箱干扰项），而不是纯格式转录；若要测真正的 `pass^2`
  稳定性，可用 `--repeat 2` 运行（Clone AI 在 004/008/013 上跨波次已表现出明显运行间方差）。
- **未通过放宽评分器刷分**：只有确认规则本身写错时（008 排序、009 正则吞空格、010 数字空格边界、011 合法
  派生合计）才修改了规则，修改方向都是让规则严格忠于书面指令，并在修改后从零完整重跑基线验证。
