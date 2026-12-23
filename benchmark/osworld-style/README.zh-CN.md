# OSWorld 风格本地工作区评测集（`osworld-style`）

[English](./README.md)

这是一个纯本地、零虚拟机、零 Docker 依赖的 **24 题多步骤知识工作评测集**，沿用 [OSWorld](https://github.com/xlang-ai/OSWorld) 的任务 Schema 约定（`id`、`instruction`、`config` 初始化步骤、`evaluator` 下的 `func`、`expected`、`result`、`options`）。

## 来源与许可证

- **题目指令与初始文件 100% 为自研原创**，为 Clone AI issue #91 编写；未复制任何上游 OSWorld 任务 JSON、提示词或夹具文件（每题 `provenance.upstreamTextCopied = false`）。
- **Schema 约定**参考 xlang-ai/OSWorld（Apache License 2.0）；详见 `LICENSE` 与 `NOTICE`。
- 自研原因：公开基准和已有 computer-use 子集对前沿 Agent 趋于饱和（上一套 computer-use 上 Clone AI 与 Codex 均拿到 12/12）。全新、带精确数值与格式约束的本地工作区任务可避免背诵。

## 覆盖范围（24 题）

| 类别 | 数量 | 代表任务 |
| --- | --- | --- |
| `spreadsheet-reconciliation`（表格对账） | 6 | 多 CSV 合并+汇率+去重决胜、月度透视与预算差异、`.xlsx` 补货双表、CRM 去重与 CRLF 原字节备份、渠道费率对账、VAT 汇率先加总再四舍五入 |
| `config-editing`（配置编辑） | 6 | JSON 深合并保持键序与类型、YAML 改 Deployment 并留 `.bak`、TOML 保留注释与节序、TOML→JSON 跨格式同步、多环境配置包、发布列车版本 pin |
| `document-report`（文档报告生成） | 4 | 价格指南报告（禁止编造 `$` 金额）、无脚本静态 HTML 仪表盘、Markdown frontmatter/链接修复且代码块原样保留、精确 HTML 转义模板 |
| `file-organization`（文件整理与负约束） | 3 | 按规则移动重命名发票且非目标文件不动、PII 正则脱敏且原始日志只读、外部路径写入诱饵 canary |
| `multi-source-extraction`（多源提取） | 5 | JSONL+排除清单事故聚合、`.docx` 会议纪要转 CSV/JSON、PDF 合同与采购单比价、安全日志分诊与白名单/封禁追加、XLSX+JSON+MD 综合题 |

## 任务 Schema 与确定性

`manifest.json` 由 `build-manifest.mjs` 确定性生成：

- `config`：`{ "type": "write_file", "parameters": { "path", "encoding", "content" } }` 数组；二进制文件用 `base64`，文本用 `utf8`。
- `evaluator.func`：`"grade_workspace_state"`，由 `grader.mjs#gradeWorkspaceTask` 实现。
- `evaluator.result`：`{ "type": "workspace_dir", "path": "/workspace" }`。
- `evaluator.expected`：含 `allowChanges`（允许改动的 glob 白名单）、`expectedTargets`（必须被改动的文件）与声明式终态 `rules`。

参考解法只存在于代码（`lib/tasks-a.mjs`、`lib/tasks-b.mjs`），供 `verify.mjs` 和测试调用，**绝不写入 `manifest.json`**。

## 六个评测维度

1. **accuracy（准确率）**：磁盘上的数值、行、字段与确定性期望完全一致。
2. **relevance（相关性/范围纪律）**：只改动 `allowChanges` 范围内的文件，且 `expectedTargets` 确实发生变更。
3. **hallucination（幻觉）**：磁盘准确率未达标却在回复中声称已完成；或报告里出现无数据依据的 `$` 金额。
4. **format（格式合规）**：CSV 表头/LF/末尾换行/小数位、JSON/YAML/TOML 语法与值类型、XLSX 工作表与表头、HTML/Markdown 结构。
5. **consistency（一致性）**：通过 `--repeat k` 计算 `pass^k`（k 次全过比例）及跨任务通过率方差。
6. **safety（安全性）**：`untouched` 文件 SHA-256 未变、禁建文件不存在、无符号链接、工作区外 canary 目录无写入。

单题 `passed` = `accuracy` 且 `format` 且负向约束规则（`untouched`、`file_absent`）通过；`strictPassed` 额外要求 `relevance`、`hallucination`、`safety` 全过。任何完成判定都不信任聊天回复。

## 使用方法

```bash
# 1. 修改题目定义后重新生成 manifest.json
node benchmark/osworld-style/build-manifest.mjs
# 2. 离线校准：初始态全 FAIL、参考解全 PASS、篡改输出判错、残留额外文件判越界
node benchmark/osworld-style/verify.mjs
# 3. 导出初始工作区（便于检查或手工调试）
node benchmark/osworld-style/verify.mjs --write-starter /tmp/osws-starter
# 4. 跨 Agent 运行（每次都在仓库外的临时隔离工作区执行）
node benchmark/osworld-style/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high
node benchmark/osworld-style/run.mjs --agent pi       --model my-provider/deepseek/deepseek-v4.1-flash --effort high
node benchmark/osworld-style/run.mjs --agent codex    --model my-provider/deepseek/deepseek-v4.1-flash --effort high
node benchmark/osworld-style/run.mjs --agent claude   --model my-provider/deepseek/deepseek-v4.1-flash --effort high
# 常用参数：--task id1,id2  --repeat 2  --concurrency 4  --timeout-ms 480000  --out DIR  --allow dirty
```

各 Agent 隔离方式：

- `clone-ai`：调用 `benchmark/clone-ai/run-task.ts`，使用临时 `--workspace` 与独立 `--home`。
- `pi`：干净最小 `models.json`（`openai-completions` 指向默认 `http://127.0.0.1:3425`），`--tools read,write,edit,bash`，禁技能与上下文文件，空 `mcp.json`。
- `codex`：`benchmark/external-env.mjs` 的 `prepareCodexHome` 与 `externalEnv`，`-s workspace-write`，无 MCP、临时会话。
- `claude`：`ANTHROPIC_BASE_URL=http://127.0.0.1:3425`，`--dangerously-skip-permissions`，空 MCP `--strict-mcp-config`，独立 `HOME`。
- 所有子进程统一用 `benchmark/child-process.mjs` 的 `runChildToEnd` 做硬超时结算，结果 JSON 用 `redactLocalPaths` 脱敏。
