import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { capturePatch, digest, loadDataset, type Files } from "../benchmark/coding/dataset.ts";
import { evaluateOutcome, qualify, type Grader } from "../benchmark/coding/grader.ts";
import { compareCodingRuns, runTrialBatches, summarize, type CodingRun, type Trial } from "../benchmark/coding/run.ts";
import { checkOwnerTask, type WorkspaceSnapshot } from "../benchmark/owner/checks.ts";
import { OWNER_TASKS } from "../benchmark/owner/tasks.ts";

const manifest = fileURLToPath(new URL("../benchmark/coding/manifest.json", import.meta.url));
const originalManifest = fileURLToPath(new URL("../benchmark/coding/manifest-v1.json", import.meta.url));
const graderIdentity = { platform: "linux/arm64", imageId: "image", version: "version" };

function snapshot(files: Files, skipped: WorkspaceSnapshot["skipped"] = {}): WorkspaceSnapshot {
  return { files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, digest(text)])), texts: files, skipped };
}

test("the development suite has twenty distinct capabilities and preserves the original tasks", async () => {
  const [dataset, original] = await Promise.all([loadDataset(manifest), loadDataset(originalManifest)]);
  assert.equal(dataset.tasks.length, 20);
  assert.equal(new Set(dataset.tasks.map((task) => task.capability)).size, 20);
  assert.equal(original.version, "f4edcf53a1d643927430e58a36b1c5a878cd8b992339e4c053f4555375bbc6c6");
  assert.deepEqual(dataset.tasks.slice(0, original.tasks.length), original.tasks);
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
});

test("comparison refuses missing trials, dirty trees, scripted providers, and changed protocols", () => {
  const trial: Trial = { taskId: "one", attempt: 1, status: "resolved", durationMs: 1, modelRequests: 1, modelResponses: 1, providerErrors: [], tokens: 1 };
  const record: CodingRun = {
    kind: "coding-run", format: 1, complete: true, startedAt: "2026-12-14T00:00:00Z", finishedAt: "2026-12-14T00:00:01Z",
    dataset: { name: "fixture", version: "v1", split: "development", tasks: [{ id: "one", source: "routine", capability: "bug-fix", promptHash: "prompt" }] },
    git: { gitCommit: "version-a", dirty: false },
    protocol: {
      provider: "openai-compatible", grader: graderIdentity, agentVersion: "agent", evaluatorVersion: "evaluator", repeat: 1,
      agent: { model: "test-model", endpoint: "http://model.invalid", timeoutMs: 1000, maxCalls: 1, maxCompletionTokens: 32, environment: {} },
      sampling: { temperature: "provider-default", seed: "not-sent", effort: "provider-default" },
    },
    qualifications: [{ ready: true, taskId: "one" }], trials: [trial], summary: summarize([trial]),
  };
  assert.equal(compareCodingRuns(record, { ...record, git: { gitCommit: "version-b", dirty: false } }).decision, "NO_CHANGE");
  assert.throws(() => compareCodingRuns(record, { ...record, trials: [] }), /every planned trial/);
  assert.throws(() => compareCodingRuns(record, { ...record, git: { ...record.git, dirty: true } }), /committed code/);
  assert.throws(() => compareCodingRuns(record, { ...record, protocol: { ...record.protocol, provider: "scripted" } }), /real provider/);
  assert.throws(() => compareCodingRuns(record, { ...record, protocol: { ...record.protocol, grader: { ...graderIdentity, imageId: "changed" } } }), /protocol differs/);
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
