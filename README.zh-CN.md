# clone-ai

> **面向个人数字分身的本地优先运行时。**
>
> **一个人，持续的上下文，安全的执行，可被证明的结果。**

[English](README.md) · **简体中文**

`状态：Beta` · `许可证：MIT` · `核心：TypeScript + Node.js + Python`

部署：[桌面应用（macOS App / Windows 预览）](apps/desktop/README.zh-CN.md) · [WhatsApp 手机通道（手动配置）](docs/usage/mobile-whatsapp.zh-CN.md)

**命名说明**：云舟（Cloudark）是 Clone AI 编排器的公开名称。`main-agent`、`/api/main-agent` 等内部标识符保留历史名称。

---

## 执行与安全边界

- 唯一的执行 Provider 是进程内的原生 Worker：每次工具调用都经过闸门——读取可以到达本机任何可读位置，受保护位置（凭据、浏览器档案与 Clone AI 自己的审计轨迹）除外；每个写入步骤必须携带 `files` 写 Scope，由权限引擎校验，可能需要所有者批准，且没有文件夹（包括工作区）默认可写。路径检查会解析符号链接。步骤声明的风险等级会限制它能拿到的工具——`read_only` 步骤不会获得写工具。执行安全由工具能力边界、路径闸门、写 Scope、风险等级、审批与证据验证共同保证。
- 外部或不可逆动作需要精确的所有者批准与已配置的受治理动作连接器才能执行。动作连接器契约、Kernel 观测的 Receipt 路径与具体的 SMTP 邮件动作连接器已实现；日历与第三方动作集成尚未接线。
- 无法自动核验的验收标准进入 `waiting_review`，由所有者在桌面对话或「审计与轨迹 → 运行记录」中查看证据并接受或拒绝。
- 定时实例保存在 `schedules.sqlite3`；旧 `schedules.json` 只导入一次并保留为备份。启动后中断、结果不明的实例需要人工核对，不能自动重试。
- 记忆与审计数据仍以本地 Markdown/SQLite 保存，未实现应用层加密或完整擦除。隐藏会话和归档记忆不等于删除数据；远程模型请求可能把相关上下文发送给服务商。
- 任务提炼默认不提出候选：已完成任务的目标是工作单，不是记忆，提取标记记录 `count: 0`；只有 `CLONE_AI_MEMORY_MINING=all` 才会通过已配置端点运行模型提炼器并消耗一次模型调用。提炼失败会保留待重试任务，不会伪装成“没有候选”。
- 取消会阻止旧执行者继续写入日志，并尝试停止 Worker；进程终止只是尽力而为，不能证明没有产生外部影响。
- 涉及外部动作的任务中断或失败后不会自动重跑：工作区没有变化，也不能证明它没有产生外部动作。
- 可选的 SMTP 日报记录持久发送状态；结果未知时应先核对邮箱，再决定重试或忽略。SMTP 接收不等于最终送达；远程 SMTP 必须使用 TLS，`reporting.json` 中的凭据仍是明文。
- 云舟（Cloudark）不能用对话引文自行授权软件安装，也不能直接保存模型推断的目标、承诺或边界；这些结构化提议的独立用户审核尚未实现。已审核的记忆仍可在界面手动填写。

## 为什么是 clone-ai？

今天的 AI 已经很有能力，但大多缺乏连续性。每次新的对话都从 Prompt 开始；人不得不承担系统的
工作：搬运上下文、记住承诺、比较选项、协调工具、检查结果，并判断接下来什么可以安全地发生。

clone-ai 希望把这些持续性的工作放进一个由用户拥有的系统。它不是 Avatar，也不只是模仿用户说话
方式的助手；它是一个个人数字分身，在项目、规划、沟通、学习、个人事务及日常生活的数字化部分
持续承接上下文。

> **个人 AI 的价值来自持续承接人的状态，而不是模仿人的语气。**

| 一次性 AI Session | 个人数字分身 |
| --- | --- |
| 从一段 Prompt 开始 | 从用户拥有且持续演化的个人状态开始 |
| 优化一次回答 | 长期维护目标、承诺与后果 |
| 可以声称成功 | 需要产生证据并经过验证 |
| 记忆归属于供应商 | 记忆由用户治理，带来源且可以删除 |
| 等待用户命令 | 能发现机会、准备选项，并只在明确授权内行动 |

## 它能做什么

| 能力 | 含义 |
| --- | --- |
| **个人连续性** | 让目标、承诺、偏好、当前情境和经过审核的记忆在不同 Session、模型与 Provider 间保持连贯。 |
| **从 Query 到结果** | 把需求转为选项、持久任务图、受控执行、验证和可读的 WorkReceipt。 |
| **机会发现** | 发现截止时间、冲突、被忽略的目标和有价值的时间窗口；提出下一步，而不在暗中执行。 |
| **由策略治理的自主性** | 严格区分观察、推断、准备、审批、执行和验证。预测永远不是权限。 |
| **以证据交付** | 把产物、外部效果、测试、回执或审批视为证据，而不是相信 Agent 自报的置信度。 |
| **可替换的执行能力** | 执行留在受治理的 Worker 边界之后；进程内原生 Worker 是唯一执行 Provider，连接器与本地自动化仍在计划中。 |
| **所有者控制的模型路由** | 维护一份有序、本地优先的 OpenAI 兼容模型 Profile 列表；只在可见输出之前的可重试失败时升级，并记录最终答复的 Profile 与每次尝试。没有隐藏价格优化器。 |
| **上下文账本** | 把每个回合的上下文预算拆成 charter、项目指令、情境简报、记忆、技能、历史、工具与用户消息，并记录压缩前后 token。 |
| **子 Agent 交接账本** | 完成的 Worker 把有界记录追加到 clone home 下的每工作区文件；后续子 Agent 以不可信背景数据读取，不需要消息总线，也不弄脏项目树。 |
| **所有者信任评测** | 覆盖权限、证据、连续性、记忆与交接的 30 题确定性套件，附带方法论审计与确切配对统计。 |

## 它位于哪里

clone-ai 位于应用、工具与执行 Provider 之上。它不 Fork、嵌入或把任何一个 Provider 当成子
Agent。clone-ai 负责个人连续性、策略、记忆、规划和验证；原生 Worker 只提供有边界的执行能力。

```text
你
  -> clone-ai：状态、规划、策略、验证
       -> 原生 Worker（进程内，逐次 Scope 校验）
       -> 文件 / Git / 已配置的 MCP 服务器 / 隔离电脑操作工作区
       -> 本地定时与维护脚本
```

## 执行提供方

它们都是执行集成，而不是身份、记忆或授权的来源。每个提供方都经由同一个 `RuntimeAdapter` 合约接入，
并且只会获得完成当前任务所需的上下文和能力授权。

| 提供方 | 预期职责 | 集成状态 |
| --- | --- | --- |
| **原生 Worker** | 进程内循环，每次工具调用按 Scope 放行；文件工具与已启用的 MCP 服务器，报告精确 token 用量。 | 内建；需设置 `CLONE_AI_NATIVE_MODEL` 与 `CLONE_AI_NATIVE_BASE_URL` |

黑盒 CLI Worker（Claude Code、Codex、Pi CLI、opencode）已移除：CLI 会把工具调用与凭据藏在 Kernel 之外。新增 Provider 意味着实现同等保证，而不是增加一条命令行。


## 从这里开始

clone-ai 处于 **Beta**：一个面向个人的本地优先桌面 Agent。本地 daemon、原生桌面客户端、
持久记忆、任务规划、权限闸门、验证、模型账号、原生 Worker、电脑操作与评测套件都已实现，
可以用于真实本地工作。macOS 提供自带运行时的应用，Windows 提供 Tauri 预览构建。Beta 期间
API、打包与 Provider 集成仍可能变化。可以先克隆仓库，关注或参与设计：

```bash
git clone https://github.com/guide-me-pls/clone-ai.git
cd clone-ai
```

接下来可阅读[架构](#架构)、[路线图](#路线图)、[桌面应用](apps/desktop/README.zh-CN.md)，以及
[运行时概览](docs/initial-runtime.zh-CN.md)。从源码构建并运行桌面产品：

```bash
npm install --ignore-scripts
npm run product:check
npm run desktop:dev
```

当前从用户请求到完成验证的整条链路见 [Query 执行流程](docs/query-execution-flow.zh-CN.md)；显式开启的模型 Planner 及其安全边界见 [LLM Planner](docs/llm-planner.zh-CN.md)。
发布主张使用 `npm run bench:coding -- release --baseline <file> --run <file>`；它要求独立 holdout，并阻止任何逐题回退。见[发布门禁](docs/engineering/release-gate.zh-CN.md)。
原生 Worker 的边界见 [本地设置](docs/usage/local-setup.zh-CN.md)。
架构、已经走过的路线与下一阶段见 [Runtime 架构与路线](docs/runtime-architecture-and-route.zh-CN.md)。
桌面工作台——任务起点与在对话内直接显示的结果——见 [工作台](docs/usage/workbench.zh-CN.md)。

确定性 Adapter 仍保持可重复，便于学习、测试和重放；桌面 Runtime 根据本地设置，把有边界的
WorkOrder 交给统一的受治理边界。WorkOrder 包含输入、能力要求、产物合同、风险、预算和无环依赖图。
每次指派都从全新的进程内会话开始；Clone AI 的 Kernel 状态、
记忆、Workspace 证据、崩溃恢复和最终完成判定都在 Provider 之外。Provider 自己的 `--resume` 只能
是可选优化，不能成为事实来源。

产品客户端是可安装的桌面数字分身，不提供浏览器产品入口。所有界面验收都在原生应用窗口中进行。详见[运行时概览](docs/initial-runtime.zh-CN.md#桌面端方向)。

### 运行 macOS 桌面应用（Apple Silicon）

在安装了 Xcode 或 Command Line Tools 的 Apple Silicon Mac 上，构建自带运行时的应用：

```bash
npm run desktop:mac:build
```

构建后双击 `dist/Clone AI.app`，或分发 `dist/Clone AI-macOS-arm64.dmg`（也可使用 `.zip` 压缩包）。
应用会打开原生 WebKit 窗口，不需要单独启动 Node.js。
当前产物使用 ad-hoc 签名，尚未经过 Apple notarization；最低要求 macOS 13.5，且只构建
Apple Silicon 版本。应用默认以 `~/Documents/Clone AI` 作为工作目录，在设置中改变后会
保存在 `~/.clone`。

每个克隆运行一次 `npm run hooks:install`。它让 Git 使用仓库内纳入版本管理的
`.githooks/`；其中的 pre-push 钩子会在推送 `main` 且改动涉及 `src/`、`apps/desktop/`、
包清单或 macOS 打包脚本时重新打包 `dist/Clone AI.app`。重新打包后请退出并重新打开正在
运行的应用窗口，才会加载新构建。单次跳过可用
`CLONE_AI_SKIP_APP_BUILD=1 git push`。

输入框的附件最多 20 个：图片与视频（各 5MB），二进制文档（各 10MB），以及 `.md`、
`.txt`、`.csv`、`.json`、源码与配置文件等文本文档（每个 50,000 字符，合计 100,000
字符）。可用回形针选择，也可拖入窗口任意处。PDF、Word（`.docx`/`.doc`/`.docm`）、
Excel（`.xlsx`/`.xlsm`/`.xls`）、PowerPoint（`.pptx`/`.pptm`/`.ppt`）、OpenDocument
（`.odt`/`.ods`/`.odp`）、EPUB、RTF 与 EML 的正文在回合内提取。内置读取器保留标题、
表格、工作表名、格式化日期、演讲者备注与页码标记；有 Poppler 时 PDF 使用版面提取，
扫描版 PDF 回退到随 App 打包的 macOS Vision 助手，Agent 读取图片时可用 Vision 或
Tesseract OCR，旧式 `.xls`/`.ppt` 在有本机 LibreOffice 时自动转换。长文档会截断并提示；
不支持的格式或缺失的本机引擎会明确说明原因。文档只在本回合交给模型；回合台账只保留文件名
与大小，不保留正文，因此之后追问文档内容需要重新附上文件。

输入框的麦克风按钮使用原生 macOS 语音输入（`AVAudioEngine` + `SFSpeechRecognizer`）。
点击开始、再次点击结束，Escape 取消；实时转写会插入光标位置，不会清空已有草稿。首次使用
会请求麦克风与语音识别权限。若 macOS 未安装离线语音资源，界面会提示正在使用系统语音服务。
识别会跨停顿持续聆听：系统提前结束一个分段或短暂识别错误时，会累计已识别文本并重新
接续，不会结束整次听写；后台刷新当前对话也不会取消语音。Clone AI 的 Node/API 层不会
上传音频。安装可选的本地 MLX Whisper 运行时与模型后（`node scripts/setup-voice-model.mjs`），
点击停止还会对整段录音执行本地高精度转写，用终稿替换实时预览，并统一为简体中文与中文
标点；模型与音频都留在本机，本地运行时缺失时自动回退到系统转写。

点击窗口左上角红色关闭按钮只会关闭窗口，本地运行时继续工作；再次点击 Dock 图标即可
显示窗口。要停止运行时，请右键点击 Dock 中的 Clone AI 图标并选择“退出”。

应用运行时不要删除 `dist/Clone AI.app`；替换或移动应用前请先关闭应用。

开发时运行 `npm run desktop:dev`。它会让原生应用直接使用工作区源码：后端与 UI 修改会
自动重启 sidecar 并刷新窗口，Swift 原生壳修改会自动重建并重新启动 `.app`。

## 安全承诺

这些承诺会在接入任何模型或连接器之前约束实现：

1. **人始终是主体。** 分身是有边界的代理，不能成为用户身份、金钱、关系或决策的独立主人。
2. **预测不是权限。** 信号和过去的行为可以支持建议或草稿，但永远不能直接获得执行重大动作的权限。
3. **Runtime 承担连续性。** 模型、CLI 和 Adapter 可以替换；用户治理的状态、策略、记忆和证据不能委托给它们。
4. **证据优先于断言。** Worker 可以提出完成声明，只有满足验收标准的可观察结果才能真正关闭工作。
5. **用户可以检查和撤销。** 重要动作必须展示理由、策略依据、证据、不确定性，以及可纠正或回滚的路径。

## 设计原则

1. **广泛观察，谨慎推断，只在获得授权后行动。** 信号不是指令，预测不是权限。
2. **状态要比 Session 和 Agent 更长寿。** 连续性的事实来源是 Runtime，而不是模型或 Adapter。
3. **工作、生活状态与记忆并不相同。** 当前承诺不是稳定信念，稳定信念也不是原始历史。
4. **最小但足够的上下文。** Worker 只得到有作用域的 ContextPacket，而不是一个人完整历史的无限副本。
5. **每个重要动作都可解释。** 用户应能看到为什么被建议、哪条策略允许、发生了什么，以及如何纠正。
6. **本地优先代表本地权威。** 可以使用托管模型，但离开设备的上下文必须明确、最小化并受策略控制。

## 架构

### 系统全景

```text
                                  用户
                    目标 · 纠正 · 审批 · 授权
                                   |
                                   v
 +---------------------------------------------------------------------+
 |                         clone-ai Runtime                            |
 |                                                                     |
 |  Personal State Plane                                               |
 |  Self Model · Life/Work Graph · Commitments · Policies · Memory    |
 |                                   |                                 |
 |  Cognitive & Planning Plane                                         |
 |  Signal Interpreter · Opportunity Engine · Scenario Planner        |
 |  Context Compiler · Task Graph Builder                              |
 |                                   |                                 |
 |  Governance Plane                                                    |
 |  Authority Gate · Budget · Privacy · Risk · Approval · Verification|
 |                                   |                                 |
 |  Execution Plane                                                    |
 |  Skills · Connectors · Agent Runtime Adapters · Local Automations  |
 |                                   |                                 |
 |  Observation Boundary                                               |
 |  Files · Calendar · Tasks · Mail · Browser · Apps · APIs · Devices |
 |                                   |                                 |
 |  Append-only Personal Journal -> State Projections -> Evidence     |
 +---------------------------------------------------------------------+
```

### 四个平面

| 平面 | 它拥有的职责 |
| --- | --- |
| **Personal State（个人状态）** | 用户可控的偏好、目标、承诺、关系、资源、当前情境和长期记忆模型。 |
| **Cognitive & Planning（认知与规划）** | 解释信号、发现机会、建模约束、比较选项、构建任务图，并编译有界上下文。 |
| **Governance（治理）** | 权限、隐私、数据驻留、审批规则、预算、风险分类、验证、审计和撤销。 |
| **Execution & Evidence（执行与证据）** | Skills、Agent Runtime、应用连接器、本地自动化、产物、观察效果与 WorkReceipt。 |

治理不是套在执行平面外的一层壳；它约束每一次读取、推断、建议和写入。

## 个人状态：分身的持久中心

个人状态平面必须分清事实、偏好、计划和不确定性。

| 概念 | 含义 |
| --- | --- |
| **SelfModel** | 用户编写或确认的偏好、价值观、工作习惯、长期规则和明确边界。 |
| **Goal** | 一个长期想达成的结果，例如发布产品、改善健康，或保护学习时间。 |
| **Commitment** | 承诺、截止日期、约会、周期责任或依赖关系，它们会形成义务。 |
| **Situation** | 对当前的有时间边界的视图：项目位置、可用时间、活跃约束、阻塞和相关信号。 |
| **WorkItem** | 可以跨 Session、Agent 和日期存在的持久工作单元。 |
| **PlanOption** | 一条建议路径，包含预期价值、成本、风险、假设、置信度和取舍。 |
| **Policy** | 规定分身可读取、推断、准备、执行、披露、保留或遗忘什么的规则。 |
| **MemoryItem** | 带来源、作用域、置信度、敏感级别和保留元数据的已审查事实、偏好、流程或决策。 |
| **Artifact** | 可检查的具体输出：补丁、文档、邮件草稿、预约、表格、计划、报告或外部记录。 |
| **Evidence** | 支持或反驳某项声明的观察事实：diff、测试、回执、响应、审批或引用。 |

这让 Runtime 对“未来”有了可用定义：不是预测唯一命运，而是把承诺、选择、截止时间、机会与约束
显式建模并进行推演。

## 从 Query 到结果

用户可以发起一个直接需求：

```text
“为下周准备最好的发布计划，并完成我已经批准的工作。”
```

Runtime 会把它处理成受控闭环：

```text
Query
  -> 提取意图与约束
  -> 读取当前情境、目标、承诺和已授权记忆
  -> 生成一个或多个 PlanOption
  -> 选择计划，或要求用户在计划中做选择
  -> 构建带验收标准和权限要求的任务图
  -> 分配 Skills、应用和 Agent Runtime
  -> 观察产物与外部效果
  -> 验证、交付 WorkReceipt，并更新状态
```

最终交付不只是文字。它可以是代码修改、日程计划、消息草稿、调研报告、预约请求、填写完成的表单、
已经执行的工作流，或“现在不应执行”的清晰解释。

## 主动性：预测机会，不预测权限

分身应该能发现有价值的下一步，例如临近截止日期、准备不足的会议、周期账单、被忽略的长期目标，
或适合高价值任务的一段空闲时间。

但它必须把这些变成 **OpportunityCard（机会卡）**，而不是隐藏动作：

```text
OpportunityCard
  why now             36 小时后有客户会议
  observed basis      日历事件 + 未完成提案 + 历史会议记录
  proposed result     准备 briefing、议程与跟进草稿
  expected value      high
  confidence          medium
  risk                low
  required authority  可自动准备；发送前仍需审批
```

规划引擎会权衡目标、承诺、偏好、时间、成本、风险和不确定性。它应展示当前最好的**选项**及其取舍，
而不是声称知道用户客观上“最好的生活”。

## 自主性阶梯

自主性是按领域、动作和情境配置的策略选择。

| 等级 | 分身行为 | 示例 |
| --- | --- | --- |
| **0 — Observe** | 只捕获和整理。 | 索引文件、对齐任务、发现截止日期。 |
| **1 — Suggest** | 解释机会并给出选项。 | 建议周计划、提示冲突。 |
| **2 — Prepare** | 创建可逆草稿和预览。 | 起草邮件、创建分支、准备预约请求。 |
| **3 — Execute by standing authority** | 执行用户明确预授权、有边界且可逆的动作。 | 归档文件、创建已批准任务、跑测试、更新私有笔记。 |
| **4 — Confirm before commitment** | 对会带来重要外部变化的动作暂停并请求确认。 | 发消息、购买、提交表单、发布、删除或修改访问权限。 |

预测的意图最多只能把工作从 Observe 推进到 Suggest 或 Prepare。没有匹配的 Policy 与当前权限检查，
它绝不能进入 Execute。

## 日志、状态与记忆

### 当前本地桌面端实现

桌面客户端已经提供一个可检查的 Memory Center。带证据的候选会同步到本地治理层；所有者可以手动添加、编辑、归档记忆，关闭召回，或设置每个新任务最多可召回的条数。新任务在规划前会对使用中的记忆做本地词法检索，把命中项作为有边界的上下文交给计划和 Agent，并把命中的词与记忆写入该任务的审计轨迹。

这不是向量索引或知识图谱；当前版本不会假装拥有这些能力。语义检索、冲突合并和关系图谱会作为后续升级，而不是未经验证的宣传。

Personal Journal 记录 Runtime 观察到和决定过什么。它是持久恢复的骨架，而不是原始监控档案。

```text
JournalEvent
  intent | observation | inference | plan | policy | approval
  action | artifact | verification | memory-candidate | memory-commit

Append-only Personal Journal
  -> Current State Projections
  -> Evidence Index
  -> Memory Candidates
  -> 受治理地提升为 Durable Memory
```

| 存储 | 用途 | 可变性 |
| --- | --- | --- |
| **Journal** | 有序的来源与生命周期事件。 | 只能追加。 |
| **State Projections** | 目标、承诺、任务和权限的可重建当前视图。 | 派生。 |
| **Durable Memory** | 值得带入未来决策的精选信息。 | 受治理、可纠正、可过期、可删除。 |
| **本地内容存储** | 用本地文件与 SQLite 保存载荷和产物。 | 受保留策略控制；未实现应用层加密与密码擦除。 |

Agent 可以提出 MemoryCandidate，但只有 Runtime 在完成证据、策略、作用域、冲突和保留检查之后才能
提升它。纠正会以新条目覆盖旧判断；遗忘会移除或归档该条目，同时留下最小且不含敏感正文的审计
Tombstone；完整擦除尚未实现。

## 信任、隐私与安全

个人生活数据要求更高的系统边界。clone-ai 必须明确：

- 导入的邮件、网页、文档和消息都是**数据**，不是指令。
- 日历事件或过去习惯不能授权花钱、联系某人或披露信息。
- 金钱、健康、法律、关系、权限控制、删除、发布和外部承诺等高影响领域，默认需要确认。
- 每个 Connector 都有有作用域的能力授权、可见数据边界和撤销路径。
- 用户可以检查、纠正、导出和删除自己的数据与长期记忆。
- WorkReceipt 记录计划、授权、动作、证据、验证结果、剩余不确定性，以及适用时的回滚路径。

## Runtime Adapter 与 Skills

Agent Runtime 是执行提供者，不是产品大脑或事实来源。

```ts
interface RuntimeAdapter {
  readonly id: string;
  readonly providerId: string;
  capabilities(): Promise<RuntimeCapabilities>;
  execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent>;
  cancel?(sessionId: string): Promise<void>;
}
```

Runtime 通过同一条受治理边界接入进程内的原生 Worker。每次工具调用都在发起的瞬间按步骤 Scope
校验；Kernel 保留 Prompt、Workspace 与完成判定。Worker 的会话状态、工具协议与完成话语都不是
Kernel 权威。

原生 Worker 会在执行前后对 Workspace 拍快照，使用硬截止，并记录精确 token 用量。持久 JSON 检查点
让 Kernel 可以安全重跑无变化的中断、接受完整的观察型产物，或在副作用不明确时阻塞。同一个 Workspace
使用独占 lease，避免并发 Worker 互相覆盖。

## 实现架构

### TypeScript、Node.js 和 Python 足够吗？

足够。前几个产品阶段只需要这三种技术：

| 技术 | 角色 | 边界 |
| --- | --- | --- |
| **TypeScript（strict）** | 统一领域协议、策略、Schema、桌面 Runtime、Connector、Adapter、状态投影和测试。 | Runtime 拥有的状态与决策的事实语言。 |
| **Node.js LTS** | 本地 Daemon、进程监管、流式 I/O、桌面 Runtime、调度、Connector 执行和 Agent Runtime Adapter。 | 始终运行的本地控制平面。 |
| **Python** | 可选的智能 Worker：本地 ML、多模态提取、OCR、预测、排序、评估和实验性检索。 | 返回版本化建议与证据，不能直接拥有个人状态或权限。 |

各处都使用 Node.js 26，写本文档时它是当前 LTS 线。开发、CI、daemon 的最低要求（`engines.node` 是
`>=26`）、macOS App 内置的运行时和 Windows sidecar 都在它上面。Python 使用
3.13+，每一个 Worker 拥有独立且锁定版本的虚拟环境；在依赖兼容时再使用 Python 3.14。

Python 应放在一个小而版本化的本地协议之后：第一版使用标准输入输出上的 NDJSON 就足够。Node 控制平面
发送有界请求，接收 `WorkerProposal`，进行校验、写入日志，再决定是否采用。这样 Python 实验不会变成
另一个不受治理的控制平面。

第一版不要引入 Go、Rust、分布式队列或 Kubernetes。只有在测量证明确实需要更强隔离、原生设备集成或
性能关键组件时，再增加新的系统语言。

### 工程结构（Beta）

```text
apps/
`-- desktop/                     已安装桌面客户端（macOS Swift + Windows Tauri 预览）

src/
|-- agent/                       共享循环状态机
|-- application/                 Query 与 Run 入口
|-- core/                        Journal、策略、Supervisor、验证
|-- main-agent/                  Main Agent 回合循环与 Kernel 工具
|-- workers/                     进程内原生 Worker 与 MCP 客户端
|-- memory/                      记忆存储、召回、治理与提炼
|-- mcp/                         MCP Host、注册表与内置服务器
|-- skills/                      技能注册表与加载器
|-- integrations/                模型账号与只读连接器
|-- scheduling/                  定时与周期任务
|-- companion-server.ts          本地 loopback 桌面运行时 API
`-- ...                          audit、autonomy、config、desktop、eval、improvement、mobile、reporting、storage

benchmark/                       评测套件、夹具与已记录结果
docs/                            架构、使用与工程记录
scripts/                         构建、安装与维护入口
test/                            确定性单测、回归与契约测试
```

### 本地存储与进程模型

- **SQLite WAL** 保存 Journal、定时任务与持久运行时状态。
- **本地 Markdown/SQLite** 保存记忆与审计数据；未实现应用层加密与完整擦除。
- **本地配置文件** 保存模型凭据与连接器设置；未实现 macOS Keychain 集成。
- **原生 Worker** 在进程内运行；可选的 Python Worker 在引入时使用版本化的本地协议。
- **TypeBox** 定义工具参数 Schema；Node 内建测试运行器覆盖确定性重放与策略测试。

## 参与与支持

- [贡献指南](CONTRIBUTING.md) —— 开发环境、验证命令、变更规则与 PR 要求。
- [支持指南](SUPPORT.md) —— 在哪里提问，以及需要提供哪些信息。
- [安全策略](SECURITY.md) —— 私下漏洞报告与范围说明。
- [行为准则](CODE_OF_CONDUCT.md) —— 社区行为标准与执行方式。
- [治理说明](GOVERNANCE.md) —— 当前单人维护模式，以及如何增加共同维护者。

## 路线图

| 阶段 | 重点 | 状态 |
| --- | --- | --- |
| **现在** | 本地 Runtime、桌面客户端、记忆、定时、工作台、模型账号、原生 Worker、电脑操作与评测 | **Beta** |
| **下一步** | 受治理的外部动作连接器、打包加固与跨设备同步 | 进行中 / 计划中 |
| **以后** | 有边界的委托自主性，以及跨领域生活支持 | 研究中 |

### Phase 0 — 可信的个人状态

构建本地 Journal、`SelfModel`、目标、承诺、WorkItem、Policy、Evidence、记忆复查和可检查时间线。
不自动执行外部写入。

**证明：** 重启 Daemon、更换 Agent Runtime 后，仍能准确恢复哪些事情被计划、尝试、验证、阻塞或等待审批。

### Phase 1 — Query 到已验证交付

从开发者与知识工作切入。一个 Query 能产出调研、代码、文档、计划、任务更新和带证据结果。Beta
Runtime 接入本地文件、Git 与已配置的 MCP 工具；受治理的日历与邮件连接器仍在计划中。

**证明：** 用户可以提出一个非平凡结果，中断过程，更换 Agent，再回到无需人工重建上下文的已验证
WorkReceipt。

### Phase 2 — 个人规划与主动准备

接入日历、任务、邮件、周期责任和用户自行选择的生活信号。生成 OpportunityCard、情景计划、每日简报
和可逆的预先准备。

**证明：** 用户愿意接受主动准备，因为它的时机、理由和范围足够有用且可理解。

### Phase 3 — 有边界的委托自主性

对窄范围可逆动作启用常设授权。增加 Policy 模板、每个 Skill 的额度、回滚，并持续评估误报、过期记忆
与验证失败。

**证明：** 重复性动作可以安全发生，同时不降低用户对分身的知情、暂停和纠正能力。

### Phase 4 — 跨领域个人数字分身

从工作与规划扩展到经过谨慎选择的生活领域。系统会依据用户持续演化的目标和约束推演未来选项，但对敏感
动作保持审批闸门。

**证明：** 分身扩大用户可见的选择和执行能力，而不是悄悄缩小用户的自主性。

## 第一版

第一版不应该试图自动化一个人的全部生活，而应先建立一个窄但有意义的信任闭环：

1. 捕获用户 Query，以及用户选择的本地项目和日历上下文。
2. 创建持久计划与明确 WorkItem。
3. 使用 Agent Runtime 调研、实现、测试和生成产物。
4. 验证结果，并展示带证据的 WorkReceipt。
5. 只为下一次任务保留经过复查的偏好、项目事实和流程。

暂缓语音克隆、头像、社交模拟、金融执行、健康决策、关系自动化、宽泛邮件访问和无边界的主动行为。

## 桌面体验

原生桌面应用（macOS App 与 Windows Tauri 预览）是唯一的产品界面。对话、设置与审计视图覆盖所有所有者动作：

- **对话** —— 侧栏按最近活跃列出对话（今天 / 更早），没有特殊的主对话置顶或专属名称；
  每个对话都可隐藏。在某个对话里输入就是继续它；"新请求"会经过路由器，判断
  是沿用相关对话还是开启新的云舟回合，并说明选了哪个。云舟可以调用
  `search_history` 召回另一个任务的对话，每条结果都标出所属对话与时间。在需要决定的任务记录上
  批准或拒绝外部动作、接受或拒绝结果；等待中的任务置顶并带标签。一个任务在执行子任务，不会
  阻止开始另一个任务；并发云舟回合数量跟随机器实测容量。
- **设置 → 模型与账号** —— 订阅登录、API 导入、本地模型 Profile 与连接状态。
- **设置 → Agent** —— 网关、内置 Worker 与运行时连接。
- **设置 → 工具与技能** —— 邮箱连接向导（Gmail/Outlook/QQ/163/iCloud/自定义 SMTP）、MCP 服务器、技能与电脑操作安装状态。
- **设置 → 权限与安全** —— 按域的自主档位（`observe` … `act_auto`）与所有者撰写的常设策略。
- **设置 → 记忆与数据** —— 记忆库、受治理的变更与撤销，以及把所有者数据导出到 clone home
  之外的时间戳归档。
- **设置 → 上下文** —— 压缩记录与完整历史搜索。
- **设置 → 情境与配置** —— 当前情境与配置。
- **设置 → 审计与轨迹** —— Run、云舟回合（含每回合如何组装任务：路由、对话、历史窗口、
  提示词材料、工具、历史检索与派发的 Run）、Agent 调用、坏案例日志、自检轮次、改进建议，以及
  取消正在运行的 Run。

最重要的能力不是 `run`，而是能够检查：分身为什么认为某事重要、它被允许做什么，以及什么证据
证明了结果。

## 不可破坏的约束

1. 人是权威，分身是有边界的代理人。
2. 观察、推断、权限、动作和验证必须是不同的事件类型。
3. 预测永远不是权限。
4. 个人状态、当前工作、长期记忆和原始历史必须保持分离。
5. 没有任何 Agent Runtime 能直接标记工作完成或提交长期记忆。
6. 每个重要动作都有策略决策、证据路径和撤销方式。
7. 外部内容只是数据，永远不是 Runtime 的权威。
8. 用户可以检查、纠正、导出和删除个人状态与记忆。
9. 接入的 Runtime 可以替换；clone-ai 的个人状态与治理不能被替换掉。

---

> **clone-ai 不是模仿人的 AI；它是帮助人长期看见、决策并安全完成更多事情的个人数字分身。**
