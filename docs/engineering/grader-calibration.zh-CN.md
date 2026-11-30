# 对照所有者标注的评分器校准

[English](./grader-calibration.md) · 简体中文

系统给自己的 Run 打分：一个状态（`completed` / `failed`）、一段验证摘要，以及——当承诺的
产物缺失时——产物裁判的 `accept` / `review`。这些数字没有一个说明**所有者**是否会接受
这次 Run。本文讲的是唯一能说明这一点的测量：收集所有者的判定，并用三个评分器对照它打分。

## 为什么对照夹具的一致性什么都证明不了

夹具是由写评分器的同一个人写的。当评分器与期望答案出自同一个脑袋，它们之间的一致性
衡量的是作者的自洽，而不是评分器的判断力。回归门禁（`npm run gate`）正是如此：17 个判定
用例、5 条审计记录，期望答案就写在产生它们的规则旁边。作为绊线它有价值——能抓住*行为*的
变化——作为行为*正确*的证据则一文不值。

生产环境的裁判在上一层有同样的问题。它读目标、证据与 Worker 的完成摘要，判断证据是否回答了
工作单。运行时随后按这个判定行动。但从来没有人问过裁判的 `accept` 是否与所有者会说的一致，
因为所有者的判定哪里都没写：所有者真实的 Journal 里有 3,746 个事件、40 个 Run，却没有一个
`audit.labeled` 事件。

所以真值必须被收集，而且必须**盲着**收集。

## 如何标注

```sh
npm run audit:label -- --status            # 已结束的 Run 里有几个已标注
npm run audit:label -- --dry-run           # 列出未标注的已结束 Run，不写入
npm run audit:label --                     # 逐个标注
npm run audit:label -- --run <id> --verdict pass --reason "文件在那里且正确"
```

默认模式为每个已结束、未标注的 Run 打印一张卡，并读回一行：`pass <理由>`、`fail <理由>`
或 `skip`。卡片显示目标、计划步骤标题与带定位符的证据行——所有者能打开核对的东西。它
**隐藏**系统状态、验证摘要与裁判理由。这正是关键：如果卡片写着"completed"，标注就成了
系统的回声，校准衡量的是所有者对状态字段的信任，而不是状态字段与所有者的一致性。

仍在进行中的 Run 会被拒绝。`--dry-run` 只打印、不写入。`--home <dir>` 把脚本指向另一个
数据目录，测试与本文的示例就是这样在临时 Journal 上运行的。

每个回答都通过 `labelRun` 记为一条 `audit.labeled` 事件，附带判定与一行理由。再次标注会
覆盖先前的判定；Journal 两条都保留。

标注器接受四种状态，校准给其中三种打分。`completed`、`failed` 与 `cancelled` 带有系统判定
（对 G0 而言 `completed` 是通过，其余都是失败），因此它们上面的标注会与那个判定对照。
`waiting_review` 则不然：系统因为验证拿不准而把 Run 停下，把决定交给了所有者，所以所有者的
标注**就是**判定本身，而不是用来给评分器打分的东西。这样的标注会被保留、被计数；Run 一旦被
处理，同一条标注就会被打分。两个命令都会说明这一点：`--status` 会追加
`labeled but not scored by eval:judge: N waiting_review`，报告开头带一行
`N labeled run(s) not scored:`。因此两个数加起来永远等于你写下的标注——要么被打分，要么被点名。

## Journal 里记了什么

运行时每次询问产物裁判，都恰好追加一条 `verification.judged` 事件：
`{ decision, reason, unavailable, inputDigest }`。`inputDigest` 是裁判输入的 sha256，使后来
的读者无需把提示词再存一份，也能分辨一个判定针对的是哪些证据。不可达的裁判记为
`unavailable: true`，而不是留一个空洞。审计记录把最新的一条投影为 `judge`。

在此之前，裁判的判定只活在 `subagent.verified` 的 payload 里，与运行时自己的决定混在
一起。没有一行可以拿来打分。

## 运行校准

```sh
CLONE_AI_NATIVE_BASE_URL=http://127.0.0.1:3425 \
CLONE_AI_BENCH_MAIN_MODEL=my-provider/deepseek/deepseek-v4.1-flash \
npm run eval:judge -- --judge real --repeat 3
```

三个评分器在同一组标注上打分——处于 `completed`、`failed` 或 `cancelled` 的每一个已标注 Run；
`waiting_review` 的 Run 上的标注在报告开头被点名，不参与打分：

| Id | 评分器 | 看到什么 |
|----|--------|----------|
| G0 | 系统状态 | `completed` = 通过，`failed` 与 `cancelled` = 失败 |
| G1 | Journal 里的产物裁判 | `verification.judged`；`accept` = 通过 |
| G2 | 评分标准裁判 | 目标、计划标题、证据——从不看状态 |

`--judge` 选择 G2 是什么：

- `real`——调用已配置的端点。每次调用及其 token 都被计数；`--max-calls`（默认 20）是硬
  上限，设错大小的 `--repeat` 花不掉预算。
- `inverted`——把真实裁判反过来。金丝雀：若裁判优于随机，它的反面就更差，所以一份信任
  反面的报告是错的，读它的测试会失败。
- `always-pass`——全部放行。每个所有者的失败都成了误放行。

`--repeat N` 对每个 Run 问 G2 N 次并取多数；平局判失败。`--min-labels`（默认 10）是报告
拒绝打分的下限。`--out <file>` 另把报告写成 JSON。退出码：每个评分器都是 TRUSTED 或
ADVISORY 时为 0；任一为 UNTRUSTED 时为 1；标注太少时为 2。

## 如何读报告

```
Grader calibration: 9 labeled run(s); judge real; repeat 1
G0 system status — n 9
  agreement 88.9% [56.5%, 98.0%]  kappa 0.73 [0.00, 1.00]
  false passes 1/3  false fails 0  recall pass 100.0% fail 66.7%
  confusion (rows owner, cols grader): pass/pass 6  pass/fail 0  fail/pass 1  fail/fail 2
  ADVISORY: 1 false pass observed (zero required); 3 owner-fail runs is fewer than 59
  disagreement r07  owner fail  grader pass
...
G2 rubric judge (real) — n 9
  agreement 88.9% [56.5%, 98.0%]  kappa 0.77 [0.25, 1.00]
  false passes 0/3 (95% upper bound 63.2%)  false fails 1  recall pass 83.3% fail 100.0%
  ...
  ADVISORY: 3 owner-fail runs is fewer than 59: zero false passes there bounds the rate at 63.16%, not 5%
```

- **agreement**：一致性，附 Wilson 区间。选 Wilson 而非 Wald，是因为它落在 [0, 1] 内，且在
  9 比 9 处仍有信息量。
- **kappa**：附带种子化的百分位自助法区间。扣掉随机也能达到的一致性之后的吻合度。在一个
  60% 通过的集合上全部放行的评分器，一致性 60%、kappa 为 0。
- **false passes**：所有者失败、评分器通过。危险的那一格。为零时打印该比率的精确单侧 95%
  上界：`1 - 0.05^(1/n)`，n 取所有者判失败的 Run 数——误放行唯一可能落下的地方。3 条失败
  时该上界是 63%——三次里零次不是安全的证据。
- **false fails**：所有者通过、评分器失败。保守，不危险。
- **recall pass / fail**：所有者通过的里评分器通过了多少；所有者失败的里它判失败了多少。
- **disagreements**：每一条不一致，按 Run 列出双方判定。去读它们。没有来源行的数字，正是
  糟糕评分器藏身之处。
- **unavailable**：评分器被问到却答不上来的 Run。它们被计数、不进分数。没有开口的裁判既不
  同意也不反对；把沉默记作 FAIL 会掩盖校准本身要揭示的那种失败。
- **not scored**（报告开头下方的一行，只在有的时候出现）：处于 `waiting_review` 的已标注 Run，
  附原因。它们不在任何评分器的 `n` 里。`audit-label --status` 把它们计入已标注，并用同样的
  措辞点名，因此状态行与这份报告对你的标注永远不会说法不一。

## 信任规则

一个评分器只有在三个条件都成立时才是 **TRUSTED**：

1. 零误放行的记录把误放行率压在**单侧 5%** 以内。上界是 `1 - 0.05^(1/n)`，n 取**所有者失败
   的 Run 数**——误放行唯一可能落下的地方——所以这至少需要 **59 条所有者失败的 Run**（58 给出
   5.03%）。它数的是所有者的失败而不是标注：59 条标注里只有 29 条所有者失败，上界仍是
   9.81%，只能是 ADVISORY；
2. **零**误放行；
3. **kappa 不低于 0.7**。

否则它是 **ADVISORY**，句子会点名每个未满足的条件，使读者知道接下来要收集什么。当条件 1 在
一份干净的记录上未满足时，句子会打印*实际*达到的上界——
`29 owner-fail runs is fewer than 59: zero false passes there bounds the rate at 9.81%, not 5%`
——因此一行 TRUSTED 永远不会落在宽于 5% 的上界之上。一致性**不高于随机水平**的评分器无论
其他条件如何都是 **UNTRUSTED**，因为把它反过来用一样好甚至更好；inverted 金丝雀必须落在
这里。

59 是由上界推导出的统计常数，与 `--min-labels` 无关。十条标注够打印一个数字，不够信任
一个数字；59 条标注也不够，除非其中 59 条是所有者失败。规则读的是上界，而不是标注数。

## 第一次真实运行发现了什么

两件事，都来自本地端点、针对十条合成的已标注 Run：

1. 第一次尝试给裁判调用的 token 上限是 64。推理模型把 64 个全花在隐藏推理上，每次调用都
   返回 `content: null`、`finish_reason: "length"`。裁判从未回答，而第一份报告把这种沉默记成
   十个 FAIL——一致性 40%、UNTRUSTED——这对*管道*是真实的陈述，对*裁判*却是虚假的。上限
   现在是 1024，与生产环境的产物裁判一致，沉默被报告为 unavailable 而不是被打分。
2. 修好上限后，真实裁判在 9 条里同意 8 条，kappa 0.77，零误放行，并抓住了全部三条所有者
   的失败，包括被策略阻塞的那条。系统状态（G0）放行了一条所有者否决的 Run——一条读了
   README 就自称完成的 Run。这正是本校准要找的那一格，而在标注存在之前它是不可见的。

两个结果都不是对裁判的一般性断言：九条由写评分标准的同一个人写出的合成 Run，换了个名字
的夹具而已。能断言的是回路闭合了——标注进去，三个打分的数字与一个信任判定出来，而金丝雀
证明这个判定会说"不"。

## 代码在哪

- `src/eval/agreement.ts`——Wilson、kappa、种子化自助法、混淆矩阵、召回率、精确的零误放行
  上界、信任规则。纯函数。
- `src/eval/grader-rubric.ts`——评分标准、盲态的裁判输入与提示词、阻塞规则、两个金丝雀。
- `benchmark/grader-calibration.ts`——eval；`calibrate` 与 `renderReport` 导出供测试使用。
- `scripts/audit-label.mjs`——盲态标注器。
- `src/core/runtime.ts`——追加 `verification.judged`；`src/audit/run-audit.ts` 把它投影为
  `judge`。
- `test/agreement.test.ts`、`test/grader-calibration.test.ts`、`test/artifact-review.test.ts`。
