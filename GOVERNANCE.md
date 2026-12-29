# Governance

**English** | [简体中文](#简体中文)

## Current model

clone-ai is an open-source Beta project. For now it uses a **single-maintainer,
maintainer-final model**:

- The repository owner, currently [`@guide-me-pls`](https://github.com/guide-me-pls),
  is the only maintainer and has final responsibility for merging, releases,
  security handling and scope decisions.
- Contributors and reviewers provide proposals, code, tests, documentation and
  review feedback. Their input is important, but there is no elected voting body
  yet.
- There is no guarantee of a response time, review turnaround or release
  schedule. The project is developed alongside the maintainer's other work.

This model is intentional during Beta, not a claim that one person is the long-term
limit. The goal is to grow trusted co-maintainers as the contributor base grows.

## How decisions are made

- **Small fixes and documentation:** decided in the pull request or issue.
- **Behavior or API changes:** discussed publicly in an issue or pull request,
  then accepted or rejected by the maintainer with the reason recorded where
  practical.
- **Optimization changes:** must follow [`AGENTS.md`](AGENTS.md), including a
  trade-off entry with a reversal condition, an eval and an optimization log.
- **Security and conduct reports:** handled privately under
  [`SECURITY.md`](SECURITY.md) and [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- **Scope and release decisions:** the maintainer may decline changes that
  weaken safety boundaries, make Beta claims unsupported or create maintenance
  burden without a clear owner.

Disagreement is welcome when it is specific and evidence-based. A decision may be
reopened when new tests, benchmarks, incident evidence or implementation
constraints change the trade-off.

## Roles and becoming a maintainer

### Contributor

Anyone who submits an issue, test, documentation change, benchmark, review or
code contribution under the project rules.

### Reviewer

A trusted contributor who regularly gives useful, respectful review feedback.
Reviewers do not receive merge rights automatically.

### Maintainer

A maintainer can triage issues, review and merge pull requests, manage labels,
handle releases and participate in private security handling.

The project will add a co-maintainer when a contributor has demonstrated:

- sustained, high-quality contributions over time;
- sound judgment about the project's safety boundaries and evidence rules;
- respectful collaboration and reliable follow-through;
- willingness to own an area long-term, not only land a one-off change.

The current maintainer will propose new maintainers publicly or privately,
document the scope of their access, and add them to repository permissions.
Until that happens, do not assume a contributor or reviewer speaks for the
project.

## Releases and changes

- `main` is the integration branch; changes are expected to pass CI and the
  checks in [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Release tags are created by the maintainer. Beta releases do not promise API
  or storage compatibility unless a release note says otherwise.
- Noteworthy changes are recorded in [`CHANGELOG.md`](CHANGELOG.md) in English
  and Chinese.
- Architecture and optimization decisions live in `docs/architecture/` and
  `docs/engineering/` so future readers can understand why a choice exists and
  when it should be reversed.

## Bus-factor and continuity

Single-maintainer projects carry real continuity risk. The current mitigations
are:

- the permissive [MIT License](LICENSE), which allows forks and independent
  maintenance;
- local-first, documented data formats and a repository that can be built and
  tested without a hosted service;
- deterministic tests, regression gates, reproducible benchmark records and
  explicit trade-off logs;
- a documented path for contributors to become reviewers and co-maintainers.

The long-term goal is a small group of trusted maintainers with shared context
for security, runtime, desktop and evaluation areas.

## Changing this document

Governance changes use the same pull-request process as code changes. While the
project is under single-maintainer governance, the current maintainer approves
the change; once co-maintainers exist, the change should be discussed publicly
and approved by the maintainer group.

---

## 简体中文

### 当前模式

clone-ai 是一个开源 Beta 项目，目前采用**单人维护者、维护者最终决定**模式：

- 仓库所有者（当前为 [`@guide-me-pls`](https://github.com/guide-me-pls)）是唯一
  维护者，对合并、发布、安全处理和范围决策承担最终责任。
- 贡献者和审查者提供方案、代码、测试、文档和审查意见；这些输入很重要，但目前没有
  选举产生的投票机构。
- 项目不保证固定响应时间、审查周期或发布节奏。项目与维护者的其他工作并行推进。

这种模式是 Beta 阶段的现实选择，不意味着项目长期只由一个人维护。目标是在贡献者群体
成长后，逐步增加可信的共同维护者。

### 如何做决定

- **小型修复和文档：** 在 PR 或 Issue 中决定。
- **行为或 API 变更：** 先公开讨论，再由维护者接受或拒绝；条件允许时记录理由。
- **优化变更：** 必须遵守 [`AGENTS.md`](AGENTS.md)，包括带推翻条件的取舍条目、eval 和
  优化日志。
- **安全与行为准则报告：** 按 [`SECURITY.md`](SECURITY.md) 和
  [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) 私下处理。
- **范围与发布决策：** 对削弱安全边界、缺乏证据的 Beta 宣称，或没有明确负责人且会增加
  维护负担的改动，维护者可以拒绝。

欢迎有具体依据的不同意见。当新的测试、benchmark、事故证据或实现约束改变取舍时，可以
重新讨论已有决定。

### 角色与成为维护者

#### 贡献者

按项目规则提交 Issue、测试、文档、benchmark、审查意见或代码的人。

#### 审查者

持续提供有用且尊重的审查反馈的可信贡献者。审查者不会自动获得合并权限。

#### 维护者

维护者可以分诊 Issue、审查并合并 PR、管理标签、参与发布，并处理私下安全报告。

当贡献者在较长时间内持续表现出以下条件时，项目会增加共同维护者：

- 持续、高质量的贡献；
- 对项目安全边界和证据规则有可靠判断；
- 尊重他人、稳定跟进而非只提交一次性改动；
- 愿意长期负责某个领域。

当前维护者会公开或私下提出新维护者人选，记录权限范围，并授予仓库权限。在此之前，不要
默认贡献者或审查者代表整个项目。

### 发布与变更

- `main` 是集成分支；变更应通过 CI 和 [`CONTRIBUTING.md`](CONTRIBUTING.md) 中的检查。
- 发布标签由维护者创建。除非发布说明明确承诺，Beta 版本不保证 API 或存储兼容性。
- 重要变化以中英文记录在 [`CHANGELOG.md`](CHANGELOG.md)。
- 架构和优化决定保存在 `docs/architecture/` 与 `docs/engineering/`，让后来者理解为什么
  这样选择，以及何时应当推翻。

### Bus factor 与连续性

单人维护项目确实存在连续性风险。目前的缓解方式包括：

- [MIT License](LICENSE) 允许 fork 和独立维护；
- 数据格式本地优先且有文档，仓库不依赖托管服务即可构建和测试；
- 确定性测试、回归门禁、可复现 benchmark 记录和明确的取舍日志；
- 明确的贡献者成长为审查者和共同维护者的路径。

长期目标是形成一个由多人组成、覆盖安全、Runtime、桌面端和评测领域的可信维护者小组。

### 修改本文件

治理变更与代码变更使用相同的 Pull Request 流程。在单人维护阶段，由当前维护者批准；
拥有共同维护者后，应先公开讨论，并由维护者小组批准。
