# Grounding 评测（OSWorld-G 切片）

[English](README.md) · **简体中文**

测视觉定位：给定截图与指令，agent 回复点击坐标 `[x, y]`。点落在标注框内算命中；
指标是 `hit@1`、95% Wilson 区间、`formatOkRate` 与重复一致性。

`manifest.json` 是 **OSWorld-G** 的 20 题开发切片（Apache-2.0，固定提交见
[NOTICE.md](NOTICE.md)）：20 张不同的真实桌面截图，覆盖横幅、工具栏、侧栏、复选框、
对话框控件与纯图标目标。标注框从上游的 `[x, y, width, height]` 转换为闭区间
`[x1, y1, x2, y2]` 像素坐标。原来的 5 个手绘 SVG 样例保留在 `manifest.pilot.json`，
用于快速 schema 冒烟测试，不计入 20 题成绩。

`manifest.hard.json` 是同一固定提交下互不重叠的 20 题 hard tier：每张未使用截图取一个
目标，最小边 6–16 px、面积约 80–305 px²（面积中位数 146.06 px²，开发集为 836.35 px²）。
覆盖文本光标位置、滑块端点、表格单元格角点、极小关闭按钮、复选框与密集工具栏。使用
`--manifest benchmark/grounding/manifest.hard.json` 运行。

`manifest.brutal.json` 是第三个互不重叠的 20 题 tier，从 60 张人工审核过、此前未使用的
截图中选出。它保留上游指令和标注框，拒绝 1–3 px 标注噪声，目标集中在语义边界：精确文本
插入、滚动触发条、面板收合箭头、滑块与拖拽手柄、密集表格行列标题、嵌套菜单与外观相似的
控件。`brutal-selection.json` 记录审核过的指令集合，`build-brutal.mjs` 可从固定上游标注
文件确定性重建 manifest。Clone AI 初始 repeat=2 基线为 **14/20 hit@1（70%）**、
**29/40 尝试（72.5%）**，说明该 tier 有真实提升空间。

```bash
node benchmark/grounding/score.mjs --task OH23HT37NP-0 --point "1495,227"
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools --manifest benchmark/grounding/manifest.hard.json
node benchmark/grounding/run.mjs --agent clone-ai --model <id> --effort high --image-tools --manifest benchmark/grounding/manifest.brutal.json
node benchmark/grounding/run.mjs --agent claude --model <id> --effort high --repeat 2
node benchmark/grounding/run.mjs --manifest benchmark/grounding/manifest.pilot.json --task settings-gear --agent clone-ai --model <id>
```

`--agent clone-ai` 通过 Clone AI 的真实图片附件链（`run-task.ts --image`）发送截图；
`claude`、`codex` 与 `pi` 在中性临时目录工作，截图复制为 `screenshot.png`（不暴露仓库
manifest）。外部 Codex 使用只含 Magpie provider 的最小临时 `CODEX_HOME`，并剥离嵌套的
`CODEX_*` 会话/沙箱变量。Grounding 是单轮视觉判断：prompt 禁止 shell/文件系统工具，
Pi 显式禁用工具。不传 `--image-tools` 时，Clone AI 会带 `--no-image-tools` 运行，确保
原始单轮基线不会获得 `view_image`。

`--image-tools` 是可选的 Clone AI harness 模式。模型可以对本回合内存附件调用只读
`view_image`：工具会裁剪并扩展极小或过窄的区域，保留每边最小 64 px 的显式裁剪，把 PNG
长边最多放大到 1024 px，返回显示坐标到原图坐标的精确映射，并在三次裁剪后不再向模型提供
该工具。Provider 链路上只有最新一张裁剪图保留为图片片段，旧裁剪只保留映射文字。报告记录
`imageTools`、hit@1、
尝试级通过率、Wilson 区间、格式解析率、`toolCallRate`、`averageToolCalls`、
`toolErrors`、`averageDurationMs`、`p50DurationMs`、分维度检查与 pass^k 一致性。

对于显式表格单元格请求（`I27` 或“第 9 列、第 27 行”），Clone AI 还可使用
`table_cell_point`：把 PNG 字节通过 stdin 交给本机 Tesseract，从 TSV 读取行号与列头
词框，对缺失列头做拟合并返回单元格右下角。OCR 是可选的：二进制或标签不可用时工具返回明确
错误，模型回退到 `view_image`。不会创建临时图片、路径或网络请求。Finder 启动的应用
可能不继承 Homebrew 的 PATH，因此工具会检查常见 macOS 安装位置，并接受权威覆盖项
`CLONE_AI_TESSERACT_BIN=/absolute/path/to/tesseract`。

对于整行/整列选择、“某列中值为 X”的行定位或具名列标题，`table_label_point` 合并
Tesseract 布局与稀疏两种识别结果，把标签映射到已印出的行列手柄并返回坐标。显式非单元格
标签请求会在模型前执行 OCR 预检。任一确定性工具成功后，后续点工具会被拒绝；纯坐标请求
直接由该坐标生成答案。报告还暴露 `timeoutCount` 与 `timeoutRate`；即使子进程不发出
`close`，硬超时也会结算。

对于显式指定左/右侧面板或工具菜单边缘收合箭头的指令，`vertical_handle_point` 用纯
Node 检测亮箭头间隙两侧的成对中灰段，并在模型前预检该侧唯一手柄。标题栏折叠、拖动边框
和歧义手柄都会回退到 `view_image`。

## 上游来源

- OSWorld-G（<https://github.com/xlang-ai/OSWorld-G>），Apache-2.0——20 题开发切片、
  hard 与 brutal tier，署名与许可见 [NOTICE.md](NOTICE.md)。
- ScreenSpot / ScreenSpot-Pro、OSWorld-G 与 OSWorld——schema 继续兼容它们的标注，
  可供后续切片使用。
