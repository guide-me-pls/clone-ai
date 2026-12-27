#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(HERE, "manifest.json");

function usage() {
  return [
    "Usage:",
    "  node --experimental-strip-types benchmark/doctranslate/check.mjs \\",
    "    --checkpoint <ID> --worktree <path> [--json]",
    "  node --experimental-strip-types benchmark/doctranslate/check.mjs \\",
    "    --all --worktree <path> [--json]",
  ].join("\n");
}

function parseArgs(argv) {
  const args = { checkpoint: "", all: false, worktree: "", json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--all") args.all = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--checkpoint" || arg === "--worktree") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
      args[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith("--checkpoint=")) args.checkpoint = arg.slice("--checkpoint=".length);
    else if (arg.startsWith("--worktree=")) args.worktree = arg.slice("--worktree=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function loadManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

function checkerModulePath(task) {
  const base = resolve(HERE, task.checker);
  return `${base}.mjs`;
}

async function runCheckpoint(task, worktree) {
  const modulePath = checkerModulePath(task);
  const declaredIds = task.checks.map((check) => check.id);
  if (!existsSync(modulePath)) {
    return {
      checkpoint: task.id,
      passed: false,
      checks: task.checks.map((check) => ({
        id: check.id,
        group: check.group,
        kind: check.kind,
        passed: false,
        detail: `checker not implemented: ${task.checker}.mjs`,
      })),
    };
  }
  let result;
  try {
    const mod = await import(pathToFileURL(modulePath).href);
    if (typeof mod.run !== "function") throw new Error("checker module must export run()");
    result = await mod.run({ checkpoint: task.id, worktree: resolve(worktree), checks: task.checks });
  } catch (error) {
    return {
      checkpoint: task.id,
      passed: false,
      checks: task.checks.map((check) => ({
        id: check.id,
        group: check.group,
        kind: check.kind,
        passed: false,
        detail: `checker error: ${error?.message || String(error)}`,
      })),
    };
  }
  const byId = new Map((result?.checks || []).map((check) => [check.id, check]));
  const checks = task.checks.map((check) => {
    const found = byId.get(check.id);
    if (!found) {
      return {
        id: check.id,
        group: check.group,
        kind: check.kind,
        passed: false,
        detail: "check not reported by checker",
      };
    }
    return {
      id: check.id,
      group: check.group,
      kind: check.kind,
      passed: Boolean(found.passed),
      detail: String(found.detail ?? ""),
    };
  });
  for (const id of byId.keys()) {
    if (!declaredIds.includes(id)) {
      checks.push({
        id,
        group: "unknown",
        kind: "unknown",
        passed: false,
        detail: "check id not declared in manifest",
      });
    }
  }
  return { checkpoint: task.id, passed: checks.every((check) => check.passed), checks };
}

function printHuman(report) {
  const rows = report.checkpoints || [report];
  for (const row of rows) {
    console.log(`${row.checkpoint}: ${row.passed ? "PASS" : "FAIL"}`);
    for (const check of row.checks) {
      const detail = check.detail ? ` — ${String(check.detail).replace(/\s+/g, " ").slice(0, 240)}` : "";
      console.log(`  [${check.passed ? "PASS" : "FAIL"}] ${check.id}${detail}`);
    }
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`check: ${error.message}`);
    console.error(usage());
    process.exit(1);
  }
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!args.worktree) {
    console.error("check: --worktree is required");
    console.error(usage());
    process.exit(1);
  }
  if (!args.all && !args.checkpoint) {
    console.error("check: --checkpoint <ID> or --all is required");
    console.error(usage());
    process.exit(1);
  }
  if (args.all && args.checkpoint) {
    console.error("check: --all and --checkpoint are mutually exclusive");
    process.exit(1);
  }
  const manifest = loadManifest();
  let tasks;
  if (args.all) {
    tasks = manifest.tasks;
  } else {
    const task = manifest.tasks.find((item) => item.id === args.checkpoint);
    if (!task) {
      console.error(`check: unknown checkpoint: ${args.checkpoint}`);
      process.exit(1);
    }
    tasks = [task];
  }
  const checkpoints = [];
  for (const task of tasks) {
    checkpoints.push(await runCheckpoint(task, args.worktree));
  }
  const passed = checkpoints.every((row) => row.passed);
  const report = args.all
    ? { worktree: resolve(args.worktree), passed, checkpoints }
    : { worktree: resolve(args.worktree), ...checkpoints[0] };
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printHuman(report);
  process.exit(passed ? 0 : 1);
}

main();
