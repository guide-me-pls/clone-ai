# 存储治理

[English](storage-governance.md) · **简体中文**

Clone AI 在持久数据（Journal、记忆、配置、审计账本、回合记录）之外，还保存派生数据
（工作区检查点、工作区历史、提示词快照、失败轨迹、日志）。派生数据不能无限增长：
Run 终态之后，它的全量工作区检查点不再用于恢复，而每一份都可能超过 100 MB。

## 策略

默认值在 `src/storage/storage-governance.ts`，可用环境变量或清扫的 `policy` 选项覆盖：

| 数据 | 默认 | 动作 |
| --- | --- | --- |
| `checkpoints/` | 最新 ≤ 20 份、≤ 7 天 | 检查点对（`.json` + `.files`）超过 7 天**或**超出最新 20 份即删除。仍被非终态 Run 引用（`subagent.dispatched.workspaceCheckpoint`）的检查点始终保留。 |
| `prompt-snapshots/` | 最新 200 个文件 | 更旧的文件删除 |
| `failed-traces/` | 最新 100 项 | 更旧的条目删除 |
| `companion.log` | 5 MB | copy-truncate 并保留 `.1` 尾部（原地截断，launchd 的 `O_APPEND` 写入继续生效） |
| `workspace-history/` | 现有 90 天台账保留 | `pruneWorkspaceLedger`（自带 blob GC） |
| Journal、记忆、配置、审计、回合记录、`branch-backups/`、`journal-backup-*` | — | 只报告，清扫永不删除 |

环境变量：`CLONE_AI_STORAGE_CHECKPOINT_DAYS`、`CLONE_AI_STORAGE_CHECKPOINT_KEEP`、
`CLONE_AI_STORAGE_PROMPT_SNAPSHOTS`、`CLONE_AI_STORAGE_FAILED_TRACES`、
`CLONE_AI_STORAGE_LOG_MAX_BYTES`、`CLONE_AI_STORAGE_SWEEP_INTERVAL_MS`（默认 6 小时）。

## 命令

```bash
npm run storage -- report
npm run storage -- report --json
npm run storage -- sweep --dry-run
npm run storage -- sweep
```

`--data-dir DIR` 可指向 `~/.clone`（或 `CLONE_AI_HOME`）以外的 clone home。Companion
守护进程也在后台运行同一清扫（启动后 30 秒首轮，之后每 6 小时），并把最近一次结果写入
`<clone-home>/storage-governance.json`。

## HTTP

- `GET /api/storage`——需要鉴权；返回占用报告、策略与最近一次清扫（`StorageReport`）。
- `POST /api/storage/sweep`——需要鉴权；body `{"dryRun": true}` 只报告不删除；不带
  `dryRun` 则执行清扫并返回 `StorageSweepResult`。
