# Grounding 评测（ScreenSpot 风格）

[English](README.md) · **简体中文**

测视觉定位：给定截图与指令，agent 回复点击坐标 `[x, y]`。点落在标注框内算命中；
指标是 `hit@1` 与到框边缘的距离。

当前切片是**合成样例**（手写 SVG 屏幕，5 题），但沿用 ScreenSpot / OSWorld-G 的
schema（`image`、`instruction`、`bbox`、`size`），官方 ScreenSpot JSON 可直接转换进
`manifest.json`。

```bash
node benchmark/grounding/score.mjs --task settings-gear --point "350,40"
node benchmark/grounding/run.mjs --agent claude --model <id> [--task settings-gear]
```

## 可导入的来源

- ScreenSpot / ScreenSpot-Pro（GUI grounding）
- OSWorld-G（OSWorld 的 grounding 切分）
- OSWorld（完整桌面任务 + 每题 Python 评测脚本）

原始数据集的署名与许可归各仓库；本目录只放转换后的切片。
