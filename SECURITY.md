# Security Policy

**English** | [简体中文](#简体中文)

clone-ai executes local tools, reads files and can call configured model and
action endpoints. We take reports about authority, data exposure and execution
boundaries seriously.

## Supported versions

Security fixes are currently applied to the latest commit on `main` and the
newest published Beta tag. The project is pre-1.0 and does not maintain
long-term-support branches.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a security
vulnerability.**

Use GitHub's private vulnerability reporting:

<https://github.com/guide-me-pls/clone-ai/security/advisories/new>

If that form is unavailable, contact the maintainer privately through the
contact method listed on <https://github.com/guide-me-pls>. If no private
channel is available, open a minimal public issue asking for a private channel
without including vulnerability details, exploit steps or affected data.

Please include:

- a concise description and expected impact;
- affected component, file path and commit/version;
- prerequisites and a minimal reproduction or proof of concept;
- whether the issue is already public or known to others;
- an optional suggested fix or mitigation.

Use synthetic data, test accounts and a disposable workspace. Do not access
other people's data, leave persistence behind, disrupt a running service or
test against systems you do not own or have permission to use.

## What is in scope

Examples of security-relevant findings include:

- bypassing path gates, protected locations or symlink checks;
- escaping a declared write scope or risk/capability ceiling;
- invoking a write-capable tool from a read-only step;
- bypassing owner approval or a standing policy;
- turning untrusted external content into unauthorized runtime authority;
- leaking model keys, connector secrets, audit data or private memory;
- bypassing loopback authentication, Origin/Host checks or companion-server
  boundaries;
- escaping the isolated computer-use workspace or MCP capability boundary;
- tampering with audit evidence, receipts or completion verification;
- duplicate or unintended external effects across retries, schedules or crash
  recovery;
- supply-chain issues in project-owned build, packaging or update paths.

## What is usually out of scope

- A model producing an incorrect, biased or hallucinated answer without a
  security-boundary violation.
- Vulnerabilities in a third-party model provider or external service that are
  not caused by clone-ai's integration.
- Attacks that already require arbitrary code execution as the same local OS
  user, unless clone-ai introduces a new privilege or boundary crossing.
- Documented limitations in [README.md](README.md), such as the absence of
  application-layer encryption, complete erasure, macOS Keychain integration or
  best-effort process cancellation, unless the report shows behavior different
  from the documented boundary.

When in doubt, report privately and let the maintainer triage it.

## Handling and disclosure

This is a small Beta project with best-effort security response; there is no
guaranteed response SLA and no bug bounty at this time. Good-faith reports will
be reviewed, credited when requested, and coordinated for disclosure after a
fix or mitigation is available. Please allow reasonable time before publishing
details.

---

## 简体中文

clone-ai 会执行本地工具、读取文件，并可调用已配置的模型与动作端点。我们重视有关权限、
数据暴露和执行边界的安全报告。

### 支持版本

安全修复目前只面向 `main` 最新提交和最新发布的 Beta 标签。项目尚未到 1.0，不维护长期
支持分支。

### 报告漏洞

**不要为安全漏洞创建公开 Issue、Discussion 或 Pull Request。**

请使用 GitHub 私下漏洞报告：

<https://github.com/guide-me-pls/clone-ai/security/advisories/new>

如果该表单不可用，请通过 <https://github.com/guide-me-pls> 主页所列的私下联系方式联系
维护者。如果找不到私下渠道，可创建一个不含漏洞细节、利用步骤或受影响数据的最小公开
Issue，仅请求提供私下联系渠道。

请包含：

- 简明描述和预期影响；
- 受影响组件、文件路径和提交/版本；
- 前置条件和最小复现或概念验证；
- 该问题是否已经公开或已被他人知晓；
- 可选的修复或缓解建议。

请使用合成数据、测试账号和一次性工作区。不要访问他人数据、留下持久化影响、干扰正在
运行的服务，也不要测试不属于你或未经授权的系统。

### 属于安全范围的问题

示例包括：

- 绕过路径闸门、受保护位置或符号链接检查；
- 逃逸声明的写 Scope 或风险/能力上限；
- 在只读步骤中调用可写工具；
- 绕过所有者审批或常设策略；
- 将不受信任的外部内容变成未经授权的运行时权限；
- 泄露模型密钥、连接器凭据、审计数据或私有记忆；
- 绕过 loopback 认证、Origin/Host 检查或 companion-server 边界；
- 逃逸隔离的电脑操作工作区或 MCP 能力边界；
- 篡改审计证据、回执或完成验证；
- 重试、定时任务或崩溃恢复导致重复或非预期的外部效果；
- 项目自身构建、打包或更新链路中的供应链问题。

### 通常不属于安全范围的问题

- 模型给出错误、有偏见或幻觉答案，但没有违反安全边界。
- 第三方模型服务或外部服务自身的漏洞，且不是由 clone-ai 集成导致。
- 已能以同一本地系统用户身份执行任意代码的攻击，除非 clone-ai 引入了新的提权或边界
  跨越。
- [README.zh-CN.md](README.zh-CN.md) 已明确记录的限制，例如没有应用层加密、完整擦除、
  macOS Keychain 集成或仅尽力而为的进程取消，除非报告证明了与文档边界不同的行为。

不确定时请先私下报告，由维护者判断。

### 处理与披露

这是一个小型 Beta 项目，安全响应按尽力而为原则进行，不保证固定响应时限，目前也没有
漏洞赏金。善意的报告会被审查；如有需要可署名。修复或缓解可用后，再协调公开披露。
公开细节前请给项目留出合理时间。
