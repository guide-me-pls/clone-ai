# 发布门禁

[English](release-gate.md) · **简体中文**

发布门禁是对已完成 coding run 的确定性检查。它不是分数，也不调用模型。只有以下条件全部
成立，发布主张才算就绪：

- 数据集 split 是 `holdout`，不是 `development`；
- 至少运行 20 道题；
- 每道题至少重复 3 次；
- 被测量的 commit 已知且工作树干净；
- Provider 是 `openai-compatible`，不是脚本化 smoke Provider；
- 每道题都已 qualified，且没有基础设施错误；
- pass@1 至少 95%；
- 存在基线，数据集名称/版本与重复次数一致，且没有任何逐题回退。
- 数据集携带 holdout 独立性证明：`datasetSha256` 等于被测数据集版本，不复用
  evaluation cohort，没有暴露给 candidate / rubric selection，并且在 selection
  cutoff 之前 sealed，或在 cutoff 之后保持 time-fresh。

## Holdout 证明

证明与数据集身份一起保存在 run 记录中：

```json
{
  "holdout": {
    "kind": "sealed",
    "source": "SWE-bench-Live/MultiLang@53ffb1204a2772b1715ebd04c73b1eb90fdcf070",
    "owner": "owner:local",
    "datasetSha256": "deb8fc96f476be2238d60eec6df9216f679be3a9368dd75b42dd0f4bfdf90dd8",
    "evaluationCohortSha256": "4b4cda897f12e64d747ed62da7e2d5fe46e1ca88b0cf05f886d6c785bd7e7155",
    "selectionCutoffMs": 1797922019771,
    "sealedAtMs": 1797918419771,
    "optimizerExposure": {
      "candidateSelection": "not_exposed",
      "rubricSelection": "not_exposed"
    }
  }
}
```

`kind: "sealed"` 时，`sealedAtMs` 必须严格小于 `selectionCutoffMs`；
`kind: "time_fresh"` 时，提供严格大于 `selectionCutoffMs` 的
`window.startMs`（不要求 `sealedAtMs`）。该证明沿用 Clowder AI F267 的
decision-proof 条件。缺少证明、复用 evaluation cohort、暴露给 candidate/rubric
selection、封存过晚或 time-fresh 窗口不成立，都会被门禁阻断。开发集 manifest 可以
省略 `holdout`；如果开发集携带证明，加载时直接拒绝。

`benchmark/coding/holdout/swe-bench-live-multilang-js-ts-20.json` 是从
`SWE-bench-Live/MultiLang` 冻结的 20 题 JS/TS 切片，带 sealed 证明。它是仓库级任务，
需要 SWE-bench-Live 适配层；见该目录 README。

## 运行

```sh
npm run bench:coding -- release \
  --baseline "$BASELINE" \
  --run "$RUN" \
  --report benchmark/results/coding/release-gate.json
```

退出码 `0` 表示就绪，`1` 表示被阻断，`2` 表示输入无法读取。报告是门禁结果，不是第二次
benchmark 运行。

## 它不能证明什么

门禁不能凭空创建独立 holdout、隐藏题目暴露、自行核验时间戳或来源声明，也不能替代人类
发布所有者。proof 字段是检查内部一致性的声明；请把选择记录与暴露历史保存在来源处。
它也不证明模型很好；它只证明这次被测量的运行满足发布契约。开发集运行、单题运行或脏树
结果都是探索性结果，不是发布。
