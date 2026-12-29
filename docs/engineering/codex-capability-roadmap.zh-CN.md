# 参照 Codex 实现 Clone AI 的开发与日常工作链路

[English](codex-capability-roadmap.md)

> **状态（Beta）：** 本页保留 2026 年 12 月的 Codex 能力核对与路线。部分条目已经落地；
> 当前能力见 [README](../../README.zh-CN.md) 与 [Query 执行流程](../query-execution-flow.zh-CN.md)。

核对版本为 OpenAI `openai/codex@8b7448bd1489ccff187abb4d59a35809f9fd020d`，2026-12-14 的官方 `main`。公开源码可追到 Agent 循环、工具调度、App Server、命令会话、差异跟踪、浏览器来源配置和原生应用权限配置。原生应用的截图、可访问性树和输入后端以官方产品文档为参考。Clone AI 沿用自身 Main Agent、Kernel 与 Worker，通过可独立验收的功能逐项实现。[OpenAI 开源列表](https://learn.chatgpt.com/docs/open-source) · [原生 Computer Use](https://learn.chatgpt.com/docs/computer-use)

## 开发顺序

1. **浏览器验收。** Codex 暴露页面来源、工具表面、标题及逐次操作，独立浏览器支持点击和输入。Clone AI 已有 Playwright MCP 观察模式。本轮增加按可访问性节点填写、选择、点击并重读状态。验收是本地表单的提交回执和提交后的界面状态。后续覆盖多页面流程、响应式布局和截图证据。[Codex 工具结果类型](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/app-server-protocol/src/protocol/v2/turn_metadata.rs) · [Clone AI 使用说明](../usage/browser-mcp.zh-CN.md)
2. **测试命令会话。** Codex 的 `exec_command` 和 `write_stdin` 通过进程 ID 将启动和获取输出分开。Clone AI 本轮增加 `start_command`、`poll_command`、`stop_command`，复用现有命令白名单与工作区边界。验收涵盖正常或非零退出、超时、终止、句柄隔离和步骤结束后清理。后续将本地开发服务的生命周期交给 Run，支持开发步骤启动后由验收步骤继承。[Codex 执行入口](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs) · [Clone AI 使用说明](../usage/agent-exec-mcp.zh-CN.md)
3. **需求到验收的可追踪交付。** Clone AI 已有 `deliverableStepId`、验收条件和证据器。本轮给 Main Agent 加入当前工作区的验收工具说明，并接入显式 `Approved check: <命令名>`。Kernel 从所有者清单独立实跑并保存退出码。同一需求经真实 Main Agent 和 Worker，错误源码被判失败、正确源码被判完成。下一步把每条需求与变更、命令结果、浏览器观察和输出文件关联，再用跨文件应用验收。[Codex 计划工具](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/tools/handlers/plan.rs) · [Codex 差异跟踪](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/turn_diff_tracker.rs) · [Clone AI 验收器](../../src/core/verification.ts)
4. **macOS 原生电脑操作（远程 guest）。** Swift 助手在专用 macOS VM 或远程 Mac 内以 `--isolated-guest` 运行；它只在该 guest 自己的桌面上提供语义快照、文本输入和按钮操作。不支持共享宿主桌面控制。前台交互仍需要已解锁并授权的 guest 会话；显式用户接管与图像支持仍是后续工作。[Codex 应用授权配置](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/config/src/computer_use.rs) · [Clone AI 使用说明](../usage/computer-use.zh-CN.md) · [OpenAI 应用控制说明](https://learn.chatgpt.com/docs/computer-use)
5. **断开续跑与中途纠正。** Codex App Server 有线程恢复、分叉和回合中断接口。Clone AI 已有持久 Run 和 Journal。下一步将新要求交给正在执行的 Run，保留已验收步骤及批准记录。验收模拟客户端断开与改需求，核对已完成步骤只执行一次，依赖修改能定位。[Codex 线程生命周期](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/app-server/src/request_processors/thread_processor.rs) · [App Server](https://learn.chatgpt.com/docs/app-server)
6. **日常办公交付。** Clone AI 已能读取 Office 与 PDF、查已审核记忆和整理当天工作。下一步先做可复查的文件产物与引用，再为必须在应用里完成的动作接桌面操作。以资料汇总、表格核对和培训 PPT 为三个场景，分别验收生成文件、公式或数值、引用及渲染页面。用合成或可用于评测的任务材料。[现有文档读取能力](../../CHANGELOG.md)
7. **跨上述能力的成本控制。** Codex 把动态工具的描述按需提供，并维护有限上下文。Clone AI 已有 Worker 工具结果总预算和 Main Agent 上下文压缩。优先在真实任务证据中找重复上下文、重复派发和大工具输出。50 道新题做代码效率门禁，原 20 道做质量回归。新功能各有独立的流程验收。[Codex 动态工具](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/tools/handlers/dynamic.rs) · [Clone AI 广度评测](../../benchmark/coding/README.zh-CN.md#广度集与回归集)

## 按真实开发任务扩展覆盖

1. **项目选择与源码定位。** 选定工作区或从桌面默认入口点名 Git 检出后，明确的源码修改可由一个 Worker 执行。Worker 收到用户原文与项目规则，按范围读取和搜索，精确编辑失败时可按报告的附近行号继续定位。脚本化桌面用例已验证从需求到补丁与独立验收的链路。[Codex 文件搜索](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/app-server/src/fuzzy_file_search.rs) · [Clone AI 验证记录](optimizations.zh-CN.md#2026-12-15--限定工作区交付源码按独立验收复评)
2. **跨文件改动与审查。** 将变更限制在任务范围，保留统一差异和逐文件验收结果。以跨 API、服务和前端的权限改动验收，覆盖普通用户、管理员与未登录访问，并提供相对于基线的可审查差异。[Codex 补丁](https://github.com/openai/codex/tree/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/apply-patch) · [Codex 差异跟踪](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/turn_diff_tracker.rs) · [代码审查](https://learn.chatgpt.com/docs/code-review)
3. **可复现的项目测试环境。** 识别实际的 Python 解释器、单测和集成测试入口。按任务隔离依赖、配置与临时服务，保存退出码和失败摘要。验收要覆盖修复前能复现、提交后回归通过、服务缺失时能准确报告三种状态。[Codex 本地环境](https://learn.chatgpt.com/docs/environments/local-environment) · [Codex 远程连接](https://learn.chatgpt.com/docs/remote-connections)
4. **任务级工作树与并行验收。** Clone AI 已在修复通道用独立工作树。为普通开发任务验证工作树创建、暂停、继续、交接与清理。对一批互不依赖的缺陷逐项分派验证，在主任务中汇总通过、失败与阻塞的证据。[Codex Worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees) · [Codex Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
5. **验收状态与发布链路。** 让最终答复引用 Kernel 的可核实状态、改动和测试结果。验收覆盖任务受理后无产物、命令运行中、命令失败、测试通过以及等待用户授权。随后逐段验证构建、CI、测试环境页面和截图证据。[Codex Review 协议](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/app-server-protocol/src/protocol/v2/review.rs) · [Codex Hooks](https://learn.chatgpt.com/docs/hooks)
6. **可复用的日常操作。** 以缺陷跟踪、已登录页面验收、发布状态核对、生成办公交付物为实际流程，核对插件、Skills、MCP、自动化和用户接管各自提供的能力。每个流程要保存能复核的结果。[Codex Browser](https://learn.chatgpt.com/docs/browser) · [Skills 与插件](https://learn.chatgpt.com/docs/skills-and-plugins) · [自动化](https://learn.chatgpt.com/docs/automations)
