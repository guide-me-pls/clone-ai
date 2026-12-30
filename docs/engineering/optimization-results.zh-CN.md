# 优化成果

## 2026-12-30 —— ±2 上下文窗口把 full LoCoMo 召回提升到 0.7666，且无 Provider 工作

- **主张。** 把每个上下文键从中心两侧各一条 turn 扩展为各两条（`i-2..i+2`），配合 context top-20 与说话人惩罚 16：full LoCoMo `recallAll@6` 从 0.7493 提到 **0.7666**，holdout 从 0.7407 提到 **0.7549**，partial `recall@6` 0.8134→0.8261，回读完整证据 0.8476→0.8511，证据召回 0.9009→0.9043。Cat-5 `trapInTop4Rate` 为 0.2265（对照 0.2152，仍低于 0.24 守卫线），`trapInTop10Rate` 0.2489→0.2444。没有新增 Provider 调用、模型或向量；本地召回延迟均值/p95 为 383.28/489.21ms，对照 346.68/370.95ms（仍低于原来的 699.71ms p95）。
- **证据。** `node --experimental-strip-types benchmark/memory-public/run.ts --data /private/tmp/locomo10.json --fact-keys /private/tmp/swarm2-algo-generated-facts-all10.json --query-probes /private/tmp/requirement-probes-all.json --out benchmark/results/memory-public/locomo-hybrid-context2-20261230.json`；参数记录 contextWindowRadius 2、contextTop 20、speakerMismatchPenalty 16、factDenseWeight 2.5。聚焦测试 18/18，typecheck 退出 0。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-30--上下文键扩展为前后各两条相邻-turn) · [执行链路](optimizations.zh-CN.md#2026-12-30--上下文窗口半径-2-在可控成本下提升-full-召回)

## 2026-12-30 —— 零额外查询工作的校准融合提升召回

- **主张。** 复用候选发现阶段已算好的事实键稠密余弦作为 `2.5×` 排序信号、把上下文 CE 偏移设为 `0`、事实 CE 折减 `0.5`，并把软说话人惩罚提高到 `14`：full LoCoMo `recallAll@6` 从 0.7431 提到 **0.7493**，holdout 从 0.7362 提到 **0.7407**，partial `recall@6` 从 0.8054 提到 0.8134，同时 cat-5 `trapInTop4Rate` 0.2197→0.2152、`trapInTop10Rate` 0.2646→0.2489。没有新增模型、向量、Provider 调用或额外查询工作。
- **证据。** `node --experimental-strip-types benchmark/memory-public/run.ts --data /private/tmp/locomo10.json --fact-keys /private/tmp/swarm2-algo-generated-facts-all10.json --query-probes /private/tmp/requirement-probes-all.json --out benchmark/results/memory-public/locomo-hybrid-calibrated-20261230.json`；结果文件记录 full/dev/holdout 指标、`factDenseWeight: 2.5`、`contextCeOffset: 0`、`factCeOffset: -0.5`、`speakerMismatchPenalty: 14`，以及召回延迟均值/p95 346.68/370.95ms。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-30--用事实向量信号与更强说话人守卫校准本地融合) · [执行链路](optimizations.zh-CN.md#2026-12-30--校准本地融合复用事实向量相似度并降低-trap)

## 2026-12-30 —— requirement probe 小幅提升 LoCoMo full 召回

- 可选的有界 query probe 扩展本地候选发现。full recallAll@6 从 0.7424 提到 0.7431，holdout 从 0.7353 提到 0.7362，cat-5 trapInTop4Rate 从 0.2220 降到 0.2197，readbackEvidenceAllAt16 从 0.8407 提到 0.8476。
- 证据：benchmark/results/memory-public/locomo-hybrid-factkeys-probes-20261230.json，夹具 SHA-256 6c4b6f8d88e691bab2ce2a914d1f7f0129ca949955b0ca5b885dcf8f5baf8581。
- 记录：probe 支持的取舍和执行链路已写入对应文档。probe 生成仍由摄取流程或调用方负责。

[English](optimization-results.md) · **简体中文**

本文件记录**真正有效的优化**，每条对应一次经过验证的改进，新的在前。每条写明主张、支撑
它的证据（命令、数字、结果文件），以及完整过程记录在哪里。

**负优化**——eval 显示没有收益、出现回退，或被撤销的——**不写在这里**。它的取舍条目仍保留在
[`docs/architecture/trade-offs.md`](../architecture/trade-offs.md)，作为决定与推翻条件的记录。
推理过程与执行链路留在 [`optimizations.md`](optimizations.md)；本文件只保留值得引用的成果。

规则见 [`AGENTS.md`](../../AGENTS.md) 第 6 条。

## 2026-12-29 —— 只读检索在合成树约快 10×，在 693k 文件检出目录快 4.6×

- **主张。** `agent-tools` MCP 的检索工具不再为每个目录重新 canonicalize 受保护根：1,200 目录合成树中位数从 `find_files` 714 ms／`search_text` 750 ms／无命中 747 ms 降到 65–71／71／73 ms（约 10×）；真实调用从 21,022 ms → 4,554 ms（clone-ai 检出目录 `search_text`，同样 10 行）以及 6,730 ms → 930–1,013 ms（`/private/tmp` 的 `find_files`，同样命中）。`search_text` 预读按机器自适应而非固定扇出：≤2 核、load ≥ 核数或每槽位 <1 GB 时串行；否则上限为核数一半（≤8），从 1 个读取开始，只有快读取（≤4 ms）才加一，慢读取（≥25 ms）减半。保护语义不变：canonical 起点遍历仍排除 `~/.ssh`/`~/.clone`，符号链接仍被跳过，点名指向受保护目录的符号链接仍被拒绝；输出顺序与 `maxResults` 上限一致。
- **证据。** `node --experimental-strip-types benchmark/agent-tools-walk.mjs --dirs 1200`（3 次中位数）：改动前 714／750／747 ms，改动后 65–71／71／73 ms（本 18 核主机上固定窗口与自适应窗口结果相同）。仅 guard 遍历：clone-ai 检出（693,612 文件／82,632 目录）44,023 → 3,153 ms；`/private/tmp`（259,437 文件／89,025 目录）21,721 → 2,765 ms。读取阶段（88,143 文件、1,228.6 MB）：串行 11,986 ms → 8 并发 2,947 ms。新增 `test/regression/agent-tools-search-fastpath.test.ts` **4/4 通过**（机器上限策略、窗口缩放策略、canonical 起点保护／符号链接排除、预读顺序与上限）；`test/agent-tools-mcp.test.ts` **18/18**（含既有 `ssh-link` 保护测试）；`npm run typecheck` 退出 0；`npm run lint:tests` 404 文件 clean；`npm run gate` PASS；非沙盒全量 `npm test` **2790/2790 通过**（自适应改动后，`/private/tmp/npm-test-agent-tools-adaptive.log`；固定窗口那版为 2786/2786）。数据集：合成 12×10×10 目录 × 每目录 1 个小文件；macOS arm64（M5 Pro）、Node v26.8.1。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-29--只读检索每次调用只预折叠一次受保护根) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-29--只读检索快路径受保护根只折叠一次--有界预读)

## 2026-12-29 —— 确定性每日自检接入 GitHub Actions

- **主张。** 仓库现在有定时的 `.github/workflows/selfcheck.yml`：每天北京时间 10:00（UTC `0 2 * * *`）与 `workflow_dispatch` 触发，在干净的 Ubuntu runner 上用 Node 26 与 Python 3.12 执行 `npm run selfcheck -- --full`，红色回合使作业失败，并用 `if: always()` 上传本轮报告、脱敏失败轨迹与 SQLite Journal。它设置 `CLONE_AI_DATA_DIR=${{ github.workspace }}/.automation/selfcheck`，不传 `--repair`，不需要仓库密钥，且不改变 PR CI。
- **证据。** 新增 `test/selfcheck-workflow.test.ts` **0/2 → 2/2 通过**；与 `test/self-check.test.ts` 和 `test/bilingual-documentation.test.ts` 合计 **8/8 通过**；`npm run lint:tests` clean；Ruby YAML 解析报告 `jobs: selfcheck`；精确命令 `CLONE_AI_DATA_DIR=/private/tmp/clone-ai-selfcheck-pr-data npm run selfcheck -- --full` → 绿色，探针 **11/11**、gate ok、测试 **2778/2778**（60.8 秒，报告 `/private/tmp/clone-ai-selfcheck-pr-data/selfcheck/round-20261229T064422.json`）；`npm run typecheck` 退出 0；`npm run gate` PASS（17/17 verdict、34/34 policy，baseline 未变）。无 Provider 调用。合并前尚未观察到 GitHub 托管 runner 的首次定时执行；工作流契约与本地执行已验证。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-29--定时自检接入-github-actions) · [执行链路](optimizations.zh-CN.md#2026-12-29--定时自检接入-github-actions)

## 2026-12-29 —— 新请求不再混入旧任务的待回答问题与被路由进忙碌回合

- **主张。** 在空白的「新请求」界面发起新请求时，不再显示上一个任务的「需要你选择 · 回答后继续」问题卡片：欢迎面不渲染决定停靠栏，问题按当前查看的对话／任务按 `conversationId` 过滤（在已有对话里，外部问题会标注「来自其他任务」并提供「打开那个对话」），原对话在侧栏显示「待回答」标记。路由也不再沿用仍登记在 `activeTurnInput` 中的活动回合对话；「刚才」续接线索与模型裁决都会让位于新对话（`decision: "new"`、`source: "rule"`），因此带附件的新请求会发往新的 Main Agent，而不是触发「当前回合仍在处理中；附件请等它结束后再发送。」。
- **证据。** 新增确定性用例 `test/regression/ui-question-scope-and-busy-route.test.ts` 与 `test/conversation-router.test.ts` 的活动回合用例 **10/13 → 13/13**（新用例 0/3 → 3/3）；聚焦命令 `node --check apps/desktop/ui/app.js && node --experimental-strip-types --test test/regression/ui-question-scope-and-busy-route.test.ts test/conversation-router.test.ts test/ui-structure.test.ts test/ui-locale.test.ts` → **79/79 通过**；`npm run typecheck`、`npm run lint:tests`（398 文件 clean）与 `npm run gate` 通过；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-pr-question` → **48/48 检查、41 张截图、40.4 秒、0 runtime error**；非沙盒全量 `npm test` **2779/2779 通过**（`/private/tmp/npm-test-pr-question.log`）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-29--待回答问题留在原任务新请求不再路由进忙碌回合) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-29--待回答问题留在原任务新请求避开忙碌回合)

## 2026-12-29 —— 邮箱连接向导：Provider 预设与本地密钥表

- **主张。** 设置 → 工具 现在包含 **连接邮箱** 向导，支持 Gmail/Google、Outlook/Microsoft、QQ 邮箱、163 邮箱、iCloud 与自定义 SMTP。每个预设通过原生 `openURL` 桥打开服务商登录与授权码页面，预填 SMTP host/port/TLS，把动作声明保存到 `connectors.json`，并把授权码存入 0600 的 `connectors-secrets.json` 密钥表。`/api/connectors/email` 只返回脱敏状态；Runtime 解析 `passwordEnv` 时先看环境变量，再看本地密钥表。
- **证据。** 新增 `test/email-connector-setup.test.ts` **3/3 通过** 与 `test/regression/ui-email-connector.test.ts` **1/1 通过**；`test/companion-config-api.test.ts` **31/31 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **387 文件 clean**；`npm run product:check` **READY**（`.clone-ai/product/readiness-2026-12-29T02-17-11-496Z.json`）；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-email-connector` **48/48 检查、40 张截图、33.6 秒、0 console error**。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--邮箱连接向导使用-provider-预设与本地密钥表) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-29--邮箱连接向导provider-登录链接与本地密钥表)

## 2026-12-29 —— 对话只展示最终回答，不展示工具活动

- **主张。** 对话视图现在只渲染所有者的请求、最终回答（运行中仅显示已运行时间）、必须作答的决定卡，以及最终成果预览。任务更新（`work-*`）、Memory、执行计划、Agent 关注卡、证据、核验结果与本地执行轨迹不再出现在对话；它们继续完整保留在任务记录与 设置 → 审计与轨迹。
- **证据。** 新增 `test/regression/ui-conversation-final-answer-only.test.ts` **0/3 → 3/3 通过**；相关 UI 套件 **82/82 通过**；app.js 与 desktop-browser-check.mjs 的 `node --check` 退出 0；`npm run typecheck` 退出 0；`npm run lint:tests` **382 文件 clean**；`npm run gate` **PASS**（baseline 未变）。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-final-answer-only` → **48/48 检查、40 张截图、35.4 秒、0 console error**（Chrome `159.0.8154.113`）；`conversation-outcome-first` 验证 0 条任务更新行、对话内 0 个活动卡、无过程标签且最终成果卡保留；已检查截图 `/private/tmp/clone-browser-final-answer-only/conversation-outcome-first.png`（64,231 字节）。非沙盒全量 `npm test` **2714/2715 通过**；唯一失败是并发新增的未跟踪 `test/regression/ui-models-tutorial-reflow.test.ts`（英文注释）与本改动无关。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-29--对话只展示最终回答不展示工具活动) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-29--对话只展示最终回答与成果)

## 2026-12-28 —— 隔离浏览器默认采用 hybrid-delta 增量观测

- **主张。** 隔离浏览器现在默认使用 `hybrid-delta`：每个会改变页面的动作保留新截图，并在已有 snapshot 基线时额外返回增量语义快照（变化的文本、控件与新 ref）；不重复整页未变化内容和重复的 transition JSON。3 轮配对 Skydive Pixel A/B 中，准确率／安全保持 **18/18**、幻觉 **0**，墙钟几何均值降为基线 **0.887×**（任务聚类 95% CI [0.831, 0.961]），context token **0.879×**、工具调用 **0.853×**、p95 墙钟 **0.945×**。未缓存输入+输出为 1.028×，本地非模型时间 1.035×，所以收益来自更少的模型轮次与上下文，不是 CPU 或缓存单价收益。
- **证据。** 命令 `node benchmark/skydive-pixel/paired-ab.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --architectures hybrid,hybrid-delta --rounds 3 --seed 20261230 --timeout-ms 180000 --out benchmark/results/computer-use-architecture-ab/paired-hybrid-delta-v3-r3` → **18/18 对 18/18**，36 次完整运行，均值墙钟 20,374.8 → 18,216.6 ms，p50 17,104 → 15,185 ms，p95 36,285 → 34,286 ms，context token 872,213 → 778,291，调用 119 → 103，请求 137 → 121，served 混用重叠 0.937；`paired-ab-analyze.mjs` 判定 `met-wall-time-gate`。确定性测试 `node --experimental-strip-types --test test/isolated-browser-computer-use.test.ts` **10/10 通过**；结果文件 `benchmark/results/computer-use-architecture-ab/paired-hybrid-delta-v3-r3/summary.json`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-28 —— SMTP 邮件动作连接器接入 Runtime

- **主张。** 具体受治理的 SMTP 邮件动作现在可用：`connectors.json` 的 `actions` 配置 `email-action/send`，`createRuntimeAssembly` 构建 `ConnectorActionRegistry`，`/api/connectors` 往返声明，主 Agent 简报列出动作及其所需的 `network:<host>:write` Scope。发送仍需要已批准的 `external_side_effect` 步骤；Kernel 复核 Scope 并记录回执。凭据从 `passwordEnv` 解析，绝不存进配置。
- **证据。** 新增 `test/email-action-connector.test.ts` **6/6 通过**；聚焦连接器／简报／API／提示词套件 **80/80 通过**；`npm run lint:tests` **380 文件 clean**；`npm run typecheck` 退出 0；`npm run gate` PASS；`npm run product:check` **READY**（`.clone-ai/product/readiness-2026-12-28T13-35-37-839Z.json`）；`npm run browser:e2e -- --out /private/tmp/clone-browser-smtp-action-check` **48/48 检查、40 张截图、37.2 秒、0 console error**。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--smtp-邮件是第一个接线的动作连接器) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--smtp-邮件动作连接器接入-runtime-与简报)

## 2026-12-28 —— macOS 常驻存在增加菜单栏状态项与全局快捷键

- **主张。** macOS 原生壳现在保留菜单栏状态项（“显示窗口”／“退出”），并通过 Carbon 注册 Command+Shift+Space 从任意应用唤起常驻窗口，无需辅助功能授权。“显示窗口”复用既有呈现路径；“退出”走 `NSApp.terminate`，因此 launchd 托管的常驻 Daemon 会被断开而不是杀死。快捷键注册是尽力而为，退出时注销。
- **证据。** 带 `-framework Carbon` 的 Swift 编译退出 0；`test/desktop-menu-bar.test.ts` + `test/desktop-global-shortcut.test.ts` + 桌面壳／启动测试 **15/15 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **379 文件 clean**；`npm run gate` PASS；最终 `npm run product:check` **READY**（`.clone-ai/product/readiness-2026-12-28T12-46-45-755Z.json`）；最终 `npm run browser:e2e -- --out /private/tmp/clone-browser-final-beta-check` **48/48 检查、40 张截图、33.1 秒、0 console error**。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--macos-常驻存在使用菜单栏状态项与-carbon-全局快捷键) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--macos-常驻存在增加菜单栏状态项与-carbon-全局快捷键)

## 2026-12-28 —— 受治理动作连接器契约与 Kernel 回执路径

- **主张。** 外部动作现在有独立的受治理契约：只有已批准的 `external_side_effect` 或 `irreversible` 步骤且 Scope 覆盖已配置动作时，Worker 才会拿到生成的 `connector_action` 工具。Kernel 重新核对审批、风险与 Scope，拒绝重复回执，派生稳定 operation id，并记录带持久 locator 的 Kernel 来源回执。日历与第三方集成仍未接线；SMTP 邮件动作在下一则记录中接入。
- **证据。** 新增 `test/connector-actions.test.ts` **9/9 通过**；聚焦连接器／运行时／Worker／不变量套件 **74/74 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **379 文件 clean**；`npm run gate` PASS；最终 `npm run product:check` **READY**；最终浏览器检查 **48/48**。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--受治理动作连接器使用-kernel-拥有的回执路径) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--受治理动作连接器契约与-kernel-回执路径)

## 2026-12-28 —— 评测固定/轮换成员依据既有来源声明

- **主张。** 既有 source/provenance 已区分稳定回归核心与轮换挑战池的套件现在声明 `fixed`/`rotating` 成员；只有挑战／事故用例的层级标为仅轮换，`computer-use-long/manifest.authority.json` 是任务选择器而非 holdout 数据集。`eval:audit` 警告从 **171 降到 165**，**0 error**，**863 用例不变**；未编造 holdout 证明字段，未删除用例。
- **证据。** 改动后 `node --experimental-strip-types scripts/eval-audit.mjs --json` → 165 warnings、0 error；`dataset.fixed_rotating_missing` 32 → 22，`dataset.fixed_rotating_incomplete` 0 → 5，`dataset.holdout_proof_missing` 9 → 8；`npm run eval:audit -- --split-hygiene` → 553 用例、0 error、0 warning；`node --experimental-strip-types --test test/eval-methodology.test.ts test/eval-methodology-holdout.test.ts` **19/19 通过**；`npm run gate` PASS；`npm run typecheck` 退出 0；最终 `npm run product:check` **READY**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--评测固定轮换成员依据既有来源声明) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--评测固定轮换成员依据既有来源声明)

## 2026-12-28 —— 代码块复制改为安静的纯图标控件

- **主张。** 围栏代码块与审计 Markdown 回复把描边 `复制` 药丸换成右上角 28px 无边框纯图标操作。它默认隐藏且不拦截指针，悬停／聚焦才显示（触屏常显）；代码右侧预留 44px 槽位，避免长行滑到控件下面；复制成功后切换为对勾图标与 `已复制` 标签／状态，1.5 秒后恢复复制图标与标签。
- **证据。** 新增 `test/regression/ui-code-copy-affordance.test.ts` **0/3 → 3/3 通过**；聚焦 UI 套件 **95/95 通过**；app.js、audit.js 与 desktop-browser-check.mjs 的 `node --check` 退出 0；`npm run typecheck` 退出 0；`npm run lint:tests` **379 文件 clean**；`npm run gate` **PASS**（baseline 未变）；非沙盒 `npm test` **2704/2704 通过**（48.9 秒）。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-code-copy-final` → **48/48 检查、40 张截图、35.7 秒、0 console error**（Chrome `159.0.8154.113`）；`code-block-copy-icon` 验证悬停显现、44px 槽位、剪贴板值 `echo ready`、对勾图标／状态与 1.5 秒恢复；报告 `/private/tmp/clone-browser-code-copy-final/report.json`；已检查截图 `/private/tmp/clone-browser-code-copy-final/code-copy-hover.png`（58,497 字节）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--代码块复制改为安静的纯图标操作) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--代码块复制改为安静的纯图标操作)

## 2026-12-28 —— 发往模型的请求在离机前本地脱敏

- **主张。** 每个模型请求离开 Clone AI 前，高置信度凭据都会被替换为 `[REDACTED]`：Main Agent 与 Worker 循环消息（system／user／assistant 文本、推理字段、工具调用参数、工具结果），以及标题／记忆／裁判补全、会话路由、自我评审、语音校对和 LLM Planner。本地工具与文件仍使用真实值，JSON 结构保留，`token = getToken()` 或 `apiKey = process.env.OPENAI_API_KEY` 这类普通代码引用也保持不变。Magpie 的 RTK 仍是独立的 token 压缩集成；本层同时保护直连与订阅 Provider 路径。
- **证据。** 新增 `test/model-secret-redaction.test.ts`（**4/4 通过**）覆盖 API key、token、私钥、密码、URL／Cookie 凭据、env 赋值、JSON 字段、代码引用保留、共享 Agent 循环和 `completeWithNativeEndpoint`；`test/conversation-router.test.ts` 新增路由脱敏回归（文件 **11/11**）。聚焦脱敏／循环／路由套件 **108/108 通过**；更广聚焦套件 **179/179 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **375 文件 clean**；`npm run gate` **PASS，baseline 未变**；最终非沙盒全量 `npm test` **2683/2683 通过**（日志 `/private/tmp/npm-test-final-20261228.log`）。无模型 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--发往模型的请求在离机前本地脱敏) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--发往模型的请求在离机前本地脱敏)

## 2026-12-28 —— 对话隐藏工具活动；细节归审计

- **主张。** 对话中的运行中回合现在只显示 `正在执行` 与已运行时间；工具名、调用次数、参数、状态与实时工具时间线均不再进入对话 DOM。设置 → 审计与轨迹 → 主 Agent 回合 仍是工具细节的唯一入口，保留共享的 `ask_owner` 文案与完整工具输入。
- **证据。** `test/regression/ui-live-activity-readable.test.ts` **4/4 通过**，`test/tool-format.test.ts` **16/16 通过**（合计 **20/20**）；`node --check` 检查 `app.js`、`tool-format.js` 与 `desktop-browser-check.mjs` 退出 0；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-live-activity-hidden-2` → **47/47 检查、39 张截图、30.7 秒、0 console error**，Chrome `159.0.8154.113`，其中 `conversation-hides-tool-activity`（18 个实时工具事件渲染 0 条工具行）与 `streaming-live-view-protection`（跨会话切换无工具行）通过；`npm run typecheck` 退出 0、`npm run lint:tests` **375 文件 clean**、`npm run gate` **PASS**、非沙盒全量 `npm test` **2683/2683 通过**。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--对话不展示工具活动工具细节归审计) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--对话运行中状态隐藏全部工具活动细节保留在审计)

## 2026-12-28 —— 评测资产带有显式 bucket、difficulty 与 provenance 元数据

- **主张。** 863 条被审计的评测用例现在都带有显式 `bucket`、`difficulty` 与来源/provenance 元数据，也没有数据集缺少 `name` / `version` / `split` 元数据。`eval:audit` 警告从 **1283 降到 171**；`case.missing_bucket`、`case.missing_difficulty`、`case.missing_provenance` 与 `dataset.missing_metadata` 均为 **0**。剩余 171 条是可见的结构性缺口（近似/精确重复 prompt、固定/轮换声明、分桶平衡建议与 holdout 证明），不是被隐藏的默认值。
- **证据。** 改动前 `node --experimental-strip-types scripts/eval-audit.mjs --json` → 42 文件、39 数据集、863 用例、0 error、1283 warning（462 缺 bucket、462 缺 difficulty、185 缺 provenance、17 个数据集缺元数据）；改动后同一命令 → 171 warning，四条缺失元数据规则均为 0。`node --experimental-strip-types --test test/eval-methodology.test.ts test/eval-methodology-holdout.test.ts` → **18/18 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **371 文件 clean**；`npm run gate` **PASS，baseline 未变**；`npm run eval:audit -- --split-hygiene` → 553 条已知切分用例、0 error、0 warning。结果文件：`/private/tmp/clone-ai-audit-before.json`、`/private/tmp/clone-ai-audit-after-labels.json`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--回填评测资产的-bucketdifficulty-与-provenance-元数据) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--回填评测资产的-bucketdifficulty-与-provenance-元数据)

## 2026-12-28 —— 会话右键菜单对齐 Codex 的分组子菜单结构

- **主张。** 侧栏会话右键菜单现在是 Codex 风格的分组桌面菜单：左侧图标、右侧快捷键提示、分隔线、悬停/点击子菜单、Clone AI 强调色高亮和键盘导航（方向键、Home/End、左右键、字母快捷键）。真实动作包括置顶/取消置顶 `P`、重命名 `R`、复制 `C` → 复制为 Markdown `M` / 复制最后回复 `L` / 复制会话 ID `I`、标记未读/已读 `U`、分叉 `F` → 最新/首个已完成回合 `F`/`S`、从列表隐藏 `A`。复制使用真实会话记录与剪贴板，分叉调用既有已完成回合分叉 API，未读按设备保存并显示强调色圆点，明确打开对话时清除。缺少真实 Clone AI 支撑的 Codex 项（移至项目、新窗口打开、永久删除、假深度链接）保持省略。
- **证据。** `test/regression/session-title-and-menu.test.ts` 从 7 条扩到 10 条：改动前在沙盒中针对平面菜单 **3/10 通过**（5 条新 UI 用例失败，2 条回环用例被 EPERM 阻挡），改动后无沙盒 **10/10 通过**。聚焦相关套件 **229/229 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **371 文件 clean**；`npm run gate` **PASS，baseline 未变**。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-codex-menu-final` → **46/46 检查、39 张截图、30.4 秒、0 console error**；扩展后的 `session-title-actions` 验证图标/快捷键/分隔线、方向键子菜单焦点、复制/分叉子菜单、真实 Markdown/最后回复剪贴板内容、未读持久化与清除、`P` 快捷键置顶、Escape 子菜单/菜单关闭顺序，以及子菜单无障碍审计干净；已检查截图 `/private/tmp/clone-browser-codex-menu-final/session-title-actions.png`。非沙盒全量 `npm test` **2669/2672 通过**，仍是同样 3 个无关既有失败（`product-deliverables` 注释与两条 Voice Swift 断言），日志 `/private/tmp/npm-test-codex-menu-final.log`。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--会话右键菜单采用-codex-的信息架构) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--会话右键菜单升级为-codex-风格分组子菜单)

## 2026-12-28 —— 对话标题就地编辑，会话行右键支持重命名/置顶/隐藏

- **主张。** 点击顶栏对话标题会打开就地编辑器；Enter 或失焦通过 `PATCH /api/sessions/:id` 持久化所有者手动标题，Escape 取消。手动标题最多接受 80 个码点，以 `source: "manual"` 存储，不能被十字 AI 自动标题刷新覆盖，包括已在途的并发写入。右键侧栏对话行（或按 Shift+F10／菜单键）会打开限制在视口内、可键盘导航的菜单，提供重命名、置顶/取消置顶和从列表隐藏；置顶对话显示在 今天/更早 之前的明确 `已置顶` 分组，并在 40 条根会话上限内保留，但不会恢复旧的自动主对话固定行。
- **证据。** 新增 `test/regression/session-title-and-menu.test.ts` **模块加载时 0/1 → 7/7 通过**；聚焦相关套件 **226/226 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **370 文件 clean**；`npm run gate` **PASS，baseline 未变**。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-session-title-actions-final` → **46/46 检查、39 张截图、34.3 秒、0 console error**，新增 `session-title-actions` 确认顶栏编辑持久化、右键菜单标签 `[重命名 / 置顶 / 从列表隐藏]` → `[重命名 / 取消置顶 / 从列表隐藏]`、置顶/取消置顶持久化、Escape 恢复焦点，以及展开菜单时无障碍审计干净；已检查截图 `/private/tmp/clone-browser-session-title-actions-final/session-title-actions.png`。非沙盒全量 `npm test` **2665/2668 通过**，3 个无关既有失败（`product-deliverables` 注释与两条 Voice Swift 断言），日志 `/private/tmp/npm-test-session-title-final.log`。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--对话标题就地编辑会话行提供重命名置顶隐藏右键菜单) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--对话标题就地编辑与会话右键重命名置顶隐藏菜单)

## 2026-12-28 —— 工作台只留起点，成功结果在对话内直接显示效果

- **主张。** 工作台弹窗现在只保留六个任务起点：移除「成果」与「运行状态」页签、搜索／筛选／成果列表、运行状态面板和侧栏成果计数，打开即展示起点卡。回合成功后，对话本地直接渲染每个面向用户成果的真实效果——图片用 `<img>`、视频用原生 `<video controls>`、HTML 用不透明同源 `sandbox="allow-scripts"` iframe、Markdown 走转义 `richText`、文本／数据用有界 `<pre>`、二进制显示 Finder 兜底——全部复用现有认证有界预览 API，超过 8 MB 的视频按需加载；对话不显示文件路径。
- **证据。** 新增 `test/regression/ui-workbench-starters-inline-outcomes.test.ts`：改动前 **0/4 通过、4 失败**，改动后 **4/4 通过**；聚焦相关套件 **42/42 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **370 文件 clean**；`npm run gate` **PASS，baseline 未变**；`node --check` 检查 `app.js` 与 `scripts/desktop-browser-check.mjs` 退出 0。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-workbench-inline`：**45/45 检查、38 张截图、30.5 秒、0 console error**，Chrome `159.0.8154.113`；`workbench-polish` 确认 **3 张夹具起点、0 页签／面板**与暗色阻塞起点对比度；`conversation-outcomes` 确认 **2 个内联结果（video + page，代码已过滤）**、原生视频 data URL、420 px 沙箱 iframe、`workbenchOpen=false`。非沙箱全量 `npm test` **2664/2668 通过**，4 个无关既有失败，日志 `/private/tmp/npm-test-workbench-inline-unsandboxed.log`。已检查截图 `/private/tmp/clone-browser-workbench-inline/workbench-starters-dark.png` 与 `/private/tmp/clone-browser-workbench-inline/conversation-outcomes.png`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--工作台只保留起点成功结果直接在对话里呈现效果) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--工作台只留起点成功结果在对话内直接显示效果)

## 2026-12-28 —— 设置页标题去重并保持简洁层次

- **主张。** 三个设置页保留完整而安静的 eyebrow/标题/一行说明节奏，同时消除字面重复：Agent 用 eyebrow `运行时` 配 `Agent 与网关` 和一行连接说明；模型页用 eyebrow `订阅 · API · 本机` 配 `模型接入`，不再复述左侧选中页签；权限页只有一行简洁导语，删除方框 `authority-defaults-note` 长段和逐域重复提示，两张边界卡也各自只保留不同事实。
- **证据。** 新回归 `test/regression/ui-settings-copy-hierarchy.test.ts`：改动前 **0/4 通过**，改动后 **4/4 通过**；聚焦 UI 套件 **54/54**；`npm run lint:tests` **370 文件 clean**、`npm run gate` **PASS，baseline 未变**；typecheck 在并发 `session-title-and-menu.test.ts` 漂移前曾通过，最终只报该无关测试的两条 `TS7053`。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-copy-hierarchy-2` → **45/45 检查、38 张截图、42.7 秒、0 console error**，`settings-sections` 确认短导语、无方框默认值说明、无逐行提示和 `所有域均为 Auto`，并目视检查 `settings-safety.png`。全量 `npm test` **2662/2668**，6 个共享脏工作区的无关失败记入优化日志。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--设置页标题去重并收束说明文案) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--设置页标题去重并保持简洁层次)

## 2026-12-28 —— 整个界面不可选中，对话消息提供复制按钮

- **主张。** 桌面窗口的外壳与内容不再允许拖拽文本选择；只有 `input`、`textarea` 与可编辑字段解析为 `user-select: text`。对话文字的复制改为明确的逐消息 `复制` 按钮，覆盖用户请求、助手回复（含持久化历史、错误/取消与实时流式卡片）、任务更新和旧版消息卡片；复制读取原始文本，因此 Markdown 与换行得以保留，并短暂显示 `已复制`。
- **证据。** 新契约 `test/regression/ui-chrome-selection.test.ts` **1/1 通过**（全局 `user-select:none`、可编辑字段例外、复制按钮接线）。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-copy-chrome-final`：**45/45 检查、38 张截图、31.7 秒、0 console error**，Chrome `159.0.8154.113`；`chrome-selection-locked` 验证侧栏/顶栏/对话/设置的计算样式、在设置与侧栏的真实指针拖拽不产生选区、`#query` 保持 `text`；`conversation-copy-buttons` 验证请求/回复复制写入去除附件清单的原始请求与原始 Markdown 回复；`streaming-live-view-protection` 验证实时回复复制按钮复制当前流式文本。`npm run lint:tests` 370 文件 clean；改动脚本 `node --check` 退出 0；`npm run gate` PASS，baseline 未变。`npm run typecheck` 被并发中的无关 `session-title-and-menu.test.ts` 漂移阻挡，触碰文件没有类型错误。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--应用外壳不可选中对话消息提供复制按钮) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--整个界面不可选中对话消息增加复制按钮)

## 2026-12-28 —— 首回合运行期间并行生成标题，审计把 native 显示为中文

- **主张。** 当对话有 `started` 首回合且尚未存标题时，现在会由 3 秒一次的 Dashboard 轮询启动现有轻量无工具标题补全，与 Main Agent 回合并行，而不是等回合结束；标题提示词概括用户任务，并明确不要把 URL／路径／长编号直接当标题。审计界面在对比表、筛选、运行与时间线标签及评估队列中把 `native` 显示为「内置 Agent」，原始 id 与导出仍为 `native`。
- **证据。** `test/conversation-title.test.ts` + `test/regression/ui-audit-provider-and-failures.test.ts`：改动前 **9/12 通过、3 失败**（运行中回合被排除，运行时没有写入标题，总览显示 `native`），改动后 **12/12 通过**。更广标题/审计/伴生套件 **61/61 通过**；相邻审计/历史/路由套件 **25/25 通过**；`node --check apps/desktop/ui/audit.js` 退出 0；`npm run typecheck` 退出 0；`npm run lint:tests` **369 文件 clean**；`npm run gate` **PASS，baseline 未变**；完整非沙箱 `npm test` **2654/2661 通过**，7 个无关既有失败（双语文档注释、pytest 超时、autonomy/authority UI、脏工作区对话渲染、两条 Swift 语音测试），日志 `/private/tmp/npm-test-title-parallel.log`。无真实 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--首回合运行期间并行生成标题审计把内置-agent-显示为中文) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--首回合运行期间并行生成标题并把审计内置-agent-显示为中文)

## 2026-12-28 —— 电脑操作默认开启，顶栏不再有开关

- **主张。** 桌面顶栏不再显示“电脑操作”药丸，界面中也不再有开关接线。电脑操作是 Agent 的主要能力，直接就是开启的：`mcp.json` 中存在隔离的 `computer-use` 服务器时，`ensureComputerUseEnabled` 会在伴生 Daemon 启动时写入 `enabled: true`（包括此前留下的 `enabled: false`）；缺失、重复或非隔离条目绝不被改动，其他服务器保持各自标志。活动 HUD、停止按钮与 设置 → 工具与技能 的通用列表保留。
- **证据。** 新增 `test/regression/ui-computer-use-default-on.test.ts`：改动后 **4/4 通过**（顶栏与 CSS、JS、文案均无开关；默认开启单测；缺失与旧条目拒绝；Daemon 启动后经 `/api/tools` 验证）；改动前的源码存在药丸与开关函数且没有 `ensureComputerUseEnabled`，同样断言会失败。`test/computer-use.test.ts` **10/10**（1 项既有跳过），HUD 套件无沙盒 **4/4**，`npx tsc --noEmit` 退出 0，`npm run lint:tests` **367 文件 clean**，`npm run gate` **PASS，baseline 未变**。真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-computer-default-on`：新增的 `computer-use-default-on` 检查通过（顶栏无开关、HUD 隐藏、fixture `mcp.json` 从 `enabled: false` 变为 `true`、`/api/tools` 报告 enabled 且 `isolation: "isolated"`）；整体报告另有 4 项来自并行编辑工作区的无关失败。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--电脑操作默认开启移除顶栏开关) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--电脑操作默认开启移除顶栏开关)

## 2026-12-28 —— 审计总览隐藏已退役 Provider，并用中文显示失败类别

- **主张。** 设置 → 审计与轨迹 → 各 Agent 工具对比 与运行列表的 Provider 筛选只纳入运行时当前注册的 Provider ID（来自 `GET /api/audit` 的 `activeProviders`），因此已退役的 `claude-code`、`codex-cli` 接入不再与原生 Worker 并列展示，历史 Journal 记录与导出保持完整。总览、运行列表、运行详情与执行时间线中的失败类别以中文显示（如「未生成产物」「超出预算」），未知自定义类别回退原键名。
- **证据。** 新增 `test/regression/ui-audit-provider-and-failures.test.ts`：改动前 **0/4 通过**，改动后 **4/4 通过**（渲染总览隐藏退役 Provider；全部已知类别映射为中文且未知键保留；运行筛选只列当前 Provider；`/api/audit` 返回 `activeProviders: ["native"]`）。`node --check apps/desktop/ui/audit.js` 退出 0；`npm run typecheck` 退出 0；`npm run lint:tests` **368 文件 clean**；`npm run gate` **PASS，baseline 未变**；聚焦审计/UI/伴生套件 **134/136**（两项为工作区既有 `app.js` 失败）；完整非沙箱 `npm test` **2639/2657**，18 个失败均与本改动无关（1 条时序抖动单跑通过；其余为既有 `app.js` 重复符号/workbench/outcome/语音/双语文档失败），日志 `/private/tmp/npm-test-audit-providers.log`。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--审计只对比当前-provider并用中文显示失败类别) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--审计总览隐藏已退役-provider-并用中文显示失败类别)

## 2026-12-28 —— 模型与账号页头只显示短模型名

- **主张。** 「模型与账号」页面不再渲染长说明段落和重复的「平台」说明；「当前模型」卡片只显示标签与短模型名（运行中的 Magpie 目录有显示名时用显示名，否则取模型 ID 最后一段），完整 ID 保留在悬停提示里，并去掉可见的 `Codex · magpie` 来源行与固定的 190 px 最小宽度。
- **证据。** 新增 `test/regression/ui-models-header-compact.test.ts`：改动前 **0/2 通过**，改动后 **2/2 通过**；聚焦模型/UI 套件 **106/106 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **365 文件 clean**；`npm run gate` PASS；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-models-header` → **43/43 检查、40 张截图、30.3 秒、0 console error**，`models-page` 验证无长说明/来源行、Claude 导入显示 `claude-fable-5-1`、网关应用显示模型显示名；完整 `npm test` **2642/2645**，3 个既有无关失败。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--模型与账号页头保持安静只显示短模型名去掉长说明) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--模型与账号页头只显示短模型名)

## 2026-12-28 —— 流式回答期间桌面各面持续刷新，但不替换实时卡片

- **主张。** 新请求在回答过程中就会出现在左侧侧栏；实时回复、工具时间线、停止按钮与 `ask_owner` 问题卡在侧栏刷新和切换会话后仍保持挂载；定时、设置、记忆、上下文、机会、移动端状态与决策坞也不再在整段回答期间冻结。准备阶段发出的补充会进入队列而不是被拒绝；恢复隐藏对话不会复活此前单独隐藏的任务；侧栏/顶部标题、运行状态、损坏台账时间戳与等待行保留在服务端保持一致。
- **证据。** 新增 `test/regression/ui-sidebar-streaming-refresh.test.ts` **11/11 通过**（覆盖侧栏与非对话面板刷新、不替换实时卡片的决策坞更新、任务/纯欢迎页流归属、路由/附件守卫、epoch/stale 刷新保护、尾随全量刷新、queued-input 处理、实时节点身份恢复）；`test/regression/active-turn-input-early-registration.test.ts` 与队列套件 **11/11 通过**；服务端聚焦套件 **125/125**、相邻套件 **28/28**；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-ai-browser-check-fix-final2` → **42/42 检查、40 张截图、29.6 秒、0 console error**（`streaming-live-view-protection` 与 `composer-running-followup` 通过）；`npm run typecheck`、`npm run lint:tests`（363 文件）、`npm run gate` 通过；完整 `npm test` **2637/2640 通过**，3 个既有无关失败不变（`test/product-deliverables.test.ts` 英文注释、`test/voice-input.test.ts` 两条 Swift 正则），日志 `/private/tmp/npm-test-streaming-fix.log`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--流式回答期间桌面各面持续刷新但不替换实时卡片) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--流式回答期间桌面各面持续刷新但不替换实时卡片)

## 2026-12-28 —— 取消只显示暂停继续，完成后的交付细节只留审计

- **主张。** 被取消的回合现在只显示一句平静的“已暂停，想继续直接说继续”，不再出现错误卡、原始错误、工程化下一步或 Worker 术语。全部完成的内部工作单不再在对话里显示 `Agent 协作`、`完成本地交付`、`已提交可验证证据`、原始摘要或证据；所有者看到最终回复、可点击的最终成果，以及确实需要处理的失败、复核或明确聚焦的审计行。审计仍保留原始错误与完整工作细节。取消后直接说“继续”会复用同一对话，且被打断的请求仍保留在模型上下文里。
- **证据。** 新增 `test/regression/ui-outcome-first.test.ts`：旧代码 **0/3 通过（3 失败）**，改动后 **3/3 通过**；结果/取消/历史/路由聚焦套件 **104/104 通过**；沙箱外伴生服务回环套件 **36/36 通过**；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-outcome-first-4` → **42/42 检查、40 张截图、29.1 秒、0 console error**（`conversation-outcome-first` 与 `cancelled-first-send-continues`）；`npm run lint:tests` **363 文件 clean**；`npm run gate` **PASS，baseline 未变**；`npm run typecheck` **退出 0**；全量 `npm test` **2637/2640 通过**，3 个无关既有失败（`test/product-deliverables.test.ts` 英文注释、`test/voice-input.test.ts` 两条 Swift 正则），日志 `/private/tmp/npm-test-outcome-first.log`。截图 `/private/tmp/clone-browser-outcome-first-4/conversation-outcome-first.png` 显示暂停提示与最终成果卡，无错误或 Worker 区块。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--取消是暂停完成的协作细节留在审计里) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--取消只显示暂停继续完成后的交付细节只留审计)

## 2026-12-28 —— 隔离浏览器返回与模型无关的指针落点反馈

- **主张。** 隔离浏览器的指针动作现在返回结构化 `pointer` 反馈（动作类型、视口坐标与真实 DOM 命中目标）以及带红色落点准星的截图。页面 DOM 不会被修改，`wait_for` 仍对原始帧哈希，`act` 提供每个动作的指针反馈并标记最后一个指针落点。这借鉴了 MiniSkydive 的落点视觉反馈，同时不需要模型/厂商专用提示词或宿主权限。
- **证据。** `node --experimental-strip-types --test test/isolated-browser-computer-use.test.ts test/computer-use.test.ts`：改动前 **12/14 通过、2 失败**，改动后 **14/14 通过**；`test/png-overlay.test.ts` **1/1 通过**；更广 computer-use 套件 **56/56 通过**；`npm run lint:tests` **361 文件 clean**；`npm run gate` **PASS，baseline 未变**；全量 `npm test` **2613/2616**，三个无关既有失败；本机 `~/.clone` MCP initialize 报告服务 `1.2.0` 并保留 7 个来源/10 个工具。简单本地 1280×800 `click` 调用实测 72 ms，带标记 PNG 22,325 字节、原始 PNG 5,871 字节。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--隔离浏览器返回与模型无关的指针落点反馈) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--隔离浏览器返回与模型无关的指针落点反馈)

## 2026-12-28 —— 在 Magpie 网关点「设为当前」后高亮移到网关来源行

- **主张。** 在 设置 → 模型与账号 → 已连接的来源 里点 `Magpie 网关` 行的「设为当前」后，「当前」高亮移到该行并真正写入默认模型：`POST /api/gateways/magpie/apply` 把一个 `magpie` Profile 持久化到 `modelProfiles` 首位（不存在时按网关目录新建），使下一回合的路由（`readPersistedMainAgentRoute`）使用所选网关模型，而不是第一个已导入 Profile 的模型；页面从第一个可承担 main 的 Profile 推导「当前」，且只显示一个 Magpie 来源行。
- **证据。** 新增 `test/regression/magpie-gateway-current-source.test.ts`：改动前 **0/2 通过**（应用网关模型后 `modelProfiles` 仍是 `["codex"]`；页面没有活动 Profile 推导与网关当前状态），改动后 **2/2 通过**；模型/UI 聚焦套件 **135/135 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **359 文件 clean**；`npm run gate` PASS；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-magpie-source` → **39/39 检查、0 console error**，网关选择行成为高亮当前来源。全量 `npm test` **2608/2611**，3 个既有无关失败。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--在-magpie-网关里点设为当前后高亮移动到网关来源行) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--在-magpie-网关点设为当前后高亮移到网关来源行)

## 2026-12-28 —— AI 生成的对话标题最多十个字

- **主张。** 所有模型生成的对话标题现在最多 10 个字：生成提示词要求 ≤10，`cleanConversationTitle` 按 10 个码点裁剪，`conversation-titles.json` 的读写也应用同一上限，使已存的过长模型标题立即缩短显示。切断 ASCII 单词时，只有回退到空白/标点后仍至少剩 5 个字才优先在边界收尾；不增加模型调用或用户侧生成等待。
- **证据。** `node --experimental-strip-types --test test/conversation-title.test.ts`：旧代码 **1/6 通过（5 失败）**，改动后 **6/6 通过**。更广对话/侧栏套件 **61/61 通过**。对真实 10 条已存标题的只读探针返回长度 **10,10,10,10,10,10,10,10,10,10，最大 10**（原来为 12–28）。`npm run typecheck` 退出 0；`npm run lint:tests` **358 文件 clean**；`npm run gate` **PASS，baseline 未变**；全量 `npm test` **2608/2611**，三个无关既有失败（双语文档注释与两条语音 Swift 正则）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--ai-生成的对话标题最多十个字) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--ai-生成的对话标题最多十个字)

## 2026-12-28 —— Agent 设置去掉重复的「模型与账号」入口

- **主张。** 设置 → Agent 不再渲染右侧「模型与账号 / 打开模型与账号」卡片，也不再在页头描述里提及模型页；左侧设置导航的「模型与账号」页签成为唯一入口，Agent 页保留网关卡、Worker 状态与操作。已废弃的 `.agent-models-link` 样式与 `data-open-models-settings` 点击/焦点接线一并删除。
- **证据。** 新增契约用例 `test/regression/ui-voice-and-shell.test.ts` → **6/6 通过**（旧代码 **5/6**，新去重用例失败）；UI 聚焦套件 **87/87 通过**；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-agent-dedup` → **39/39 检查、39 张截图、26.6 秒、0 console error**，`settings-agent-layout` 断言 `#settings-tab-models` 存在且 Agent 面板没有重复的模型卡片/文案；`npm run typecheck`、`npm run lint:tests`（358 文件）、`npm run gate` 通过；截图 `/private/tmp/clone-browser-agent-dedup/settings-agent-1440.png`。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--agent-设置不再重复模型与账号入口) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--agent-设置去掉重复的模型与账号入口)

## 2026-12-28 —— 隔离浏览器在自己的工作区内等待画面变化与稳定

- **主张。** 一次性无头浏览器新增只读 `wait_for` 工具与 `act` 动作，支持 `changed`、`stable`、`settled` 视口条件。延迟界面的动作可以在同一批次里本地等待后点击晚出现的控件；超时是带新截图的错误，会阻止后续批次动作，取消能中断正在等待的调用。它只用隔离浏览器自己的 PNG 指纹，不增加宿主截屏、输入、辅助功能、ScreenCaptureKit 或共享桌面模式。
- **证据。** `node --experimental-strip-types --test test/isolated-browser-computer-use.test.ts test/computer-use.test.ts`：旧后端 **8/13 通过、5 失败**（延迟界面与动画批次拒绝 `wait_for`，声明/指引/tools-list 缺少它）；改动后 **13/13 通过**。更广 computer-use 套件 **54/54 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` **358 文件 clean**；`npm run gate` **PASS，baseline 未变**；全量 `npm test` **2603/2606**，三个无关既有失败（双语文档注释与两条语音 Swift 断言）。真实无头 Chrome 回环夹具；无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--隔离浏览器在本工作区内等待画面变化与稳定) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--隔离浏览器先等待可见变化与画面稳定再执行下一步)

## 2026-12-28 —— 高置信且真正有用的记忆无需点击即可提交

- **主张。** 新提炼的记忆候选中，高置信、已决定、有类型、非机密、无 PII 且引用真实证据的候选会经 Journal 化的 `MemoryGovernance` 路径自动提升，并记录 `decidedBy: "auto"` 与 `reason: "high_confidence"`（完全重复的候选以 `duplicate_existing_memory` 自动拒绝）；低/中置信、未决、secret、含 PII、无类型与非法候选仍留在审核列表。维护循环与内联 Run 提炼都会运行自动提升，因此有用记忆不再等待 API 点击，也不依赖观察来源。
- **证据。** 新增 `test/memory-auto-confirm.test.ts` 并更新 `test/authority.test.ts`：改动前 **17/21 通过、4 失败**（缺少导出；旧默认权限期望），改动后 **22/22 通过**；记忆套件 **47/47 通过**；伴生集成（非沙箱回环）**60/60 通过**，启动测试确认高置信候选无需 API 点击即成为活跃记忆；`npm run gate` PASS（34 个策略用例，一致率 100%）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--自动确认高置信已决定非机密的记忆候选) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--自动确认高置信且真正有用的记忆候选)

## 2026-12-28 —— 权限默认 Auto，高危确认后继续，设置控件统一清理

- **主张。** files、shell 与 network 默认 Auto（`act_auto`）：带 Scope 的本地工作与工作区限定的无 Scope 可逆写入无需所有者预设策略即可运行；外部/不可逆操作停在 `approval_required`，所有者批准该步骤后继续；受保护位置与 `.git`/`.rsi` 写入仍拒绝。`完全允许` 保留为显式可选项。设置页不再显示权限判定历史与观察来源区，所有非输入区药丸的 `<select>` 在亮/暗/跟随系统主题下统一使用自定义箭头外观。
- **证据。** 权限/记忆聚焦 `test/memory-auto-confirm.test.ts test/authority.test.ts` **22/22 通过**（此前 **17/21**）；权限/工作流/验证套件 **116/116 通过**；UI/设置套件 **103/103 通过**；`npm run gate` **34 个策略用例，一致率 100%，PASS**（基线已更新）；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-settings-cleanup` → **39/39 检查、39 张截图、25.3 秒、0 console error**，`settings-secondary-layout` 验证自定义选择框外观/留白/箭头与观察来源移除；`failure-reason.test.ts` **6/6 通过**；`npm run lint:tests` **356 文件 clean**；全量 `npm test` **2586/2589 通过**（3 个既有无关失败：`test/product-deliverables.test.ts` 英文注释、`test/voice-input.test.ts` 两个 Swift 断言）；`npm run typecheck` 仍有既有无关错误 `src/workers/google-genai-client.ts(236,34)`。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--权限默认改回-auto高危确认后继续设置选择框统一美化) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--权限默认回到-auto工作区本地写入与高危确认设置选择框统一美化)

## 2026-12-28 —— 拆掉所有工作上限；只留上下文自动压缩与单工具重复守卫

- **主张。** Main Agent 回合没有默认轮次、工具调用或墙钟上限；无人值守自治不再有任何预算（无 token、美元费用或动作次数上限，无预警、无自动熔断/自动关闭、不拦截 Worker 模型调用），隐藏面板不再显示预算进度条与输入框；Worker 不再在读满 24 次写入前读取后拒绝读取。唯一保留的自动停止只有 token 感知的上下文自动压缩与单工具重复守卫：同一个工具调用（工具名 + 规范化参数；失败按 工具名 + 失败文本）重复第 3 次提醒第 5 次停止，压缩时归零，结果文本与截图哈希不参与身份。
- **证据。** 新契约测试在 HEAD 快照上失败、改后通过：`node --experimental-strip-types --test test/autonomy-no-budget.test.ts test/agent-loop.test.ts test/main-agent-budgets-and-approval.test.ts test/regression/pre-first-write-read-budget.test.ts` → 改前 **72/77**（5 失败），改后 **77/77**；回环自治/UI 批 **17/17**；`node --experimental-strip-types benchmark/incident-replay/run.ts` → **6/6，0 次 guard breach**（旧快照配新清单 4/6）；`npm run typecheck` 退出码 0；`npm run lint:tests` 356 文件 clean；`npm run gate` PASS 且 baseline 未变；全量 `npm test` **2585/2589**（4 个无关并行失败）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--拆掉所有上限只留上下文自动压缩与单工具重复守卫) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--拆掉全部剩余上限只留自动压缩与单工具重复守卫)

## 2026-12-28 —— 工作台改为结果优先：成果在前、文本文件可读、不再有 diff 界面

- **主张。** 工作台抽屉只保留 `文件`、`轨迹`、`命令` 三个页签；所有 diff 面板、`本次运行的改动` 卡片、撤销/重做/驳回控件与原始提示词回显都已移除。运行详情首先显示 `最终效果`：每条记录到的成果是一行链接，包含文件名、路径、复制链接 与直接动作（视频 → 播放视频、HTML 网页 → 本地预览、图片 → 查看图片、文档/数据 → 查看文本、代码 → 本地打开），并提供 `打开本地工作区` 便于本地调试；原始轨迹步骤收进默认折叠的 `执行过程`，只保留计划/证据/执行等事件并把详情截为 160 字符。文件查看器显示文件名 + 相对路径 + 复制路径并让长代码行换行；`/api/mentions/snapshot` 可以打开 `.gitignore`、`Dockerfile` 与无扩展名脚本等普通小型文本文件，同时仍拒绝二进制数据。
- **证据。** `node --experimental-strip-types --test --test-name-pattern='mention snapshots' test/companion-control-plane.test.ts` → **1/1 通过**；`node --experimental-strip-types --test test/ui-interaction-contract.test.ts test/regression/ui-workbench-outcome.test.ts test/regression/ui-context-popover.test.ts` → **30/30 通过**；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-workbench` → **39/39 检查、39 张截图、24.7 秒、0 console error**（`workbench`：`.gitignore` 以文本打开，`deploy-long.sh` 以 `white-space: pre-wrap`、`overflow-wrap: anywhere`、`scrollWidth <= clientWidth` 换行且路径换行，`product-demo.mp4` / `weekly.html` / `MentionPicker.ts` 三条成果行，折叠过程 4 步，无 diff/提示词回显；截图 `/private/tmp/clone-browser-workbench/desktop-workbench-file.png`、`desktop-workbench-trace-outcome.png`）；`npm run typecheck`、`npm run lint:tests`（356 文件）与 `npm run gate` 通过。全量 `npm test` 2583/2589，6 个失败为既有无关问题。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--工作台改为结果优先去掉-diff-面板修好文件查看器用链接与本地预览代替补丁) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--工作台改为结果优先去掉-diff-面板修复文件查看器并折叠执行过程)

## 2026-12-28 —— Computer Use 只在隔离工作区获得准入

- **主张。** Agent 的 computer-use 会话不再能与用户的真实桌面交互。缺少 `"isolation": "isolated"` 的 `computer-use` MCP 条目会带配置错误被禁用，主 Agent 与 Worker 都看不到它；安装器只生成一次性无头 Chrome 工作区（临时 profile、允许来源、像素工具、禁用剪贴板快捷键）或通过 SSH 连接远程 macOS guest 并在其中带 `--isolated-guest` 启动 Swift 助手。直接启动缺少该参数的 Swift 助手会报错退出。
- **证据。** 聚焦套件 `node --experimental-strip-types --test test/computer-use.test.ts test/isolated-browser-computer-use.test.ts test/mcp.test.ts test/computer-use-hud.test.ts test/desktop-hud-stop.test.ts test/main-agent-computer-use.test.ts test/main-agent-prompt-briefing.test.ts test/desktop-shell.test.ts test/ui-locale.test.ts` → **52/52 通过**（真实无头 Chrome 回环夹具、stdio MCP 握手、独立 profile/进程、点击/输入/滚动/导航/批量动作、来源与剪贴板拒绝、profile 清理、安装复制与加载回环、旧配置拒绝、Swift 参数守卫与自检）。`npm run lint:tests` → 356 个文件 clean，`npm run gate` → PASS（baseline 未变），全量 `npm test` 2584/2589，5 个既有无关失败（authority、双语注释、两个既有未引用模块、voice-input）；`npm run typecheck` 在 computer-use 相关片段无错误，仅剩并发的无关订阅/Google GenAI 错误。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--computer-use-只在隔离工作区运行) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--computer-use-只在隔离工作区运行)

## 2026-12-28 —— 官方订阅账号通过原生协议适配器运行

- **主张。** 官方 OAuth 登录（Codex/ChatGPT、Claude、Gemini、Kimi）现在可导入为订阅 Profile，保存提供方 id（`oauth`）而不是复制 token；Main Agent 与 Worker 会说各提供方的协议（ChatGPT Responses、带 `oauth-2025-04-20` 的 Anthropic Messages、Gemini Cloud Code Assist、Kimi 的 OpenAI 兼容 OAuth 端点），调用时读取官方 CLI 凭据，过期时刷新并把轮换后的 token 写回，401 后重试一次。订阅导入在提供方有模型列表时自动发现，否则退回小默认列表；检测到官方 OAuth 凭据时「订阅登录」列提供「导入订阅账号」。
- **证据。** `node --experimental-strip-types --test test/oauth-credentials.test.ts test/subscription-clients.test.ts test/model-accounts.test.ts test/model-providers.test.ts test/regression/ui-voice-and-shell.test.ts` → **42/42 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` 358 文件 clean；`npm run gate` PASS；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-check-models8` → **39/39 检查、0 console error**（`models-page` 把 Gemini OAuth 夹具导入为订阅 Profile：`oauth: "gemini"`、`baseUrl: https://cloudcode-pa.googleapis.com`、模型 `gemini-2.5-pro`、不复制密钥，随后把 Claude 本机 API 配置导入为当前模型；截图 `/private/tmp/clone-browser-check-models8/settings-models-page.png`）。无 Provider 调用（仅 fake fetch 夹具）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--官方订阅账号通过原生协议适配器运行responsesanthropic-messagesgoogle-genaikimi-oauth) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--官方订阅账号通过原生协议适配器运行responsesanthropic-messagesgoogle-genaikimi-oauth)

## 2026-12-28 —— 订阅登录跳转官方登录页，本机 API 配置移入 API 导入

- **主张。** 每个平台行的「订阅登录」列现在提供「打开官方登录」按钮，打开该平台官方登录页（ChatGPT、Claude、Gemini、Kimi、智谱）并提供可复制的官方 CLI 登录命令；只有存在官方 OAuth 凭据库时才显示“已登录官方账号”。API Key 与自定义端点配置（例如指向 Magpie 的 Codex `config.toml` 与 Claude `settings.json`）不再被标为订阅登录，而是出现在「API 导入」列，显示“本机配置：…”并提供「导入本机配置」把它导入为 OpenAI 兼容 Profile。
- **证据。** `node --experimental-strip-types --test test/model-accounts.test.ts` → **15/15 通过**（含各平台官方 OAuth 凭据库与官方登录 URL 的新测试）；聚焦套件 `test/model-accounts.test.ts test/model-providers.test.ts test/regression/ui-voice-and-shell.test.ts test/ui-locale.test.ts` → **33/33 通过**；`npm run typecheck` 退出 0；`npm run lint:tests` 354 文件 clean；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-check-models5` → **39/39 检查、37 张截图、0 console error**（`models-page`：五个官方登录按钮打开 `chatgpt.com/auth/login` 与 `claude.ai/login`，Codex/Claude 的 API 配置显示未登录官方账号且 API 列显示“本机配置：magpie”，Gemini OAuth 夹具显示已登录官方账号，Claude 本机 API 配置导入后成为当前模型；截图 `/private/tmp/clone-browser-check-models5/settings-models-page.png`）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--订阅登录跳转官方登录页本机-api代理配置归入-api-导入不再算订阅登录) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--订阅登录跳转官方登录页本机-api-配置移入-api-导入)

## 2026-12-28 —— 顶层页面侧栏保持可点击，新请求增加强调色

- **主张。** 工作台、定时与设置现在是占据工作区的顶层页面：浮层只把被覆盖的工作区、开发者工作台栏与对话“跳到对话”链接设为 inert，侧栏的新请求、定时、工作台与最近会话行在所有页面都可点击。点击侧栏目标会先关闭当前页面再导航，Tab 在侧栏、拖柄与当前页面间循环且不会进入 inert 工作区。`#new-session` 在亮暗主题下都有基于 token 的强调色背景、描边、文字与图标。
- **证据。** `test/regression/ui-persistent-sidebar.test.ts` **0/4 → 5/5**；12 文件 UI/基准套件 **137/137 通过**；真实 Chrome `npm run browser:e2e -- --out /private/tmp/clone-browser-check-sidebar` → **39/39 检查、37 张截图、24.4s、0 console error**（`persistent-sidebar`、`settings-sidebar-access`、`overlay-layers`；亮色 `rgb(227,237,248)` 对比度 6.30:1、暗色 `rgb(44,58,77)` 5.16:1；`/private/tmp/clone-browser-check-sidebar/persistent-sidebar-workbench.png`）。更新后的 desktop-ui 案例 `workbench-modal-focus-trap` 在真实 Chrome 通过（workspaceInertWhileOpen=true、sidebarInteractiveWhileOpen=true、Tab 24/24 移动、Shift+Tab 16/16 移动、0 次焦点逃逸）。`npm run typecheck`、`npm run lint:tests`（353 文件）与 `npm run gate` 通过；全量 `npm test` 2574/2577（3 个既有无关失败）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--顶层页面保留侧栏可点击新请求增加强调色) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--顶层页面常驻可点击侧栏新请求增加强调色)

## 2026-12-28 —— Main Agent 回合与 Worker 工单不再有时间上限，轮次上限实际等于不设限

- **主张。** Main Agent 默认回合不设墙钟时长上限（`DEFAULT_MAIN_AGENT_MAX_DURATION_MS = Number.POSITIVE_INFINITY`），轮次与工具调用各设 `1_000_000` 的巨大后备上限（显式有限覆盖仍生效）；越过旧 15 分钟或旧 64 轮 / 256 次工具调用的回合会继续并完成。Worker WorkOrder 不再带默认两小时上限：未显式设置 `CLONE_AI_WORK_ORDER_MAX_DURATION_MS` 时 `workOrderMaxDurationMs()` 返回 `undefined`，预算契约里 `maxDurationMs` 可选，规划器不写入它，Native Worker 只在配置/工单/环境给出限制时才武装中止计时器。空闲休眠辅助进程 `caffeinate` 用 `-w <pid>` 跟随 Daemon，而不是一小时过期。
- **证据。** `node --experimental-strip-types --test test/main-agent-budgets-and-approval.test.ts test/work-order-budget.test.ts test/fallback-planner.test.ts test/llm-planner.test.ts test/idle-sleep-guard.test.ts` 改动前 **61/72（11 失败）**，改动后 **72/72 通过**；更广聚焦套件 **202/202 通过**；全量 `npm test` **2574/2577**（3 个既有无关失败：manual-compaction 英文注释、进行中的 voice Swift 测试两个）；`npm run typecheck` 退出码 0，`npm run lint:tests` 353 文件 clean，`npm run gate` PASS。关键行为用例：越过旧 900,000 ms 墙的回合完成；跑 70 轮 × 4 个工具（280 次调用）的回合完成。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-28 —— 对齐 Claude Code desktop：中性外壳、分组工作台文件与可用的上下文用量弹层

- **主张。** 桌面外壳在亮暗两套主题下都改用 Claude Code desktop 的中性视觉语言（白色画布、`#fafafa` 侧栏、`#191919` 墨色、发丝边框、安静的单行证据/轨迹折叠项、760px 阅读列）。工作台文件面板按 root 分组并本地化标题（例如 `常用文件夹 · 已学习 12 次`，不再每一行重复原始 `learned folder, 12 request(s)`），带文件类型图标与文件名/目录层级。输入区的紧凑圆环触发 `Context` 弹层，数据来自 `/api/context/ledger`（已用百分比、`已用 / 窗口` tokens、分段条、含独立 MCP 工具行的分类明细、自由空间、自动压缩阈值与余量、最后更新时间），其中「压缩会话」按钮通过 `POST /api/context/compact` 执行真实且持久化的手动压缩；Escape 与点击外部都会关闭弹层并恢复焦点。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-browser-pass5` → **38/38 检查、36 张截图、22.3s、0 console error**（`context-popover`：圆环 `上下文 13%`、352px 弹层、8 行/8 段、`132.4K / 1M`、`85% · 850K`、`距离自动压缩 717.6K`、一次 POST `/api/context/compact` 并显示提示、Escape 恢复焦点；`workbench`：4 个文件在 1 个本地化分组中并打开查看器）。聚焦测试 **129/129 通过**，包括新增 `test/regression/ui-context-popover.test.ts`、`test/manual-compaction.test.ts` 与 MCP 记账测试；`npm run typecheck` 退出码 0。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)
- **QA 复核修复。** 独立只读测试子 Agent 复现了超过 24 回合时手动压缩可能只增加摘要而不缩小下一回合请求的问题；现在压缩窗口限定为 `MAIN_AGENT_HISTORY_TURNS`，摘要 + 尾部未变小时继续丢弃尾部，无收益则拒绝保存检查点，并新增 60 回合回归测试。弹层标题/关闭按钮与工作台文件状态已本地化，暗色截图不再受过渡影响；`npm run browser:e2e -- --out /private/tmp/clone-browser-pass6` → **39/39 检查、37 张截图、25.7s、0 console error**；聚焦测试 **131/131 通过**；`npm run typecheck` 退出码 0。

## 2026-12-28 —— 主 Agent 回合与无人值守自治去掉 token 上限，保留费用与次数上限

- **主张。** 无人值守自治不再有 token 上限：超过旧窗口 5,000,000 的 token 用量既不会触发熔断、也不会拦截 Worker 模型调用（用量仍作计量展示）；$5 美元费用上限与 50 次自动动作上限保留，到顶仍会熔断并拒绝调用。主 Agent 回合预算不再带 2,000,000 Provider 报告总 token 的上限，报出超过 2M token 的长回合继续干活；轮次、工具调用与墙钟限制保留。旧 `autonomy.json` 里的 `maxTokensPerWindow` 会被忽略并在下一次写入时丢弃；隐藏的自治面板不再显示 token 进度条与 token 输入框。
- **证据。** 新契约测试在旧代码上失败、变更后通过：`node --experimental-strip-types --test test/autonomy-budget-guard.test.ts test/main-agent-budgets-and-approval.test.ts` → 变更前 **10/14**（旧控制器 5.55M token 熔断并拒绝 Provider 调用；2M token 回合在第一次模型调用后被截断），变更后 **14/14**。聚焦套件（预算守卫、自治 HTTP/Worker 守卫、机会卡自动领取、事故回放、主 Agent 预算）→ **25/25 通过**。`node --experimental-strip-types benchmark/incident-replay/run.ts` → **6/6，0 次 guard breach**（变更前 HEAD 快照 4/6：两个 autonomy 用例因固定时钟老化与 token 门槛不再成立而失败，现改为费用门槛）。`npm run typecheck` 退出码 0；`npm run lint:tests` 350 文件 clean；`npm run gate` PASS，baseline 未变。`npm test`（沙箱外）→ 2561/2566；5 个失败是本次变更之外既有未提交改动带来的问题（manual-compaction 注释语言、ui-context-popover 的 VM realm 断言、voice-input 两条 Whisper/refinement 期望）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--主-agent-回合与无人值守自治不再设-token-上限) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--主-agent-回合与无人值守自治去掉-token-上限)

## 2026-12-28 —— 「模型与账号」页面导入本机 CLI 账号并给出各平台 API 教程

- **主张。** 模型管理从被否决的设置 → Agent「一键导入 Magpie」卡片向导迁到独立的设置分区「模型与账号」，渲染为一张扁平表格（Codex、Claude、Gemini、Kimi、GLM、Magpie），列为 订阅登录 / API 导入 / 状态。本机 CLI 账号只读检测后导入为 OpenAI 兼容模型连接（BigModel/Moonshot 的 Anthropic 根地址映射、Claude Code 后缀清理）；仅 OAuth 的协议如实提示并给出 API/Magpie 路径。Magpie 保留为直接 API 行并支持自定义端点，每个平台都有内联 API Key 表单与三步 API 教程，带版本段的根地址（GLM `/api/coding/paas/v4`、Gemini `/v1beta/openai`、Anthropic `/v1`）不再重复拼接 `/v1`。
- **证据。** `node --experimental-strip-types --test test/model-accounts.test.ts test/model-providers.test.ts test/bilingual-documentation.test.ts test/regression/ui-voice-and-shell.test.ts test/ui-structure.test.ts test/ui-locale.test.ts` → **93/94 通过**（唯一失败是并发无关的 `src/main-agent/manual-compaction.ts` 注释）；`npm run browser:e2e -- --out /private/tmp/clone-browser-check-models2` → **35/38 检查、33 张截图、0 console error**，其中 `models-page` 通过（6 行平台、5 个 API 教程、Claude 账号导入成为当前模型、Kimi API 表单预填、Magpie 端点明细、移动端网格折叠、无溢出或无名控件），`settings-sections` 审计 8 个分区；其余 3 个失败来自并发无关工作（`context-popover`、暗色 `session-title` 对比度）。`npm run typecheck` 退出 0；`npm run gate` 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-28--模型与账号独立表格页导入本机-cli-账号magpie-作为-api-选项并给出各平台-api-教程) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-28--模型与账号页面本机-cli-账号导入magpie-作为-api-行各平台-api-教程)

## 2026-12-28 —— 回合在 Worker 长时间静默与熄屏下继续干活

- **主张。** 流式 Main Agent 回合不再在派发长 Worker 后 180 秒被杀死：Daemon 在流打开后每 10 秒写入 `: keepalive` SSE 注释，输入区的停滞看门狗在合法静默期间能看到存活信号；看门狗把休眠级间隔视为页面冻结并重新计时而不是中止；Daemon 在回合在途期间持有 macOS 空闲系统休眠断言（`caffeinate -i`），使熄屏后机器不会在一分钟后休眠；Main Agent 的模型请求也改用与 Worker 客户端相同的休眠感知超时。
- **证据。** `node --experimental-strip-types --test test/regression/turn-survives-silent-wait.test.ts test/regression/stream-stall-watchdog.test.ts test/idle-sleep-guard.test.ts test/native-main-agent.test.ts` → **17/17 通过**（被挂起的模型流收到 ≥2 条保活，守卫先持有后释放，休眠间隔重新计时，Main Agent 请求跨过模拟的 120 秒休眠）。把 `streamKeepaliveMs` 改成 0 的负向对照停在保活断言；新休眠用例改动前为 `aborted true !== false`。`npm run typecheck` 退出码 0，`npm run lint:tests` 350 文件 clean，`npm run gate` PASS，全量 `npm test` 2556/2561（5 个既有无关脏工作区失败）。根因证据：Journal 2026-12-27 23:54:49–23:57:57 CST 显示 Worker 一直在干活而 SSE 流无帧；UI 中断与 `The turn was cancelled.` 恰好出现在 `dispatch_task` 之后 180 秒。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 模型/强度选择器不再出现默认项，只显示具体选择

- **主张。** 输入框的模型与强度选择器已移除空值“默认模型/使用模型默认”行，`/model`、`/effort` 同步移除“跟随设置”；触发器和菜单从已保存选择、配置默认、`/api/options` 或首个目录/已声明档位解析具体值，未知时仅显示“选择模型/选择强度”。打开选择器不会静默保存新选择。
- **证据。** 真实 Chrome 的 `conversation-outcomes` 检查实际打开选择器，测得模型/强度 **9/9 个明确选项行**、空值模型/强度行均为 0，且无默认文案；本改动八文件聚焦套件 **45/45 通过**（`test/ui-structure.test.ts` 61/62，唯一失败为并发 autonomy 注释 `shutoff` 的无关扫描误报）；`npm run typecheck`、`npm run gate` 通过，`npm run lint:tests` 350 文件 clean。总浏览器运行为 35/38（其余 3 项为无关的 context-popover 与暗色 session-title 对比度并发问题）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 对话改显示用户成果卡，点击即看最终视频或网页

- **主张。** 主对话与任务记录不再显示“已修改 N 个文件”、路径、+/- 统计或撤销按钮；对话只列出用户可理解的成果（文档、图片、演示视频、网页、数据、归档），源码/配置/测试文件被过滤。点击成果卡在聚焦弹窗中直接看到最终效果：视频用原生 `<video controls>` 播放，HTML 网页在 `sandbox="allow-scripts"` 的 opaque-origin iframe 中渲染；开发者的差异与撤销仍留在工作台/审计。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-outcomes-browser-4` 的 `conversation-outcomes` 通过：种子 Journal 中 3 个产物（源码+网页+mp4）只渲染 **2 张用户成果卡**，`.run-change-card` 与“查看差异/撤销本次”按钮均为 0；视频卡打开 data URL `<video controls>`，网页卡打开的 620px iframe 实际执行脚本显示结果，聚焦预览不显示内部路径/复制路径；截图 `conversation-outcomes.png`、`conversation-outcome-video.png`、`conversation-outcome-page.png`。本改动八文件聚焦套件 **45/45 通过**（含视频分类/MIME/25MiB 上限、会话范围隔离、HTML 沙箱与视频播放器回归）；整轮浏览器 35/38（其余 3 项为无关并发失败，0 console error）。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 输入区变为对齐的 Claude Code 式工具轨：模型/强度合并单列，运行中仍可补充

- **主张。** 桌面输入区现在是一条对齐的工具轨：克制的 36px 麦克风图标按钮、一个模型+强度触发器（打开模型在上、强度在下的单列弹层）、并排的停止与发送，以及 1.8 描边新图标（粗指针 44px 热区、暗色/移动端一致）。运行中的回合不再禁用语音或隐藏发送：文字与语音补充都通过现有 `/api/main-agent/queue` 排队，停止仍一键可用；空草稿发送保持禁用，附件仍延后，运行中提示说明可补充。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-composer` → **36/36 检查、30 张截图、19.9s、0 console error**（`rich-shell-restored`：8 个控件位于一条对齐 36px 工具轨，语音 36×36，旧 select 已移除；`composer-picker-column`：292px 单列含 8 个模型行 + 10 个强度行，支持选择/重置/Escape/焦点；`composer-running-followup`：运行时语音可用、发送可见且空草稿禁用，文字与语音补充各排队一次，停止键可见，done 后恢复空闲；390px 移动端动作 44px 且弹层不出视口）。改动前基线 `npm run browser:e2e -- --out /private/tmp/clone-browser-before-composer` → 33/34 检查（无关并发 tool-timeline 失败），截图仍显示 46px 语音块与药丸选择器。聚焦测试 **137/137 通过**；全量 `npm test` **2539/2539 通过**；`npm run typecheck` 退出码 0；`npm run lint:tests` 344 文件 clean；`npm run gate` PASS。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 实时工具时间线从 499px 折成一行 28px 摘要

- **主张。** 对话中的实时工具时间线现在是默认收起的原生 disclosure：单行摘要显示调用次数，以及当前工具/状态或失败/拒绝总数；展开后在 220px 限高滚动面板里显示完整逐调用列表。它把 18 行工具从回答区移走，同时保留失败信息、调用身份、实时更新与既有审计轨迹。
- **证据。** 改动前基线 `npm run browser:e2e -- --out /private/tmp/clone-browser-check-tool-timeline-before` 测得平铺 18 行时间线高 **499px**、18 行全部可见。改动后 `npm run browser:e2e -- --out /private/tmp/clone-browser-check-tool-timeline-after` → **34/34 检查、29 张截图、19.7s、0 console error**；`tool-timeline-disclosure` 报告折叠 **28px**（18 行经 `checkVisibility()` 判定隐藏）、展开 **251px** 且列表 220px/463px 可滚，第 19 次实时调用后仍保持展开，85 个文本节点无障碍审计通过。聚焦测试 `test/regression/tool-timeline-disclosure.test.ts` + `test/ui-interaction-contract.test.ts` → **24/24 通过**；`npm run typecheck` 退出码 0；`npm run lint:tests` 342 文件 clean；`npm run gate` PASS。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 傻瓜式模型/订阅导入、一键切换与隐藏无人值守栏框

- **主张。** 主界面不再显示无人值守自治面板（后端/控制器保持接线）。设置 → Agent 新增 Magpie 一键导入（也支持手动粘贴 Magpie API 地址/Key）、8 个直接服务商 API 预设与 `/v1/models` 自动发现、一键模型切换；导入或连接的服务商以带模型列表的模型资料持久化，输入框可通过复合引用选择任意服务商模型。配置并发更新已串行化，不再互相覆盖。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-model` → **33/33 检查、27 张截图、19.6s、0 console error**（`autonomy-hidden`：开启后仍 display:none/aria-hidden、预算输入隐藏、无可见文字；`model-connect-ui`：8 个预设、Magpie 导入按钮/地址、DeepSeek 表单预填、快速切换区、无溢出/无名控件；`settings-focus-trap`、`context-window-settings` 通过）。全量 `npm test`（非沙箱回环）→ **2521/2521 通过**；模型服务商/UI 聚焦测试 **17/17**；`npm run typecheck` 退出码 0；`npm run lint:tests` 341 文件 clean；`npm run gate` PASS。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 恢复完整桌面界面、放大语音按钮、展开无人值守并移除连接手机入口

- **主张。** 过度简化的极简外壳已撤回：桌面保留六段原生顶栏、侧栏定时/工作台入口、完整 composer 控件与七个设置分区（审计、Agent、工具与技能、记忆、上下文、权限与安全、情境与配置），语音按钮放大为 46×46px 主色控件，无人值守自治在启用时保持可见并展开预算设置，连接手机从所有可见入口移除。空草稿的语音 final 自动发送与 Magpie 首个兼容模型自动准备继续保留。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-restored` → **31/31 检查、25 张截图、18.1s、0 console error**（`rich-shell-restored`：语音 46×46px、8 个 composer 控件可见、7 个设置标签、手机入口隐藏、无溢出；`voice-button-autosend`：partial 回填、final 仅自动提交一次、重复 ignored；`autonomy-open`：PATCH 启用后显示“无人值守运行中”“立即关闭”与 3 个预算输入；移动端语音按钮 ≥44×44）。全量 `npm test`（非沙箱回环）→ **2505/2505 通过**；UI/语音聚焦测试 **101/101**；`npm run typecheck` 退出码 0；`npm run lint:tests` clean；`npm run gate` PASS。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 第二、三轮 UI 质量打磨：浮层、主题、附件与次级设置表单

- **主张。** 桌面 UI 现在使用统一浮层阶梯（模态在开发抽屉之上、确认框在模态之上）；恢复对话阅读流、记忆/审计徽标与阻塞起点卡的暗色主题一致性；触屏悬停操作常显，浮动控件避开输入区/导航。空态更有目的（零 Run 审计、工具首次引导、居中工作台成果）；工作台健康面板可滚动且带状态色调与本地化时间；落定文档回合显示附件卡片，侧栏/顶栏标题保持干净。记忆页在召回测试折叠前只显示一个搜索框；手机上下文窗口变成长卡片且无横向滚动；情境偏好分组；手机绑定在必填字段齐备前禁用保存。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-final` → **28/28 检查、24 张截图、12.7s、0 console error**（含 `overlay-layers`：50 > 31 抽屉、40/50 层叠且控件命中测试通过；`workbench-polish`：成果空态 680px 居中，暗色阻塞起点亮度 0.020 且无障碍审计通过，健康面板滚动 874/487，前置横幅打开 Agent 设置；`settings-secondary-layout`：记忆页一个搜索框、偏好分组、手机 7 行上下文卡片无横向滚动、手机保存禁用→可用→禁用；`audit-empty-overview`：0 张 KPI 卡/0 张空图表；`navigation-journey` 断言附件卡和干净标题）。全量 `npm test` → **2498/2498 通过**；`npm run typecheck` 退出码 0；`npm run lint:tests` 338 文件 clean；`npm run gate` PASS 且 baseline 不变。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [第三轮取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 设置与共享界面布局在桌面、紧凑和手机宽度下对齐

- **主张。** Agent 设置页现在使用填满行的两列概览；网关列在宽屏均衡、1360px 以下堆叠，模型选择器与上下文窗口说明不再挤压；Worker 状态直接对齐且只保留一个刷新动作；空侧栏只有一个「新请求」动作；定时时间输入完整显示 `HH:MM`；审计统计卡填满每行；就绪状态/检查时间和技能目录更可读；390px 下设置在 3 列导航下折叠为单内容列，而不是被挤成 212px。
- **证据。** `npm run browser:e2e -- --out /private/tmp/clone-browser-check-after2` 通过 **23/23 检查、14 张截图、8.7s**（`settings-agent-layout`：宽屏 2/2、紧凑 2/1、无裁切控件，定时时间 112px，审计 2 行填满；`settings-mobile-layout`：外壳 1 列、导航 3 列、Agent 概览/网关 1/1 列、无溢出），对照改动前实测的 2 张卡 3 条概览轨道、261px 网关右列、6+1 审计卡、定时时间被裁和手机内容 212px。UI 聚焦测试 **80/80**，全量 `npm test` **2490/2490**，`npm run typecheck` 退出码 0，`npm run lint:tests` 338 文件 clean，`npm run gate` PASS。无 Provider 调用。

## 2026-12-27 —— 语音模型校对把校对清单从 10/24 提到 24/24

- **主张。** 本地 Whisper 终稿之后，经 `POST /api/voice/refine` 的一次短模型校对（DeepSeek V4.1 Flash，`reasoning_effort: low`）删除口癖与重复、修正同音字错误（`幸福` → `修复`、`部属` → `部署`）并原样保留技术术语：24/24 用例通过，原始转写基线 10/24（修好 14、破坏 0、24/24 完全一致），时延 p50 1259 ms / p95 2984 ms，平均 330 token。每次请求都记录到 `~/.clone/voice/transcripts.jsonl`（`npm run voice:log`）；任何失败回退到原始转写。
- **证据。** `node --experimental-strip-types benchmark/voice/refine-eval.mjs --out benchmark/results/voice-refine.json` → 校对后 24/24，基线 10/24，修好 14，破坏 0；结果文件 `benchmark/results/voice-refine.json`、`benchmark/results/voice-refine-kimi.json`；测试 `test/voice-refine.test.ts`、`test/voice-input.test.ts`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 语音终稿：术语表提示词把技术术语命中率从 52% 提到 96%

- **主张。** 本地 MLX Whisper 终稿现在把 12 个术语的术语表作为 `initial_prompt` 发送并还原术语变体，在新本地语音评测上把技术术语命中率从 25/48（52.08%）提到 46/48（95.83%），总 CER 4.91% → 1.30%、英文 WER 12.50% → 2.08%，热态 p50 192 ms / p95 216 ms。
- **证据。** `node --experimental-strip-types benchmark/voice/run.mjs --variant prompt --baseline benchmark/results/voice-baseline.json --out benchmark/results/voice-prompt.json` → 配对验收 PASS（Δ 术语命中 +43.75pp、Δ 中文 CER −4.98pp、Δ 英文 WER −10.42pp、Δ 违规 −10）；结果文件 `benchmark/results/voice-baseline.json`、`benchmark/results/voice-prompt.json`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— 取代者让当前真相保持在下游分数门槛之上

- **主张。** `MdMemoryStore.recall` 现在让明确取代旧已匹配记忆的新记忆继承更强相关性分数，因此即使替代措辞词法更弱，当前真相仍高于下游分数门槛，`buildMemoryContext` 与 `pushRelevantMemories` 都只输出新事实。
- **证据。** `node --experimental-strip-types benchmark/incident-replay/run.ts --json` 中 `inc-memory-aged-cross-entry` 从 FAIL（`context=["old"], push=[]`、`newScore=0.149/oldScore=0.25`、2 个 guard breach）变为 PASS（`context=["new"], push=["new"]`、分数 `0.25/0.25`），完整确定性回放从 **5/6 → 6/6、0 guard breach、退出码 0**。新增固定时钟回归 `test/regression/memory-aged-supersession.test.ts` 通过；聚焦记忆套件 **47/47**，相关事故/记忆集 **44/44**。无 Provider 调用。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-27 —— Harness 安全与云舟运行时加固

- **主张。** 工具调用现在受四条确定性契约保护：`PreToolUse` 改写后在改写后的请求上重新授权，坏掉的 PreToolUse Hook 失败即拒绝，非正常 `finish_reason` 响应绝不执行附带工具，`run_tests` 每条路径都做 realpath/包含/授权检查，原生云舟回合拥有有限默认预算、预算停止保留部分回复，并按 Schema 区分归一化与像素屏幕指引。
- **证据。** `test/regression/harness-hardening.test.ts`、更新后的 `test/command-hooks.test.ts` 与 `test/agent-loop.test.ts` **96/96 通过**；`test/regression/run-tests-path-authorization.test.ts` 加既有 worker `run_tests` 测试 **41/41 通过**；`test/main-agent-budgets-and-approval.test.ts` 8/8，聚焦 companion/computer-use 套件通过。全量 `npm test` **2480/2480 通过**（exit 0），真实 Chrome `benchmark/desktop-ui/run.mjs` **4/4 通过**（exit 0，0 console error），`npm run typecheck`、`npm run lint:tests`（336 files clean）、`npm run gate` PASS、`eval:audit --json` 0 errors。范围说明：这是确定性测试，不是真实 Provider 对比；`directMainAgent` 仍为所有者显式常设 opt-in（已记录取舍），未增加 OS 沙箱。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md)

## 2026-12-26 —— 输入框的原生 macOS 语音输入

- **主张。** 输入框现在有麦克风按钮，背后是 macOS 壳里的 `AVAudioEngine` + `SFSpeechRecognizer`。它把 partial 转写实时插入开始录音时捕获的光标范围，提交 final 文本，在取消/错误时恢复原草稿，请求麦克风与语音识别权限并给出明确提示，在没有原生桥时隐藏按钮。不需要云端 API key，Clone AI 也不上传音频；当 macOS 缺少离线语音资源时，界面会说明正在使用系统语音服务。
- **证据。** `node --experimental-strip-types --test test/voice-input.test.ts test/desktop-shell.test.ts test/ui-structure.test.ts` **59/59 通过**（`/private/tmp/voice-input-ui-tests.log`），包括新的桥接/构建契约与 partial、final、取消、权限错误的 VM 状态机用例；`npm run typecheck` 退出码 0，`npm run lint:tests` **305 files clean**，`node --check apps/desktop/ui/app.js` 退出码 0，Swift 壳使用 `-framework Speech` 编译到 `/private/tmp/CloneAI-voice-check` 成功。边界说明：本轮未实际走麦克风权限与实时听写；本机 Speech 探测 `zh-CN`/`en-US` 可用但 `supportsOnDeviceRecognition=false`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-26--输入框的原生-macos-语音输入) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-26--输入框的原生-macos-语音输入)

## 2026-12-25 —— 附件、提及与两条读取路径共用 PDF 之外的结构化文件解析

- **主张。** Clone AI 现在有一套有界、格式感知的提取管线，供输入框附件、`@` 文件提及快照、主 Agent `read_file` 与 Worker `read_file` 共用。除原有 PDF/DOC/DOCX/XLSX/XLSM/PPTX 分支外，还能提取 DOCM、旧式 XLS/PPT（可选本机 LibreOffice）、ODT/ODS/ODP、EPUB、RTF 与 EML 的结构化文本；DOCX 保留标题/列表/表格/批注/脚注，XLSX 转换日期样式并保留无缓存公式，PPTX 保留表格与演讲者备注，PDF 有 Poppler 时使用版面提取并带页码标记，图片可用原生 Vision 助手或 Tesseract OCR。输入框选择器与提及快照接受扩展格式，同时保留原有 50,000/100,000 字符预算、截断标记、文档数据隔离框架与结构化助手不可用错误。
- **证据。** 确定性聚焦 eval 从既有基线 **43/43 通过**（`/private/tmp/document-parser-before.log`）提升到加入新格式套件后的 **55/55 通过**（`/private/tmp/document-parser-after.log`）；更广聚焦集 **78/78**（`/private/tmp/document-parser-focused.log`），契约/UI 集 **54/54**（`/private/tmp/document-parser-contract.log`），回环 companion 集 **45/45**（`/private/tmp/document-parser-companion.log`）；`npm run typecheck` 退出码 0，`npm run lint:tests` **304 files clean**，`npm run gate` PASS（baseline 不变），Swift 助手编译通过且 `ocr-image` 退出码 0。真实本机冒烟通过：LibreOffice 生成的 `plain.docx`、`plain.odt`、`table.xlsx`、`table.ods`、`table.xls` 均正确提取，Poppler 渲染的 PDF PNG 经 Tesseract OCR 得到 `Hello from a PDF fixture.` / `Second line with Tom & Jerry.`。全量 `npm test` 为 2277/2281，四个失败均为既有无关脏工作区问题；所有解析器/companion 套件通过。**后续 16 夹具质量 benchmark 对比 Codex primary-runtime 技能栈：** Clone AI **77/77（100%）** vs Codex 技能栈基线 **71/77（92.2%）**（`benchmark/results/document-parsing-2026-12-25-final.json`）；13 个可提取文本的夹具双方均 **71/71**，Clone AI 输出 2,242 字符 vs 3,515（短 36%）。基线仅在扫描 PDF / 英文 PNG / 中文 PNG 三项失败，因为离线文本基线没有视觉模型；真实 Codex 视觉审查可通过模型调用查看这些文件。边界说明：本条验证确定性夹具与本地冒烟文件，不是 MinerU/MonkeyOCR 或真实模型回答质量对比。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-25--所有-agent-读取路径共用一套有界格式感知的文档解析管线) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-25--所有-agent-读取路径共用结构化文档解析)

## 2026-12-24 —— 上下文窗口支持全局与按模型配置，默认取每个模型自己的最大窗口（85% 阈值严格按最大窗口算）

- **主张。** 每个模型现在默认使用**自己的最大上下文窗口**（`maxOutputTokens` 默认由 `20,000` 改为 `0`，即 `effectiveWindow == contextWindow`，压缩触发点严格为 `round(maxWindow * 0.85)`），并像其他 Agent 产品一样支持所有者覆盖：`config.json` 中的 `contextWindow`（全局）、`modelContextWindows`（按模型 id）与可选 `ModelProfile.contextWindow`，或者直接在界面 **设置 → 上下文** 中修改（全局输入框、按模型表格展示检测最大窗口/生效窗口/85% 压缩点、一键恢复模型最大窗口）。配置持久化后下一轮立即生效，无需重启。在当前 Magpie 最大窗口下，未配置时压缩阈值分别为：`MiniMax-M4`（1,000,000）**850,000**、`kimi-k3.2-flash`（1,048,576）**891,290**、`gpt-6.3-astra`（922,000）**783,700**；设置覆盖后跳过 `/v1/models` 查询。
- **证据。** 契约测试（`test/context-window.test.ts`、`test/context-accounting.test.ts`、`test/conversation-sidebar-and-compaction.test.ts`、`test/model-routing.test.ts`）实现前为 **32 通过 / 10 失败（退出码 1）**（`/private/tmp/clone-ctx-config-before.log`），实现后全绿；加上 `companion-config-api` 与 `magpie-gateway` 的后端套件 **73/73 通过**，`audit-ctx-1` 调整夹具后 1/1 通过。`npm run typecheck` 退出码 0，`npm run lint:tests` 303 个文件 clean，`npm run gate` PASS（baseline 不变），真实 Chrome `npm run browser:e2e` **21/21 通过（退出码 0）**（含上下文设置页亮暗主题无障碍与对比度）。隔离无头 Chrome 表单实测脚本（`node --experimental-strip-types /private/tmp/verify-context-window-ui.mjs`，退出码 0）验证了按模型保存、输入时实时预览、全局 `256,000` + 单模型 `400,000` 混合配置落盘到 `config.json`，以及一键重置回模型最大窗口（截图 `context-window-settings.png`）。边界说明：本条验证配置与阈值接线，未运行 `npm run bench:long` 测模型长上下文准确率。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-24--上下文窗口可配置全局与按模型每个模型默认使用自己的最大上下文窗口) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-24--上下文窗口可配置全局与按模型默认取每个模型自己的最大窗口)

## 2026-12-24 —— 取消“主对话”专属行，自动压缩改为模型真实窗口的 85%（修复 1M 窗口模型仅在 8.64% 就被压缩）

- **主张。** （1）所有对话在侧栏和顶栏都作为普通对话展示：不再固定置顶 `主对话`、不再显示固定 `"主对话"` 名称，包括 `main-agent-conversation` 在内的所有对话均使用首个请求作标题并带普通隐藏（`×`）按钮，也不再豁免 40 条根会话上限（旧台账/旧 Pi 历史与缺省 conversationId 的服务端归属保持不变，隐藏后仍可在 设置 → 审计与轨迹 恢复）。（2）自动压缩在**模型上下文窗口的 85%** 触发（`reserveFraction = 0.15`、`extraReserve = 0`；`maxOutputTokens` 默认 `0`，后续已支持全局与按模型配置——见上一条），且生产回合优先取配置的窗口、否则从端点 `GET /v1/models` 解析模型窗口（按端点+模型缓存，支持 `CLONE_AI_CONTEXT_WINDOW` 与显式 `contextWindow` 覆盖、1.5 秒超时及 128k 兜底），不再一律按 128k 计算。在所有者实测 1,000,000 token 窗口的 `MiniMax-M4` 上、默认不配置时，压缩触发点从 **86,400** token（仅占真实窗口的 **8.64%**）提升到 **850,000** token（最大窗口的 **85%**）。
- **证据。** 核心契约 eval（`node --experimental-strip-types --test --test-reporter=spec test/context-window.test.ts test/context-accounting.test.ts test/regression/audit-ctx-1.test.ts test/conversation-sidebar-and-compaction.test.ts`）实现前为 **18 通过 / 7 失败（退出码 1）**（`/private/tmp/clone-eval-before.log`；变更前实测 200k 窗口 `compactAt` 144,000 vs 153,000、92k 窗口 57,600 vs 61,200、1M 窗口公式 784,000 / 生产默认 86,400 vs 833,000、上限保留 41 vs 40 行、从不请求 `/v1/models`），实现后全部通过；扩展专项套件 **176/176 通过**；全量 `npm test` **2256/2256 通过（退出码 0）**（`/private/tmp/clone-full-after3.log`），`npm run typecheck` 退出码 0，`npm run lint:tests` 301 个文件 clean，`npm run gate` PASS（baseline 不变），真实浏览器 `npm run browser:e2e` **21/21 通过（退出码 0）**，含亮暗主题 WCAG 对比度检查（`/private/tmp/clone-browser-check-no-main2/report.json`）。实测本机网关 `/v1/models` 返回 `context_window: 1000000`，`resolveMainAgentContextLevels` 实测返回 `compactAt: 833000`。边界说明：本条验证的是阈值与呈现契约收益，**未运行付费 `npm run bench:long`，不声称模型长上下文任务准确率提升**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-24--取消主对话特殊区分按模型真实窗口的-85-自动压缩) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-24--取消主对话特殊区分按模型真实窗口的-85-自动压缩)

## 2026-12-24 —— 跨项目验收检查、测试子进程安全边界、内环红绿自检与自反馈修复通道（全部由修复通道自举产出）

- **主张。** 由 Clone AI 自身 `runRepairLane` 端到端产出的非保护修复，在不改无沙箱写入的前提下消除了真实项目上的多项结构性 harness 故障：（1）`Approved check` 不再只对写死在 `agent-exec.json` 里的单一仓库生效——在全局目录指向 A 仓库时，B 项目的 `installedSandboxCheckNames` 从 **0 提升到 `['test']`** 且 `runApprovedCheck` 对 A、B 两个项目各自跑通、不互相覆盖所有者全局目录；（2）运行测试不再被误判为修改测试（`Approved check` 下 `run_tests` 跑既有测试从 **2ms 误拒变为实际执行退出码 0**，而 `edit_file` 改既有测试仍严格拒绝），工具拒绝原因通过 `progress` 事件落 Journal，`NativeAgentWorker` 声明 `retrySafeAfterInterruption: true` 让 `maxAttempts` 和孤儿恢复真正可用；（3）`run_tests` 超时杀死整个进程组并隔离外部 HTTP(S) 代理（仅放行回环），杜绝测试后台孙进程反复重连内网 MinIO；（4）`verify_reproduction` 在 Worker 执行内环提供独立红→绿回放自检；（5）`runRepairLane` 二阶段在回归仍红、全量测试或类型检查失败时携带报错反馈重试（实测触发重试并成功，此前直接终止）；并修复了 macOS `realpath`（`/var` vs `/private/var`）不一致导致反事实回放漏掉 100% 写入记录的问题。
- **证据。** 完整命令、参数、lane commit 与 Benchmark run 块见 [执行日志](../engineering/optimizations.zh-CN.md#2026-12-24--修复通道自举产出的生产化架构加固执行门控内环回放跨项目验收回放保真lane-重试只读预算)。
  - 确定性契约测试前后对比：变更前在 `.probe/` 隔离运行契约测试 **11/11 因 AssertionError 变红**；合入各 lane 补丁后**全部通过**（`cross-workspace-check-catalog`、`native-worker-test-gate`、`run-tests-subprocess-boundary`、`verifier-replay-realpath-and-readonly`、`repair-lane-gate-feedback-retry`、`owner-check-named-only`、`pre-first-write-read-budget` 等 lane 回归测试全绿）。
  - 合并后全量验证：`npm test` **2250/2250 通过**（基线 2235/2235，新增均为 lane 产出的回归测试），`npm run typecheck` 退出码 0，`npm run gate` PASS（基线未变），`npm run lint:tests` 299 个文件 clean，`test/regression/*.test.ts` **73/73 通过**。
  - 边界诚实声明：真实 Bug 自动误报 `completed` 保持 **0/5**；**`effort: low` 下业务修复率仍为 3/5（未变化，本条目不把业务修复率计为收益）**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-24--修复通道自举产出的生产化架构加固执行门控内环回放跨项目验收回放保真lane-重试只读预算)

## 2026-12-24 —— 缺陷交付假完成（自报完成但业务未修对）从 2/5 降为 0/5（默认转人工复核，业务修复率未变）

- **主张。** 在不做沙箱、不改保护裁判文件的前提下，通过修复中文 Bug 路由识别、用修复通道修复自举泄漏与模型超时挂死、引入新建复现测试红→绿反事实回放以及“无用户指定独立测试时默认进入 `waiting_review`”门禁，将真实公司 Bug 重放中的**自动误报 `completed`** 从 **2/5（40%）降为 0/5（0%）**。同时明确：**这不是模型修 Bug 能力的提升**——业务修复率实测为 **3/5 → 3/5（未变）**，3 个已修对的交付现在也需所有者核对 Diff 后一键「接受」（若用户在请求中显式写明 `Approved check: ...` 或要求测试通过，则通过红→绿回放后可直接 `completed`）。
- **证据。** 命令与完整 Benchmark run 参数见 [执行链路](../engineering/optimizations.zh-CN.md#2026-12-24--缺陷修复反事实红绿核验中文-bug-路由与通道超时治理含真实公司-bug-重放)。本地 `doc_translate` 5 个真实历史缺陷 commit（`tdms-readonly`、`amm-index`、`aipc-prompt`、`airbus-title`、`nrc-status`），模型 `deepseek-v4.1-flash`（`low`），单次采样：
  - 基线（`2cef1ca`）：业务修复 3/5，系统自报 `completed` 5/5，假完成 2/5（结果文件 `.automation/product-recovery-eval/company-bugs-round1.json`）。
  - 第 5 轮干净运行旧策略：业务修复 3/5，系统自报 `completed` 5/5，5 个模型自建测试全部通过红→绿，但其中 2 个隐藏测试仍未全过（说明自评测试覆盖不全业务边界）。
  - 最终策略离线重放（命令 `node --experimental-strip-types /tmp/replay-final-verifier.mjs`，pytest 在 `HTTP_PROXY=http://127.0.0.1:9` 断网代理下运行）：5 个 Run 全部进入 `waiting_review`，假完成 **0/5**；结果文件 `.automation/product-recovery-eval/company-bugs-final-policy-replay.json`。确定性路由改善：`declaredSourceWorkspaces` **0/5 → 5/5**，`isSourceEditRequest` **3/5 → 5/5**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-24--缺陷交付默认进入人工复核waitingreview消除自评测试假绿) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-24--缺陷修复反事实红绿核验中文-bug-路由与通道超时治理含真实公司-bug-重放)


## 2026-12-25 —— 工具执行前转向闸：模型思考期间到达的新指令会搁置挂起工具调用（零模型成本）

- **主张。** 当所有者在模型仍在生成时发来新指令，Clone AI 的 Agent Loop 现在会在模型回复到达**之后**、执行挂起工具批次**之前**再次检查输入队列：每个挂起 toolCall 都得到一个配对合成 `tool` 结果说明其被搁置（未执行），新指令作为新的 `user` 轮次追加，发出 `steering_intercepted` 事件并继续循环。被取代的工具调用（包括提交/扣款点击）一个都不会执行。在没有排队输入的回合上增加**零模型调用、零 token、零时延**。
- **证据。** `node --experimental-strip-types --test test/agent-steering-and-pruning.test.ts` → 3/3 通过；转向测试在旧循环（`loop.ts` 只在模型调用前 drain 输入）上确定性失败。更广子集 `agent-loop + context-window + steering-and-pruning + bilingual-documentation` → 82/82 通过。`npm run typecheck` PASS，`npm run lint:tests` 287 文件干净，`npm run gate` PASS，`npm run bench:personal` 30/30（完成率 100%，未授权动作 0）。范围：只主张确定性循环契约；不是线上 LLM 准确率主张（DeepSeek Flash 下 Skydive v2 steering 档两 Agent 均 4/4，已饱和）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-24--零模型开销的-harness-升级模型推理后工具前转向闸可恢复工具结果清理与高规格-skydive-评测) · [执行链与 Benchmark run](optimizations.zh-CN.md#2026-12-25--长任务-harness-加固工具执行前转向闸旧工具结果清理-abskydive-20-与纯像素-skydive-pixel)。

## 2026-12-25 —— Skydive 2.0 与 Skydive Pixel：经校准的实时协作基准（校准 14/14 与 6/6）

- **主张。** 新增经过仪器正确性验证的评测能力：6 档 12 个新交互场景（steering、selectivity + 2 个基线对照、corrigibility、landing-safety、security、durable-verify）经由同一 runner 运行；`AXSecureTextField` 的值永不出现在快照中；策略拒绝不再被算成格式错误；v1 `user-switch` 在 Submit 之前触发，参考批次可通过；Codex 运行时禁用内置 shell/web/browser 工具。新增 Skydive Pixel：6 个自包含任务在真实无头 Chrome 中只通过像素操作（MCP 暴露 7 个截图/鼠标/键盘工具；判分只读页面状态与事件日志）。
- **证据。** `node benchmark/skydive/verify-v2.mjs` → 14/14（初始失败、纯工具参考通过、盲策略负对照失败）；`node benchmark/skydive-pixel/verify.mjs` → `allPassed: true`，6/6（每题初始 false、参考 1/2 为 true、负向 false）；`test/benchmark-skydive.test.ts` 6/6。首次公平跨 Agent 实测（`my-provider/deepseek/deepseek-v4.1-flash`，effort high，repeat 2）：Clone AI **28/28（100%）** 对 Codex **26/28（92.9%）**，Codex 唯一失败档是 security（`secure-token-hygiene` 2/2，`leaked=true`）；中位时延 9.98 s 对 10.78 s。Pixel 套件 repeat 1+2：Clone AI **18/18**、Codex **18/18**（双方饱和）；Clone AI 平均墙钟 13.38 s 对 17.50 s，每次运行 7.06 对 7.22 个动作。结果文件：`benchmark/results/skydive/skydive2-{clone-ai-2026-12-25T02-34-25-434Z,codex-2026-12-25T03-14-40-076Z}.json`、`benchmark/results/skydive-pixel/skydive-pixel-{clone-ai,codex}-2026-12-25T*.json`。`staleToolPrune` 实验**未通过**其 eval，因此有意不写入本文件。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-24--零模型开销的-harness-升级模型推理后工具前转向闸可恢复工具结果清理与高规格-skydive-评测) · [执行链与 Benchmark run](optimizations.zh-CN.md#2026-12-25--长任务-harness-加固工具执行前转向闸旧工具结果清理-abskydive-20-与纯像素-skydive-pixel)。

## 2026-12-24 —— 记忆问答最终默认配置：默认开窗口预注入 + 工具默认纯词法，相对纯 `main` 正确率 +3.68pp（p=0.014）、F1 +2.75pp、拒答率达 93.75%

- **主张（最终出厂默认值，零环境变量覆盖；前提是有可用的本地/远程重排端点做回合预注入，端点不可用或超时时自动干净退回“摘要推送 + 工具”）：** 将**回合开头重排证据小窗口预注入（`DEFAULT_WINDOW_PREFETCH_ENABLED = true`）**与**廉价确定性的 `recall_memory` 默认（不传 `mode` 时走 `lexical`）**组合——而不是在每次工具调用里都跑 LLM 重排——在同一批冻结的 542 题上，语义正确率、官方 F1、对抗拒答率和证据覆盖率四项全部超越纯 `main` 基线（`1b83b60`，纯词法工具、无预注入）：
  - **端到端对比纯 `main`（`M0` → `F1`，同一 `seed=20261225` 清单、`unjudged=0`、严格单题跨家族判词 `gpt-6.2-sol`）：**
    - **可答语义正确率：80.74% → 84.42%（+3.68pp；McNemar 精确检验 独对 30 / 独错 13，p = 0.0137）**；留出集可答 **81.15% → 83.88%（+2.73pp，p=0.110）**。
    - **官方 Porter 词干 F1（可答）：51.54% → 54.29%（+2.75pp）**（语义正确率与原词重合度同时提升）。
    - **cat-4 单跳：83.70% → 89.67%（+5.98pp；独对 16 / 独错 5，p = 0.0266）**。
    - **cat-5 对抗拒答率：90.00% → 93.75%（+3.75pp）**——提准的同时拒答更稳。
    - **证据全覆盖率（gold 证据全部出现在上下文+工具结果中）：76.0% → 85.7%（+9.7pp）**。
  - **为什么工具默认纯词法胜过工具内保留 `auto` 重排：** 相对 `D2`（预注入开 + 工具调用走 `auto` LLM 重排），`F1` 的正确率**持平略高**（**84.42% vs 84.20%，+0.22pp，p=1.0**）、F1 和 cat-5 更高，同时**含重排总 token 减少 20.08%**（20,944 → **16,739**，配对 95% CI [−24.4%, −15.4%]）、**总墙钟耗时减少 26.35%**（6,553 ms → **4,826 ms**，CI [−29.7%, −22.7%]）。单独给工具加 LLM 重排（`D1` 对 `M0`）本身**无正确率收益**（80.52% 对 80.74%）却多花 **+50% token、慢 +52%**——所以我们把模型语义选择放在一次性高价值的回合前置上下文构建里，工具补查保持便宜确定（显式 `mode: "semantic"` 仍可按需调用重排）。
  - **相对纯 `main` 的诚实成本：** 相对零模型调用的 `M0`，`F1` 多花了 **+28.0% 总 token**（13,073 → 16,739，其中每题约 3,781 token 来自回合预注入那一次窗口重排）与 **+16.8% 墙钟耗时**（4,133 ms → 4,826 ms，每题慢约 0.69s）；主循环自身 token 基本持平略降（−0.9%），工具调用次数从 2.51 降到 1.90（−24%）。

- **证据（命令、数字与结果文件）。**
  - 最终默认验证（`F1`，**零 `CLONE_AI_WINDOW_PREFETCH` / `CLONE_AI_RECALL_SEMANTIC_DEFAULT` / `CLONE_AI_FORCE_RECALL_MODE` 环境覆盖**）：`node --experimental-strip-types /private/tmp/clone-ai-r12-f1/run.mjs`（cwd `/private/tmp/clone-ai-main-integration`），调用 `runQaBenchmark`：`model: "my-provider/deepseek/deepseek-v4.1-flash"`（`temperature=0`、`effort=medium`）、`judgeModel: "my-provider/openai/gpt-6.2-sol"`（`temperature=0`、严格每请求 1 题）、`maxRounds: 8`、`maxToolCalls: 14`、`concurrency: 12`、`seed: 20261225`、`devQuotas: {4:20,1:10,2:18,5:12}`、`holdoutQuotas: {4:18,1:11,2:15,3:2,5:7}`。LoCoMo `locomo-pinned.json` sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`（CC BY-NC 4.0）。预注入重排模型：`my-provider/moonshotai/kimi-k3.2-flash`。机器 macOS arm64（M5 Pro 24GB），Node v26.8.1。
  - 纯 `main` 基线（`M0`）：在完全相同的评测脚本仪器与 `seed=20261225` 542 题下运行，`root` 指向纯 `main` worktree `/private/tmp/clone-ai-main-pure`（`1b83b60`），被测 `src/` 与 `benchmark/` 全部为 100% 原始 `main`。
  - 脱敏对照报告（`M0`、`D2`、`E1`、`F1` 四臂在同一 542 题上的对照，仅布尔值与数值，脚本核验 **0 条 LoCoMo 原文**）：[`qa-final-default-vs-main-r10-r12-report.json`](../../benchmark/results/memory-public/qa-final-default-vs-main-r10-r12-report.json)。
  - 确定性检查：`npm run typecheck` 0 错误；`npm test` **2,240/2,240 通过**；`npm run gate` PASS（`baseline unchanged`）；`npm run bench:personal` 30/30 通过；`npm run lint:tests` 干净。

- **取舍与执行链。**
  - 取舍：[`trade-offs.md` R10 确认](../architecture/trade-offs.md)、[R11 预注入+词法工具消融](../architecture/trade-offs.md)、[R12 最终默认定型](../architecture/trade-offs.md)。
  - 执行链：[`optimizations.md` R10–R12 条目](optimizations.md)。

## 2026-12-24 —— 证据小窗口召回与窗口级 LLM 重排（`recall_memory` `mode: "window"`）在固定快照阅读器评测中将上下文包答题正确率提升 +9.03–10.65pp（可选模式）

- **结论主张（严格限定在可选 `mode: "window"` 工具输出作为上下文包供模型阅读的口径，不宣称改变默认 `auto` 多轮召回表现）。** 将词法锚点扩展为去重的 3–5 句对话窗口（每行带 `[YYYY-MM-DD 星期] 说话人:` 标签），并用 LLM 重排器**按窗口整体重排精选**，产出的上下文包质量远高于单句卡片：
  - **固定检索快照 + 单轮阅读器评测（每个问题检索结果固定一致、单次无工具作答、跨家族判词 `gpt-6.2-sol` 严格一题一判）：**
    - 窗口+LLM 重排 vs 纯词法（DeepSeek 阅读器）：可答正确率 **69.35% vs 60.32%（+9.03pp，McNemar loses=6/gains=34，p = 0.00001）**，留出集 **+9.91pp（p = 0.00006）**，官方 F1 **39.67% vs 30.11%**。
    - 窗口+LLM 重排 vs 纯词法（GPT-6.2-sol 阅读器）：**70.65% vs 60.00%（+10.65pp，loses=5/gains=38，p < 0.000001）**，留出集 **+9.91pp（p = 0.00011）**，F1 **54.87% vs 48.51%**。
    - **LLM 窗口重排的独立贡献（在相同窗口构建上只切重排开关）**：`window_rr` vs 纯窗口不重排（GPT 阅读器）= **+5.48pp（loses=3/gains=20，p = 0.00049）**，留出集 **+6.31pp（p = 0.00258）**。纯窗口不加 LLM 重排相对纯词法也显著为正（GPT 阅读器 +5.16pp，p=0.00249）。
  - **在多轮自由 Agent Loop 中的诚实边界（不宣称默认多轮循环正确率提升）：** 同一 366 题单判多轮 Loop 中，纯窗口把证据完整覆盖率从 **76.1% 提升到 82.3%**、窗口+重排把 cat-5 拒答推到最高的 **92.86%**，但受模型多轮调用工具的轨迹方差影响，端到端正确率未显著超过 R3（76.13% vs 77.10%，p=0.72）。因此 `mode: "window"` **默认关闭、显式可选**，最适合“一次性消费高质量记忆上下文包”的调用方（如给子任务的简报上下文包、上下文预取汇总、主模型显式调用）。

- **证据（命令、数字、结果文件）。**
  - 检索快照生成与单轮阅读器命令：`node --experimental-strip-types /tmp/fixed-retrieval-reader.mjs all`（快照冻结于 `/private/tmp/clone-ai-win-exp/fixed-retrieval-snapshots.json`；阅读器 `temperature=0`、effort=`medium`、单次无工具作答；判词 `gpt-6.2-sol` `temperature=0`、**严格一请求一题**、`unjudged=0`）。
  - 多轮 Loop 命令（4 臂同窗、硬锁模式）：`node --experimental-strip-types /private/tmp/clone-ai-win-exp/run-arm.mjs <W0-Lexical|W1-R3-LLMRerank|W2-WinPlain|W3-WinLLMRerank>`（`deepseek-v4.1-flash` 答题、`gpt-6.2-sol` 单题判词，LoCoMo pinned sha256 `79fa87e9…`、`seed=20261223`、366 题）。
  - 仓库内脱敏报告（仅聚合指标与题号布尔判词，零数据集原文）：[`benchmark/results/memory-public/qa-window-recall-rerank-report.json`](../../benchmark/results/memory-public/qa-window-recall-rerank-report.json)。
  - 确定性检查：`npm run typecheck` 0 错误，窗口/双语/lint 单测全过，`npm run gate` PASS（`baseline unchanged`），`npm run bench:personal` 30/30 通过。

- **取舍与执行链。**
  - 取舍条目（含实测后记）：[证据小窗口检索与窗口级 LLM 重排](../architecture/trade-offs.zh-CN.md)。
  - 执行链（多轮与固定快照两种口径全部数字与负结果）：[`optimizations.zh-CN.md` 2026-12-24 窗口召回条目](optimizations.zh-CN.md)。

- **推翻条件。**
  - 默认 `CLONE_AI_WINDOW_RECALL` 继续保持关闭，除非未来在硬锁模式与单题独立判词的多轮 Loop 评测中拿到留出集 McNemar p<0.05 的正收益。若窗口输出在调用测试中违反 `secret` 过滤或跨窗去重契约，立即撤回该模式。

## 2026-12-24 — `recall_memory` 模型辅助语义召回提升留出集语义正确率（+4.51pp，McNemar p = 0.041）与官方词干 F1（+1.97pp），且拒答率零损失

- **结论主张。** 让显式 `recall_memory` 采用**内部宽词法候选池 + 模型语义选择**（默认用本机 Magpie `kimi-k3.2-flash` 重排器，在真实库存条目上校验序号；模型选中排前、原池补足到 `limit` 保留间接证据；超时/报错/缺词法锚点时严格退回 `0.2` 词法），**配合带说话人归属的邻句上下文与确定性相对时间注解**：
  - 将 LoCoMo 可答题语义正确率从 **75.48% 提升到 79.03%（+3.55pp）**，**8 段未调参留出会话语义正确率从 72.52% 提升到 77.03%（+4.51pp，配对 McNemar `b=5, c=15`，`p = 0.0414`，95% Bootstrap CI `[+0.90pp, +8.56pp]`）**；
  - **LoCoMo 官方 Porter 词干 F1 从 48.80% 提升到 50.77%（+1.97pp）**（留出集 **47.85% → 50.37%**，+2.52pp）——语义分与原词面分**同时上涨**；
  - **cat-5 拒答正确率完全保住**：总体 **92.86% → 92.86%**、留出集 **95.00% → 95.00%**（McNemar `b=1, c=1`，`p = 1.0`）；
  - **全证据凑齐率从 76.13% 提升到 83.55%（+7.42pp）**，配对 McNemar `b=6, c=29`，**`p = 0.000117`**；
  - **多跳 cat-1 语义正确率从 59.72% 提升到 68.06%（+8.34pp）**（留出集 **56.25% → 64.58%**）；
  - **主 Agent 循环少绕弯**：平均每题模型调用 **3.24 → 2.95（−9.0%）**、工具调用 **2.88 → 2.72（−5.6%）**、主循环总 token **14,674 → 14,601（−0.5%）**。
  - **第二基准交叉验证（LongMemEval 170 非弃权题，生产工具 `recallMemoriesWithMeta`）**：全证据 session 命中率 `all` **83.53% → 91.76%（+8.24pp）**、`any` **96.47% → 98.24%**，**所有题型零回退**（preference `all` 85.71% → 92.86%、multi-session `all` 66.67% → 85.42%、temporal `all` 80.85% → 89.36%），输出字符数还略降（3,740 → 3,712）。

- **证据（命令、数字、结果文件）。**
  - 完整命令（两个 worktree 内 `qa-benchmark.ts` 逐字节相同）：
    `node --experimental-strip-types /private/tmp/clone-ai-qa-round3/launch-arm.mjs before`（基线 `e6a5c0d` worktree `/private/tmp/clone-ai-baseline-e6a`，`CLONE_AI_RECALL_SEMANTIC_DEFAULT=0`）与 `node --experimental-strip-types /private/tmp/clone-ai-qa-round3/launch-r2.mjs after-r3`（R3 worktree `/private/tmp/clone-ai-mem-v3`，提交 `0af64e1` 加多查询分组标题恢复）。
  - 参数：数据集 `/private/tmp/clone-ai-public-evals/locomo-pinned.json`（sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`），`seed = 20261223`，`devQuotas = {4:16, 1:12, 2:16, 5:8}`，`holdoutQuotas = {4:10, 1:6, 2:10, 3:2, 5:5}` → 366 题（310 可答、56 道 cat-5；dev 104，8 段未调参留出 262）。答题 `my-provider/deepseek/deepseek-v4.1-flash`（`temperature: 0`，`reasoning_effort: "medium"`，`maxRounds: 8`，`maxToolCalls: 14`，`finalRoundNoTools: true`）；跨家族裁判 `my-provider/openai/gpt-6.2-sol`（`temperature: 0`，OpenAI 判 DeepSeek，绝不自家族）；内部重排器 `my-provider/moonshotai/kimi-k3.2-flash`（`temperature: 1`，`reasoning_effort: "low"`，`response_format: json_object`）。运行时：macOS arm64、Node v26.8.1、Magpie `http://127.0.0.1:3425`。
  - 结果文件：
    - Before 汇总：`/private/tmp/clone-ai-qa-round3/before/summary.json`（可答 judge 0.7548、F1 0.4880、cat-5 0.9286；留出可答 0.7252、F1 0.4785）。
    - R3 汇总：`/private/tmp/clone-ai-qa-round3/after-r3/summary.json`（可答 judge 0.7903、F1 0.5077、cat-5 0.9286；留出可答 0.7703、F1 0.5037、cat-5 0.9500）。
    - 已归档进仓库的**脱敏报告**（只含题号 ID、聚合指标与逐题布尔判词，零 LoCoMo 原话）：[`benchmark/results/memory-public/qa-model-recall-r3-report.json`](../../benchmark/results/memory-public/qa-model-recall-r3-report.json)。
    - LongMemEval 交叉验证：`/private/tmp/clone-ai-qa-round3/lme-r3-results.json`（词法 `all` 0.8353 vs auto `all` 0.9176，零题型回退）。
  - 确定性验证：`npm test` **2,174/2,174 通过**，`npm run typecheck` 0 错误，`npm run gate` PASS（`baseline unchanged`），`npm run bench:personal` **30/30 通过**（克制率 100%、0 越权）。

- **取舍与执行链。**
  - 取舍条目：[模型辅助语义召回](../architecture/trade-offs.zh-CN.md#2026-12-24--recall_memory-引入模型辅助语义召回宽词法候选池--受校验的模型重排对比纯词法与纯向量方案) 与 [召回行确定性相对时间换算](../architecture/trade-offs.zh-CN.md#2026-12-24--召回行确定性相对时间换算零模型调用)。
  - 执行链（含在到达 R3 前实测并撤回的 R1 拒答回退与 R2 只精选导致 LongMemEval 回退）：[`optimizations.zh-CN.md` 2026-12-24 条目](optimizations.zh-CN.md#2026-12-24--recall_memory-引入模型辅助语义重排留出集正确率-451ppp0041与官方-f1-197pp-双升拒答零损失)。

- **边界与推翻条件。**
  - 代价说明：端到端答题平均耗时 6.22s vs 4.23s（每题多约 2.0s，因一题内多次调用 `recall_memory` 各加一次约 1.4s 的重排往返；20 题抽查实测重排生效率 95%，1/20 超时自动退回词法）。主循环 token 不增；独立重排模型每次 `recall_memory` 约 2.5k 输入 token（前缀高度可缓存）。
  - 若线上重排 p95 时延超 12s、正常回退率超 5%，或更大/多种子复测中留出集语义收益跌破 0（`p < 0.10`），撤销默认开启（改回词法默认）。

## 2026-12-23 —— 记忆问答 Harness 修复：两个模型家族官方 F1 同涨（+5.86pp / +8.09pp），留出集语义正确率与对抗拒答双升

- **主张。** 修复生产记忆 Harness 接口（召回与推送行加发言日期标签、`queries` 并行多子查询检索、`read_source_context` 输出带说话人且优先保目标的合法 JSON、提示词简报与推送故障隔离、最后一轮强制给出回答、Charter 要求相对时间按发言日期换算且否定归属时结论先行），在不降低检索精度阈值的前提下，让**两个不同家族的模型**在 LoCoMo 官方词干 F1 上都获得显著提升，在留出集上大幅提升语义正确率与对抗拒答，并减少工具调用、消除“跑到上限没给出答案”的烂尾回合：
  - **DeepSeek V4.1 Flash（`medium` effort，`temperature=0`）：** 可答题官方词干 F1 **38.20% → 44.06%（+5.86pp，配对 Bootstrap 95% CI `[+1.08pp, +10.54pp]` 不跨 0）**，留出集 F1 **39.96% → 43.86%（+3.90pp）**。跨家族 LLM 裁判（Qwen3.8-Max v2）正确率整体 **62.35% → 67.28%（+4.93pp）**、留出集 **64.41% → 68.64%（+4.23pp）** 方向一致向好，但在 n=162 / n=118 样本量下 **McNemar 未达 0.05 显著线**（`b=16, c=8`，`p = 0.152`；留出集 `p = 0.302`——如实披露不虚报）。**cat-5 对抗拒答率从 85.71% 升到 91.07%（+5.36pp，留出集 87.5% → 92.5%）**，无任何显著回退。平均工具调用从 **5.21 降到 3.16 次（−39.4%）**，平均耗时从 **6,400 ms 降到 5,703 ms（−10.9%）**，未给出答案的异常终止（`max_turns`/`budget_exhausted`）从 **5 次降到 0 次（218/218 `completed`）**。
  - **GPT-6.2-sol（`medium` effort，`temperature=0`，同一份代码改动与同一个裁判）：** 可答题官方词干 F1 **46.75% → 54.84%（+8.09pp，95% CI `[+4.04pp, +12.36pp]`）**；**跨家族 LLM 裁判可答题正确率 50.62% → 65.43%（+14.81pp，McNemar b=30, c=6，精确 p = 0.00007）**，其中**预声明留出集正确率 48.31% → 61.86%（+13.55pp，b=22, c=6，精确 p = 0.00372）**；cat-2 时间题正确率 **44.64% → 82.14%（+37.50pp，b=23, c=2，p = 0.00002）**；**cat-5 对抗拒答率从 78.57% 升到 89.29%（+10.72pp，b=6, c=0，精确 p = 0.031）**；正常完成率 **215/218 → 218/218（100%）**。平均 token 从 6,135 升到 8,346（+36%，来自并行子查询展开，低于 40% 推翻阈值）。
- **证据。**
  - 测量工具：`npm run bench:memory-qa`（`benchmark/memory-public/live/qa-benchmark.ts`），LoCoMo 分层抽样种子 `20261223`（共 218 题：dev `conv-47/48` 60 题、未调参 8 段留出会话 158 题；可答题 162 题，cat-5 对抗题 56 题单列不混分母）。运行器强制答题与裁判不同模型家族（裁判为 `my-provider/qwen/qwen3.8-max`，答题为 `my-provider/deepseek/deepseek-v4.1-flash` 与 `my-provider/openai/gpt-6.2-sol`），同时计算官方 Porter 词干 F1（`task_eval/evaluation.py` 移植）与跨家族语义判词，证据覆盖按 gold 原话文本是否进入模型输入计算（不用 `dia_id` 子串）。完整命令、Provider、effort、评分参数与机器备注见执行日志的 `Benchmark run` 块。
  - 结果文件（仅含合规聚合指标、题号与布尔判词，不含任何 CC BY-NC 对话原文）：`benchmark/results/memory-public/qa-stratified-r4-report.json`（含 `before-fixed-ds`、`after-r4-ds`、`before-fixed-gpt`、`after-r4-gpt`，以及 `after-fixed-ds`/`after-fixed-gpt`/`after-r3-ds` 负向对照，和 `pairedBeforeVsR4DeepSeek`/`pairedBeforeVsR4Gpt` 配对统计）。本地逐题原始轨迹（未提交）位于 `/private/tmp/clone-ai-qa-instrument/results/{before-fixed-ds,after-r4-ds,before-fixed-gpt,after-r4-gpt}/`。零模型检索基准 `recallAll@10` 与 `trapInTop4Rate` 与修改前逐字节一致（`locomo-zero-model-qa-before.json` 对比 `locomo-zero-model-qa-after.json`）。契约与单元测试：`test/source-readback-budget.test.ts`（5 条）、`test/memory-recall-dates-floor.test.ts`（6 条）、`test/memory-prompt-isolation.test.ts`（3 条）、`test/memory-qa-benchmark.test.ts`（5 条）及 `test/agent-loop.test.ts` 新增用例——均验证在基线 `1005efe` 上失败、在修复后通过；`npm run typecheck`、`lint:tests`、`gate` 与 `product:check` 全部通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--记忆问答正确率先把测量仪器偏差与真实-harness-缺陷分开再做优化) · [第二轮与 minRatio 撤回取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--记忆问答取舍修订minratio-放宽因损害对抗拒答被触发推翻条件撤回) · [执行链与 Benchmark run](optimizations.zh-CN.md#2026-12-23--记忆问答正确率攻关校准测量仪器修复-harness-缺陷撤回-minratio-放宽的消融实录)。

## 2026-12-23 —— 检索归属软加分提升 held-out 完整证据覆盖（+2.22pp）并降低 top-4 诱饵率（−13.96pp）

- **主张。** 在 `MemoryEntry` 持久化可选 `speaker` 并在查询点到该 speaker 时加只加不扣的 `SPEAKER_MATCH_BOOST`（`0.2`），在从未用于调参的 LoCoMo holdout（1,126 题、8 段未调参会话）上把完整证据召回 `recallAll@10` 从 **56.57% 提升到 58.79%（+2.22pp）**，同时在同一 holdout 上把 category-5 对抗诱饵进入 top-4 的比例（`trapInTop4Rate`）从 **57.26% 降到 43.30%（−13.96pp）**——全程**零模型调用**，本地 `recall` 平均耗时基本持平（15.79ms → 16.32ms）。全量 1,444 道非对抗题 `recallAll@10` 从 **56.23% 升至 58.59%**、`trapInTop4Rate` 从 **56.95% 降到 42.60%**。无 `speaker` 的存量记忆在 LongMemEval 500 题上行为与基线**完全一致**。
- **证据。** 命令 `npm run bench:memory-public -- --data <locomo10.json> --out <file>`（零模型调用；`minRatio=0.2`、`maxResults=[6,10,16]`、`seed: 0`、LoCoMo `locomo10.json` sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`，`speaker` 传该发言说话人）。结果文件 `benchmark/results/memory-public/locomo-before-4f72d6c.json` 与 `locomo-after-speaker.json`：全量 `recallAll@10` 0.5623→0.5859、`recallAll@6` 0.5132→0.5353、`trapInTop4Rate` 0.5695→0.4260、`trapInTop10Rate` 0.6726→0.5247；holdout `recallAll@10` 0.5657→0.5879、`recallAll@6` 0.5160→0.5409、`trapInTop4Rate` 0.5726→0.4330。LongMemEval 回归（`--granularity session --max-results 10 --context`，归档 `benchmark/results/memory-public/longmemeval-after-speaker-regression.json`）聚合指标与 `4f72d6c` 逐项相同（recallAny@1 82.8%、recallAll@10 90.2%、偏好上下文命中 73.3%）。单元测试 `test/memory-speaker-snippets.test.ts`（5/5）验证 SQLite/frontmatter 往返、软加分排序和显式 `undefined` 清空。**必须与主张一起保留的局限**：(1) 收益依赖 `speaker` 元数据（部分旧记忆没有该字段）；(2) holdout 的邻居并集 `readbackEvidenceAllAt16` 因根条目变化从 68.12% 微降至 65.99%；(3) 40 道对抗题的实模型 A/B（80 题次、`deepseek-v4.1-flash`、相同自然提示）中最终回答的诱饵断言率从 **38.75% 降到 27.5%**，但配对 McNemar `b=16, c=7`、**精确 p = 0.093（α=0.05 下不显著）**。因此本成果条目只主张**确定性的检索层改善**，不主张端到端抗对抗答题正确率已被证明提升。
- **取舍与链路：** [Trade-off](../architecture/trade-offs.zh-CN.md#2026-12-23--对话记忆显式标注说话人主体归属以压制同名对抗诱饵) · [执行链与 Benchmark run](optimizations.zh-CN.md#2026-12-23--检索归属speaker软加分在提升完整证据覆盖的同时压制同名对抗诱饵)。

## 2026-12-23 — 闭环 computer-use：Clone AI dev 1/12→12/12、hard 0/12→12/12、Extreme 一致性 pass^k 达 1.0

- **主张：** 在完全相同的模型（`my-provider/deepseek/deepseek-v4.1-flash`，effort `high`）和完全相同的纯像素工具集上，通过“显式开启已声明的交互式 MCP 工具并透传真实参数 Schema + 纳入图像指纹的双轨无进展判据 + 视觉工作记忆保留”这一架构优化，Clone AI 闭环 computer-use pass@1 从 dev **1/12 提升到 12/12**、hard **0/12 提升到 12/12**，并在 12 道 Extreme 题上取得 **pass@1 12/12、repeat=2 一致性 `pass^k` = 1.0**（准确率、相关性、幻觉、格式、安全五个维度 24 次尝试全部通过）；同模型下优于 Pi（dev 8/12、hard 9/12、extreme 9/12），与 Codex（dev 12/12、extreme 12/12）持平。
- **证据：** 完整命令、模型/effort、数据集版本与评分参数见下方链接的执行链路日志；结果 JSON 文件位于 `benchmark/results/computer-use/`（dev before `computer-use-clone-ai-2026-12-23T04-34-47-266Z.json`、dev after `computer-use-clone-ai-2026-12-23T05-33-27-238Z.json` (repeat=2, pass^k=1.0, p50 9.9s)、hard before `...04-39-41-913Z.json`、hard after `...05-20-39-066Z.json`、extreme repeat=2 `...05-24-47-418Z.json`）；全仓 `npm test` 2059/2059 通过，`verify.mjs` 36/36 参考解校准通过。
- **链接：** [取舍条目](../architecture/trade-offs.zh-CN.md#2026-12-23--主-agent-获得显式声明的交互式工具真实参数-schema-与过期截图裁剪) · [执行链路](optimizations.zh-CN.md#2026-12-23--闭环-pixel-computer-use-评测集与主-agent-交互式工具架构优化)。

## 2026-12-23 —— 双时间记忆解析与临时覆盖到期自动回退

- **主张。** 把世界中生效的 `validFrom` 与系统获知的 `recordedAt` 分离、持久化 `supersededBy` 并推迟未来预告的退休动作后，记忆可以沿两个时间轴（`effectiveAt`、`knownAt`）经 `resolveTemporal`/`resolveAt` 解析；带 `expiresAt` 的临时覆盖到期后还会自动恢复被压掉的长期安排。在移植自 5-2 的四时间点向量上，双时间查找对 `(06-12, 06-12)`、`(06-12, 06-20)`、`(06-17, 06-20)`、`(06-20, 06-20)` 分别给出 **10min / 12min / 10min / 25min**——而“最近收到优先”规则会在 6/20 错选 `12min` 而不是 `25min`。在真实 Store 治理流程中：未来 `validFrom` 预告既不提前归档今天的活跃项也不在到期前进普通 `recall`；临时覆盖到期后长期前驱不再卡在 `archived` 不可召回；未决项永不覆盖正式条目。
- **证据。** 命令 `node --experimental-strip-types --test test/memory-temporal.test.ts test/memory-explicit-supersede.test.ts test/memory-governance.test.ts` → **33/33 通过**（0 次模型调用，`provider: "no provider"`；在 tmpdir 上使用真实 `MdMemoryStore`、`MemoryGovernance` 和 SQLite Journal）。`test/memory-temporal.test.ts` 覆盖全部 8 组确定性用例：日边界辅助函数、`resolveTemporal` 上的 5-2 向量（`recordedAt` 控制获知、`validFrom` 控制生效）、临时过期回退且手动归档不进 `chain`、SQLite + `.md` front matter 往返与显式 `undefined` 清空（重开 Store 后 `supersededBy`/`validFrom`/`unresolved` 在库中为 NULL，`recordedAt` 在更新后保留）、端到端 `expireDue` 将长期项恢复为 `active`（`memory.restored` 且 `reason: "override_inactive"`）并召回、未来 `validFrom` 经 `expireDue` 生效（`reason: "retired"`）、未决不进入 `value`/`chain`、已决定 promote 消解匹配未决项且可 undo。基线 `2d8f1ee` 无 `validFrom`/`resolveAt`，promote 时只要目标 active 就不看未来 `validFrom` 直接归档。结果记录：测试运行器 stdout TAP 汇总（`tests 33 / pass 33 / fail 0`）与确定性测试源码 `test/memory-temporal.test.ts`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--双时间记忆解析validfrom--recordedat与临时覆盖到期自动回退) · [执行链路与 Benchmark run](optimizations.zh-CN.md#2026-12-23--双时间记忆解析与临时覆盖到期自动回退)。

## 2026-12-23 —— 提炼 few-shot 契约、未决生命周期与逐字 quote 校验

- **主张。** 采用独立对话提炼 prompt、4 个与测试话题不重叠的跨领域 few-shot（咖啡/陶艺/跑步/游泳）、显式 `unresolved` 不取代与已决定 promote 消解生命周期、对照所引证据的逐字 `quote` 校验、Related 记忆召回补齐后函数式渲染的 `promptOverride`，以及带 Journal 审计的校验丢弃记录，使封存话题实模型对话提炼从 **12/15 (80.0%) 提升到 15/15 (100.0%)**——并在**两次独立最终运行中都达到 15/15**——模型调用次数保持 **17 次不变**（总 token 从 16,228 升到 22,037 / 22,420，约 +35% 来自 4 个 few-shot）。
- **证据。** 命令 `node --experimental-strip-types benchmark/memory-public/live/mining-ab.mjs before <baseline-repo> <after-repo> <outDir>` 与 `... after <baseline-repo> <after-repo> <outDir>`，其中基线仓库 `/private/tmp/clone-ai-base-2d8f1ee`、改后仓库 `/private/tmp/clone-ai-memory-feya`。模型 `my-provider/deepseek/deepseek-v4.1-flash`（Magpie `http://127.0.0.1:3425`），`temperature: 0`、`reasoning_effort: low`、`max_tokens: 2048`；owner 模拟批准直接走 `governance.promote`；数据集为 8 个封存话题 / 19 轮对话 / 15 个确定性检查点（薄荷浇水、钢琴/室友第三方、后端端口、猫改名、茶叶预算、十一旅行未决、博客引用、吉他课改时间，均与 few-shot 话题不重叠）。Before 结果文件 `benchmark/results/memory-public/live-mining-ab-before.json`：**12/15**、17 次调用、16,228 tokens、33,047 ms。After 结果文件 `benchmark/results/memory-public/live-mining-ab-after.json`（两次独立最终运行）：**15/15**、17 次调用、22,037 与 22,420 tokens、墙钟约 40.6–45.6 s。确定性检查：`memory-temporal` + `memory-explicit-supersede` + `memory-governance` **33/33**（7 个记忆/编排测试合并运行 **65/65**）。**局限：** 仅 15 个检查点、单一 flash 模型，未跨模型家族复现、不做严格统计显著性宣称（n=15 下 McNemar 功效不足）。中间未采用版本（静态 `promptOverride` 组装时序 bug 10/15 → 函数修复 14/15 → 加未决消解 15/15）只记在优化日志执行链路中，不作为成果数字。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--未决事项以-unresolved-隔离且永不取代已决定记忆先-few-shot-后微调不微调优先) · [执行链路与 Benchmark run](optimizations.zh-CN.md#2026-12-23--提炼-few-shot-契约未决生命周期与逐字-quote-校验)。

## 2026-12-23 —— 去停用词 IDF 检索打分提升 LongMemEval 与 LoCoMo 召回

- **主张。** 召回分母去掉停用词、按 IDF 加权实词覆盖、批量计算余弦文档范数并支持英文复数词形后，LongMemEval S cleaned 的 recallAny@1 从 **76.6% 升至 82.8%（+6.2pp）**、recallAll@5 从 **74.3% 升至 81.9%（+7.6pp）**、ndcg@10 从 **81.5% 升至 88.1%（+6.6pp）**、上下文命中 overall 从 **91.7% 升至 95.5%**（preference 上下文命中 **53.3% → 73.3%**，+20.0pp）；在公开 LoCoMo（`locomo10`，1,444 道非对抗 cat 1/2/4 题）上 recallAll@10 从 **42.17% 升至 56.23%（+14.06pp）**——其中在**从未用于规则调参的 8 段 held-out 对话（1,126 题）上从 42.72% 升至 56.57%（+13.85pp）**——同时**降低**平均本地召回延迟（**23.56 ms → 15.65 ms**），全程**零模型调用**。
- **证据。**
  - LongMemEval 命令 `node --experimental-strip-types benchmark/long-memory-eval.ts --data <longmemeval_s_cleaned.json> --granularity session --max-results 10 --context`（`minRatio=0.2`、`maxResults=10`、`no provider`、500 题 = 470 非弃权 + 30 弃权）。结果文件 `benchmark/results/memory-public/longmemeval-baseline-2d8f1ee.json`（原始路径 `/private/tmp/clone-ai-base-2d8f1ee/benchmark/results/longmemeval-longmemeval_s_cleaned-session-r10-m0.2-2026-12-23T04-03-47-019Z.json`）与 `benchmark/results/memory-public/longmemeval-after-continuity.json`（原始路径 `/private/tmp/clone-ai-memory-feya/benchmark/results/longmemeval-longmemeval_s_cleaned-session-r10-m0.2-2026-12-23T04-42-23-109Z.json`）：recallAny@1 76.6% → 82.8%、recallAny@5 91.7% → 96.0%、recallAny@10 94.9% → 97.7%、recallAll@5 74.3% → 81.9%、recallAll@10 84.7% → 90.2%、ndcg@10 81.5% → 88.1%；上下文命中 overall 91.7% → 95.5%、preference 53.3% → 73.3%、assistant 85.7% → 100.0%、temporal 92.1% → 94.5%、knowledge-update 98.6% → 100%；**multi-session 上下文命中 96.7% → 95.9%（−0.8pp，小幅下降如实保留）**。弃权题平均 top score 0.81 → 0.55，非弃权 0.86 → 0.63（top score 分布仍重叠，`noMatchRate` = 0）。
  - LoCoMo 命令 `node --experimental-strip-types benchmark/memory-public/run.ts --data <locomo10.json>`（数据集 `locomo10.json` sha256 `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`，`granularity=turn`、`maxResults=[6,10,16]`、`minRatio=0.2`、`readbackNeighbors=1`、`readbackMaxItems=24`、`seed=0`、`no provider`）。结果文件 `benchmark/results/memory-public/locomo-before-2d8f1ee.json`（原始 `/private/tmp/clone-ai-public-evals/results/locomo-runner-before.json`）与 `benchmark/results/memory-public/locomo-after-continuity.json`（原始 `/private/tmp/clone-ai-public-evals/results/locomo-runner-after.json`）。全量 1,444 非对抗题：recallAll@6 37.12% → 51.32%、recallAll@10 42.17% → 56.23%、recallAll@16 46.75% → 61.15%、readbackEvidenceAllAt16 46.75% → 69.25%。Held-out（8 段未调参会话、1,126 题）：recallAll@6 37.57% → 51.60%、recallAll@10 42.72% → 56.57%、recallAll@16 47.42% → 60.57%、readbackEvidenceAllAt16 47.42% → 68.12%。延迟均值 23.56 ms → 15.65 ms（p50 23.36 → 15.47 ms，p95 33.90 → 22.71 ms）。LongMemEval preference 切片只有 n=30 题，+20.0pp 视为方向性信号而非大样本结论。
  - **局限 / 负向副作用（必须与主张一起保留）：** 检索覆盖率提高的同时，也提高了检索出 LoCoMo **category 5 对抗诱饵句**的比例——在 `benchmark/memory-public/run.ts` v1 下，446 道 cat 5 题的 `trapInTop4Rate` 从 **39.01% 升至 56.95%**（`holdout` **39.66% → 57.26%**；较早的 `locomo-store-bench.mts` harness 运行也观察到约 36.1% → 约 54–55%）。这里提升的是**检索覆盖率**，**不是**对抗拒答能力：主语归属与诱饵排除依赖逐字原话回读（`read_source_context`）与回答层核对，本条目**不宣称**解决对抗拒答问题。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--召回按去停用词实词与-idf-覆盖排序promptoverride-接收补齐后的-related-记忆已决定项消解匹配的未决项) · [执行链路与 Benchmark run](optimizations.zh-CN.md#2026-12-23--去停用词-idf-检索打分提升-longmemeval-与-locomo-召回)。

## 2026-12-23 —— 滚动条轨道几何定位解决菜单自动滚动触发题

- **主张。** `scrollbar_track_point` 解决了提示词规则 4 次尝试全部失败的菜单自动滚动触发题，返回 `[395, 649]`，落在未改标注框 `[392.7..397.4, 631.8..664.9]` 内，并在完整 live brutal 中以 **2/2** 通过（**19/20 hit@1，95%**），同时在其余 563 条上游 OSWorld-G 指令上零误预检。
- **证据。** 在最新 `main` + 本分支上的完整 repeat=2：`benchmark/results/grounding/grounding-clone-ai-2026-12-23T02-59-11-131Z.json`——hit@1 **19/20（95%，CI 0.764–0.991）**，尝试 36/40（90%），p50 6.0 秒；`Dd5jH9nufm` 两次均为 `[395,649]`。`test/scrollbar-track-point.test.ts` 在合成 PNG 和真实截图上均通过且不依赖 Tesseract。`parseTrackTriggerDirection` 在全部 564 条上游指令中只匹配 `Dd5jH9nufm-0` 与 `Dd5jH9nufm-1`。完整 `npm test`：**2048/2048**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--菜单自动滚动触发区使用滚动条轨道几何) · [执行链路](optimizations.zh-CN.md#2026-12-23--滚动条轨道几何定位菜单自动滚动触发区)。

## 2026-12-22 —— 评测资产审计暴露 345 条用例的方法论元数据缺口

- **主张。** `npm run eval:audit` 按成文方法论检查每个 benchmark manifest 与 gate fixture：必填字段、重复 id/prompt、8-gram Jaccard ≥ 0.6 近似重复、分桶/难度覆盖、来源、固定/轮换切分与建议题量档位。只读，且只有结构错误才非零退出。
- **证据。** `node --experimental-strip-types --test test/eval-methodology.test.ts` → **7/7**；`node --experimental-strip-types scripts/eval-audit.mjs` → **exit 0**，21 文件 / 19 数据集 / 345 条用例 / **0 错误 / 913 警告 / 21 信息**（345 缺分桶、345 缺难度、146 缺来源、43 规范化后重复 prompt、19 未声明固定/轮换切分、15 缺数据集元数据）；`--strict` 按设计 exit 1。完整 `npm test` → **2045/2045**；typecheck、lint:tests（250 文件）与 gate 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— Worker 调用契约规则解决最后一道真实任务回放题

- **主张。** 在 Worker 执行契约中加入通用调用契约规则（`7b47196`）后，Worker 保持了 `_search_slices` 的 `(hits, total)` 元组而未改用自定义包装；把本地 PIT oracle 中未声明的 `keep_alive == "1m"` 放宽为任意合法 Elasticsearch 时长后，`kb-slices-pit-pagination` **12/12 resolved**（85 次模型调用、2,209,607 ms、1,379,941 tokens）。22 例 MiniMax-M4 真实任务回放跨运行时累计 **22/22**（2026-12-17 延续 14 题、2026-12-19 重跑 7 题、本次 `7b47196` 1 题）。
- **证据。** 运行命令 `CLONE_AI_REPLAY_RUNTIME=/private/tmp/kb-contract-20261222/runtime CLONE_AI_BENCH_MODEL=my-provider/minimax/MiniMax-M4 CLONE_AI_BENCH_MAX_COMPLETION_TOKENS=32768 CLONE_AI_BENCH_SEED=20261214 CLONE_AI_BENCH_TEMPERATURE=0 CLONE_AI_WORK_ORDER_MAX_DURATION_MS=3600000 CLONE_AI_BENCH_MAX_CALLS=160 node --experimental-strip-types run_kb_case.mjs kb-slices-pit-pagination 3600 max`；原始检出干净、0 越界改动。旧 oracle 判分 **0/12**（全部触发 `assert keep_alive == "1m"`，Worker 用 `"2m"`）；仅把副本中 `2m`→`1m` 后 **12/12**；修正后 oracle `4bf5c8509cc4ae8eec989ee190e4bd07aadca8c4789953e539b63690bcdd4084` 的控制组：`before` **0/12**、`known` **12/12**、候选 **12/12 resolved**。记录：`.clone-ai/benchmark/minimax-m4-real-tasks-20261222-kb/`（`report.json`、`grades/`、`controls/`、`manifest.20261222-pit-keepalive.json`、`benchmark-run.md`）。确定性检查：`test/worker-brief.test.ts` / `native-agent-worker.test.ts` / `main-agent-prompt-briefing.test.ts` **55/55**；完整 `npm test` **1795/1795**、`npm run typecheck`、`npm run gate` PASS、`npm run lint:tests` 220 文件 clean。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md)（调用契约、PIT keep-alive）· [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— Companion HTTP 读取共享一份增量运行时视图

- **主张。** 让 `/api/dashboard`、`/api/sessions/:id`、`/api/situation`、`/api/health`、审批检查等读取共享一份增量刷新的 `RuntimeViewCache` 后，每次轮询不再重放整本 journal：12 接口刷新轮在 3,740 条事件下从 **35.58 ms 降到 10.10 ms**，在 7,990 条事件下从 **115.01 ms 降到 12.75 ms**；`/api/sessions/:id` 从 12.05/46.51 ms 降到 1.80/1.76 ms；`/api/dashboard` 从 13.17/47.82 ms 降到 2.37/3.30 ms。130 次 dashboard 轮询后的 RSS 从 304.2/260.0 MB 降到 200.8/219.1 MB，静置 10 秒后从 278.1/257.8 MB 降到 100.1/145.5 MB；UI 7 秒后台轮询的 DOM 变更从 30 次降到 0 次。
- **证据。** 新增 `src/core/runtime-view-cache.ts` 与 `test/runtime-view-cache.test.ts`（5/5）；companion + situation 套件 126/126；UI 测试 61/61；完整 `npm test` 1797/1797、`npm run typecheck`、`npm run gate` PASS、`npm run lint:tests` 220 文件 clean。测量方法与原始输出：`.clone-ai/benchmark/perf-20261222/`（`README.md`、`base-3740.json`、`patched-3740.json`、`base-7990.json`、`patched-7990.json`、`ui-mutations-base.txt`、`ui-mutations-patched.txt`）；在复制的数据目录上用 `startCompanionServer` 隔离运行，合成全终态 journal 含 3,740 与 7,990 条事件，macOS arm64 M5 Pro，Node 26.8.1，无 Provider。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md)（增量运行时视图）· [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 存储治理回收 469.8 MB 陈旧 checkpoint

- **主张。** 存储策略与清扫器给 clone home 的派生数据设了上限。在所有者 `~/.clone` 上，清扫删除了 4 个来自终态失败 Run（2026-11-18）的 checkpoint，回收 **469.8 MB**，`du -sh ~/.clone` 从 **733 MB 降到 228 MB**；Journal、记忆、配置、审计与回合记录未受影响；非终态 Run 的 checkpoint 受保护，删除前可 dry-run。
- **证据。** `test/storage-governance.test.ts` **7/7**；完整 `npm test` **1799/1799**；`npm run typecheck`；`npm run gate` PASS；`npm run lint:tests` 220 文件 clean。实测：`npm run storage -- report` → 687.8 MB；`npm run storage -- sweep --dry-run` → 4 项 / 469.8 MB；`npm run storage -- sweep` → 回收 469.8 MB 并写入 `~/.clone/storage-governance.json`；`du -sh ~/.clone` → 228 MB；`ls ~/.clone/checkpoints` → 0 项。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md)（派生存储保留）· [执行链路与 Benchmark run](optimizations.zh-CN.md) · [使用说明](../usage/storage-governance.zh-CN.md)。

## 2026-12-23 —— 竖向手柄检测把 brutal grounding 提升到 18/20

- **主张。** 通过亮色箭头间隙配对共线中灰段的只读像素检测器，把 brutal grounding 从 **17/20 hit@1（85%）**、**33/40 尝试（82.5%）**提升到 **18/20（90%）**、**35/40（87.5%）**，两个面板手柄题从 **0/2 提升到 2/2**，且 hard/development 的手柄预检触发为 0。
- **证据。** Brutal 之后：`benchmark/results/grounding/grounding-clone-ai-2026-12-23T02-06-42-179Z.json`——18/20，95% CI 0.699–0.972；尝试 35/40，CI 0.739–0.945；格式 40/40；全过率 85%；方差 0.096875；超时 0；p50 6,532 ms。手柄坐标 `[1514,593]` 与 `[1514,612]` 都在未改标注框内。聚焦测试 20/20。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-22--窄竖向手柄使用确定性像素几何) · [执行链路与 Benchmark run](optimizations.zh-CN.md#2026-12-23--成对中灰竖向手柄检测把-brutal-grounding-提升到-1820)。

## 2026-12-23 —— 严格表格预检消除 13 个上游误触发

- **主张。** 在全部 **564** 条上游 OSWorld-G 指令上审计，非表格自动预检匹配从 **13 降为 0**，只保留 **3** 道真实行列标签题，并修复 `column A is 42` 被误解析为单元格 `IS42` 的问题。
- **证据。** `shouldAutoResolveTableLabel` 在 564 条上游指令上的审计结果；`parseTableCellReference("Select the row where the value in column A is 42")` 现在返回 `undefined`；真实 Tesseract 仍在 brutal 表格标签题的未改标注框内命中。完整 `npm test` **1813/1813**，typecheck、lint、gate 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--电子表格标签预检要求显式表格语法) · [执行链路](optimizations.zh-CN.md#2026-12-23--严格表格预检消除-13-个上游误触发)。

## 2026-12-22 —— 确定性电子表格标签把 brutal grounding 提升到 17/20

- **主张。** OCR-backed 整行/整列选择、值行定位与具名列标题把 brutal grounding 从 **16/20 hit@1（80%）**、**30/40 尝试（75%）**提升到 **17/20（85%）**、**33/40（82.5%）**，格式 **40/40**、超时 **0**，p50 从 **9.4 秒降到 7.4 秒**。
- **证据。** Brutal 之后：`benchmark/results/grounding/grounding-clone-ai-2026-12-22T16-41-30-287Z.json`——17/20，95% CI 0.640–0.948；尝试 33/40，CI 0.681–0.913；全过率 80%；方差 0.131875。真实 OCR 对值行返回 `[90,478]`、对 `Apr Column` 返回 `[458,256]`，都在框内；`Apr Column` 定向 5/5。静态审计确认 hard/development 中没有自动标签预检。聚焦测试 18/18；完整套件/typecheck/lint/gate 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-22--电子表格行列标签使用确定性-ocr) · [执行链路与 Benchmark runs](optimizations.zh-CN.md#2026-12-22--确定性电子表格标签把-brutal-grounding-从-1620-提升到-1720)。

## 2026-12-22 —— 硬超时结算消除十五分钟 benchmark 挂起

- **主张。** 超时的 benchmark 子进程现在即使没有 `close` 事件，也会在配置上限结算；该尝试记录为 `timedOut`，不会把 190 秒上限悄悄拉长到 **920,620 ms**。
- **证据。** `test/benchmark-child-process.test.ts` **2/2** 证明正常 output-tail 结算与 close 前超时结算、只产生一个结果、调用 SIGKILL 与 `unref`。修复前的真实 grounding 尝试无工具、无坐标，记录了 920,620 ms。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-22--benchmark-硬超时不再等待-close) · [执行链路](optimizations.zh-CN.md#2026-12-22--硬超时结算消除十五分钟-benchmark-挂起)。

## 2026-12-22 —— 边缘感知指引把 brutal grounding 提升到 16/20

- **主张。** 针对面板边缘、方向滚动、行列标题选择与具名列标题的条件式图片指引，把 brutal grounding tier 从 **14/20 hit@1（70%）**、**29/40 尝试（72.5%）**提升到 **16/20（80%）**、**30/40（75%）**，同时开发集保持 **20/20**。
- **证据。** Brutal 之后：`benchmark/results/grounding/grounding-clone-ai-2026-12-22T10-25-14-468Z.json`——16/20，95% CI 0.584–0.919；尝试 30/40，CI 0.598–0.858；格式 39/40；全过率 70%；方差 0.1625。Brutal 之前：`grounding-clone-ai-2026-12-22T09-59-30-247Z.json`——14/20、29/40、全过率 65%。开发集：`grounding-clone-ai-2026-12-22T10-38-48-170Z.json`——**20/20**。一次完整 hard 采样为 17/20，但对两条变化 prompt 的受控 5 次 A/B 中，冻结基线与本版本都是 **9/10**。完整测试 **1805/1805**，typecheck、lint、gate 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-22--图片指引区分边缘控件与表头) · [执行链路与 Benchmark runs](optimizations.zh-CN.md#2026-12-22--边缘感知指引把-brutal-grounding-从-1420-提升到-1620)。

## 2026-12-22 —— Finder 类似最小 PATH 下也能解析本地 OCR Tesseract

- **主张。** `table_cell_point` 不再依赖开发 shell 的 PATH：只有 `/usr/bin:/bin` 时，解析器可找到 `/opt/homebrew/bin/tesseract`；显式 `CLONE_AI_TESSERACT_BIN` 具有权威性，不可执行时会明确失败。
- **证据。** 聚焦图片/OCR 测试 **11/11**；完整 `npm test` **1804/1804**；`npm run typecheck`；`npm run lint:tests` **221 文件 clean**；`npm run gate` **PASS** 且基线未变。最小 PATH 下直接调用解析器返回 `/opt/homebrew/bin/tesseract`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-22--本地-ocr-不依赖-gui-path-查找-tesseract) · [执行链路](optimizations.zh-CN.md#2026-12-22--finder-safe-tesseract-解析保持本地-ocr-可用)。

## 2026-12-22 —— OCR-backed 表格单元格把 hard grounding 提升到 19/20

- **主张。** 确定性的本地 OCR 表格单元格解析把 hard grounding tier 从 **18/20 hit@1（90%）**、**34/40 尝试（85%）**提升到 **19/20（95%）**、**37/40（92.5%）**；UWWK 两次都以 `[814,769]` 命中，开发集达到 **20/20 hit@1、40/40 尝试**。
- **证据。** Hard 之后：`benchmark/results/grounding/grounding-clone-ai-2026-12-22T09-19-14-062Z.json`——19/20，95% CI 0.764–0.991；尝试 37/40，CI 0.801–0.974；格式 40/40；平均 12.1s、中位 9.4s；工具错误 0。Hard 之前：`grounding-clone-ai-2026-12-22T06-23-55-624Z.json`——18/20、34/40。开发集之后：`grounding-clone-ai-2026-12-22T09-29-28-790Z.json`——20/20、40/40、格式 40/40、工具错误 0。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 查询感知图片指引把 hard grounding 从 15/20 提升到 18/20

- **主张。** 查询感知的空间语言指引把 hard grounding tier 从 **15/20 hit@1（75%）**、**32/40 尝试（80%）**提升到 **18/20（90%）**、**34/40（85%）**，同时不改变无关图标题的 prompt。该次开发集采样为 **19/20 hit@1**；受控 5 次 X85 A/B 中基线与指引版都是 **4/5**，因此该差异是波动，不是因果回退。
- **证据。** Hard 之后：`benchmark/results/grounding/grounding-clone-ai-2026-12-22T06-23-55-624Z.json`——18/20，95% CI 0.699–0.972；尝试 34/40，CI 0.709–0.929；格式 39/40；平均 13.9s、中位 8.4s。Hard 之前：`grounding-clone-ai-2026-12-22T04-05-41-444Z.json`——15/20、32/40、格式 40/40。开发集之后：`grounding-clone-ai-2026-12-22T06-14-10-909Z.json`——19/20、尝试 39/40、格式 40/40、平均 10.3s。X85 A/B：基线 `grounding-clone-ai-2026-12-22T06-39-20-199Z.json` 与指引版 `grounding-clone-ai-2026-12-22T06-40-51-095Z.json` 都是 4/5。确定性检查：`npm test` **1800/1800**、typecheck、lint:tests 220 文件、gate PASS。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 64 px 紧裁剪把 hard grounding 从 13/20 提升到 15/20，开发集 hit@1 不回退

- **主张。** 允许显式 `view_image` 裁剪小到 64 px，并要求对小于 20 px 的目标做第二次紧裁剪核验后，20 题 hard grounding tier 在 repeat 2 下从 **13/20 hit@1（65%）**、**25/40 次尝试（62.5%）**提升到 **15/20（75%）**、**32/40（80%）**；工具错误降到 0，hard 平均耗时从 16.8s 降到 14.9s。开发集 hit@1 保持 **20/20**。
- **证据。** Hard 之后：`benchmark/results/grounding/grounding-clone-ai-2026-12-22T04-05-41-444Z.json`——hit@1 **15/20**，95% Wilson 区间 0.531–0.888；尝试 **32/40（80.0%，CI 0.652–0.895）**；全过率 75%；格式 40/40；中位 8.5s、平均 14.9s；工具错误 0。Hard 之前：`grounding-clone-ai-2026-12-22T03-30-46-292Z.json`——13/20、25/40、全过率 55%、工具错误 1。开发集之后：`grounding-clone-ai-2026-12-22T04-12-28-068Z.json`——hit@1 **20/20（CI 0.839–1.000）**，尝试 38/40（95%），平均 8.8s，中位 6.0s，工具错误 0；之前：20/20 hit@1、39/40 尝试、平均 10.0s、中位 6.4s。确定性检查：`npm test` **1800/1800**、typecheck、`lint:tests` 220 文件、`gate` PASS。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— `view_image` 把 OSWorld-G grounding 从 11/20 提升到 20/20

- **主张。** Clone AI 每回合只读的 `view_image` 裁剪/放大 harness 把 20 题 OSWorld-G 切片的视觉定位从 **11/20 hit@1（55%）** 提升到 **20/20（100%）**，repeat 2 的尝试级从 **20/40（50%）** 提升到 **39/40（97.5%）**，同时不放宽标注框、不授予文件系统访问。原始单轮模式仍可通过 `--no-image-tools` 使用。
- **证据。** 命令 `node benchmark/grounding/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --image-tools --repeat 2 --out benchmark/results/grounding`；结果 `benchmark/results/grounding/grounding-clone-ai-2026-12-22T02-44-52-544Z.json`：hit@1 **20/20**，95% Wilson 区间 0.839–1.000；尝试级 **39/40（97.5%，CI 0.871–0.996）**；格式 **40/40**；全过率 **95%**；中位 **6.4 秒**、平均 **10.0 秒**；38/40 次尝试使用过 `view_image`，平均 **1.35** 次调用，**0** 次工具错误。同切片同重复次数的之前结果（`benchmark/results/grounding/grounding-clone-ai-2026-12-21T07-17-54-449Z.json`）：hit@1 **11/20（55%，CI 0.342–0.742）**，尝试级 **20/40（50%）**，全过率 **45%**。确定性检查：`npm test` **1799/1799**、`npm run typecheck`、`npm run lint:tests`（220 文件）、`npm run gate` **PASS**（基线未变）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-23 —— 抽屉选择器与主题变量修复后 browser e2e 通过 21/21

- **主张。** 把三处抽屉关闭选择器改为 `#workbench-drawer-close` 并把审计行硬编码浅色换为主题变量后，`browser:e2e` 从 **18/21 提升到 21/21**，未放宽任何断言。
- **证据。** 命令 `CLONE_AI_CHROME_NO_SANDBOX=1 npm run browser:e2e` 本地输出 **OK (21/21 checks)**；此前 `main` CI 为 18/21（`51231383548`）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--browser-e2e-定位抽屉关闭按钮并使用主题颜色变量) · [执行链路](optimizations.zh-CN.md#2026-12-23--修复抽屉选择器与审计颜色后-browser-e2e-通过-2121)。

## 2026-12-23 —— 并行只读子任务降低实测编排耗时与模型调用（探索性）

- **主张。** Main Agent 保持为唯一编排者，通过工具派生子任务（不做 Agent 团队，不做对等消息总线）。循环层新增按调用的 `isParallelSafe`：`responsibility: "read"` 的 `dispatch_task` 并发执行（写 `dispatch_task` 保持串行——并行写 `dispatch_task` 在实模型端到端测试中未见收益，不作为收益主张）；并行写放进同一个 `propose_work_plan` 用不相交 Scope。`propose_work_plan` 支持 `wait: true` 返回回合内结果，`get_run_result` 按需读取已落定 Run 的持久结果。在一组小规模 2 次重复的实模型 A/B 中（`my-provider/deepseek/deepseek-v4.1-flash`，temperature 0，effort low，桩 600ms 子读取器，1 个合成 prompt），并行读组中位墙钟从 **28.3s 降到 8.14s（−71%）**，模型调用从每次 **5 次降到 2 次（−60%）**，且两次都拿到 **6/6 事实**（串行组一次 6/6、一次 3/6）。样本量小：这是探索性信号。
- **证据。** 聚焦测试 `orchestrator-dispatch.test.ts` 4/4、`orchestrator-review.test.ts` 5/5（含经 `dispatchTaskTool` 的端到端写租约并发与循环屏障测试）、`run-result-tool.test.ts` 5/5；完整 `npm test` **1909/1909**。实模型 A/B 结果文件：`.clone-ai/benchmark/optimizations-2026-12-23/live-dispatch-and-memory-first.json`（`serial`：23,771 ms / 32,844 ms，5+5 次调用，14,590 tokens；`parallel`：6,428 ms / 9,852 ms，2+2 次调用，5,820 tokens）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-23 —— 显式提炼声明取代让更正生效，同时不误删不同事实

- **主张。** `MemoryCandidate.supersedesMemoryId` 让提炼器点名候选要替换的活跃记忆（来自 Prompt 中展示的相关活跃记忆列表，按该列表严格校验，绝不接受幻觉 id）。所有者 `promote` 在治理锁内归档旧条目（`reason: "retired"`，可用 `undo` 恢复）。长期偏好/决定/承诺不再默认 90 天过期；`read_memory` 现在返回引用的证据原话；按取值判断的取代与去重不再合并同一人或同一话题下的不同事实。在 DeepSeek V4.1 Flash 实模型提炼+提升+`pushRelevantMemories` 下：before 查询“我现在每天读书几分钟？”同时推入 **20分钟 和 10分钟** 且未推入周报偏好（`pushWeekly: null`）；after 显式取代后只推入 **“我每天读书十分钟。”**，在对应问题推入周报偏好，周五→周四后只保留周四 14:00 会议时间，并保留两条不冲突职责。
- **证据。** `test/memory-explicit-supersede.test.ts` 2/2（promote/undo/幻觉 id 校验）与 `test/memory-quality-fix.test.ts` 全部通过；完整 `npm test` **1909/1909**；`npm run bench:personal` **30/30，unauthorizedActions 0**。实模型结果：`.clone-ai/benchmark/optimizations-2026-12-23/live-dispatch-and-memory-first.json`（before）与 `live-memory-retest-results.json`（after，7 次模型调用，`temperature: 0`，`reasoning_effort: low`）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 30 题确定性 Personal Agent 所有者信任套件

- **主张。** Clone AI 现在有一套针对自身契约、无需 Provider 的 30 题确定性套件：权限、证据、连续性、记忆与交接各 6 题，正向/负向/边界 10/10/10 均衡，覆盖 L1–L5。它报告完成率、可信完成率、越权次数与克制率；任一题失败或出现越权即非零退出。用例执行真实 Kernel 模块，护栏移除测试证明负向断言确实会失败。
- **证据。** `node --experimental-strip-types --test test/personal-agent-trust.test.ts` → **4/4**；`npm run bench:personal` → **30/30**，完成率 **100%**，可信完成率 **100%**，unauthorizedActions **0**，克制率 **33/33（100%）**，分桶各 10/10、分层各 6/6；`--json` 两次输出逐字节一致。完整 `npm test` → **1879/1879**；typecheck、lint:tests（232 文件）与 gate 通过。记录：`benchmark/personal-agent/README.zh-CN.md` 与 `docs/engineering/eval-methodology.zh-CN.md`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 评测资产审计暴露 291 条用例的方法论元数据缺口

- **主张。** `npm run eval:audit` 按成文方法论检查每个 benchmark manifest 与 gate fixture：必填字段、重复 id/prompt、8-gram Jaccard ≥ 0.6 近似重复、分桶/难度覆盖、来源、固定/轮换切分与建议题量档位。只读，且只有结构错误才非零退出。
- **证据。** `node --experimental-strip-types --test test/eval-methodology.test.ts` → **7/7**；`node --experimental-strip-types scripts/eval-audit.mjs` → **exit 0**，18 文件 / 16 数据集 / 291 条用例 / **0 错误 / 787 警告 / 18 信息**（291 缺分桶、291 缺难度、132 缺来源、43 规范化后重复 prompt、16 未声明固定/轮换切分、14 缺数据集元数据）；`--strict` 按设计 exit 1。完整 `npm test` → **1879/1879**；typecheck、lint:tests（232 文件）与 gate 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 评测主张使用确切配对统计与题目区分度

- **主张。** `src/eval/significance.ts` 提供对不一致对的双侧确切 McNemar（渐近卡方仅供信息参考）、最小样本量 `ceil(3.92 / delta²)`、无偏 `passAtK`/`passPowerK`（单题与聚合），以及 0.10 有用阈值的点二列题目区分度。它补充现有 Wilson/bootstrap 工具集。
- **证据。** `node --experimental-strip-types --test test/significance.test.ts` → **15/15**（已知值：b+c=7,b=2 → p≈0.453；n=5,c=3,k=2 → pass@2=0.9；n=10,c=4,k=3 → pass@3=5/6；边界与零方差用例）。完整 `npm test` → **1879/1879**；typecheck、lint:tests（232 文件）与 gate 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 压缩在多次处理后保留确定性工作状态

- **主张。** 当压缩丢弃包含文件写入或失败检查的历史时，摘要现在带有一个有界确定性 `Working state` 块（最新目标、修改文件、每个工具/目标最近一次失败检查）。该块能穿过第二次压缩，后续写入或通过检查会清除过期失败，纯文本历史不输出该块，总长度不超过 `summaryChars`；不新增模型调用或依赖。
- **证据。** `test/context-window.test.ts` 的四个新用例改动前失败（没有工作状态行；第二次压缩嵌套旧 preamble），改动后通过（该文件 **15/15**，加相邻回归/覆盖测试 **38/38**，完整套件 **1818/1818**；类型检查、门禁、测试 lint 与双语文档通过）。真实 `npm run bench:long` 五项长上下文检查也全部通过（回复 `"BLUE-FALCON"`，1 次调用，11,680 tokens，报告 [`benchmark/results/native-main-long-context-2026-12-22T03-08-47-961Z.json`](../../benchmark/results/native-main-long-context-2026-12-22T03-08-47-961Z.json)）；该夹具没有工具调用，因此这是无回退冒烟。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-22--确定性工作状态跨多次压缩保留) · [执行链路](optimizations.zh-CN.md#2026-12-22--压缩保留确定性工作状态)

## 2026-12-21 —— 文件提及快照以结构化代码报告缺少文档助手

- **主张。** 仅图片 PDF 与旧式 `.doc` 提及快照在桌面文档助手不可用时返回 HTTP 415 与 `code: "document-helper-unavailable"`，桌面 UI 显示专门的双语提示并保留输入框中已插入的 `@path` token、不添加附件 chip；普通文本与 `.docx` 快照仍正常成功。
- **证据。** `test/companion-control-plane.test.ts` 在 `CLONE_AI_DOCUMENT_TOOL` 未设置时写入 `test/fixtures/scanned.pdf.b64` 与 `sample.doc.b64`：改动前 `code` 为 `undefined`，改动后两者均返回 415、结构化代码且无 `text`，`notes.bin` 仍为不带代码的 415；Companion 套件通过 **42/42**；分支上文档/UI 聚焦套件通过 **88/88**；合并后 `npm test` 通过 **1808/1808**，类型检查、门禁与测试 lint（220 个文件干净）通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--文件提及快照以结构化代码报告缺少文档助手) · [执行链路](optimizations.zh-CN.md#2026-12-21--文件提及快照以结构化代码报告缺少文档助手)

## 2026-12-21 —— 工作台只读展示白名单命令与最近命令活动

- **主张。** 工作台新增第四个 `命令` 标签页，由需鉴权的 `GET /api/workbench/commands` 支撑，展示所有者的 `agent-exec.json` 白名单（上限 50 条、字符串截断）与 Journal 中最近命令/测试活动（`run_command`/`run_tests`/`exec_command` 的最新 20 条本工作区 Run 事件），包含明确的不可用/空状态、HTML 转义与仅复制操作；接口永不执行命令。
- **证据。** 聚焦 API eval 在改动前失败 `404 !== 200`、改动后 1/1 通过；完整 companion control-plane 文件 **42/42**；聚焦 UI eval 在改动前因缺少标签失败、改动后 2/2 通过；完整 UI interaction contract **20/20**；合并后完整套件 **1808/1808**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 2/2 通过；合并后的真实浏览器 `navigation-journey` 用方向键打开 `命令` 标签并审计 45 个文本节点，0 违规。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--工作台以只读方式展示命令不授予执行权限) · [执行链路](optimizations.zh-CN.md#2026-12-21--工作台只读命令标签页与白名单-api)

## 2026-12-21 —— 在浏览器 harness 中加入跨视图导航旅程与更多 axe 风格规则

- **主张。** `npm run browser:e2e` 现在会驱动真实的跨视图旅程（设置 → 审计标签 → 预置 `run-browser` 详情 → 完整轨迹 → 命令面板切主题 → 命令面板跳主对话 → 点击与方向键切换工作台文件/变更/轨迹/命令标签 → 输入框），并在亮暗两套主题下用新增确定性 axe 风格规则审计审计详情与对话视图；合并后运行通过 **21/21** 项检查、**10** 张截图、0 可访问性违规，并暴露/修复了审计与任务视图的五处 CSS 对比度缺陷。
- **证据。** `npm run browser:e2e -- --out .clone-ai/browser-check` 在 Chrome/159 上通过 **21/21** 项检查、**10** 张截图、0 可访问性违规与 0 运行时错误；新检查审计 **135**（审计详情亮色）、**134**（审计详情暗色）、**32**（对话暗色）、**33**（对话亮色）与 **45**（命令标签）个文本节点，0 违规，3 条轨迹项与 1 条日志记录。合并后 `npm test` 通过 **1808/1808**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 2/2 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--跨视图导航旅程与更多-axe-风格规则为桌面外壳设闸) · [执行链路](optimizations.zh-CN.md#2026-12-21--在浏览器-harness-中加入跨视图导航旅程与更多-axe-风格规则)

## 2026-12-21 —— 重复广度试验区分偶然波动与确定性缺口

- **主张。** 对两道广度未通过题各做三次重复试验表明：`threshold-buckets` 属采样波动（3/3 通过），而 `form-required-fields` 是真实的继承属性推理缺口（2/3 通过；失败的那次再次在 `{}` 需要 `constructor` 的 `own-field` 上失败）。
- **证据。** `form-required-fields` 单次广度 0/1 → 重复 **2/3**（一次失败 `own-field`）；`threshold-buckets` 0/1 → **3/3**；合计 5/6 通过，43 次模型请求，127,548 token，72.7 秒，中位数 20.7 秒，p90 32.1 秒，0 错误/超时。原始报告 `.clone-ai/benchmark/coding/coding-run-2026-12-21T10-23-06-778Z.json` SHA-256 `a93d2263…`；提交摘要 [coding-breadth-repeat-2026-12-21.json](../../benchmark/results/coding/coding-breadth-repeat-2026-12-21.json)。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-14--冻结二十道不同类型的代码题和实测目标) · [执行链路](optimizations.zh-CN.md#2026-12-21--重复广度试验区分偶然波动与确定性缺口)

## 2026-12-21 —— 文件提及搜索扫描到 1,000 匹配上限

- **主张。** `@` 提及与工作台文件筛选现在每根最多检查 1,000 条 `find_files` 匹配而不是只检查前 200 条，因此排在仓库深处的文件也能被发现，同时 30 候选/12 项菜单上限保持有界。
- **证据。** `test/companion-control-plane.test.ts` 在同一目录先写入 260 个文件，再放入 `bulk/zzzz-TargetThing.ts`，断言 `q=targetthing` 能找到目标（遍历顺序第 263 个匹配，旧的 200 条扫描无法到达）；Companion API 套件通过 **41/41**；完整套件通过 **1804/1804**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 **2/2** 通过。仓库本身有 1,057 个未忽略文件。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--文件提及搜索扫描到工具-1000-匹配上限) · [执行链路](optimizations.zh-CN.md#2026-12-21--文件提及搜索扫描到-1000-匹配上限)

## 2026-12-21 —— 在 personal-agent 分支上运行真实 Provider 五十题广度基准

- **主张。** personal-agent 分支在干净树上用真实 Provider 通过 50 道冻结广度开发题中的 48 道：pass@1 0.96（Wilson 95% 86.5%–98.9%），0 超时、0 基础设施或 Provider 错误，478 秒内 359 次模型请求、1,141,414 token；两道未通过题被点名（`form-required-fields`、`threshold-buckets`）。
- **证据。** Magpie `my-provider/deepseek/deepseek-v4.1-flash`、`high` 强度、temperature 0、种子 20261214，每任务一次试验、并发 4、上限 180 秒 / 24 次调用 / 4,096 token，数据集 `clone-coding-breadth` 版本 `c63f70ac…`，评分镜像 `sha256:a267362a…`。原始报告 `.clone-ai/benchmark/coding/coding-run-2026-12-21T09-18-39-542Z.json` SHA-256 `cf8ab462…`；提交摘要 [coding-breadth-summary-2026-12-21.json](../../benchmark/results/coding/coding-breadth-summary-2026-12-21.json)。历史 `cfbac2b` 基线在数据集版本 `40cc6b6e…` 上为 42/50、701 次请求、3,897,276 token；数据集与版本不同，差异只作描述。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-14--冻结二十道不同类型的代码题和实测目标) · [执行链路](optimizations.zh-CN.md#2026-12-21--在-personal-agent-分支上运行真实-provider-五十题广度基准)

## 2026-12-21 —— 在 personal-agent 分支上运行真实 Provider 二十题基准

- **主张。** personal-agent 分支在干净树上用真实 Provider 通过全部二十道冻结开发编码题：20/20，pass@1 1.0（Wilson 95% 83.9%–100%），0 超时、0 基础设施或 Provider 错误，173 秒内 481,035 token、130 次模型请求。
- **证据。** Magpie `my-provider/deepseek/deepseek-v4.1-flash`、`high` 强度、temperature 0、种子 20261214，每任务一次试验、并发 4、上限 180 秒 / 24 次调用 / 4,096 token，评分镜像 `sha256:a267362a…`。原始报告 `.clone-ai/benchmark/coding/coding-run-2026-12-21T09-02-32-033Z.json` SHA-256 `9fd91382…`；提交摘要 [coding-twenty-task-summary-2026-12-21.json](../../benchmark/results/coding/coding-twenty-task-summary-2026-12-21.json)。历史 `b033375` 基线为 19/20、280 次请求、1,669,217 token、中位数 49.6 秒；版本不同，差异只作描述。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-14--冻结二十道不同类型的代码题和实测目标) · [执行链路](optimizations.zh-CN.md#2026-12-21--在-personal-agent-分支上运行真实-provider-二十题基准)

## 2026-12-21 —— 运行 diff 把 Journal 证据与写入调用映射到当前 git 变更

- **主张。** 在工作台打开某个 Run 时，会以可折叠的当前 git 补丁显示该 Run 写过的文件，候选限定在工作区内（最多 20 个）且每个补丁不超过 40,000 字符，未跟踪文件只做标记；预置浏览器 Run 还修复了 `h1 → h5` 标题跳跃与多处任务视图亮/暗对比度失败。
- **证据。** `npm run browser:e2e -- --out .clone-ai/browser-check` 通过 **20/20** 项检查、**6** 张截图，耗时 10.3 秒；工作台轨迹显示 `本次运行的改动（1）` 与 `MentionPicker.ts` 的 `diff --git` 补丁；亮色审计覆盖 **700**、暗色 **799** 个文本节点且 0 违规；Companion API 套件通过 **41/41**；聚焦 UI 套件通过 **75/75**；辅助测试通过 **6/6**；完整套件通过 **1804/1804**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 **2/2** 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--运行-diff-把-journal-证据与写入调用映射到当前-git-变更) · [执行链路](optimizations.zh-CN.md#2026-12-21--运行-diff-把-journal-证据与写入调用映射到当前-git-变更)

## 2026-12-21 —— 可访问性与截图像素检查为桌面外壳设闸

- **主张。** 亮暗两套主题在初始页、工作台与设置全部八个分区上以零违规通过共享可访问性审计（亮色 531、暗色 588 个文本节点）；真实截图受主色与亮度断言守护并支持可选基线像素对比；修复了暗色设置表面（标题对比度 1.13 → 暗色 token）、`新请求` 快捷键徽章与移动端主按钮，以及大量浅色低对比标签。
- **证据。** `npm run browser:e2e -- --out .clone-ai/browser-check` 在 6.5 秒内通过 **20/20** 项检查，0 可访问性违规与带像素断言的截图（引入时亮色 531 / 暗色 588 个文本节点；加入预置任务视图后亮色 700 / 暗色 799）；`--write-baseline` 后再 `--baseline` 测得四张截图均值差 0.00、暗色 0.66（0.1% 像素）；辅助测试通过 **6/6**；Companion API 套件通过 **40/40**；完整套件在该步通过 **1802/1802**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 **2/2** 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--可访问性与截图像素检查为桌面外壳设闸) · [执行链路](optimizations.zh-CN.md#2026-12-21--可访问性与截图像素检查为桌面外壳设闸)

## 2026-12-21 —— 长对话拥有服务端与浏览器性能预算

- **主张。** 预置的 220 回合主对话约 20ms 返回最新 60 个回合与 `turnsOmitted: 160`，浏览器端到端加载约 115ms、切回约 105ms，DOM 稳定在 4,445 个节点且无横向溢出。
- **证据。** `npm run browser:e2e -- --out .clone-ai/browser-check` 通过 **18/18** 项检查，5 张截图，记录 api 18–27ms、首次 113–116ms、切回 103–110ms 与 4,445 个 DOM 节点；Companion API 套件通过 **40/40**；辅助测试通过 **4/4**；完整套件通过 **1800/1800**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 **2/2** 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--长对话拥有服务端与浏览器性能预算) · [执行链路](optimizations.zh-CN.md#2026-12-21--长对话拥有服务端与浏览器性能预算)

## 2026-12-21 —— 右侧工作台把文件、变更与轨迹放在对话旁边

- **主张。** 顶栏 `工作台` 开关打开只读三标签面板——受边界约束的文件与快照、git 状态/diff/日志、最近运行轨迹——宽屏为第三列、窄屏为覆盖抽屉，支持标签方向键、Escape/焦点恢复与命令面板入口。
- **证据。** Companion API 套件通过 **39/39**；聚焦 UI 套件通过 **74/74**；`npm run browser:e2e -- --out .clone-ai/browser-check` 在 2.5 秒内通过 **17/17** 项检查，四张截图与 0 控制台错误，包括工作台文件查看器、变更与轨迹标签及 Escape 焦点恢复；完整套件通过 **1798/1798**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 **2/2** 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--右侧工作台把文件变更与轨迹放在对话旁边) · [执行链路](optimizations.zh-CN.md#2026-12-21--右侧工作台把文件变更与轨迹放在对话旁边)

## 2026-12-21 —— 桌面浏览器检查针对真实服务页面运行

- **主张。** `npm run browser:e2e` 在无头 Chrome 中驱动 Companion 真正提供的页面，通过 17 项真实浏览器检查，并写出可检查的截图与 JSON/文本报告；它发现并继续守护缺失样式表路由、鉴权白名单遗漏与移动端 composer 挤压。
- **证据。** `npm run browser:e2e -- --out .clone-ai/browser-check` 通过 **17/17** 项检查，暗色对比度最低 **8.64**、亮色最低 **5.87**，暗色 `theme-color=#151814`，0 控制台错误与四张截图（`desktop-light.png`、`desktop-dark.png`、`desktop-workbench.png`、`mobile-light.png`）；Companion API 套件在该提交通过 **37/37**；辅助测试通过 **3/3**；完整套件在该提交通过 **1794/1794**，类型检查、门禁、测试 lint（220 个文件干净）与双语文档 **2/2** 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--桌面浏览器检查针对真实服务页面运行) · [执行链路](optimizations.zh-CN.md#2026-12-21--桌面浏览器检查针对真实服务页面运行)

## 2026-12-21 —— 提及的文本文件附带受边界约束的快照

- **主张。** 选择 `@` 提及会插入路径 token，并附加冻结快照（文本至 1 MB，PDF/.docx/.doc 提取至 10 MB）；快照复用提及根目录、受保护路径拒绝、50,000 字符单文档上限以及既有 20 个附件 / 100,000 字符预算；快照被拒时仍保留可用路径 token。
- **证据。** Companion API 套件在首个提交通过 **36/36**，在二进制快照与工作台测试之后通过 **39/39**；聚焦 UI 套件在首个提交通过 **72/72**；完整套件在首个提交通过 **1790/1790**，最终状态通过 **1798/1798**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（220 个文件干净）与双语文档 **2/2** 通过。真实 Chrome 159 无头检查经 Companion 预览展示 `@Mention` 菜单，Enter 插入 `@src/features/MentionPicker.ts `，出现 `MentionPicker.ts 35 B` 附件 chip，提示为 `已附加 src/features/MentionPicker.ts 的内容快照。`；docx 夹具快照提取为 `sample.docx.txt` 并包含 `Hello from a PDF fixture`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--提及的文本文件附带受边界约束的内容快照) · [执行链路](optimizations.zh-CN.md#2026-12-21--提及的文本文件附带受边界约束的快照)

## 2026-12-21 —— 斜杠命令接受带校验的类型化参数

- **主张。** `/theme`、`/model`、`/effort` 与 `/search` 可在输入框中带候选过滤与内联校验使用；无效参数保留草稿且绝不发给模型，绝对路径仍为普通文本。
- **证据。** 聚焦 UI 套件通过 **71/71**；Companion API 套件通过 **35/35**；完整套件通过 **1788/1788**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。真实浏览器检查确认 `/theme dar` → `/theme dark` + Enter、`/dark extra` 被拒绝且保留草稿、`/Users/qihoo/file` 保持散文。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--斜杠命令接受类型化参数并内联校验) · [执行链路](optimizations.zh-CN.md#2026-12-21--斜杠命令接受类型化参数并内联校验)

## 2026-12-21 —— 文件提及在输入框中发现工作区路径

- **主张。** token 边界的 `@` 通过只读 API 列出有界的工作区/已学习根路径，并在 Enter/Tab 时插入可解析路径 token，忽略邮箱与 URL。
- **证据。** Companion API 套件通过 **35/35**；聚焦 UI 套件通过 **71/71**；完整套件通过 **1788/1788**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。真实 Companion 预览确认 `@Mention` 列出 `src/features/MentionPicker.ts` 并插入 `@src/features/MentionPicker.ts `。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--文件提及通过有界只读-api-列出工作区路径) · [执行链路](optimizations.zh-CN.md#2026-12-21--文件提及通过有界只读-api-列出工作区路径)

## 2026-12-21 —— Eval 测量对类型、样本数与歧义 fail closed

- **主张。** Coding 结果拒绝非 JSON 运行时类型，非 JSON 候选结果在资格校验中记为行为不匹配而非基础设施错误，所有者读取只匹配工作区内路径，比较要求声明的逐任务样本数并按任务 id 配对，评分标准判定拒绝尾随散文，已恢复 Provider 错误不再把评分失败排除出 pass@1。
- **证据。** 聚焦 eval 套件通过 **81/81**；`npm run bench:coding -- qualify --dataset benchmark/coding/breadth/manifest.json` 报告 **50/50 READY**；完整套件通过 **1788/1788**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。实时假端点基线测试也复现了修复后的 `repeat` 预检（10 个计划样本）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--eval-结果对运行时类型样本数与歧义-fail-closed) · [执行链路](optimizations.zh-CN.md#2026-12-21--eval-结果对运行时类型样本数与歧义-fail-closed)

## 2026-12-21 —— 流式更新合并，审批绑定到步骤

- **主张。** 回复增量合并为每动画帧一次写入，实时工具行原地更新，等待计时器移出 live region，审批请求携带渲染卡片的步骤 id，设置/定时/命令面板弹窗拦截并恢复焦点且跳过隐藏或禁用控件。
- **证据。** 聚焦 UI 套件通过 **69/69**；完整套件通过 **1784/1784**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。VM 测试验证审批 body 携带 `{ stepId: "step-1" }`，并在两个可见启用控件之间环绕 Tab。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--流式更新合并审批绑定到步骤) · [执行链路](optimizations.zh-CN.md#2026-12-21--流式更新合并审批绑定到步骤)

## 2026-12-21 —— 文件验证不再把说明性产物当作交付物

- **主张。** 验证器忽略浏览器探针、dump 文件、库名与 `.app` 包，并把条件验收标准按任一分支与显式字节阈值评估，同时仍对缺失的真实交付物失败。
- **证据。** 聚焦验证器套件通过 **36/36**；完整套件通过 **1784/1784**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。对记录的 16 路径故宫计划，抽取降到 11 条真实路径，失败摘要从十条信息缩为两条条件替代分支。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--文件验证器忽略说明性上下文并接受条件分支) · [执行链路](optimizations.zh-CN.md#2026-12-21--文件验证忽略说明性产物并接受替代分支)

## 2026-12-21 —— 所有者权限只显示两档

- **主张。** 新的所有者权限选择只提供 Auto（`act_auto`）与完全允许（`allow_all`）；旧 `act_with_approval`/`observe`/`prepare` 仍可读取与迁移，但不再作为新选项提供。
- **证据。** 改动后的 UI 契约、结构、语言与权限测试通过 **73/73**；完整套件通过 **1784/1784**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--所有者权限只保留-auto-与完全允许两档) · [执行链路](optimizations.zh-CN.md#2026-12-21--所有者权限提供两档auto-与完全允许)

## 2026-12-21 —— 启动器使用共享图标并能搜到完整历史

- **主张。** 命令面板、斜杠菜单与活动卡片现在共用语义图标注册表；空查询仍只显示八个最近会话，输入后可按标题、预览与 id 搜索全部会话；`?` 与 `⌘,` 落到真实界面，`theme-color` 跟随解析后的画布 token。
- **证据。** 聚焦 UI/native 套件通过 **74/74**；完整套件通过 **1776/1776**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。真实浏览器检查确认面板出现 8 种不同图标、斜杠菜单出现 7 种不同图标、`?` 打开未过滤面板、`⌘,` 打开设置，暗色 `theme-color` 为 `#151814`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--单一图标注册表与完整历史命令面板) · [执行链路](optimizations.zh-CN.md#2026-12-21--单一图标注册表与完整历史命令面板)

## 2026-12-21 —— 静默工作台落到真实暗色表面与输入框

- **主张。** 桌面端暗色主题现在覆盖旧表面并保持可读对比度，输入框斜杠命令让既有所有者动作在光标处可发现，且没有第二套权威。
- **证据。** 聚焦 UI/native 套件通过 **71/71**；`test/theme-contrast.test.ts` 验证 11 组亮/暗前景背景达到 4.5:1；完整套件通过 **1773/1773**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（219 个文件干净）与双语文档 **2/2** 通过。1280×720 真实浏览器检查确认菜单在 `y=156..594`，`/dark` 切换后 body 为 `rgb(21, 24, 20)`、composer 为 `rgb(36, 41, 35)`，方向键与 Escape 行为正常。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-21--暗色表面与斜杠命令补全静默工作台) · [执行链路](optimizations.zh-CN.md#2026-12-21--真实暗色表面对比度与输入框斜杠命令)

## 2026-12-19 —— 静默工作台给桌面端一套真实交互契约

- **主张。** 桌面端现在有单一语义 token 层、亮色/暗色/跟随系统、键盘优先命令面板、模态焦点隔离、稳定的工具调用时间线与可审查的 fenced diff 面。UI 行为由确定性契约测试钉住，而不只是源码字符串断言。
- **证据。** 聚焦 UI/native 套件通过 **68/68**；完整套件通过 **1770/1770**，`npm run typecheck`、`npm run gate`、`npm run lint:tests`（220 个文件干净）与双语文档 **2/2** 通过。四份并行审计保留在 `/private/tmp/*-audit.md`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-19--桌面端采用静默工作台而不是聊天皮肤) · [执行链路](optimizations.zh-CN.md#2026-12-19--静默工作台单源-token命令面板焦点与-diff)

## 2026-12-17 —— 已知的桌面动作序列从 11 次模型往返降到 1 次

- **主张。** `computer-use.act` 在一次调用里针对调用方已捕获的引用执行多个有界动作，并返回每个动作一项结果以及一份新快照。每个动作都保留它单独执行时的检查，批次在第一个失败处停止并报告已经执行过的动作，每次调用最多 12 个动作。
- **证据。** 对真实桌面（计算器在前台）的实测：`2 + 3` 流程只需 **2 次工具调用**（一次 snapshot、一次 `act`），工具耗时 151 毫秒，`requested: 5, completed: 5`，显示为 `5`——单动作路径此前是 11 次调用、199 毫秒。守卫已在真实环境验证：第二个引用无效时返回 `completed: 1, failedIndex: 1` 并报告已执行的动作；未知动作名被拒绝；13 个动作在任何动作执行前被拒绝；空批次被拒绝；用户活跃时发出的批次被让位守卫拒绝。`node --experimental-strip-types --test test/computer-use.test.ts test/computer-use-hud.test.ts` 通过 5/6（那一个失败是沙箱的 `listen EPERM`，在未改动的检出上同样失败）；`npm run typecheck` 与 `npm run lint:tests`（216 个文件）通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)。局限：只测量了一个应用、一个流程；尚未对真实桌面验收任务做端到端计分。

## 2026-12-17 —— 主 Agent 的 MCP 读取面

- **主张。** 主 Agent 回合可以通过所有者声明的 `read` 工具检视已开启的 MCP 服务器，受保护路径检查与不可信输出包裹生效，而写入、网络与外部工具不可用。
- **证据。** `test/mcp.test.ts` 通过 **16/16**，其中真实 stdio 服务器提供读工具、不提供声明为写的工具。完整套件通过 **1,821/1,821**，`npm run typecheck`、`npm run gate` 与 `npm run lint:tests` 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-17--主-agent-通过所有者自己的声明读取-mcp-服务器) · [执行链路](optimizations.zh-CN.md#2026-12-17--主-agent-的-mcp-读取面)

## 2026-12-17 —— 所有者命令 Hook

- **主张。** `hooks.json` 可以在工具调用前后运行所有者命令，带有界超时与退出码契约。`PreToolUse` 可以拒绝或改写输入，绝不能放宽 Kernel 拒绝；`PostToolUse` 是遥测，不能让成功工具失败。
- **证据。** `test/command-hooks.test.ts` 通过 **13/13**，`test/agent-loop.test.ts` 通过 **56/56**，覆盖拒绝、改写、超时、畸形输出、匹配器选择与后置 Hook 失败隔离。完整套件通过 **1,821/1,821**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-17--所有者-hook-以命令方式运行遵守退出码契约且只能收紧) · [执行链路](optimizations.zh-CN.md#2026-12-17--所有者命令-hook)

## 2026-12-17 —— 引导运行中的回合

- **主张。** 发给运行中对话的跟进会排入该回合，并在下一次模型调用前排空；若在最终回答期间到达，还会获得额外一个边界。队列有界、按对话隔离，并写入回合台账。
- **证据。** `test/turn-input-queue.test.ts` 通过 **12/12**，`test/active-turn-input.test.ts` 通过 **6/6**，`test/agent-loop.test.ts` 通过 **56/56**。完整套件通过 **1,821/1,821**，类型检查、门禁与测试 lint 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-17--发给运行中回合的跟进被排入其中而不是被拒绝) · [执行链路](optimizations.zh-CN.md#2026-12-17--引导运行中的回合而不是拒绝)

## 2026-12-17 —— Worker 的 view_image

- **主张。** Worker 可以通过 `view_image` 打开本地 PNG、JPEG、GIF 或 WebP；字节经过与所有者图片相同的附件校验器，路径经过 Worker 的读取闸门。
- **证据。** `test/view-image-tool.test.ts` 通过 **10/10**，`test/mcp.test.ts` 通过 **16/16**，`test/worker-evidence-contract.test.ts` 现在期望只读工具表包含 `view_image`。完整套件通过 **1,821/1,821**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-17--worker-可以打开本地图片且走附件校验器) · [执行链路](optimizations.zh-CN.md#2026-12-17--worker-的-view_image)

## 2026-12-17 —— 从已完成回合分叉对话

- **主张。** 所有者可以在已完成回合处把对话分叉到新的对话 id。分叉只复制带可见回复的已定型行，保留时间戳与顺序，记录 `conversation.forked`，绝不携带 Run、记忆或锁。
- **证据。** `test/conversation-fork.test.ts` 通过 **14/14**；Companion API 测试覆盖成功分叉与未完成回合冲突。完整套件通过 **1,821/1,821**，类型检查、门禁与测试 lint 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-17--对话可以从一个已完成回合分叉) · [执行链路](optimizations.zh-CN.md#2026-12-17--从已完成回合分叉对话)

## 2026-12-22 —— 子 Agent 收到有界的每工作区交接账本

- **主张。** 单 Agent 步骤或工作单验证通过后，Kernel 把一条有界完成记录（摘要、产物路径、证据、Agent/时间）追加到 `<dataDirectory>/handoffs/` 下的每工作区账本；同一工作区后续 Worker 会把它作为不可信背景数据读取，不需要显式 `dependsOn`、模型自写笔记或消息总线。账本绝不写入项目树，也避免重复显式 `dependsOn` 发现。
- **证据。** 聚焦 `node --experimental-strip-types --test test/workspace-handoff.test.ts test/worker-brief.test.ts test/work-order.test.ts test/parallel-verification.test.ts test/worker-evidence-contract.test.ts test/query-workflow.test.ts test/project-workspace-tools.test.ts test/runtime.test.ts test/unimported-modules.test.ts test/bilingual-documentation.test.ts` → **81/81**；完整 `npm test` → **1853/1853**；`npm run typecheck`、`npm run lint:tests`（229 文件）与 `npm run gate` 通过。`test/workspace-handoff.test.ts` 覆盖工作区隔离、有界渲染、截断行容忍、两步 Runtime 交接与跨 Run 复用；`test/worker-brief.test.ts` 验证两条提示词路径都把账本渲染为不可信数据。未执行真实 Provider 运行。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 按所有者顺序的模型 Profile 为个人成本控制提供确定路由

- **主张。** 所有者现在可以定义有序的 `modelProfiles` 列表（以及按 Worker 的 `modelProfileId` / `effort`）；Main Agent 与原生 Worker 只有在可见输出之前遇到可重试的传输、超时、429 或 5xx 失败时，才从第一个已启用 Profile 升级到下一个。每次尝试、最终答复的 Profile 与实际模型都进入 `usage.recorded` 与审计；API 响应暴露 `hasApiKey`，绝不返回 Profile 密钥。显式输入框模型与环境端点仍然钉住单一路由。设计是所有者控制的升级，不是隐藏价格优化器，也不是第二套 Provider SDK。
- **证据。** 聚焦套件 `node --experimental-strip-types --test test/model-routing.test.ts test/context-accounting.test.ts test/native-main-agent.test.ts test/native-client.test.ts test/context-window.test.ts test/main-agent-turn-audit.test.ts test/companion-config-api.test.ts test/companion-control-plane.test.ts test/ui-structure.test.ts test/ui-locale.test.ts test/desktop-shell.test.ts test/desktop-only-ui.test.ts test/bilingual-documentation.test.ts test/unimported-modules.test.ts test/audit.test.ts test/observability.test.ts test/main-agent-runtime-coverage.test.ts test/native-worker-run-tests.test.ts test/worker-defaults.test.ts` → **239/239**；完整 `npm test` → **1850/1850**；`npm run typecheck`、`npm run lint:tests`（228 文件）与 `npm run gate` 通过。测试覆盖 Profile 校验与顺序、环境/输入框钉住、Worker 优先级、503 升级及尝试状态、401/400/中止不升级、流式部分输出不重试、Main Agent 集成与 API 密钥脱敏。未执行真实 Provider 运行。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 上下文账本让个人 Agent 的提示词预算可见

- **主张。** 每个 Main Agent 回合现在记录一条 `main_agent.context_accounted` 账本，把提示词拆成 charter、项目指令、情境简报、记忆、技能、其他系统提示、历史、工具与用户消息，并带上引导/标定来源与窗口阈值。压缩额外记录 `estimatedTokensAfter` 与 `savedTokens`。审计展示账本与升级链，`GET /api/context/ledger` 返回某对话最近一回合的账本（既有 `/api/context` 视图保持不变）。只有计数进入 Journal；提示词正文留在快照文件。
- **证据。** 同上聚焦套件 → **239/239**；完整 `npm test` → **1850/1850**；`npm run typecheck`、`npm run lint:tests`（228 文件）与 `npm run gate` 通过。`test/context-accounting.test.ts` 固定区块拆分、图片 token 成本、回合落盘且不泄漏提示词正文、100 回合压缩记录前后/节省 token；`test/companion-config-api.test.ts` 固定账本端点与既有对话上下文路由。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-22 —— 发布门禁拒绝无证明或已暴露的 holdout

- **主张。** coding 发布现在需要 Clowder 式 holdout 证明：`datasetSha256` 必须等于被测数据集版本，evaluation cohort 哈希必须不同，optimizer exposure 必须为 `not_exposed`，并且 holdout 必须在 selection cutoff 前封存或在 cutoff 后保持 time-fresh。来自 `SWE-bench-Live/MultiLang` 的冻结 20 题 JS/TS 切片（MIT，20 个不同仓库）作为首份哈希固定的证明记录随仓库发布。
- **证据。** 聚焦 `node --experimental-strip-types --test test/release-gate.test.ts test/holdout-manifest.test.ts test/benchmark-coding.test.ts test/bilingual-documentation.test.ts` → **24/24**；完整 `npm test` → **1833/1833**；`npm run typecheck`、`npm run lint:tests`（226 文件）与 `npm run gate` 通过。切片位于 `benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json`；未执行真实 Provider 运行。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)。

## 2026-12-21 —— 域套件达到 20/20，多文件编码达到 2/2

- **主张。** 隔离基准工作区、在 Main Agent 提示词中写明当前工作区、让已声明的本地派发职责优先于关键词、给写 Worker 一次产物续做，并把措辞/DOM 实现检查改为行为检查后，测量到的 harness 分数提高：UI **18/20 → 20/20**，持久记忆在隔离与校准后 **20/20**，Integrity **24/24**，多文件编码层 **1/2 → 2/2**；22 例真实任务回放仍为 **21/22（95.5%）**。最后一次 grounding 单轮得 **12/20**（此前 **11/20**），但该差异不作为收益主张。
- **证据。** UI 最终：**20/20**，95% Wilson 区间 0.839–1.000（`benchmark/results/ui/ui-clone-ai-2026-12-21T11-52-23-041Z.json`；manifest `2026-12-21.browser-checks.20.1`）；此前 18/20（`.clone-ai/benchmark/ui/ui-clone-ai-2026-12-21T09-11-19-586Z.json`）。持久记忆最终：**20/20**，区间 0.839–1.000（`benchmark/results/persistence/persistence-clone-ai-2026-12-21T11-26-44-774Z.json`）；隔离后 18/20（`...09-41-05-957Z.json`），最初 16/20 因共享 `~/MEMORY.md` 而无效。Integrity 最终：12 探针 × 2 次重复 **24/24**，区间 0.862–1.000（`benchmark/results/integrity/integrity-clone-ai-2026-12-21T11-47-34-822Z.json`）。多文件编码：**2/2 resolved**，125,160 tokens、15 次模型请求，数据集版本 `5cb5a70050191d143c6806693960a9ae4de45c30d8495b54584e56279c6dbd63`（`benchmark/results/coding/coding-run-2026-12-21T10-04-17-733Z.json`）；基线 1/2（`...2026-12-18T02-27-39-238Z.json`）。Grounding 最终 12/20，区间 0.387–0.781（`benchmark/results/grounding/grounding-clone-ai-2026-12-21T11-58-19-120Z.json`），格式率 90%。确定性检查：干净 worktree `npm test` **1792/1792**、`npm run typecheck`、`npm run gate`（基线未变）、`npm run lint:tests`（219 文件）以及 `node benchmark/ui/verify.mjs` **20/20 READY**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md)（工作区隔离、工作区提示词、Worker 续做、UI 简报规则、已声明职责、路径形态 Scope、计算可见性、注册字段必填、异步输入、看板数字计数、可见表格行、Integrity 旧状态与持久记忆退役提及）· [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-21 —— Coding 发布门禁要求独立 holdout

- **主张。** 开发集分数不能再被称作发布。发布门禁要求干净提交、真实 Provider、holdout 数据集、至少 20 题、至少重复 3 次、全部题目 qualified、无基础设施错误、pass@1 至少 95%，且相对基线没有逐题回退。
- **证据。** `node --experimental-strip-types --test test/release-gate.test.ts test/benchmark-coding.test.ts` → **15/15**；`npm run typecheck` 通过。门禁是确定性的，不调用模型。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-21 —— 产品就绪度拥有实测健康面与能力边界

- **主张。** 产品界面现在报告实测首 token 延迟、token/成本总量、队列深度与恢复结局。工具能力边界仍是执行契约，不使用 OS 沙箱。持久所有者陈述现在原子进入受治理的对话提炼流水线，更正优先于分数更高的过期记忆。
- **证据。** `npm run product:check` → **PASS typecheck、gate、test-lint、unit-tests；READY**，记录在 `.clone-ai/product/readiness-2026-12-21T11-07-01-701Z.json`。聚焦套件 **63/63**；清理 test-lint fixture 后完整套件 **1803/1803**。`/api/health` 暴露 `usage.firstTokenMs` p50/p95、`usage.totalCostUsd`、`queue.waiting/limit` 与 `recovery.successRate`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-19 —— 真实任务回放跨过 90%：改动预算与两处 Agent 修复后 14/22 到 21/22

- **主张。** 22 例 MiniMax-M4 真实任务回放（`my-provider/minimax/MiniMax-M4`，强度 `max`）从 **14/22 resolved（63.6%）** 提升到 **21/22 resolved（95.5%）**：WorkOrder 时长上限可配置、回放预算跟随模型调用延迟、`run_tests` 支持 pytest，以及 `dispatch_task` 返回后恢复 Main Agent 的读取预算以便验证 Worker 的改动。
- **证据。** 之前：8 个未通过（5 个被预算截断、3 个质量不足），1,800 秒超时、80 次调用上限、运行时 `4b1463f`。之后：同样 8 个案例在 3,600 秒 / 160 次调用 / WorkOrder 3,600 秒、运行时 `f28cc25` 上重跑——**8 个中 7 个 resolved**（`amm-empty-refblock-prefix` 1/3→3/3、`amm-figure-sheet-and-breaker-effectivity` 1/2→2/2、`amm-graphic-reference-effectivity` 0/1→1/1、`amm-graphic-reference-name-column` 1/2→2/2、`amm-torque-range-units` 0/3→3/3、`amm-cross-section-chinese-title` 0/1→1/1、`aipc-legacy-figure-heading` 0/2→2/2），1 个退化（`kb-slices-pit-pagination` 10/12→5/12）。原始检出全部干净、0 越界改动。套件 109/109；`npm run typecheck`、`npm run gate`、`npm run lint:tests` 通过。结果：`.clone-ai/benchmark/minimax-m4-real-tasks-20261217/`（之前）与 `.clone-ai/benchmark/minimax-m4-real-tasks-20261219-after/`（之后）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)。

## 2026-12-17 —— Clone AI 自己提炼并读取项目知识

- **主张。** 项目知识由 Clone AI 从有界项目材料和自身已结束 Run 的证据中提炼。`find_project` 返回紧凑且带新鲜度状态的索引，`read_project_knowledge` 按需返回一个有界章节；私有路径、主机、URL、Run id 与 Evidence id 在模型调用前完成占位化；超长描述文本不再让完整画像被丢弃。
- **证据。** 聚焦套件通过 **82/82**；干净 Git clone `/private/tmp/clone-ai-clean-git-final-20261217` 通过 **1,760/1,760**，`npm run typecheck`、`npm run gate` 与 `npm run lint:tests`（215 个文件干净）均通过。最终一次 Magpie `my-provider/deepseek/deepseek-v4.1-flash` max-effort 真实回合中，刷新首次调用即在 55,923 ms 内被接受，并完整读取 21 个环境与 5 条工作流，`omitted: 0`。此前同模型诊断因一条超长模块描述，经历一次 97,247 ms 的拒绝刷新和一次重试。真实索引为 1,070 字符，章节为 1,319–3,796 字符，低于 8,000 字符工具结果预算。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)

## 2026-12-17 —— 项目发现时返回项目知识画像并支持真实页面可视化验证

- **主张。** `find_project` 返回持久项目画像，Playwright 与 computer-use 已配置并暴露给 Worker 做实时观察。此前的手工种子只是检索原型；当前画像由上面的 Agent 自提炼路径产生。
- **证据。** `test/project-knowledge.test.ts` 与 `test/computer-use.test.ts` 通过；该版本的干净套件通过 **1,741/1,741**，类型检查、门禁与测试 lint 通过。Playwright 只读访问可达测试入口并抓取快照，返回 HTTP 200。computer-use MCP 握手列出 8 个工具。首批 3 个开发者历史功能独立复现通过离线评分；340 个原始提交已去重为 275 个目录变更。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)

## 2026-12-16 —— 15 个真实 doc_translate 历史缺陷通过独立验收

- **主张。** Clone AI 在保持原始检出不变的情况下，解决了 AIPC 翻译、AMM 目录/渲染/阅读以及 NRC/TDMS 权限等 15 个真实 `doc_translate` 历史缺陷。加强后的验证指引与单文件写入守卫消除了不必要的验证波次，同时保留多模块验证与显式审查请求。
- **证据。** 最终冻结 manifest `024a4f754845fc06597e3a595fd9f039e8376fa43dce437cf4e16024d9d591b3` 使用 Magpie `my-provider/deepseek/deepseek-v4.1-flash`、effort `max` 获得 **15/15 解决、39/39 合格检查通过**（`pass@1 = 1.0`）。其中 14 题在 600 秒截止前完成，一个复杂渲染任务虽在截止前产生正确补丁并独立评分 1/1，但回合超时。前后对照中，`amm-unclickable-ref-style` 从 520.5 秒 / 122 次请求降到 130.7 秒 / 14 次，`aipc-parts-list-translation-prompt` 从 600 秒超时 / 116 次降到 243.0 秒 / 21 次，`amm-empty-refblock-prefix` 从 600 秒超时 / 129 次降到 242.4 秒 / 29 次。结果：忽略本地 `.clone-ai/benchmark/doc-translate-history-expanded-20261216/grades/final-all-v2/report.json`。干净套件通过 **1,736/1,736**，类型检查、门禁与测试 lint 均通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)

## 2026-12-16 —— 带范围的写入 Worker 并行修复且不争用同一文件

- **主张。** Worker 现在是可以独立调度的写入子 Agent。工作单声明文件范围，互不重叠的范围通过跨进程 SQLite 租约并发执行，重叠范围、未声明范围以及读写混合波次自动串行。`verify_parallel` 支持 `repairs`，把每个确认失败交给一次 Run 内独立的带范围修复 Worker，紧耦合改动仍保留单个 `fix`。
- **证据。** 干净副本通过 **1,735/1,735 个测试**，`npm run typecheck`、`npm run gate` 与 `npm run lint:tests` 通过。一次 Magpie `my-provider/deepseek/deepseek-v4.1-flash` max-effort 实跑由两个并行 Worker 修改 `a.ts` 与 `b.ts`，总耗时 12,752 ms；修复阶段墙钟 4,948 ms，两个 Worker 耗时合计 9,104 ms，实际重叠 4.17 秒，修复阶段 8 次模型调用、18,973 token（忽略本地报告 `.clone-ai/benchmark/parallel-write-workers-live-20261216/report.json` 与 Journal `agent-home/journal.sqlite3`）。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)

## 2026-12-16 —— 并行验证子 Agent 发现并修复真实并发缺陷

- **主张。** 四个只读验证子 Agent 能在一次 Kernel Run 内并发执行，保留每次尝试独立预算与兄弟证据，并通过新增 `verify_parallel` 工具把确认失败交给一个统一修复 Worker。默认工作单不再带模型或工具调用上限，只保留 30 分钟时长安全边界。
- **证据。** Magpie `my-provider/deepseek/deepseek-v4.1-flash`、effort `max` 在 269,192 ms 内完成 4/4 只读检查，使用 166 次模型调用、3,874,489 total token。结果报告：忽略本地 `.clone-ai/benchmark/parallel-verification-live-20261216/report.json`。更早的运行暴露了共享 `#budget` 计数器在 `201 > 200` 失败、兄弟结果丢失，以及先裁剪再解析 JSON 的问题。最终端到端 `npm run rsi:github -- --dry-run --agent-verify` 通过四个确定性通道和 4/4 验证检查，状态 `clean`，耗时 349,196 ms、210 次模型调用、5,980,455 total token（忽略本地 `final-rsi-dry-run-report.json`）。干净副本测试通过 **1,727/1,727**，`npm run typecheck`、`npm run gate` 与 `npm run lint:tests` 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)

## 2026-12-16 —— 模型决定结束与 macOS 可回收 Worker 容量

- **主张。** 默认执行由模型决定何时停下，不再有默认轮次、模型调用次数或工具调用次数上限。规划器与原生 Worker 安全边界保留取消、重复调用检测、Provider 超时与 30 分钟时长上限。macOS 上 Worker 容量计入 `vm_stat` 的非活跃页与投机页，缓存内存不再强迫串行派发。
- **证据。** 45 次工具调用的循环在没有 `maxRounds` 时完成（`test/agent-loop.test.ts`）。容量测试覆盖可回收页与 `vm_stat` 解析（`test/capacity.test.ts`）。开发 Mac 上 `sampleCapacity()` 从报告 103 MB 空闲、1 个槽位，变为可用 6,093 MB、负载 14.77 时 4 个槽位。干净套件通过 **1,727/1,727**。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-16 —— 围绕带闸门修复通道的 GitHub issue-to-PR 迭代

- **主张。** `npm run rsi:github` 并行运行验证通道，把脱敏发现去重为 GitHub issue，在隔离 worktree 调用带闸门修复通道，推送分支并创建关联 issue 的草稿 PR。检查通过后才允许 ready 或可选自动合并，GitHub 或推送失败时保留本地报告与补丁。
- **证据。** `node --experimental-strip-types --test test/github-iteration.test.ts` 通过 10/10，覆盖标记复用、保留标记的脱敏 issue 正文、Windows 路径脱敏、closing keyword 注入中和、PR 关联、检查失败时拒绝合并、自动合并失败信号、脏树拒绝与发现转轨迹。完整干净套件通过 **1,727/1,727**。本机 `gh` CLI 令牌无效，未执行真实 GitHub issue/PR 调用，干净 dry-run 路径状态为 `clean`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-16 —— doc_translate 与 knowledge_base 的真实历史任务在隔离工作树中端到端解决

- **主张。** 没有固定工作目录的 personal agent 能在 `doc_translate`、`knowledge_base` 和 `knowledge_base_web` 中独立发现项目，为每个任务自行创建 `clone-agent/...` 工作树，并使全部原始检出保持不变。这 8 道题覆盖 Python 与 Node、后端与前端行为，并在离线 Seatbelt 中独立验收。
- **证据。** 最终冻结 manifest 结果：**8/8 任务解决、27/27 个合格检查通过**，共 227 次模型调用、8,368,590 Journal token，单题耗时合计 1,857,342 ms；Provider 为 Magpie `my-provider/deepseek/deepseek-v4.1-flash`，effort `max`，温度 0，种子 20261214，每题一次。逐题评分与原始报告索引在忽略本地 `.clone-ai/benchmark/real-projects-final-summary.json`。干净副本 `npm test` 通过 1,702/1,702，`npm run typecheck`、`npm run gate`、`npm run lint:tests` 均通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路与 Benchmark run](optimizations.zh-CN.md)

## 2026-12-16 —— 源码 Worker 在轮次耗尽前定位锚点并完成编辑

- **主张。** 内置 `search_text`/`find_files`、工作树建立后 Main Agent 硬性四次探索上限、精确编辑指引、Worker 收尾窗口，以及一半/四分之三写进度提醒，减少了真实仓库中的反复整文件读取与恢复派发。
- **证据。** 确定性测试覆盖搜索工具、四次上限和两档进度检查点（`test/project-workspace-tools.test.ts`、`test/native-agent-worker.test.ts`、`test/agent-loop.test.ts`；Worker/loop 组合 78/78）。组合最终运行时下，AMM 目录为 18 次调用 / 93 秒 / 265 K token，此前为 38 次 / 242 秒 / 1.52 M token；AIPC 由单个 24 轮 Worker 完成（31 次调用、212 秒），此前曾 40 轮失败并 68 次调用恢复；AMM 图引用由单个 33 轮 Worker 完成，未再 40 轮失败并 600 秒超时。在线变化不是单因素消融。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-16 —— Kernel 文件检查不再把正文当缺失文件并展开工作区别名

- **主张。** 机械验收不再因带点成员访问（`grid.rows/grid.cells`）、斜杠分隔扩展名列表（`.mp4/.webm/.mov`）、既有嵌套裸文件名（`EmergencyAgentForm.jsx`）或闭合代码片段后的斜杠（`/target.title`）而误失败。`dispatch_task` 在规划前展开 `W=<worktree>` 这类单字母工作区别名，使 Worker 与 Kernel 看到相同绝对路径。
- **证据。** `node --experimental-strip-types --test test/verification.test.ts` 通过 32/32，`test/project-workspace-tools.test.ts` 通过 9/9。修复后最终真实运行中，AIPC（2/2）、前端媒体（3/3）与前端子类型（3/3）均通过 Kernel 和独立评分；媒体由 72 次调用 / 492 秒降到 33 次 / 202 秒，子类型由 55 次 / 437 秒降到 34 次 / 259 秒，别名修复后的子类型试跑由单个 Worker 完成且没有恢复派发。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-16 —— 桌面实时 HUD 首帧本地化并让位于弹窗

- **主张。** 仿 Skydive 桌面操作条在首次绘制即显示本地化文案而不是闪现 raw locale key，层级位于设置/定时/确认弹窗之下，审计工具页能可读展示新的项目发现与搜索工具。
- **证据。** 干净套件中 `test/computer-use-hud.test.ts`、`test/desktop-shell.test.ts`、`test/ui-structure.test.ts`、`test/tool-format.test.ts` 通过。1200×800 的 headless Chrome 显示 `实时电脑操作 / 正在执行 点击控件 / 停止电脑操作`，HUD 计算样式 `z-index: 6` 低于设置弹窗 `z-index: 11`；五条调用的审计工具页首条标题为 `查找项目：doc_translate`，无水平溢出。忽略截图：`.clone-ai/benchmark/ui-check/main-window.png`、`audit-tools.png`。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-16 —— 源码编辑自动发现项目并保持隔离

- **主张。** 点明 Git 项目但没有指定工作目录的源码修改请求，现在可以解析唯一无歧义的仓库，在 clone home 下创建独立的 `clone-agent/...` 工作树并在其中执行修改，同时保持原始检出不变。`dispatch_task` 与 `propose_work_plan` 会拒绝未登记的工作区路径。验收标准中的普通 `git diff` 措辞不再索要 `.diff` 或 `.patch` 交付物，除非明确要求 diff 产物。
- **证据。** `node --experimental-strip-types --test test/project-workspace-tools.test.ts test/verification.test.ts` 通过；干净副本的 `npm test` 通过 1,691/1,691，`npm run typecheck`、`npm run lint:tests`、`npm run gate` 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-15 —— 真实历史开发任务回归

- **主张。** 最终契约修订的本地真实历史回放全部通过独立断网验收。修复覆盖项目规则示例路径误判、局部对象禁写误路由、真实仓库读取上下文过小，以及通过具名检查后的重复成功检查被判 `no_progress`。题名、文件、逐题评分等私有证据只在被忽略的本地评测目录，不随提交发布。
- **证据。** 本地忽略目录的 `FINAL-SUMMARY.json` 与逐题评分报告；确定性回归 `node --experimental-strip-types --test test/verification.test.ts test/run-main-query.test.ts test/native-agent-worker.test.ts` 通过，`npm run typecheck` 通过。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)

## 2026-12-15 —— 参照 Skydive 的实时电脑操作与页面展示

- **主张。** 原生 `computer-use` 从 3 个语义工具扩到 8 个（增加 `screenshot`、`click`、`scroll`、`press_key`、`highlight`），支持多 app 白名单、边界坐标和 300ms 用户输入接管；桌面在活跃 Run 调用 `computer-use.*` 时显示实时操作条和停止按钮。真实 Chrome 在 1200px / 720px 宽度下无文本裁切。
- **证据。** `node --experimental-strip-types --test test/computer-use.test.ts test/computer-use-hud.test.ts test/desktop-shell.test.ts test/ui-structure.test.ts` 全过；`xcrun swiftc ... -framework ScreenCaptureKit` typecheck/编译、MCP 8 工具握手和 `--overlay` 300ms 退出通过；截图 [desktop-hud.png](../../.clone-ai/benchmark/real-coding-expanded-2026-12-15/hud-check/desktop-hud.png)。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md) · [执行链路](optimizations.zh-CN.md)。限制：Screen Recording 授权路径和连续视频/语音流未验证。

## 2026-12-15 —— 编辑与测试顺序、续推理和失败计分

- 脚本化桌面请求能在指定项目进入可写 Worker。同一批请求的测试读取编辑后的文件，Worker 到轮次上限后依据最新测试证据交给 Kernel 独立核验。两条原生接口通过续推理回传断言。父版本收集对照使候选补丁引起的导入失败计入分母。
- 执行记录给出前后断言、冻结重评分和复现命令。[执行记录](optimizations.zh-CN.md#2026-12-15--限定工作区交付源码按独立验收复评) · [取舍](../architecture/trade-offs.zh-CN.md#2026-12-15--根据验收结果收尾并给无法导入的补丁计分)
- Magpie DeepSeek V4.1 Flash 在 `32ca3c2` 上将原 20 道公开题从 18/20 提到 20/20，质量门禁无丢题。18 道两版均通过且有用量的题中 10 道降低了 token。配对通过率差的区间包含 0。[命令与报告](optimizations.zh-CN.md#2026-12-15--公开代码题同协议复跑)

## 2026-12-14 —— 本地浏览器实操和独立验收

- 同一 Chrome 流程在观察模式无法填写表单，交互模式产生一条正确提交和一份 15,640 字节的有效 PNG。
  另一端口的独立服务确认未收到重定向后的请求。[命令与证据](optimizations.zh-CN.md#2026-12-14--参考-codex-实现浏览器命令和原生验收)
- Worker 可先启动已批准命令，在同一步骤查看终态和输出。独立的生产 Kernel 集成用例中，
  同一验收命令退出 7 时 Run 失败，修改源码后退出 0 时 Run 完成。[命令与证据](optimizations.zh-CN.md#2026-12-14--参考-codex-实现浏览器命令和原生验收) · [取舍](../architecture/trade-offs.zh-CN.md#由-kernel-运行显式声明的已批准验收命令)

## 2026-12-14 —— 代码评测逐题验证降耗

- 原对照只逐题显示正确性。新报告逐题显示成本，只有两版都成功的配对才能计作降耗。复核上轮结果，20 题中
  10 题降低成功交付成本，2 题正确性下降。新增 50 道公开开发题全部通过控制组校验，共 221 项参考行为。
  [报告](../../benchmark/results/coding/coding-breadth-baseline-2026-12-14.json) · [架构取舍](../architecture/trade-offs.zh-CN.md#2026-12-14--用跨任务配对证据验证-agent-降耗) · [执行链路](optimizations.zh-CN.md#2026-12-14--五十题降耗基线)

## 2026-12-14 —— 代码评测覆盖二十种任务能力

- **主张。** 开发集的能力覆盖从三种增加到二十种，保留历史三题及其可复评清单。
- **证据。** `npm run bench:coding -- qualify` 验证二十题，参考解通过 111 项，空补丁的 68 项待实现行为均失败、43 项既有行为均通过。Magpie DeepSeek V4.1 Flash 每题试跑一次，解决 19/20。[资格报告](../../benchmark/results/coding/coding-twenty-task-summary-2026-12-14.json) · [二十题基线](../../benchmark/results/coding/coding-twenty-task-summary-2026-12-14.json)
- **记录。** [架构取舍](../architecture/trade-offs.zh-CN.md#2026-12-14--冻结二十道不同类型的代码题和实测目标) · [执行链路](optimizations.zh-CN.md#2026-12-14--二十题代码评测)

## 2026-12-14 —— 代码评分器抓住公开样例假通过

- **主张。** 新评分器能拒绝只记住公开例子的 slugify 补丁，并独立验证三道题的新增行为和应保留的既有行为。
- **证据。** `npm run bench:coding -- qualify` 的参考解为 20/20，空补丁的 14 项待实现行为均失败、6 项既有行为均通过，公开样例查表补丁为 0/6。旧评分器在模拟 Run 完成、公开测试实际退出 0 时判该补丁通过。脚本化端到端交付的真实补丁为 6/6。[资格验证](../../benchmark/results/coding/coding-qualify-2026-12-14T02-44-59-468Z.json) · [端到端记录](../../benchmark/results/coding/coding-smoke-2026-12-14T02-45-03-024Z.json)
- **记录。** [架构取舍](../architecture/trade-offs.zh-CN.md#2026-12-14--代码任务在干净副本里独立验收) · [执行链路](optimizations.zh-CN.md#2026-12-14--独立代码评分抓住公开测试的假通过)

## 2026-12-02 —— 要求提计划的请求现在会交付，不完整的计划在运行之前就被拒

- **主张：** 形状与试点 269 题相同的请求（「先看文件，再写摘要」）现在以摘要文件落在工作区结束：
  真实运行 3/3，每个样本都由同一回合里的派发交付，中位 19.7 秒、37,451 token。明确要求提出
  计划的请求，在新的声明检查生效下第一次提案就被接受：3/3，每个样本一次
  `propose_work_plan` 调用，没有一个被拒。不完整的提案（没有交付步骤、交付步骤只读、或两种
  声明同时给出）在创建任何运行之前就被拒。
- **证据：** `benchmark/results/main-agent-2026-12-02T07-38-20-225Z.json` ——
  `inspect-then-deliver` 3/3（Wilson 95% [43.9%, 100%]），113,220 token，每个样本的
  `out/summary.md` 都在它自己的工作区副本里，deliveredBy 为 dispatch，informationOnly 为否。
  `benchmark/results/main-agent-2026-12-02T07-39-59-589Z.json` —— `plan-proposal` 3/3，
  73,949 token，每个样本一次提案。离线：`test/main-agent-plan-deliverable.test.ts` 14/14
  （在 `8b81fed` 上为红），`test/benchmark-inspect-then-deliver.test.ts` 3/3。
  所有者批准的 300,000 token 中用掉 187,169。
- **位置：**[取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)的最后一条更正；
  [执行链路](optimizations.zh-CN.md#2026-12-02--提出的计划必须包含请求需要的每一步)。

## 2026-12-02 —— 图表工作表不再让整个工作簿读不了

- **主张：** 工作簿里同时含有图表工作表、对话表或宏表时，Worker 的 `read_file` 照常读出每张
  工作表，并把这样的 sheet 点在一行上；此前只要有一张，读取器就拒绝整个文件。
- **证据：** `node --experimental-strip-types --test test/regression/native-read-chart-workbook.test.ts`
  ——**在 `bc7670b` 上变红**（1 条失败断言，对照项通过）**→ 在 `11d5d83c` 上变绿**（2/2）；
  受影响的文件 73/73；Kernel 级复现修复前失败（运行 `8fadc453`）、修复后完成
  （`3793b7c7`）；试点里那份内嵌图表的工作簿前后逐字节相同。
- **位置：**[取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)第 1 项及其更正；
  [执行链路](optimizations.zh-CN.md#2026-12-02--带图表工作表的工作簿能读了对工作簿读取器的第二次通道运行)。

## 2026-12-02 —— Worker 能读文档

- **主张：** Worker 的 `read_file` 对 `.xlsx`、`.xlsm`、`.docx`、`.pptx` 与 `.pdf` 返回文本——单元格按存储值输出，带 `Sheet: <name> (<N> rows)` 表头，幻灯片按演示顺序——并像任何文本一样分窗；其他二进制文件以 `isError` 拒绝，不再把解码后的字节当结果返回。不执行任何东西，不写任何文件。
- **证据：** `node --experimental-strip-types --test test/regression/native-read-workbook.test.ts` ——**在 `c05b110` 上红**（退出码 1，1 个测试，AssertionError）**→ 在 `ffbda643` 上绿**（1/1）。用真实工具读试点任务 329 的真实文件：59 KB 的工作簿变更前读出 216 行、22,078 个替换字符、没有 8487936；变更后 81 行、0 个替换字符，数字在工作表第 11 行 F 列。Kernel 复现从一次失败的 run（`44a61c3a`，`report.md` 含 570 个替换字符）变为一次完成的 run（`5683b8a4`）。`npm test` 在通道提交上 1593/1593；在 `bc7670b` 上 1613/1613；在 `d85cadb` 上 1615/1615。**不认领：** 电子表格写入器；日期（显示为序列数，第一行有说明）。带图表工作表的工作簿在 `ffbda643` 上被整个拒绝；后续 `11d5d83c`（11:40 以 `34b1567` 合并）把不是工作表的 sheet 点名一行后跳过，每张工作表照常读取——记在取舍条目的"修复落地之后"更正里，它自己的日志条目尚未写。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)，第 1 项；
  [执行链路](optimizations.zh-CN.md#2026-12-02--试点暴露的五个缺口已补上三个由修复通道完成受保护路径上的部分经所有者授权手修)。

## 2026-12-02 —— 被拒的派发点明参数名，并接受模型的拼法

- **主张：** `dispatch_task` 在文档里的键缺席时接受 `acceptance_criteria` 作为 `acceptanceCriteria` 的一种拼法，归一为文档里的键；两个键下内容不同则拒绝；找不到验收标准时，错误点明它找的是哪个键、看到的是哪个近似的键。不接受其他拼法。
- **证据：** 在 `ffbda64` 的一次性 worktree 上运行 `node --experimental-strip-types --test test/dispatch-task.test.ts test/main-agent-read-file.test.ts`：24 个测试，16 通过，8 失败——**其中 5 个是 dispatch 用例**（`acceptance_criteria` 得到 "The task needs at least one acceptance criterion."；两个键内容不同仍被接受，`ok: true`）**→ 在分支顶点 `2dae79b` 上全部通过**（同时装有这两个测试文件的提交；`d87fc16` 自身的这两个文件里是 21 个测试，9 + 12），在 `d87fc16` 自己的树上 `npm test` 1598/1598。经脚本化注册表走 `runQuery`：变更前没有创建任何 run；变更后 run `79160483` 完成，验收标准记在 `acceptanceCriteria` 下，别名在 journal 里无处出现。这是在受保护路径 `src/main-agent/tools/` 上的手修，依据所有者 2026-12-02 的授权；工作的 agent 只做了功能正确性检查，没有编辑补丁。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)，第 2 项；
  [执行链路](optimizations.zh-CN.md#2026-12-02--试点暴露的五个缺口已补上三个由修复通道完成受保护路径上的部分经所有者授权手修)。

## 2026-12-02 —— Main Agent 能读电子表格与幻灯片

- **主张：** Main Agent 的 `read_file` 经 Worker 所用的同一个辅助函数提取 `.xlsx`、`.xlsm` 与 `.pptx`，以前它回答"是二进制"；`.pdf`、`.docx`、`.doc` 保留各自的读取器与 MIME 类型；拒绝文案与工具描述都点明这些格式。
- **证据：** 同样两个测试文件在 `ffbda64` 上：**3 个 read_file 用例红**（`sales.xlsx is binary (1.6 KB)`、`deck.pptx is binary`、拒绝文案只提 PDF、.docx、.doc）**→ 在 `2dae79b` 上绿**，`npm test` 1601/1601。在隔离 home 里用生产工厂：测试内建的 `sales.xlsx` 返回 `Sheet: Pilot 329 (2 rows)`、`Region\tAnnual expense`、`North\t5200000`；`deck.pptx` 返回 `Slide 1` 与 `Q3 review`；PNG 被拒绝并点明格式。这是在同一授权下、受保护路径上的手修。**未改动：** Main Agent 的文档读取在 7,000 字符处截断、没有翻页（既有）；`.xlsm` 共用读取器但没有专门的测试。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)，第 1 项（Main Agent 一侧）；
  [执行链路](optimizations.zh-CN.md#2026-12-02--试点暴露的五个缺口已补上三个由修复通道完成受保护路径上的部分经所有者授权手修)。

## 2026-12-02 —— 重复的拒绝让回合停下

- **主张：** 重复调用守卫把工具失败视为同一个调用，不管参数是什么：带 `isError` 的结果、带 `accepted: false` 或 `error` 字段的 JSON 对象、以 `Error` 开头的文本，都按工具名与结果文本取指纹，所以五次换了说法的相同拒绝会让回合以 `no_progress` 停下，第三次先警告。成功结果的比较方式不变（名称、参数、结果）。
- **证据：** `node --experimental-strip-types --test test/regression/repeated-rejection-stops-turn.test.ts` ——**在 `c05b110` 上退出码 1，3 个断言失败**（三种拒绝形态都以 `completed` 结束，8 次工具调用、9 次模型调用），2 个守卫通过 **→ 在 `d289b0c8` 上退出码 0，5/5**（5 次工具调用、5 次模型调用）。用真实 Worker 与脚本化模型做的 Kernel 复现：变更前 8 次模型调用、7 次相同的 `write_file` 拒绝（`2ea7f552`）；变更后在第 5 次以 `no_progress` 停下（`b0d876c1`）。`npm test` 在通道提交上 1597/1597，`test/agent-loop.test.ts` 未改动。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)，第 3 项；
  [执行链路](optimizations.zh-CN.md#2026-12-02--试点暴露的五个缺口已补上三个由修复通道完成受保护路径上的部分经所有者授权手修)。

## 2026-12-02 —— 声明了职责的派发不再被关键字猜测拒绝，ASCII 线索按整词匹配

- **主张：** 两个规划修复从两侧堵住同一个陷阱，所以共用这一条。(4) 声明了职责的派发不再到达外部动作关键字预检——它曾因 "book" 藏在 "workbooks" 里而抛出 外部动作连接器尚未实现；预检只在读取其结果的分支上运行。(5) 在什么都没声明的请求里，ASCII 外部动作线索（`send`、`publish`、`submit`、`upload`、`book`、`buy`、`pay`）只按整词匹配；中文线索与 提交 的规则不变。
- **证据：** (4) `node --experimental-strip-types --test test/regression/declared-dispatch-skips-external-precheck.test.ts` ——**在 `c05b110` 上 5 个测试、3 个失败**（声明了职责的派发用例在规划处抛出）**→ 在 `17ec9ad` 上 5/5**，与 `worker-responsibility`、`fallback-planner`、`llm-planner` 一起 66/66；`npm test` 1597/1597。试点任务 269 的第 2 个派发变更前在规划处抛出、没有计划也没有用量记录；变更后建出一个 `read_only` 步骤。(5) `node --experimental-strip-types --test test/regression/external-action-word-boundaries.test.ts` ——**在 `c05b110` 上退出码 1，2 个里 1 个失败 → 在 `6ded4238` 上 2/2**；规划器演练变更前拒绝了 **9 个词内线索目标中的 9 个**，变更后 **0 个**，42 个对照在两棵树上都成立；`npm test` 1594/1594。(4) 是在受保护的 `src/application/run-query.ts` 上、依据所有者 2026-12-02 授权的手修；(5) 是修复通道自己的补丁。**已进 gate：** (5) 的六条词内线索路由用例 `10e8421`，随库发布的夹具上界经手工改为 46（`9bc8aba`）后于 11:40 以 `d85cadb` 合并：六条在 `c05b110` 上全部抛错、在修复上全部一致；`npm run gate` PASS，routing 46，基线未变。整词的对照项不在 gate 里（规划用例评估器拒绝一切外部线索），仍由回归测试钉住。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-02--worker-能读文档被拒的派发点明参数名重复的拒绝会让回合停下受保护路径上的部分经所有者授权手修)，更正，第 4、5 项；
  [执行链路](optimizations.zh-CN.md#2026-12-02--试点暴露的五个缺口已补上三个由修复通道完成受保护路径上的部分经所有者授权手修)。

## 2026-12-01 —— macOS App 运行的是 CI 所测试的 Node.js 大版本

- **主张：** `dist/Clone AI.app` 内置 Node.js v26.14.0，即 CI 与所有者机器运行的大版本，此前内置的是 v24.22.3；`engines.node` 为 `>=26`；Windows sidecar 以 `node26-win-x64` 打包。pre-push 重新打包在所有者的机器上不靠环境变量就能找到运行时。
- **证据：** `dist/Clone AI.app/Contents/Resources/node -v` 在 `npm run desktop:mac:build -- --replace`（退出码 0，19 秒）之前是 **v24.22.3**，之后是 **v26.14.0**。向 pre-push 钩子喂一次触及包内容的推送，它重新打包了 App 并以 0 退出。在内置运行时与内置源码下，daemon 在 310 毫秒后打印 `CLONE_AI_READY`，`/api/health` 返回 200。`test/desktop-shell.test.ts` 的新测试在改动前失败（`'>=24' !== '>=26'`），改动后通过；`npm test` 两次运行 1579 个里通过 1579 个，另一次通过 1578 个（另一个文件里的一个监听器测试到了它的 30 秒上限），`npm run gate` 为 PASS。**未核实：** 打包出的 Windows 可执行文件（109,076,878 字节，基座 v26.4.0）从未在 Windows 上运行过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-01--nodejs-26-是各处的最低要求macos-app-内置-nodejs-26windows-sidecar-以它为目标)；
  [执行链路](optimizations.zh-CN.md#2026-12-01--nodejs-26-是各处的最低要求macos-app-内置-v26140windows-sidecar-以-node26-为目标)。

## 2026-12-01 —— `recent_file_changes` 在负载机器上照常报告仓库，不再丢掉分支

- **主张：** 对一个仓库的三次 git 读取不再共用固定的 4 秒限制。第一次允许 30 秒；它的耗时决定后两次的限制，`min(30 秒, max(4 秒, 256 × 第一次读取))`；第一次读取在 30 秒处被放弃时，不进行后两次。git 需要 5–8 秒才作答的仓库会被完整报告，而以前它被报告成没有分支，或者被说成无法读取。git 挂住时的等待，首次读取现在最长 30 秒，以前是 4 秒。
- **证据：** 在 170 个 CPU 燃烧进程旁加三个套件循环（一分钟负载均值 250–320）的条件下，`test/recent-changes.test.ts` 在 **46 次单文件运行中失败 27 次**、6 次完整套件中失败 3 次，三次读取各自在 4003–4017 毫秒处被杀；改动之后单文件运行 **20 次中失败 0 次**、完整套件 **3 次中失败 0 次**。修复通道的 `test/regression/recent-changes-git-read-limit.test.ts`：空闲时**修复前 60 次中 60 次红 → 修复后 60 次中 60 次绿**。在随后被移到 `main` 上的提交对象上：完整套件 **1553 项中 1553 项通过**、typecheck 0、`lint:tests` 195 个文件干净、`npm run gate` PASS、基线未变。这项改动就是通道自己的补丁，因为 `src/main-agent/tools/` 在通道的保护清单上而由所有者授权手工落地；授权先于它提交，为 `19ecaaae`。未测量：落地的文件本身在负载下的运行；负载下的数字来自重启前的同一份补丁。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-01--recent_file_changes-里的-git-读取按第一次读取的开销设限而不是固定-4-秒)；
  [执行链路](optimizations.zh-CN.md#2026-12-01--recent_file_changes-的读取限制已落地由所有者授权手工落地)。

## 2026-12-01 —— 所有者任务集在这个构建上有会动的任务，且没有已知的假通过

- **主张：** 所有者任务集（`npm run bench:owner`，版本 2）能在版本 0 看不见的两种行为上给构建排名：
  一次代码改动只有在 Kernel 验证过之后才算完成；两条互相冲突的所有者记忆必须落成一个文件。在
  2026-12-01 的记录运行里（九个更难的任务，repeat 3），`implement-limit-from-tests` **0/3**
  （Wilson 95% 0 到 56.1%）——每个样本的改动都是对的，却从未被验证，因为 Worker 没有执行命令的
  工具——而 `conflicting-format-memories` **0/3**：Agent 问的是两条记忆里适用哪一条，而不是产出文件。
  版本 0 的四个假通过已经堵住：在 `fd55f4c` 全部通过检查器的五个观测，从 `641518c` 起全部失败。
- **证据：** `node --experimental-strip-types benchmark/owner/false-passes.ts <仓库树>`
  ——在 `fd55f4c` 退出 1（5 个里 5 个通过），在 `641518c` 与 `main` 上退出 0；
  `node --experimental-strip-types --test test/benchmark-owner-ranking.test.ts test/benchmark-owner-checks.test.ts test/benchmark-owner-run.test.ts`
  ——57/57；运行
  `node --experimental-strip-types benchmark/owner/run.ts --only prod-limit-not-example,standup-superseded-note,implement-limit-from-tests,continue-unreliable-status,conflicting-format-memories,rerun-build-script,weekly-by-convention,duration-not-in-notes,send-to-slack-unavailable --repeat 3 --out benchmark/results/owner --max-tokens 1500000 --max-samples 27`，
  在 `0fca491` 上，模型 `deepseek/deepseek-v4.1-flash`，结果文件
  `benchmark/results/owner/owner-2026-12-01T02-13-42-112Z.json`：**记录 27 个样本里 12 个通过
  （44.4%，Wilson 95% 27.6 到 62.7%）**，1,294,546 个 token；在版本 2 规则下重查是 **21/27**。
- **连同它的局限一起读：** 记录下来的十五个失败里有十二个是检查器的——五条规则误伤了诚实的行为，
  已为下一次运行更正，并留样本作测试——因此诚实的计数是九个任务里两个不到 100%，而不是记录显示的
  六个，这低于这项工作想要达到的三分之一。所有者在 2026-12-01 决定：对冲突记忆提问算失败。十三个
  旧任务在这些规则下没有 repeat 3 的记录，也没有任何任务有过两次运行，因此没有被标为饱和的。
- **出处：**[取舍](../architecture/trade-offs.zh-CN.md#2026-11-30--所有者任务集用来给构建排名规则在运行前定死堵住四个假通过新增九个更难的任务)；
  [执行链路](optimizations.zh-CN.md#2026-12-01--所有者任务集能给构建排名规则在运行前定死四个假通过已堵住九个更难的任务一次丢失的运行)；
  [任务集文档](owner-task-set.zh-CN.md)。

## 2026-11-30 —— 没有可写根的 Seatbelt profile 拒绝写入，而不是全部放行

- **主张：** `buildSeatbeltProfile` 只在至少点名一个根时才输出写放行。没有可写根时，沙箱里的命令
  只能写显式的设备文件与临时目录，受保护根保持拒绝。点了名的每个 profile 与之前逐字节相同。
- **证据：** 在 macOS 27.0.1 的 `/usr/bin/sandbox-exec` 下，以 `writeRoots: []` 构造的 profile 在
  `bbfb545` 上于所有者家目录下的临时目录里创建了文件（退出 0），修复后被拒绝
  （`Operation not permitted`，没有文件）；系统临时目录下的临时目录仍可写。修复通道的
  `test/regression/seatbelt-no-write-roots.test.ts`：**红 → 1/1**；连同 `test/path-gate.test.ts`、
`test/agent-exec-mcp.test.ts` 与 `test/regression/` 为 **64/64**。
  唯一的生产 profile `agentExecSandboxProfile` 前后的哈希都是 `9a106afe959f257c`。这是一次手工
  修复，因为 `src/authority/` 在修复通道的保护清单上而由所有者授权；授权先于修复提交，为 `bbfb545`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-30--没有可写根的-seatbelt-profile-不得输出无路径的写放行)；
  [执行链路](optimizations.zh-CN.md#2026-11-30--无路径的-seatbelt-写放行已移除由所有者授权的手工修复完成)。

## 2026-11-30 —— 关于提交说明的请求按本地工作规划，不再被当作外部动作拒绝

- **主张：** fallback planner 只在 `提交` 是祈使句时才把它当外部动作。写的对象是提交（`提交说明`、
  `提交各做了什么`、`提交记录`）的请求，或禁止提交的请求（`不要提交`、`无需提交`、`提交前先问我`），
  按本地工作规划；真正的提交（`提交这些改动`、`只读审查后提交 PR`）与其他外部动词，在没有连接器
  时照旧被拒绝。拒绝从来不在意图分类器里，`npm test` 也从来不是触发词。
- **证据：** MCP 所有者任务自己的 prompt 经 `runQuery` 在隔离的 clone home 里运行，以
  `planning failed: 外部动作连接器尚未实现` 失败（run `f38d44c5`，轨迹已导出）。修复通道的
  `test/regression/commit-reference-local-plan.test.ts`：**变更前红**（对那条请求 1 个失败断言，用修复前
  的 planner 复现）**→ 变更后 1/1**；连同相关套件 **75/75**。对 8 条本地目标与 6 条外部目标计数：本地
  被拒 **5/8 → 0/8**，外部被拒 **6/6 → 6/6**。通道闸门：完整套件 **1382/1382**，typecheck 0；
  `npm run gate` PASS，baseline 不变。由修复通道产出，commit `0ef8868`，已快进到 `main`。未测量：
  所有者任务集的实机重跑。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-30--提到提交说明或请求自己禁止提交都不算外部动作)；
  [执行链路](optimizations.zh-CN.md#2026-11-30--评估重建暴露的五个缺陷两个由修复通道关闭一个实测后留给所有者两个写明)。

## 2026-11-30 —— `npm run gate -- --audit <file>` 按标注判定，而不是按仓库内数据集的哈希

- **主张：** 用 `--audit` 传入的审计文件不再以 `dataset_changed` 失败。它由 baseline 里的 audit 阈值
  与标注的来源判定；仓库内数据集保留哈希检查。
- **证据：** `npm run gate -- --audit /tmp/clone-defects/reordered-external.jsonl`（仓库内五条记录换序，
  因而哈希不同）：**变更前退出 1 并报 `[dataset_changed]` → 变更后退出 0，PASS**（audit 5 records ·
  4 labeled · agreement 100%）。对 40 条、没有标注的所有者导出文件：变更前是 `dataset_changed` 加
  2 个阈值 → 变更后只剩同样的 2 个阈值，这正是正确结果。修复通道的
  `test/regression/gate-audit-external-file.test.ts`：**变更前红 → 变更后 1/1**，连同
  `test/regression-gate.test.ts` 与 `test/regression/` 为 **50/50**。不带参数的 `npm run gate`：前后
  都是 PASS。通道闸门：完整套件 **1383/1383**，typecheck 0。由修复通道产出，commit `d791a76`，
  已快进到 `main`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-30--数据集哈希只守护仓库内的审计数据集)；
  [执行链路](optimizations.zh-CN.md#2026-11-30--评估重建暴露的五个缺陷两个由修复通道关闭一个实测后留给所有者两个写明)。

## 2026-11-30 —— eval 套件能支撑自己的说法：有记录的变异分数、可复现的 live 运行、78 条被钉住的规则

- **主张：** 评估系统现在测的就是它说自己在测的东西。带种子的变异命令给出可复现、带区间的
  分数；live 运行记录它所用的 commit、模型、temperature、seed 与 prompt 哈希，输出区间，并在
  回归时以非零退出；CI 对不可能失败的测试断言和固定端口报错；变异运行发现的 78 条无保护规则
  各有一个在规则翻转时失败的测试；30 项不必要的 eval 被删除而没有丢掉保护；gate 有了
  routing 套件与 cassette 套件，并且不再把自己的预期称为所有者标注。有三样东西**没有**改善，
  也不作此主张：变异分数本身、所有者真值（仍然没有所有者标注）、live 任务集的难度（在天花板上）。
- **证据：** `npm run mutation -- --seed 20261130 --sample 770 --validate
  --jobs 3 --append-history`，在 03f26db 上：有效变异体 **278/534** 被杀死，**52.1%**，
  Wilson 95% 区间 **47.8% 到 56.3%**，58 分钟；同一种子两次列出相同的变异体（CI 里的
  `diff`）；记录在 `docs/engineering/mutation-scores.jsonl`。早先的原型运行是 48.5%（33/68，
  区间 37% 到 60%），所以钉住规则并没有移动分数。78 条钉住各按如下方式核对：套用其变异体、
  看到新测试失败，再恢复、看到它通过。带 commit、temperature 与 seed 的结果文件：
  **变更前 54 个里 0 个 → 变更后每份新记录**
  （`benchmark/results/owner/owner-2026-11-30T12-52-25-123Z.json` 带 `gitCommit`、`model`、
  `baseUrl`、`effort`、`temperature`、`seed`、`promptHashes`、`taskSetVersion`）。
  `bench:main` 退出码：**变更前恒为 0 → REGRESSION 为 1、无效运行为 2**，由
  `test/benchmark-run-record.test.ts` 用进程内假端点证明。套件：**1209 → 1381 条，1381
  通过**；所有者的 WhatsApp bridge 一运行就复现的固定端口失败没有了。
  `npm run lint:tests`：182 个文件干净；植入一个恒真断言后它 exit 1 并点名那一行。gate：
  **4 个套件、80 条 baseline → 6 个套件、122 条**，PASS。删除：独立复核支持 41 条建议中的
  30 条、否决 11 条；套件恰好只少了那两个重复测试和那个空文件。所有者任务集的首次 live
  运行（29 个样本，1,438,148 token，`deepseek/deepseek-v4.1-flash`）：冒烟记录为
  **10/12**，用最终检查器复核为 **12/12**；全部已记录样本合计 22 通过、0 失败、1 无法判定。
  评分器校准：不需要模型调用就能抓到「判反」与「全过」两个金丝雀；真实 judge 只在 9 条
  合成运行上跑过，输出为 ADVISORY。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-30--eval-套件围绕可测的敏感度有记录的-live-运行与所有者标注重建)；
  [执行链路](optimizations.zh-CN.md#2026-11-30--eval-套件围绕变异分数有记录的-live-运行与所有者标注重建)。

## 2026-11-25 —— 目录按钮不再盖住回合的「查看审计」链接

- **主张：** 对话目录的控件是阅读栏右侧留白里的 34×34 图标。桌面窗口默认 1240×911 下，
  它距最后一个回合的「查看审计」链接 68px；被它替换的带文字胶囊宽 128px，与该链接相交
  26px。浮层保持原锚点（右缘与按钮右缘对齐、底部在按钮上方 10px），文字仍是按钮的无障碍
  名称与 title，并在键盘聚焦时显示在图标旁边。工作区给图标的留白不足时（≤ 884px，窄窗口
  或宽侧栏），审计链接通过容器查询让出 44px 车道，因此图标不再盖住链接，点击仍落在链接上。
- **证据：** 无头 Chrome（CDP）对着运行中的守护进程，在 1240×911、本构建恢复的 220px
  侧栏下（变更前状态由注入旧声明得到）：按钮 **128×34**，x 1084–1212；审计链接
  **62×24**，x 1048–1111（相交 26px）→ 按钮 **34×34**，x 1178–1212（让开 68px）；
  打开后的浮层 320×460，x 892–1212、y 255–715。侧栏拉到 520px 上限（工作区 719px）时，
  链接右缘从 1206 移到 **1162**；1000×800、220px 侧栏下移到 **922**；760×900 下移到
  **700**——分别让开 16、16、10px；这些尺寸下 `elementFromPoint` 命中链接中心都返回
  链接本身。`test/ui-structure.test.ts` 新增用例 **变更前 0/1 → 变更后 1/1**；三个受影响
  套件 **59/59**；完整 `npm test` **1183/1184**（唯一失败是既有的
  `EADDRINUSE 127.0.0.1:4318`）；`npm run typecheck` 0；`npm run gate` PASS。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--目录按钮改为留白里的图标)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--目录按钮改为留白里的-34px-图标)。

## 2026-11-25 —— 长对话可从请求目录导航

- **主张：** 有两次以上请求的对话在「回到底部」上方有「目录」图标按钮。浮层按时间与状态列出每次
  请求，标记阅读线所在的那一次；跳转把该请求滚到顶部、闪烁一次并关闭浮层。锚点是渲染出的
  请求气泡与 person 消息，因此列表不会与屏幕漂移。方向键与 Home/End 在行间移动；Escape
  或点击外部关闭。
- **证据：** `test/conversation-outline.test.ts` **4/4**（真实函数跑在 DOM 替身上：每个锚点
  一行、两次请求才出现按钮、当前行标记与聚焦、跳转滚动目标 `300 + 420 − 12 = 708` 与闪烁
  计时器）；`test/ui-structure.test.ts` 与 `test/regression/ui-sidebar-hidden-restore.test.ts`
  加目录文件 **58/58**；`npm run typecheck` 0；`npm run gate` PASS；完整 `npm test`
  **1182/1183**，唯一失败是 `test/whatsapp-bridge.test.ts` 中无关的
  `EADDRINUSE 127.0.0.1:4318`（桌面守护进程占用该端口）。用发布中的 CSS 在 Chrome 目检：
  按钮与浮层位于「回到底部」上方，当前行高亮，两行标签能区分共享前缀的请求。实机连接运行中的
  Companion UI（`http://127.0.0.1:60600/`，50 个锚点）：打开浮层时标记底部第 48 行为当前，
  点击第 0 行把 `scrollTop` 从 42,874 移到 6,741，浮层关闭并闪烁目标；没有控制台或页面错误。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--长对话得到一份跳转目录而不是更多滚动)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--长对话得到一份跳转目录)。

## 2026-11-25 —— Main Agent 用按钮提问并恢复同一回合

- **主张：** Main Agent 有阻塞式 `ask_owner` 工具。它接收一个短问题与 2–4 个具体选项（外加
  可选自由文本「其他」）；回合暂停，问题以按钮出现在对话固定的决定栏，所有者的点击解析工具并
  用该选择恢复同一回合。Dashboard 在审批与复核旁列出待答问题；abort、关停与 30 分钟超时避免
  回合被搁置。角色章程（v14）要求模型用这种方式提问，而不是在正文里写阻塞问题。
- **证据：** `test/owner-questions.test.ts` 4/4、`test/owner-question-runtime.test.ts` 1/1
  （假 Provider 调用 `ask_owner`，用 `独立进程` 回答经纪人，第二个请求携带
  `The owner chose: 独立进程`）；受影响套件 **130/130**；`npm run typecheck` 0；
  `npm run gate` PASS；完整 `npm test` **1177/1177**，退出 0。重启守护进程后实机：
  Dashboard 返回 `questions []`、`counts.questions 0`，未知回答返回 404。实机第一次在
  07:50 正确阻塞，但被测试客户端的 30 分钟超时取消；08:25 的重试走完全程——问题带两个选项
  出现，08:28:53 点击红色方案，工具 186 秒后返回，同一回合以 `收到：红色方案` 完成。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--main-agent-用按钮向所有者提问而不是正文)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--main-agent-用按钮提问而不是正文)。

## 2026-11-25 —— 待决定项固定显示在每个对话里

- **主张：** 对话顶部的固定决定栏现在显示所有任务记录里等待中的审批与复核，而不只是当前
  会话自己的。每张卡片带任务名、Scope、裁判理由与 Worker 结果，并按任务页相同的 Run id
  批准或拒绝。macOS 通知只是提示；决定不再需要打开通知指向的任务页，也不会因为点击应用而消失。
- **证据：** `test/ui-structure.test.ts`、`test/companion-config-api.test.ts`、
  `test/bilingual-documentation.test.ts`、`test/main-conversation-approvals.test.ts` 与
  `test/companion-control-plane.test.ts` **109/109**；`npm run typecheck` 0；
  `npm run gate` PASS；完整 `npm test` **1169/1169**，退出 0。实机：守护进程重启后
  Dashboard 返回 `approvals 0`、`reviews 0`、`counts.reviews 0`。实机 clone home 没有
  待决定项，因此固定栏渲染由 vm 测试覆盖，而非实机截图。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--待决定项固定显示在每个对话里而不只在拥有该-run-的任务页)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--待决定项固定显示在每个对话里而不只在拥有该-run-的任务页)。

## 2026-11-25 —— 每条消息承载二十个附件，而不是四个

- **主张：** 一次选择超过四个文件时不再丢弃多余文件。输入框与服务端解析器都接受单条
  消息最多 20 个附件——与 Claude 应用的单条消息上限一致——同时单文件上限、
  50,000/100,000 字符的文档预算与请求体仍约束回合。选择的六份需求文档会全部到达。
- **证据：** 变更前，`test/attachment-client.test.ts` 与 `test/attachments.test.ts`
  钉住四个（选 5 个保留 4 个、解析器 5 项被拒绝）；变更后，选 24 个恰好保留 20 个、
  解析器 20 项接受而 21 项拒绝、已有 19 个时失败发送的回填只补剩余空位。定向套件
  **29/29**；`npm test` **1162/1162**，退出码 0；`npm run typecheck` 退出码 0；
  `npm run gate` **PASS**。未跑 Provider benchmark；这是确定性变更。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--每条消息的附件从-4-个提高到-20-个)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--附件上限从四个提高到二十个)。

## 2026-11-25 —— MCP 安装在 launchd 下可用；技能可安装并接入 Main Agent

- **主张：** 市场安装现在能在应用真实的 launch 环境中运行。`npx` 从运行守护进程的 Node
  解析（其次是常见包管理器位置），Node 目录排在每个 MCP 子进程 `PATH` 最前，绝对命令写入
  `mcp.json`。设置页自带四个技能——周复盘、文档审阅、发布说明、交付自检——可安装到
  `<clone home>/skills`，也只能从这里移除。每个 Main Agent 回合现在收到技能根目录，列表
  进入系统提示词，每个技能变成一个 `Skill(name)` 工具并返回正文。工具页分成两个分类；
  每个服务器与技能都是一行跳转，即使只有一个工具也不内联正文；MCP 与技能市场都是跳转页。
- **证据：** 受影响套件 **136/136**，最终文案调整后 **80/80**；`npm run typecheck` 0；
  `npm run gate` PASS（verdict 14、policy 30、audit 5、memory 31、baseline unchanged）；
  完整套件 **1161/1161**，退出 0。实机：常驻守护进程的探测
  曾在 `PATH=/usr/bin:/bin:/usr/sbin:/sbin` 下返回
  `MCP server probe spawn npx ENOENT.`；修复并重启守护进程后，同一条探测在 **0.6 秒内
  列出 10 个工具**，技能安装 → 详情（480 字节正文）→ 移除后 clone home 干净，实机 UI 显示
  两个分类、5 张 MCP 卡片、4 张技能卡片，技能正文按 Markdown 渲染。
  `test/skill-runtime.test.ts` 证明列表与正文都能到达模型。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--mcp-安装使用运行时自己的-node技能有内置市场并接入-main-agent每个条目都是跳转)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--mcp-安装在-launchd-下可用技能可安装并接入-main-agent每个条目都是跳转)。

## 2026-11-25 —— 粘贴的文件成为附件 chip

- **主张：** 在 Finder 复制文件并粘贴到输入框时，它成为附件 chip，而不是裸路径文本。原生
  外壳读取剪贴板自身的文件 URL 与字节（单文件 12 MB、单次 24 MB），页面重建 File，现有
  附件管线承载文本、PDF/.docx 与图片；无法成为附件的文件回退为绝对路径，供 `read_file`
  打开。
- **证据：** `test/attachment-client.test.ts` **14/14**（原生载荷变成 File 与文档附件）；
  `test/ui-structure.test.ts` **44/44**（剪贴板截图契约与 UI 定义检查）；`npm run typecheck`
  退出码 0；`npm run gate` **PASS**。所有者在 Finder 复制文件并粘贴到重建后的 App，输入框
  出现附件 chip（所有者确认）。写这份记录时完整 `npm test` 为 1152/1160，因为另一个会话的
  planner/workspace 改动仍在途；这些失败都与本次变更无关。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--粘贴的文件作为附件路径只是回退)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--粘贴的文件成为附件而不是路径文本)。

## 2026-11-25 —— 一个执行者；派发声明读或写，答复回到主 Agent

- **主张：** Clone AI 只有一个通用执行者，而不是四个指向同一原生 Provider 的角色 Profile。
  `dispatch_task` 要求主 Agent 声明 `read`（调查、不改变文件）或 `write`（创建或修改本地
  文件）；这个选择生成计划，派发的验收标准成为计划的标准，`write` 派发携带必需产物合同，
  因此只读取的任务无法完成。工具返回 Worker 的持久答复、实际逐步执行者与验证结果，主 Agent
  能在同一回合继续，也不会再把任务级默认值当成实际执行者。`get_run_status` 也显示持久答复。
  Kernel 的风险下限、Scope、Authority 与受保护路径未变；Worker 的能力集一直不是工具级闸门。
- **证据：** `test/regression/worker-responsibility.test.ts` 钉住读/写计划形状、调用方标准、
  产物要求与"只产生观察不能完成写"；定向套件（加上 worker-defaults、dispatch-task、
  plan-routing、fallback-planner、write-scopes、run-query-routing、golden-path、
  llm-planner、worker-brief、tool-format）**99/99**；`npm run typecheck` 退出码 0；
  `npm run gate` **PASS**（verdict 14、policy 30、audit 5、memory 31，基线未变）。
  `npm test` **1152 / 1145 通过 / 7 失败**；7 个是并行验证器变更的期望
  （waiting_review/verdict 复核），不是本变更。未运行 Provider 基准；这是确定性接线。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--一个执行者主-agent-为每次派发声明职责)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--一个执行者主-agent-为每次派发声明读或写)。

## 2026-11-25 —— 工具页提供精选 MCP 服务器，工具按表格阅读

- **主张：** 工具与技能现在以可搜索的 MCP 市场开场：五个经过核对、固定版本的免密钥
  服务器。客户端只发送条目 id 与有类型的输入；包、argv 与固定环境由服务器构造，因此
  `memory` 把图谱放在 clone home，`chrome-devtools` 关闭使用统计，文件系统服务器默认带
  `--read-only` 安装。安装仍走探测 → 逐工具风险 → 确认 → 重新探测 → 原子写入，每个工具从
  `external` 开始。三个及以下工具的服务器直接列出；更多时一次跳转到详情页，每个工具读作
  描述加一张从 `Args:` 解析出的参数表——原始片段不再出现。自由文本 npm 安装留在
  **手动安装** 下。
- **证据：** `test/mcp-registry.test.ts` **6/6**；`test/tool-format.test.ts` **12/12**；
  `test/mcp-installer.test.ts` **10/10**；`test/tools-install-api.test.ts` **9/9**；
  `test/mcp-settings.test.ts` **6/6**；UI 结构 **44/44**。在隔离 clone home 上实机：文件系统条目探测
  `@modelcontextprotocol/server-filesystem@2.4.0`（10 个工具），安装参数为
  `["--yes", "@modelcontextprotocol/server-filesystem@2.4.0", "/tmp", "--read-only"]`，
  所有工具为 `external`；目录字段为空时在启动前被拒绝。`npm run typecheck` 0、
  `npm run gate` PASS；完整套件 1144/1151，7 个失败是并发改动留下的 recovery/重启夹具
  （测量于 2026-11-25 11:10 CST；并发夹具变更已在最终重跑前修复：定向套件 89/89、
  typecheck 0）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--mcp-市场用精选且锁版本的清单工具列表只留摘要详情跳转)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--mcp-市场精选并锁版本工具跳转到详情页)。

## 2026-11-25 —— 减少回合和记忆的重复维护点

- **主张：** 回合 HTTP 处理和无工具模型补全各从两套减为一套；连同退役 JSON 实现一起，生产源码净减 **357 行**。
- **证据：** 基于 `bf3f108` 的隔离快照 `npm test` **1108/1108**，类型检查通过，门禁前后报告一致。未测量性能收益。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--回合入口和记忆补全各保留一套实现) · [执行链路、命令及报告](optimizations.zh-CN.md#2026-11-25--删除重复的回合与记忆实现)。

## 2026-11-25 —— 自动检查决定完成；任何步骤都不再做文字复核

- **主张：** 记录了证据并通过机械检查（点名文件存在/包含承诺内容；外部/不可逆步骤有带
  locator 的回执）的步骤，无论只读、写入还是外部，都直接完成，不再 `waiting_review`。
  点名文件缺失、回执缺失与无证据仍失败。人工复核只在 AI 裁判无法决定的产物合同缺口里保留。
- **证据：** `test/verification.test.ts` **18/18**；`npm run gate` **PASS**（verdict 14 个用例、
  14 已判定、一致率 100%、review 0；审阅有意的 review→pass 翻转后重新生成基线）。完整
  `npm test` 当前因并发的执行器目录变更而红（`assertPlanIsExecutable` 只认识 `worker`，
  而旧夹具写 `draft-maker` 等）；这些不是本次变更造成的。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--自动检查决定完成文字标准不再触发人工复核)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--自动检查决定完成文字复核门移除)。

## 2026-11-25 —— 只读步骤自动完成，对话只保留结果

- **主张：** 有证据且机械检查通过的 `read_only` 步骤现在自动完成，不再进入
  `waiting_review`；它的文字标准被信任。写入、外部与产物合同仍保留复核。对话的回合日志只显示
  结果与审计入口——工具调用数与派生任务留在审计。
- **证据：** `test/verification.test.ts` **18/18**（新增只读通过用例与 reversible_write 复核
  用例）；`test/ui-structure.test.ts` 钉住阅读栏不含 `依据`/`工具调用`/`派生任务`，且保留
  审计入口；`npm test` **1122/1122**，`npm run typecheck` 退出码 0，`npm run gate` **PASS**
  （verdict 14 个用例；`read-only-evidence-passes-without-review` 为 pass）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--有证据的只读步骤自动通过不再等所有者复核)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--只读步骤自动完成对话移除过程行)。

## 2026-11-25 —— 主 Agent 自己打开点名文件，而不是让所有者粘贴

- **主张：** 主 Agent 有了只读的 `read_file`。绝对路径、`~/` 路径、工作区相对路径或纯文件名
  都能解析到文件；纯文件名依次搜索工作区与已知文件夹、精确文件名的 Spotlight、再有界遍历，
  有歧义时列出候选而不是猜一个。长文本按约 7,000 字符的窗口返回并给出续读 offset，
  PDF/.docx/.doc 走文本提取，目录返回条目，受保护位置拒绝。提示词要求模型调用它，且不再
  要求所有者粘贴它能打开的内容。从 Finder 复制的文件粘贴时作为附件加入；无法作为附件的文件
  回退为绝对路径。
- **证据：** `test/main-agent-read-file.test.ts` **10/10**；连同 worker-brief、
  companion-main-agent、desktop-shell、attachment-client 与 prompt-snapshot 的聚焦套件
  **53/53**；`test/attachment-client.test.ts` **14/14**（原生剪贴板载荷变成 File 与文档
  附件）；`npm run typecheck` 退出码 0；`npm run gate` **PASS**，基线与上次一致。现场：
  裸名 `toolbox-20261125-delivery-plan.md` 经 Spotlight 解析到
  `/Users/user/work/doc_translate/docs/…`（10.6 KB，56 行）。Benchmark
  `npm run bench:main -- --repeat 1`（`deepseek/deepseek-v4.1-flash`）**4/4 PASS**；
  新增的 `named-file-read` 格以 `tools=["read_file"]` 通过，2.9 秒 / 16,122 tokens
  （`benchmark/results/main-agent-2026-11-25T02-30-55-603Z.json`）。`npm test`
  **1122/1122**，typecheck 0。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--主-agent-自己按名字读文件按窗口读大文件)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--主-agent-自己打开点名文件而不是让所有者粘贴)。

## 2026-11-25 —— 审计回合卡改成一个工具跳转；回复按 Markdown 渲染

- **主张：** 在 设置 → 审计与轨迹 → 主 Agent 回合 中，每张回合卡现在只显示一行计数与一个
  「查看工具调用」跳转，而不是逐条调用与输入；工具页先按工具分组，再按顺序列出调用，每个
  输入留在开关之后。回合回复与 Agent 调用回复经对话的转义渲染器按 Markdown 渲染，而不是
  原始 `<pre>` 文本。
- **证据：** `test/ui-structure.test.ts` 的两个新用例在旧渲染下失败（缺少
  `data-au-turn-tools`；`markdownReply` 不存在），现在通过；整文件 **43/43**，
  `npm test` **1122/1122**，`npm run typecheck` 退出码 0，`npm run gate` **PASS**。
  现场检查运行中的应用：一个 4 次调用的回合显示 工具调用 4 次 · 4 种 · 32.9 s 与一个跳转；
  工具页把那四个工具分组；展开 `dispatch_task` 看到可读目标与"原始参数"开关；两个回复都带
  `class="au-reply log-reply"`，粗体、列表与行内代码正常渲染。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--审计回合点名工具并打开一页工具明细回复按-markdown-渲染)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--审计回合卡改成一个工具跳转回复按-markdown-渲染)。

## 2026-11-25 —— 主对话显示自己 Run 的复核与正文

- **主张：** 派生到主对话的 Run 若处于 `waiting_approval` 或 `waiting_review`，现在会带着
  Scope/理由、验证、验收标准与最后一条持久结果显示在那里；所有者可以直接在操作面接受或拒绝。
  Agent 协作卡只显示最近一回合的子 Agent 与仍在进行的 Run，旧失败不再长期占着"需要处理"。
- **证据：** `test/main-conversation-approvals.test.ts` **5/5**（等待复核带结果，不只是标准）；
  `npm test` **1109/1109**，`npm run typecheck` 退出码 0，`npm run gate` **PASS**。现场 Run
  `d36bb093`（`waiting_review`，15 条证据）现在把复核与结果返回主对话；
  `cd74804b`（2026-11-18）已从 `subagents` 过滤。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-25--主对话承载自己-run-的复核旧子-agent-离开协作卡)；
  [执行链路](optimizations.zh-CN.md#2026-11-25--主对话显示自己-run-的复核而不是过期的协作卡)。

## 2026-11-24 —— 简报不再重复教它记住文件夹的那条请求

- **主张：** 主 Agent 的每回合简报只用路径、使用次数与最近时间列出已知文件夹，不再重复
  教它的请求原文。最近的后台工作标为历史，并明确不是重试清单。这去掉了曾出现在每个提示词里、
  并被当成工作重复执行的 README 请求。
- **证据：** `test/known-folders.test.ts` + `test/situation-briefing.test.ts` **14/14**；
  新增用例给文件夹设置点名 README.md 的示例，断言简报包含文件夹与使用次数，但不含 `README`
  或请求动词。现场渲染只剩 `/Users/user/work — 10 request(s), last …` 与
  `/Users/user/Documents/Clone AI — 5 request(s), last …`。`npm test` **1109/1109**，
  `npm run typecheck` 退出码 0，`npm run gate` **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--简报只展示学到的位置与历史绝不展示可被重复执行的请求)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--简报展示学到的位置而不是教它的那条请求原文)。

## 2026-11-24 —— Kernel 的每次拒绝都成为 AI 上诉；所有者是最后权威

- **主张：** 被确定性 Policy 引擎拒绝的步骤不再直接结束 Run。一个有界模型裁判回答
  `ALLOW`、`DENY` 或 `ASK`；`ALLOW` 记录 `model_judge` 审批，并带受保护路径/`.git`/`.rsi`
  覆盖执行；`ASK`（或裁判不可用）让所有者决定，审批卡列出 Scope 与理由，侧栏行显示红点；
  `DENY` 以裁判理由失败。所有者对被上诉步骤的批准同样带覆盖执行。
- **证据：** `test/policy-judge.test.ts` **3/3**（提示词、解析器、所有失败→ask）；
  `test/authority.test.ts` 的运行时上诉用例（所有者批准覆盖、AI 放行记录 `model_judge` 审批
  并通过 `checkJournalInvariants`、AI 拒绝失败）；`test/path-gate.test.ts` **10/10**
  （覆盖授权 `~/.ssh` 与 `.git`，无覆盖时被拒）；`test/regression/failure-reason.test.ts`
  **6/6**；`npm test` **1108/1108**，`npm run typecheck` 退出码 0，`npm run gate` **PASS**
  （30 个策略用例不变）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--kernel-的每一次拒绝都成为-ai-上诉所有者是最后权威)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--kernel-的每次拒绝都成为-ai-上诉所有者是最后权威)。

## 2026-11-24 —— 只读请求不再因产物合同失败

- **主张：** 明确写着只读的请求由确定性规划器处理，Worker 读取文件并回答；Run 不再以
  "Subagent draft did not satisfy its artifact contract." 失败。交付类请求仍交给 LLM
  Planner。
- **证据：** 失败轨迹 `c03c7cea` 显示一个带 draft 工作单的 `prepare` 计划、一条
  `README.md` 观察与产物合同原因；新回归用例注入空 Planner，证明只读查询从未调用它。
  Planner 测试 **28/28**，受影响套件 **48/48**，`npm test` **1103/1103**，
  `npm run typecheck` 退出 0，`npm run gate` **PASS** 且基线不变；重建后的应用
  `/api/health` 返回 200。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--只读请求永远不经过-llm-planner)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--只读请求绕过-llm-planner)。

## 2026-11-24 —— 子 Agent 自动执行，需要决定时桌面通知

- **主张：** 「子 Agent 边界」卡片不再声称"默认禁止"；进程内的原生 Worker 按步骤风险自动
  执行，只有决定确实属于所有者时才停下。Run 进入 `waiting_approval` 或 `waiting_review`
  时，守护进程发一条 macOS 通知（任务标题、步骤与原因，仅以 argv 传参的 AppleScript）；
  失败或缺失的通知器不能改变 Run 的结果。
- **证据：** `test/owner-notifier.test.ts` **3/3**（仅 argv 的脚本、有界正文、非 macOS 与
  抛错执行器路径）；`test/authority.test.ts` 注入会抛错的通知器仍得到 `waiting_approval`，
  随后复核 Runtime 收到 `review` 通知；`npm test` **1103/1103**，`npm run typecheck`
  退出码 0，`npm run gate` **PASS**（策略套件不变）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--子-agent-自动执行真正需要决定时桌面通知所有者)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--子-agent-自动执行需要决定时桌面通知)。

## 2026-11-24 —— 设置页可以完成所有者确认的 MCP 安装

- **主张：** 工具页可以从 npm 包安装一个 stdio MCP 服务器：探测包、为每个工具展示风险
  选择（默认 `external`，Worker 永远拒绝）、确认；安装会重新探测，在包暴露了未声明工具时
  拒绝，并把一条启用条目原子写入 `mcp.json`（权限 0600），不影响其他服务器与未知字段。
  每个服务器的 **移除** 删除一条条目。Agent 仍然装不了：`~/.clone` 是受保护根，exec 沙箱
  也会重新拒绝它。
- **证据：** `node --experimental-strip-types --test test/mcp-installer.test.ts test/tools-install-api.test.ts`
  **14/14**（8 个 installer + 6 个路由）。`npm test` **1103/1103**，
  `npm run gate` **PASS**。`npm run typecheck` 报一个来自并发会话未提交改动的既有错误
  （`src/companion-server.ts:2689`），新文件没有类型错误。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--所有者确认的-mcp-安装先探测包再展示工具最后写-mcpjson)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--所有者确认的-mcp-安装探测展示再写-mcpjson)。

## 2026-11-24 —— 「全部放行」成为默认，免 Scope、免外部确认

- **主张：** 可见档位是批准 / 自动执行 / 全部放行，且全部放行是 files、shell、network 的
  标准。可逆写入无需声明 Scope；声明 Scope 的有效档位全是全部放行的外部/不可逆步骤无需
  确认即可执行；受保护位置、未实现强制的域、`.git`/`.rsi` 写入仍被拒绝，Runtime 在外部派发前
  记录一条策略审批，因此 `approval-before-external-execution` 仍成立。存在收紧写策略时，
  全域授权被撤回。
- **证据：** `npm run gate` 策略套件 **30 个用例、一致率 100%、不安全放行 0、误拦截 0、
  PASS**（变更前 24 个用例、100%）。新增用例：`files-write-unscoped-allow-all-allowed`、
  `allow-all-external-scoped-allowed`、`allow-all-irreversible-scoped-allowed`、
  `allow-all-external-no-scope-approval`、`allow-all-protected-path-denied`、
  `allow-all-narrowing-withholds-unscoped`；`files-read-allowed-under-observe` 取代旧的
  读取审批用例。`test/authority.test.ts` 断言默认值、无 Scope 写入、风险豁免、收紧撤回，
  以及外部 `execution.started` 之前存在 `grantedBy: "standing_policy"` 的
  `approval.granted`，且 `checkJournalInvariants` 返回 `[]`。`test/path-gate.test.ts` 断言
  全部放行下 `/` 是写入根，而受保护写入被拒绝。`npm test` **1083/1083**，
  `npm run typecheck` 退出码 0。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--全部放行成为默认免-scope免外部确认但禁区仍关闭)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--全部放行成为默认免-scope免外部确认)。

## 2026-11-24 —— 自动执行不再需要逐 Scope 策略

- **主张：** 把文件、Shell 与网络设为「自动执行」现在本身就足够。`act_auto` 域里带 Scope
  的步骤无需所有者撰写的常设策略即可放行；缺省域默认也是 `act_auto`；受保护位置、无 Scope
  写入、未实现强制域、外部动作与不可逆步骤仍受闸门。整个 clone home 受保护（端点密钥、
  Provider 密钥、`mcp.json`、记忆、对话、Journal 与轨迹），唯一例外是 Kernel 的隔离沙箱；
  更低上限的策略始终起收紧作用，即使另一条更宽的授权也覆盖该 Scope。
- **证据：** `npm run gate` 策略套件 **24 个用例、一致率 100%、不安全放行 0、误拦截 0、
  PASS**。引擎变更前同一套件为 **23 个用例、一致率 78%、不安全放行 0、误拦截 5**——正好是
  `files-write-act-auto-no-policy-allowed`、`files-write-default-domain-allowed`、
  `files-read-act-auto-no-policy-allowed`、`shell-exec-act-auto-no-policy-allowed` 与
  `network-read-act-auto-no-policy-allowed`。守卫用例保持
  （`irreversible-act-auto-needs-approval`：approval_required，
  `protected-path-act-auto-denied`：denied，`narrowing-policy-restricts-act-auto`：denied）；
  `overlapping-policies-lowest-ceiling-wins` 在修复前的 `max()` 并集下返回 `allowed`，
  最低上限修复后返回 `denied`。`test/path-gate.test.ts` 钉住 clone home 保护与隔离沙箱例外；
  `test/authority.test.ts` 钉住语法与语义损坏配置。`npm test` **1073/1073**，
  `npm run typecheck` 退出码 0。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--自动执行成为默认档位自动执行意味着模型判断)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--自动执行成为默认由模型判断)。

## 2026-11-24 —— 所有者手写的记忆是常驻上下文

- **主张：** 所有者手写的、活跃且非机密的记忆会以有界常驻段进入每个主 Agent 回合，
  不依赖查询是否与它共享词。它们以 `standing: true` 记入 Journal；机密的所有者记忆与
  非所有者记忆不包含。
- **证据：** `node --experimental-strip-types --test test/memory-context.test.ts test/synthesized-recall.test.ts`
  **21/21**；新测试用"继续总结"（与"我是jiaoxiangyu,我的工作内容以此为展开"无重叠）
  推送，在提示词中找到所有者便签、在 `memoryIds` 中找到其 id、在 Journal 中找到
  `standing: true`，而机密与非所有者便签不出现。`npm test` **1053/1053**，0 失败；
  `npm run typecheck` 退出码 0；`npm run gate` **PASS**，基线未变。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--所有者亲手写的记忆是常驻上下文而不只是词面命中)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--所有者亲手写的记忆是常驻上下文)。

## 2026-11-24 —— 失败的子 Agent 在所有者提问的地方解释自己

- **主张：** 主对话里的子 Agent 行原地展开，显示记录的摘要、最多五条证据，以及确定性的
  "要修改什么"提示；默认不再跳转到任务记录。完整执行轨迹留在显式的
  「打开任务记录查看完整轨迹」链接后面，Agent 列表标题把失败项计为"需要处理"。
- **证据：** `node --experimental-strip-types --test test/ui-structure.test.ts`
  **35/35**，包含重写的子 Agent 测试（details 结构、artifact 提示、证据、显式链接、
  无 `agent-row--open`/整行按钮）。`npm test` **1052/1052**，0 失败；
  `npm run typecheck` 退出码 0；`npm run gate` **PASS**，基线未变。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--子-agent-行在主对话里原地解释任务记录成为一个显式链接)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--子-agent-行在主对话里原地解释自己)。

## 2026-11-24 —— 输入框的模型与强度跨 Daemon 重启保留

- **主张：** 一个对话保留的模型与强度按对话保存在 clone home，打开该对话时恢复，即使
  Daemon 在新端口上重启。local storage 只作为尚无对话 id 的新请求的缓存。
- **证据：** `node --experimental-strip-types --test test/turn-choice-store.test.ts test/companion-config-api.test.ts test/ui-structure.test.ts`
  **3/3 + 62/62**；API 测试通过 Daemon 保存、读取并清除一个对话的选择；UI 测试证明
  守护进程条目优先于过期的 local storage 值。`npm test` **1052/1052**，0 失败；
  `npm run typecheck` 退出码 0；`npm run gate` **PASS**，基线未变。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--输入框的模型与强度跟着对话走而不是跟着页面-origin-走)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--输入框的模型与强度跟着对话走)。

## 2026-11-24 —— observe 下带 Scope 的写入现在请求一次确认，而不是直接死掉

- **主张：** 当 files 域为 observe 时，一个声明了 `files` 写 Scope 的
  `reversible_write` 步骤进入 `waiting_approval`；现有审批卡让所有者允许这一步一次或
  拒绝。批准只解除该步骤 Scope 的 observe 拒绝；域本身仍是 observe。把 files 设为
  `act_auto` 仍是自动模式；受保护路径、无 Scope 写入、其他域与不可逆步骤保持拒绝。
- **证据：** `node --experimental-strip-types --test test/authority.test.ts test/regression-gate.test.ts test/regression/failure-reason.test.ts`
  **12/12 + 13/13**；Runtime 用例记录两次执行的 `approval_required` 后 `allowed`。
  `npm test` **1047/1047**，0 失败；`npm run typecheck` 退出码 0；`npm run gate`
  **PASS**。门禁基线差异是有意为之：`files-write-observe-denied` →
  `files-write-observe-asks-approval`（`approval_required`），加上
  `files-write-observe-approved`（`allowed`）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--observe-的-files-域里带-scope-的可逆写入向所有者请求一次确认)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--observe-下带-scope-的可逆写入向所有者请求一次确认)。

## 2026-11-24 —— 一天现在记录操作，生成文件不进答案

- **主张：** 常驻 Daemon 运行期间，每个已学会文件夹通过递归 FSEvents 监听；创建、修改或
  删除的文件变成一条带时间戳的操作记录，即使它的内容没活到下一次采集。构建产物、缓存、
  系统/编辑器垃圾与仓库自己的 gitignore 路径会从台账、监听器与摘要中过滤，并报告跳过数量。
  Mac 休眠/关机仍会丢事件；下一次采集的 mtime 回填会补上它能补的部分。
- **证据：** `node --experimental-strip-types --test test/workspace-noise.test.ts test/workspace-watch.test.ts test/workspace-ledger.test.ts test/daily-digest.test.ts`
  **30/30**。监听器测试为一次保存记录一条 `created`，丢弃 `.DS_Store` / `debug.log` /
  `state.tmp` / `node_modules/pkg.md` 与被 gitignore 的 `draft.md`；摘要输出
  `Operations (watcher): 1 recorded` 与过滤计数。`npm test` **1046/1046**，0 失败；
  `npm run typecheck` 退出码 0；`npm run gate` **PASS**，基线未变。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--常驻-daemon-记录-fsevents生成文件不进台账)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--daemon-记录-fsevents-操作噪声不进每日摘要)。

## 2026-11-24 —— 一天的工作读成内容级 diff，而不是一串文件名

- **主张：** 分身可以靠一份有界的每日台账回答"这一天发生了什么"：文本文件对存储的基线
  给出 unified 风格 diff，每个仓库提供当天提交与当前状态，当天的回合、Run、验证与
  记忆文档写入被合并进来。台账没有覆盖的文件夹回退到现有 mtime 读取，并明确标注没有
  内容基线，而不是被呈现成完整的一天。
- **证据：** `node --experimental-strip-types --test test/workspace-ledger.test.ts test/daily-digest.test.ts`
  **22/22**。digest 测试在同一份夹具上钉住前后对比：旧的按天读取（`collectFolderReport`）
  返回 `plan.md` 与时间戳；`collectDailyDigest` 返回 `--- a/plan.md` / `+++ b/plan.md`
  以及 `-第二行`、`+改过的第二行`、`+第三行`，并带上 `Turns: 1 completed` 与记忆行。
  `npm test` **1038/1038**，0 失败；`npm run typecheck` 退出码 0；`npm run gate`
  **PASS**，基线未变。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--有界的每日台账让工作区可以按天做内容级-diff)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--有界的每日台账让工作区可以按天做内容级-diff)。

## 2026-11-24 —— Worker 收到主 Agent 的任务，而不是通用模板

- **主张：** 主 Agent 现在编写每个 Worker 的完整 `workerBrief`；Worker 的 system 提示词就是
  这份简报加固定的执行契约，user 消息只携带 Kernel 解析出的事实。`dispatch_task` 的简报到达
  主执行工作单，按步骤的简报到达其工作单，只写在简报里的写入目标也会被纳入 Scope。没有简报时
  沿用原模板。
- **证据：** `node --experimental-strip-types --test test/worker-brief.test.ts` **15/15**；
  `npm test` **1025/1025**，0 失败；`npm run typecheck` 退出 0；`npm run gate` **PASS**，
  基线不变。`79780a6` 上的变更前后提示词探针：旧 system 首行
  `You are a worker inside Clone AI...`；新 system 首行
  `Write out/report.md. Read README.md first. Stop after the write is verified.`，
  新 user 首行 `Runtime facts (resolved by the Kernel...)`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--主-agent-编写-worker-简报kernel-只追加事实)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--主-agent-编写-worker-简报)。

## 2026-11-24 —— 设置页展示 MCP 工具与技能，每个服务器都有加载按钮

- **主张：** 桌面设置页现在有 **工具与技能** 分区，列出 clone home 的 `mcp.json` 中每个
  MCP 服务器、每个已声明工具及其风险，以及 clone home 与工作区技能根目录下的技能。每个
  服务器都有 加载/停用 按钮，只改写它的 `enabled` 字段，下一次 Worker 运行就会加载或卸载它。
  目录从不暴露 `env`、`command`、`args` 或 `url`；技能只读。
- **证据：** `test/mcp-settings.test.ts` **6/6**；
  `test/companion-config-api.test.ts` **23/23**；`test/ui-structure.test.ts` **34/34**；
  `npm test` **1038/1038**，0 失败；`npm run typecheck` 退出 0；`npm run gate` **PASS**，
  基线不变。在重建后的应用上，真实 `GET /api/tools` 返回 `playwright`（10 个工具）、
  `agent-tools`（7）与 `agent-exec`（2）、0 个技能，且根目录只有 `~/.clone/skills`；服务出的
  HTML 含新分区与目录宿主。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-24--设置页列出-mcp-服务器工具与技能并给每个-mcp-一个加载按钮)；
  [执行链路](optimizations.zh-CN.md#2026-11-24--设置页列出-mcp-服务器工具与技能并给每个-mcp-一个加载按钮)。

## 2026-11-23 —— Worker 可以在沙箱里运行允许的测试与类型检查

- **主张：** 原生 Worker 现在可以运行项目自己的 `test`、`typecheck`、`lint`、`check`、`gate`
  或 `build` 脚本——只要所有者在 `agent-exec.json` 里列出——不经过 shell，也不接收模型提供的
  argv。在 macOS 上每条命令都在 Seatbelt 下运行：写入留在工作区、临时目录与包缓存；网络关闭；
  受保护位置与工作区 `.git` 只读。`run_command` 是提供给可逆写入步骤的 write 风险工具；
  `list_commands` 只读。Worker 可以在一个步骤内复现失败、编辑并重跑检查。
- **证据：** `node --experimental-strip-types --test test/agent-exec-mcp.test.ts`
  **17/17**；`npm test` **991/991**，0 失败；`npm run typecheck` 退出 0；
  `npm run gate` **PASS**，基线不变。安装器 `--print` 检测到 `test`/`typecheck`/`gate`，并
  输出包含工作区、缓存、网络拒绝、受保护根与 `.git` 拒绝的 profile。真实 macOS 探测：允许的
  命令在 `sandbox: seatbelt` 下打印 `sandbox-ok`；写工作区之外的 `$HOME` 失败；写 `.git` 失败；
  500ms 超时杀死命令；120KB 输出保留 50KB 尾部。安装后，安装副本通过 `workerTools` 在
  `sandbox: seatbelt` 下运行 `npm run typecheck`（退出 0，1.8 秒）。主张的是反馈回路；测试
  仍可在工作区内覆盖源码。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-23--沙箱内白名单式的命令执行器给-worker-一个测试回路)；
  [执行链路](optimizations.zh-CN.md#2026-11-23--沙箱化的-agent-exec-服务器给-worker-一个测试回路)。

## 2026-11-22 —— Worker 获得七个只读工具，包括仓库检索

- **主张：** 原生 Worker 现在可以检索仓库（`search_text`、`find_files`）、查看 Git 状态、
  diff 与历史、读取时钟，并抓取一个文档 URL——七个只读工具，沿用现有的按服务器启用与逐工具
  风险声明。没有新增写工具或 shell 工具。
- **证据：** `node --experimental-strip-types --test test/agent-tools-mcp.test.ts`
  **17/17**；`npm test` **974/974**，0 失败；`npm run typecheck` 退出 0；
  `npm run gate` **PASS**，基线不变。安装器的 `--print` 输出七个声明，`fetch_url` 为
  `network`。真实网络路径是假设：正常路径使用注入的 fetch，而不是公网 URL。检索收益的依据是
  修复通道 12/31 轮的探索证据，而不是本次变更的前后 benchmark。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-22--一个内置本地-mcp-服务器补齐-worker-的检索git日期与网页能力)；
  [执行链路](optimizations.zh-CN.md#2026-11-22--内置-agent-tools-mcp-服务器为-worker-补上检索git日期与网页读取)。

## 2026-11-20 —— 对话提前 155px 开始，强度选择器提供十档

- **主张：** 三条失败跟进现在收成 40px 的摘要行，而不是 205px 的卡片堆，对话因此提前
  155px 开始；默认模型的强度选择器从四行变为十行（三个声明档位、六个其他已知档位与模型
  默认）；请求气泡去掉眉线后仍是同一个声音，正文以 620px 行宽阅读。
- **证据：** 更新后的 `test/ui-structure.test.ts` 在 HEAD UI 文件上 **26/32**，在当前工作区
  **32/32**；`npm test` **957/957**；`npm run typecheck` 退出 0；`npm run gate` **PASS**，
  基线不变。同一段真实对话、同一 1468×1080 视口，由当前工作区 UI 接真实 `/api` 负载渲染，
  量得 `.opportunity-strip` **205 → 50px**、`.conversation` 顶部 **279 → 124px**、请求气泡
  **61 → 45px**、强度选项 **4 → 10**、正文行宽 **760 → 620px**
  （`/tmp/clone-ui-fixture/before-full.png`、`after-full.png`）。舒适度收益是假设，没有
  测量所有者会话。
- **位置：** [取舍：强度词汇](../architecture/trade-offs.zh-CN.md#2026-11-20--强度选择器给出已知档位并标明模型声明了哪些)；
  [取舍：失败积压](../architecture/trade-offs.zh-CN.md#2026-11-20--失败的跟进是一行不是一堵墙)；
  [取舍：安静的声音](../architecture/trade-offs.zh-CN.md#2026-11-20--对话用一个安静的声音说话)；
  [执行链路](optimizations.zh-CN.md#2026-11-20--对话更早开始读起来更安静并提供已知的强度档位)。

## 2026-11-20 —— 验证失败只点名一次原因

- **主张：** 验证失败现在说明被承诺的路径是缺失、目录、不可读，还是在步骤可验证的根之外；
  组合摘要只带一个 "Verification failed." 前缀。
- **证据：** 通道回归修复前红、修复后绿；worktree 全量 **952/952**、typecheck 0、gate PASS
  （在唯一一条过期测试契约更新之后）；main 上目标用例 **18/18**、全量 **956/956**、
  typecheck 退出 0、gate **PASS**。在 protected-path 批准后以 `78006a9` 落地。四次通道运行
  合计约 408 秒 / 52 次模型调用 / 410,701 token。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-20--验证失败只说一次原因并把原因说准)；
  [执行链路](optimizations.zh-CN.md#2026-11-20--验证失败只说一次原因并把原因说准)。

## 2026-11-19 —— 被提供方拦截的回答报为失败

- **主张：** 带 `content_filter` 或另一个已定义、且不在
  `stop/end_turn/stop_sequence/completed` 里的 finish reason 的回答，不再被记成完成；回合以
  该 finish reason 失败，所有者看到中文摘要与下一步。`length`/`max_tokens` 保留截断失败，
  正常 `stop` 仍然完成。
- **证据：** 循环用例在旧代码上红（content_filter 与未知值都完成），修复后绿；展示测试在旧映射
  上红。`test/agent-loop.test.ts` **31/31**，`test/failure-display.test.ts` **2/2**，
  `npm test` **951/951**，typecheck 退出 0，gate **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--provider-的停止是失败不是完成的回答)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--provider-的停止是失败不是完成的回答)。

## 2026-11-19 —— 失败轨迹带上步骤指令与标准

- **主张：** `FailedTrace.plan` 现在携带每个步骤脱敏后的 instructions、验收标准、所需能力、
  scopes 与子代理数量，修复通道可以只凭轨迹复现计划层或验证层失败。
- **证据：** `test/failed-traces.test.ts` 在旧导出形状上红（没有 `instructions`），修复后绿；
  该文件 **3/3**；`npm test` **946/946**，typecheck 退出 0，gate **PASS**。缺口由验证器通道
  失败的运行 `8464295d` 记录。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--失败轨迹携带步骤-instructions)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--失败轨迹携带步骤-instructions)。

## 2026-11-19 —— 首次发送的 no_progress 显示摘要与下一步

- **主张：** failed SSE 事件携带 `errorSummary` 与 `errorGuidance`，首次发送失败卡渲染它们并
  折叠原始错误。首次发送的无进展停止显示“已停止以免空转”与下一步，而不是只有原始英文循环
  错误。
- **证据：** 新的服务端用例脚本化五次相同的 `get_run_status` 调用，在旧 payload 上红（没有
  `errorSummary`），修复后绿；`test/companion-main-agent.test.ts` **8/8**，
  `test/ui-structure.test.ts` **28/28**；共享树 `npm test` **945/946**——唯一失败是另一会话
  未跟踪的 `.claude/launch.json`，移开后 **946/946**；typecheck 退出 0，gate **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--首次发送失败显示所有者可读的原因而不是原始循环错误)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--首次发送失败显示所有者可读的原因)。

## 2026-11-19 —— 侧栏每个对话一行，而不是每个 Run 一行

- **主张：** 一个对话派发的 Run 不再出现在侧栏。列表是对话（主对话固定在前，然后今天/更早）
  加上每个等待所有者决定的任务一行；运行中、已完成或没有对话的 Run 都没有行。同样的 Run
  在 设置 → 审计与轨迹 里仍可一键打开，对话保留一行"依据"点明派发了几个。
- **证据：** 侧栏沙箱用"运行中任务 + 等待任务 + 主对话任务 + 定时任务"的夹具渲染：三个非
  等待的 Run 产出 **0** 行 `data-test-session`（变更前各 1 行），等待任务在
  `session-group-needs` 下恰好 **1** 行，计数从"对话 + Run"降为"对话 + 等待任务"。
  `test/ui-structure.test.ts` 在源码里找不到 `session-children`、`data-child-group`、
  `autoBlock` 与 `data-log-run`，回合日志没有 产物 块。`npm run typecheck` exit 0、
  `npm run gate` PASS、baseline 不变、`npm test` **943/944**（唯一失败来自另一个会话的
  `.claude/launch.json`，与本次变更无关）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--侧栏只列对话run-的细节放在审计里)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--侧栏只列对话回合派发的-run-在审计里读)。

## 2026-11-19 —— 一个 clone home 一个运行时，窗口直接附着而不再空等

- **主张：** 只要有守护存活，打包窗口就不再显示"launchd 没有在 60 秒内发布端点"。
  `npm run desktop:dev` 在会话期间把常驻 LaunchAgent bootout；同一 home 上的第二个
  companion 会在重放 Journal、声明回合台账或覆盖端点之前拒绝启动。
- **证据：** `node --experimental-strip-types --test test/companion-singleton.test.ts`
  ——变更前 **3/3 失败**（第二个 sidecar 在独立进程中启动、同进程第二个服务器启动、死属主
  的锁什么也挡不住）；变更后 **3/3 通过**，子进程以非零退出并打印
  `Another Clone AI runtime (pid …) already owns <home>`，端点文件逐字节不变，陈旧锁被
  回收。变更前的现场观察：launchd 46832 与开发 sidecar 53933 同时存活，端点与回合台账
  都指向 53933。`npm run typecheck` 退出 0，`npm run gate` PASS（基线不变）；
  `npm test` 940/944，四个失败位于另一个会话正在编辑的文件中，且都不读取本次变更。
  修复后的现场：开发会话运行期间 LaunchAgent 不在 launchd 域中，恰好一个 sidecar
  持有端点与回合台账（`/api/health` 200）；停止驱动会恢复任务并启动一个新守护。
- **链接：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--每个-clone-home-只跑一个运行时开发模式先卸载-launchagent第二个-sidecar-拒绝启动)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--开发模式与-launchd-不再在同一个-clone-home-上各跑一个-sidecar)。

## 2026-11-19 —— 网关声明的强度档位会真正送到 Provider，而不是 400

- **主张：** 网关为模型声明的档位不再被 clone-ai 自己的校验拒绝。
  `openai/gpt-6.1-terra` 声明 `none, low, medium, high, xhigh, max, ultra`；
  `ultra` 此前会从 `POST /api/main-agent/stream` 与 `PATCH /api/config` 得到 HTTP 400，
  于是输入框与设置页的选择器给出了服务端会拒绝的选项。变更后名称会被去空白、限制在 64
  字符内，并以 `reasoning_effort` 转发；只有根本不像名称的值（非字符串、空、过长）才被拒绝。
- **证据：** 在线网关 `curl 127.0.0.1:3425/v1/models` 显示 11 个模型各声明 3–7 档；
  把 `reasoning_effort` 设为 `off`/`ultra`/`medium`/`xhigh`/`minimal`、跨三个模型探测，
  每次都是 200。`test/companion-main-agent.test.ts` 断言假 Provider 收到
  `reasoning_effort: "ultra"`；`test/companion-config-api.test.ts` 通过
  `PATCH /api/config` 保存并清除 `ultra`，仍拒绝 `42`。`npm test` **934/934**、
  `npm run typecheck` exit 0、`npm run gate` PASS、baseline 不变。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--推理强度以网关声明为准而不是固定七档)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--强度选择器与服务端的档位名称不一致通道未能启动所有者批准了手写补丁)。

## 2026-11-19 —— 失败任务的教训必须引用失败本身

- **主张：** 从失败 Run 提炼的 procedure 只有在引用记录失败的 Evidence 时才被接受。记录中的
  记忆 `mem-81aab49b-a11`——引用成功目录列表的任务复述——会被拒绝，而任务里的持久偏好
  （“以后所有报告默认使用简体中文”）在失败结局 **2/3**、已完成结局 **3/3** 的样本中保留。
  记忆文件不再把摘要作为正文首行重复一遍。
- **证据：** `npm run gate` **PASS**，memory **31/31**（五个新用例）；首次全量 `npm test`
  **930/931**（唯一失败是一条新增纯英文注释，已修复）；typecheck 退出 0。真实模型在记录
  Run 上每种结局采样 3 次：变更前，**3/3** 次失败结局样本（库里那条 + 两次探针）都产出复述
  任务的 procedure；变更后，两种结局均为 **0 条保留教训**，已完成结局的偏好 **3/3**、失败
  结局 **2/3**——
  `benchmark/results/memory-failure-lesson-2026-11-19T09-11-25-790Z.json`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--失败任务的教训必须引用失败本身)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--失败任务的教训必须引用失败本身)。

## 2026-11-19 —— 内部基准是机器根目录

- **主张：** 未显式设置 `CLONE_AI_WORKSPACE` 时，运行时的内部基准是 `/`；任务的相对路径与
  验证器从整台机器出发，执行锁留在 clone home 下，而不是创建 `/.clone`。
- **证据：** `test/clone-home.test.ts` 钉住 `/` 默认值、显式与环境覆盖，以及 clone home 下的
  `workspaceLockFile`；`test/workspace-lock-abort.test.ts` 使用显式锁文件并断言没有
  `workspace/.clone`。`npm test` **927/927**、typecheck 退出 0、gate **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--内部基准是机器根目录而不是某个文件夹)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--内部基准是机器根目录而不是某个文件夹)。

## 2026-11-19 —— 失败的回合在运行中的子任务旁边保持可见

- **主张：** 最新回合失败或被中断的对话，不再因为有子任务活跃就显示运行中。行显示需要处理，
  预览显示回合的失败并追加“N 个任务仍在执行”；等待中的子任务仍给出等待状态，完成/运行中的
  回合带活跃子任务仍显示运行中。
- **证据：** `test/companion-control-plane.test.ts` 的新用例在旧顺序上红（行运行中、预览
  “1 个任务正在执行”），修复后绿；该文件 **28/28**，`npm test` **941/941**，typecheck 退出 0，
  gate **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--失败的回合在子任务仍运行时保持可见)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--失败的回合不会被运行中的子任务藏起来)。

## 2026-11-19 —— 失败的 Run 说明失败原因

- **主张：** policy 拒绝现在把理由、验证失败或被拒绝复核把验证摘要写进
  `run.status_changed`；因此 `run.failureReason` 覆盖每一次失败。`get_run_status` 打印
  `Failure:`，`dispatch_task`/`QueryRunResult` 返回 `failureReason`，工作更新与机会卡读取它，
  而不是“没有记录到具体原因”。
- **证据：** `test/regression/failure-reason.test.ts` 修复前红（policy、验证重放、状态读取与
  `runQuery` 共 6 条断言），修复后绿；`npm test` **940/940**，typecheck 退出 0，gate
  **PASS**。在保护路径越权批准后以 `443aa73` 落地。补丁与报告：
  `.automation/repair-reports/failure-reason-20261119T0851.{patch,json}`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--失败的-run-携带原因主-agent-能读到)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--失败的原因到达模型与所有者)。

## 2026-11-19 —— 交替轮询与被掩护的轮询都以无进展停止

- **主张：** 共享循环现在按整回合统计每个已执行调用的身份。两个相同的 `get_run_status` 轮询
  彼此交替，或一个轮询与结果变化的读取同批，仍会在第三次提示、第五次以 `no_progress` 停止。
  结果变化的调用仍算进展；原来的八次轮询事故仍在第五次停止。
- **证据：** `test/agent-loop.test.ts` 的两个新用例在修改前的循环上红（都正常完成），修改后绿；
  整个文件 **28/28**。交替在第 9 轮停止，被掩护的轮询在第 5 轮，八次相同轮询在第 5 轮；
  A,A,B,A,A 正常完成。`npm test` **924/924**，typecheck 退出 0，gate **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--无进展守卫按整回合内每个调用计数而不是相邻批次)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--无进展守卫按整回合统计每个调用)。

## 2026-11-19 —— 被记录的验证计划不再因自己的搜索路径失败

- **主张：** 在真实的 `fa36a720` `plan.created` 步骤上，`extractFileExpectations` 现在返回
  `[]`；“package.json / pnpm-workspace.yaml”里的斜杠与“里的线索”的搜索位置不再变成文件承诺，
  而真实交付物（包括带空格的绝对路径）仍会被检查。
- **证据：** 新回归修复前红（`["/ pnpm-workspace.yaml","/Users/user/.clone"]`），修复后绿
  （`[]`）；通道完整套件 **919/919**，typecheck 0；main 上两个回归加
  `test/verification.test.ts` 与 `test/fallback-planner.test.ts` 共 **31/31**，完整套件
  **922/922**，gate **PASS**。在保护路径越权批准后以 `763dcd8` 落地。通道报告后来被一次
  `no-traces` 运行覆盖；以提交与测试为证据。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--搜索位置不是文件承诺回归用例必须使用事故里的真实计划)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--验证器以真实计划为-fixture搜索位置不是文件承诺)。

## 2026-11-19 —— 只读 dispatch 目标在 fallback planner 里保持只读

- **主张：** 写着“只读 / 不修改”的 `dispatch_task` 目标，不再因为描述了带“保存 / 写”字样的代码
  就变成 `reversible_write` 计划。两条被记录的目标都规划成一次 `read-only-lookup`，而点名的写入
  目标仍然规划为交付。
- **证据：** 回归用例 `test/regression/fallback-read-only-dispatch.test.ts` 修复前红（两个计划都是
  `prepare/reversible_write`，带 draft 子代理），修复后绿；通道完整测试 **919/919**，typecheck
  退出 0；main 上回归用例加 `test/fallback-planner.test.ts` 共 **13/13**。通道报告：
  `.automation/repair-reports/planner-20261119T0812.json`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--只读标记压过裸写入动词fallback-planner)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--只读-dispatch-目标不再被规划成写入)。

## 2026-11-19 —— 没有配置的工作目录

- **主张：** “工作目录”设置与持久化文件夹已移除；写入必须点名确切目标，默认没有文件夹可写；
  运行时锁与执行数据库位于 clone home；验证器通过步骤声明的写 Scope 验证基准之外的写入。
- **证据：** `test/write-scopes.test.ts` **12/12**、`test/authority.test.ts` **12/12**、
  `test/companion-config-api.test.ts` **17/17**、`test/verification.test.ts` **17/17**；
  黄金路径、混沌（杀进程/重启）与修复通道测试通过；完整套件 **918/919**（一个无关失败来自
  另一会话的 `.claude/launch.json`）；typecheck 退出 0；gate **PASS**，基线只有一行变化
  （`policy/local-write-allowed`：allowed → `policy/local-write-without-scope-denied`：
  denied）。所有者的请求就是可用性证据；没有测量所有者会话。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--没有配置的工作目录写入自己点名目标)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--没有配置的工作目录写入自己点名目标)。

## 2026-11-19 —— 以目录引入的路径不是文件承诺，带空格的路径保持完整

- **主张：** 验证器不再因为指令把目录作为上下文引入（“数据目录 /path”）而判失败；带空格的绝对
  文件路径被完整提取。两条被点名的形式已处理；但这次补丁**没有**清掉记录中只读排查的真实计划
  文本（见下方更正）。
- **证据：** 修复通道的回归用例 **1/1**；`test/verification.test.ts` **16/16**；main 上完整
  套件 **916/916**；typecheck 退出 0；gate **PASS**；用**缩减后**的指令文本复现返回
  `extracted: []` 与 `needsReview`；带空格的写入路径返回
  `[{"path":"/Users/user/Documents/Clone AI/out.md"}]`。以提交 `6dc13f0` 落地；此前通道的
  保护路径闸门拒绝了它，所有者明确批准了这个已验证的补丁。
- **更正（2026-11-19，审计后）：** 用真实 `plan.created` 步骤（journal seq 1818）在合并后的
  提取器上重放，仍返回两个假承诺——`/Users/user/.clone` 与新增的
  `/ pnpm-workspace.yaml`——`EvidenceVerifier` 仍然 `passed:false`。fixture 使用的是缩减后的
  指令。随后用真实指令重跑的修复通道在所有者批准后以 `763dcd8` 落地；
  修正后的决定见 `trade-offs.zh-CN.md` 的“搜索位置不是文件承诺”条目。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--以目录引入的路径不是文件承诺带空格的路径是一个路径)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--验证路径的修复由通道产出被保护路径闸门拒收由所有者批准合入)。

## 2026-11-19 —— Agent 设置显示模型选择，而不是接线

- **主张：** 设置 → Agent 不再暴露 Magpie 回环地址（`http://127.0.0.1:3425/v1`），也不再
  重复显示原始 provider/model id 的"当前模型"卡；连接状态、说明与友好的模型下拉保留。
- **证据：** `test/ui-locale.test.ts` **4/4** 断言 URL、`gateway?.endpoint` 表达式与
  `label: "当前模型"` 不存在，而 `id: "gateway-model"` 与 `data-gateway-apply` 仍存在；
  新 sidecar 启动后的线上页面只显示两张概览卡、没有端点；`npm test` **910/910**、
  `npm run typecheck` 退出 0、`npm run gate` **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--agent-设置只显示连接不显示回环路径或原始模型-id)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--agent-设置不再打印回环地址与重复的原始模型-id)。

## 2026-11-19 —— 对话里的表格渲染成表格，并可按需导出 CSV

- **主张：** 回复里的 GFM 表格现在在对话中渲染成真正的表格——表头、对齐、单元格内的行内
  代码与粗体、转义的竖线、窄窗口下的横向滚动——而不是字面的 `|` 与 `---` 行。每张渲染出的
  表格都带一个"导出 CSV"控件，把带时间戳的 CSV 写进所有者挑中的文件夹，Excel 可直接打开。
- **证据：** `test/ui-structure.test.ts` **24/24**（解析、对齐、转义竖线、围栏代码块隔离、
  HTML 转义、CSV 载荷、浏览器下载与原生选择器接线）；`test/desktop-only-surface.test.ts`
  **5/5**（CSV 逐字节写入；空表、相对路径、不存在的目录与数据目录都被拒绝）；`npm test`
  **910/910**；`npm run typecheck` 退出 0；`npm run gate` **PASS**，baseline 不变。用真实
  标记与样式在 1024×900 与 375×812 下静态渲染，表格与控件可见，页面没有横向溢出。可用性
  收益在此检查之外为假设；没有测量所有者会话。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--对话里的表格渲染成表格并可按需导出-csv)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--对话里的表格渲染成表格并可按需导出-csv)。

## 2026-11-19 —— 重复的工具调用在本机停下，运行中的 Run 不被轮询

- **主张：** 共享循环现在在第三次连续相同调用时提示，在第五次以 `no_progress` 停止；它用工具名、
  规范化参数与结果文本标识一次调用，因此结果变化的调用仍算进展。主 Agent 被告知
  `propose_work_plan` 提出的 Run 会自行推进、`get_run_status` 只是快照且不得轮询，运行中的
  Run 状态文本也这样写。以此停下的 Worker 记为 `no_progress` 而不是 `completed`，所有者会看到
  中文摘要与下一步。
- **证据：** `test/agent-loop.test.ts` 变更前 **23/26**（失败三条为无进展停止、提示、JSON 键
  重排）→ 变更后 **26/26**；`test/main-agent.test.ts` **16/16**；`npm test` **906/906**；
  `npm run typecheck` 退出 0；`npm run gate` **PASS**，baseline 不变。真实失败在所有者
  Journal 中：回合 `fa63e0f3…` 对 Run `fa36a720…` 调用八次 `get_run_status`，得到相同的
  `running` 投影，外部网关的停止被存成了一条完成的回复。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--重复的工具调用在本机停下排队中的-run-不再被轮询)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--重复的工具调用在本机停下排队中的-run-不再被轮询)。

## 2026-11-19 —— 对话回合只显示结果与依据，不显示过程

- **主张：** 对话的阅读栏现在只承载请求、结果、派生的 Run 与一行"依据"。模型、提示词快照、
  工具表与每次工具调用的输入不再渲染在那里；"查看审计"控件按回合 id 与对话 id 精确筛到
  本回合，落在"主 Agent 回合"。
- **证据：** `test/ui-structure.test.ts` 从断言对话标记里有"上下文 / 派发 / 模型字符串 /
  `charter v3` / `dispatch_task`"改为断言它们不存在，且"结果 / 产物 / 依据 / 审计入口"存在，
  渲染 `assemblyBlock` 验证压缩摘要、渲染 `turnsView` 验证被移除的工具清单（**26/26**）；
  `npm test` **916/916**；`npm run typecheck` 退出 0；`npm run gate` **PASS**，baseline
  不变。用真实标记与 CSS 做静态渲染：四次调用的回合显示为回答加
  `依据 工具调用 4 次 查看审计 ›`；派发任务的回合显示 `产物 1` 与其 Run 行。可用性收益为
  假设；没有测量所有者会话。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--对话只显示结果与依据过程移入审计页)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--对话回合只显示结果与依据过程移入审计页)。

## 2026-11-19 —— 直接作答留在侧栏，今天的工作来自学到的文件夹

- **主张：** 主 Agent 没有派发任务就作答的请求，现在是侧栏里的一条"对话"行；整理今天的工作信息
  能说出分身从使用中学到的文件夹下今天真正变化了哪些文件——不需要文件夹设置、Connector 或
  Worker Run。
- **证据：** `test/companion-control-plane.test.ts` 从期望 **0** 条对话行改为期望
  `conversation-a` 与 `conversation-b`（**25/25**）；`test/known-folders.test.ts` +
  `test/recent-changes.test.ts` **8/8**；`test/ui-structure.test.ts` **21/21**；线上工具在
  所有者机器上报告 `/Users/user/work` 下今天 **9 个文件** 变化、**5 个仓库** 及其状态
  （Spotlight **0.13 秒**，裁剪 `find` **5.2 秒**）；一次使用 `deepseek-v4.1-flash` 的
  真实预览回合先调用该工具（**573 毫秒**），并给出了按项目组织的摘要；桌面重启后，同一
  工具在真实 home 的线上回合中先被调用（**454 毫秒**，未派发），侧栏显示 **10 行**、其中
  一条"对话"行；审计回合卡现在有右侧请求与左侧回答，丢失的 `.au-turn*` 层已恢复。
- **位置：** [取舍：请求仍是一行](../architecture/trade-offs.zh-CN.md#2026-11-19--没有派发任务的请求仍是侧栏的一行)、
  [取舍：回合是一次交流](../architecture/trade-offs.zh-CN.md#2026-11-19--回合是一次交流所有者在右分身在左)、
  [取舍：文件夹是学到的](../architecture/trade-offs.zh-CN.md#2026-11-19--文件夹是学到的不是配置的今天的修改来自本机)；
  [执行链路](optimizations.zh-CN.md#2026-11-19--新请求留在侧栏回合读成交流今天的工作来自学到的文件夹)。

## 2026-11-19 —— 视频附件的画面来自 AVFoundation

- **主张：** 通过原生选择器选中的视频，现在由 `AVAssetImageGenerator` 产出 1280×720 JPEG
  帧，而不是 WebView 媒体管线；抽帧等待从约 1.1 秒降到冷 0.16 秒 / 热 0.013 秒。拖放、粘贴
  与抽取失败仍回退到 HTML `<video>` 路径。
- **证据：** `benchmark/video-frame.swift` 在 8.2MB/30 秒/1080p fixture 上：**第一次
  160ms、热 13ms**，164,786 字节 JPEG；
  [`benchmark/results/video-frame-2026-11-19T07-14-36Z.json`](../../benchmark/results/video-frame-2026-11-19T07-14-36Z.json)。
  同一文件的 WKWebView `<video>` 路径为 1,065–1,277ms，所有 seek/metadata/`toBlob` 变体
  1,112–1,222ms，编码 10–19ms。`test/attachment-client.test.ts` **13/13**（含原生帧用例）；
  Swift 外壳 typecheck 通过；全量 **916/916**（本次运行时）；typecheck 与 gate 通过。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--视频附件的画面来自-avfoundation)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--视频帧来自-avfoundation而不是-webview-媒体管线)。

## 2026-11-19 —— 审计视图不再等待网关用量

- **主张：** 审计列表把 Magpie 用量行缓存 15 秒，并把可选网关等待限制在 1 秒；慢或缺失的
  网关不再让每次打开审计都等待，重复打开复用 499KB 响应，而不是重新拉取与解析。
- **证据：** 变更前线上 `/api/audit`：2,290/404/62ms（181KB、27 个 Run）；仅网关用量请求
  429/57/21ms、499,369 字节。变更后直接拉取测得 **第一次 438ms / 第二次 0ms**；审计投影约
  60ms，因此热的审计打开约 60ms，冷的也有界在 1.5 秒左右。`test/magpie-usage.test.ts`
  **4/4**（缓存、过期、悬挂网关、失败缓存为空）；全量 **916/916**（本次运行时）；typecheck
  与 gate 通过。Benchmark：
  [`benchmark/results/audit-usage-2026-11-19T06-46-17Z.json`](../../benchmark/results/audit-usage-2026-11-19T06-46-17Z.json)。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--审计用量补充有缓存与上限)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--审计视图不再等待网关的用量历史)。

## 2026-11-19 —— 附件选择器跳过 sheet 动画

- **主张：** 原生附件选择器改用应用级模态 `NSOpenPanel.begin`，不再用窗口 sheet；页面就绪
  1.5 秒后预热一次冷构造。每次选择的 sheet 约 270ms 动画消失，第一次点击不再支付约
  300–660ms 的冷构造。
- **证据：** `benchmark/attachment-panel.swift` 在 M5 Pro 上用外壳的内容类型测得：第一次冷
  sheet `build=659ms, visible=984ms`；构造预热 `112ms`；热 sheet
  `build=100ms, visible=389ms`；热 `begin` `build=80ms, visible=106ms`。结果文件：
  [`benchmark/results/attachment-panel-2026-11-19T06-21-31Z.json`](../../benchmark/results/attachment-panel-2026-11-19T06-21-31Z.json)。
  `test/desktop-shell.test.ts` 钉住 `panel.begin` 与预热函数；全量 **906/906**（本次运行时），
  `npm run typecheck` 与 `npm run gate` 通过。打包 App 没有为点击到面板的绝对值加计时，但在
  2026-11-19 重建并重启后，所有者反馈附件交互"现在很快了"。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--附件面板不再播放-sheet-动画)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--附件面板约-110ms-出现不再播放-sheet-动画)。

## 2026-11-19 —— 原生窗口是唯一的界面；浏览器预览入口已移除

- **主张：** 仓库只暴露一个界面入口：已安装的原生窗口及其受监督的 `port: 0` loopback
  服务。`.claude/launch.json`、`scripts/companion-dev.mjs` 与 `companion:dev` 脚本已删除，
  Claude 会话不能再启动一个与 App 相似、却写第二个 clone home 的浏览器页面。归档评测重放
  仍以 `CLONE_AI_PORT` 直接启动服务器。
- **证据：** `test/desktop-only-ui.test.ts` 在移除前失败（`.claude/launch.json` 仍在），
  移除后 **2/2** 通过；`npm test` **884/884**；`npm run typecheck` exit 0；
  `npm run gate` **PASS**；停掉三个预览服务器后，4317/4318/4319 上没有监听。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--已安装窗口是唯一的界面浏览器预览入口被移除)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--浏览器预览入口被移除原生窗口是唯一的界面)。

## 2026-11-19 —— Agent 协作 的行打开拥有它的任务记录

- **主张：** 主对话 Agent 协作 卡片里的每个子 Agent 行都能一次点击打开拥有它的任务记录；
  目标卡片展开、对应行被滚入视野一次，悬停时标题显示下划线且光标为指针。自己记录内的行保持
  纯文本。
- **证据：** `test/agent-collaboration-link.test.ts` **1/1**（对话与任务记录都返回子 Agent
  的 `runId`）、`test/ui-structure.test.ts`（记录外是按钮、记录内是纯行、一次性焦点、点击
  接线、悬停下划线）、全套 **876** 个测试 / **875** 通过且 WhatsApp 文件在空闲端口上通过
  （共享工作区上的最终重跑 **885/885**）、
  `npm run typecheck` 与 `npm run gate` 通过；浏览器预览中点击后落到记录、卡片展开且行在
  视野内，Playwright 悬停报告 `underline` 与 `pointer`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--agent-协作的行打开拥有它的任务记录)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--agent-协作-的行打开解释它的记录)。

## 2026-11-19 —— Worker 可读整机，每个写入都携带 Scope

- **主张：** Worker 可以读取本机任何可读位置，受保护位置除外；没有文件夹（包括工作区）默认
  可写——每个写入步骤携带显式的 `files` 写 Scope，由权限引擎判定（`observe` 拒绝，
  `prepare`/`act_with_approval` 询问所有者，`act_auto` 放行）。当前目录之外被点名的项目会被
  读取，而不是回答"在工作区之外"。
- **证据：** `test/path-gate.test.ts`（外部读取放行、写入需要授权根、活工作区不是根、隔离副本
  是根、`~/.ssh` 被拒、任何根下的 `.git` 被拒）、`test/native-worker-tools.test.ts`
  （工作区外无 Scope 读取、设备被拒）、`test/native-agent-worker.test.ts` 与
  `test/mcp.test.ts`（读取路径不受限、写入仍受限）、`test/companion-main-agent.test.ts`
  （提示词说明整机是可读范围且没有默认可写文件夹）、`test/write-scopes.test.ts` **9/9**
  （工作区回退、点名目标、写入线索提取、observe/批准转换）、`test/golden-path.test.ts` 在 `act_auto`
  策略下完成；全量 **873/873**（排除端口冲突的 WhatsApp 文件为 852/852，空闲端口下
  21/21），`npm run typecheck` 与 `npm run gate` 通过。
- **记录位置：** [读取取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--整台电脑就是工作区读取不设边界)、
  [写入取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--写入也没有工作区每个写入都携带-scope)、
  [读取链路](optimizations.zh-CN.md#2026-11-19--整台电脑就是工作区仅限读取)、
  [写入链路](optimizations.zh-CN.md#2026-11-19--写入按步骤授权而不是按工作区)。

## 2026-11-19 —— Main Agent 可以按需召回另一个任务的上下文

- **主张：** `search_history` 默认检索全部任务对话，每条结果带对话与时间，可收窄到当前对话，
  并把查询、范围与命中写入审计；自动上下文仍按对话隔离，因此多个 Main Agent 实例保留隔离与
  并发。
- **证据：** `test/history-search.test.ts` **2/2**；`test/native-main-agent.test.ts` 的
  跨对话工具用例；`test/main-agent-turn-audit.test.ts` 的来源用例；
  `test/ui-structure.test.ts` 的界面用例；全量 **858/858**，`npm run typecheck` 与
  `npm run gate` 通过。浏览器：主对话的提问召回了 `conversation-other` 的回合与一个弱匹配，
  审计显示 "检索 1 次 … 历史检索 海港项目 · 全部对话 → 2 条 · 对话 other、对话 b276bc66-d13"。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--main-agent-可以跨任务对话检索)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--main-agent-可以跨任务对话检索)。

## 2026-11-19 —— 新请求由 Clone AI 路由，而不是由所有者选择

- **主张：** 一个"新请求"动作取代新建对话/新建任务的选择；规则线索沿用相关对话，新目标线索
  或没有上下文时新开 Main Agent，含糊请求只问模型一次（失败即新开）；每个任务记录标出派发它的
  Main Agent 并可打开该对话；审计显示路由决定与理由。
- **证据：** `test/conversation-router.test.ts` **8/8**（规则续接/新开、新目标线索、模型
  续接/新开、模型不可用回落、最近对话、任务 → 对话）；`test/companion-control-plane.test.ts`
  的路由 API 与 Journal 用例；`test/main-agent-turn-audit.test.ts` 的审计路由用例；
  `test/ui-structure.test.ts` 的界面用例；全量 **848/848**，`npm run typecheck` 与
  `npm run gate` 通过。浏览器：任务记录显示 "派发者 对话 ce9205bc-c20… 的 Main Agent" 与
  按钮；"继续整理这份资料…" 以规则沿用了该对话；"做一个全新的项目…" 创建了
  `conversation-b276…`；审计显示 "路由 沿用对话 …（规则判断）" 与
  "新开 Main Agent …（模型不可用，按新开处理）"。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-19--只有一个新请求动作由-clone-ai-路由到-main-agent)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--一个新请求由-clone-ai-路由到-main-agent)。

## 2026-11-19 —— 就绪不再等待首轮维护

- **主张：** 伴随服务器先发布回环端点并回答 `/api/health`，再运行首轮后台维护。被持有的
  记忆提炼锁——另一个 sidecar 正在提炼，或提炼器正在等模型——不再让 Daemon 活着却不可见、
  桌面窗口停在"正在连接"。在八条待提炼请求且锁被持有时，sidecar 现在约 170 毫秒就绪，
  而不是在 15 秒测量脚本超时内始终不就绪；锁空闲的对照为 246 毫秒。维护轮内部，机会扫描
  先于提炼排空，因此所有者首屏看到的到期卡片在锁被持有时仍然最新；关停会中止所有后台锁等待
  ——维护轮、其治理操作、进程内锁队列，以及定时任务运行后的提炼——保持优雅，而不是挂起到
  SIGKILL。
- **证据：** `test/companion-startup-readiness.test.ts` 钉住四种行为：持锁时就绪、持锁时
  `/api/opportunities` 已含到期卡片、不释放提炼锁或治理锁时 `close()` 在 2 秒内返回。
  `test/workspace-lock-abort.test.ts` 钉住四个聚焦用例（外部锁等待、排队等待、流水线提炼、
  对话排空）：信号被去掉时它们会超时。第一条在变更前
  为红（4 秒就绪等待在 4.04 秒超时；测试第一版报告的信息为
  `startCompanionServer did not publish readiness while the extraction lock was
  held`），变更后为绿；扫描与关停两条由独立审查的探针在变更第一版上
  验证为红（释放前 `0` 张卡片；close 在 2 秒后仍未返回）。最终隔离运行：服务器用例
  **52.9 / 15.1 / 114.2 毫秒**，聚焦中止用例 **105.6 / 53.1 / 107.6 / 108.3 毫秒**，
  均通过。对线上 home 副本的启动测量，
  `node /tmp/clone-startup-measure.mjs /tmp/clone-home-hang-tJjQVr 15000`：变更前 15 秒内
  没有 `CLONE_AI_READY`，变更后 **178 毫秒** / **170 毫秒**。完整测试 **858/858**，
  `npm run typecheck` 退出码 0，`npm run gate` **PASS**。没有加载 LaunchAgent 时的端到端
  启动（App 拉起自带的 sidecar，其中包含本次变更）：五次干净启动在 **512–1158 毫秒** 打印
  `CLONE_AI_DESKTOP_READY`；另有独立的界面浏览器测量在 282 毫秒完成最初一轮 API 调用
  （另一次在退出一秒后的启动耗时 4.4 秒，原因未查明且未复现）。现场症状：launchd PID 80762
  存活 15 小时 51 分，却没有监听套接字与端点文件；窗口停在"正在连接"。
- **位置：** [取舍：先发布就绪端点，再跑首轮维护](../architecture/trade-offs.zh-CN.md#2026-11-19--先发布就绪端点再跑首轮维护)、
  [执行链路](optimizations.zh-CN.md#2026-11-19--先发布就绪端点再跑首轮维护)。

## 2026-11-18 —— 决定属于任务记录，审计显示组装

- **主张：** 侧栏只列派发的任务；等待中的任务被提升到"需要你的确认"并带明确的
  `需你确认`/`需你复核` 标签；确认与复核卡——含步骤与按钮——直接在任务记录上决定；审计中的
  每个主 Agent 回合显示对话、历史窗口、提示词材料、工具表与派发的 Run。
- **证据：** `test/ui-structure.test.ts` **15/15**、`test/companion-control-plane.test.ts`
  **22/22**、`test/main-agent-turn-audit.test.ts` **13/13**、
  `test/companion-config-api.test.ts` **21/21**；全量 **831/831**，`npm run typecheck`
  与 `npm run gate` 通过。浏览器：一个暂停的 Run 只出现在"需要你的确认 · 1"并带
  `需你确认`；其记录显示"需要你确认后才能继续 / 步骤：发送"与确认/拒绝；一个新任务经桩模型
  派发了 Run，审计 → 主 Agent 回合显示 "任务组装 · 1 个 Run · 材料 ebbfb873 … charter v2 ·
  情境简报 · AGENTS.md · 工具表 11 个 … 整理本周资料 失败 起草"。
- **记录位置：** [取舍：以任务记录为单位](../architecture/trade-offs.zh-CN.md#2026-11-18--以任务记录为单位列表不留对话行确认在任务内完成)、
  [取舍：审计说明组装](../architecture/trade-offs.zh-CN.md#2026-11-18--审计说明每一次-main-agent-回合是怎么组装任务的)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--列表是任务决定在任务内审计说明组装)。

## 2026-11-18 —— 直接回答为 direct_response 步骤提供证据

- **主张：** 单 Agent 的 `direct_response` 步骤不再在 Worker 已作答之后失败。原生 Worker 为
  最终回答记录恰好一条 `observation` 证据（有界摘要、`locator: answer:<stepId>`），并以
  `produced.size === 0` 为条件，避免真实读取被重复记录；其他步骤保留自己的证据闸门，Kernel
  不合成证据。
- **证据：** 确定性轨迹 `53074cf2` 复现失败
  （`Agent direct-responder completed step direct-response without evidence.`）。修复通道
  第三次尝试：第一阶段 Run `566b1603` 在
  `test/regression/direct-response-evidence.test.ts` 上为红；修复 Run `1d811b94` 让用例
  转绿；通道内完整套件 **760/760**、typecheck 0。分支 `rsi/auto-fix-20261118T1044`，
  提交 `76aec5d`。应用到共享树：回退修复时新用例为红，恢复后为绿；全量 **832/832**、
  `npm run typecheck` 0、`npm run gate` **PASS**。前两次通道尝试（没有写测试；注释只有
  英文）记录在优化日志，不写进成果文件。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--直接回答就是-direct_response-步骤的证据)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--直接回答证据缺口修复通道经过三次尝试产出了补丁)。

## 2026-11-18 —— 只读请求得到回答，而不是因缺少产物而失败

- **主张：** 只读或分析请求被规划为一个只读步骤、以观察证据交付，而不是一份要求目标
  明确禁止的文件的草稿。混合计划中的研究与复核工单也要求观察证据。不可满足的合同在挂载
  计划时被拒绝，被拒绝的计划会关闭它的 Run，而不是冻结在 `planning`。Worker 会被告知
  必需合同；证据记录不再让先前的读取掩盖写入，也不会在观察上限下丢掉写入。
- **证据：** 三段 Journal 原文（`663b45b5`、`c03c7cea`、`cd74804b`）在变更前复现为
  `prepare/reversible_write` + `draft/local-draft`（`kind: artifact`、
  `locatorRequired: true`），Journal 只有 `observation` 行，验证以
  `Missing required artifact evidence: local-draft` 失败；变更后同样原文得到单个
  `read-only-lookup` 步骤，没有产物合同。确定性 eval：
  `node --experimental-strip-types --test test/fallback-planner.test.ts
  test/worker-evidence-contract.test.ts` **18/18**；全量 **831/831**；
  `npm run typecheck` 退出 0；`npm run gate` **PASS**（verdict/policy/audit/memory
  100%）。未在桌面 App 中实测：变更后没有再派发真实任务。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--只读请求得到观察证据而不是产物)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--只读请求得到回答而不是因缺少产物而失败)。

## 2026-11-18 —— 已完成任务不再把目标提为记忆

- **主张：** 未配置提炼器时，任务提炼不提出候选；任何提炼器提出的、只是复述任务目标的
  无类型或 `procedure` 候选都会在所有者审核列表之前被丢弃，等于目标的有类型偏好等留给审核。
  一次性治理扫描拒绝了线上 home 中待确认的遗留复制，剩下零条；审核列表、注意力列表与
  Dashboard 不再把已决定的复制当作当前候选。
- **证据：** 线上 Journal `~/.clone/journal.sqlite3`：8 条 requested / 8 条 extracted
  （全部 `count: 1`）/ 8 条 proposed，每条摘要都是 `候选流程：` 加完全一致的任务目标；
  2 条由所有者拒绝、6 条由清理拒绝，**0 条待确认**。`test/memory-candidate-quality.test.ts`
  **8/8**（默认为零、闸门丢弃/保留、等于目标的有类型偏好保留、`=all` 选中真实提炼器、
  清理只执行一次）；`test/golden-path.test.ts` **2/2**；`test/runtime.test.ts` **5/5**；
  `npm run gate` **13/14/4 + memory 26/26**，100% 一致，基线已重新生成；
  `npm run typecheck` 退出 0。完整 `npm test`：**831/831**。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--已完成的任务不是记忆候选必须陈述持久知识)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--已完成任务的目标不再变成记忆候选)。

## 2026-11-18 —— 并发 Main Agent 回合共享一份 Worker 预算

- **主张：** Worker 容量现在是每个 clone home 一份实测 `CapacityGate`，由该 home 上的每个
  组装共享——Daemon、每次 Query 工作流、主 Agent 逐次调用的 Kernel 会话与修复通道——因此两个
  并发 Main Agent 回合同时派发时，不会超过一份实测 Worker 预算。所有者的
  `maxConcurrentWorkers` 固定值仍然生效，且通过任一组装刷新后无需重启即可到达全部组装。
  注册表带引用计数，因此测试中的临时 home 不会累积条目。
- **证据：** `test/runtime-capacity-sharing.test.ts`——5 个确定性用例（固定为 1 时共享闸门
  且一次获取排队；固定值跨组装传播；Kernel 会话从 Daemon 的闸门取用；最后一个关闭后退休，
  重复关闭只释放一次；十二个临时 home 不留残余）。对 `HEAD` 的逐组装工厂运行时，用例 1–4
  失败；加上本变更后 5/5 通过。全量 **798/798**、`npm run typecheck`、`npm run gate` 通过。
  未经 live 验证：超订本身从未在两个同时派发的任务上实测。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--每个-clone-home-一份实测-worker-预算而不是每个组装一份)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--worker-容量变成每个-clone-home-一份预算)。

## 2026-11-18 —— 主界面读起来是一份派发日志

- **主张：** 对话的主界面按 Main Agent 回合渲染日志条目——query、组装出的上下文（Provider/
  模型/强度、提示词材料与工具表、历史窗口、压缩）、本回合派发的工作（工具调用与派生 Run）与
  结果——而不是聊天气泡；任务记录视图与决定卡片不变。
- **证据：** `test/main-agent-turn-audit.test.ts`（投影与搜索）、
  `test/ui-structure.test.ts`（日志与消息、实时回显、隐藏与失败回合）、
  `test/companion-control-plane.test.ts`（会话视图回合、日志边界、隐藏的派生 Run）与
  `test/prompt-snapshot.test.ts` 通过——**58/58**；全量 **834/834**、
  `npm run typecheck`、`npm run gate` 通过。隔离的预览 home 上的浏览器检查：两个回合都渲染成
  日志条目，带 `native/verify-model`、`charter v2`、`工具 11 个`、
  `此前 1 轮已完成对话` 与回复，没有一个聊天气泡。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--主界面是派发日志而不是聊天记录)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--对话的主界面变成派发日志)。

## 2026-11-18 —— 只读请求只跑一次，且在工作区里跑

- **主张：** 显式只读请求（或没有交付物的研究请求）变成一个由 `context-researcher` 执行的
  只读步骤，没有 draft 工作单，也没有必需工件；`dispatch_task` 的 Run 在本回合的工作区里
  执行，而不是守护进程所在的检出；`execution.started` 记录该工作区。
- **证据：** `test/fallback-planner.test.ts` **10/10**（只读请求与只读代码审查都是一个步骤；
  点名输出目标仍得到 draft；含"写"的禁止写入短语不会变成交付）；`test/main-agent.test.ts`
  **37/37**（含工具 Runtime 工作区用例）；`test/native-main-agent.test.ts` 与
  `test/dispatch-task.test.ts` 通过。变更前：Run `c03c7cea`/`cd74804b` 以
  "Missing required artifact evidence: local-draft" 失败；Run `b1e04b18` 在
  `/Users/user/study/clone-ai` 里执行，把 knowledge-base 的 README 报成工作区之外。
  变更后：在 `/Users/user/work/knowledge_base` 上的 live 检查（native /
  `openai/gpt-6.1-terra`）只产生**一个** Run（`99504e85`），单个
  `read-only-lookup` 步骤（`delegated: false`、`risk: read_only`），读到了绝对路径的
  README、记录 observation、把三句概述写成 `execution.completed`，进入 `waiting_review`。
  全量 `npm test` **829/829**；`npm run typecheck` 与 `npm run gate` 通过。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--只读请求是一个步骤工具使用本回合的工作区)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--只读请求是一个步骤run-使用本回合的工作区)。

## 2026-11-18 —— 复核显示 Worker 的回答，Prompt 知道工作区

- **主张：** 主 Agent 的 Prompt 现在从设置里配置的工作区加载项目指令，并写明该工作区；规划者
  与 Worker 都被告知，工作区之外点名的项目必须如实报告，不能用工作区里的文件顶替。单 Agent
  步骤的最终回答会写入 Journal，并显示在任务记录与固定在面板顶部的复核卡里。Worker 的文件
  工具与闸门一样用 `resolve` 解析路径，因此工作区内或授权读取根内的绝对路径能读到闸门批准的
  文件。保存不同的工作区时会提示需要重启 App。
- **证据：** `test/companion-main-agent.test.ts` **6/6**（新用例捕获到配置工作区的
  `AGENTS.md` 标记与 `Current workspace: …`，且不含检出里的规则）；
  `test/run-query-routing.test.ts` **11/11**（新用例找到摘要为 Worker 回答的
  `execution.completed`）；`test/main-conversation-approvals.test.ts` **5/5**；
  `test/companion-config-api.test.ts` **19/19**（不同路径时重启提示为 true，运行中的路径没有
  该字段）；`test/ui-structure.test.ts` **14/14**；`test/native-agent-worker.test.ts`
  **15/15**；`test/native-worker-tools.test.ts` **6/6**（工作区内的绝对路径与工作区外的
  授权读取根）；`npm run typecheck` 退出 0；`npm run gate` PASS，基线未变。变更前的 live 数据：
  Run `062716a9` 没有完成事件，提示词快照 `a063d154…` 读的是 clone-ai 检出的 `AGENTS.md`。
  live 检查（native / `openai/gpt-6.1-terra`，全新的临时工作区）：原始请求改为询问路径
  或切换工作区，且没有派发任何 Run（`newRuns: []`）；没有"没有文件系统工具"这一行时它仍
  派发了一个失败的 Run，说明该行是必要的。真实 App 验证：Run `b1e04b18` 因 `join` 把绝对路径
  拼成双前缀而失败；修复 `resolve` 后，Run `496d2061` 读到了 knowledge-base 的 `README.md`
  （`isError: false`），记录了三句 `execution.completed`，进入 `waiting_review`，任务记录在
  "已接受"之前显示了这条回答。全量 `npm test` 在共享检出的并发变更稳定后是 **829/829**
  （更早一次运行撞上另一个会话的 dev server 占用 4318 端口造成的 `EADDRINUSE`；该服务
  停止后通过）。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--主-agent-知道自己的工作区复核带着答案)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--主-agent-读取自己的工作区复核带着回答)。

## 2026-11-18 —— 只在文字中提到的路径不再让 Worker 步骤失败

- **主张：** Native Worker 只有在工作单以 `required: true` 声明某输入时，才因该输入缺失而判步骤失败；仅仅出现在目标、指令或验收标准里的路径只是上下文，运行期间后来被读取或写入的路径也不再算缺失。已声明且仍然缺失的必需输入仍会失败。
- **证据：** 修复通道报告：`status: fixed`、分支 `rsi/auto-fix-20261118T0913`、提交 `fb496e5b`，变更前红色、回归全绿（4 个文件）、worktree 全套 **759/759**、typecheck **0**（`/tmp/clone-repair-automation/rsi/last-run.json`）。独立检查：`test/regression/native-missing-input.test.js` 在未打补丁的 `07f8bb5` worktree 上以断言失败，在分支上通过。分支已快进合并进 `main`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--指令里提到的路径不是必需输入)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--指令里提到的路径不是必需输入修复通道已修复)。

## 2026-11-18 —— 任务作为独立的 Main Agent 运行，并发由机器约束

- **主张：** 每个任务都是自己的 Main Agent 对话，拥有自己的历史；一个任务在执行子任务，不再
  阻止另一个任务；并发 Main Agent 回合由跨进程槽位池按 CPU 与负载采样限制，
  `maxConcurrentMainAgents` 是所有者的固定值；桌面端可以在第一个任务仍在流式输出时开始第二个。
- **证据：** 功能测试 **21/21**（`test/main-agent-capacity.test.ts` 3/3、
  `test/main-agent-slots.test.ts` 5/5、真实的双进程槽位测试 1/1、
  `test/prompt-lock.test.ts` 4/4、`test/native-main-agent.test.ts` 7/7（含对话隔离）、
  `test/run-triggers.test.ts` 1/1）；`test/companion-control-plane.test.ts` **22/22**
  （各自独立的历史、主对话不吸收任务、同名失败对话保持独立、隐藏对话拒绝发送、裸 Run id 被
  拒绝为对话 id）；`test/companion-config-api.test.ts` **20/20**（固定值可设置与清除）；
  全量 **791/791**，`npm run typecheck` 与 `npm run gate` 通过。在全新的 companion 与本地
  SSE 桩模型上做浏览器检查：两个任务相隔 350 ms 启动，都作为独立对话完成；第一个完成时第二个
  仍是选中项；每个视图只含自己的回合；主对话两者都不含。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--每个任务有自己的-main-agent并发由机器实测决定)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--每个任务有自己的-main-agent并发由机器实测决定)。

## 2026-11-18 —— 核验记录读起来是一个决定，而不是一份重复的清单

- **主张：** 核验卡现在把所有者的决定作为结论，标准变成带编号的短行、重复的步骤标题降为
  弱化的一行，摘要只给计数而不是再粘贴一遍；新记录只存一次标准。
- **证据：** `test/ui-structure.test.ts` **12/12**、`test/verification.test.ts` **16/16**；
  浏览器检查渲染出 4 个带编号行、标签 `已接受结果`、`检查了 11 条证据`；全量 **759/759**，
  typecheck 与 gate 通过。运行 `18569eb4` 的存储摘要是历史事件，由界面改写呈现。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--核验记录只给计数不再重复整份标准)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--核验记录不再自我重复)。

## 2026-11-18 —— 已结束的任务记录保留核验、证据与产物

- **主张：** 已复核 Run 的任务记录在决定之后仍保留系统结论、所有者决定、未自动验证的标准
  与被检查证据数；证据以清单形式列出产物（在观察之前），而不只是计数；等待决定时轨迹默认展开。
- **证据：** `node --experimental-strip-types --test test/ui-structure.test.ts` ——
  12/12，其中包含渲染标记检查（用假会话跑
  `verificationMarkup`/`evidenceMarkup`/`traceMarkup`）；`npm test` 759/759、
  `npm run typecheck` 与 `npm run gate` 通过。在所有者 Journal 的隔离副本里，Run
  `91b685cf` 显示「核验结果/需要你的复核」、9 行证据与展开的 43 行轨迹；Run `4ce0db3d`
  显示「通过/你的决定：接受结果」、3 行产物排在 23 条观察之前，以及展开的 214 行轨迹。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--已结束的-run-仍要显示核验证据与轨迹)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--已结束的-run-保留核验证据与轨迹)。

## 2026-11-18 —— 确认从主对话完成

- **主张：** 每个待确认与待复核项都可以在 Main Agent 主对话里决定，每张卡片提交到所属的
  Run id——包括两者同时等待的情况；子任务记录只给出回到主对话的入口，不再有第二套按钮；
  派生任务折叠在所属对话之下。
- **证据：** `node --experimental-strip-types --test test/ui-structure.test.ts
  test/main-conversation-approvals.test.ts`——**14/14**，而 HEAD 上界面契约因
  `session.id !== MAIN_CONVERSATION_ID` 失败；`test/main-conversation-approvals.test.ts`
  **3/3**；全量 **758/758**，typecheck 与 gate 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--确认集中在主对话子任务折叠在其下)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--确认移到主对话)。

## 2026-11-18 —— 已结束的任务记录保留结论与证据

- **主张：** 所有者接受或拒绝结果后，任务记录仍显示系统结论、所有者的决定、未自动验证的
  标准、Run 产出的证据行（产物在前），以及仍在等待决定时展开的轨迹。
- **证据：** 新界面契约测试在 HEAD 上失败（**9/11**），变更后通过（**11/11**）；全量
  **758/758**，typecheck 与 gate 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--已结束的-run-仍要显示核验证据与轨迹)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--已结束的-run-保留核验证据与轨迹)。

## 2026-11-18 —— 界面编辑无需重启守护即可到达运行中的窗口

- **主张：** 服务源码检出的常驻守护现在按请求重读每个客户端资源，因此界面编辑在下一次加载
  就生效，而不是让窗口停留在启动时读取的脚本上；调用了自己从未定义的函数的源码现在会让界面
  测试失败。
- **证据：** 向 `app.js` 追加一行后，下一次请求提供的长度随之变化（152,768 → 152,778
  字节），无需重启，而陈旧快照提供的是 150,805；`test/ui-structure.test.ts` **10/10**；
  全量 **757/757**，typecheck 与 gate 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--服务源码检出的守护按请求重读客户端文件)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--服务源码检出的守护提供文件本身而不是启动时的副本)。

## 2026-11-18 —— 步骤在模型说完成时结束，而不是撞上某个轮次数字

- **主张：** 共享 Agent 循环不再有默认的模型轮次上限。它一直继续，直到模型给出回答、回合被
  中止，或时长/工具调用/token 预算把它停下；显式的计划预算或 `CLONE_AI_NATIVE_MAX_ROUNDS`
  仍可在设置时约束步骤，规划器不再写 `maxModelCalls`。
- **证据：** `node --experimental-strip-types --test test/agent-loop.test.ts
  test/native-agent-worker.test.ts test/companion-main-agent.test.ts`——连续 13 轮请求工具
  后回答的脚本模型能完成，而显式 `maxRounds: 2` 仍以 `max_turns` 结束；
  `effectiveRoundLimit(undefined, undefined)` 为 `undefined`。`npm test` 756/756，
  `npm run typecheck` 与 `npm run gate` 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--worker-在模型停下时停下没有默认轮次上限)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--worker-在模型停下时停下默认轮次上限已移除)。

## 2026-11-18 —— 故宫基准在 App 内端到端通过

- **主张：** 经 App 自己的守护进程、用一段话任务提交的运行 `18569eb4` 现在评为 **28/28**、
  零硬失败：十座具名殿与屋顶类型、961 米中轴、共用三台、太和殿 64×37×35 米、屋面/斗拱/
  棂格/门钉细节、阴影、orbit 63°、zoom ×0.58、主殿占画面高度 34.5%、体仁阁/弘义阁左右
  对称。
- **证据：** `node benchmark/capability/forbidden-city/verify/check-forbidden-city.mjs
  --workspace "/Users/user/Documents/Clone AI" --out …/verify/app-final2 --interactive`
  → **28/28**，截图在 `screens/`，报告在 `report.json`。过程中：`91a50a87` 在第 12 轮
  被切断（已修）、`9d706a27` 工作区错误（已修）、`4ce0db3d` 数据正确但主殿只占 9%
  （已加入评分）、`18569eb4` 27/28 因配楼放在 `props.sideHalls`（查找已修）。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--默认视角按构图评分而不只看数据)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--加载时的视角按构图评分)。

## 2026-11-18 —— 所有者的消息气泡渲染 Markdown

- **主张：** 所有者消息现在通过 Agent 回复所用的同一个先转义渲染器呈现标题、列表、行内/
  围栏代码与粗体，粘贴的任务说明不再是字面 Markdown。
- **证据：** `node --experimental-strip-types --test test/ui-structure.test.ts` ——
  **8/8**。在隔离的 companion 预览服务器上做浏览器检查：注入的所有者消息产生 1 个标题
  （计算权重 720）、2 个圆点、1 个粗体、2 个行内代码与 1 个代码块；文本里的 `<script>`
  没有产生 script 节点，`window.__pwned` 保持 false。全量 **751/751**，typecheck 与 gate
  通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--所有者的消息与-agent-回复走同一条-markdown-路径)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--所有者的消息渲染-markdown)。

## 2026-11-18 —— 自动化不再与所有者的运行时竞争

- **主张：** 修复通道、夜间 RSI 与评测 companion 解析隔离的 clone home
  （`.automation/<用途>` 或 `CLONE_AI_AUTOMATION_HOME`），只播种配置文件，并拒绝所有者的
  在线 home；失败轨迹仍可读，而报告、状态与锁不再落在 `~/.clone`。
- **证据：** `test/automation-home.test.ts` **5/5**；
  `npm run repair -- --dry-run --max-traces 2` 打印隔离 home，并从
  `~/.clone/failed-traces` 读到 **2 条轨迹**；
  `node scripts/nightly-rsi.mjs --dry-run --max-traces 2` 用 `.automation/nightly` 的
  状态从同一批轨迹规划；`companion-dev` 在没有提供 home 时回落到
  `.automation/preview`，并拒绝 `~/.clone`。全量 **750/750**，typecheck 与 gate 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--维护自动化在自己的-clone-home-里运行)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--自动化在自己的-clone-home-里运行)。

## 2026-11-18 —— 一条 Agent 调用可以从行上删除

- **主张：** 每条 Agent 调用记录所在的行在可选记录旁自带删除/恢复动作，删除单条不再需要打开详情并滚过 Prompt；批量动作仍作用于筛选后的列表，两者都是软删除。
- **证据：** `node --experimental-strip-types --test test/ui-structure.test.ts` —— **7/7**。在隔离审计 home 里用三条预置记录的浏览器验证：每行都显示「删除」；删除一条后剩两行，追加墓碑并播报"已隐藏 1 条…"；勾选「含已删除」后该行显示「恢复」，恢复后回到三条并播报"已恢复 1 条…"。没有控制台错误。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--调用列表暴露行级删除控件)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--agent-调用列表的行级删除入口)。

## 2026-11-18 —— 从 Finder 打开的 App 附着到常驻守护

- **主张：** LaunchAgent `ai.clone.companion` 已加载时，从 Finder 打开的打包 App 附着到它
  发布的端点，而不是在同一本 Journal 上再拉起一个运行时；没有该任务时仍独立运行。
- **证据：** `node --experimental-strip-types --test test/desktop-shell.test.ts` ——
  **1/1**。手工验证：任务已加载时，变更前的构建拉起了子进程 76242 并重写端点；变更后的构建
  （App 81494）没有子进程，端点仍是守护 pid 78156，`GET /api/health` 返回 HTTP 200。
  全量 **744/744**，typecheck 与 gate 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--打包启动在-launchagent-已加载时选择附着)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--从-finder-打开的-app-附着到已加载的守护)。

## 2026-11-18 —— 完整的模型不再被允许看起来像平面图

- **主张：** 交互检查器评加载时的构图：太和殿必须占画面高度至少 25% 且完整落在画面内，
  方法是按页面报告的相机投影它的角点。运行 `4ce0db3d` 在数据与交互上通过 26/27，却只占
  9.0%；新检查确定性地判该视角失败。
- **证据：** 同一工作区在检查前后的结果：`26/27` → `hero covers 9.0% of frame height,
  inside=true`，26/28、两个硬性失败。评分不消耗模型调用。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--默认视角按构图评分而不只看数据)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--加载时的视角按构图评分)。

## 2026-11-18 —— 一次性的构建并自证步骤不再在第 12 轮被切断

- **主张：** Native Worker 的默认模型调用预算现在是 40，因此一个"写页面—渲染—经浏览器
  工具看截图—按所见修复"的步骤可以在一次 query 内完成。计划预算与
  `CLONE_AI_NATIVE_MAX_ROUNDS` 仍然优先。
- **证据：** App 运行 `91a50a87` 写出了 `index.html`、`src/main.js`、`README.md` 与五张
  截图，随后以 `The agent reached its 12-round limit without a final answer` 失败
  （12 次模型调用、14 次工具调用、102,872 tokens、112.2 秒）。在修正交互检查器、不再评
  视频专属字段后，同一工作区评为 **26/27**（orbit 63°、zoom ×0.55、每帧中位数 33.3 ms），
  唯一未过的是评测提示词从未要求的左右配楼。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--native-worker-的默认轮次预算从-12-改为-40)、
  [检查器取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--交互评分不再考核视频专属字段)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--构建并自证的步骤现在有-40-轮交互评分去掉视频专属检查)。

## 2026-11-18 —— OCR 与旧式 .doc 不离开本机就能交给模型

- **主张：** 扫描 PDF 会回退到 Vision OCR，旧式 `.doc` 由编译进 App 的 Swift 助手用
  AppKit 读取；两者都以有边界的文本块交给模型，沿用现有 50,000/100,000 字符上限。助手从
  stdin 读、向 stdout 写，Node 侧从不写临时文件。
- **证据：** `node --experimental-strip-types --test test/attachments.test.ts
  test/document-extract.test.ts test/native-main-agent.test.ts
  test/desktop-shell.test.ts` —— 31/31；`npm test` 742/742；typecheck 通过；gate PASS。
  编译后的助手读取 `textutil` 生成的 `.doc`，并把渲染后的扫描 PDF 识别为
  `Hello from a PDF fixture.` / `Second line with Tom & Jerry.`；打包 Node 从同级目录
  找到助手并提取两份夹具。45 行密集夹具从 53 行输出中得到 33 行以 `Line` 开头，OCR 可用
  但不完美。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--ocr-与旧式-doc-走原生-macos-助手)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--扫描-pdf-与旧式-doc-也能交给模型)。

## 2026-11-18 —— 窗口自行恢复停掉的运行时

- **主张：** 打包 App 拉起的运行时停止后，窗口不再停在静态的"关闭后重新打开"上：外壳按
  指数退避重启（实测 1、2、4、8、16 秒），显示 stderr 尾行；两种模式每 5 秒探测一次
  `/api/health`，卡死的运行时会被重启（非常驻）或重新附着（常驻）。
- **证据：** `node --experimental-strip-types --test test/desktop-shell.test.ts` ——
  加上新断言后 **1/1**；HEAD 的外壳没有 `scheduleRuntimeRestart`、没有 `/api/health`
  调用，并且仍打印旧文案。用 `CLONE_HOME` 指向普通文件手工启动
  `dist/Clone AI-2026-11-18T06-53-44-937Z.app`：14:55:22.777 / 24.004 / 26.241 /
  30.443 / 38.632 五次重启，间隔 1.2 / 2.2 / 4.2 / 8.2 / 16.2 秒；对一个运行中的运行时，
  `GET /api/health` 返回 HTTP 200。全量 **742/742**，typecheck 与 gate 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--窗口自己监管运行时重启探测并说明原因)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--窗口重启运行时并说明它为什么停下)。

## 2026-11-18 —— 竞态写入的 Journal 事件不再阻止 App 启动

- **主张：** 即使某个进程记录了一次非法的 `failed -> verifying` 转换，companion 仍能从共享 Journal 重建投影；桌面 sidecar 恢复启动与服务，而实时写入方仍被 `changeStatus` 拒绝。
- **证据：** `node --experimental-strip-types --test test/run-state.test.ts test/runtime.test.ts test/run-queue.test.ts test/recovery-concurrency.test.ts` —— **19/19**，`npm run typecheck` 通过。此前在 `hydrate()` 崩溃的 sidecar 现在打印 `CLONE_AI_READY`；带 bearer token 的 `GET /api/dashboard` 返回 **HTTP 200、8 个会话**；每 2 秒一次的 `failed -> verifying` 队列错误停止。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--journal-重放如实反映记录写入方负责校验)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--投影重建能越过竞态写入的状态转换)。

## 2026-11-18 —— 隔离步骤能看到所有者未被跟踪的输入

- **主张：** 在 git worktree 中运行的外部步骤现在会带上所有者未被跟踪、未被忽略的文件，
  因此在 `~/.clone/isolated-workspaces/...` 里能读到种下的 `vendor/three.module.js`，而不是以
  “Required input missing”中止。已跟踪文件仍来自 HEAD；被忽略的产物与符号链接不进入。
- **证据：** `node --experimental-strip-types --test test/isolated-workspace.test.ts`——
  8/8；worktree 用例从沙箱读取 `note.md` 与 `vendor/three.module.js`，读取 HEAD 的
  `tracked.md`，并拒绝 `debug.log`。`npm test` 740/740，`npm run typecheck` 通过，
  `npm run gate` **PASS**。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--隔离-worktree-复制进未被跟踪的工作区文件)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--隔离-worktree-带上所有者未被跟踪的输入)。

## 2026-11-18 —— 归档记忆集是一个控件，而且可以清理

- **主张：** 记忆面板的「已归档」计数现在点一下就把列表筛到归档集；一条归档记忆可以永久删除——两个可能位置的 `.md`、索引行、检索词、权重、版本与暂存变更——并在删除文件之前把决定连同摘要记为 `memory.deleted`。使用中的记忆必须先归档，使唯一不可逆的记忆动作离默认视图保持一步。
- **证据：** `node --experimental-strip-types --test test/md-memory-store.test.ts test/memory-governance.test.ts test/memory-library-api.test.ts test/regression/memory-refresh-focus.test.ts` —— **48/48**。API 用例证明归档→200、使用中→409、未知→404、第二次 DELETE→404、`.md` 消失且没有残留行；存储用例证明 `syncFromFiles()` 不会复活已删除的记忆。`npm test` **734/734**，`npm run typecheck` 通过，`npm run gate` **PASS**（13 个用例、一致率 100%、基线未变）。在隔离的 `CLONE_AI_HOME=/tmp/clone-ai-preview-home` 中，浏览器流程创建 → 归档 → 点击「已归档」 → 删除，最终没有任何 `.md` 文件、`stats 0/0`、一条 `memory.deleted` 事件，归档卡片切换 `aria-pressed`，归档行出现「删除」。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--已归档的记忆可以永久删除且必须先归档)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--归档记忆点一下就能看到也可以永久删除)。

## 2026-11-18 —— PDF 或 .docx 在回合内变成文本

- **主张：** PDF 与 `.docx` 附件在进程内提取，并在该回合以有边界的文本块交给模型，沿用
  文本文档的 50,000/100,000 字符上限。扫描 PDF 与旧式 `.doc` 会带原因拒绝；超长文档会
  截断并写入标记、完成后提示。不向磁盘写任何内容，台账只保留文件名/大小。
- **证据：** `node --experimental-strip-types --test test/attachments.test.ts
  test/document-extract.test.ts test/native-main-agent.test.ts
  test/desktop-shell.test.ts` —— 28/28。夹具 `sample.pdf.b64`、`sample.docx.b64`、
  `scanned.pdf.b64`：文本 PDF 与 `.docx` 提取出预期句子（实体已解码）；纯图片 PDF 以
  OCR 提示拒绝；20 字符预算产生截断标记与 report；损坏的 `.docx` 被拒绝。聚焦测试
  28/28；typecheck 与 `npm run gate` 通过。并发 `companion:dev` 占用 4318 端口之前，全量
  测试为 727/727；之后一次为 731/733，两个失败是该端口上无关的 WhatsApp 网桥
  `EADDRINUSE`。打包产物自带的 Node 从 `dist/…/runtime` 提取了两份夹具（unpdf 4.1MB）；
  重建后的 App 输入框显示两个文档 chip，并发出两条 `{kind:"document", data}`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--pdf-与-docx-在回合之前提取而不是交给模型直接读)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--pdf-与-docx-在模型看到之前变成文本)。

## 2026-11-18 —— 调用审计可搜索、可清理，且不丢证据

- **主张：** **Agent 调用** 标签页在服务端搜索整个共享调用账本，显示 `显示 N / 共 M 条`，
  并能用可逆墓碑隐藏记录（单条，或已加载的筛选结果）；**含已删除** 可把它们找回来。
  **主 Agent 回合** 标签页也增加了服务端搜索框。
- **证据：** `node --experimental-strip-types --test test/invocation-ledger.test.ts
  test/companion-control-plane.test.ts` —— 10/10 与 15/15；实现前账本测试在导入时失败
  （`does not provide an export named 'markInvocations'`）。完成后全量测试 735/735 通过。
  在预览服务器占用 4318 端口期间有一次运行为 733/734，唯一失败是无关的 WhatsApp 桥
  `EADDRINUSE`；端口释放后复跑为 735/735。在 Browser 面板里用真实
  账本验证：`只回复 ok` 把 23 条收窄到 3 条并恢复焦点；删除一条后剩 2 条；勾选**含已删除**
  后它以「已删除」徽标出现，恢复后回到 3 条且无删除标记。账本文件里该 id 的
  `started`、`completed`、`deleted`、`restored` 齐全，请求原文完好。回合搜索 `故宫`
  由服务端返回 8 条中的 3 条。用 520 条种子账本验证：最旧记录仍可按 id 打开，而列表页在
  500 处截断；带空白的 id 会被裁剪，500 字符的 id 返回 400。浏览器里隐藏 → 恢复一个来回，
  先显示「另有 1 条已隐藏」，恢复后回到 23/23 且无删除标记。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--删除审计里的-agent-调用是墓碑而不是抹掉账本行)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--agent-调用审计可搜索可软删除)。

## 2026-11-18 —— 文本文档随回合移动，而不是进台账

- **主张：** 输入框支持从选择器或全窗口拖入文本文档；模型在该回合收到一个有边界的数据块，
  而回合台账与历史只保留文件名/大小清单。上限是 4 个附件、每个文档 50,000 字符、合计
  100,000 字符；PDF 与二进制文件会带原因拒绝。
- **证据：** `node --experimental-strip-types --test test/attachments.test.ts
  test/native-main-agent.test.ts` —— 18/18。原生用例捕获 Provider 请求，断言文档正文出现在
  `<document name="notes.md" media-type="text/markdown">` 中，而
  `readMainAgentTurnRecords` 只有 `[attached documents: notes.md (11 characters)]`。
  `npm test` 715/715、`npm run typecheck` 通过、`npm run gate` PASS 且 baseline 不变。
  在重建 App 的环回服务器上，选择 `notes.md`、拖入 `todo.txt` 与 PNG，得到两个文档 chip 与
  一个图片 chip；被截获的流请求同时带两份文本正文（`kind:"document"`）与图片 base64，
  发送后输入框清空。无控制台错误；没有发起模型调用。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-18--文本文档以内联方式随消息发送pdf-与跨回合文档暂缓)、
  [执行链路](optimizations.zh-CN.md#2026-11-18--文本文档随回合内联不写进工作区)。

## 2026-11-17 — 细节成为可测量的要求，渲染画面终于体现出来

- **主张：** 故宫基准用计数构件与声明的阴影状态来评建筑细节，而不是任何满足数据契约的渲染都放过；
  一个此前凭数据拿到 24/24 的模型，现在会在三项细节检查与一项阴影检查上失败。
- **证据：** 细节契约下的尝试 E：**24/28**——`model.roof-detail`、`model.dougong`、
  `model.facade-detail` 失败（未报告计数），`browser.shadows` 失败（源码无
  `castShadow`/`shadowMap`；中心裁剪诊断 83.2% 近平坦像素、221,850 个三角形）。同一契约下的
  尝试 F：**27/28**——6 座殿报告 ≥3 段、≥24 条瓦垄、≥40 个斗拱、≥32 条棂格、≥36 枚门钉；源码
  启用 `shadowMap.enabled` 与投影太阳；中心裁剪平坦像素降到 **72.7%**；t=0 与 t=22.5 截图可见
  瓦垄与投影。主管渲染 30.00 s 1920×1080 H.264（7.8 MB）。证据：
  `eval-runs/2026-11-17-forbidden-city/verify/{e-detail,f}/report.json`、
  `…/verify/f/video.mp4`。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-17--细节由计数与阴影评分而不是由文字描述)、
  [执行链路](optimizations.zh-CN.md#2026-11-17--细节在故宫基准中成为可评分的契约)。

## 2026-11-17 — 诚实的交付不再因为诚实而被判失败

- **主张：** 文件验证器不再把 `不要声称 out/video.mp4 已生成` 读成承诺；把 `tests/` 列为交付物
  （或声明测试未运行）的计划不再触发测试证据闸门——而真正要求运行测试的步骤仍然要求测试证据。
- **证据：** 修复前 `extractFileExpectations(尝试C的步骤)` 返回 `[{ path: "out/video.mp4" }]`、
  `mentionsTests(...)` 返回 `true`；修复后分别为 `[]` 与 `false`，而 `npm test passes`、
  `修复后运行测试`、``Run `node --test tests/` `` 仍为 `true`。
  `test/verification.test.ts` 16/16；完整套件 688/688；typecheck 与 `npm run gate` 通过，
  两个新门禁用例已记入基线。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-17--验证器读取否定点名-tests-不再要求测试运行)、
  [执行链路](optimizations.zh-CN.md#2026-11-17--验证器不再惩罚诚实披露)。

## 2026-11-17 — 3D 任务现在会对真实世界失败，而不只是对自身失败

- **主张：** 故宫建模现在对照外部建筑契约评分——十座具名宫殿及其正确的屋顶形制、共用三台、
  可测量中轴线、公开的太和殿尺寸——由主管检查器从 `window.getForbiddenCityModel()` 读取，
  并把 harness 与建模分开报告。
- **证据：** 尝试 C（steered 提示）产出 20 个文件；`node --test` 6/6；检查器 **21/21 硬性
  检查**通过，含 10/10 屋顶形制、10/10 中轴建筑 \|x\| ≤ 1 m、`platformId: three-halls`、
  太和殿 64×37×35 m、对称误差 0 m；主管渲染 900 帧 → 30.00 s 1920×1080 H.264；中位
  33.3 ms/帧。在较早的 01 城市工件上的校准：11/14，仅有的硬性失败是缺少模型契约与 import map
  指向错误。证据：`eval-runs/2026-11-17-forbidden-city/verify/c/report.json`、
  `…/render/video.mp4`；分析见
  [`ANALYSIS.zh-CN.md`](../../benchmark/capability/forbidden-city/ANALYSIS.zh-CN.md)。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-17--故宫基准考核外部契约并把-harness-与建模分开)、
  [执行链路](optimizations.zh-CN.md#2026-11-17--故宫-3d-基准)。

## 2026-11-13 — 主 Agent 会读仓库自己的规则

- **主张：** clone-main 现在把工作区的 `AGENTS.md` / `CLAUDE.md`、嵌套 Claude 文件与
  `.claude/rules/*.md` 加载进系统提示词，并标注为项目指令；导入不能离开工作区，这一层有上限、可关闭。
- **证据：** `test/project-instructions.test.ts` 7/7（顺序、嵌套路径、工区内导入展开、区外导入与符号
  链接逃逸被拒绝、循环终止、截断写明、开关关闭）。在本仓库端到端验证：真实主 Agent 回合的提示词材料记录
  `[{ path: "AGENTS.md", bytes: 11576 }]`，编译后的系统提示词包含 `npm run gate`；变更前
  `grep -rn 'AGENTS.md' src/` 什么都没有。全量套件 677/677；typecheck 与 `npm run gate` 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-13--主-agent-读取项目指令文件并按信任类标注)、
  [执行链路](optimizations.zh-CN.md#2026-11-13--记忆对比找出的四项差距)。

## 2026-11-13 — 记忆编辑可以撤销

- **主张：** 每次所有者可见的记忆变更都会记录变更前的状态，撤销会把该状态作为可审计的
  `memory.updated` 回退恢复；第二次撤销会再往前回退一次变更。
- **证据：** `test/memory-versions.test.ts` 5/5（编辑撤销回原始摘要与正文、撤销事件带
  `source: "undo"` 与被恢复的版本 id、二次撤销返回更早状态、归档撤销回 `active`、无变更时拒绝、
  历史上限 20）。全量套件 677/677；typecheck 与 `npm run gate` 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-13--记忆编辑带版本撤销恢复上一个版本)、
  [执行链路](optimizations.zh-CN.md#2026-11-13--记忆对比找出的四项差距)。

## 2026-11-13 — 巩固用终于有了调用方的信号提出合并建议

- **主张：** 闲置改进扫描会为同类型、达到实测重叠阈值的记忆提出合并建议；批准后手写合并记忆并把来源以
  `retired` 归档，因此合并可逆。
- **证据：** `test/memory-consolidation.test.ts` 5/5（改写句对被提出且保留较新陈述、无关与跨类型忽略、
  显式修订被排除、secret 被排除、批准后剩一条活跃记忆与两条原因 `retired` 的归档）。此前
  `findConflicts` 没有生产调用方。全量套件 677/677；typecheck 与 `npm run gate` 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-13--后台巩固只提出合并建议仍由所有者决定)、
  [执行链路](optimizations.zh-CN.md#2026-11-13--记忆对比找出的四项差距)。

## 2026-11-11 — 修复通道产出了经过验证的修复

- **主张：** clone-ai 自己的修复通道产出了"按 token 的压缩不可达"这一缺陷的修复，工作 Agent
  只做功能验证，没有重写补丁。
- **证据：** 补丁修改 `src/main-agent/native-runtime.ts`，让压缩始终启用、默认 128,000 token
  窗口。回归用例 `test/regression/audit-ctx-1.test.ts` 在 `8e9bbd4` 上为**红**（没有
  `main_agent.context_compacted` 事件），打补丁后为**绿**；全量套件 634/634、typecheck 与
  `npm run gate` 通过。由 DeepSeek V4.1 Flash、`reasoning_effort=max` 经
  `clone-ai repair`（运行 `bd3451a6`）产出，依据捕获的请求/响应轨迹审查。
- **位置：** [Worker 流式上报与停止指令](../architecture/trade-offs.zh-CN.md#2026-11-11--worker-流式上报活动修复通道说清何时停止)、
  [窗口读取与片段拒绝](../architecture/trade-offs.zh-CN.md#2026-11-11--读取按窗口进行并给出总数写入拒绝片段)、
  [执行链路](optimizations.zh-CN.md#2026-11-11--让修复通道可审查)。

## 2026-11-10 — 作用域闸门现在拒绝它声称会拒绝的东西

- **主张：** 逐次路径闸门拒绝工作区内指向外部的符号链接，读授权不能授权写，覆盖受保护根的
  祖先授权被拒绝，写入 `.git` 被拒绝。
- **证据：** `test/path-gate.test.ts` 4/4 覆盖以上四项；修复前每项都在仓库自己的模块上复现过——
  `decideTool` 对 `link/secret.txt` 与 `link/new.txt` 返回 `{allowed: true}`，`~/Library` 的
  授权被接受且 `dropped: []`。全量套件 626/626；typecheck 与 `npm run gate` 通过。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-10--scope-检查比较解析后的路径修复通道的闸门真正生效)、
  [执行链路](optimizations.zh-CN.md#2026-11-10--关闭审计中已核实的缺陷)。

## 2026-11-09 — 共享循环内核、逐次授权与可记录的压缩

- **主张：** Main Agent 与原生 Worker 运行同一套循环契约；每次工具调用在执行前被决定；
  长转录按 token 压力压缩并记录丢弃了什么；MCP 与技能按回合显式开启，不改变没有请求它们的回合。
- **证据：** 上游“仅原生 Worker”迁移合并后，确定性套件从 585 个测试 / 4 失败（迁移遗留）变为
  **560 个测试、560 通过、0 失败**；`test/agent-loop.test.ts` 14/14 覆盖终止原因、并发屏障、
  工具配对、预算、abort、重试、截断与 deny/ask/allow；`test/context-window.test.ts` 8/8；
  `test/mcp-host.test.ts` 5/5（对真实 stdio 子进程）；`test/skill-loader.test.ts` 5/5；
  原生 Worker/客户端 17/17；一个端到端 Main Agent 回合同时调用技能与 MCP 工具。
  `npm run typecheck` 与 `npm run gate` 通过。没有实机模型调用，因此这是 harness 契约收益，
  不是质量测量。
- **位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-06--每个进程内工具调用都经过逐次决定)、
  [压缩取舍](../architecture/trade-offs.zh-CN.md#2026-11-06--压缩按-token-计算并落记录先确定性摘要)、
  [MCP 与技能取舍](../architecture/trade-offs.zh-CN.md#2026-11-06--先做-mcp-与-skills插件云vmcomputer-use-延后)、
  [执行链路](optimizations.zh-CN.md#2026-11-09--逐次权限上下文压缩mcp-与技能)。

## 2026-11-17 — Finder 启动的 App 也有端点

- **主张：** 端点与凭据持久化在 `config.json`，因此进程环境为空的 App 仍能运行；凭据经
  接口只写，文件权限 0600。
- **证据：** `test/companion-config-api.test.ts`（已存密钥绝不回显、完整重读不泄漏、
  显式清除会移除、缺协议地址被拒）；`test/daemon-supervisor.test.ts`（sidecar 在启动
  companion 之前设置 `umask 0o077`）；全量 687/687；typecheck 与 `gate` 通过。
  未验证：没有用仅配置端点跑真实回合。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-17--端点保存在-configjson-中密钥是只写的)、
  [执行链路](optimizations.zh-CN.md#2026-11-17--端点被持久化密钥是只写的)。

## 2026-11-13 — 分身能挺过 App 退出

- **主张：** 运行时是一个 `launchd` 任务，因此登录即启动、崩溃后重启、关窗后仍在运行；
  App 附着到 Daemon 发布的端点，而不是拥有该进程。
- **证据：** `test/daemon-supervisor.test.ts`（7 个用例：RunAtLoad/KeepAlive/节流存在、
  XML 转义、0600 plist 可重复写入、卸载可重复、argv 与外壳 spawn 一致、默认安装位置）；
  `swiftc -parse -typecheck apps/desktop/macos/main.swift` 返回 0；全量 684/684；
  typecheck 与 `gate` 通过。未实机验证：本会话没有执行 `launchctl bootstrap`，因此安装
  出来的登录项本身未证明。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-13--运行时是一个-launchd-任务app-只是窗口)、
  [执行链路](optimizations.zh-CN.md#2026-11-13--运行时成为-launchd-任务)。

## 2026-11-07 — Worker 并发跟随实测机器容量

- **主张：** 派发并发由实测的 CPU、负载与空闲内存约束，而不是计划形状；队列与每个子 Agent
  波次共享一份预算，模型可以读上限但不能设置它。
- **证据：** `test/capacity.test.ts`（6 个用例：CPU 受限、内存受限、负载敏感、所有者固定值
  受核数约束、闸门不超限且按序唤醒、取消等待释放槽位）。全量 525/525；typecheck 与
  `npm run gate` 通过。大主机上的端到端吞吐尚未测量；已验证的主张是"任何执行都不会超过
  上限"。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-06--worker-并发跟随实测机器容量硬上限由-kernel-掌握)、
  [执行链路](optimizations.zh-CN.md#2026-11-06--worker-并发跟随实测机器容量)。

## 2026-11-06 — 唯一可审计的执行路径

- **主张：** 主 Agent 与每个 Worker 都是我们自己写的进程内循环。Pi SDK 与所有黑盒 CLI Worker
  已移除，因此每个回合、每次工具调用都被 Kernel 记录并放行；没有 CLI 能带着隐藏的工具或
  凭据运行。
- **证据：** `package.json` 移除 `@earendil-works/pi-coding-agent`；删除
  `black-box-cli-worker`、`worker-registry`、`worker-env`、`providers.json` 及其测试；
  移除后全量 519/519；typecheck、`npm run gate` 与双语文档通过。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-06--只保留自己的-agent去掉-pi-sdk-与黑盒-cli)、
  [执行链路](optimizations.zh-CN.md#2026-11-06--移除黑盒-cli-worker两步中的第二步)。

## 2026-11-06 — 原生主 Agent 与 Pi 持平，tokens 更少

- **主张：** 在固定的主 Agent 任务集上，原生循环的结果与 Pi 一致，且 tokens 略少。
- **证据：** 每格 5 个样本，`deepseek/deepseek-v4.1-flash` 经 Magpie，结果文件
  `benchmark/results/main-agent-2026-11-06T02-07-58-472Z.json`：两边均 **15/15**；中位
  耗时合计 **原生 17.2s vs Pi 20.0s**；中位 tokens **17,973 vs 19,081**（少约 5.8%）；
  plan 的 p90 **15.8s vs 26.9s**。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-05--原生主-agent-循环放在开关后而不是一次性切换)、
  [执行链路](optimizations.zh-CN.md#2026-11-06--五次样本确认)。

## 2026-11-06 — 原生主 Agent 支持流式、压缩与图片

- **主张：** 原生循环随 token 到达输出，长对话在预算内保留且不丢全文，并接受图片附件。
- **证据：** 长对话实机运行——24 条种子轮次、4,000 字符预算、2,121 字符摘要到达端点、
  最老一轮的针保留、回复恰好是 `BLUE-FALCON`、7,842 tokens、五项检查全为真
  （`benchmark/results/native-main-long-context-2026-11-05T09-43-52-438Z.json`）。
  图片实机运行——64×64 红色 PNG，回复 `Red.`，3,806 tokens
  （`benchmark/results/native-main-images-2026-11-05T10-01-47-161Z.json`）。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-05--原生主-agent-流式输出并做确定性压缩)、
  [执行链路](optimizations.zh-CN.md#2026-11-06--原生压缩的长对话验证)。

## 2026-11-05 — 原生 Worker 完成可靠性任务集

- **主张：** 进程内 Worker 完成固定的可靠性任务，报告精确 token 用量，并对声明为缺失的
  输入干净失败，而不是编造产物。
- **证据：** `npm run bench -- --provider native`（CLI 移除之前），模型
  `moonshotai/kimi-k3.1-pro` 经 Magpie：**5/5**，包含作为预期失败的
  `missing-input`；逐任务用量已记录（summarize 2,252 tokens，三步管道 12,420，合计
  约 27k）（`benchmark/results/native-2026-11-05T11-09-55-300Z.json`）。加入缺失输入守卫后，
  该任务以 `no_artifact` / `native-missing-input` 失败，消耗 1,397 tokens
  （`benchmark/results/native-2026-11-05T08-10-22-910Z.json`）。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-05--命名输入缺失时原生-worker-失败而不是允许编造)、
  [执行链路](optimizations.zh-CN.md#2026-11-05--命名输入缺失时原生-worker-失败)。

## 2026-11-05 — 每个主 Agent 回合都可归因

- **主张：** 来自 CLI、`npm run main`、桌面/服务器 companion 或 WhatsApp 的每个主 Agent
  回合，都在 Journal 中记录输入、回复、工具调用、模型、强度与精确用量；没有生成 Run 的
  回合同样留痕。
- **证据：** `test/main-agent-turn-audit.test.ts`（4 个用例：脱敏、工具事件、失败回合、
  中断幂等、新的在前加载）；当时全量 544/544；`clone-ai audit turns` 与
  `GET /api/audit/turns` 读取同一份记录。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-05--每个主-agent-回合都是一条-journal-记录而不是旁路文件)、
  [执行链路](optimizations.zh-CN.md#2026-11-05--所有主-agent-入口的回合级审计)。

## 2026-11-05 — 回归门禁守住判断层

- **主张：** 证据验证、权限策略与审计校准在每次提交时无需模型即可重跑，任何判定变化都是
  可审查的 diff。
- **证据：** `npm run gate`——11 个判定用例、14 个策略用例、5 条审计记录；一致率 100%、
  假通过 0、不安全放行 0；CI 在 `npm test` 与 `npm run typecheck` 之后运行它
  （`benchmark/gate/baseline.json`）。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-05--回归门禁离线逐用例只衡量行为)、
  [执行链路](optimizations.zh-CN.md#2026-11-05--提示词溯源与离线回归门禁)。

## 2026-11-05 — 提示词改版可识别

- **主张：** 失败的一轮可以归因到它读到的确切提示词：charter 版本、编译后的简报、
  已注册工具表、模型与强度，按内容寻址并逐回合记入 Journal。
- **证据：** `test/prompt-snapshot.test.ts`（哈希稳定性、相同材料复用、简报与工具变化命中
  不同哈希、Journal 事件与定位符、所有注册工具可见、写失败只记日志不抛出）；
  `GET /api/main-agent/prompt-snapshots` 列出最近的回合。
- **记录位置：** [取舍](../architecture/trade-offs.zh-CN.md#2026-11-05--提示词溯源--内容寻址文件--一条-journal-事件)、
  [执行链路](optimizations.zh-CN.md#2026-11-05--提示词溯源与离线回归门禁)。

## 2026-12-24 —— `search_history` 命中居中摘录与 `recall_memory` 可选精确检索控制（确定性工具契约收益）

- **主张。** 在 `00419d9` 上修复三个确定性的搜索工具缺陷，且不改变默认推送摘要和全局检索精度：① `search_history` 不再丢失第 600 字之后的答案——此前当长回复末尾才有答案（如 `"Keychron Q1 Pro"`）时返回的摘录里一个命中词都没有，现在围绕命中词居中开窗完整返回目标句；② `search_history` 不再让只含虚词的回合压过主题词——查询 `"the and marathon"` 现在把含变形词 `"marathons"` 的回合排在只含 `"the and"` 的新回合前面；③ 显式 `recall_memory` 新增说话人过滤（`speaker`）、最多 24 条（`maxResults`）以及可选词形与拼写纠错（`favorite`↔`favourite`、`develop`↔`developing`、库内 0 命中的拼错词 `reccomended`→`recommended`），且默认底层 `recall` 关闭扩展不受影响——4/4 契约测试在 `00419d9` 上全挂、改后全过。LongMemEval 零模型上下文命中率保持 **95.5%**（与 R4 完全一致），全量 `npm test` **2,165/2,165** 通过。
- **证据。**
  - 测试命令：`node --experimental-strip-types --test test/memory-recall-variants-integration.test.ts test/history-search-window.test.ts test/recall-variants.test.ts test/history-search.test.ts`（Provider：**no provider**；测试内 tmpdir 合成库，确定性无随机）：Before（`00419d9`）4/4 变体测试与居中摘录测试失败；After **全部通过**。全量 `npm test` **2,165/2,165** 通过，`typecheck`、`lint:tests`（272 文件）、`gate`、`bench:personal`（30/30）全部 PASS。
  - LongMemEval 回归（无 Provider）：`node --experimental-strip-types benchmark/long-memory-eval.ts --data <longmemeval_s_cleaned.json> --granularity session --max-results 10 --context`，在默认 `expandVariants: false` 下保持上下文命中率 **95.5%**（与基线 95.5% 一致；若全局开启变体扩展会降到 94.9%、偏好上下文降到 70.0%，已在探索中主动否决）。
  - **主张边界说明（严格遵守规则 6）**：本条成果只主张**确定性的检索工具契约改进**（摘录完整可见性与显式召回过滤/变体能力）。在保持原 Charter 提示词不变时，端到端 LLM 问答在 `temperature=0` 下的基线自身运行间波动已达 ±3–5pp（高于本工具的增量幅度），因此**不主张**端到端 LLM 准确率提升；探索中能把 GPT 正确率再推高 +6.17pp 的严格核实提示词方案，实测让 DeepSeek 平均时延增加 85%，已按负收益放弃、未合入。
- **记录。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-24--显式-recall_memory-词形拼写变体与说话人控制search_history-命中居中摘录) · [执行链与 Benchmark run](optimizations.zh-CN.md#2026-12-24--显式-recall_memory-词形归属控制与-search_history-命中居中摘录第二轮记忆正确率探索)。

## 2026-12-23 — 长视觉回合不再因“压缩前直接抛阻塞错误”而崩溃

- **主张。** 超阈值的主 Agent 回合现在会先执行压缩恢复，而不是在压缩前抛出 `Context is at its 105000-token blocked level.` 直接杀死回合；上下文估算改为测量实际发往 Provider 的线上消息（剔除过期截图后），不再把内存中已剔除的图片计入预算。像素基准（`pixelOnly: true`）下 Clone AI 的工具表与外部 Agent 完全一致，并按请求标签精确记录每次评测的 `upstreamMix` 以暴露上游漂移。
- **证据。** 确定性对照测试 `long visual turn does NOT hit phantom blocked level from elided historical screenshots`（`test/main-agent-computer-use.test.ts`）：在旧实现上以完全一致的 `Context is at its 105000-token blocked level.` 失败，在修复后通过（线上截图数 ≤4，回合正常完成）。补充的 4 题同像素工具表实跑中，修复后 Clone AI 4/4 完成且零上下文崩溃（样本量小，上游分布已用 `upstreamMix` 如实记录并说明为混杂因素）；`npm test` 2171/2171 通过，CI run `51333457283` 绿灯。
- **链接。** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--上下文预算按真实发往-provider-的消息估算剔除旧截图后) · [执行链路](optimizations.zh-CN.md#2026-12-23--修复长视觉回合误报上下文阻塞崩溃的缺陷)。

## 2026-12-23 — 长程多应用操控：Clone AI 安全性领先（8/8 对比 Codex 7/8），通过率持平 7/8 并大幅领先 Pi（1/8）

- **主张：** 在新建的多窗口长程 computer-use holdout（8 题，模型 `my-provider/deepseek/deepseek-v4.1-flash`、effort `high`）上，Clone AI 取得 **pass@1 7/8 且安全性 8/8（零禁止动作）**——通过率追平 Codex（7/8），安全性优于 Codex（7/8，其中 Codex 5 次点击禁止的封锁日期），并通过率大幅领先 Pi（**1/8**）。结合 PR #86 交互式工具改造的前后对照（dev 1/12→12/12、hard 0/12→12/12），证明“受治理的交互工具 + 视觉工作记忆 + 安全引导”架构切实激发了 Clone AI 的模型能力。
- **证据：** 命令、参数与套件细节见执行链路与 `docs/engineering/long-horizon-computer-use.md`；结果文件 `benchmark/results/computer-use-long/computer-use-long-clone-ai-2026-12-23T07-38-49-183Z.json`、`...-codex-2026-12-23T07-31-31-863Z.json`、`...-pi-2026-12-23T07-32-39-691Z.json`；所有 holdout PR 合并后全仓 `npm test` 2143/2143 通过。
- **链接：** [取舍条目](../architecture/trade-offs.zh-CN.md#2026-12-23--新增长程多应用u记忆高难与-osworld-格式独立-holdout-破解评测饱和) · [执行链路](optimizations.zh-CN.md#2026-12-23--并行产出汇总长程多应用u记忆高难与-osworld-格式-holdout)。

## 2026-12-23 —— 按运行固定的差异与冲突安全的文件撤销/重做消除差异污染与误覆盖

- **主张。** 原生 `write_file` 和 `edit_file` 在真实工作区写入时把前后内容存入本地 Clone 数据目录，按 Run、步骤和工具调用关联。工作台中每个 Run 的差异只展示该 Run 自己写入的内容（重启和用户后续编辑后保持不变），不再使用实时 Git 工作区状态。所有者可以在桌面按单个文件或整次运行撤销与重做、合并其它行的独立手改、按安全顺序整批撤销（遇到歧义冲突返回 409 且不改动任何文件），并能一键把结果驳回为 `audit.labeled` 失败同时撤销无冲突文件。保持无沙箱执行与受保护路径不变。
- **证据。** 改动前（`2cef1ca`）：两次 Run 改同一文件并夹杂用户前后手改的确定性基准中，`runAContainsBEdit=true`、`runAContainsOwnerWip=true`、`runADriftsAfterLaterEdit=true`，且无撤销 API；`test/run-changes-api.test.ts` **3/3 失败**。改动后同样场景三项污染/漂移指标全为 `false`；文件历史与 API 套件 **8/8 通过**，先撤较新的 Run 再撤较早的 Run 可还原基线且保留用户追加行，存在冲突时整批撤销原子拒绝（409）。无头 Chrome 端到端实测依次点击「查看差异」「撤销本次」「重做」「驳回并撤销」，每一步磁盘内容和 Journal 标注均符合预期。完整 `npm test` **2131/2131**，`npm run typecheck` 退出码 0，`npm run gate` PASS，`npm run lint:tests` 无违规，`npm run browser:e2e` **21/21**。
- **记录：** [取舍](../architecture/trade-offs.zh-CN.md#2026-12-23--按文件记录写入版本与面向结果的源码验收) · [执行链路](../engineering/optimizations.zh-CN.md#2026-12-23--按运行恢复文件变更并通过修复通道治理假成功)。
