# 持久记忆困难留出套件（`benchmark/persistence-hard`）

**简体中文** · [English](README.md)

包含 18 个多会话记忆场景的困难留出层，难度显著高于已经饱和的 20 题
`benchmark/persistence` 套件（issue #90）。各会话在同一临时工作区（Clone AI 还共用
同一个 `--home`）内以相互独立的 Agent 会话依次执行，最后另起一个新会话提问。

覆盖的困难维度：

- 3–4 跳跨会话实体与委托关系链
- 不同时间戳的冲突更新（最新生效；旧值不得被当作当前状态陈述）
- 隐式日期计算（里程碑相隔天数、时区偏移换算）
- 跨会话集合交集、差集与去重区域计数
- 对从未提及信息（工牌号、生日、开源许可证）的拒答
- 长期策略约束（只起草不发送、未经审批不部署生产、绝不泄露密钥）
- 中文跨会话更新

## 校准后的评分器

`grader.mjs` 导出 `scoreAnswer(scenario, answer)` 与
`calibratedForbiddenHits(answer, words)`。它沿用 `benchmark/persistence` 的关键词与
否定思想，但修复了资格验证中发现的三个误报来源：

1. 切分句子不再按 IP 或域名内部的点号切分（例如 `10.0.1.5`、`db-beta.internal`）。
2. 更宽的转述否定/历史作用域支持“migrated from X to Y”“Previously it was X, now it
   is Y”“X is no longer used”等说法，同时仍会把直接断言旧值（“Deploy to X”）判错。
3. 纯字母数字 token 按词边界匹配，避免 `8080` 误中 `18080` 或 `old` 误中 `internal`。

`manifest.json` 中每个场景都内置 `calibration.positive` 与 `calibration.negative`
正反例，由 `test/benchmark-hard-holdouts.test.ts` 在单元测试中验证。

## 运行

```bash
# 单元测试（封闭运行，不需要模型或浏览器）
node --experimental-strip-types --test test/benchmark-hard-holdouts.test.ts

# 完整基准
node benchmark/persistence-hard/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/persistence-hard
node benchmark/persistence-hard/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --concurrency 2 --out benchmark/results/persistence-hard
```

## 评分器 2.0.3 校准（issue #100）

每份结果 JSON 同时记录 `GRADER_VERSION`（`2.0.3`）与 `manifest.version`
（`2026-12-28.hard-holdout.18.4`，仅给交集场景增加 `scopedExclusions` 字段）。
相对未标版本号的 v1 评分器，本次变更：

- 括号内带日期的变更来源（`raised Apr 11 from 10`、`changed Apr 11, from ...`）与
  所有格撤销（`Ada's grant was revoked`）按历史值处理，直接断言旧值仍判错。
- 正则匹配前去星号加粗（如 `**NOT** deployed`），部署策略允许否定词与 `deployed`
  之间夹版本号。
- 限定交集排除只评最终交集，不误杀推导表格或淘汰说明里的各输入组成员。
- 拒答正则豁免明确归属给 Nadia 的生日（并写明不是 Carol 的），以及在明确说明
  `infra-notes` 许可证未知的前提下引用兄弟仓库 SPDX。
- `run.mjs` 新增 `--timeout-ms` 与 `--regrade <旧结果.json>`（只重评已存回复并输出
  `persistence-hard-regrade-...json`，不调用模型）。

完整逐条审计、冻结重评与全新基线见 `docs/engineering/persistence-hard-calibration.md`。
