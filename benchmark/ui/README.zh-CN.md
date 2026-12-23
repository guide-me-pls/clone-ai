# UI 评测

[English](README.md) · **简体中文**

20 道浏览器检查的 UI 题，覆盖响应式布局、无障碍与键盘交互、表单校验、有状态组件、
持久化、数据可视化、计时状态与安全 Markdown 渲染。每题都有起始 fixture、参考实现与
检查脚本。检查通过 `check.mjs` 在无头 Chrome 中运行，不引入 npm 依赖。

```bash
node benchmark/ui/verify.mjs
node benchmark/ui/run.mjs --agent clone-ai --model <id> --effort high --repeat 2
node benchmark/ui/run.mjs --agent claude --model <id> --task tabs-panel --out .clone-ai/benchmark/ui
```

`verify.mjs` 不需要模型即可校准套件：每个参考实现必须通过桌面与移动检查，每个起始
fixture 必须失败。运行器记录逐项检查维度、Wilson 区间、pass^k 一致性与任务级通过率。

## Holdout 划分

`holdout/manifest.json` 包含 14 道从未用于调整提示、检查或 fixture 的题，需与 20 题
开发集分开报告；一道题一旦影响了改动，就移入开发集，并在补充新题前不得再作为
holdout 证据。

```bash
node benchmark/ui/verify.mjs --manifest benchmark/ui/holdout/manifest.json
node benchmark/ui/run.mjs --agent clone-ai --model <id> --effort high --manifest benchmark/ui/holdout/manifest.json --out /tmp/ui-holdout
```

依赖：Node 26 与 `/Applications/Google Chrome.app` 下的 Chrome（或 `CHROME_PATH`）。
题目禁止外部库与网络资源。
