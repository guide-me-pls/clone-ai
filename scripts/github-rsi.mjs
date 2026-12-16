#!/usr/bin/env node
/**
 * Maintenance: parallel verification -> GitHub issues -> gated repair -> PR.
 *
 * Usage:
 *   npm run rsi:github -- [--repo DIR] [--base main] [--dry-run] [--agent-verify]
 *     [--auto-merge] [--no-watch-checks] [--allow-dirty] [--agent ID]
 *     [--max-findings N] [--worktrees-root DIR]
 *
 * The deterministic lanes run concurrently. With --agent-verify, read-only
 * verifier subagents also inspect the implementation in parallel. Findings are
 * deduplicated into safe GitHub issues, repaired in an isolated worktree by the
 * gated repair lane, pushed on a branch, and opened as a draft PR linked to the
 * issues. Auto-merge is opt-in and runs only after checks pass.
 *
 * 维护命令：并行验证 → GitHub issue → 带闸门修复 → PR。
 *
 * 确定性验证通道并发运行。传入 --agent-verify 时，只读验证子 Agent 也会并行检查实现。发现按
 * 指纹去重为脱敏的 GitHub issue，由带闸门修复通道在隔离 worktree 中修复，推送分支并创建关联
 * issue 的草稿 PR。自动合并需显式开启，且只在检查通过后执行。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { runParallelVerification } from "../src/application/parallel-verification.ts";
import { prepareCloneHome, resolveClonePaths } from "../src/config/clone-home.ts";
import { WorkerSettingsStore } from "../src/config/worker-settings.ts";
import {
  buildFindingTrace,
  findingsFromLaneResults,
  fingerprintFinding,
  runGithubIteration,
  runVerificationLanes,
  sanitizeFindingText,
} from "../src/maintenance/github-iteration.ts";
import { runRepairLane } from "../src/repair/repair-lane.ts";
import { prepareAutomationHome } from "./automation-home.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 || args[index + 1] === undefined ? fallback : args[index + 1];
};

const help = [
  "Usage: npm run rsi:github -- [options]",
  "",
  "Options:",
  "  --repo DIR             Repository root (default: current directory)",
  "  --base REF             Base branch (default: main)",
  "  --dry-run              Verify and plan issues without creating anything",
  "  --agent-verify         Also run read-only verifier subagents in parallel",
  "  --auto-merge           Merge the PR after CI checks pass (default: draft PR only)",
  "  --no-watch-checks      Do not wait for PR checks after creating the PR",
  "  --allow-dirty          Allow verification in a dirty working tree",
  "  --agent ID             Worker id passed to the repair lane",
  "  --max-findings N       Maximum findings to track and repair (default: 5)",
  "  --worktrees-root DIR   Directory for repair worktrees",
];

const repo = resolve(value("--repo", process.cwd()));
const base = value("--base", "main");
const maxFindings = Number(value("--max-findings", "5"));
const dryRun = flag("--dry-run");
const agentVerify = flag("--agent-verify") || process.env.CLONE_AI_GITHUB_VERIFY_SUBAGENTS === "1";
const autoMerge = flag("--auto-merge");
const watchChecks = autoMerge || !flag("--no-watch-checks");
const allowDirty = flag("--allow-dirty");
const agentId = value("--agent", undefined);
const worktreesRoot = value("--worktrees-root", undefined);

const DETERMINISTIC_LANES = [
  { id: "tests", title: "Repository tests", command: "npm", args: ["test"] },
  { id: "typecheck", title: "TypeScript typecheck", command: "npm", args: ["run", "typecheck"] },
  { id: "gate", title: "Behavior regression gate", command: "npm", args: ["run", "gate"] },
  { id: "lint-tests", title: "Test lint", command: "npm", args: ["run", "lint:tests"] },
];

const AGENT_CHECKS = [
  {
    id: "loop-termination",
    title: "Loop termination",
    focus:
      "Verify default execution has no model round cap, the model decides when a turn ends, and cancellation, no-progress detection and provider timeouts still stop stalled work. Inspect src/agent/loop.ts, src/workers/native-agent-worker.ts, src/main-agent/native-runtime.ts and related tests.",
  },
  {
    id: "parallel-verification",
    title: "Parallel verification and unified repair",
    focus:
      "Verify read-only verifier work orders run concurrently within capacity, each attempt has independent counters, per-order write scopes allow disjoint write Workers to run concurrently while overlapping scopes serialize, writer lock waits do not consume capacity slots, verify_parallel repairs map checkIds to independent writePaths, per-order scopes narrow Worker grants, and a completed single-file write dispatch withholds verify_parallel in the same turn unless the owner requested review. Inspect the relevant functions in src/core/runtime.ts, src/core/write-scope-lock.ts, src/application/parallel-verification.ts, src/main-agent/tools/verify-parallel.ts, src/main-agent/native-runtime.ts and focused tests; do not audit unrelated runtime sections.",
  },
  {
    id: "github-iteration",
    title: "GitHub issue-to-PR iteration",
    focus:
      "Verify findings are sanitized, deduplicated by stable fingerprint, mapped to issues, passed to the gated repair lane, linked in the PR body, and auto-merge requires green checks. Inspect src/maintenance/github-iteration.ts, scripts/github-rsi.mjs and tests.",
  },
  {
    id: "capacity-and-ui",
    title: "Worker capacity and audit UI",
    focus:
      "Verify macOS reclaimable memory increases worker capacity without removing the reserve, and the audit UI renders verify_parallel with readable labels. Inspect src/core/capacity.ts, src/main-agent/tools/kernel-tools.ts, apps/desktop/ui/tool-format.js and tests.",
  },
];

function agentFindings(report) {
  const out = [];
  for (const check of report.checks) {
    if (check.verdict !== "fail") continue;
    const items = check.findings.length > 0
      ? check.findings
      : [{ severity: "medium", title: `${check.title} failed`, evidence: check.summary }];
    for (const item of items) {
      const title = sanitizeFindingText(item.title, 180);
      if (title.length === 0) continue;
      const area = `agent-verify/${check.id}`;
      const evidence = sanitizeFindingText([
        item.evidence ?? "",
        item.recommendation === undefined ? "" : `Recommendation: ${item.recommendation}`,
        item.paths === undefined || item.paths.length === 0 ? "" : `Paths: ${item.paths.join(", ")}`,
        check.summary.length === 0 ? "" : `Verifier summary: ${check.summary}`,
      ].filter(Boolean).join("\n"));
      out.push({
        fingerprint: fingerprintFinding(area, title),
        laneId: area,
        area,
        title,
        severity: item.severity,
        evidence,
      });
    }
  }
  return out;
}

async function main() {
  if (flag("--help") || flag("-h")) {
    console.log(help.join("\n"));
    return 0;
  }
  if (!Number.isInteger(maxFindings) || maxFindings < 1) {
    console.error("--max-findings must be a positive integer.");
    return 1;
  }

  const ownerPaths = resolveClonePaths();
  const automation = await prepareAutomationHome({
    repoRoot: repo,
    purpose: "github-rsi",
    ownerDirectory: ownerPaths.dataDirectory,
  });
  const paths = resolveClonePaths({ dataDirectory: automation.dataDirectory });
  await prepareCloneHome(paths);
  console.log(`Automation home: ${paths.dataDirectory}${automation.seeded.length === 0 ? "" : ` (seeded ${automation.seeded.join(", ")})`}`);

  const report = await runGithubIteration({
    repo,
    base,
    dataDirectory: paths.dataDirectory,
    dryRun,
    autoMerge,
    watchChecks,
    allowDirty,
    maxFindings,
    async verify() {
      console.log("[github-rsi] running deterministic verification lanes in parallel");
      const lanes = await runVerificationLanes(DETERMINISTIC_LANES, { cwd: repo, concurrency: 3 });
      for (const lane of lanes) {
        console.log(`  ${lane.status === 0 ? "PASS" : `FAIL (${lane.status})`} ${lane.id} · ${Math.round(lane.durationMs / 100) / 10}s`);
      }
      const combined = findingsFromLaneResults(lanes, maxFindings);
      let agentVerification;
      if (agentVerify) {
        console.log("[github-rsi] running read-only verification subagents in parallel");
        const settings = await new WorkerSettingsStore(paths.legacyAgentsFile).get();
        const verified = await runParallelVerification({
          dataDirectory: paths.dataDirectory,
          workspacePath: repo,
          objective: "Independently verify Clone AI's agent implementation, tests, capacity logic, audit UI and GitHub iteration loop.",
          checks: AGENT_CHECKS,
          settings,
        });
        agentVerification = {
          runId: verified.verificationRunId,
          status: verified.verificationRunStatus,
          checks: verified.checks.map((check) => ({
            id: check.id,
            title: check.title,
            verdict: check.verdict,
            summary: sanitizeFindingText(check.summary, 1_000),
          })),
        };
        for (const check of verified.checks) {
          console.log(`  ${check.verdict.toUpperCase()} ${check.id} · ${check.title}`);
        }
        const unique = new Map(combined.map((item) => [item.fingerprint, item]));
        for (const item of agentFindings(verified)) unique.set(item.fingerprint, item);
        return { lanes, findings: [...unique.values()].slice(0, maxFindings), agentVerification };
      }
      return { lanes, findings: combined };
    },
    async repair({ findings, reportDirectory }) {
      const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
      const tracesRoot = join(reportDirectory, `finding-traces-${stamp}-${process.pid}`);
      await mkdir(join(tracesRoot, "failed-traces"), { recursive: true });
      for (const finding of findings) {
        const trace = buildFindingTrace(finding);
        await writeFile(join(tracesRoot, "failed-traces", `${trace.runId}.json`), `${JSON.stringify(trace, null, 2)}\n`, "utf8");
      }
      const repaired = await runRepairLane({
        dataDirectory: paths.dataDirectory,
        tracesDirectory: tracesRoot,
        repo,
        base,
        maxTraces: findings.length,
        ...(agentId === undefined ? {} : { agentId }),
        ...(worktreesRoot === undefined ? {} : { worktreesRoot: resolve(worktreesRoot) }),
        log: (message) => console.log(`[github-rsi repair] ${message}`),
      });
      if (repaired.status === "fixed") {
        return {
          status: "fixed",
          branch: repaired.branch,
          ...(repaired.commit === undefined ? {} : { commit: repaired.commit }),
          ...(repaired.changed === undefined ? {} : { changed: repaired.changed }),
          reportPath: repaired.reportPath,
        };
      }
      return {
        status: "failed",
        ...(repaired.branch === undefined ? {} : { branch: repaired.branch }),
        error: repaired.error ?? repaired.failedGate ?? repaired.status,
        reportPath: repaired.reportPath,
      };
    },
    log: (message) => console.log(`[github-rsi] ${message}`),
  });

  console.log(`Status: ${report.status}`);
  if (report.issueError !== undefined) console.log(`Issue tracking error: ${report.issueError}`);
  if (report.prUrl !== undefined) console.log(`PR: ${report.prUrl}`);
  if (report.branch !== undefined) console.log(`Branch: ${report.branch}`);
  if (report.patchPath !== undefined) console.log(`Patch: ${report.patchPath}`);
  console.log(`Report: ${report.reportPath}`);
  return report.status === "repair-failed"
    || report.status === "patch-only"
    || report.status === "pr-checks-failed"
    || report.status === "merge-failed"
    ? 1
    : 0;
}

process.exitCode = await main().catch((error) => {
  console.error(`[github-rsi] ${error instanceof Error ? error.message : String(error)}`);
  return 1;
});
