/**
 * GitHub iteration around the gated repair lane.
 *
 * Verification lanes run in parallel and produce structured findings. Each
 * distinct finding is deduplicated by a stable fingerprint, tracked in a
 * sanitized GitHub issue, and handed to the isolated repair lane. When the
 * repair succeeds, its branch is pushed and linked to the issues in a PR.
 * Auto-merge stays opt-in.
 *
 * 围绕带闸门修复通道的 GitHub 迭代。
 *
 * 验证通道并行运行并产出结构化发现。每条独立发现按稳定指纹去重，写入脱敏的 GitHub issue，
 * 再交给隔离修复通道。修复成功后推送分支，并在 PR 中关联 issue。自动合并需显式开启。
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { FailedTrace } from "../audit/failed-traces.ts";
import { redactMemoryPii } from "../memory/memory-hygiene.ts";
import { runCommand, type CommandRunner } from "../repair/worktree.ts";

export interface VerificationLane {
  id: string;
  title: string;
  command: string;
  args: readonly string[];
}

export interface VerificationLaneResult {
  id: string;
  title: string;
  command: string;
  args: string[];
  status: number;
  output: string;
  durationMs: number;
}

export interface VerificationFinding {
  fingerprint: string;
  laneId: string;
  area: string;
  title: string;
  severity: "high" | "medium" | "low";
  evidence: string;
}

export interface GithubIssueRef {
  fingerprint: string;
  action: "created" | "reused" | "would-create";
  number?: number;
  url?: string;
  title: string;
  body: string;
}

export interface RepairIterationResult {
  status: "fixed" | "failed";
  branch?: string;
  commit?: string;
  changed?: string[];
  error?: string;
  reportPath?: string;
}

export interface GithubIterationReport {
  status: "clean" | "dry-run" | "repair-failed" | "patch-only" | "pr-created" | "pr-checks-failed" | "merge-failed" | "merged";
  generatedAt: string;
  repo: string;
  base: string;
  lanes: VerificationLaneResult[];
  agentVerification?: {
    runId: string;
    status: string;
    checks: Array<{ id: string; title: string; verdict: string; summary: string }>;
  };
  findings: VerificationFinding[];
  issues: GithubIssueRef[];
  issueError?: string;
  repair?: RepairIterationResult;
  branch?: string;
  prUrl?: string;
  patchPath?: string;
  error?: string;
  reportPath?: string;
}

export interface GithubIterationOptions {
  repo: string;
  base?: string;
  dataDirectory: string;
  dryRun?: boolean;
  autoMerge?: boolean;
  watchChecks?: boolean;
  allowDirty?: boolean;
  maxFindings?: number;
  findings?: VerificationFinding[];
  verify?: () => Promise<{
    lanes: VerificationLaneResult[];
    findings: VerificationFinding[];
    agentVerification?: GithubIterationReport["agentVerification"];
  }>;
  repair?: (input: { findings: VerificationFinding[]; issues: GithubIssueRef[]; reportDirectory: string }) => Promise<RepairIterationResult>;
  run?: CommandRunner;
  now?: Date;
  log?: (message: string) => void;
}

const MAX_EVIDENCE_CHARS = 4_000;
const MAX_ISSUE_BODY_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 16_000;
const MARKER_PREFIX = "<!-- clone-ai-finding:";

/** Remove terminal color, local user homes, and secret-like text from public findings. 从公开发现中移除终端颜色、本地用户主目录与疑似密钥。 */
export function sanitizeFindingText(text: string, limit = MAX_EVIDENCE_CHARS): string {
  const cleaned = redactMemoryPii(text).text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\bfile:\/\/\/[^\s"'`]+/gi, "[file-url]")
    .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+/gi, "~")
    .replace(/\b[A-Za-z]:[\\/][^\s"'`]+/g, "[path]")
    .replace(/\/Users\/[^/\s"'`]+/g, "~")
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/\/root(?:\/[^\s"'`]*)?/g, "~")
    .replace(/\/(?:opt|srv|var\/lib)\/[^\s"'`]+/g, "[machine-path]")
    .replace(/\/(?:Volumes|mnt|media)\/[^\s"'`]+/g, "[volume-path]")
    .replace(/\/(?:private\/)?(?:var\/folders|var\/tmp|tmp)\/[^\s"'`]+/g, "[temp]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  if (cleaned.length <= limit) return cleaned.trim();
  return `${cleaned.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function singleLine(text: string, limit: number): string {
  return sanitizeFindingText(text, limit).replace(/\s+/g, " ").trim();
}

/** Stable dedupe identity for an area and failure headline. 区域与失败标题的稳定去重身份。 */
export function fingerprintFinding(area: string, title: string): string {
  const normalized = `${area}\n${title}`
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256").update(normalized).digest("hex");
}

export function findingMarker(fingerprint: string): string {
  return `${MARKER_PREFIX}${fingerprint} -->`;
}

export function issueTitleForFinding(finding: VerificationFinding): string {
  const raw = `[agent-eval] ${singleLine(finding.area, 80)}: ${singleLine(finding.title, 180)}`;
  return raw.length <= 120 ? raw : `${raw.slice(0, 119)}…`;
}

/** Build a public issue body from sanitized evidence only. 只用脱敏证据构建公开 issue 正文。 */
export function issueBodyForFinding(finding: VerificationFinding): string {
  const area = singleLine(finding.area, 120);
  const title = singleLine(finding.title, 180);
  const evidence = sanitizeFindingText(finding.evidence, MAX_EVIDENCE_CHARS);
  const body = [
    "## Automated verification finding",
    "",
    `**Area:** ${area}`,
    `**Severity:** ${finding.severity}`,
    `**Summary:** ${title}`,
    "",
    "### Evidence",
    "```text",
    evidence,
    "```",
    "",
    "This issue was opened by Clone AI's verification loop. Raw local traces and private paths are excluded.",
    "",
    findingMarker(finding.fingerprint),
  ].join("\n");
  if (body.length <= MAX_ISSUE_BODY_CHARS) return body;
  // Keep the dedupe marker even if a future evidence cap grows the body.
  // 即使未来证据上限提高导致正文变长，也保留去重标记。
  const marker = findingMarker(finding.fingerprint);
  const withoutMarker = body.slice(0, body.lastIndexOf(marker)).trimEnd();
  const available = Math.max(0, MAX_ISSUE_BODY_CHARS - marker.length - 3);
  return `${withoutMarker.slice(0, Math.max(0, available - 1)).trimEnd()}…\n\n${marker}`;
}

/** Extract failure headlines from a test or command output. 从测试或命令输出中提取失败标题。 */
export function extractFailureHeadlines(output: string): string[] {
  const headlines: string[] = [];
  const seen = new Set<string>();
  const ignored = /^(?:failing tests?:?|tests? \d+|test failed|npm err!.*)$/i;
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(?:not ok \d+\s*-\s*|✖\s*)(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?\s*$/.exec(line);
    if (match === null) continue;
    const headline = sanitizeFindingText(match[1] ?? "", 180).replace(/^['"`]+|['"`]+$/g, "");
    if (headline.length === 0 || ignored.test(headline)) continue;
    const key = headline.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    headlines.push(headline);
  }
  return headlines.slice(0, 12);
}

function tailOfOutput(stdout: string, stderr: string, limit = MAX_EVIDENCE_CHARS): string {
  const combined = `${stdout}\n${stderr}`.trim();
  const sanitized = sanitizeFindingText(combined, 12_000);
  return sanitized.length <= limit ? sanitized : `…${sanitized.slice(-(limit - 1))}`;
}

/** Convert lane results into deduplicated findings for issues and repair. 把通道结果转成去重后可用于 issue 与修复的发现。 */
export function findingsFromLaneResults(results: readonly VerificationLaneResult[], maxFindings = 10): VerificationFinding[] {
  const findings: VerificationFinding[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    if (result.status === 0) continue;
    const headlines = extractFailureHeadlines(result.output);
    const titles = headlines.length > 0 ? headlines : [`command failed with exit ${result.status}`];
    const evidence = tailOfOutput(result.output, "");
    for (const title of titles) {
      const fingerprint = fingerprintFinding(result.id, title);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      findings.push({
        fingerprint,
        laneId: result.id,
        area: result.id,
        title: sanitizeFindingText(title, 180),
        severity: "high",
        evidence: evidence.length > 0 ? evidence : `Command ${result.command} exited with status ${result.status}.`,
      });
      if (findings.length >= maxFindings) return findings;
    }
  }
  return findings;
}

/** Run independent verification commands concurrently. 并行运行独立验证命令。 */
export async function runVerificationLanes(
  lanes: readonly VerificationLane[],
  options: { cwd: string; run?: CommandRunner; concurrency?: number },
): Promise<VerificationLaneResult[]> {
  const run = options.run ?? runCommand;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, lanes.length));
  const results: VerificationLaneResult[] = new Array(lanes.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= lanes.length) return;
      const lane = lanes[index]!;
      const startedAt = Date.now();
      const result = await run(lane.command, [...lane.args], options.cwd);
      const output = `${result.stdout}\n${result.stderr}`.trim().slice(-MAX_OUTPUT_CHARS);
      results[index] = {
        id: lane.id,
        title: lane.title,
        command: lane.command,
        args: [...lane.args],
        status: result.status,
        output,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

interface OpenIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  state?: string;
}

function parseJsonArray<T>(text: string): T[] {
  const parsed = JSON.parse(text) as unknown;
  return Array.isArray(parsed) ? parsed as T[] : [];
}

/** Create or reuse a GitHub issue keyed by the finding marker. 按发现标记创建或复用 GitHub issue。 */
export async function ensureGithubIssue(
  finding: VerificationFinding,
  options: { repo: string; run: CommandRunner; dryRun?: boolean; log?: (message: string) => void },
): Promise<GithubIssueRef> {
  const title = issueTitleForFinding(finding);
  const body = issueBodyForFinding(finding);
  const marker = findingMarker(finding.fingerprint);
  if (options.dryRun === true) {
    return { fingerprint: finding.fingerprint, action: "would-create", title, body };
  }
  const listed = await options.run("gh", [
    "issue", "list", "--state", "all", "--search", `${finding.fingerprint} in:body`,
    "--limit", "20", "--json", "number,title,state,body,url",
  ], options.repo);
  if (listed.status !== 0) throw new Error(`gh issue list failed: ${listed.stderr.trim() || listed.stdout.trim()}`);
  const existing = parseJsonArray<OpenIssue>(listed.stdout).find((issue) => issue.state !== "CLOSED" && issue.body.includes(marker));
  if (existing !== undefined) {
    options.log?.(`Reusing issue #${existing.number} for ${finding.title}`);
    return { fingerprint: finding.fingerprint, action: "reused", number: existing.number, url: existing.url, title, body };
  }
  const labels = await options.run("gh", ["label", "list", "--limit", "100", "--json", "name"], options.repo);
  const hasLabel = labels.status === 0 && parseJsonArray<{ name: string }>(labels.stdout).some((label) => label.name === "agent-finding");
  const args = ["issue", "create", "--title", title, "--body", body];
  if (hasLabel) args.push("--label", "agent-finding");
  const created = await options.run("gh", args, options.repo);
  if (created.status !== 0) throw new Error(`gh issue create failed: ${created.stderr.trim() || created.stdout.trim()}`);
  const url = created.stdout.trim().split(/\s+/).find((part) => /^https?:\/\//.test(part)) ?? "";
  const numberMatch = /\/issues\/(\d+)\/?$/.exec(url);
  const number = numberMatch === null ? undefined : Number(numberMatch[1]);
  if (number === undefined) throw new Error(`gh issue create returned no issue URL: ${created.stdout.trim()}`);
  options.log?.(`Created issue #${number} for ${finding.title}`);
  return { fingerprint: finding.fingerprint, action: "created", number, url, title, body };
}

/** Build a synthetic failed trace from one verification finding for the repair lane. 把一条验证发现构造成修复通道使用的失败轨迹。 */
export function buildFindingTrace(finding: VerificationFinding, now = new Date()): FailedTrace {
  const runId = `agent-eval-${finding.fingerprint.slice(0, 16)}`;
  return {
    schemaVersion: 1,
    id: runId,
    runId,
    capturedAt: now.toISOString(),
    kind: "explicit",
    signals: ["agent-verification"],
    title: finding.title,
    objective: `Repair the verified failure in area ${finding.area}.`,
    request: finding.evidence,
    plan: [],
    failure: {
      stage: "verification",
      category: "agent_verification",
      reason: finding.evidence,
    },
    executions: [{
      stepId: finding.laneId,
      outcome: "failed",
      error: finding.title,
    }],
    evidence: [{ kind: "tool_result", summary: finding.evidence }],
    tail: finding.evidence.split("\n").slice(-20),
  };
}

function summarizeLanes(lanes: readonly VerificationLaneResult[]): string {
  return lanes.map((lane) => `- ${lane.status === 0 ? "PASS" : `FAIL (exit ${lane.status})`} \`${lane.id}\`: ${lane.title}`).join("\n");
}

function prText(text: string, limit: number): string {
  return singleLine(text, limit).replace(
    /\b(fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+#(\d+)\b/gi,
    "$1 (ref #$2)",
  );
}

function prBody(
  findings: readonly VerificationFinding[],
  issues: readonly GithubIssueRef[],
  lanes: readonly VerificationLaneResult[],
  repair: RepairIterationResult,
): string {
  const fixes = issues
    .filter((issue) => typeof issue.number === "number")
    .map((issue) => `Fixes #${issue.number}`);
  return [
    "## Summary",
    "",
    `Automated repair for ${findings.length} verification finding(s).`,
    "",
    ...findings.map((finding) => `- **${prText(finding.area, 80)}**: ${prText(finding.title, 180)}`),
    "",
    ...(fixes.length === 0 ? [] : ["## Linked issues", "", ...fixes, ""]),
    "## Verification",
    "",
    summarizeLanes(lanes),
    "",
    "## Repair safety",
    "",
    "- Produced by Clone AI's gated repair lane in an isolated worktree.",
    "- The regression test was verified red before the fix and hashed before the production edit.",
    "- Full repository tests and typecheck passed inside the repair lane.",
    ...(repair.changed === undefined || repair.changed.length === 0 ? [] : [`- Changed files: ${repair.changed.map((file) => prText(file, 200)).join(", ")}`]),
  ].join("\n");
}

/** Write the iteration report next to the automation home. 把迭代报告写入自动化 home 下。 */
export async function writeIterationReport(reportDirectory: string, report: Omit<GithubIterationReport, "reportPath">): Promise<GithubIterationReport> {
  await mkdir(reportDirectory, { recursive: true });
  const stamp = report.generatedAt.replace(/[-:.]/g, "").slice(0, 15);
  const reportPath = join(reportDirectory, `github-iteration-${stamp}.json`);
  const withPath: GithubIterationReport = { ...report, reportPath };
  await writeFile(reportPath, `${JSON.stringify(withPath, null, 2)}\n`, "utf8");
  await writeFile(join(reportDirectory, "last-run.json"), `${JSON.stringify(withPath, null, 2)}\n`, "utf8");
  return withPath;
}

/**
 * Run verification, issue tracking, repair, PR creation, and optional merge.
 * The repair callback owns the model worktree; this function owns the GitHub
 * and git boundary so duplicate checks and PR linkage stay deterministic.
 * 运行验证、issue 跟踪、修复、PR 创建与可选合并。修复回调拥有模型 worktree；本函数拥有 GitHub
 * 与 git 边界，使去重检查与 PR 关联保持确定。
 */
export async function runGithubIteration(options: GithubIterationOptions): Promise<GithubIterationReport> {
  const now = options.now ?? new Date();
  const repo = resolve(options.repo);
  const base = options.base ?? "main";
  const run = options.run ?? runCommand;
  const log = options.log ?? ((message: string) => console.log(`[github-rsi] ${message}`));
  const reportDirectory = join(options.dataDirectory, "github-rsi");
  await mkdir(reportDirectory, { recursive: true });

  const clean = await run("git", ["status", "--porcelain"], repo);
  if (clean.status !== 0) throw new Error(`git status failed: ${clean.stderr.trim() || clean.stdout.trim()}`);
  if (options.allowDirty !== true && clean.stdout.trim().length > 0) {
    throw new Error("Refusing to run: the repository working tree is not clean. Commit or stash first, or pass --allow-dirty.");
  }

  const verified = options.verify === undefined
    ? { lanes: [] as VerificationLaneResult[], findings: options.findings ?? [] }
    : await options.verify();
  const findings = verified.findings.slice(0, options.maxFindings ?? 10);
  if (findings.length === 0) {
    const report = await writeIterationReport(reportDirectory, {
      status: "clean",
      generatedAt: now.toISOString(),
      repo,
      base,
      lanes: verified.lanes,
      ...(verified.agentVerification === undefined ? {} : { agentVerification: verified.agentVerification }),
      findings: [],
      issues: [],
    });
    log("verification found no issues");
    return report;
  }

  const issues: GithubIssueRef[] = [];
  let issueError: string | undefined;
  for (const finding of findings) {
    try {
      issues.push(await ensureGithubIssue(finding, { repo, run, dryRun: options.dryRun === true, log }));
    } catch (error: unknown) {
      issueError = error instanceof Error ? error.message : String(error);
      log(`issue tracking failed; the repair will still run: ${issueError}`);
      issues.push({
        fingerprint: finding.fingerprint,
        action: "would-create",
        title: issueTitleForFinding(finding),
        body: issueBodyForFinding(finding),
      });
    }
  }
  if (options.dryRun === true) {
    const report = await writeIterationReport(reportDirectory, {
      status: "dry-run",
      generatedAt: now.toISOString(),
      repo,
      base,
      lanes: verified.lanes,
      ...(verified.agentVerification === undefined ? {} : { agentVerification: verified.agentVerification }),
      findings,
      issues,
      ...(issueError === undefined ? {} : { issueError }),
    });
    log(`dry run: ${findings.length} finding(s), ${issues.length} issue(s) would be tracked`);
    return report;
  }

  const repair = await options.repair?.({ findings, issues, reportDirectory });
  if (repair === undefined) throw new Error("No repair callback was supplied for the GitHub iteration.");
  const baseReport = {
    generatedAt: now.toISOString(),
    repo,
    base,
    lanes: verified.lanes,
    ...(verified.agentVerification === undefined ? {} : { agentVerification: verified.agentVerification }),
    findings,
    issues,
    ...(issueError === undefined ? {} : { issueError }),
    repair,
    ...(repair.branch === undefined ? {} : { branch: repair.branch }),
  };
  if (repair.status !== "fixed" || repair.branch === undefined) {
    const report = await writeIterationReport(reportDirectory, {
      ...baseReport,
      status: "repair-failed",
      ...(repair.error === undefined ? {} : { error: repair.error }),
    });
    log(`repair failed: ${repair.error ?? "unknown error"}`);
    return report;
  }

  const push = await run("git", ["push", "-u", "origin", repair.branch], repo);
  if (push.status !== 0) {
    const patch = await run("git", ["diff", `${base}...${repair.branch}`], repo).catch(() => ({ status: 1, stdout: "", stderr: "" }));
    const patchPath = join(reportDirectory, `${repair.branch.replaceAll("/", "-")}.patch`);
    if (patch.status === 0) await writeFile(patchPath, patch.stdout, "utf8");
    const report = await writeIterationReport(reportDirectory, {
      ...baseReport,
      status: "patch-only",
      patchPath,
      error: `git push failed: ${push.stderr.trim() || push.stdout.trim()}`,
    });
    log(`pushed failed; local patch saved to ${patchPath}`);
    return report;
  }

  const created = await run("gh", [
    "pr", "create",
    "--draft",
    "--base", base,
    "--head", repair.branch,
    "--title", `fix: resolve ${findings.length} automated verification finding(s)`,
    "--body", prBody(findings, issues, verified.lanes, repair),
  ], repo);
  if (created.status !== 0) {
    const patch = await run("git", ["diff", `${base}...${repair.branch}`], repo).catch(() => ({ status: 1, stdout: "", stderr: "" }));
    const patchPath = join(reportDirectory, `${repair.branch.replaceAll("/", "-")}.patch`);
    if (patch.status === 0) await writeFile(patchPath, patch.stdout, "utf8");
    const report = await writeIterationReport(reportDirectory, {
      ...baseReport,
      status: "patch-only",
      patchPath,
      error: `gh pr create failed: ${created.stderr.trim() || created.stdout.trim()}`,
    });
    log(`PR creation failed; branch ${repair.branch} was pushed and patch saved to ${patchPath}`);
    return report;
  }
  const prUrl = created.stdout.trim().split(/\s+/).find((part) => /^https?:\/\//.test(part)) ?? created.stdout.trim();
  log(`created PR ${prUrl}`);

  const shouldWatch = options.watchChecks === true || options.autoMerge === true;
  if (shouldWatch) {
    const checks = await run("gh", ["pr", "checks", prUrl, "--watch", "--interval", "10"], repo);
    if (checks.status !== 0) {
      const report = await writeIterationReport(reportDirectory, {
        ...baseReport,
        status: "pr-checks-failed",
        prUrl,
        error: `PR checks failed: ${checks.stderr.trim() || checks.stdout.trim()}`,
      });
      log(`PR checks failed for ${prUrl}`);
      return report;
    }
  }

  if (options.autoMerge === true) {
    const ready = await run("gh", ["pr", "ready", prUrl], repo);
    if (ready.status !== 0) {
      const report = await writeIterationReport(reportDirectory, {
        ...baseReport,
        status: "merge-failed",
        prUrl,
        error: `gh pr ready failed: ${ready.stderr.trim() || ready.stdout.trim()}`,
      });
      return report;
    }
    const merged = await run("gh", ["pr", "merge", prUrl, "--squash", "--delete-branch"], repo);
    if (merged.status !== 0) {
      const report = await writeIterationReport(reportDirectory, {
        ...baseReport,
        status: "merge-failed",
        prUrl,
        error: `gh pr merge failed: ${merged.stderr.trim() || merged.stdout.trim()}`,
      });
      return report;
    }
    const report = await writeIterationReport(reportDirectory, {
      ...baseReport,
      status: "merged",
      prUrl,
    });
    log(`merged ${prUrl}`);
    return report;
  }

  const report = await writeIterationReport(reportDirectory, {
    ...baseReport,
    status: "pr-created",
    prUrl,
  });
  log(`drafted PR ${prUrl}`);
  return report;
}
