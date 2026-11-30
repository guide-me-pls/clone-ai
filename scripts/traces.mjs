#!/usr/bin/env node
/**
 * Failed traces for the repair lane — a maintenance script, not a product CLI.
 *
 * Usage:
 *   npm run traces -- list
 *   npm run traces -- export
 *   npm run traces -- show <runId>
 *   npm run traces -- clear --yes
 *   npm run traces -- cassette --run <runId> --expect pass|fail [--out <file>] [--workspace <dir>]
 *
 * The product surface is the desktop app. This script exists so AGENTS.md rule
 * 4 and a scheduled repair job can export traces after the `clone-ai` command
 * was removed.
 *
 * `cassette` cuts one exported trace into a gate cassette: the plan step as
 * recorded, its evidence, the files its locators point at (relative to
 * `--workspace`), and the verdict the incident deserves. It refuses a trace
 * without an incident, a credential-like field, or an expectation that
 * contradicts an owner label, and it prints the replay verdict so a red
 * cassette is visible before anyone proposes it. The default output lives next
 * to the journal, outside the repository; only a cassette whose content is
 * already public belongs under `benchmark/gate/cassettes/`.
 *
 * 供修复通道使用的失败轨迹——这是维护脚本，不是产品 CLI。
 *
 * 产品界面是桌面 App。保留本脚本，是为了在移除 `clone-ai` 命令后，AGENTS.md
 * 第 4 条与定时修复任务仍能导出轨迹。
 *
 * `cassette` 把一条导出的轨迹剪成门禁磁带：原样记录的计划步骤、它的证据、locator 指向的
 * 文件（相对于 `--workspace`）、以及这次事故应得的判定。没有事故引用、含类似凭据的字段、
 * 或期望与所有者标注相矛盾时，它会拒绝；它还会打印回放判定，让红色磁带在被提出之前就
 * 可见。默认输出写在 Journal 旁边、仓库之外；只有内容已经公开的磁带才属于
 * `benchmark/gate/cassettes/`。
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { exportFailedTraces, listFailedTraces, tracesDirectory } from "../src/audit/failed-traces.ts";
import { buildCassette, CassetteRefused, replayCassette } from "../src/eval/cassette.ts";
import { prepareCloneHome, resolveClonePaths } from "../src/config/clone-home.ts";
import { writeJsonAtomic } from "../src/config/json-file.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";

const USAGE = "Usage: npm run traces -- list | export | show <runId> | clear --yes"
  + " | cassette --run <runId> --expect pass|fail [--out <file>] [--workspace <dir>]";

function flagValue(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : undefined;
}

const args = process.argv.slice(2);
const [action = "list", ...rest] = args;
const paths = resolveClonePaths();
await prepareCloneHome(paths);
const dataDirectory = paths.dataDirectory;

/** Cuts one exported trace into a cassette; every refusal exits 1 and names the field. 把一条导出轨迹剪成磁带；每种拒绝都以 1 退出并点名字段。 */
async function cutCassette() {
  const runId = flagValue(rest, "--run");
  const expect = flagValue(rest, "--expect");
  if (runId === undefined) {
    console.error("traces cassette needs --run <runId>.");
    return 1;
  }
  if (expect !== undefined && expect !== "pass" && expect !== "fail") {
    console.error(`traces cassette: --expect must be "pass" or "fail" (got "${expect}").`);
    return 1;
  }
  const tracePath = `${tracesDirectory(dataDirectory)}/${runId}.json`;
  let trace;
  try {
    trace = JSON.parse(await readFile(tracePath, "utf8"));
  } catch {
    console.error(`No trace for ${runId} at ${tracePath}. Run \`npm run traces -- export\` first.`);
    return 1;
  }
  const workspaceRoot = flagValue(rest, "--workspace");
  let built;
  try {
    built = await buildCassette({
      trace,
      ...(expect === undefined ? {} : { expectedVerdict: expect }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    });
  } catch (error) {
    if (error instanceof CassetteRefused) {
      console.error(`Refused: ${error.message}`);
      return 1;
    }
    throw error;
  }
  const { cassette, notes } = built;
  const out = flagValue(rest, "--out") ?? join(dataDirectory, "cassettes", `${cassette.id}.json`);
  await writeJsonAtomic(out, cassette);
  const replay = await replayCassette(cassette);
  console.log(`Cassette written: ${out}`);
  console.log(`  incident ${cassette.incident.runId} · trace ${cassette.incident.traceId} · ${cassette.incident.date}`);
  console.log(`  expectedVerdict ${cassette.expectedVerdict} (labelSource: ${cassette.labelSource})`);
  console.log(`  replay verdict ${replay.actual}${replay.actual === cassette.expectedVerdict ? " — matches" : " — DIFFERS from the expectation; this cassette is red on the current tree"}`);
  console.log(`  digest ${cassette.digest}`);
  for (const note of notes) console.log(`  note: ${note}`);
  if (!out.startsWith(dataDirectory)) {
    console.log("  warning: written outside the data directory; a cassette committed to the repository must already be public.");
  }
  return 0;
}

async function run() {
  if (action === "--help" || action === "-h" || action === "help") {
    console.log(USAGE);
    return 0;
  }
  if (action === "cassette") return cutCassette();
  if (action === "clear") {
    if (!rest.includes("--yes")) {
      console.error("Refusing to delete traces without --yes.");
      return 1;
    }
    await rm(tracesDirectory(dataDirectory), { recursive: true, force: true });
    console.log("Failed traces cleared.");
    return 0;
  }
  if (action === "show") {
    const runId = rest[0];
    if (runId === undefined) {
      console.error("traces show needs a run id.");
      return 1;
    }
    try {
      console.log(await readFile(`${tracesDirectory(dataDirectory)}/${runId}.json`, "utf8"));
      return 0;
    } catch {
      console.error(`No trace for ${runId}.`);
      return 1;
    }
  }

  const journal = createJournalStore(dataDirectory);
  try {
    if (action === "export") {
      const result = await exportFailedTraces(dataDirectory, journal);
      console.log(`Exported ${result.written.length} trace(s) to ${result.directory}.`);
      return 0;
    }
    if (action !== "list") {
      console.error(`Unknown traces action: ${action}`);
      console.error(USAGE);
      return 1;
    }
    const traces = await listFailedTraces(dataDirectory);
    if (traces.length === 0) {
      console.log("No failed traces. Run `npm run traces -- export` after a failure.");
      return 0;
    }
    for (const trace of traces) {
      console.log(`${trace.runId.slice(0, 8)}  ${trace.kind.padEnd(8)} ${trace.signals.length ? `[${trace.signals.join(", ")}] ` : ""}${trace.title}`);
    }
    return 0;
  } finally {
    journal.close?.();
  }
}

process.exitCode = await run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});
