# 事故磁带

[English](incident-cassettes.md)

事故磁带是把一次有记录的失败剪成、可供回归门禁回放的文件。它原样携带那次 Run 记录的计划
步骤、该步骤产出的证据、证据指向的文件、这次事故在正确的树上应得的判定，以及它来源事故的
引用。门禁用自己的判定套件离线回放每条磁带，并把回放判定记入基线的 `cassette/<id>`；
任一方向的变化都会以 `behavior_changed` 失败，直到被审查为止。

引入它的取舍是 [`trade-offs.md`](../architecture/trade-offs.md) 2026-11-30 条目的第 7 项：
门禁增加路由套件与从真实事故剪出的磁带，每条磁带都携带它来源的事故。

## 放在哪里

- 仓库内磁带：`benchmark/gate/cassettes/*.json`，一文件一条，由 `npm run gate` 加载。
  只有内容已经在本仓库公开的才属于这里。
- 从真实 Run 剪下的磁带：默认 `~/.clone/cassettes/<id>.json`，与 Journal 相邻、仓库之外。
  在文档或日志里值得引用的只有它的摘要值。
- 构建器与回放：`src/eval/cassette.ts`。回放就是 `src/eval/regression-gate.ts` 里的判定
  套件，只是允许嵌套的工作区路径，因为磁带的 locator 正是那次 Run 产出的那些。

## 形状

```json
{
  "schemaVersion": 1,
  "id": "fa36a720-directory-paths-are-not-file-promises",
  "title": "定位 clone-ai 源码仓库与「工作目录」设置实现",
  "incident": {
    "runId": "fa36a720",
    "traceId": "fa36a720",
    "date": "2026-11-19",
    "logEntry": "\"/Users/user/.clone\" was promised but does not exist on disk; …"
  },
  "plan": { "steps": [ { "id": "…", "title": "…", "instructions": "…", "risk": "read_only", "acceptanceCriteria": [] } ] },
  "workspace": { "out/report.md": "done\n" },
  "evidence": [ { "stepId": "…", "kind": "observation", "summary": "…", "locator": "out/report.md" } ],
  "expectedVerdict": "pass",
  "labelSource": "agent",
  "note": "…",
  "digest": "对磁带（不含本字段）计算的 sha256"
}
```

- `incident` 必填。缺少 `runId`、`traceId`、date 与 `logEntry` 的文件会在回放任何东西之前被
  加载器拒绝：背后没有事故的判定只是夹具，而判定套件已经有了。只公开了 Run id 前缀时，
  前缀就是引用，note 里说明这一点。
- `expectedVerdict` 是事故在正确的树上应得的判定，而不是系统当天给出的判定。`fa36a720`
  被错误地判为失败，因此它的磁带期望 `pass`；`560e7a43` 因 Worker 中止而没有产出证据，
  因此它的磁带期望 `fail`。
- `labelSource` 说明谁写了 `expectedVerdict`。仓库内每条磁带都是 `agent`：所有者尚未标注
  任何东西，这个字段的存在是为了日后能把所有者标注与 Agent 的判断区分开。
- `digest` 在加载时校验。改过的磁带会被拒绝；请重新构建而不是编辑它。
- 工作区的键是干净的相对路径。绝对路径、`..` 片段或 Windows 分隔符都会被拒绝。

## 剪一条

```
npm run traces -- export
npm run traces -- cassette --run <runId> --expect pass|fail [--out <file>] [--workspace <dir>]
```

除非导出的轨迹带有所有者标注，否则 `--expect` 必填；两者都存在时必须一致，因为磁带不得与
唯一看过那次 Run 的人相矛盾。`--workspace` 指明读取证据 locator 的目录：根内的每条 locator
都会读进工作区映射并改写为相对该根的路径；根外的 locator 会被丢弃并报告，绝不改写成门禁
可能打开的路径。

内容卫生是构建器的一部分，而不是一道审查：

- 家目录变成 `~`——本机的，以及任何用户的 `/Users/<name>`、`/home/<name>`、`C:\Users\<name>`；
- 邮箱、电话号码与支付卡号被脱敏；
- 任何像密钥或令牌的东西都会拒绝整条磁带，退出码 1 并点名字段：
  `Refused: evidence[0].summary: matches the GitHub token pattern; a cassette never carries a credential.`

命令会在期望旁边打印回放判定。回放与期望不一致的磁带在当前树上就是红色的：那正是修复
通道需要的磁带，而且在任何人提出它之前就已经可见。

## 门禁打印什么

```
  routing   40 cases · agreement 100% · falseDirect 0 · falsePlan 0
  cassette   2 cases · agreement 100% · falsePass 0 · falseFail 0
  audit      5 records · 4 labeled · 4 fixture labels · fixture agreement 100% · …
```

路由套件用 `benchmark/gate/routing-cases.json` 回放 `routeTask`、`buildFallbackPlan` 与
`isReadOnlyRequest`。每个用例都带 `provenance: { kind, ref }`：`agent` 点名最早钉住该行为的
测试或取舍条目，`incident` 点名记录该次 Run 的条目，`owner` 会被加载器拒绝，因为所有者
尚未标注任何东西。`falseDirect` 统计需要 Worker 却被直接回答的请求；`falsePlan` 统计被
交给 Worker 的琐碎请求。

审计行是同一条诚实规则在标注上的应用。仓库内的 `audit-cases.jsonl` 是与规则一起写的，
因此它每条带标注的记录都写着 `labelSource: "fixture"`，这一行读作 *fixture agreement*。
用 `--audit` 传入的文件，只有当其中每个标注都携带 `labelSource: "owner"` 时，才配得上
*owner* 一词；否则门禁不带这个词地打印一致率，并附一行说明有多少标注没有来源。

## 仓库内的磁带

| id | 事故 | 内容来源 | 期望 |
| --- | --- | --- | --- |
| `fa36a720-directory-paths-are-not-file-promises` | Run `fa36a720`，2026-11-19 | 真实的 `plan.created` 步骤，已在 `test/regression/verifier-real-plan.test.ts` 中；`trade-offs.md` 里的失败摘要 | `pass` |
| `560e7a43-prose-path-is-not-a-required-input` | Run `560e7a43`、`5909c705`、`87c526d5`，2026-11-18 | `test/regression/native-missing-input.test.js` 里的步骤；`trade-offs.md` 里的失败文本 | `fail` |

## 已知缺口：家目录替换为 `~` 可能拆开带空格的路径

把 `/Users/user/Documents/Clone AI/.clone` 替换成 `~/Documents/Clone AI/.clone`，会重新制造
`fa36a720` 事故修掉的那个缺陷：`extractFileExpectations` 里的绝对路径模式以 `/` 开头，因此
带 `~` 的形式落到了裸模式手里，后者把 `AI/.clone` 读成承诺文件，验证器于是判错了一份正确的
报告。仓库内的磁带因此保留仓库已经公开的 `/Users/user` 占位符，钉住已修复的事故，而不是这个
尚未修复的。从真实轨迹剪下的磁带会应用 `~` 替换并打印回放判定，因此差异在被提出之前就可
见。修复属于 `src/core/verification.ts`，并按 AGENTS.md 第 4 条属于修复通道；复现只需一次调用：

```
extractFileExpectations({ …, instructions: "已知数据目录 ~/.clone，日志里出现项目运行目录 ~/Documents/Clone AI/.clone。" })
// [{"path":"AI/.clone","mustContain":[]}]
```
