# Contributing to clone-ai

**English** | [简体中文](#简体中文)

Thank you for considering a contribution to clone-ai. The project is currently
in Beta and maintained in the open by a small, mostly single-person team.
High-signal bug reports, reproducible tests, documentation fixes, benchmark
improvements and focused pull requests are all valuable.

By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Security issues must be reported privately as described in [SECURITY.md](SECURITY.md),
not opened as public issues.

## Before you start

1. Read [README.md](README.md), [AGENTS.md](AGENTS.md), and the relevant guide
   under [`docs/`](docs/).
2. Search existing issues and pull requests before opening a new one.
3. Open an issue first for substantial behavior, API, permission, storage or UI
   changes. Small documentation and test corrections can go directly to a PR.
4. Use English or 简体中文. Bilingual documentation is preferred where a reader
   document already has an English/Chinese pair.
5. Never include real credentials, personal data, private keys, customer data
   or unredacted local paths in issues, logs, fixtures or commits.

## What to contribute

- Reproducible bug reports with the smallest useful fixture and exact commands.
- Regression tests for behavior that is currently broken or underspecified.
- Documentation corrections, translations, diagrams and usage examples.
- Benchmark and evaluation assets with provenance, dataset metadata and a
  recordable command.
- UI, accessibility, desktop packaging and developer-experience improvements.
- Security hardening. Report exploitable findings privately first.

### Core-agent correctness fixes

Per [`AGENTS.md`](AGENTS.md) §4, correctness bugs in the agent itself are fixed
through Clone AI's own repair lane rather than by hand-writing a patch. If you
find such a bug, open an issue or discuss it with the maintainer before writing
a fix. Tests, documentation, benchmarks and UI contributions remain welcome,
and spelling/documentation errors are handled as normal fixes.

## Development setup

Requirements:

- Node.js 26 or newer and npm.
- Git.
- Python 3.12 and a local `.venv` when running Python-related tests.
- For the desktop app: Xcode Command Line Tools on Apple Silicon macOS, or the
  Tauri prerequisites on Windows.

```bash
git clone https://github.com/guide-me-pls/clone-ai.git
cd clone-ai
npm install --ignore-scripts

python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
```

The core runtime runs TypeScript directly through Node's type stripping; there
is no separate build step for tests.

## Checks

Run the checks relevant to your change before opening a pull request:

```bash
npm run typecheck
npm run lint:tests
npm run gate
npm test
```

Useful focused checks:

```bash
node --experimental-strip-types --test test/<name>.test.ts
npm run eval:audit
npm run product:check
npm run browser:e2e -- --out /private/tmp/clone-ai-browser-check
```

`npm test` opens loopback HTTP servers and uses filesystem watchers. If your
environment blocks local sockets, run the suite outside that restricted sandbox;
that is an environment limitation, not a project failure.

## Project rules for changes

- **Keep the safety model intact.** The Kernel owns authority, state, evidence
  and completion. Do not bypass per-call capability checks, path gates, write
  scopes, risk ceilings, approvals or evidence verification.
- **Optimization changes need the full record.** Add a trade-off entry in
  `docs/architecture/trade-offs.md` and its Chinese pair before implementation,
  add or update an eval that distinguishes before from after, record the
  execution chain in `docs/engineering/optimizations.md`, and add a bilingual
  `CHANGELOG.md` entry. Only measured improvements get an entry in
  `docs/engineering/optimization-results.md`.
- **Benchmark runs must be reproducible.** Record command, provider/model/effort,
  dataset/version/split/seed, scoring parameters, runtime notes, result path and
  before/after comparison. See
  [`docs/engineering/benchmark-protocol.md`](docs/engineering/benchmark-protocol.md).
- **Update documentation with behavior.** If a reader-facing document has a
  Chinese pair, keep both sides aligned. Update the bilingual `CHANGELOG.md`
  for notable changes.
- **Keep changes focused.** Avoid unrelated refactors in a bug-fix or feature
  pull request. Preserve pre-existing worktree changes you did not author.

## Pull requests

A good pull request:

- explains the problem, the user-visible result and the scope of the change;
- links the relevant issue or trace;
- states which checks ran and includes their actual results;
- includes regression coverage for behavior changes;
- updates documentation and `CHANGELOG.md` when appropriate;
- contains no secrets, generated build output or unrelated formatting churn.

Use a draft PR for work in progress. Reviews are best-effort while the project
has one maintainer; there is no guaranteed response SLA. Clear, small,
self-contained changes are reviewed fastest.

## License

clone-ai is released under the [MIT License](LICENSE). By submitting a
contribution, you agree that it is provided under the same license.

---

## 简体中文

感谢你愿意为 clone-ai 做贡献。项目目前处于 Beta 阶段，由一个小型、目前以单人为主的
团队公开维护。高质量的缺陷报告、可复现测试、文档修正、评测改进和聚焦的 Pull Request
都非常有价值。

参与本项目即表示你同意遵守[行为准则](CODE_OF_CONDUCT.md)。安全问题必须按
[SECURITY.md](SECURITY.md) 私下报告，不要直接创建公开 Issue。

### 开始之前

1. 阅读 [README.zh-CN.md](README.zh-CN.md)、[AGENTS.md](AGENTS.md) 和 `docs/`
   下的相关文档。
2. 创建 Issue 或 PR 前先搜索已有内容，避免重复。
3. 涉及行为、API、权限、存储或 UI 的较大变更，请先开 Issue 讨论；小型文档和测试修正
   可以直接提交 PR。
4. 可以使用英文或简体中文。已有中英文成对的读者文档，请尽量同步两边。
5. 不要在 Issue、日志、夹具或提交里包含真实凭据、个人数据、私钥、客户数据或未脱敏的
   本机路径。

### 可以贡献什么

- 带最小复现夹具和明确命令的缺陷报告。
- 针对当前失败或边界不清行为的回归测试。
- 文档纠错、翻译、图示和使用示例。
- 带来源说明、数据集元数据和可复现命令的 benchmark / 评测资产。
- UI、无障碍、桌面打包和开发者体验改进。
- 安全加固。可利用漏洞请先私下报告。

### 核心 Agent 的正确性修复

根据 [`AGENTS.md`](AGENTS.md) 第 4 节，Agent 自身的正确性缺陷通过 Clone AI 自己的
修复通道产出补丁，而不是手工编写修复。发现这类问题时，请先开 Issue 或与维护者讨论，
再决定修复路径。测试、文档、benchmark 和 UI 贡献仍然欢迎；拼写和文档错误按普通修复处理。

### 开发环境

要求：

- Node.js 26 或更高版本，以及 npm。
- Git。
- 运行 Python 相关测试时需要 Python 3.12 和本地 `.venv`。
- 桌面端需要 Apple Silicon macOS 上的 Xcode Command Line Tools，或 Windows 上的
  Tauri 构建依赖。

```bash
git clone https://github.com/guide-me-pls/clone-ai.git
cd clone-ai
npm install --ignore-scripts

python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
```

核心运行时通过 Node 的类型擦除直接运行 TypeScript，测试不需要单独的构建步骤。

### 验证命令

提交 PR 前运行与你的改动相关的检查：

```bash
npm run typecheck
npm run lint:tests
npm run gate
npm test
```

常用聚焦检查：

```bash
node --experimental-strip-types --test test/<name>.test.ts
npm run eval:audit
npm run product:check
npm run browser:e2e -- --out /private/tmp/clone-ai-browser-check
```

`npm test` 会监听本地回环 HTTP 并使用文件监听。如果受限沙箱禁止本地套接字，请改在正常
本地环境运行；那是环境限制，不是项目本身失败。

### 变更规则

- **保持安全模型完整。** Kernel 拥有权限、状态、证据和完成判定。不要绕开逐次调用的能力
  检查、路径闸门、写 Scope、风险上限、审批或证据验证。
- **优化变更必须留下完整记录。** 实现前在 `docs/architecture/trade-offs.md` 及其中文
  对应文件增加取舍条目；增加或更新能区分前后差异的 eval；在
  `docs/engineering/optimizations.md` 记录执行链路；并更新双语 `CHANGELOG.md`。
  只有实测有效的优化才写入 `docs/engineering/optimization-results.md`。
- **Benchmark 必须可复现。** 记录命令、Provider/模型/强度、数据集/版本/切分/种子、
  评分参数、运行时备注、结果路径和前后对比。见
  [`docs/engineering/benchmark-protocol.zh-CN.md`](docs/engineering/benchmark-protocol.zh-CN.md)。
- **行为变化同步文档。** 若读者文档有中文配对，请保持两边一致；重要变化更新双语
  `CHANGELOG.md`。
- **保持改动聚焦。** 不在缺陷修复或功能 PR 中夹带无关重构；不要覆盖工作区中已有的、
  并非你写的改动。

### Pull Request

一个好的 PR 应说明：问题、用户可见结果和改动范围；关联 Issue 或 trace；列出实际运行过的
检查及结果；为行为变化提供回归覆盖；必要时更新文档和 `CHANGELOG.md`；且不包含密钥、
构建产物或无关格式改动。

进行中的工作请使用 Draft PR。项目目前只有一名维护者，审查按尽力而为原则进行，不承诺固定
响应时限；清晰、小而独立的改动通常最快得到处理。

### 许可证

clone-ai 使用 [MIT License](LICENSE)。提交贡献即表示你同意以相同许可证提供该贡献。
