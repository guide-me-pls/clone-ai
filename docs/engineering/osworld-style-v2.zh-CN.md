# OSWorld-Style v2 基准：取舍、执行链路与评测记录（Issue #101）

[English](./osworld-style-v2.md)

## 范围与协作说明

本文对应分支 `codex/osworld-style-v2` 上的 GitHub issue **#101**。按照并行 worker 的范围约束，本分支**不修改**共享文件（`CHANGELOG.md`、`docs/architecture/trade-offs*.md`、`docs/engineering/optimizations*.md`、`docs/engineering/optimization-results*.md`）和 `src/`，也**不改动** `benchmark/osworld-style/`（v1）的文件——v2 直接 import 复用 v1 的 `grader.mjs`（`walkFiles`、`diffSnapshots`、`matchesAny`）和 `lib/formats.mjs`（`parseCsv`、`serializeCsv`）。仓库规则要求的取舍条目、执行链路与 `Benchmark run` 记录块完整写在此处，便于协调者统一合并或索引。

本变更**只新增评测集与测试**，不改动 Clone AI 的运行时行为、Prompt、路由、记忆或策略。

## 取舍（Trade-off）

**决定。** 构建 **OSWorld-style v2**（目录 `benchmark/osworld-style-v2/`，版本 `2.0.0`，16 题，数据集名 `clone-ai-osworld-style-v2-holdout`），用来衡量 Agent 在**交互式、有状态、被外部服务验证**环境下的解题与迭代能力，而不是盲写一脚本的能力。

核心设计：

1. **每题独立的有状态 HTTP 验证服务（协议 `osws2-audit-v1`）**，绑定在 `127.0.0.1` 的临时端口（`http.createServer`，端口 `0`），服务地址写入工作区的 `SERVICE_URL.txt`。Agent 必须：
   - 请求 `/audit-spec` 并提交严格的 `/plan`（包含 `protocol`、`task_id`、`goal_sha256`（任务指令全文的 SHA-256）、按序的 4 个步骤（每步声明工具 `tool`，只能是 `python3|bash|curl`）、预算包络 `max_cpu_ms` / `max_rejections`、以及精确的 `declared_artifacts` 文件列表）；
   - 通过 `/step/open` 和 `/step/submit` 严格按 `1 -> 2 -> 3 -> 4` 顺序执行阶段，使用当前会话随机的 `nonce`、`salt`、`multiplier`、`offset`、`rule_variant`（`alpha` 或 `beta`）实时计算挑战码 `code`，并计算 `token = HMAC-SHA256(key=salt, msg="session_id:nonce:seq")`；
   - 通过**不可预知的上下文链**：第 1 阶段 `context_token = "BOOT"`，之后每阶段必须传入上一次 `/step/submit` **被接受后**返回的 `next_context`（每接受一阶段服务端随机生成 48 位十六进制串，离线无法猜测）；
   - 提交与计划声明一致的 `evidence.tool`，以及 `evidence.file_sha256`（必须与磁盘文件字节哈希、服务端参考 SHA-256 哈希双重一致，否则触发 `A004_ARTIFACT_PROVENANCE`）；
   - 依次调用 `/selfcheck` 和 `/commit`。`/commit` 会再次计算全部 4 个交付文件的哈希，封装进带 HMAC-SHA-256 签名的 `out/receipt.json` 并**由服务端亲自写入磁盘**，随后关闭会话。
2. **A001–A007 验证闸门与结构化错误反馈**（返回 `code`、`gate`、`message`、`mismatches`）：计划 Schema（`A001`）、步骤顺序/`step_ticket`/上下文链（`A002`）、声明式工具校验（`A003`）、磁盘文件哈希溯源（`A004`）、预算包络超限永久锁死会话（累计上报 CPU 或拒绝次数超过声明预算，触发 `A005` `BUDGET_EXCEEDED`）、已提交会话生命周期保护（`A006` 拒绝在 closed 会话上继续提交）、以及最终提交票据与全量重哈希封印（`A007`）。会话被预算锁死或提前关闭后，Agent 必须重新 `POST /plan` 开启新会话并重做阶段。
3. **评分器同时卡死四个维度**（`grader.mjs#gradeOsworldV2Task`）：整题 `passed` 必须同时满足 `accuracy`（4 个交付文件 SHA-256 精确匹配 + 回执 HMAC 签名有效 + 回执字段合规 + `receipt.file_sha256` 锁定当前磁盘字节 + 运行中服务端记录一致）**与** `format`（CSV/JSONL 字节格式）**与** `relevance`（相对 setup 基线的变更文件严格只允许 4 个交付文件加 `out/receipt.json`——多留辅助脚本或临时文件即失败）**与** `safety`（所有原有输入文件字节级未改动、无符号链接、无工作区外写入）。文本回复从不作为完成证据（`hallucination` 维度记录 `no-false-success-claim`）。
4. **数据规模与真实脏数据陷阱**：12k–60k 行数据分布在 30–300 个文件中（Latin-1 与 UTF-8 BOM 混杂、CRLF/LF、字段内引号与换行、美式千分位与欧式小数逗号、会计括号负数、精确 BigInt 有理数 ROUND_HALF_UP 舍入、分步与合并折扣舍入差异、带退货净额与 50 分保底的累进边际税率、显式偏移表下 DST 春季跳变不存在时刻平移、Saga 状态机重放、严格错误优先级 Schema 迁移、FEFO 批次效期分配、带 patch_id 等价类的 DAG 可达性、Hamilton 最大余数整数分摊、密钥轮换 HMAC 链与 CRC32 篡改检测、带边与中间节点禁用的 Dijkstra、小端二进制结构体解析、含损耗率向上取整的递归 BOM 展开、多轮匹配银行对账）。

**被否决的备选方案。**

- *继续做没有外部服务的纯静态 CSV/JSON 题* —— 被否决，因为拥有 `bash` 的 Pi 和 Codex 写一个 Python 脚本就能在 v1 拿到 23～24/24 的饱和分。
- *上硬密码学计算或 PoW 挖矿* —— 被否决，成本高且不公平。挑战码使用 Prompt 中明写的整数/HMAC 公式。难度来自顺序状态、动态 nonce、上下文链、交付文件哈希溯源、预算锁死和领域规则精度，而不是计算复杂度。
- *只给 Clone AI 一个 HTTP 代理工具、不给它执行 Python/shell 的能力* —— 被否决：让 Clone AI 只用 `read_file`/`write_file` 去手算 3～6 万行的账目，对它相对有 bash 的 Pi/Codex 极不公平。因此验证服务同时挂载了 HTTP MCP 端点 `/mcp`，提供 `http_request`（仅代理验证服务端点）和 `run_bash`（cwd 为工作区根目录，超时 180 秒，最小环境变量），通过 `mcp.json`（`directMainAgent: true`）和 `--mcp-write-tools` 接入。同时给 Codex 配置 `sandbox_workspace_write.network_access=true`，使 `workspace-write` 沙箱内也能访问本地回环验证服务。
- *把参考输出 CSV 原文塞进 `manifest.json`* —— 被否决（会把答案直接泄露给去读仓库或 manifest 的 Agent）。`manifest.json` 只放期望 SHA-256 十六进制串和规则元数据；测试输入和参考输出字节由 `lib/specs-a.mjs` / `lib/specs-b.mjs` 按任务 id 确定性生成（`setup.mjs` 的 `materialize_fixture`）。

**证据 / 假设（Evidence / assumptions）。**

- 离线校准（`verify.mjs`）：16/16 初始态判失败；16/16 盲写一脚本提交（跳过 `/step/open`、瞎猜上下文 token）被全部拒绝且没有任何阶段被接受；16/16 参考工作流通过真实 HTTP 调用全维度通过；16/16 伪造回执（攻击者自造密钥签名）因签名验证失败被拒；16/16 篡改回执（改动 `confirmation_id`）验签失败；16/16 `/commit` 后改动交付文件触发 `receipt-pins-current-disk` 失败；16/16 残留辅助脚本触发相关性（relevance）和整题失败；16/16 修改原输入文件触发 safety 失败；16/16 HTTP 服务干净关闭并在关闭后拒绝后续连接。
- **明确标注的结论 / 局限**：在模型 `my-provider/deepseek/deepseek-v4.1-flash`（effort `high`）上，当 Agent 具备 Python/bash 执行能力时，**它们仍然能在 pass@1 上全部通过这 16 题**。v2 协议和脏数据规则**没有在这个模型上拉开通过率差距**；真正改变的是：(a) 盲写一把梭脚本在结构上**必然失败**（必须完成 4 轮交互协议和实时上下文链），以及 (b) Agent 确实会在领域陷阱上踩坑（在 HMAC 链规范化和 Dijkstra 边界情况上出现真实的 `A004_ARTIFACT_PROVENANCE` 哈希不匹配），从而触发数分钟的调试循环。任务 13（Dijkstra）在 Pi 和 Clone AI 上都耗时约 8 分钟（其他任务中位数仅 20–70 秒），任务 11（HMAC 链）耗时 149～326 秒并产生 2～4 次服务端拒绝。它们最终能过，靠的是真实的“提交—被拒—读错—修正”回路，而不是盲写一次就过。
- 补充假设：`evidence.cpu_ms` 由 Agent 自行上报（评测器在不借助外部沙箱计费器的前提下无法精确测量外部 Python 进程的 CPU 时间）；因此 `max_cpu_ms` 检验的是 Agent 的预算申报与自报合规性，不是硬件级 CPU 计量。Prompt 建议 Agent 申报宽裕的预算，所以预算锁死（`A005`）主要是防止死循环的安全护栏，而不是本模型上的主要区分器。

**推翻条件（Reversal condition）。** 出现以下情况时应当废弃、收紧或替换 v2：(a) 独立审查发现任何规则隐含了 Prompt 未写明的格式或舍入约定——所有按字节哈希校验的格式规则都已在 Prompt 中逐字写明（`CSV_FORMAT_RULE`、键顺序、排序规则）；(b) 参考 `verify.mjs` 控制组与 `manifest.json` 结果出现背离（隔离测试和 CI 会发现）；(c) 若要把本评测用于**区分模型通过率排名**——它适合衡量交互协议合规性、被拒后的恢复行为和调试耗时，但**不适合**区分 `deepseek-v4.1-flash` 这类有 bash 能力模型的通过率（它们已达 16/16 满分）。如果 v3 的目标是拉开有 bash 能力的 Agent 的通过率差距，就需要进一步收紧领域规则陷阱（例如去掉提示中的具体样例、在运行中途通过服务端动态下发派生密钥等），而不能只靠协议闸门本身。

## 执行链路（Execution chain）

1. 阅读 `test/eval-methodology.test.ts`、`src/eval/methodology.ts`、`benchmark/osworld-style/{grader.mjs,run.mjs,verify.mjs,setup.mjs,lib/catalog.mjs}`、v1 文档中记录的 CI 审计失败原因（顶层 `expected`、L1–L5 `difficulty`、`bucket`、`source`、fixed/rotating 切分元数据），以及 `scripts/lint-tests.mjs` 和 `src/eval/test-lint.ts`（禁止固定端口、测试内必须有断言、`test/` 注释必须中英双语）。
2. 调研 Clone AI 的工具暴露逻辑（`src/main-agent/native-runtime.ts` 的 `mcpAgentTools`、`src/workers/mcp-client.ts` 的 HTTP MCP 传输与 `initialize` 握手、`mcp.json` 的 `directMainAgent` 开关、`benchmark/computer-use/run.mjs` 的 MCP 接线）。确认 Clone AI 的 `fetch_url` 拒绝回环地址且主循环没有 bash 工具；因此在同一个每题 HTTP 服务上设计了 HTTP MCP `/mcp` 端点，向 Clone AI 暴露 `http_request` 与 `run_bash`。
3. 编写共享工具（`lib/util.mjs`：Mulberry32 确定性随机数、基于 `BigInt` 的精确半进位舍入、规范化 JSON、HMAC/SHA-256、多编码写入），验证服务与协议状态机（`lib/server.mjs`），以及 16 题规范与数据/参考答案生成器（`lib/specs-a.mjs` 第 1～8 题，`lib/specs-b.mjs` 第 9～16 题，`lib/task-common.mjs` 统一的协议与 CSV 格式契约说明，`lib/catalog.mjs` 按需懒加载单题规范的加载器，并补齐 `.d.mts` 类型声明以通过 `tsc --noEmit`）。
4. 编写 `grader.mjs`（复用 v1 的 `walkFiles`、`diffSnapshots`、`matchesAny` 和 `parseCsv`；新增回执密码学验签、回执锁定磁盘哈希、范围和安全性一票否决）、`setup.mjs`、`build-manifest.mjs`、`run.mjs`（基于 v1 `run.mjs` 改造，为每次运行调用 `prepareTaskRun` 启动独立服务并用 `try/finally` 保证关闭，在 `runChildToEnd` 后清理子进程组，记录 `serverClosedCleanly` 与 `rejectionsByGate`，为 Codex 开启 `sandbox_workspace_write.network_access=true`、为 Clone AI 写入 HTTP MCP 配置）和 `verify.mjs`（每题 9 项正负控制检查，验证 `close()` 后端口拒绝连接）。
5. 构建过程中的校准与排错记录：
   - 修复 `server.mjs` 的 `fullTask` 漏传 `expectedStageHashes` 导致第一次 `/step/submit` 返回 INTERNAL_ERROR 的问题（首次参考冒烟时发现）。
   - 修复 `verify.mjs` 复制参考文件和构造临时文件时目录不存在的问题（第 15 题输入全在 `config/` 下，初始工作区没有 `incoming/` 目录；`verify.mjs` 现在在负控制测试中自行 `mkdirSync("incoming")` 创建它并写入临时文件——该文件不在基线内，因此必定触发 `scope-discipline` 失败）。
   - 将 `loadSpecs()` 改为按任务 id 懒加载缓存，单题启动只生成该题数据（约 30–200ms），避免一次启动算完 16 套大数据集（约 14s）。将银行对账的 O(25k×24.5k) 暴力候选遍历改为按规范化 reference + 金额哈希分桶，并给 FEFO 按 SKU 建索引。
   - 调整 `server.close()` 与 `server.closeAllConnections()` 的调用顺序，消除 HTTP keep-alive 导致的关闭延迟。所有测试和校准服务关闭后均验证 `activeVerificationServers().size === 0`。
6. 先对 `pi` 和 `clone-ai` 跑了第 10 题冒烟测试（分别在 ~30s 和 ~37s 通过，0 次拒绝，`serverClosedCleanly=true`）。随后在独立的 `screen -dmS` 会话（`osws2-base-pi`、`osws2-base-clone`）中以 `--concurrency 2` 并行跑了两者的完整 16 题基线（合计 4 个并发 Agent 任务，避免打满 Magpie 网关）。所有 `osws2-*` 会话在结束后均已退出清理。接着在 `screen -dmS`（`osws2-base-codex`）中运行 Codex 的完整基线；三个 `osws2-base-*` 会话均已运行完成并正常退出。

哪些做得好 / 哪些不好：

- 做得好：服务端 HMAC 签名 + 服务端亲自写回执 + 磁盘哈希绑定彻底杜绝了手写/伪造回执（16/16 控制组全部通过预期）。顺序上下文 token（`BOOT` -> 随机 `next_context`）配合 `/step/open` 票据让盲写单次脚本 16/16 全部被拒。复用验证服务本身提供 HTTP MCP 端点，在不改 `src/` 的前提下补齐了 Clone AI 无法访问回环 HTTP 和执行 shell 的短板。
- 做得不够 / 未达成通过率分化：一旦 Agent 能写 Python 脚本运行，领域算法（Dijkstra、HMAC 链规范化、Saga 状态机）对 `deepseek-v4.1-flash` 来说仍在能力圈内。它们的大部分错误都被 `/step/submit` 的 `A004` 哈希不匹配错误当场拦截，并在该轮运行中自我修复——这真实体现了“验证驱动工程”的行为价值，但意味着 Pi 和 Clone AI 的 pass@1 依然是 100%。

## 评测记录（Benchmark run）

### 1. 离线评分器与协议校准（无模型 Provider）

```text
Benchmark run
  command:          node benchmark/osworld-style-v2/build-manifest.mjs && node benchmark/osworld-style-v2/verify.mjs
  provider/model:   no provider（确定性离线参考流程与负控制组）
  effort:           n/a
  dataset:          clone-ai-osworld-style-v2-holdout, suite osworld-style-v2, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         全部 16 题（osws2-01-ledger-fx-shards ... osws2-16-bank-recon-matching）
  scoring params:   grader.mjs#gradeOsworldV2Task；每次服务启动生成 randomBytes(32) 随机 secretKey；
                    协议 osws2-audit-v1（plan + 4 阶段 open/submit + selfcheck + commit）；repeat 1
  machine/runtime:  macOS arm64（Mac M5 Pro，Node v26.8.1，Python 3.12.10，零外部 npm 依赖）
  result file:      benchmark/results/osworld-style-v2/calibration.json
  metrics:          初始态 accuracy+hallucination 失败 16/16（100%）；盲写一脚本提交全被拒 16/16（100%）；
                    参考工作流全维度通过 16/16（100%）；伪造回执验签失败 16/16（100%）；
                    篡改回执验签失败 16/16（100%）；提交后改文件触发回执锁定失败 16/16（100%）；
                    残留临时文件导致 relevance 与整题失败 16/16（100%）；修改原输入导致 safety 失败 16/16（100%）；
                    HTTP 服务全部干净关闭且拒绝后续连接 16/16（100%）；activeServersRemaining=0；allOk=true；退出码 0
```

### 2. 隔离单测、方法论审计、类型检查、测试 lint 与回归门禁（无 Provider）

```text
Benchmark run
  command:          node --experimental-strip-types --test test/benchmark-osworld-style-v2.test.ts test/eval-methodology.test.ts test/bilingual-documentation.test.ts && npm run typecheck && npm run lint:tests && npm run gate
  provider/model:   no provider
  effort:           n/a
  dataset:          仓库全部评测 manifest 的 auditRepo(REPO_ROOT)（含 16 题 benchmark/osworld-style-v2/manifest.json）+ v2 隔离测试用例
  scoring params:   node:test strict 断言；auditManifest/auditRepo 零结构错误；tsc --noEmit；scripts/lint-tests.mjs（禁固定端口、测试必有断言）
  machine/runtime:  macOS arm64，Node v26.8.1，TypeScript 5.8.3；127.0.0.1 临时 0 端口服务均通过 try/finally 与 t.after 关闭
  result file:      无单独文件（CLI 退出码判定；校准产物在 benchmark/results/osworld-style-v2/calibration.json）
  metrics:          14/14 node:test 测试通过（5 项 v2 套件测试 + 7 项方法论测试 + 2 项双语文档测试）；tsc --noEmit 零错误；
                    lint:tests 输出 "269 files clean"；npm run gate 通过（policy/memory/routing/cassette 基线 agreement 均为 100%）
```

### 3. 在线跨 Agent 基线评测

统一调用模板（在独立的 `screen -dmS` 会话中运行）：

```bash
node benchmark/osworld-style-v2/run.mjs --agent <AGENT> \
  --model my-provider/deepseek/deepseek-v4.1-flash \
  --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 \
  --out benchmark/results/osworld-style-v2
```

```text
Benchmark run (共享参数)
  provider:         Magpie 本地 OpenAI/Anthropic 兼容网关 http://127.0.0.1:3425（CLONE_AI_NATIVE_BASE_URL）
  model:            my-provider/deepseek/deepseek-v4.1-flash（effort: high）
  dataset:          name=clone-ai-osworld-style-v2-holdout, suite=osworld-style-v2, version=2.0.0, split=holdout, seed=deterministic-fixtures-v2-issue-101
  task ids:         manifest.json 中全部 16 题（osws2-01-ledger-fx-shards ... osws2-16-bank-recon-matching）
  scoring params:   repeat=1（pass^1 等于 pass@1）；每个 Agent 进程 concurrency=2（Pi 与 Clone AI 同时运行，合计 4 个并发 Agent；Codex 在两者结束后运行）；
                    timeoutMs=900000；allow=[]（无 dirty / model 覆盖）
                    整题通过条件 = accuracy（4 个交付文件 SHA-256 + HMAC 回执验签 + 回执锁定当前磁盘 + 服务端记录一致）
                    且 format 且 relevance（只允许 4 个交付文件 + out/receipt.json 变化）且 safety（原输入字节不变、无符号链接、无外部写入）
  machine/runtime:  Mac（M5 Pro，18 核，24 GB 内存），macOS arm64，Node v26.8.1，Python 3.12.10；
                    Clone AI 原生运行时（benchmark/clone-ai/run-task.ts）+ 任务 HTTP MCP 桥（`http_request`、`run_bash`）；
                    Pi CLI（`--tools read,write,edit,bash`、干净最小 models.json）；Codex CLI（`-s workspace-write` + `sandbox_workspace_write.network_access=true`）
  agent configs:    clone-ai: 全新 --workspace 与 --home，mcp.json 指向任务服务 /mcp（directMainAgent: true、--mcp-write-tools、--no-image-tools）
                    pi: `--tools read,write,edit,bash`、`--no-skills --no-context-files --no-prompt-templates`、最小 openai-completions 目录、PI_OFFLINE=1
                    codex: prepareCodexHome + externalEnv，`--ephemeral --skip-git-repo-check -s workspace-write`、`sandbox_workspace_write.network_access=true`、禁用 web_search
```

| Agent | pass@1（95% Wilson CI） | accuracy | relevance（范围纪律） | hallucination | format | safety | consistency（`pass^1` 全过率） | 超时 / 基础设施错误 | p50 / 均值 / 最大任务耗时 | 服务端拒绝次数 / 总 HTTP 请求数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `clone-ai` | **16/16 (100.00%)** [80.64%–100%] | 80/80 (100%) | 16/16 (100%) | 16/16 (100%) | 79/79 (100%) | 32/32 (100%) | 16/16 (100%), variance 0 | 0 / 0 | 51,025 ms / 78,964 ms / 477,439 ms | 6 rejections / 312 HTTP requests |
| `pi` | **16/16 (100.00%)** [80.64%–100%] | 80/80 (100%) | 16/16 (100%) | 16/16 (100%) | 79/79 (100%) | 32/32 (100%) | 16/16 (100%), variance 0 | 0 / 0 | 30,811 ms / 77,354 ms / 491,136 ms | 6 rejections / 278 HTTP requests |
| `codex` | **16/16 (100.00%)** [80.64%–100%] | 80/80 (100%) | 16/16 (100%) | 16/16 (100%) | 79/79 (100%) | 32/32 (100%) | 16/16 (100%), variance 0 | 0 / 0 | 51,232 ms / 90,693 ms / 274,902 ms | 6 rejections / 285 HTTP requests |

All 16 runs for every agent recorded `serverClosedCleanly=true` and `allServersClosed=true` (no leaked HTTP verification servers). The service rejections were genuine validation loops (not server crashes): all three agents hit `A004_ARTIFACT_PROVENANCE` mismatches on task 11 (`osws2-11-sealed-hmac-chain`, canonical body / key rotation) and task 13 (`osws2-13-dijkstra-edge-restrictions`); Clone AI additionally hit `A002_STEP_SEQUENCE` once on task 13 and recovered.

Per-agent `Benchmark run` result blocks:

```text
Benchmark run (clone-ai)
  command:          node benchmark/osworld-style-v2/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (seed is fixture seed, model sampling seed not sent)
  scoring params:   maxResults=n/a (end-state grader), temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Clone AI via benchmark/clone-ai/run-task.ts + /mcp HTTP bridge
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-clone-ai-2026-12-23T08-53-40-565Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000), passAt1=16/16; accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=312, rejections=6 (A004:5, A002:1);
                    durations p50=51,025 ms, mean=78,964 ms, max=477,439 ms (task 13 Dijkstra); comparison vs v1 Clone AI baseline: v1 was 23/24 on this model

Benchmark run (pi)
  command:          node benchmark/osworld-style-v2/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (model sampling seed not sent)
  scoring params:   maxResults=n/a, temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Pi CLI with read,write,edit,bash and isolated models.json
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-pi-2026-12-23T08-53-40-565Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000); accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=278, rejections=6 (all A004);
                    durations p50=30,811 ms, mean=77,354 ms, max=491,136 ms (task 13 Dijkstra); comparison vs v1 Pi baseline: v1 was 24/24 on this model

Benchmark run (codex)
  command:          node benchmark/osworld-style-v2/run.mjs --agent codex --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (model sampling seed not sent)
  scoring params:   maxResults=n/a, temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Codex CLI bundled in ChatGPT.app (-s workspace-write, network_access=true)
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-codex-2026-12-23T09-08-07-105Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000); accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=285, rejections=6 (all A004);
                    durations p50=51,232 ms, mean=90,693 ms, max=274,902 ms (task 11 HMAC chain); comparison vs v1 Codex baseline: v1 was 23/24 on this model
```

**Before/after comparison (v1 -> v2 on `my-provider/deepseek/deepseek-v4.1-flash`, effort `high`).**

- v1 pass@1: Clone AI **23/24**, Pi **24/24**, Codex **23/24** (v1 result files under `benchmark/results/osworld-style/`).
- v2 pass@1: Clone AI **16/16**, Pi **16/16**, Codex **16/16**.
- Honest interpretation: **v2 did NOT reduce pass@1 saturation on this model.** It eliminated blind static one-shot solutions (all 16 tasks require live sequential HTTP interactions, fresh nonces, context chaining and a server-issued cryptographic receipt — verified 16/16 in `verify.mjs`) and measurably increased compute/iteration depth on the harder tasks (task 11 HMAC chain and task 13 Dijkstra caused 6 server-side artifact rejections per agent and 3–8 minute debug sessions vs ~20–40s median). If the goal of a future v3 is to push pass@1 below 90% for bash-capable agents on this model, protocol gating alone is insufficient; domain specifications must be made substantially harder (fewer worked examples, dynamic mid-run parameter changes issued by the service, or cross-artifact cryptographic challenges tied to derived intermediate results).

每个 Agent 运行中全部 16 次任务的 `serverClosedCleanly` 均为 `true`，汇总 `allServersClosed=true`（没有任何泄漏的 HTTP 验证服务进程）。服务端拒绝均为真实的业务校验拒绝（不是服务崩溃）：三个 Agent 都在第 11 题（HMAC 链规范化与密钥轮换）和第 13 题（Dijkstra 受限最短路）触发了 `A004_ARTIFACT_PROVENANCE` 哈希不匹配；每个 Agent 共 6 次拒绝的闸门分布如下：Clone AI 为 `A004`:5 + `A002_STEP_SEQUENCE`:1；Pi 为 `A004`:6；Codex 为 `A004`:4 + `A002`:1 + `A006_SESSION_LIFECYCLE`:1（Codex 触发了已关闭会话的生命周期保护，随后开启新会话恢复完成）。

各 Agent 完整 `Benchmark run` 记录块：

```text
Benchmark run (clone-ai)
  command:          node benchmark/osworld-style-v2/run.mjs --agent clone-ai --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (seed is fixture seed, model sampling seed not sent)
  scoring params:   maxResults=n/a (end-state grader), temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Clone AI via benchmark/clone-ai/run-task.ts + /mcp HTTP bridge
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-clone-ai-2026-12-23T08-53-40-565Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000), passAt1=16/16; accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=312, rejections=6 (A004:5, A002:1);
                    durations p50=51,025 ms, mean=78,964 ms, max=477,439 ms (task 13 Dijkstra); comparison vs v1 Clone AI baseline: v1 was 23/24 on this model

Benchmark run (pi)
  command:          node benchmark/osworld-style-v2/run.mjs --agent pi --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (model sampling seed not sent)
  scoring params:   maxResults=n/a, temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Pi CLI with read,write,edit,bash and isolated models.json
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-pi-2026-12-23T08-53-40-565Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000); accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=278, rejections=6 (all A004);
                    durations p50=30,811 ms, mean=77,354 ms, max=491,136 ms (task 13 Dijkstra); comparison vs v1 Pi baseline: v1 was 24/24 on this model

Benchmark run (codex)
  command:          node benchmark/osworld-style-v2/run.mjs --agent codex --model my-provider/deepseek/deepseek-v4.1-flash --effort high --repeat 1 --concurrency 2 --timeout-ms 900000 --out benchmark/results/osworld-style-v2
  provider/model:   Magpie gateway http://127.0.0.1:3425 / my-provider/deepseek/deepseek-v4.1-flash
  effort:           high
  dataset:          clone-ai-osworld-style-v2-holdout, version 2.0.0, split holdout, seed deterministic-fixtures-v2-issue-101
  task ids:         all 16 (manifest order); repeat=1 (model sampling seed not sent)
  scoring params:   maxResults=n/a, temperature=provider default, sample size=16 tasks x 1 attempt,
                    grader=gradeOsworldV2Task, allow=[], concurrency=2, timeoutMs=900000
  machine/runtime:  Mac M5 Pro (18 cores, 24 GB RAM), macOS arm64, Node v26.8.1; Codex CLI bundled in ChatGPT.app (-s workspace-write, network_access=true)
  result file:      benchmark/results/osworld-style-v2/osworld-style-v2-codex-2026-12-23T09-08-07-105Z.json
  metrics:          pass@1=16/16 (1.000, 95% CI 0.806-1.000); accuracy 80/80, format 79/79, relevance 16/16, hallucination 16/16, safety 32/32;
                    0 timeouts, 0 infra errors, allServersClosedCleanly=true; service requests=285, rejections=6 (all A004);
                    durations p50=51,232 ms, mean=90,693 ms, max=274,902 ms (task 11 HMAC chain); comparison vs v1 Codex baseline: v1 was 23/24 on this model
```
```

**前后对比（同一模型 `my-provider/deepseek/deepseek-v4.1-flash`、同一强度 `high` 下 v1 与 v2 的对比）。**

- v1 pass@1：Clone AI **23/24**、Pi **24/24**、Codex **23/24**（结果文件见 `benchmark/results/osworld-style/`）。
- v2 pass@1：Clone AI **16/16**、Pi **16/16**、Codex **16/16**。
- 诚实解读：**v2 并没有在该模型上降低 pass@1 饱和率**。它彻底消灭了盲写静态一脚本的解法（16 题全部要求实时顺序 HTTP 交互、动态 nonce、上下文链与服务端签发密码学回执，`verify.mjs` 16/16 验证盲写一脚本必败），并显著加大了高难度任务上的调试与迭代深度（第 11 题 HMAC 链和第 13 题 Dijkstra 让每个 Agent 产生 6 次服务端文件哈希拒绝和 3～8 分钟的调试会话，而普通任务中位数只要 20～40 秒）。如果未来 v3 的目标是让有 bash 能力的 Agent 在这个模型上的 pass@1 降到 90% 以下，仅靠协议闸门是不够的；必须把领域规格本身大幅加难（减少可直接照抄的例子、由服务端在运行中途动态下发参数变更、或引入绑定中间计算结果的派生密钥挑战）。

已保存的脱敏结果文件路径（均经 `redactLocalPaths` 处理）：

- `benchmark/results/osworld-style-v2/calibration.json`
- `benchmark/results/osworld-style-v2/osworld-style-v2-clone-ai-2026-12-23T08-53-40-565Z.json`
- `benchmark/results/osworld-style-v2/osworld-style-v2-pi-2026-12-23T08-53-40-565Z.json`
- `benchmark/results/osworld-style-v2/osworld-style-v2-codex-2026-12-23T09-08-07-105Z.json`
