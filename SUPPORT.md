# Support

**English** | [简体中文](#简体中文)

clone-ai is a Beta project maintained on a best-effort basis. There is no
commercial support SLA.

## First look here

- [README.md](README.md) — product scope, capabilities, safety boundaries and
  limitations.
- [Local setup](docs/usage/local-setup.md) — build, run and configure the
  desktop app.
- [Runtime architecture and route](docs/runtime-architecture-and-route.md) —
  architecture and current route.
- [Evaluation methodology](docs/engineering/eval-methodology.md) — how eval and
  benchmark claims are judged.
- [Release gate](docs/engineering/release-gate.md) — when a benchmark run can
  support a release claim.

## Where to ask

- **Reproducible bug:** open a GitHub bug report and include the exact version,
  environment, steps, expected result and redacted logs.
- **Feature idea or design question:** open a feature request describing the
  problem and constraints before prescribing an implementation.
- **Documentation or usage confusion:** open an issue naming the document and
  the confusing section, or send a focused documentation PR.
- **Security vulnerability:** report privately according to
  [SECURITY.md](SECURITY.md). Do not use the public tracker.
- **Code of Conduct incident:** follow the private reporting guidance in
  [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Before posting logs, remove API keys, tokens, credentials, personal data,
private paths and message contents. When reporting local behavior, include:

- clone-ai commit/tag and operating system;
- Node.js version and whether the desktop app or source checkout is running;
- model/provider type without credentials;
- minimal reproduction and actual versus expected behavior;
- relevant sanitized error output.

Do not ask for private troubleshooting through the security reporting form
unless the issue is actually security-relevant.

---

## 简体中文

clone-ai 是 Beta 项目，支持按尽力而为原则提供，不提供商业支持 SLA。

### 先看这里

- [README.zh-CN.md](README.zh-CN.md) —— 产品范围、能力、安全边界和已知限制。
- [本地设置](docs/usage/local-setup.zh-CN.md) —— 构建、运行和配置桌面应用。
- [Runtime 架构与路线](docs/runtime-architecture-and-route.zh-CN.md) —— 架构与当前路线。
- [评测方法](docs/engineering/eval-methodology.zh-CN.md) —— 如何判断 eval 与 benchmark
  主张。
- [发布门禁](docs/engineering/release-gate.zh-CN.md) —— 什么情况下 benchmark 结果可支持
  发布结论。

### 在哪里提问

- **可复现缺陷：** 创建 GitHub 缺陷报告，写明精确版本、环境、步骤、预期结果和已脱敏日志。
- **功能想法或设计问题：** 先描述问题和约束，再讨论实现方案。
- **文档或使用疑问：** 创建 Issue 指出文档与令人困惑的段落，或提交聚焦的文档 PR。
- **安全漏洞：** 按 [SECURITY.md](SECURITY.md) 私下报告，不要使用公开跟踪器。
- **行为准则事件：** 按 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) 中的私下报告指引处理。

发布日志前，请移除 API Key、token、凭据、个人数据、私有路径和消息内容。报告本地行为时
请提供：

- clone-ai 提交/标签与操作系统；
- Node.js 版本，以及运行的是桌面应用还是源码；
- 模型/Provider 类型，不要提供凭据；
- 最小复现，以及实际与预期行为；
- 相关的脱敏错误输出。

除非问题确实与安全相关，否则不要通过安全报告表单寻求普通问题排查。
