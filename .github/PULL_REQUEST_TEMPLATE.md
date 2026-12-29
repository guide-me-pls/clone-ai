## Summary / 摘要

<!-- What problem does this solve, and what is the user-visible result? -->
<!-- 解决什么问题，用户可见结果是什么？ -->

## Related issue / 关联 Issue

<!-- Closes #... or links to the investigation/trace. -->
<!-- Closes #...，或链接到调查/trace。 -->

## Scope and safety / 范围与安全

<!-- List the areas touched and explain any effect on authority, approvals, write scopes, evidence, storage or external actions. -->
<!-- 列出改动范围，并说明对权限、审批、写 Scope、证据、存储或外部动作的影响。 -->

## Verification / 验证

Commands run and actual results / 已运行命令与实际结果:

```text

```

<!-- Add screenshots or recordings for visible UI changes. Remove secrets and private paths. -->
<!-- 可见 UI 改动请附截图或录屏；移除密钥和私有路径。 -->

## Checklist / 检查清单

- [ ] I read `AGENTS.md` and kept the change focused. / 我已阅读 `AGENTS.md`，并保持改动聚焦。
- [ ] I added or updated regression coverage for behavior changes. / 行为变化已新增或更新回归覆盖。
- [ ] `npm run typecheck`, `npm run lint:tests`, `npm run gate`, and `npm test` pass, or the PR explains what could not run. / 上述检查通过，或已说明无法运行的原因。
- [ ] Reader-facing documentation is updated in both English and Chinese where paired. / 已有中英文配对的读者文档已同步。
- [ ] `CHANGELOG.md` is updated bilingually when appropriate. / 必要时已更新双语 `CHANGELOG.md`。
- [ ] Optimization changes include the required trade-off entry, eval, optimization log, and result entry only when measured positive. / 优化变更包含取舍条目、eval、优化日志；只有实测正向结果才写成果条目。
- [ ] Benchmark runs record command, provider/model/effort, dataset/version/split/seed, scoring parameters, runtime notes, result path, and before/after comparison. / Benchmark 已记录完整调用与对照信息。
- [ ] No secrets, personal data, private paths, or generated build output are included. / 未包含密钥、个人数据、私有路径或构建产物。
