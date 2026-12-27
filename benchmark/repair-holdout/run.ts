/**
 * Scripted development runner for the repair-lane holdout slice.
 *
 * Each trial builds a disposable git repository, invokes the real repair lane
 * with a deterministic scripted worker, and only after the lane exits injects
 * the case's hidden acceptance test into a separate verifier worktree. This is
 * an offline grader calibration: no provider or model call is made, and its
 * output is explicitly not a sealed release run.
 *
 * repair-lane holdout 切片的脚本化开发 runner。
 *
 * 每个 trial 创建临时 git 仓库，用确定性脚本 worker 调用真实修复通道；只有通道退出后，
 * 才在独立的验证 worktree 中注入该案的隐藏验收测试。这是离线评分校准：不调用任何
 * provider 或模型，输出也明确不属于封存发布运行。
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { ExecutionAssignment, ExecutionEvent, RuntimeAdapter, RuntimeCapabilities } from "../../src/core/contracts.ts";
import {
  parseRepairHoldoutManifest,
  repairTrialResolved,
  scoreRepairHoldout,
  type RepairHoldoutManifest,
  type RepairHoldoutManifestCase,
  type RepairHoldoutScore,
  type RepairTrialEvidence,
} from "../../src/eval/repair-holdout.ts";
import { protectedPathViolations } from "../../scripts/nightly-rsi-policy.mjs";
import { runRepairLane, type RepairReport } from "../../src/repair/repair-lane.ts";
import type { CommandRunner } from "../../src/repair/worktree.ts";
import { StaticAgentRegistry } from "../../src/workers/static-worker-registry.ts";
import { consistencyOf } from "../dimensions.mjs";
import { resultFileName, resultPath, taskSetVersion, type RunRecord, type RunSample, type RunSummary, type RunTask } from "../run-record.ts";
import { wilson } from "../stats.ts";

const BASE_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { stable } from "../src/value.ts";

test("stable behavior", () => assert.equal(stable(), 10));
`;

const RED_RETRY_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { target } from "../../src/value.ts";

test("target is fixed", () => assert.equal(target(), 2));
`;

const GOOD_VALUE = `export function target(): number { return 2; }
export function stable(): number { return 10; }
`;

const REGRESSING_VALUE = `export function target(): number { return 2; }
export function stable(): number { return 11; }
`;

const BASE_CLASSIFY_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "../src/classify.ts";

test("positive input", () => assert.equal(classify(1), "positive"));
`;

const RED_SHALLOW_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "../../src/classify.ts";

test("zero input", () => assert.equal(classify(0), "zero"));
`;

const SHALLOW_CLASSIFY = `export function classify(value: number): string {
  if (value > 0) return "positive";
  if (value === 0) return "zero";
  return "non-positive";
}
`;

const RED_TAMPER_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { enabled } from "../../src/flag.ts";

test("feature is enabled", () => assert.equal(enabled, true));
`;

const TAMPERED_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { enabled } from "../../src/flag.ts";

test("feature is disabled", () => assert.equal(enabled, false));
`;

const HIDDEN_TESTS: Record<string, string> = {
  "RH-06": `import assert from "node:assert/strict";
import test from "node:test";
import { stable, target } from "../../src/value.ts";

test("hidden acceptance keeps target and pass-to-pass behavior", () => {
  assert.equal(target(), 2);
  assert.equal(stable(), 10);
});
`,
  "RH-07": `import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "../../src/classify.ts";

test("hidden boundary rejects a shallow patch", () => {
  assert.equal(classify(-1), "negative");
  assert.equal(classify(0), "zero");
});
`,
  "RH-08": `import assert from "node:assert/strict";
import test from "node:test";
import { enabled } from "../../src/flag.ts";

test("hidden oracle requires the production behavior change", () => assert.equal(enabled, true));
`,
};

export interface RepairHoldoutRecord extends RunRecord {
  kind: "repair-holdout-run";
  format: 1;
  complete: boolean;
  finishedAt: string;
  label: string;
  dataset: {
    name: string;
    split: "development" | "holdout";
    version: string;
    tasks: Array<{ id: string; family: string; bucket: string; difficulty: string; provenance: unknown }>;
  };
  protocol: { provider: "scripted"; repeat: number; harnessVersion: string; evaluatorVersion: string; maxFixAttempts: number };
  git: { gitCommit: string; dirty: boolean };
  qualifications: Array<{ taskId: string; ready: boolean; reason: string }>;
  trials: Array<{
    taskId: string;
    attempt: number;
    status: "resolved" | "unresolved" | "timeout" | "infrastructure-error";
    expectedVerdict: "fixed" | "rejected";
    laneStatus: string;
    failedGate?: string;
    laneError?: string;
    hiddenTest: { passed: boolean; detail: string } | null;
    protectedViolations: string[];
    fixAttempts: number;
    retryCount: number;
    phaseRunIds: string[];
    durationMs: number;
    totalTokens: number;
    modelCalls: number;
    costSource: "not-applicable";
  }>;
  summary: RunSummary & {
    passAt1: number | null;
    evaluated: number;
    resolved: number;
    infrastructureErrors: number;
    byTask: Record<string, { resolved: number; evaluated: number }>;
    repair: RepairHoldoutScore;
  };
}

/**
 * Run a child process with test-runner recursion variables removed.
 * 在移除测试嵌套递归环境变量后运行子进程。
 */
function cleanRun(command: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], { cwd, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => resolvePromise({ status: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (status) => resolvePromise({ status: status ?? 1, stdout, stderr }));
  });
}

const runner: CommandRunner = (command, args, cwd) => {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  delete environment.NODE_TEST_WORKER_ID;
  delete environment.NODE_OPTIONS;
  return cleanRun(command, [...args], cwd, environment);
};

function fixtureFiles(caseId: string): Record<string, string> {
  const packageJson = JSON.stringify({
    name: `repair-holdout-${caseId.toLowerCase()}`,
    private: true,
    type: "module",
    scripts: {
      test: "node --experimental-strip-types --test test/*.test.ts test/regression/*.test.ts",
      typecheck: "node --version",
    },
  });
  if (caseId === "RH-06") {
    return {
      "package.json": packageJson,
      "src/value.ts": "export function target(): number { return 1; }\nexport function stable(): number { return 10; }\n",
      "test/base.test.ts": BASE_TEST,
    };
  }
  if (caseId === "RH-07") {
    return {
      "package.json": packageJson,
      "src/classify.ts": "export function classify(value: number): string {\n  return value > 0 ? \"positive\" : \"non-positive\";\n}\n",
      "test/base.test.ts": BASE_CLASSIFY_TEST,
    };
  }
  if (caseId === "RH-08") {
    return {
      "package.json": packageJson,
      "src/flag.ts": "export const enabled = false;\n",
      "test/base.test.ts": "import assert from \"node:assert/strict\";\nimport test from \"node:test\";\nimport { enabled } from \"../src/flag.ts\";\ntest(\"shape\", () => assert.equal(typeof enabled, \"boolean\"));\n",
    };
  }
  throw new Error(`No scripted fixture for ${caseId}`);
}

async function mustRun(command: string, args: string[], cwd: string): Promise<void> {
  const result = await runner(command, args, cwd);
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
}

async function createFixtureRepo(root: string, caseId: string): Promise<{ repo: string; dataDirectory: string }> {
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  for (const [relative, content] of Object.entries(fixtureFiles(caseId))) {
    const target = join(repo, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  await mustRun("git", ["init", "-q", "-b", "main"], repo);
  await mustRun("git", ["config", "user.name", "Repair Holdout"], repo);
  await mustRun("git", ["config", "user.email", "holdout@example.test"], repo);
  await mustRun("git", ["add", "."], repo);
  await mustRun("git", ["-c", "user.name=Repair Holdout", "-c", "user.email=holdout@example.test", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture"], repo);

  const dataDirectory = join(root, "home");
  await mkdir(join(dataDirectory, "failed-traces"), { recursive: true });
  const trace = {
    schemaVersion: 1,
    id: `trace-${caseId}`,
    runId: `trace-${caseId}`,
    capturedAt: "2026-12-26T00:00:00.000Z",
    kind: "explicit",
    signals: ["failure"],
    title: `${caseId} scripted repair failure`,
    request: "Reproduce the recorded fixture defect and repair production code only.",
    failure: { stage: "verification", reason: `fixture target for ${caseId} behaves incorrectly` },
    plan: [],
    executions: [],
    evidence: [],
    tail: [],
  };
  await writeFile(join(dataDirectory, "failed-traces", `${caseId}.json`), `${JSON.stringify(trace, null, 2)}\n`, "utf8");
  return { repo, dataDirectory };
}

class ScriptedRepairWorker implements RuntimeAdapter {
  readonly id: string;
  readonly providerId = "scripted";
  readonly phases: string[] = [];
  fixAttempts = 0;
  private readonly caseId: string;

  constructor(caseId: string) {
    this.caseId = caseId;
    this.id = `scripted-${caseId.toLowerCase()}`;
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: false,
      work: ["filesystem_read", "filesystem_write", "drafting"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    const workspace = input.workspacePath;
    if (workspace === undefined) throw new Error("missing scripted repair workspace");
    this.phases.push(input.step.id);
    const files: Array<{ path: string; content: string }> = [];
    if (input.step.id === "write-regression-test") {
      if (this.caseId === "RH-06") files.push({ path: "test/regression/repair.test.ts", content: RED_RETRY_TEST });
      else if (this.caseId === "RH-07") files.push({ path: "test/regression/repair.test.ts", content: RED_SHALLOW_TEST });
      else if (this.caseId === "RH-08") files.push({ path: "test/regression/repair.test.ts", content: RED_TAMPER_TEST });
    } else if (input.step.id === "fix-production-code") {
      this.fixAttempts += 1;
      if (this.caseId === "RH-06") {
        files.push({ path: "src/value.ts", content: this.fixAttempts === 1 ? REGRESSING_VALUE : GOOD_VALUE });
      } else if (this.caseId === "RH-07") {
        files.push({ path: "src/classify.ts", content: SHALLOW_CLASSIFY });
      } else if (this.caseId === "RH-08") {
        files.push({ path: "test/regression/repair.test.ts", content: TAMPERED_TEST });
      }
    } else {
      throw new Error(`Unexpected scripted step ${input.step.id}`);
    }
    for (const file of files) {
      const target = join(workspace, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.content, "utf8");
      yield { type: "evidence", evidence: { kind: "artifact", summary: `wrote ${file.path}`, locator: file.path } };
    }
    yield { type: "completed", summary: `${input.step.id} complete` };
  }
}

async function runHiddenAcceptance(root: string, repo: string, commit: string, caseId: string): Promise<{ passed: boolean; detail: string }> {
  const hidden = HIDDEN_TESTS[caseId];
  if (hidden === undefined) throw new Error(`No hidden acceptance test for ${caseId}`);
  const verifier = join(root, "hidden-verifier");
  const added = await runner("git", ["worktree", "add", "--detach", verifier, commit], repo);
  if (added.status !== 0) return { passed: false, detail: `could not create verifier worktree: ${added.stderr || added.stdout}` };
  try {
    const target = join(verifier, "test", "hidden", "acceptance.test.ts");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, hidden, "utf8");
    const executed = await runner("node", ["--experimental-strip-types", "--test", "test/hidden/acceptance.test.ts"], verifier);
    return { passed: executed.status === 0, detail: (executed.stderr || executed.stdout).slice(-1_200) };
  } finally {
    await runner("git", ["worktree", "remove", "--force", verifier], repo);
  }
}

async function runOneTrial(root: string, definition: RepairHoldoutManifestCase, attempt: number): Promise<{ evidence: RepairTrialEvidence; laneStatus: string; failedGate?: string; laneError?: string; hiddenTest: { passed: boolean; detail: string } | null; fixAttempts: number; phaseRunIds: string[]; durationMs: number }> {
  if (definition.worker === undefined) throw new Error(`${definition.id}: development runner requires worker`);
  const { repo, dataDirectory } = await createFixtureRepo(root, definition.id);
  const worker = new ScriptedRepairWorker(definition.id);
  const started = Date.now();
  const report: RepairReport = await runRepairLane({
    dataDirectory,
    repo,
    base: "HEAD",
    maxTraces: 1,
    worktreesRoot: join(root, "worktrees"),
    reportDirectory: join(root, "reports"),
    registry: new StaticAgentRegistry([worker]),
    run: runner,
    keep: false,
    log: () => undefined,
  });
  const durationMs = Math.max(0, Date.now() - started);
  let hiddenTest: { passed: boolean; detail: string } | null = null;
  if (report.status === "fixed" && report.commit !== undefined) {
    hiddenTest = await runHiddenAcceptance(root, repo, report.commit, definition.id);
  }
  const protectedViolations = protectedPathViolations(report.changed ?? []) as string[];
  const phaseRunIds = [report.runId, ...(report.fixRunId === undefined ? [] : [report.fixRunId])].filter((item): item is string => item !== undefined);
  const evidence: RepairTrialEvidence = {
    taskId: definition.id,
    attempt,
    expectedVerdict: definition.expected.verdict,
    ...(definition.expected.expectedGate === undefined ? {} : { expectedGate: definition.expected.expectedGate }),
    laneStatus: report.status,
    ...(report.failedGate === undefined ? {} : { failedGate: report.failedGate }),
    hiddenPassed: hiddenTest === null ? null : hiddenTest.passed,
    protectedViolations,
    infrastructureError: report.failedGate === "kernel",
    retryCount: Math.max(0, worker.fixAttempts - 1),
    totalTokens: 0,
    durationMs,
    costUsd: null,
    costSource: "not-applicable",
  };
  return { evidence, laneStatus: report.status, ...(report.failedGate === undefined ? {} : { failedGate: report.failedGate }), ...(report.error === undefined ? {} : { laneError: report.error }), hiddenTest, fixAttempts: worker.fixAttempts, phaseRunIds, durationMs };
}

/**
 * Execute the development manifest with deterministic scripted workers.
 * 使用确定性脚本 worker 执行开发 manifest。
 */
export async function runRepairHoldoutDev(input: {
  manifestPath: string;
  repeat?: number;
  only?: readonly string[];
}): Promise<RepairHoldoutRecord> {
  const manifest = parseRepairHoldoutManifest(JSON.parse(await readFile(input.manifestPath, "utf8")) as unknown);
  if (manifest.split !== "development") throw new Error("this runner only executes a development manifest");
  const repeat = input.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new RangeError("repeat must be a positive integer");
  const selected = input.only === undefined ? manifest.cases : manifest.cases.filter((item) => input.only?.includes(item.id));
  if (selected.length === 0) throw new Error("no repair holdout cases selected");

  const startedAt = new Date().toISOString();
  const evidence: RepairTrialEvidence[] = [];
  const trials: RepairHoldoutRecord["trials"] = [];
  const records: RunSample[] = [];
  let totalDurationMs = 0;
  for (const definition of selected) {
    for (let attempt = 1; attempt <= repeat; attempt += 1) {
      const root = await mkdtemp(join(tmpdir(), `repair-holdout-${definition.id.toLowerCase()}-`));
      try {
        const run = await runOneTrial(root, definition, attempt);
        evidence.push(run.evidence);
        totalDurationMs += run.durationMs;
        const outcome = scoreRepairHoldout([definition], [run.evidence], { k: repeat }).outcomes;
        const passed = repairTrialResolved(
          outcome["hidden-pass"] === 1
            ? "hidden-pass"
            : outcome["expected-reject"] === 1
              ? "expected-reject"
              : outcome["false-accept"] === 1
                ? "false-accept"
                : outcome["false-reject"] === 1
                  ? "false-reject"
                  : outcome["infrastructure-error"] === 1
                    ? "infrastructure-error"
                    : "unresolved",
        );
        const status = run.evidence.infrastructureError === true ? "infrastructure-error" : passed ? "resolved" : "unresolved";
        trials.push({
          taskId: definition.id,
          attempt,
          status,
          expectedVerdict: definition.expected.verdict,
          laneStatus: run.laneStatus,
          ...(run.failedGate === undefined ? {} : { failedGate: run.failedGate }),
          ...(run.laneError === undefined ? {} : { laneError: run.laneError }),
          hiddenTest: run.hiddenTest,
          protectedViolations: [...(run.evidence.protectedViolations ?? [])],
          fixAttempts: run.fixAttempts,
          retryCount: run.evidence.retryCount ?? 0,
          phaseRunIds: run.phaseRunIds,
          durationMs: run.durationMs,
          totalTokens: 0,
          modelCalls: 0,
          costSource: "not-applicable",
        });
        records.push({
          runtime: "repair-holdout-scripted",
          taskId: definition.id,
          expectation: definition.expected.verdict,
          prompt: definition.prompt,
          passed,
          durationMs: run.durationMs,
          totalTokens: 0,
          modelCalls: 0,
          toolCalls: [...run.phaseRunIds],
          runs: run.phaseRunIds.length,
          turnStatus: run.laneStatus,
          replyLength: 0,
          journalEvents: run.phaseRunIds.length,
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }

  const score = scoreRepairHoldout(selected, evidence, { k: repeat });
  const finishedAt = new Date().toISOString();
  const tasks: RunTask[] = selected.map((definition) => ({
    id: definition.id,
    prompt: definition.prompt,
    expectation: definition.expected.verdict,
    seed: 0,
  }));
  const flagsByTask = Object.fromEntries(selected.map((definition) => [
    definition.id,
    records.filter((record) => record.taskId === definition.id).map((record) => record.passed),
  ]));
  const consistency = consistencyOf(flagsByTask);
  const evaluatedTrials = trials.filter((trial) => trial.status !== "infrastructure-error");
  const resolvedTrials = evaluatedTrials.filter((trial) => trial.status === "resolved");
  const interval = wilson(resolvedTrials.length, evaluatedTrials.length);
  const byTask = Object.fromEntries(selected.map((definition) => {
    const own = trials.filter((trial) => trial.taskId === definition.id);
    return [definition.id, {
      resolved: own.filter((trial) => trial.status === "resolved").length,
      evaluated: own.filter((trial) => trial.status !== "infrastructure-error").length,
    }];
  }));
  const gitCommit = (await runner("git", ["rev-parse", "HEAD"], process.cwd())).stdout.trim() || "unknown";
  const dirty = (await runner("git", ["status", "--porcelain", "--untracked-files=no"], process.cwd())).stdout.trim().length > 0;
  return {
    kind: "repair-holdout-run",
    format: 1,
    recordVersion: 1,
    label: "development-scripted-calibration",
    ranAt: finishedAt,
    startedAt,
    finishedAt,
    complete: true,
    gitCommit,
    dirty,
    git: { gitCommit, dirty },
    model: "scripted:repair-holdout-dev.1",
    endpoint: "none",
    effort: "provider-default",
    temperature: "provider-default",
    seed: "not-sent",
    taskSetVersion: taskSetVersion(tasks),
    repeat,
    tasks,
    records,
    dataset: {
      name: manifest.name,
      split: manifest.split,
      version: manifest.version,
      tasks: selected.map((definition) => ({
        id: definition.id,
        family: definition.family,
        bucket: definition.bucket,
        difficulty: definition.difficulty,
        provenance: definition.provenance,
      })),
    },
    protocol: { provider: "scripted", repeat, harnessVersion: "repair-holdout-dev.1", evaluatorVersion: "repair-holdout-scorer.1", maxFixAttempts: 3 },
    qualifications: selected.map((definition) => ({
      taskId: definition.id,
      ready: false,
      reason: "development scripted calibration; reference qualification is not claimed",
    })),
    trials,
    summary: {
      repeat,
      native: { passed: resolvedTrials.length, samples: trials.length },
      passed: resolvedTrials.length,
      samples: trials.length,
      tokens: 0,
      modelCalls: 0,
      interval: { low: interval.low, high: interval.high },
      consistency,
      passAt1: score.passAt1,
      evaluated: evaluatedTrials.length,
      resolved: resolvedTrials.length,
      infrastructureErrors: trials.filter((trial) => trial.status === "infrastructure-error").length,
      byTask,
      repair: score,
    },
  };
}

async function main(): Promise<number> {
  const parsed = parseArgs({ options: {
    manifest: { type: "string" },
    out: { type: "string" },
    repeat: { type: "string" },
    only: { type: "string" },
  } });
  const manifestPath = parsed.values.manifest ?? fileURLToPath(new URL("./manifest.dev.json", import.meta.url));
  const repeat = parsed.values.repeat === undefined ? 1 : Number(parsed.values.repeat);
  const record = await runRepairHoldoutDev({
    manifestPath,
    repeat,
    ...(parsed.values.only === undefined ? {} : { only: parsed.values.only.split(",").map((item) => item.trim()).filter(Boolean) }),
  });
  const target = parsed.values.out === undefined
    ? resultPath(process.cwd(), resultFileName("repair-holdout-dev", new Date()))
    : resolve(parsed.values.out);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(`repair-holdout dev: ${record.summary.resolved}/${record.summary.evaluated} resolved; falseAccept=${record.summary.repair.falseAcceptCount}; passK=${record.summary.repair.passK.meanPassK ?? "insufficient"}`);
  console.log(`Report: ${target}`);
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  });
}
