# Storage governance

**English** · [简体中文](storage-governance.zh-CN.md)

Clone AI keeps durable data (the Journal, memory, config, audit ledger, turn
records) beside derived data (workspace checkpoints, workspace history, prompt
snapshots, failed traces, logs). Derived data must not grow forever: after a
run is terminal, its full-workspace checkpoint is no longer needed for
recovery, yet each one can be 100+ MB.

## Policy

The defaults live in `src/storage/storage-governance.ts` and can be overridden
by environment variables or a sweep's `policy` option:

| Data | Default | Action |
| --- | --- | --- |
| `checkpoints/` | ≤ 20 newest, ≤ 7 days | A checkpoint pair (`.json` + `.files`) is deleted when it is older than 7 days **or** beyond the newest 20. Checkpoints referenced by a non-terminal run (`subagent.dispatched.workspaceCheckpoint`) are always kept. |
| `prompt-snapshots/` | newest 200 files | older files are deleted |
| `failed-traces/` | newest 100 entries | older entries are deleted |
| `companion.log` | 5 MB | copy-truncated to a `.1` tail (in place, so launchd's `O_APPEND` writer keeps logging) |
| `workspace-history/` | existing 90-day ledger retention | `pruneWorkspaceLedger` (its own blob GC) |
| Journal, memory, config, audit, turn records, `branch-backups/`, `journal-backup-*` | — | reported only, never deleted by the sweep |

Environment overrides: `CLONE_AI_STORAGE_CHECKPOINT_DAYS`,
`CLONE_AI_STORAGE_CHECKPOINT_KEEP`, `CLONE_AI_STORAGE_PROMPT_SNAPSHOTS`,
`CLONE_AI_STORAGE_FAILED_TRACES`, `CLONE_AI_STORAGE_LOG_MAX_BYTES`, and
`CLONE_AI_STORAGE_SWEEP_INTERVAL_MS` (default 6 h).

## Commands

```bash
npm run storage -- report
npm run storage -- report --json
npm run storage -- sweep --dry-run
npm run storage -- sweep
```

`--data-dir DIR` targets a clone home other than `~/.clone` (or
`CLONE_AI_HOME`). The companion daemon runs the same sweep in the background
(first pass 30 s after start, then every 6 h) and records the last result in
`<clone-home>/storage-governance.json`.

## HTTP

- `GET /api/storage` — authenticated; returns the usage report, policy and last
  sweep (`StorageReport`).
- `POST /api/storage/sweep` — authenticated; body `{"dryRun": true}` reports
  without deleting; without `dryRun` it sweeps and returns `StorageSweepResult`.
