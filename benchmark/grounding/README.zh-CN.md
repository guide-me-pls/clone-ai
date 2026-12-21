# Grounding 评测（OSWorld-G 切片）

[English](README.md) · **简体中文**

测视觉定位：给定截图与指令，agent 回复点击坐标 `[x, y]`。点落在标注框内算命中；
指标是 `hit@1`、95% Wilson 区间、`formatOkRate` 与重复一致性。

`manifest.json` 是 **OSWorld-G** 的 20 题开发切片（Apache-2.0，固定提交见
[NOTICE.md](NOTICE.md)）：20 张不同的真实桌面截图，覆盖横幅、工具栏、侧栏、复选框、
对话框控件与纯图标目标。标注框从上游的 `[x, y, width, height]` 转换为闭区间
`[x1, y1, x2, y2]` 像素坐标。原来的 5 个手绘 SVG 样例保留在 `manifest.pilot.json`，
用于快速 schema 冒烟测试，不计入 20 题成绩。

```bash
node benchmark/grounding/score.mjs --task OH23HT37NP-0 --point "1495,227"
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent claude --model <id> --effort high --repeat 2
node benchmark/grounding/run.mjs --manifest benchmark/grounding/manifest.pilot.json --task settings-gear --agent clone-ai --model <id>
```

`--agent clone-ai` 通过 Clone AI 的真实图片附件链（`run-task.ts --image`）发送截图；
`claude`、`codex` 与 `pi` 在中性临时目录工作，截图复制为 `screenshot.png`（不暴露仓库
manifest）。外部 Codex 使用只含 Magpie provider 的最小临时 `CODEX_HOME`，并剥离嵌套的
`CODEX_*` 会话/沙箱变量。Grounding 是单轮视觉判断：prompt 禁止 shell/文件系统工具，
Pi 显式禁用工具。报告记录 manifest 版本与来源、
首次命中 hit@1、尝试级通过率、Wilson 区间、格式解析率、分维度检查与 pass^k 一致性。

## 上游来源

- OSWorld-G（<https://github.com/xlang-ai/OSWorld-G>），Apache-2.0——20 题切片，
  署名与许可见 [NOTICE.md](NOTICE.md)。
- ScreenSpot / ScreenSpot-Pro、OSWorld-G 与 OSWorld——schema 继续兼容它们的标注，
  可供后续切片使用。
