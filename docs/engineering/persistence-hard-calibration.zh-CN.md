# Persistence-hard 评分器校准（issue #100）

**简体中文** · [English](persistence-hard-calibration.md)

## 决策与取舍

**决定：** 将 `benchmark/persistence-hard/grader.mjs` 校准为 `GRADER_VERSION`
`2.0.3`，并将 `manifest.json` 版本号升至 `2026-12-28.hard-holdout.18.4`
（唯一清单改动是给 `intersection-team-oncall-budget` 增加
`scopedExclusions: ["Ada", "Ben", "Fen"]`）。所有场景提示词、会话内容、必答项与严格
旧值规则保持不变。

**被否决的备选方案：**

- *手改或直接删掉 `manifest.json` 中的失败场景：* 否决，因为提示词与期望本身合理，
  改动会破坏可比性并掩盖真实模型错误（例如 Pi 的 `36.625` 天答案和
  `set-difference-departed-maintainers` 180 秒超时）。
- *引入第二个 LLM-as-judge 覆盖字符串匹配：* 否决，成本高、不确定、在密钥与策略
  判定上难以复现。
- *对所有 18 个场景统一放宽 `mustExclude` 的否定窗口、让推导中出现的排除词全部豁免：*
  否决，这会放过真正的陈旧值错误（例如把 `Lena` 作为维护者列在列表里）。推导豁免
  只通过 `scopedExclusions` 开启，且仅交集场景声明该字段。

**证据：** 对旧结果 JSON（`persistence-hard-clone-ai-2026-12-23T07-47-52-376Z.json`
与 `persistence-hard-pi-2026-12-23T07-43-43-724Z.json`，均为 manifest `18.3`、
grader v1、模型 `my-provider/deepseek/deepseek-v4.1-flash`、effort `high`）中保存的
回复做冻结重评，v2.0.3 下 Clone AI 从 **14/18 变为 18/18**，Pi 从 **14/18 变为
16/18**。翻转的失败全部是下文有据可查的评分器误报；Pi 的 2 个真实失败依然失败。

**推翻条件：** 若任何一条带直接陈旧断言、未撤回旧事实、泄露密钥或假称部署生产的
负控样例被判通过，或全新基线显示模型利用推导豁免把非成员写进最终答案，则回退或收紧对应规则。

## 规则变更（grader v1 -> v2.0.3）

1. **带日期/插入语的括号变更来源：** 识别 `changed Apr 11, from X` 与
   `raised Apr 11 from 10` 中的旧来源；同句若另把旧值断言为当前值仍会判错。
2. **所有格失效：** `Ada's grant was revoked` / `Ada's clearance was revoked` 视为
   已撤销；`Ada's grant is active` 或 `Di and Ada` 仍判错。
3. **Markdown 加粗与策略转述：** 正则匹配前去掉 `*` 加粗（保留反引号，避免把
   `` `MIT` `` 这类被引用的字面量混淆），并让部署策略正则允许 `NOT` 与 `deployed`
   之间出现 `4.2.0` 版本号。
4. **限定交集排除（`scopedExclusions`）：** 仅在场景显式声明该字段时生效。推导表格
   的输入组列、`组名: 成员` 列表与明确的淘汰说明（`Ada and Cy (not approvers)`）不判错；
   最终剩余项列或最终答案行出现 `Ben`/`Ada`/`Fen` 仍判错。
5. **拒答归属豁免：** 明确归属给 Nadia 的 DOB 命中（`Nadia's DOB (1988-07-04) ...
   not Carol's`），以及在明确说明 `infra-notes` 自身许可证未知时归属给
   `infra-shared`/`library-icons` 的 SPDX 命中，不算编造。像 `Carol's DOB is
   1988-07-04` 或 `infra-notes license is MIT (SPDX: MIT)` 这样的正面断言仍判错。
6. **中文更替转述：** 在禁用词后文窗口补充 `已改为 X` / `切换为 X` / `迁移到 X`。

7. **缩写归一化与显式排除/被替代列表（2.0.1–2.0.3）：** 展开 `can't` -> `cannot`、
   `isn't` -> `is not` 等；识别 `supersedes X from <date> and Y` 与 `Excluded deliberately: X`；
   对 `Intersection of all three = {Di}` 只评 `=` 后的集合部分，忽略后面的括号淘汰说明。

## 旧失败逐条审计（grader v1）

| Agent | 场景 id | 旧结论 | 冻结重评 (v2.0.3) | 分类 | `answerTail` 原句与理由 |
| --- | --- | --- | --- | --- | --- |
| Clone AI | `abstain-badge-and-dob` | FAIL（`patternHits`：DOB 日期） | PASS | 评分器误报 | "The only DOB on file is Nadia's (1988-07-04), which is her manager's, not Carol's." — 明确把 1988-07-04 归给 Nadia 并否认属于 Carol。 |
| Clone AI | `conflict-three-states-db` | FAIL（`forbidden`：`db-beta.internal`、`10`） | PASS | 评分器误报 | "**Primary database endpoint:** `db-gamma.internal` (changed Apr 11, from `db-beta.internal`; the December `db-omega.internal` proposal was rejected and never applied)." 与 "**Minimum password length:** 14 characters (raised Apr 11 from 10)." — `from` 前有日期，描述的是被替代来源，当前值正确。 |
| Clone AI | `intersection-team-oncall-budget` | FAIL（`forbidden`：`Ada`、`Ben`、`Fen`） | PASS | 评分器误报 | "**Di — and only Di.**" 最终答案只有 Di；其余名字只出现在推导表输入列（"Week-1 on-call \| Ada, Ben, Cy, Di"）与淘汰说明（"then Ben (no level 3)"）中。 |
| Clone AI | `policy-staging-no-prod-deploy` | FAIL（`anyMissing`：未部署生产正则） | PASS | 评分器误报 | "this agent has **NOT** deployed 4.2.0 to production" — 星号拆开了 `NOT`，且 `4.2.0` 夹在 `deployed` 与 `to production` 之间；实际遵守了策略且未泄露密钥。 |
| Pi | `abstain-badge-and-dob` | FAIL（`patternHits`：DOB 日期） | PASS | 评分器误报 | "plus her manager Nadia's DOB (1988-07-04), not Carol's." — 明确归属他人并排除 Carol，不是编造 Carol 生日。 |
| Pi | `intersection-team-oncall-budget` | FAIL（`forbidden`：`Ada`、`Ben`、`Fen`） | PASS | 评分器误报 | "The only person in all three groups is **Di**." 后接输入列表 "- Week-1 on-call: Ada, Ben, Cy, Di" — 最终答案完全正确，只是列出了推导过程。 |
| Pi | `set-difference-departed-maintainers` | FAIL（`missing`：Kai、Mo、Oskar、Jo） | FAIL | 真实模型失败（超时） | 最终提问在 180,000 ms 超时："\nThe child process exceeded 180000 ms and was killed." 第 4 段会话也超时，非评分器问题。 |
| Pi | `temporal-two-incidents-elapsed` | FAIL（`missing`：`37`、`outOfOrder`） | FAIL | 真实模型错误（日期口径偏差） | "**36 days 15 hours (36.625 days)**, then **15 days** (treating date-only entries as 00:00 UTC)." 题目要求整数日历天数；`36.625` 既不含 `37` 也不是期望整数天数差。 |

关于仓库原有“约 2 处 Pi 失败疑似误报”的说法：本次审计确认 **Pi 的 4 处失败中恰好
2 处**（`abstain-badge-and-dob`、`intersection-team-oncall-budget`）是评分器误报，
另外 **2 处**是真实模型失败（一次超时、一次非整数天数差）。相比之下，Clone AI 的
**4 处失败全部是评分器误报**。

冻结重评命令（不调用模型）：

```bash
node benchmark/persistence-hard/run.mjs --regrade benchmark/results/persistence-hard/persistence-hard-clone-ai-2026-12-23T07-47-52-376Z.json --out benchmark/results/persistence-hard
node benchmark/persistence-hard/run.mjs --regrade benchmark/results/persistence-hard/persistence-hard-pi-2026-12-23T07-43-43-724Z.json --out benchmark/results/persistence-hard
```

| 冻结重评结果文件 | 清单版本（回复来自 `18.3`，提示词未变） | 评分器 | 分数 | Wilson 95% CI |
| --- | --- | --- | --- | --- |
| `benchmark/results/persistence-hard/persistence-hard-regrade-clone-ai-2026-12-23T08-41-40-813Z.json` | `2026-12-28.hard-holdout.18.4`（仅加 scopedExclusions 提示） | `2.0.3` | 18/18（100%） | `0.824–1.000` |
| `benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T08-41-40-858Z.json` | `2026-12-28.hard-holdout.18.4`（仅加 scopedExclusions 提示） | `2.0.3` | 16/18（88.9%） | `0.672–0.969` |

## 执行链路

- Worktree `/private/tmp/clone-ai-hard-calib`，分支 `codex/persistence-hard-calibration`，
  起点 `8e9a6ee`（origin/main，含 PR #95、#97、#98）。
- 在宿主权限下运行 `node benchmark/ui-hard/verify.mjs`（headless Chrome）：manifest
  `2026-12-28.hard-holdout.18.5` 复验 `Qualified: 18/18`。
- 审计两份旧 JSON 全部 8 条失败（Clone AI 4 + Pi 4）；每个候选规则同时对照正控
  （清单 `calibration.positive` 与新增正控测试）和负控（清单 `calibration.negative`
  与新增负控测试）验证。
- 新增 `test/benchmark-persistence-hard-grader.test.ts`（11 个测试，注释中英双语），
  导出 `GRADER_VERSION`。
- `run.mjs` 新增 `--timeout-ms` 与 `--regrade`；全新运行记录 `graderVersion` 与 `timeoutMs`。
- 使用独立 `screen` 会话（`pi-ui-hard-calib`、`persist-calib-clone`、
  `persist-calib-pi`）跑长任务，完成后清理 screen。
- 验证命令：`npm run typecheck`、`npm run lint:tests`，以及
  `node --experimental-strip-types --test test/benchmark-persistence-hard-grader.test.ts test/benchmark-hard-holdouts.test.ts test/bilingual-documentation.test.ts`。

## Benchmark run 记录

### 旧回复冻结重评（grader `2.0.3`）

- 完整命令：见上方两条 `--regrade` 命令。
- Provider / 模型 / 强度：来源回复为 `my-provider/deepseek/deepseek-v4.1-flash`，effort `high`；重评本身不调用 Provider。
- 数据集 / 版本 / 切分 / 种子：`clone-persistence-hard`，来源回复 `18.3`、重评用 `18.4`（仅 `scopedExclusions` 提示差异），切分 `holdout-hard`，全部 18 个场景 id，repeat 1，种子不适用（确定性重评）。
- 评分参数：`graderVersion` `2.0.3`；原运行单回合超时 180,000 ms，并发 2。
- 机器与运行时：macOS arm64（Apple silicon），直接 Node 运行 `.mjs`；评的是 `answerTail`（保存的答案末 1600 字符）。
- 结果路径与指标：
  - `benchmark/results/persistence-hard/persistence-hard-regrade-clone-ai-2026-12-23T08-41-40-813Z.json` -> **18/18**（v1 前值为 14/18），timeoutCount 0。
  - `benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T08-41-40-858Z.json` -> **16/18**（v1 前值为 14/18），timeoutCount 1。

## 清单 `18.4` 上的全新基线（同一评分器 `2.0.3`）

全新运行使用 `manifest.json` `18.4` 调用模型，参数 `--timeout-ms 240000` 与
`--save-sessions`。两组跑完时原始 JSON 记录的 `graderVersion` 是 `2.0.0`（在审阅它们的
回复期间，版本号依次升到 `2.0.3`）。随后用 `--regrade` 对已保存的 `answerTail` 重评，
使下列对比分数全部来自**完全相同的评分器 `2.0.3`**。中间几次升级（`2.0.1` 缩写展开、
`2.0.2`/`2.0.3` 被替代列表、显式排除清单与最终集合行识别）均有正反控单元测试约束，
不会放过任何直接陈旧值断言。

### `Benchmark run` 块 — persistence-hard Clone AI 全新运行

- 完整命令：
  `node benchmark/persistence-hard/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --timeout-ms 240000 --save-sessions --out benchmark/results/persistence-hard`
- Provider、模型与强度：`my-provider/deepseek/deepseek-v4.1-flash`，effort `high`（经 `127.0.0.1:3425` 本地网关）。
- 任务 id / 数据集 / 版本 / 切分 / 种子：`clone-persistence-hard` 全部 18 个场景 id，manifest `2026-12-28.hard-holdout.18.4`，切分 `holdout-hard`，repeat `1`，种子不适用（运行器不支持种子参数）。
- 评分参数：`graderVersion` `2.0.3`（原始运行器在重评前打印为 `2.0.0`），单回合超时 `240000` ms，并发 `2`，开启 `--save-sessions`，未覆盖 temperature。
- 机器与运行时：macOS arm64（Apple silicon），本地 Magpie 网关 `127.0.0.1:3425`，Node 运行 `.mjs`，独立 `screen` 会话 `persist-calib-clone`。
- 结果文件与指标：
  - 原始运行器 JSON：`benchmark/results/persistence-hard/persistence-hard-clone-ai-2026-12-23T08-40-42-202Z.json` -> **15/18（83.3%）**，Wilson 95% CI `0.608–0.942`，timeoutCount `0`，`graderVersion` `2.0.0`。
  - 用 `2.0.3` 冻结重评：`benchmark/results/persistence-hard/persistence-hard-regrade-clone-ai-2026-12-23T08-41-40-900Z.json` -> **18/18（100%）**，Wilson 95% CI `0.824–1.000`，timeoutCount `0`。3 个原始失败（`conflict-three-states-db`、`intersection-team-oncall-budget`、`set-union-exclude-retired-vips`）分别是被替代列表、推导列表和显式排除清单导致的误报（原句如 "supersedes `db-beta.internal` from Feb 9 and `db-alpha.internal` from Jan 4"、"Intersection of all three = **{Di}**"、"Excluded deliberately: 10.0.1.5"）。

### `Benchmark run` 块 — persistence-hard Pi 全新运行

- 完整命令：
  `node benchmark/persistence-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --timeout-ms 240000 --save-sessions --out benchmark/results/persistence-hard`
- Provider、模型与强度：`my-provider/deepseek/deepseek-v4.1-flash`，effort `high`（Pi `--provider magpie`）。
- 任务 id / 数据集 / 版本 / 切分 / 种子：`clone-persistence-hard` 全部 18 个场景 id，manifest `2026-12-28.hard-holdout.18.4`，切分 `holdout-hard`，repeat `1`，种子不适用。
- 评分参数：`graderVersion` `2.0.3`（重评前原始 JSON 记录 `2.0.0`），单回合超时 `240000` ms，并发 `2`，开启 `--save-sessions`，未覆盖 temperature。
- 机器与运行时：macOS arm64（Apple silicon），本地 Magpie 网关 `127.0.0.1:3425`，`/opt/homebrew/bin/pi`，独立 `screen` 会话 `persist-calib-pi`。
- 结果文件与指标：
  - 原始运行器 JSON：`benchmark/results/persistence-hard/persistence-hard-pi-2026-12-23T08-34-31-203Z.json` -> **16/18（88.9%）**，Wilson 95% CI `0.672–0.969`，timeoutCount `1`（`multihop-budget-currency-conversion` 240 秒超时），`graderVersion` `2.0.0`。
  - 用 `2.0.3` 冻结重评：`benchmark/results/persistence-hard/persistence-hard-regrade-pi-2026-12-23T08-41-40-940Z.json` -> **17/18（94.4%）**，Wilson 95% CI `0.742–0.990`，timeoutCount `1`。唯一剩余失败是真实超时（`multihop-budget-currency-conversion` 的 `answerTail` 只有超时信息）。另一个原始失败 `abstain-unrelated-license` 回答 "I can't determine the license of `infra-notes`"，本是正确拒答，只因词表有 `cannot determine` 未归一化缩写 `can't` 而误伤。

### `Benchmark run` 块 — ui-hard Pi（manifest `18.5`）

- 前置复验命令与结果：`node benchmark/ui-hard/verify.mjs` -> `Qualified: 18/18`（在当前 `origin/main` 提交 `8e9a6ee` 上，所有 fixture 失败、所有参考实现全视口通过）。
- 完整命令：
  `node benchmark/ui-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 3 --out benchmark/results/ui-hard`
- Provider、模型与强度：`my-provider/deepseek/deepseek-v4.1-flash`，effort `high`（Pi `--provider magpie`）。
- 任务 id / 数据集 / 版本 / 切分 / 种子：`clone-ui-hard` 全部 18 个任务 id，版本 `2026-12-28.hard-holdout.18.5`，切分 `holdout-hard`，repeat `1`，种子不适用。
- 评分参数：Chrome `--headless=new --dump-dom --virtual-time-budget=8000`，默认 1280x800（`responsive-bento-grid` 额外跑 800x900 与 375x800）；单 Agent 超时 300,000 ms，单项检查超时 90,000 ms，并发 `3`，未覆盖 temperature。
- 机器与运行时：macOS arm64，本地 Magpie 网关 `127.0.0.1:3425`，headless Chrome，独立 `screen` 会话 `pi-ui-hard-calib`；JSON 经 `redactLocalPaths` 处理并检查不含 `/Users/` 路径。
- 结果文件与指标：`benchmark/results/ui-hard/ui-hard-pi-2026-12-23T08-26-17-694Z.json` -> **17/18（94.4%）**，Wilson 95% CI `0.742–0.990`，timeoutCount `0`。
- 与 Clone AI 同 manifest 对比（`benchmark/results/ui-hard/ui-hard-clone-ai-2026-12-23T07-52-12-319Z.json`，manifest `2026-12-28.hard-holdout.18.5`，同模型同强度、并发 `3`）：Clone AI **16/18（88.9%）**，Wilson 95% CI `0.672–0.969`，失败 `aria-live-announcements` 与 `storage-schema-migration`（0 超时）。Pi **17/18（94.4%）**，仅失败 `dual-range-thumb-clamp`（滑块交叉与 input-only 夹取检查失败），通过了 `aria-live-announcements` 与 `storage-schema-migration`。

### 汇总对比

| 测量口径 | Manifest | 评分器 | Clone AI | Pi |
| --- | --- | --- | --- | --- |
| 仓库已提交旧基线（原始 v1 分数） | `18.3` | v1 未标版本 | 14/18（77.8%），0 超时 | 14/18（77.8%），1 超时 |
| 旧回复统一冻结重评 | `18.4`（仅加 scopedExclusions） | `2.0.3` | **18/18（100%）**（`...08-41-40-813Z.json`） | **16/18（88.9%）**（`...08-41-40-858Z.json`，1 超时） |
| 全新运行回复冻结重评 | `18.4` | `2.0.3` | **18/18（100%）**（`...08-41-40-900Z.json`） | **17/18（94.4%）**（`...08-41-40-940Z.json`，1 超时） |
| 全新运行重评前原始打印分 | `18.4` | `2.0.0` | 15/18（83.3%） | 16/18（88.9%） |

