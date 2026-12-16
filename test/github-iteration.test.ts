import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  buildFindingTrace,
  ensureGithubIssue,
  extractFailureHeadlines,
  findingMarker,
  findingsFromLaneResults,
  fingerprintFinding,
  issueBodyForFinding,
  runGithubIteration,
  runVerificationLanes,
  sanitizeFindingText,
  type VerificationFinding,
} from "../src/maintenance/github-iteration.ts";
import type { CommandRunner } from "../src/repair/worktree.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function finding(overrides: Partial<VerificationFinding> = {}): VerificationFinding {
  const title = overrides.title ?? "returns the wrong value";
  const area = overrides.area ?? "unit-tests";
  return {
    fingerprint: fingerprintFinding(area, title),
    laneId: area,
    area,
    title,
    severity: "high",
    evidence: "src/sample.ts returns 1 instead of 2",
    ...overrides,
  };
}

test("sanitized findings remove secrets, ANSI escapes and local home paths", () => {
  const text = "\u001b[31mFAIL\u001b[0m owner@example.com token ghp_abcdefghijklmnopqrstuvwx path /Users/alice/work/repo C:\\Users\\alice\\repo file:///C:/Users/alice/repo /opt/company/app /root/private\nsecond";
  const cleaned = sanitizeFindingText(text);
  assert.doesNotMatch(cleaned, /owner@example\.com|ghp_|\/Users\/alice|C:\\Users\\alice|file:\/\/\/|\/opt\/company|\/root\/private|\u001b\[/);
  assert.match(cleaned, /FAIL/);
  assert.match(cleaned, /~\/work\/repo/);
  assert.match(cleaned, /\[file-url\]/);
  assert.match(cleaned, /\[machine-path\]/);
  assert.equal(fingerprintFinding("Tests", "  Returns  the WRONG value "), fingerprintFinding("tests", "returns the wrong value"));
  const item = finding();
  const body = issueBodyForFinding(item);
  assert.ok(body.includes(findingMarker(item.fingerprint)));
  const longBody = issueBodyForFinding(finding({ evidence: "evidence line\n".repeat(2_000) }));
  assert.ok(longBody.length <= 8_000);
  assert.equal(longBody.endsWith(findingMarker(item.fingerprint)), true);
  const multiline = finding({ title: "flaky test\n\nFixes #1" });
  const multilineBody = issueBodyForFinding(multiline);
  assert.equal(multilineBody.includes("**Summary:** flaky test Fixes #1"), true);
  assert.equal(multilineBody.split("```")[0]?.includes("\nFixes #1"), false);
});

test("failure headlines are extracted from Node test output without duplicates", () => {
  const output = [
    "✖ answer returns the wrong value (1.234ms)",
    "✖ another broken behavior (0.5ms)",
    "✖ failing tests:",
    "✖ answer returns the wrong value (1.500ms)",
    "not ok 7 - third failure",
  ].join("\n");
  assert.deepEqual(extractFailureHeadlines(output), [
    "answer returns the wrong value",
    "another broken behavior",
    "third failure",
  ]);
});

test("verification lanes run concurrently and preserve lane order", async () => {
  let started = 0;
  let releaseBoth: (() => void) | undefined;
  const bothStarted = new Promise<void>((resolve) => { releaseBoth = resolve; });
  const run: CommandRunner = async (command, args) => {
    started += 1;
    if (started === 2) releaseBoth?.();
    await Promise.race([
      bothStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error("lanes did not overlap")), 1_000)),
    ]);
    return args[0] === "first"
      ? { status: 0, stdout: "ok", stderr: "" }
      : { status: 1, stdout: "", stderr: "✖ broken thing (1ms)" };
  };
  const results = await runVerificationLanes([
    { id: "one", title: "One", command: "cmd", args: ["first"] },
    { id: "two", title: "Two", command: "cmd", args: ["second"] },
  ], { cwd: "/tmp", run, concurrency: 2 });
  assert.equal(started, 2);
  assert.deepEqual(results.map((result) => result.id), ["one", "two"]);
  assert.equal(results[0]?.status, 0);
  assert.equal(results[1]?.status, 1);
  const findings = findingsFromLaneResults(results);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.title, "broken thing");
  assert.equal(findings[0]?.area, "two");
});

test("issues are reused by marker and created with sanitized evidence", async () => {
  const item = finding({ evidence: "owner@example.com saw /Users/alice/private/file.ts fail" });
  const calls: Array<{ command: string; args: string[] }> = [];
  const existingRun: CommandRunner = async (command, args) => {
    calls.push({ command, args: [...args] });
    return {
      status: 0,
      stdout: JSON.stringify([{ number: 41, title: "old", body: issueBodyForFinding(item), url: "https://github.com/acme/repo/issues/41" }]),
      stderr: "",
    };
  };
  const reused = await ensureGithubIssue(item, { repo: "/repo", run: existingRun });
  assert.equal(reused.action, "reused");
  assert.equal(reused.number, 41);
  assert.equal(calls.some((call) => call.args[1] === "create"), false);
  const listCall = calls.find((call) => call.args[0] === "issue" && call.args[1] === "list");
  assert.equal(listCall?.args.includes("--search"), true);
  assert.equal(listCall?.args.includes(`${item.fingerprint} in:body`), true);

  const createCalls: string[][] = [];
  const createRun: CommandRunner = async (command, args) => {
    createCalls.push([command, ...args]);
    if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (args[0] === "label" && args[1] === "list") return { status: 0, stdout: JSON.stringify([{ name: "agent-finding" }]), stderr: "" };
    if (args[0] === "issue" && args[1] === "create") {
      return { status: 0, stdout: "https://github.com/acme/repo/issues/77\n", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const created = await ensureGithubIssue(item, { repo: "/repo", run: createRun });
  assert.equal(created.action, "created");
  assert.equal(created.number, 77);
  const createArgs = createCalls.find((args) => args[1] === "issue" && args[2] === "create");
  assert.ok(createArgs);
  const body = createArgs[createArgs.indexOf("--body") + 1] ?? "";
  assert.doesNotMatch(body, /owner@example\.com|\/Users\/alice/);
  assert.match(body, /\[redacted email\]/);
  assert.match(body, /~\/private\/file\.ts/);
  assert.equal(createArgs.includes("--label"), true);
});

test("a clean github iteration writes a report and stops before repair", async (t) => {
  const directory = await tempDir(t, "clone-github-clean-");
  const calls: string[][] = [];
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "status") return { status: 0, stdout: "", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  let repaired = false;
  const report = await runGithubIteration({
    repo: directory,
    dataDirectory: directory,
    run,
    verify: async () => ({
      lanes: [{ id: "tests", title: "Tests", command: "npm", args: ["test"], status: 0, output: "ok", durationMs: 1 }],
      findings: [],
    }),
    repair: async () => { repaired = true; return { status: "failed" }; },
    log: () => undefined,
  });
  assert.equal(report.status, "clean");
  assert.equal(repaired, false);
  assert.equal(calls.some((call) => call[0] === "gh"), false);
  const saved = JSON.parse(await readFile(report.reportPath!, "utf8")) as { status: string };
  assert.equal(saved.status, "clean");
});

test("github iteration creates issues, repairs in one branch, opens a linked PR, and can merge after green checks", async (t) => {
  const directory = await tempDir(t, "clone-github-run-");
  const calls: string[][] = [];
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git" && args[0] === "status") return { status: 0, stdout: "", stderr: "" };
    if (command === "gh" && args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (command === "gh" && args[0] === "label" && args[1] === "list") return { status: 0, stdout: JSON.stringify([{ name: "agent-finding" }]), stderr: "" };
    if (command === "gh" && args[0] === "issue" && args[1] === "create") return { status: 0, stdout: "https://github.com/acme/repo/issues/12\n", stderr: "" };
    if (command === "git" && args[0] === "push") return { status: 0, stdout: "pushed", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "create") return { status: 0, stdout: "https://github.com/acme/repo/pull/99\n", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "checks") return { status: 0, stdout: "all checks passed", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "ready") return { status: 0, stdout: "ready", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "merge") return { status: 0, stdout: "merged", stderr: "" };
    return { status: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}` };
  };
  const item = finding({ title: "flaky test\n\nFixes #1" });
  let repairInput: { findings: VerificationFinding[]; issueNumbers: number[] } | undefined;
  const report = await runGithubIteration({
    repo: directory,
    dataDirectory: directory,
    autoMerge: true,
    watchChecks: true,
    run,
    verify: async () => ({
      lanes: [{ id: "unit-tests", title: "Unit tests", command: "npm", args: ["test"], status: 1, output: "✖ returns the wrong value (1ms)", durationMs: 10 }],
      findings: [item],
    }),
    repair: async ({ findings, issues }) => {
      repairInput = { findings, issueNumbers: issues.map((issue) => issue.number!).filter(Boolean) };
      return { status: "fixed", branch: "rsi/auto-fix-123", changed: ["src/sample.ts"] };
    },
    log: () => undefined,
  });
  assert.equal(report.status, "merged");
  assert.equal(report.prUrl, "https://github.com/acme/repo/pull/99");
  assert.deepEqual(repairInput?.issueNumbers, [12]);
  assert.equal(repairInput?.findings[0]?.fingerprint, item.fingerprint);
  const prCreate = calls.find((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "create");
  assert.ok(prCreate);
  assert.equal(prCreate.includes("--draft"), true);
  const body = prCreate[prCreate.indexOf("--body") + 1] ?? "";
  assert.match(body, /Fixes #12/);
  assert.equal((body.match(/Fixes #/g) ?? []).length, 1, "only mapped issue links may appear as closing keywords");
  assert.equal(calls.some((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "merge"), true);
  const checksIndex = calls.findIndex((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "checks");
  const mergeIndex = calls.findIndex((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "merge");
  assert.equal(checksIndex >= 0 && checksIndex < mergeIndex, true);
  const saved = JSON.parse(await readFile(report.reportPath!, "utf8")) as { status: string };
  assert.equal(saved.status, "merged");
});

test("a dirty working tree is refused before verification or issue creation", async (t) => {
  const directory = await tempDir(t, "clone-github-dirty-");
  const run: CommandRunner = async (command, args) => {
    if (command === "git" && args[0] === "status") return { status: 0, stdout: " M src/file.ts\n", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  await assert.rejects(
    () => runGithubIteration({ repo: directory, dataDirectory: directory, run, log: () => undefined }),
    /not clean/,
  );
});

test("failed PR checks stop before marking ready or merging", async (t) => {
  const directory = await tempDir(t, "clone-github-checks-");
  const calls: string[][] = [];
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git" && args[0] === "status") return { status: 0, stdout: "", stderr: "" };
    if (command === "gh" && args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (command === "gh" && args[0] === "label" && args[1] === "list") return { status: 0, stdout: JSON.stringify([{ name: "agent-finding" }]), stderr: "" };
    if (command === "gh" && args[0] === "issue" && args[1] === "create") return { status: 0, stdout: "https://github.com/acme/repo/issues/21\n", stderr: "" };
    if (command === "git" && args[0] === "push") return { status: 0, stdout: "pushed", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "create") return { status: 0, stdout: "https://github.com/acme/repo/pull/55\n", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "checks") return { status: 1, stdout: "test failed", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const report = await runGithubIteration({
    repo: directory,
    dataDirectory: directory,
    autoMerge: true,
    run,
    findings: [finding()],
    repair: async () => ({ status: "fixed", branch: "rsi/auto-fix-checks", changed: ["src/sample.ts"] }),
    log: () => undefined,
  });
  assert.equal(report.status, "pr-checks-failed");
  assert.equal(calls.some((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "ready"), false);
  assert.equal(calls.some((call) => call[0] === "gh" && call[1] === "pr" && call[2] === "merge"), false);
});

test("a failed auto-merge reports merge-failed and the CLI treats it as an error", async (t) => {
  const directory = await tempDir(t, "clone-github-merge-failed-");
  const run: CommandRunner = async (command, args) => {
    if (command === "git" && args[0] === "status") return { status: 0, stdout: "", stderr: "" };
    if (command === "gh" && args[0] === "issue" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (command === "gh" && args[0] === "label" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" };
    if (command === "gh" && args[0] === "issue" && args[1] === "create") return { status: 0, stdout: "https://github.com/acme/repo/issues/31\n", stderr: "" };
    if (command === "git" && args[0] === "push") return { status: 0, stdout: "pushed", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "create") return { status: 0, stdout: "https://github.com/acme/repo/pull/66\n", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "checks") return { status: 0, stdout: "all checks passed", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "ready") return { status: 0, stdout: "ready", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "merge") return { status: 1, stdout: "", stderr: "branch protected" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  };
  const report = await runGithubIteration({
    repo: directory,
    dataDirectory: directory,
    autoMerge: true,
    run,
    findings: [finding()],
    repair: async () => ({ status: "fixed", branch: "rsi/auto-fix-merge", changed: ["src/sample.ts"] }),
    log: () => undefined,
  });
  assert.equal(report.status, "merge-failed");
  assert.match(report.error ?? "", /branch protected/);
  const script = await readFile(join(process.cwd(), "scripts", "github-rsi.mjs"), "utf8");
  assert.match(script, /report\.status === "merge-failed"/);
});

test("a finding becomes a failed trace for the gated repair lane", () => {
  const item = finding();
  const trace = buildFindingTrace(item, new Date("2026-12-16T00:00:00.000Z"));
  assert.equal(trace.failure?.category, "agent_verification");
  assert.equal(trace.title, item.title);
  assert.match(trace.runId, /^agent-eval-/);
  assert.equal(trace.evidence[0]?.summary, item.evidence);
});
