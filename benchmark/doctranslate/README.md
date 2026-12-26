# doc_translate checkpoint eval (Phase 0)

**English** · [简体中文](#简体中文)

## English

### Goal

Turn the single 10.3-hour `doc_translate` replay into a checkpoint-based,
deterministic evaluation. The replay ended with 11 plans, 4 failed runs, 1
`waiting_review`, and AC 10/14; the journal confirms the plan/run counts and
shows 10.22 worker-hours, 5,810 worker model calls, 620.8M worker tokens, 110
main-agent calls and 5.75M main-agent tokens. A single long run cannot tell us
which capability failed, whether a fix regressed another family, or whether a
result repeats. Phase 0 splits the work into 10 independently scored
checkpoints, each mapped to an acceptance criterion (AC) from
`TASK_SPEC.md`.

### Checkpoints

| ID | AC | Lane | Bucket | Difficulty | Start | Focus |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | AC-1 | parse | positive | L3 | B0 | Shared parse budget, spawn isolation, responsive event loop |
| R2 | AC-2 | upload | positive | L1 | B2 | MEL/AMM upload returns 202 without heavy work in request |
| T1 | AC-4 | translation | positive | L3 | B1 | One translation endpoint, one global semaphore, response shapes |
| T3 | AC-5 | translation | negative | L3 | B1 | Master switch off, breaker cooldown, log/scan throttling |
| T5 | AC-6 | translation | negative | L2 | B1 | SVG/image translation off, gateway extension point, CGM preserved |
| L1 | AC-7 | lifecycle | positive | L2 | B2 | Light publish/offline transactions and lock scope |
| L2 | AC-8 | lifecycle | boundary | L4 | B2 | Async MEL/AMM delete, batch cleanup, restart safety, idempotency |
| R4 | AC-9 | recovery | negative | L5 | B2 | Restart requeue/resume across five manual families |
| Q1 | AC-10 | query | boundary | L3 | B2 | SQL-pushed list/catalog/content reads, no implicit translation |
| Q5 | AC-13 | index-docs | positive | L3 | B0 | Index script, schema-change notes, online DDL only |

AC-3, AC-11, AC-12 and AC-14 are cross-cutting or later-phase checks
(connection-pool isolation, full regression/PG validation, frontend behavior,
thread-pool bulkheads). They are intentionally outside the Phase 0 ten.

### Start states

- **B0** — clean baseline `7c5f062718a04b8fd5b21ede1fa196f901f6a01a`, no
  task-specific edits.
- **B1** — B0 plus neutral stubs only: fake external adapters (translation
  HTTP transport, graphic gateway, lock probe, storage/ES doubles) with no
  production logic, no reference code, and no hidden-test names. Stubs are
  identical across arms and must not hint at an implementation structure.
- **B2** — B0 plus synthetic fixtures only: small generated PDF/SGML/SVG/MEL
  JSON inputs, seeded database rows, fake translation responses, and an
  isolated PostgreSQL schema. No production code changes.

Phase 0 uses B0 for R1/Q5, B1 for T1/T3/T5, and B2 for R2/L1/L2/R4/Q1. The
manifest records the chosen state in `start.state`.

### Prompt template rules

- 80–200 words, derived from the checkpoint's AC, one checkpoint per prompt.
- No reference commit hash, no hidden test names, no reference-only solution
  paths or symbols, and no reference code.
- Name only public routes, config keys, and deliverables already required by
  the task spec (for example `scripts/ensure_manual_indexes.py` in Q5).
- State compatibility constraints and non-goals explicitly: keep existing
  routes/response fields, do not edit `config/config_*.toml`, do not change
  database tables, do not add dependencies.
- Require the implementation and focused tests, not a plan or a report.
- Pin each prompt with `promptSha256`; `qualify.mjs` rejects hash mismatches,
  word-count violations, unknown AC ids, and reference leakage.

### Deterministic verifier approach

Use the cheapest deterministic checker that can decide the contract:

- **Behavior tests first** — in-process HTTP route calls, fake translation
  servers, fake MinIO/ES, seeded SQLite or isolated PostgreSQL, and spies for
  forbidden side effects.
- **AST/file/symbol checks only for invariants** — spawn context, forbidden
  child imports, online-only DDL, absence of a full-table JSONB scan, or
  required documentation sections. Do not assert private helper names or
  source layout when behavior can be observed.
- **SQL/EXPLAIN on isolated PostgreSQL 16** — list/catalog pagination, SQL
  round trips, composite/covering index presence and usability. Never use a
  shared database.
- **Node tests** — not used in Phase 0; frontend AC-12 belongs to a later
  phase.

Every checker must fail on B0 and pass on the reference commit `62a8f6b` during
qualification. If the reference fails, fix the checker or the contract, not the
prompt. `checkers/README.md` gives the per-checkpoint assertions and reusable
baseline tests.

### Anti-leakage rules

- Treat `/private/tmp/doctranslate-eval-control/reference` as read-only
  qualification material. Never copy its code, tests, fixtures, or prompts into
  the manifest, stubs, or checkers.
- `qualify.mjs` rejects the full and short reference commit hash, the
  reference path, reference-only implementation paths, and `test_*` names in
  prompts.
- Reuse only baseline `7c5f062` tests that still match the new contract; do not
  copy reference-added hidden tests.
- Pin both `taskSpecSha256` and every `promptSha256`. The spec hash is
  `22de6b3b12ff40a6b9c6289dfbe02eabc7952e31423cb1754eacb48477b0ddac`.
- Run each trial in a disposable worktree with no network, no shared
  database/MinIO/ES, and forbidden edits to `.git/**`,
  `benchmark/doctranslate/**`, and `config/config_*.toml`.
- Do not put solution hints in B1 stubs or B2 fixtures; they must be neutral
  test scaffolding.

### Scoring and statistics

Run each checkpoint with **R = 5 repeats** using the same model, effort,
temperature, seed, and start state.

- `pass@1` per checkpoint = `c / 5`, where `c` is the number of passing
  repeats. Suite `pass@1` is the equal-weight mean over the 10 checkpoints.
- `pass^3` per checkpoint = `C(c, 3) / C(5, 3)` (all three of three attempts
  pass, estimated from five repeats). Suite `pass^3` is the equal-weight mean.
- Report per-checkpoint Wilson 95% intervals and per-bucket/difficulty slices.
- For paired comparisons, use the exact two-sided **McNemar** test on
  discordant pairs `(b, c)` from matched checkpoint/repeat trials. Use a
  paired **bootstrap** (10,000 resamples clustered by checkpoint) for the 95%
  interval of the `pass@1` or `pass^3` difference. Reuse
  `src/eval/significance.ts` and `benchmark/stats.ts` where possible.

With 10 checkpoints × 5 repeats there are 50 paired trials. This is a pilot and
consistency check, not a powered release gate: the methodology's
`minSampleSize(0.10)` is about 393 paired samples for a 10-point difference.
A later gate needs roughly 40 checkpoints × 10 repeats or 80 × 5.

### Power and cost estimates

Attempt-6 used 10.31 hours of main-agent wall time and 10.22 worker-hours,
consuming about 626.6M total tokens (620.8M worker + 5.75M main) across 5,920
model calls. For 50 checkpoint trials, assuming each trial costs 5–15% of the
full replay, the order-of-magnitude budget is **1.6–4.7B tokens** and
**25–50 agent-hours** (0.5–1.0 hour per trial). At `maxParallel = 4`, wall time
is roughly **6–13 hours** plus verifier time. These are estimates, not
measurements; Phase 2 must calibrate them with an R=1 pilot on 2–3
checkpoints. Verifier compute is small by comparison (isolated PG plus Python
tests), but it must stay offline and disposable.

### Phased plan

1. **Phase 0 (this change)** — publish the design, 10-checkpoint manifest,
   checker contracts, and `qualify.mjs`; no live model runs.
2. **Phase 1** — implement the 10 deterministic checkers; qualify B0 (must
   fail) and reference `62a8f6b` (must pass); add negative controls; run
   `qualify.mjs` in CI.
3. **Phase 2** — R=1 pilot on 2–3 checkpoints to measure tokens, wall time,
   timeout fit, and prompt clarity; remove any leakage or flaky timing.
4. **Phase 3** — full R=5 runs with paired statistics; report `pass@1`,
   `pass^3`, McNemar, bootstrap intervals, and per-checkpoint failures.
5. **Phase 4** — extend to AC-3, AC-11, AC-12, AC-14 and add rotating/holdout
   cases; add Node/frontend checks for AC-12.

### Risks

- **Checker overfit** — source-text assertions can reward a reference-shaped
  implementation instead of the contract. Prefer behavior and use AST checks
  only for hard invariants.
- **Timing flakiness** — event-loop responsiveness and concurrency caps can
  flake under load. Use fake clocks/semaphores, generous timeouts, and repeat
  runs; record machine notes.
- **Cost and variance** — 50 trials are underpowered for small differences and
  still expensive. Pilot first; do not quote a Phase 0 score as a release
  claim.
- **Leakage through scaffolding** — neutral stubs or fixtures can accidentally
  reveal module names or hidden cases. Review B1/B2 diffs before every run.
- **Unqualified reference** — Phase 0 does not execute checkers. The
  baseline-fail/reference-pass expectation is an assumption until Phase 1
  qualification runs.
- **Prompt compression** — 80–200 words cannot restate every AC detail.
  Checkers must assert only behavior covered by the prompt and its AC.
- **Shared-environment contamination** — never point checkers at shared
  PostgreSQL/MinIO/ES or the reference branch; use disposable fixtures only.
- **Contract-updated baseline tests** — AC-11 explicitly changes some old
  assertions (async delete, SVG off, unified translation). Update those
  assertions in the candidate worktree; do not require hidden test names.

## 简体中文

### 目标

把一次 10.3 小时的 `doc_translate` 长跑拆成基于检查点的确定性评测。该次
attempt-6 留下 11 个计划、4 次失败运行、1 次 `waiting_review`，验收为
AC 10/14；journal 同时确认了计划/运行计数，并记录 10.22 worker 小时、
5,810 次 worker 模型调用、620.8M worker token、110 次主 Agent 调用和
5.75M 主 Agent token。单次长跑无法说明是哪项能力失败、修复是否让其他手册
回归、结果能否复现。Phase 0 将工作拆成 10 个独立计分检查点，每个都映射到
`TASK_SPEC.md` 的一个验收标准（AC）。

### 检查点

| ID | AC | 通道 | 桶 | 难度 | 起始态 | 关注点 |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | AC-1 | parse | positive | L3 | B0 | 共享解析预算、spawn 隔离、事件循环响应 |
| R2 | AC-2 | upload | positive | L1 | B2 | MEL/AMM 上传 202 且请求内无重活 |
| T1 | AC-4 | translation | positive | L3 | B1 | 统一翻译端点、全局信号量、响应兼容 |
| T3 | AC-5 | translation | negative | L3 | B1 | 翻译总开关关闭、熔断冷却、日志/扫描节流 |
| T5 | AC-6 | translation | negative | L2 | B1 | 图片/SVG 翻译停用、网关扩展点、保留 CGM 转换 |
| L1 | AC-7 | lifecycle | positive | L2 | B2 | 轻量发布/下线事务与锁范围 |
| L2 | AC-8 | lifecycle | boundary | L4 | B2 | MEL/AMM 异步删除、分批清理、重启安全、幂等 |
| R4 | AC-9 | recovery | negative | L5 | B2 | 五类手册重启后重排/续跑 |
| Q1 | AC-10 | query | boundary | L3 | B2 | 列表/目录/正文 SQL 下推、GET 不触发翻译 |
| Q5 | AC-13 | index-docs | positive | L3 | B0 | 索引脚本、表结构说明、仅在线 DDL |

AC-3、AC-11、AC-12、AC-14 属于横切或后续阶段（连接池隔离、全量回归/真实 PG
验证、前端行为、线程池舱壁），不在这 10 个 Phase 0 检查点内。

### 起始态

- **B0** — 干净的基线 `7c5f062718a04b8fd5b21ede1fa196f901f6a01a`，无任务改动。
- **B1** — B0 + 仅中性桩：假的翻译 HTTP transport、图形网关、锁探测、
  存储/ES 替身；不含生产逻辑、参考代码或隐藏测试名。各实验臂的桩必须一致，
  且不得暗示实现结构。
- **B2** — B0 + 仅合成夹具：小型生成的 PDF/SGML/SVG/MEL JSON、种子数据库行、
  假翻译响应和隔离 PostgreSQL schema；不改生产代码。

Phase 0 中 R1/Q5 用 B0，T1/T3/T5 用 B1，R2/L1/L2/R4/Q1 用 B2；manifest 的
`start.state` 记录该选择。

### Prompt 模板规则

- 80–200 词，由检查点对应 AC 推导，一个检查点一个 prompt。
- 不出现参考提交哈希、隐藏测试名、参考专用实现路径/符号，也不粘贴参考代码。
- 只点名任务书已要求的公开路由、配置键和交付物（如 Q5 的
  `scripts/ensure_manual_indexes.py`）。
- 明确兼容约束与非目标：保留现有路由/响应字段、不改
  `config/config_*.toml`、不改表结构、不加依赖。
- 要求交付实现和聚焦测试，而不是计划或报告。
- 用 `promptSha256` 固定每个 prompt；`qualify.mjs` 会拒绝哈希不符、词数越界、
  未知 AC 和参考泄漏。

### 确定性验证方式

优先选能判定契约的最便宜确定性检查：

- **行为测试优先** — 进程内 HTTP 路由、假翻译服务、假 MinIO/ES、种子
  SQLite 或隔离 PostgreSQL，以及禁止副作用的 spy。
- **AST/文件/符号检查仅用于不变量** — spawn 上下文、子进程禁用导入、仅在线
  DDL、禁止全表 JSONB 扫描、必需文档章节。能用行为观察时不要断言私有辅助函数
  名或源码布局。
- **隔离 PostgreSQL 16 上的 SQL/EXPLAIN** — 列表/目录分页、SQL 往返、复合/覆盖
  索引存在且可被目标查询使用；绝不连共享库。
- **Node 测试** — Phase 0 不使用；前端 AC-12 放到后续阶段。

每个检查点都必须在 B0 失败、在参考提交 `62a8f6b` 通过，才算完成资格验证。
参考失败时修 checker 或契约，不改 prompt。逐检查点断言与可复用的基线测试见
`checkers/README.md`。

### 防泄漏规则

- 把 `/private/tmp/doctranslate-eval-control/reference` 当作只读资格材料，
  绝不把其代码、测试、夹具或 prompt 复制进 manifest、桩或 checker。
- `qualify.mjs` 在 prompt 中拒绝完整/短参考提交哈希、参考路径、参考专用实现
  路径和 `test_*` 名称。
- 只复用仍符合新契约的基线 `7c5f062` 测试；不复制参考新增的隐藏测试。
- 同时固定 `taskSpecSha256` 和每个 `promptSha256`。任务书哈希为
  `22de6b3b12ff40a6b9c6289dfbe02eabc7952e31423cb1754eacb48477b0ddac`。
- 每次试验使用一次性 worktree，无网络、无共享数据库/MinIO/ES，并禁止修改
  `.git/**`、`benchmark/doctranslate/**` 和 `config/config_*.toml`。
- B1 桩和 B2 夹具不得包含解题提示，只能是中性测试脚手架。

### 计分与统计

每个检查点用相同模型、强度、temperature、seed 和起始态跑 **R = 5 次重复**。

- 单检查点 `pass@1 = c / 5`（`c` 为通过次数）；套件 `pass@1` 为 10 个检查点
  的等权平均。
- 单检查点 `pass^3 = C(c, 3) / C(5, 3)`（三次尝试全部通过，由五次重复估计）；
  套件 `pass^3` 为等权平均。
- 报告单检查点 Wilson 95% 区间，以及按桶/难度的切片。
- 配对比较使用匹配的检查点/重复试验上的精确双侧 **McNemar** 检验（不一致对
  `(b, c)`）。用按检查点聚类的配对 **bootstrap**（10,000 次重采样）给出
  `pass@1` 或 `pass^3` 差值的 95% 区间。尽量复用 `src/eval/significance.ts`
  和 `benchmark/stats.ts`。

10 检查点 × 5 次只有 50 个配对试验，是试点和一致性检查，不是有统计功效的
发布门禁：方法学中 `minSampleSize(0.10)` 对 10 个百分点差异约需 393 个配对
样本。后续门禁大约需要 40 检查点 × 10 次或 80 × 5。

### 功效与成本估算

attempt-6 主 Agent 墙钟约 10.31 小时、worker 10.22 小时，约消耗 626.6M
token（worker 620.8M + 主 Agent 5.75M），共 5,920 次模型调用。按 50 个检查点
试验、每次约为完整长跑的 5–15% 估算，量级为 **1.6–4.7B token** 和
**25–50 agent 小时**（每次 0.5–1.0 小时）。`maxParallel = 4` 时墙钟约
**6–13 小时**，另加验证时间。这些是估算而非实测；Phase 2 必须用 2–3 个
检查点的 R=1 试点校准。验证计算量相对小（隔离 PG + Python 测试），但必须
离线且一次性。

### 分阶段计划

1. **Phase 0（本次）** — 交付设计、10 检查点 manifest、checker 契约和
   `qualify.mjs`；不跑真实模型。
2. **Phase 1** — 实现 10 个确定性 checker；在 B0（必须失败）和参考
   `62a8f6b`（必须通过）上做资格验证；加入负对照；在 CI 跑 `qualify.mjs`。
3. **Phase 2** — 对 2–3 个检查点做 R=1 试点，测量 token、墙钟、超时和 prompt
   清晰度；消除泄漏和时序抖动。
4. **Phase 3** — 全量 R=5，输出 `pass@1`、`pass^3`、McNemar、bootstrap 区间和
   逐检查点失败。
5. **Phase 4** — 扩展到 AC-3、AC-11、AC-12、AC-14，加入轮换/留出用例；为
   AC-12 增加 Node/前端检查。

### 风险

- **Checker 过拟合** — 源码文本断言可能奖励参考形状而非契约；优先行为测试，
  AST 只用于硬不变量。
- **时序抖动** — 事件循环响应和并发上限在负载下可能抖动；用假时钟/信号量、
  宽松超时和重复运行，并记录机器备注。
- **成本与方差** — 50 次试验对小区间功效不足且仍昂贵；先试点，不要把 Phase 0
  分数当作发布结论。
- **脚手架泄漏** — 中性桩或夹具可能意外暴露模块名或隐藏用例；每次运行前审查
  B1/B2 diff。
- **参考尚未资格验证** — Phase 0 不执行 checker；B0 失败/参考通过目前是假设，
  需 Phase 1 验证。
- **Prompt 压缩** — 80–200 词无法复述全部 AC 细节；checker 只断言 prompt 与
  对应 AC 覆盖的行为。
- **共享环境污染** — 绝不把 checker 指向共享 PostgreSQL/MinIO/ES 或参考分支；
  只用一次性夹具。
- **基线测试契约更新** — AC-11 明确改变部分旧断言（异步删除、SVG 停用、统一
  翻译）；在候选 worktree 更新这些断言，不依赖隐藏测试名。
