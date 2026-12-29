# AGENTS.md — rules for changing Clone AI

These rules bind every agent — human or model — that optimizes this repository.
"Optimization" means a change intended to improve behavior: prompts, tools,
routing, memory, policy, verification, performance, or the harness around them.
A documentation-only or mechanical fix is not an optimization, but it still
follows the normal test and changelog rules.

## Standing product constraints

- **Beta status is the current product target.** Clone AI is in Beta: the local
  daemon, native desktop client, persistent memory, scheduling, workbench,
  model accounts, native worker, computer-use and evaluation suites are
  implemented product capabilities. Do not describe the product as an
  "initial runtime scaffold" or as production-ready; update positioning from
  implemented capabilities, not from old roadmap labels.
- **OS sandboxing is a non-goal.** Clone AI does not require, plan, or gate the
  product on an OS-level sandbox. Execution safety is enforced by tool
  capability boundaries, path gates, write scopes, risk classes, approvals and
  evidence verification. Do not add OS sandboxing as a roadmap blocker, review
  gap, or admission requirement. The isolated computer-use workspace is an
  integration capability, not a product-wide OS sandbox requirement.

## 长期产品约束

- **当前产品目标是 Beta。** Clone AI 处于 Beta：本地 daemon、原生桌面客户端、持久记忆、
  定时任务、工作台、模型账号、原生 Worker、电脑操作与评测套件都是已实现的产品能力。不要把
  产品描述成“初始 Runtime 骨架”或“生产可用”；文档定位应依据已实现能力，而不是旧路线标签。
- **OS 沙箱是非目标。** Clone AI 不要求、不规划、也不以 OS 级沙箱作为产品准入门槛。执行
  安全由工具能力边界、路径闸门、写 Scope、风险等级、审批与证据验证保证。不要把 OS 沙箱
  重新写成路线阻塞项、评审缺口或准入条件。电脑操作的独立工作区是集成能力，不是产品级的
  OS 沙箱要求。

## 1. Write the trade-off before the change

Before implementing an optimization, add an entry to
[`docs/architecture/trade-offs.md`](docs/architecture/trade-offs.md) (and its
[zh-CN](docs/architecture/trade-offs.zh-CN.md) pair) with:

- what is being decided, and the alternative(s) rejected;
- the evidence that justifies it (measurement, failing test, incident, or a
  clearly marked assumption);
- the condition under which a later reader should reverse it.

If you cannot state the reversal condition, the change is not understood well
enough to make.

**Why:** an optimization whose reason lives only in a chat or a commit message
becomes folklore; the next agent either preserves it blindly or deletes it
blindly.

## 2. Every optimization carries an eval

An optimization must ship with an eval that distinguishes before from after:

- deterministic judgment changes → a case in [`benchmark/gate/`](benchmark/gate/);
- provider or orchestration changes → a task in [`benchmark/`](benchmark/);
- contracts and wiring → a test in `test/`.

Record the command and the before/after result in the optimization log. If the
eval cannot be run (cost, environment), say so and mark the change "assumed" in
the trade-off entry; do not call it an improvement.

**Why:** without an eval, "optimization" is a hypothesis. The regression gate
already treats any behavior change as reviewable; this rule makes that
expectation explicit before the fact.

## 3. Record the execution chain and its pros and cons

For each optimization, add an entry to
[`docs/engineering/optimizations.md`](docs/engineering/optimizations.md) with:

- the goal and hypothesis;
- the trade-off entry it references;
- the change and the files or areas touched;
- the eval command and its before/after result;
- the execution chain: steps taken, workers or tools used, duration and cost,
  failures and retries;
- what worked, what did not, and what you would do differently;
- the reversal condition.

The log is the audit trail for the *work*, not just the code: a later reader
must be able to see why the chain was chosen and where it was weak.

**Why:** the journal and the run trace explain what the runtime did; they do not
explain what the optimization process did, what it cost, or which shortcuts it
took.

## 4. Bug fixes are produced by Clone AI and checked by the working agent

A bug in this agent is fixed through this agent's own repair lane, not by a
person or another agent hand-writing the fix:

1. export the failed trace with `npm run traces -- export`;
2. run the gated repair (`npm run repair`, or `scripts/nightly-rsi.mjs` for an
   existing scheduler) so the patch comes from the repair model;
3. the working agent — the one supervising the change — checks the result for
   **functional correctness only**: reproduce the original failure, run the new
   regression test, and exercise the affected feature. It does not rewrite the
   patch. If the repair lane fails, record that failure and stop.

Style, naming, and architecture are outside this review. The repair lane's own
safety gates — protected paths, test hashes, draft PR only — still apply; a draft
PR from this lane is the one intentional exception to "merge directly to main".

**Why:** the project is meant to improve itself. If a human writes the fix by
hand, the loop produces no evidence about whether the loop works.

## 5. Every benchmark run is written down

A score without its invocation cannot be reproduced or compared. Every benchmark
run records:

- the exact command, including flags;
- provider and model (and effort), or "no provider";
- task ids, dataset name and version, split, and seed;
- scoring parameters (`maxResults`, temperature, sample size, …);
- machine or runtime notes that could change the result;
- the result file path and the metrics;
- the before/after comparison when the run gates a change.

Put this in the `Benchmark run` block of the optimization log entry. A number
without that block is an anecdote, not evidence.

**Why:** the project's decisions are supposed to rest on measurements; a
measurement nobody can rerun is indistinguishable from a guess.

## 6. Successful optimizations get a result entry; negative ones do not

When an optimization's eval shows a real gain, add an entry to
[`docs/engineering/optimization-results.md`](docs/engineering/optimization-results.md)
(and its zh-CN pair) with the claim, the evidence (command, numbers, result file),
and links to the trade-off and the execution chain. Newest first.

A negative optimization — no measurable gain, a regression, or a revert — gets
**no result entry**. Its trade-off entry stays in
`docs/architecture/trade-offs.md` and its execution chain stays in
`docs/engineering/optimizations.md`; those two are where the reasons and the
history live. Do not delete them.

**Why:** the results file is the short list of things that are known to work,
kept free of experiments that did not. Mixing failed attempts into it makes a
reader treat an abandoned idea as a proven one.

## Checklist

- [ ] Trade-off entry written before implementation.
- [ ] Eval added or updated; before/after recorded.
- [ ] Optimization log entry completed after the change.
- [ ] Bug fix came from the repair lane and was functionally verified by the
  working agent.
- [ ] Every benchmark run records command, inputs, parameters, and result path.
- [ ] A successful optimization has a result entry in
  `docs/engineering/optimization-results.md`; a negative one does not.
- [ ] `npm test`, `npm run typecheck`, `npm run gate` pass.
- [ ] CHANGELOG updated (bilingual).

---

# AGENTS.md — 修改 Clone AI 的规则

这些规则约束每一个优化本仓库的 Agent——无论人还是模型。“优化”指意图改进行为的
变更：提示词、工具、路由、记忆、策略、验证、性能，或围绕它们的 harness。纯文档或
机械性修复不算优化，但仍遵循常规的测试与 CHANGELOG 规则。

## 1. 变更之前先写取舍

实现优化之前，在 [`docs/architecture/trade-offs.md`](docs/architecture/trade-offs.md)
（及其[中文版](docs/architecture/trade-offs.zh-CN.md)）追加一条，写明：

- 决定了什么，以及被否决的备选方案；
- 支撑它的证据（实测、失败测试、事故，或明确标注的假设）；
- 后来者在什么条件下应当推翻它。

如果写不出推翻条件，说明这个变更还没有被理解到可以动手的程度。

**为什么：** 只存在于聊天或提交信息里的理由会变成口口相传的传说；下一个 Agent
要么盲目保留，要么盲目删除。

## 2. 每个优化都必须有 eval

优化必须附带一个能区分“变更前”与“变更后”的 eval：

- 确定性的判断规则变化 → [`benchmark/gate/`](benchmark/gate/) 中的一个用例；
- Provider 或编排变化 → [`benchmark/`](benchmark/) 中的一个任务；
- 契约与接线 → `test/` 中的一个测试。

在优化日志里记录命令与前后结果。如果 eval 无法运行（成本、环境），如实说明，并在
取舍条目里标为“假设”——不要称它为改进。

**为什么：** 没有 eval 的“优化”只是假设。回归门禁已经把任何行为变化视为需要审查；
这条规则把那项预期提前到动手之前。

## 3. 记录执行链路及其优劣

每个优化都在 [`docs/engineering/optimizations.md`](docs/engineering/optimizations.md)
追加一条，写明：

- 目标与假设；
- 引用的取舍条目；
- 变更内容与涉及的目录或文件；
- eval 命令及其前后结果；
- 执行链路：走过的步骤、使用的 Worker 或工具、耗时与成本、失败与重试；
- 哪些做得好、哪些不好、下次会怎么做；
- 推翻条件。

这份日志是**工作本身**的审计轨迹，而不只是代码的：后来者必须能看到链路为何这样选、
薄弱点在哪里。

**为什么：** Journal 与运行轨迹解释运行时做了什么，却解释不了优化过程做了什么、
花了多少、走了哪些捷径。

## 4. Bug 由 Clone AI 自己修，由工作的 Agent 检查

这个 Agent 的 bug 通过它自己的修复通道来修，而不是由人或另一个 Agent 手写补丁：

1. 用 `npm run traces -- export` 导出失败轨迹；
2. 运行带闸门的修复（`npm run repair`；已有调度主机也可继续用
   `scripts/nightly-rsi.mjs`），让补丁由修复模型产出；
3. 工作的 Agent——监督本次变更的那一个——只做**功能正确性检查**：复现原失败、运行新的
   回归测试、走一遍受影响的 feature。它不重写补丁；修复通道失败时，记录失败并停止。

风格、命名与架构不在这次检查范围内。修复通道自带的安全闸门——受保护路径、测试哈希、
只出草稿 PR——仍然生效；该通道产出的草稿 PR 是"直接合 main"唯一的有意例外。

**为什么：** 这个项目要能改进自己。人若手写补丁，回路就产不出任何关于"回路是否有效"的
证据。

## 5. 每次 benchmark 都要写清怎么跑的

没有调用方式的分数无法复现、也无法比较。每次 benchmark 运行都要记录：

- 完整命令（含参数）；
- Provider 与模型（及强度），或"无 Provider"；
- 任务 id、数据集名称与版本、切分、种子；
- 影响分数的参数（`maxResults`、temperature、样本量等）；
- 可能改变结果的机器或运行时备注；
- 结果文件路径与指标；
- 作为变更门禁时，还要记录前后对比。

写进优化日志条目的 `Benchmark run` 块。没有这个块的数字只是轶事，不是证据。

**为什么：** 项目的决定应当建立在测量之上；没人能重跑的测量与猜测无法区分。

## 6. 成功的优化写成果条目，负优化不写

当某个优化的 eval 显示出真实收益时，在
[`docs/engineering/optimization-results.md`](docs/engineering/optimization-results.md)
（及其中文版）追加一条，写明主张、证据（命令、数字、结果文件），以及取舍条目与执行链路的
链接。新的在前。

**负优化**——没有可测收益、出现回退，或被撤销的——**不写成果条目**。它的取舍条目留在
`docs/architecture/trade-offs.md`，执行链路留在 `docs/engineering/optimizations.md`；
理由与历史都在那两处。不要删除它们。

**为什么：** 成果文件是"已知有效"的短名单，不掺杂未成功的实验。把失败尝试混进去，会让
读者把一个已被放弃的想法当成已验证的结论。

## 检查清单

- [ ] 实现之前已写取舍条目。
- [ ] 已新增或更新 eval，并记录前后结果。
- [ ] 变更完成后已补全优化日志。
- [ ] Bug 修复由修复通道产出，并由工作的 Agent 做功能验证。
- [ ] 每次 benchmark 都记录了命令、输入、参数与结果路径。
- [ ] 成功的优化在 `docs/engineering/optimization-results.md` 里有成果条目；负优化没有。
- [ ] `npm test`、`npm run typecheck`、`npm run gate` 通过。
- [ ] CHANGELOG 已更新（双语）。
