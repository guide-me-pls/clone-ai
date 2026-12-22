#!/usr/bin/env node
// Report or sweep derived storage under the clone home.
//   node --experimental-strip-types scripts/storage-governance.mjs report [--data-dir DIR] [--json]
//   node --experimental-strip-types scripts/storage-governance.mjs sweep [--dry-run] [--data-dir DIR] [--json]
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { governStorage, inspectStorage } from "../src/storage/storage-governance.ts";

const args = process.argv.slice(2);
const command = args.find((argument) => !argument.startsWith("-")) ?? "report";
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const dataDirectory = resolve(value("data-dir") ?? process.env.CLONE_AI_HOME ?? join(homedir(), ".clone"));

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

if (command === "report") {
  const report = await inspectStorage(dataDirectory);
  if (flag("json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Data directory: ${report.dataDirectory}`);
    console.log(`Total: ${formatBytes(report.totalBytes)}`);
    for (const entry of report.entries) {
      const marker = entry.governed ? "*" : " ";
      console.log(`  ${marker} ${formatBytes(entry.bytes).padStart(9)}  ${String(entry.files).padStart(6)} files  ${entry.name} [${entry.kind}]`);
    }
    console.log("* = swept by the storage policy; others are reported only.");
    console.log(`Policy: checkpoints keep <= ${report.policy.checkpointMaxCount} and <= ${report.policy.checkpointRetentionDays} days; prompt snapshots <= ${report.policy.promptSnapshotMaxFiles}; failed traces <= ${report.policy.failedTraceMaxFiles}; companion.log <= ${formatBytes(report.policy.companionLogMaxBytes)}`);
    if (report.lastSweep !== undefined) {
      console.log(`Last sweep: ${report.lastSweep.at}${report.lastSweep.dryRun ? " (dry-run)" : ""}, reclaimed ${formatBytes(report.lastSweep.reclaimedBytes)}`);
    }
  }
} else if (command === "sweep") {
  const result = await governStorage(dataDirectory, { dryRun: flag("dry-run"), pruneWorkspaceHistory: true });
  if (flag("json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.dryRun ? "Dry-run" : "Sweep"} at ${result.at}: ${result.removed.length} item(s), ${formatBytes(result.reclaimedBytes)} reclaimed`);
    for (const item of result.removed) {
      console.log(`  - ${formatBytes(item.bytes).padStart(9)}  ${item.name} — ${item.reason}`);
    }
    console.log(`Kept: ${result.kept.checkpoints} checkpoint(s), ${result.kept.promptSnapshots} prompt snapshot(s), ${result.kept.failedTraces} failed trace(s); protected checkpoints: ${result.protectedCheckpoints.length}`);
    if (result.companionLog.rotated) console.log("companion.log rotated (tail kept in companion.log.1)");
    if (result.errors.length > 0) {
      for (const error of result.errors) console.error(`error: ${error}`);
      process.exitCode = 1;
    }
  }
} else {
  console.error("usage: scripts/storage-governance.mjs report|sweep [--dry-run] [--data-dir DIR] [--json]");
  process.exit(2);
}
