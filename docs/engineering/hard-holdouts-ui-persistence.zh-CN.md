# UI 与持久记忆困难留出层（Issue #90）

**简体中文** · [English](hard-holdouts-ui-persistence.md)

相关 issue：#90（扩展 UI 与持久记忆困难留出集）和 #35（UI 基准饱和与污染控制）。
既有套件 `benchmark/ui`（20 题）与 `benchmark/persistence`（20 个场景）在
`my-provider/deepseek/deepseek-v4.1-flash`、effort `high` 下已经饱和（UI 19/20、
持久记忆 20/20）。新层分别放在独立目录 `benchmark/ui-hard/` 与
`benchmark/persistence-hard/` 中，不修改既有运行器、manifest 或基线。

## 取舍（决定、备选方案、证据、推翻条件）

### 决定

1. 交付两个独立的困难留出层，各 18 题（`split: "holdout-hard"`，id 与开发集不重叠）。
2. 使用确定性评分（UI 用无头 Chrome `--dump-dom`；持久记忆用关键词、否定作用域和正则检查），不使用 LLM 裁判。
3. UI 任务先做无模型资格验证：初始 fixture 必须失败、参考实现必须通过所有视口检查（`verify.mjs` 18/18）。
4. 持久记忆评分器在每个场景内置正反校准例，由封闭单元测试 `test/benchmark-hard-holdouts.test.ts` 验证。

### 被否决的备选方案

- **改写既有套件 manifest**：会破坏与既有结果的可比性，把开发调参与留出测量混在一起。
- **使用 LLM-as-judge**：引入不确定性、额外网关负载和评分漂移。
- **直接复用上游 `forbiddenHits`**：实测对正确回答存在误报（`migrated from X to Y`、`Previously it was X, now it is Y`），且按点号切分句段破坏 IP 和域名（`10.0.1.5`、`db-beta.internal`）。
- **触发 Clone AI 后台源码工单路由（`proposeSourceDelivery`）的提示词**：实测会 0.2 秒返回“已提交源码修改任务”而不构建 `index.html`，衡量的是路由分类而非 UI 构建能力。因此提示词声明在 `index.html` 内联脚本与样式，避免 `EDIT_VERB` 与 `.js` 路径共现；已验证 18/18 提示词 `isSourceEditRequest` 均为 `false`。

### 证据

- Issue #90 与 #35 记录了既有套件饱和以及此前评分修正带来的分数膨胀。
- 直接探测 `forbiddenHits` 在正确表达上出现误报，且对域名/含点 IP 的句段切分失效。
- 首轮试跑中 Pi 持久记忆在冲突/拒答上失败，`ui-hard` 中 Pi 在响应式网格失败并在 XSS 消毒超时。

### 推翻条件

- 当某模型/运行时在不修改清单的前提下连续两次独立运行稳定超过 90% 时，替换或废弃相应留出层。
- 如果审计发现直接断言旧值因为紧挨否定词而被误放（例如 X 为旧值、Y 为新值的 `"Use X, not Y"`），收紧否定窗口。
- 参考实现合格的 Chrome 检查若出现偶发失败，应修复检查脚本本身，而不是为迎合模型输出而放宽检查。

## 执行链路

- 工具：Node.js 26、无头 Chrome（`--dump-dom`）、`http://127.0.0.1:3425` 本地 Magpie 网关；长任务用 detached `screen` 会话，保证轮询之间墙钟计时连续。
- 模型与 Agent：`my-provider/deepseek/deepseek-v4.1-flash`、effort `high`，同模型同强度对比 Clone AI 与 Pi。
- 题目与参考实现：18 个 UI 任务覆盖键盘 roving 列表、嵌套焦点陷阱、异步竞态、combobox ARIA、Grid 断点、XSS 消毒、HTML5 拖拽、虚拟列表、localStorage 迁移、撤销重做、条件多步表单、scroll spy、右键菜单、快捷键作用域、ARIA live、乐观回滚、三态复选树和双滑块。
- 资格验证：首次 13/18；修复检查器/参考实现缺陷（SVG/MathML 小写 `tagName`、`DataTransfer` 构造、`px` 解析、roving 焦点游标、平板网格规格）并在加入显式契约的强化检查后达到 18/18。
- 持久记忆校准：18 个场景，每个 5–6 个会话并加入对抗干扰项（兄弟服务、撤销授权、诱饵区域/日期、过期密钥）；修复了 `internal` 中 `old` 误中、点号切分域名、DOB 正则误中入职日期、拒答近义表达缺失等评分器误报。
- 环境失败与重试、链路优劣：
  - 本机与其他并行基准共用网关，造成排队延迟和偶发 180 秒单回合超时；并发降至每套件 2，并将每个 Agent 的 UI 与持久记忆任务串行串联。
  - v1/v2 迭代结果移至 `/tmp/old-hard-results` 不提交；只提交版本 `2026-12-28.hard-holdout.18.3` 的结果。
  - 有效：先做无模型资格验证、清单内校准正反例、`screen` 保证计时准确、路由中性检查。
  - 无效：`style.css/app.js` 写入提示词（触发工单路由）、未校准的 `forbiddenHits`、否定窗口过宽导致漏判。

## Benchmark run

提交的结果 JSON 均经 `redactLocalPaths` 脱敏（不含 `/Users/...` 路径）。比较为同一模型/强度下的跨 Agent 对比，而非运行时改动的前后对比主张。运行环境备注：macOS arm64（Apple Silicon）、Node v26.8.1、Chrome 159（`--headless=new --dump-dom`）；运行期间有其他基准任务共用本地网关。

<!-- BENCHMARK_RESULTS_PLACEHOLDER -->

## 仓库检查

- `node --experimental-strip-types --test test/benchmark-hard-holdouts.test.ts` — PASS
- `node --experimental-strip-types scripts/lint-tests.mjs test` — PASS
- `npm run typecheck` — PASS
- `npm run gate` — PASS（17/17 用例，一致率 100%，baseline unchanged）
