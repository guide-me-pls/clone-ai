# Sealed holdout 切片：SWE-bench-Live MultiLang（JS/TS）

`swe-bench-live-multilang-js-ts-20.json` 是一份冻结的 20 题外部 holdout 切片，供
coding 发布门禁使用。它**不是** Clone AI 的 `CodingDataset` manifest：这些题是
`SWE-bench-Live/MultiLang` 的仓库级 issue，各有自己的 Docker 镜像，不是自包含的
`fixture` / `reference` / `cases` 目录。

## 冻结了什么

- 来源：`SWE-bench-Live/MultiLang`，Hugging Face 修订
  `53ffb1204a2772b1715ebd04c73b1eb90fdcf070`，MIT 许可。
- 20 题：10 道 TypeScript + 10 道 JavaScript，每题来自不同仓库（20 个仓库互不相同）。
- 选择规则：`created_at >= 2025-07-01T00:00:00Z`，`FAIL_TO_PASS` 1–20 项，
  `PASS_TO_PASS` 不超过 4,000 项，`docker_image` 非空；按 `created_at` 降序、
  再按 `instance_id` 降序排序，每种语言取最新 10 题。
- `datasetSha256` 是选中行的 `[{ instance_id, rowSha256 }]`（按 `instance_id` 排序）
  的规范 JSON 的 SHA-256；`rowSha256` 是完整上游行的规范 JSON 的 SHA-256。
- `holdout` 是 Clowder 式 sealed 证明：`sealedAtMs` 严格早于
  `selectionCutoffMs`；`evaluationCohortSha256` 覆盖
  `evaluationCohortSources` 中列出的开发 coding manifests；两个 optimizer-exposure
  标志均为 `not_exposed`。

该切片同时是**外部锚**与本地封存记录：上游题目是公开的，不要声称它们是私有的。
不要用这些 instance id 或补丁来选择提示词、工具、rubric 或候选构建。

## 如何运行

当前的 `npm run bench:coding` 不能直接执行这份 manifest。请用 SWE-bench-Live harness
（<https://github.com/microsoft/SWE-bench-Live>）物化 20 题，让 Clone AI 为每题产出
补丁，并把每个 trial 的结果转换成 `coding-run` 记录：

- `dataset.name` = manifest 的 `name`
- `dataset.split` = `"holdout"`
- `dataset.version` = manifest 的 `datasetSha256`（同时是 proof 哈希）
- `dataset.holdout` = manifest 的 `holdout`
- `dataset.tasks` = 20 个 `instance_id`
- `protocol.repeat` ≥ 3，`git.dirty` 为 false，已知的已提交 `gitCommit`，真实
  `openai-compatible` provider
- 在**同一**数据集与重复次数上存在一份 baseline 运行

然后运行确定性门禁：

```sh
npm run bench:coding -- release \
  --baseline "$BASELINE" \
  --run "$RUN" \
  --report benchmark/results/coding/release-gate.json
```

门禁不会运行题目或拉取镜像。SWE-bench-Live 的镜像是 `x86_64`；在本 Apple Silicon
主机上需要 Docker 模拟或 Linux runner。一次发布运行至少是 20 题 × 3 repeats = 60
trials。

## 许可与署名

切片元数据与选择规则遵循本仓库 MIT 许可。上游数据集为 MIT；每个仓库的代码与测试补丁
仍受各自仓库许可约束。见 <https://huggingface.co/datasets/SWE-bench-Live/MultiLang>。
