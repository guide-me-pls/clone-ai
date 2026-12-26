import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = process.cwd();
const scoreScript = join(repoRoot, "benchmark/real-coding/score-replay.mjs");

const attempt6Journal = "/private/tmp/doctranslate-eval-control-6/home/journal.sqlite3";
const attempt6Spec = "/private/tmp/clone-ai-doctranslate-eval-6/work/TASK_SPEC.md";
const attempt6Reply = "/private/tmp/doctranslate-eval-control-6/run-6.log.reply.txt";
const attempt6Available = existsSync(attempt6Journal) && existsSync(attempt6Spec);

interface Scorecard {
  inputs: {
    journalEvents: number;
    specAcCount: number;
    reply: { provided: boolean; bytes?: number; mentionsFailingTest?: boolean; signals?: string[] };
  };
  plans: {
    count: number;
    steps: {
      distinct: number;
      occurrences: number;
      occurrencesById: Record<string, number>;
      dispatchedMoreThanOnce: string[];
      dispatchedMoreThanOnceCount: number;
      extraOccurrences: number;
    };
  };
  runs: {
    total: number;
    completed: number;
    failed: number;
    waitingReview: number;
    other: number;
    perRun: Record<string, { finalStatus: string; events: number; planStepIds: string[] }>;
  };
  verification: { total: number; passed: number; failed: number; needsReview: number; notPassed: number };
  acCoverage: {
    total: number;
    referenced: number;
    referencedIds: string[];
    neverReferenced: string[];
    estimatedCovered: number;
    estimatedCoverageRate: number | null;
  };
  rework: {
    stepOccurrences: number;
    distinctStepIds: number;
    stepIdsDispatchedMoreThanOnce: string[];
    extraStepOccurrences: number;
    failedRuns: number;
    failedRunsRedispatched: number;
    reworkCount: number;
    redispatches: Array<{ failedRunId: string; nextRunId: string; matchedStepPairs: number }>;
    failedRunsNotRedispatched: string[];
    firstPlanCorrectProxy: { runsWithVerification: number; firstVerificationPassed: number; rate: number | null };
  };
  tokens: {
    records: number;
    total: number;
    input: number;
    output: number;
    modelCalls: number;
    bySource: Record<string, { total: number; input: number; output: number; modelCalls: number; durationMs: number }>;
    perRun: Record<string, { total: number; input: number; output: number; modelCalls: number }>;
    completedRunTokens: number;
    tokensPerCompletedRun: number | null;
    tokensPerAcReferenced: number | null;
  };
  wallTime: {
    firstOccurredAt: string | null;
    lastOccurredAt: string | null;
    spanMs: number;
    spanHuman: string;
    perRun: Record<string, { durationMs: number }>;
  };
  tools: {
    started: number;
    completed: number;
    total: number;
    errors: number;
    byTool: Record<string, { calls: number; errors: number; durationMs: number }>;
  };
  modelCalls: {
    executionProgressModelCall: number;
    usageRecordedTotal: number;
    usageRecordedWorker: number;
    usageRecordedMainAgent: number;
    workerMatchesExecutionProgress: boolean;
  };
  falseGreen: {
    status: string;
    passedVerificationRuns: number;
    flagged: Array<{ runId: string; finalStatus: string; sources: string[]; signals: string[] }>;
    clean: string[];
    unknown: string[];
    explanation: string;
  };
}

interface SyntheticEvent {
  type: string;
  occurredAt: string;
  runId?: string;
  payload: unknown;
}

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-long-task-score-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  return directory;
}

function writeJournal(path: string, events: SyntheticEvent[]): void {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      CREATE TABLE journal_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        payload TEXT NOT NULL
      )
    `);
    const insert = database.prepare(
      "INSERT INTO journal_events (id, type, occurred_at, task_id, run_id, payload) VALUES (?, ?, ?, ?, ?, ?)",
    );
    events.forEach((event, index) => {
      insert.run(`evt-${index + 1}`, event.type, event.occurredAt, null, event.runId ?? null, JSON.stringify(event.payload));
    });
  } finally {
    database.close();
  }
}

async function runScorecard(
  directory: string,
  args: string[],
  outName = "scorecard.json",
): Promise<{ scorecard: Scorecard; raw: string }> {
  const out = join(directory, outName);
  await execFileAsync(process.execPath, ["--experimental-strip-types", scoreScript, ...args, "--out", out], {
    cwd: repoRoot,
  });
  const raw = await readFile(out, "utf8");
  return { scorecard: JSON.parse(raw) as Scorecard, raw };
}

test("score-replay computes deterministic long-task metrics from a synthetic journal", async (t) => {
  const directory = await temporaryDirectory(t);
  const journal = join(directory, "journal.sqlite3");
  const spec = join(directory, "TASK_SPEC.md");
  const reply = join(directory, "reply.txt");

  await writeFile(
    spec,
    [
      "# Synthetic spec",
      "- AC-1 parser",
      "- AC-2 upload",
      "- AC-3 never referenced",
      "- AC-4 gateway",
      "- AC-5 also never referenced",
    ].join("\n"),
    "utf8",
  );
  await writeFile(reply, "run_tests -> exit 1\nFAILED tests/test_x.py::test_y\n1 failed, 2 passed\n", "utf8");

  const events: SyntheticEvent[] = [
    { type: "run.created", occurredAt: "2026-01-01T00:00:00.000Z", runId: "run-1", payload: { status: "created" } },
    {
      type: "plan.created",
      occurredAt: "2026-01-01T00:00:01.000Z",
      runId: "run-1",
      payload: {
        steps: [
          { id: "step-a", title: "Build parser", instructions: "Implement AC-1 and AC-4", acceptanceCriteria: ["AC-2 passes"] },
          { id: "step-b", title: "Write docs", instructions: "Document parser", acceptanceCriteria: ["docs exist"] },
        ],
      },
    },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:00:02.000Z", runId: "run-1", payload: { status: "running" } },
    { type: "execution.progress", occurredAt: "2026-01-01T00:00:03.000Z", runId: "run-1", payload: { stepId: "step-a", message: "Model call" } },
    { type: "execution.progress", occurredAt: "2026-01-01T00:00:04.000Z", runId: "run-1", payload: { stepId: "step-a", message: "Model call" } },
    { type: "agent.tool_completed", occurredAt: "2026-01-01T00:00:05.000Z", runId: "run-1", payload: { tool: "read_file", isError: false, durationMs: 10 } },
    { type: "agent.tool_completed", occurredAt: "2026-01-01T00:00:06.000Z", runId: "run-1", payload: { tool: "run_tests", isError: true, durationMs: 100 } },
    {
      type: "usage.recorded",
      occurredAt: "2026-01-01T00:00:07.000Z",
      runId: "run-1",
      payload: { source: "native-worker", runId: "run-1", stepId: "step-a", inputTokens: 100, outputTokens: 20, totalTokens: 120, modelCalls: 2, durationMs: 500 },
    },
    { type: "verification.completed", occurredAt: "2026-01-01T00:00:08.000Z", runId: "run-1", payload: { passed: false, needsReview: false, summary: "Verification failed." } },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:10:00.000Z", runId: "run-1", payload: { status: "failed" } },
    { type: "run.created", occurredAt: "2026-01-01T00:11:00.000Z", runId: "run-2", payload: { status: "created" } },
    {
      type: "plan.created",
      occurredAt: "2026-01-01T00:11:01.000Z",
      runId: "run-2",
      payload: {
        steps: [
          { id: "step-a", title: "Build parser", instructions: "Implement AC-1 and AC-4", acceptanceCriteria: ["AC-2 passes"] },
          { id: "step-c", title: "Verify parser", instructions: "Check AC-1", acceptanceCriteria: [] },
        ],
      },
    },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:11:02.000Z", runId: "run-2", payload: { status: "running" } },
    { type: "execution.progress", occurredAt: "2026-01-01T00:11:03.000Z", runId: "run-2", payload: { stepId: "step-a", message: "Model call" } },
    { type: "agent.tool_completed", occurredAt: "2026-01-01T00:11:04.000Z", runId: "run-2", payload: { tool: "read_file", isError: false, durationMs: 20 } },
    {
      type: "usage.recorded",
      occurredAt: "2026-01-01T00:11:05.000Z",
      runId: "run-2",
      payload: { source: "native-worker", runId: "run-2", stepId: "step-a", inputTokens: 200, outputTokens: 40, totalTokens: 240, modelCalls: 1, durationMs: 700 },
    },
    { type: "verification.completed", occurredAt: "2026-01-01T00:11:06.000Z", runId: "run-2", payload: { passed: true, needsReview: false, summary: "Verified." } },
    {
      type: "subagent.completed",
      occurredAt: "2026-01-01T00:11:07.000Z",
      runId: "run-2",
      payload: { workOrderId: "deliver", summary: "run_tests -> exit 1\nFAILED tests/test_x.py::test_y\n1 failed, 2 passed" },
    },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:20:00.000Z", runId: "run-2", payload: { status: "completed" } },
    { type: "run.created", occurredAt: "2026-01-01T00:21:00.000Z", runId: "run-3", payload: { status: "created" } },
    {
      type: "plan.created",
      occurredAt: "2026-01-01T00:21:01.000Z",
      runId: "run-3",
      payload: { steps: [{ id: "step-d", title: "Read only", instructions: "Check AC-2", acceptanceCriteria: ["AC-4"] }] },
    },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:21:02.000Z", runId: "run-3", payload: { status: "running" } },
    {
      type: "usage.recorded",
      occurredAt: "2026-01-01T00:21:03.000Z",
      runId: "run-3",
      payload: { source: "native-worker", runId: "run-3", stepId: "step-d", inputTokens: 50, outputTokens: 10, totalTokens: 60, modelCalls: 0, durationMs: 300 },
    },
    { type: "verification.completed", occurredAt: "2026-01-01T00:21:04.000Z", runId: "run-3", payload: { passed: false, needsReview: true, summary: "Needs review." } },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:25:00.000Z", runId: "run-3", payload: { status: "waiting_review" } },
    { type: "run.created", occurredAt: "2026-01-01T00:26:00.000Z", runId: "run-4", payload: { status: "created" } },
    {
      type: "plan.created",
      occurredAt: "2026-01-01T00:26:01.000Z",
      runId: "run-4",
      payload: { steps: [{ id: "step-e", title: "Other work", instructions: "No acceptance refs", acceptanceCriteria: ["done"] }] },
    },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:26:02.000Z", runId: "run-4", payload: { status: "running" } },
    { type: "execution.progress", occurredAt: "2026-01-01T00:26:03.000Z", runId: "run-4", payload: { stepId: "step-e", message: "Model call" } },
    { type: "agent.tool_completed", occurredAt: "2026-01-01T00:26:04.000Z", runId: "run-4", payload: { tool: "write_file", isError: false, durationMs: 30 } },
    {
      type: "usage.recorded",
      occurredAt: "2026-01-01T00:26:05.000Z",
      runId: "run-4",
      payload: { source: "native-worker", runId: "run-4", stepId: "step-e", inputTokens: 70, outputTokens: 10, totalTokens: 80, modelCalls: 1, durationMs: 400 },
    },
    { type: "verification.completed", occurredAt: "2026-01-01T00:26:06.000Z", runId: "run-4", payload: { passed: true, needsReview: false, summary: "Verified." } },
    { type: "execution.completed", occurredAt: "2026-01-01T00:26:07.000Z", runId: "run-4", payload: { stepId: "step-e", summary: "All tests passed." } },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:27:00.000Z", runId: "run-4", payload: { status: "completed" } },
    { type: "run.created", occurredAt: "2026-01-01T00:28:00.000Z", runId: "run-5", payload: { status: "created" } },
    {
      type: "plan.created",
      occurredAt: "2026-01-01T00:28:01.000Z",
      runId: "run-5",
      payload: { steps: [{ id: "step-f", title: "Cancelled work", instructions: "Nothing", acceptanceCriteria: ["none"] }] },
    },
    { type: "run.status_changed", occurredAt: "2026-01-01T00:28:02.000Z", runId: "run-5", payload: { status: "cancelled" } },
    {
      type: "usage.recorded",
      occurredAt: "2026-01-01T00:29:00.000Z",
      payload: { source: "main-agent", turnId: "turn-1", inputTokens: 10, outputTokens: 5, totalTokens: 15, modelCalls: 1, durationMs: 1000 },
    },
  ];
  writeJournal(journal, events);

  const args = ["--journal", journal, "--spec", spec, "--reply", reply];
  const first = await runScorecard(directory, args, "first.json");
  const second = await runScorecard(directory, args, "second.json");
  assert.equal(second.raw, first.raw, "the same inputs produce byte-identical JSON");
  assert.equal(first.raw.includes("1 failed, 2 passed"), false, "raw summary text is not copied into the scorecard");

  const scorecard = first.scorecard;
  assert.equal(scorecard.inputs.journalEvents, events.length);
  assert.equal(scorecard.inputs.specAcCount, 5);
  assert.equal(scorecard.inputs.reply.provided, true);
  assert.equal(scorecard.inputs.reply.mentionsFailingTest, true);

  assert.equal(scorecard.plans.count, 5);
  assert.equal(scorecard.plans.steps.distinct, 6);
  assert.equal(scorecard.plans.steps.occurrences, 7);
  assert.deepEqual(scorecard.plans.steps.dispatchedMoreThanOnce, ["step-a"]);
  assert.equal(scorecard.plans.steps.dispatchedMoreThanOnceCount, 1);
  assert.equal(scorecard.plans.steps.extraOccurrences, 1);
  assert.deepEqual(scorecard.plans.steps.occurrencesById, {
    "step-a": 2,
    "step-b": 1,
    "step-c": 1,
    "step-d": 1,
    "step-e": 1,
    "step-f": 1,
  });

  assert.equal(scorecard.runs.total, 5);
  assert.equal(scorecard.runs.completed, 2);
  assert.equal(scorecard.runs.failed, 1);
  assert.equal(scorecard.runs.waitingReview, 1);
  assert.equal(scorecard.runs.other, 1);
  assert.equal(scorecard.runs.perRun["run-1"]?.finalStatus, "failed");
  assert.equal(scorecard.runs.perRun["run-5"]?.finalStatus, "cancelled");

  assert.equal(scorecard.verification.total, 4);
  assert.equal(scorecard.verification.passed, 2);
  assert.equal(scorecard.verification.failed, 1);
  assert.equal(scorecard.verification.needsReview, 1);
  assert.equal(scorecard.verification.notPassed, 2);

  assert.equal(scorecard.acCoverage.total, 5);
  assert.equal(scorecard.acCoverage.referenced, 3);
  assert.deepEqual(scorecard.acCoverage.referencedIds, ["AC-1", "AC-2", "AC-4"]);
  assert.deepEqual(scorecard.acCoverage.neverReferenced, ["AC-3", "AC-5"]);
  assert.equal(scorecard.acCoverage.estimatedCovered, 3);
  assert.equal(scorecard.acCoverage.estimatedCoverageRate, 0.6);

  assert.equal(scorecard.rework.stepOccurrences, 7);
  assert.equal(scorecard.rework.distinctStepIds, 6);
  assert.deepEqual(scorecard.rework.stepIdsDispatchedMoreThanOnce, ["step-a"]);
  assert.equal(scorecard.rework.extraStepOccurrences, 1);
  assert.equal(scorecard.rework.failedRuns, 1);
  assert.equal(scorecard.rework.failedRunsRedispatched, 1);
  assert.equal(scorecard.rework.reworkCount, 1);
  assert.deepEqual(scorecard.rework.redispatches.map((entry) => [entry.failedRunId, entry.nextRunId, entry.matchedStepPairs]), [["run-1", "run-2", 1]]);
  assert.deepEqual(scorecard.rework.failedRunsNotRedispatched, []);
  assert.equal(scorecard.rework.firstPlanCorrectProxy.runsWithVerification, 4);
  assert.equal(scorecard.rework.firstPlanCorrectProxy.firstVerificationPassed, 2);
  assert.equal(scorecard.rework.firstPlanCorrectProxy.rate, 0.5);

  assert.equal(scorecard.tokens.records, 5);
  assert.equal(scorecard.tokens.total, 515);
  assert.equal(scorecard.tokens.input, 430);
  assert.equal(scorecard.tokens.output, 85);
  assert.equal(scorecard.tokens.modelCalls, 5);
  assert.deepEqual(scorecard.tokens.bySource["native-worker"], { total: 500, input: 420, output: 80, modelCalls: 4, durationMs: 1900 });
  assert.deepEqual(scorecard.tokens.bySource["main-agent"], { total: 15, input: 10, output: 5, modelCalls: 1, durationMs: 1000 });
  assert.deepEqual(scorecard.tokens.perRun["run-2"], { total: 240, input: 200, output: 40, modelCalls: 1 });
  assert.deepEqual(scorecard.tokens.perRun["run-5"], { total: 0, input: 0, output: 0, modelCalls: 0 });
  assert.equal(scorecard.tokens.completedRunTokens, 320);
  assert.equal(scorecard.tokens.tokensPerCompletedRun, 257.5);
  assert.equal(scorecard.tokens.tokensPerAcReferenced, 171.67);

  assert.equal(scorecard.wallTime.firstOccurredAt, "2026-01-01T00:00:00.000Z");
  assert.equal(scorecard.wallTime.lastOccurredAt, "2026-01-01T00:29:00.000Z");
  assert.equal(scorecard.wallTime.spanMs, 1_740_000);
  assert.equal(scorecard.wallTime.spanHuman, "0h 29m 0s");
  assert.equal(scorecard.wallTime.perRun["run-1"]?.durationMs, 600_000);
  assert.equal(scorecard.wallTime.perRun["run-5"]?.durationMs, 2_000);

  assert.equal(scorecard.tools.started, 0);
  assert.equal(scorecard.tools.completed, 4);
  assert.equal(scorecard.tools.total, 4);
  assert.equal(scorecard.tools.errors, 1);
  assert.deepEqual(scorecard.tools.byTool["read_file"], { calls: 2, errors: 0, durationMs: 30 });
  assert.deepEqual(scorecard.tools.byTool["run_tests"], { calls: 1, errors: 1, durationMs: 100 });
  assert.deepEqual(scorecard.tools.byTool["write_file"], { calls: 1, errors: 0, durationMs: 30 });

  assert.equal(scorecard.modelCalls.executionProgressModelCall, 4);
  assert.equal(scorecard.modelCalls.usageRecordedTotal, 5);
  assert.equal(scorecard.modelCalls.usageRecordedWorker, 4);
  assert.equal(scorecard.modelCalls.usageRecordedMainAgent, 1);
  assert.equal(scorecard.modelCalls.workerMatchesExecutionProgress, true);

  assert.equal(scorecard.falseGreen.status, "detected");
  assert.equal(scorecard.falseGreen.passedVerificationRuns, 2);
  assert.equal(scorecard.falseGreen.flagged.length, 1);
  assert.equal(scorecard.falseGreen.flagged[0]?.runId, "run-2");
  assert.deepEqual(scorecard.falseGreen.flagged[0]?.sources, ["subagent.completed"]);
  assert.deepEqual(scorecard.falseGreen.flagged[0]?.signals, ["failed-count", "nonzero-exit", "pytest-failed-node"]);
  assert.deepEqual(scorecard.falseGreen.clean, ["run-4"]);
  assert.deepEqual(scorecard.falseGreen.unknown, []);
});

test("score-replay reports unknown false-green when a passed verification has no summary", async (t) => {
  const directory = await temporaryDirectory(t);
  const journal = join(directory, "journal.sqlite3");
  const spec = join(directory, "TASK_SPEC.md");

  await writeFile(spec, "- AC-1 only\n", "utf8");
  writeJournal(journal, [
    { type: "run.created", occurredAt: "2026-02-01T00:00:00.000Z", runId: "run-a", payload: { status: "created" } },
    {
      type: "plan.created",
      occurredAt: "2026-02-01T00:00:01.000Z",
      runId: "run-a",
      payload: { steps: [{ id: "step-a", title: "Do work", instructions: "AC-1", acceptanceCriteria: [] }] },
    },
    { type: "verification.completed", occurredAt: "2026-02-01T00:00:02.000Z", runId: "run-a", payload: { passed: true, needsReview: false } },
    { type: "run.status_changed", occurredAt: "2026-02-01T00:00:03.000Z", runId: "run-a", payload: { status: "completed" } },
  ]);

  const { scorecard } = await runScorecard(directory, ["--journal", journal, "--spec", spec]);
  assert.equal(scorecard.inputs.reply.provided, false);
  assert.equal(scorecard.falseGreen.status, "unknown");
  assert.deepEqual(scorecard.falseGreen.flagged, []);
  assert.deepEqual(scorecard.falseGreen.clean, []);
  assert.deepEqual(scorecard.falseGreen.unknown, ["run-a"]);
  assert.match(scorecard.falseGreen.explanation, /unknown/i);
  assert.equal(scorecard.tokens.total, 0);
  assert.equal(scorecard.tokens.tokensPerCompletedRun, 0);
  assert.equal(scorecard.tokens.tokensPerAcReferenced, 0);
});

test(
  "attempt-6 doc_translate journal reproduces the recorded scorecard numbers",
  { skip: !attempt6Available ? "attempt-6 journal fixture is not present on this machine" : false },
  async (t) => {
    const directory = await temporaryDirectory(t);
    const args = ["--journal", attempt6Journal, "--spec", attempt6Spec];
    if (existsSync(attempt6Reply)) args.push("--reply", attempt6Reply);
    const { scorecard } = await runScorecard(directory, args);

    assert.equal(scorecard.plans.count, 11);
    assert.equal(scorecard.plans.steps.distinct, 12);
    assert.equal(scorecard.plans.steps.occurrences, 21);
    assert.equal(scorecard.plans.steps.dispatchedMoreThanOnceCount, 6);
    assert.equal(scorecard.plans.steps.extraOccurrences, 9);

    assert.equal(scorecard.runs.total, 11);
    assert.equal(scorecard.runs.completed, 6);
    assert.equal(scorecard.runs.failed, 4);
    assert.equal(scorecard.runs.waitingReview, 1);
    assert.equal(scorecard.runs.other, 0);

    assert.equal(scorecard.verification.total, 10);
    assert.equal(scorecard.verification.passed, 6);
    assert.equal(scorecard.verification.failed, 3);
    assert.equal(scorecard.verification.needsReview, 1);

    assert.equal(scorecard.acCoverage.total, 14);
    assert.equal(scorecard.acCoverage.referenced, 13);
    assert.deepEqual(scorecard.acCoverage.neverReferenced, ["AC-12"]);
    assert.equal(scorecard.acCoverage.estimatedCovered, 13);
    assert.equal(scorecard.acCoverage.estimatedCoverageRate, 0.9286);

    assert.equal(scorecard.rework.failedRuns, 4);
    assert.equal(scorecard.rework.failedRunsRedispatched, 3);
    assert.equal(scorecard.rework.reworkCount, 3);
    assert.equal(scorecard.rework.firstPlanCorrectProxy.runsWithVerification, 10);
    assert.equal(scorecard.rework.firstPlanCorrectProxy.firstVerificationPassed, 6);

    assert.equal(scorecard.tokens.records, 19);
    assert.equal(scorecard.tokens.total, 626_573_892);
    assert.equal(scorecard.tokens.input, 623_368_626);
    assert.equal(scorecard.tokens.output, 3_205_266);
    assert.equal(scorecard.tokens.completedRunTokens, 65_404_716);
    assert.equal(scorecard.tokens.tokensPerCompletedRun, 104_428_982);
    assert.equal(scorecard.tokens.tokensPerAcReferenced, 48_197_991.69);

    assert.equal(scorecard.wallTime.spanMs, 37_105_492);
    assert.equal(scorecard.wallTime.spanHuman, "10h 18m 25.492s");

    assert.equal(scorecard.tools.total, 13_636);
    assert.equal(scorecard.tools.errors, 454);
    assert.deepEqual(scorecard.tools.byTool["run_tests"], { calls: 420, errors: 392, durationMs: 1_986_731 });

    assert.equal(scorecard.modelCalls.executionProgressModelCall, 5_810);
    assert.equal(scorecard.modelCalls.usageRecordedTotal, 5_920);
    assert.equal(scorecard.modelCalls.usageRecordedWorker, 5_810);
    assert.equal(scorecard.modelCalls.usageRecordedMainAgent, 110);
    assert.equal(scorecard.modelCalls.workerMatchesExecutionProgress, true);

    assert.equal(scorecard.falseGreen.status, "detected");
    assert.equal(scorecard.falseGreen.passedVerificationRuns, 6);
    assert.equal(scorecard.falseGreen.flagged.length, 2);
    assert.equal(scorecard.falseGreen.clean.length, 4);
    assert.equal(scorecard.falseGreen.unknown.length, 0);
    assert.equal(scorecard.falseGreen.flagged.some((entry) => entry.sources.includes("subagent.completed")), true);
    assert.equal(scorecard.falseGreen.flagged.some((entry) => entry.sources.includes("execution.completed")), true);
  },
);
