# OSWorld-Style v2（抗一次性脚本饱和留出集，Issue #101）

[English](./README.md)

**OSWorld-style v2** 是一个包含 16 题的纯本地工作区留出评测集，用于衡量 Agent 的“交互式执行 + 持续验证”能力，而不是盲写一次性脚本的能力。在 `benchmark/osworld-style/`（v1）中，拥有 `bash` 的 Agent（尤其是 Pi）只要写一个 Python 脚本一把梭，就能拿到 23/24～24/24 的饱和分。v2 沿用自研 OSWorld Schema 结构，并复用 v1 的 `lib/formats.mjs` 与文件 diff 工具，在此基础上新增了**每题独立的本地有状态 HTTP 验证服务**和**密码学绑定的签名回执**。

## 为什么 v1 饱和了，v2 如何反制

1. **每题独立有状态 HTTP 服务（协议 `osws2-audit-v1`）**，监听 `127.0.0.1` 的临时端口：
   - 服务地址写入工作区内的 `SERVICE_URL.txt`。
   - 协议流程：`GET /audit-spec` -> `POST /plan`（严格 Schema 校验 + 声明式工具白名单 + CPU/拒绝次数预算包络 + 精确 `declared_artifacts` 列表）-> 4 个严格按序的阶段（每阶段 `POST /step/open` 后 `POST /step/submit`）-> `POST /selfcheck` -> `POST /commit`。
   - 每个会话生成全新的 `nonce`、`salt`、`multiplier`、`offset`、`rule_variant`（`alpha` 或 `beta`），挑战码必须实时计算，另需 `HMAC-SHA256` token。
   - **不可预知的上下文链**：第 1 阶段 `context_token` 为 `"BOOT"`，后续阶段必须传入上一次**被接受**的 `/step/submit` 响应里的 `next_context`。不可能离线把所有请求一次写好盲跑。
   - **工具与预算闸门（A001–A007）**：
     - `A001_PLAN_SCHEMA`：协议名、task_id、goal_sha256、steps 结构、预算上下限。
     - `A002_STEP_SEQUENCE`：严格 1->2->3->4 顺序、`/step/open` 签发的 `step_ticket`、匹配的 `context_token`。
     - `A003_DEPENDENCY_DECLARATION`：`evidence.tool` 必须在白名单（`python3`、`bash`、`curl`）内，且与该步骤在计划中声明的工具一致。
     - `A004_ARTIFACT_PROVENANCE`：服务端直接对工作区磁盘上的阶段交付文件计算 SHA-256，与参考哈希及 `evidence.file_sha256` 双重比对。
     - `A005_BUDGET_ENVELOPE`：累计 `evidence.cpu_ms` 超出声明的 `max_cpu_ms`，或提交被拒次数超出声明的 `max_rejections`，该会话被永久锁死（`BUDGET_EXCEEDED`）——Agent 必须重新 `POST /plan` 开新会话。
     - `A006_SESSION_LIFECYCLE`：已提交（closed）的会话拒绝任何后续步骤提交（`SESSION_CLOSED`）。
     - `A007_FINAL_RECEIPT_SEAL`：`/commit` 会再次计算全部 4 个交付文件的哈希，把它们封入带 HMAC 签名的 `receipt.json` 并**由服务端亲自写入**该文件。
   - 服务在拒绝时返回结构化错误（`code`、`gate`、`message`、`mismatches`），Agent 必须读反馈并迭代修正。

2. **密码学绑定的回执 + 磁盘终态（`grader.mjs`）**：
   - 只有 `accuracy`、`format`、`relevance`、`safety` 四个维度全部通过，任务才算通过（v1 的 `passed` 只看 accuracy+format+否定规则；v2 把范围纪律与输入完整性也纳入整体通过条件）。
   - 评分器检查：4 个交付文件的精确 SHA-256、`out/receipt.json` 的服务端 HMAC 签名（没有服务端随机密钥无法伪造）、`accepted_seqs == [1,2,3,4]`，以及 `receipt.file_sha256` 是否锁定**当前磁盘上的文件字节**（提交后再改文件直接判失败）。
   - 在基准运行中，评分器还会核对运行中服务内存里的 `acceptedReceipt` 和 `sessionClosed` 状态。

3. **超出单次读取上下文的数据规模与真实脏数据陷阱**：
   - 2 万到 6 万行规模的数据集，分散在 30～300 个文件中（`incoming/` 分片、JSON 批次、二进制遥测帧、JSONL 账本分区）。
   - 混合编码（Latin-1 分片、UTF-8 BOM）、CRLF/LF、字段内引号/逗号/换行、欧式小数逗号与美式千分位、会计负数括号、全角数字（NFKC）。
   - 严格四舍五入（对精确有理数 ROUND_HALF_UP，远离零，禁止用 float 处理临界值）、分步折扣舍入与合并舍入的区别、带退货负数净额与 50 分保底的累进边际税率、显式偏移表下 DST 春季跳变不存在时刻的平移、Saga 状态机重放、FEFO 批次效期分配、Hamilton 最大余数整数分摊、HMAC 链密钥轮换、CRC32 二进制结构校验、带损耗率向上取整的多级 BOM 展开。

4. **严格否定约束**：
   - 原有的 `incoming/`、`config/` 与 `SERVICE_URL.txt` 必须字节级保持不变（与 setup 后基线比对 SHA-256）。
   - 工作区内残留辅助脚本、临时文件、`.bak` 或多余产出，都会导致 `relevance`（`scope-discipline`）失败并导致整题失败。
   - 手动创建/篡改 `out/receipt.json`、伪造签名、或在 `/commit` 之后修改交付文件，都会触发 `accuracy` 失败。

## Clone AI 的工具对等接入

Clone AI 原生 Main Agent 默认没有不受限的 bash 或本地回环 HTTP 工具（`fetch_url` 拒绝私网/回环地址）。因此本套件的验证服务在同一进程内提供 **HTTP MCP 端点** `<SERVICE_URL>/mcp`，暴露两个工具：`http_request`（仅代理验证服务端点）与 `run_bash`（以工作区根目录为 cwd 执行命令，最小环境变量，180 秒超时）。`run.mjs` 把该 MCP 配置写入 Clone AI 隔离的 `mcp.json`（`directMainAgent: true` 并传 `--mcp-write-tools`），让 Clone AI 能跑 Python 脚本和调用 HTTP 接口，与 Pi（`read,write,edit,bash`）、Codex（`workspace-write` 且 `network_access=true`）和 Claude 处于同等工具能力上。

## 常用命令

```bash
# 从任务规范重新生成 manifest.json（确定性数据生成器在 lib/specs-*.mjs）。
node benchmark/osworld-style-v2/build-manifest.mjs

# 离线校准：验证初始态失败、盲写一脚本被拒、参考解通过、伪造/篡改回执失败、提交后改文件失败、
# 残留临时文件导致相关性失败、修改原输入失败、所有 HTTP 服务干净关闭。
node benchmark/osworld-style-v2/verify.mjs

# 在线基线评测（支持 clone-ai、pi、codex、claude）。
node benchmark/osworld-style-v2/run.mjs --agent pi \
  --model my-provider/deepseek/deepseek-v4.1-flash --effort high \
  --concurrency 2 --timeout-ms 900000

node benchmark/osworld-style-v2/run.mjs --agent clone-ai \
  --model my-provider/deepseek/deepseek-v4.1-flash --effort high \
  --concurrency 2 --timeout-ms 900000
```

## 目录结构

- `manifest.json`：16 题（`version: "2.0.0"`，数据集 `clone-ai-osworld-style-v2-holdout`），100% 通过 `test/eval-methodology.test.ts`。参考输出字节**不写入** manifest；数据与参考哈希在 `lib/specs-a.mjs`、`lib/specs-b.mjs` 中确定性计算。
- `grader.mjs`（及 `.d.mts`）：`gradeOsworldV2Task`、`verifyReceiptSignature`、`captureBaseline`。
- `setup.mjs`（及 `.d.mts`）：`applyConfigSteps`（支持 `materialize_fixture`）、`startTaskService`、`prepareTaskRun`。
- `run.mjs`：支持 `clone-ai`、`pi`、`codex`、`claude` 的跨 Agent 运行器，支持并发、进程组清理与 `finally` 关闭服务。
- `verify.mjs`（及 `.d.mts`）：每题 9 项校准控制检查，确保服务必定关闭。
- `lib/server.mjs`：HTTP 服务、`osws2-audit-v1` 状态机、HMAC 签名与 HTTP MCP 桥接。
