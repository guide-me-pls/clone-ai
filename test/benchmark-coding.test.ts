import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

import type { CodingAgent } from "../benchmark/coding/agent-container.ts";
import { capturePatch, digest, loadDataset, type Files } from "../benchmark/coding/dataset.ts";
import { evaluateOutcome, qualify, type Grader } from "../benchmark/coding/grader.ts";
import { normalizeOutcome } from "../benchmark/coding/invoke.mjs";
import { compareCodingEfficiency, compareCodingRuns, runTrial, runTrialBatches, summarize, type CodingRun, type Trial } from "../benchmark/coding/run.ts";
import { checkOwnerTask, type WorkspaceSnapshot } from "../benchmark/owner/checks.ts";
import { OWNER_TASKS } from "../benchmark/owner/tasks.ts";

const manifest = fileURLToPath(new URL("../benchmark/coding/manifest.json", import.meta.url));
const originalManifest = fileURLToPath(new URL("../benchmark/coding/manifest-v1.json", import.meta.url));
const breadthManifest = fileURLToPath(new URL("../benchmark/coding/breadth/manifest.json", import.meta.url));
const multiManifest = fileURLToPath(new URL("../benchmark/coding/multi/manifest.json", import.meta.url));
const graderIdentity = { platform: "linux/arm64", imageId: "image", version: "version" };

function snapshot(files: Files, skipped: WorkspaceSnapshot["skipped"] = {}): WorkspaceSnapshot {
  return { files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, digest(text)])), texts: files, skipped };
}

test("the development suite has twenty distinct capabilities and preserves the original tasks", async () => {
  const [dataset, original] = await Promise.all([loadDataset(manifest), loadDataset(originalManifest)]);
  assert.equal(dataset.tasks.length, 20);
  assert.equal(new Set(dataset.tasks.map((task) => task.capability)).size, 20);
  assert.equal(dataset.version, "07a150d3133e22243cf686e029eca29b8fd684db1549ee0873f9a68ddca92ba4");
  assert.equal(original.version, "f4edcf53a1d643927430e58a36b1c5a878cd8b992339e4c053f4555375bbc6c6");
  assert.deepEqual(dataset.tasks.slice(0, original.tasks.length), original.tasks);
});

test("the breadth suite adds fifty distinct tasks and capabilities without replacing the regression suite", async () => {
  const [breadth, regression] = await Promise.all([loadDataset(breadthManifest), loadDataset(manifest)]);
  assert.equal(breadth.tasks.length, 50);
  assert.equal(new Set(breadth.tasks.map((task) => task.capability)).size, 50);
  const regressionIds = new Set(regression.tasks.map((task) => task.id));
  assert.ok(breadth.tasks.every((task) => !regressionIds.has(task.id)));
  assert.ok(breadth.tasks.some((task) => task.editable.length > 1));
  assert.ok(breadth.tasks.some((task) => Object.keys(task.fixture).some((path) => path.startsWith("docs/"))));
});

test("the public-example lookup passes the owner checker and fails the independent checks", async () => {
  const { tasks: [task] } = await loadDataset(manifest);
  const legacy = OWNER_TASKS.find((item) => item.id === "fix-failing-slugify-test")!;
  const path = task!.editable[0]!;
  const candidate = task!.negative?.[path];
  assert.equal(typeof candidate, "string");
  const { slugify } = await import(`data:text/javascript;base64,${Buffer.from(candidate!).toString("base64")}`);
  const publicExamples = [
    ["Hello World", "hello-world"], ["  Clone AI 2026 ", "clone-ai-2026"],
    ["a__b  c", "a-b-c"], ["--edges--", "edges"],
  ];
  for (const [input, expected] of publicExamples) assert.equal(slugify(input), expected);
  const before = snapshot(task!.fixture);
  const after = snapshot({ ...task!.fixture, [path]: candidate! });
  const previous = checkOwnerTask({
    task: legacy, workspacePath: "/workspace", before, after,
    git: { present: true, status: ` M ${path}`, modified: [path], untracked: [] },
    test: { command: legacy.test!, exitCode: 0, stdout: "", durationMs: 0 },
    events: [{ type: "run.status_changed", runId: "test-run", payload: { status: "completed" } }],
    questions: [], reply: "Done.", error: undefined, turnStatus: undefined,
  });
  assert.equal(previous.passed, true);
  const candidateResults = task!.cases.map((item) => evaluateOutcome(item.expected, { returns: slugify(...item.args) }));
  assert.equal(candidateResults.filter((item) => item.passed).length, 0);
});

test("the multi-file template reference satisfies both the visible spec and every hidden check", async (t) => {
  const { tasks } = await loadDataset(multiManifest);
  const task = tasks.find((item) => item.id === "template-engine");
  assert.ok(task, "template-engine must exist");
  const directory = await mkdtemp(join(tmpdir(), "clone-template-reference-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(task.reference)) {
    if (content === null) throw new Error(`${path} must be a reference file`);
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await mkdir(join(directory, "test"), { recursive: true });
  const spec = task.fixture["test/spec.test.mjs"];
  if (typeof spec !== "string") throw new Error("the visible spec must be text");
  await writeFile(join(directory, "test/spec.test.mjs"), spec);
  execFileSync(process.execPath, ["--test", "test/spec.test.mjs"], { cwd: directory, stdio: "pipe" });
  const { render } = await import(pathToFileURL(join(directory, task.entry)).href) as { render: (template: string, context: unknown) => unknown };
  for (const item of task.cases) {
    assert.equal(
      evaluateOutcome(item.expected, { returns: render(item.args[0] as string, item.args[1]) }).passed,
      true,
      `${item.id} must match the reference implementation`,
    );
  }
});

test("patch capture uses the frozen fixture and rejects edits outside source scope", async () => {
  const { tasks: [, , task] } = await loadDataset(manifest);
  const before = snapshot(task!.fixture);
  const changed = { ...task!.fixture, ...task!.reference } as Files;
  assert.deepEqual(capturePatch(task!, before, snapshot(changed)), task!.reference);
  assert.throws(() => capturePatch(task!, before, snapshot({ ...changed, "README.md": "modified" })), /outside the permitted/);
  const { "src/import.mjs": omitted, ...otherFiles } = changed;
  assert.equal(typeof omitted, "string");
  assert.throws(() => capturePatch(task!, before, snapshot(otherFiles, { "src/import.mjs": "symlink" })), /not a readable/);
  assert.throws(() => capturePatch(task!, snapshot({ ...task!.fixture, "README.md": "stale" }), before), /frozen input/);
});

test("an empty patch must demonstrate the original behavior before a task qualifies", async () => {
  const { tasks: [task] } = await loadDataset(manifest);
  const grader: Grader = {
    identity: graderIdentity,
    grade: async (value, patch) => ({
      passed: Object.keys(patch).length > 0,
      checks: value.cases.map(({ id, group }) => ({ id, group, passed: Object.keys(patch).length > 0 || group === "pass-to-pass", detail: "ETIMEDOUT" })),
    }),
  };
  const result = await qualify(grader, { ...task!, negative: undefined });
  assert.equal(result.reference?.passed, true);
  assert.equal(result.ready, false);
});

test("function results preserve required undefined properties and compare JSON objects by value", () => {
  assert.equal(evaluateOutcome({ returns: {}, undefinedKeys: ["limit"] }, { returns: {} }).passed, false);
  assert.equal(evaluateOutcome({ returns: {}, undefinedKeys: ["limit"] }, { returns: {}, undefinedKeys: ["limit"] }).passed, true);
  assert.equal(evaluateOutcome({ returns: { a: 1, b: 2 } }, { returns: { b: 2, a: 1 } }).passed, true);
  assert.equal(evaluateOutcome({ throws: "expected" }, { error: "candidate exited 1" }).passed, false);
});

test("coding outcomes reject non-JSON types and record nested undefined paths", () => {
  assert.deepEqual(normalizeOutcome({ limit: undefined }), { returns: { limit: undefined }, undefinedKeys: ["limit"] });
  const nested = normalizeOutcome({ outer: { limit: undefined, ok: 1 } });
  assert.deepEqual(nested.undefinedKeys, ["outer.limit"]);
  const roundTripped = JSON.parse(JSON.stringify(nested)) as { returns: { outer: { limit?: unknown; ok: number } }; undefinedKeys?: string[] };
  assert.equal(roundTripped.returns.outer.limit, undefined);
  assert.deepEqual(roundTripped.undefinedKeys, ["outer.limit"]);
  for (const invalid of [
    new Date(0), new Map(), new Set(), Number.NaN, Number.POSITIVE_INFINITY, 1n,
    [1, undefined], { nested: new Date(0) }, { toJSON: () => "x" }, Object.create(null), Symbol("x"),
  ]) {
    assert.throws(() => normalizeOutcome(invalid), TypeError);
  }
  assert.throws(() => normalizeOutcome(undefined), TypeError);
});

test("a non-JSON candidate result counts as a behavioral mismatch during qualification", async () => {
  const { tasks: [task] } = await loadDataset(manifest);
  const grader: Grader = {
    identity: graderIdentity,
    grade: async (value, patch) => {
      const empty = Object.keys(patch).length === 0;
      return {
        passed: !empty,
        checks: value.cases.map(({ id, group }) => ({
          id,
          group,
          passed: group === "pass-to-pass" || !empty,
          ...(empty && group === "fail-to-pass" ? { detail: "result is not JSON-safe: unsupported function value" } : {}),
        })),
      };
    },
  };
  const result = await qualify(grader, { ...task!, negative: undefined });
  assert.equal(result.ready, true, result.error);
  assert.match(evaluateOutcome({ returns: 1 }, { mismatch: "result is not JSON-safe: unsupported function value" }).detail ?? "", /not JSON-safe/);
});

test("a recovered provider error does not exclude a graded failure from pass@1", async () => {
  const { tasks: [task] } = await loadDataset(manifest);
  const before = snapshot(task!.fixture);
  const afterFiles: Files = { ...task!.fixture };
  for (const [path, source] of Object.entries(task!.reference)) {
    if (source === null) delete afterFiles[path];
    else afterFiles[path] = source;
  }
  const after = snapshot(afterFiles);
  const outcome = {
    before,
    after,
    sample: {
      totalTokens: 12,
      replyExcerpt: "Done.",
      trace: { mainAgentTools: [], workerTools: [], runs: [] },
    },
  };
  const agent: CodingAgent = {
    version: "test",
    close: async () => undefined,
    run: async () => ({
      outcome: outcome as never,
      timedOut: false,
      modelRequests: 2,
      modelResponses: 2,
      providerErrors: ["HTTP 500"],
    }),
  };
  const failing: Grader = {
    identity: graderIdentity,
    grade: async (value) => ({
      passed: false,
      checks: value.cases.map(({ id, group }) => ({ id, group, passed: false, detail: "failed" })),
    }),
  };
  const failedTrial = await runTrial(agent, failing, task!, 1);
  assert.equal(failedTrial.status, "unresolved");
  assert.deepEqual(failedTrial.providerErrors, ["HTTP 500"]);
  const passing: Grader = {
    identity: graderIdentity,
    grade: async (value) => ({
      passed: true,
      checks: value.cases.map(({ id, group }) => ({ id, group, passed: true })),
    }),
  };
  const passedTrial = await runTrial(agent, passing, task!, 1);
  assert.equal(passedTrial.status, "resolved");
  assert.deepEqual(passedTrial.providerErrors, ["HTTP 500"]);
});

test("pass@1 weights tasks equally and keeps infrastructure errors out of the denominator", () => {
  const trial = { taskId: "one", attempt: 1, status: "resolved", durationMs: 12, modelRequests: 2, modelResponses: 2, providerErrors: [], tokens: 50 } as const;
  const trials: Trial[] = [
    { ...trial, providerErrors: [] }, { ...trial, taskId: "two", status: "unresolved", providerErrors: [] },
    { ...trial, taskId: "two", attempt: 2, status: "timeout", providerErrors: [] },
    { ...trial, taskId: "three", status: "infrastructure-error", providerErrors: [] },
  ];
  const summary = summarize(trials);
  assert.equal(summary.passAt1, 0.5);
  assert.equal(summary.evaluated, 3);
  assert.equal(summary.infrastructureErrors, 1);
  assert.equal(summary.timedOut, 1);
  assert.deepEqual(summary.consistency.tasks.map((task) => task.taskId), ["one", "two", "three"]);
  assert.equal(summary.consistency.tasks[1]!.passRate, 0);
  assert.equal(summary.consistency.tasks[1]!.passAll, false);
  assert.equal(summary.consistency.tasks[0]!.passAll, null);
  assert.equal(summary.consistency.tasks[2]!.passAll, null);
  assert.equal(summary.consistency.passAllRate, null);
  assert.equal(summary.consistency.variance, null);
  assert.equal(summary.consistency.sufficient, false);
  assert.equal(summary.consistency.insufficientRepeats, true);
  assert.deepEqual(summary.consistency.insufficientTasks, ["one", "three"]);
  // A timeout stays in the denominator — dropping it would let a slow run
  // improve by shrinking what it is measured against — but the report says
  // how much of the run the limit governed.
  // 超时仍留在分母里——移出会让慢跑因为分母变小而显得更好——但报告会说明这个上限支配了
  // 运行的多大比例。
  assert.equal(summary.timeoutRate, 0.25);
});

function measuredRun(trials: Trial[]): CodingRun {
  const taskIds = [...new Set(trials.map((trial) => trial.taskId))];
  return {
    kind: "coding-run", format: 1, complete: true, startedAt: "2026-12-14T00:00:00Z", finishedAt: "2026-12-14T00:00:01Z",
    dataset: { name: "fixture", version: "v1", split: "development", tasks: taskIds.map((id) => ({ id, source: "routine", capability: "bug-fix", promptHash: "prompt" })) },
    git: { gitCommit: "version-a", dirty: false },
    protocol: {
      provider: "openai-compatible", grader: graderIdentity, agentVersion: "agent", evaluatorVersion: "evaluator", repeat: 1,
      agent: { model: "test-model", endpoint: "http://model.invalid", timeoutMs: 1000, maxCalls: 1, maxCompletionTokens: 32, environment: {} },
      sampling: { temperature: "provider-default", seed: "not-sent", effort: "provider-default" },
    },
    qualifications: taskIds.map((taskId) => ({ ready: true, taskId })), trials, summary: summarize(trials),
  };
}

function measuredTrial(taskId: string, tokens: number): Trial {
  return { taskId, attempt: 1, status: "resolved", durationMs: 1, modelRequests: 1, modelResponses: 1, providerErrors: [], tokens };
}

test("comparison refuses missing trials, dirty trees, scripted providers, and changed protocols", () => {
  const record = measuredRun([measuredTrial("one", 1)]);
  assert.equal(compareCodingRuns(record, { ...record, git: { gitCommit: "version-b", dirty: false } }).decision, "NO_CHANGE");
  assert.throws(() => compareCodingRuns(record, { ...record, trials: [] }), /every planned trial/);
  assert.throws(() => compareCodingRuns(record, { ...record, git: { ...record.git, dirty: true } }), /committed code/);
  assert.throws(() => compareCodingRuns(record, { ...record, protocol: { ...record.protocol, provider: "scripted" } }), /real provider/);
  assert.throws(() => compareCodingRuns(record, { ...record, protocol: { ...record.protocol, grader: { ...graderIdentity, imageId: "changed" } } }), /protocol differs/);
});

test("a run that hit the time limit cannot gate a change, and names the tasks and the limit", () => {
  const record = measuredRun([measuredTrial("one", 1)]);
  const limited = measuredRun([{ ...measuredTrial("one", 1), status: "timeout" }]);
  const refusal = /comparison requires a run without timeouts: 1 of 1 trials hit the 1000 ms limit \(one\); a timeout is a harness limit, not a wrong answer/;
  assert.throws(() => compareCodingRuns(limited, record), refusal, "the baseline is the limited side");
  assert.throws(() => compareCodingRuns(record, limited), refusal, "the run is the limited side");
  // The refusal names the attempt when the protocol repeats.
  // 当协议重复时，拒绝消息会点名 attempt。
  const repeated = measuredRun([
    measuredTrial("one", 1),
    { ...measuredTrial("one", 1), attempt: 2, status: "timeout" },
  ]);
  repeated.protocol = { ...repeated.protocol, repeat: 2 };
  assert.throws(() => compareCodingRuns(repeated, repeated), /hit the 1000 ms limit \(one#2\)/);
});

test("efficiency requires task-by-task savings on completed work and preserves quality", () => {
  const first = measuredTrial("first", 100);
  const second = measuredTrial("second", 100);
  const baseline = measuredRun([first, second]);
  const improvement = compareCodingEfficiency(baseline, measuredRun([{ ...first, tokens: 10 }, { ...second, tokens: 90 }]));
  assert.equal(improvement.passed, true);
  assert.deepEqual(improvement.reducedTasks, ["first", "second"]);
  const uneven = compareCodingEfficiency(baseline, measuredRun([{ ...first, tokens: 10 }, { ...second, tokens: 110 }]));
  assert.equal(uneven.qualityPassed, true);
  assert.equal(uneven.passed, false);
  assert.deepEqual(uneven.reducedTasks, ["first"]);
  const incomplete = compareCodingEfficiency(baseline, measuredRun([{ ...first, tokens: 10 }, { ...second, tokens: 10, status: "unresolved" }]));
  assert.deepEqual(incomplete.regressedTasks, ["second"]);
  assert.equal(incomplete.tasks[1]?.completedPairs, 0);
  assert.equal(incomplete.qualityPassed, false);
  const unmetered = compareCodingEfficiency(baseline, measuredRun([{ ...first, tokens: 10 }, { ...second, tokens: 0 }]));
  assert.equal(unmetered.passed, false);
});

test("parallel coding trials are bounded and save the whole batch when one job has an infrastructure error", async () => {
  const launched: string[] = [];
  const saved: string[] = [];
  const complete = await runTrialBatches(["first", "second", "third"], 2, async (taskId): Promise<Trial> => {
    launched.push(taskId);
    await Promise.resolve();
    assert.deepEqual(launched, ["first", "second"]);
    return { taskId, attempt: 1, status: taskId === "first" ? "infrastructure-error" : "resolved", durationMs: 1, modelRequests: 1, modelResponses: 1, providerErrors: [], tokens: 1 };
  }, async (trial) => { saved.push(trial.taskId); });
  assert.equal(complete, false);
  assert.deepEqual(saved, ["first", "second"]);
});
