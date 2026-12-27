#!/usr/bin/env node
/**
 * Deterministic, zero-model long-task scorecard over a Clone AI SQLite journal
 * and a task spec. It reads only journal events and the spec text; it never
 * calls a model, never rewrites the journal, and emits no raw summary text.
 *
 * 面向 Clone AI SQLite Journal 与任务书的确定性、零模型长任务记分卡。只读取
 * Journal 事件与任务书文本；不调用模型、不改写 Journal，也不输出原始摘要文本。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const USAGE = `Usage: node --experimental-strip-types benchmark/real-coding/score-replay.mjs \\
  --journal <path/to/journal.sqlite3> \\
  --spec <path/to/TASK_SPEC.md> \\
  [--reply <path/to/reply.txt>] \\
  --out <path/to/scorecard.json>`;

const AC_ID_PATTERN = /\bAC-\d+\b/g;

function parseArgs(argv) {
  const args = { journal: null, spec: null, reply: null, out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    if (!["--journal", "--spec", "--reply", "--out"].includes(name)) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const value = equals > 0 ? arg.slice(equals + 1) : argv[index + 1];
    if (value === undefined || value === "") {
      throw new Error(`${name} requires a path`);
    }
    if (equals < 0) index += 1;
    args[name.slice(2)] = value;
  }
  if (!args.help) {
    for (const name of ["journal", "spec", "out"]) {
      if (!args[name]) throw new Error(`--${name} is required`);
    }
  }
  return args;
}

function asObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function numberOrZero(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sortObject(map) {
  const entries = [...map.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries);
}

function compareAcIds(left, right) {
  const difference = Number(left.slice(3)) - Number(right.slice(3));
  return difference !== 0 ? difference : left < right ? -1 : left > right ? 1 : 0;
}

function extractAcIds(text) {
  const matches = String(text).match(AC_ID_PATTERN) ?? [];
  return [...new Set(matches)].sort(compareAcIds);
}

function normalizeTitle(value) {
  return String(value ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function titleBigrams(value) {
  const grams = new Set();
  for (let index = 0; index < value.length - 1; index += 1) {
    grams.add(value.slice(index, index + 2));
  }
  return grams;
}

function bigramJaccard(left, right) {
  if (left.length === 0 || right.length === 0) return 0;
  const leftGrams = titleBigrams(left);
  const rightGrams = titleBigrams(right);
  let intersection = 0;
  for (const gram of leftGrams) {
    if (rightGrams.has(gram)) intersection += 1;
  }
  const union = leftGrams.size + rightGrams.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function stepMatchReasons(left, right) {
  const reasons = [];
  if (left.id && right.id && left.id === right.id) {
    reasons.push("same-step-id");
  } else if (left.id && right.id && (left.id.startsWith(`${right.id}-`) || right.id.startsWith(`${left.id}-`))) {
    reasons.push("step-id-prefix");
  }
  const leftTitle = normalizeTitle(left.title);
  const rightTitle = normalizeTitle(right.title);
  if (leftTitle && rightTitle) {
    if (leftTitle === rightTitle) {
      reasons.push("same-title");
    } else if (leftTitle.length >= 4 && rightTitle.length >= 4 && (leftTitle.includes(rightTitle) || rightTitle.includes(leftTitle))) {
      reasons.push("title-contains");
    } else if (bigramJaccard(leftTitle, rightTitle) >= 0.5) {
      reasons.push("title-bigram-jaccard");
    }
  }
  return reasons;
}

function runMatchPairs(leftRun, rightRun) {
  const pairs = [];
  for (const leftStep of leftRun.steps) {
    for (const rightStep of rightRun.steps) {
      const reasons = stepMatchReasons(leftStep, rightStep);
      if (reasons.length === 0) continue;
      pairs.push({
        fromStepId: leftStep.id,
        toStepId: rightStep.id,
        reasons: [...new Set(reasons)].sort(),
      });
    }
  }
  return pairs.sort((left, right) => {
    const leftKey = `${left.fromStepId}\u0000${left.toStepId}`;
    const rightKey = `${right.fromStepId}\u0000${right.toStepId}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

function formatDuration(milliseconds) {
  const sign = milliseconds < 0 ? "-" : "";
  let remaining = Math.abs(milliseconds);
  const hours = Math.floor(remaining / 3_600_000);
  remaining -= hours * 3_600_000;
  const minutes = Math.floor(remaining / 60_000);
  remaining -= minutes * 60_000;
  const seconds = Math.floor(remaining / 1000);
  const fraction = remaining - seconds * 1000;
  const secondText = fraction === 0 ? String(seconds) : `${seconds}.${String(fraction).padStart(3, "0")}`;
  return `${sign}${hours}h ${minutes}m ${secondText}s`;
}

function parsePayload(raw) {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readJournalEvents(path) {
  if (!existsSync(path)) throw new Error(`journal not found: ${path}`);
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = database
      .prepare("SELECT sequence, id, type, occurred_at, task_id, run_id, payload FROM journal_events ORDER BY sequence")
      .all();
    return rows.map((row) => ({
      sequence: Number(row.sequence),
      id: String(row.id),
      type: String(row.type),
      occurredAt: String(row.occurred_at),
      taskId: row.task_id === null ? null : String(row.task_id),
      runId: row.run_id === null ? null : String(row.run_id),
      payload: parsePayload(row.payload),
    }));
  } finally {
    database.close();
  }
}

const FAILING_TEST_SIGNALS = [
  { name: "pytest-failed-node", pattern: /FAILED\s+\S+/ },
  { name: "failed-count", pattern: /\b[1-9]\d*\s+failed\b/i },
  { name: "nonzero-exit", pattern: /\bexit(?:\s+code)?\s*[:=]?\s*[1-9]\b/i },
  { name: "chinese-failed-count", pattern: /[1-9]\d*\s*(?:个)?(?:测试|用例)?失败/ },
];

function failingTestSignals(text) {
  const signals = [];
  for (const signal of FAILING_TEST_SIGNALS) {
    if (signal.pattern.test(text)) signals.push(signal.name);
  }
  return signals.sort();
}

function scoreReplay({ journal, spec, reply }) {
  const events = readJournalEvents(journal);
  const specText = readFileSync(spec, "utf8");
  const specSha256 = createHash("sha256").update(specText).digest("hex");

  const plans = events.filter((event) => event.type === "plan.created");
  const planSteps = [];
  for (const event of plans) {
    const payload = asObject(event.payload);
    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    for (const rawStep of steps) {
      const step = asObject(rawStep);
      const title = typeof step.title === "string" ? step.title : "";
      const id = typeof step.id === "string" && step.id.trim() ? step.id.trim() : normalizeTitle(title) || "unnamed";
      const instructions = typeof step.instructions === "string" ? step.instructions : "";
      const acceptanceCriteria = Array.isArray(step.acceptanceCriteria)
        ? step.acceptanceCriteria.map((item) => String(item))
        : [];
      planSteps.push({ planSequence: event.sequence, runId: event.runId, id, title, instructions, acceptanceCriteria });
    }
  }

  const stepOccurrenceMap = new Map();
  for (const step of planSteps) {
    stepOccurrenceMap.set(step.id, (stepOccurrenceMap.get(step.id) ?? 0) + 1);
  }
  const stepOccurrencesById = sortObject(stepOccurrenceMap);
  const repeatedStepIds = [...stepOccurrenceMap.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort();
  const extraStepOccurrences = [...stepOccurrenceMap.values()].reduce((sum, count) => sum + (count > 1 ? count - 1 : 0), 0);

  const referencedAcSet = new Set();
  for (const step of planSteps) {
    const text = `${step.instructions}\n${step.acceptanceCriteria.join("\n")}`;
    for (const id of extractAcIds(text)) referencedAcSet.add(id);
  }
  const specAcIds = extractAcIds(specText);
  const specAcSet = new Set(specAcIds);
  const referencedAcIds = specAcIds.filter((id) => referencedAcSet.has(id));
  const neverReferencedAcIds = specAcIds.filter((id) => !referencedAcSet.has(id));
  const unexpectedReferencedAcIds = [...referencedAcSet].filter((id) => !specAcSet.has(id)).sort(compareAcIds);

  const runMap = new Map();
  for (const event of events) {
    if (!event.runId) continue;
    let run = runMap.get(event.runId);
    if (!run) {
      run = {
        id: event.runId,
        firstSequence: event.sequence,
        firstMs: Number.POSITIVE_INFINITY,
        lastMs: Number.NEGATIVE_INFINITY,
        firstOccurredAt: event.occurredAt,
        lastOccurredAt: event.occurredAt,
        events: 0,
        finalStatus: "unknown",
        steps: [],
      };
      runMap.set(event.runId, run);
    }
    run.events += 1;
    const occurredMs = Date.parse(event.occurredAt);
    if (Number.isFinite(occurredMs)) {
      if (occurredMs < run.firstMs) {
        run.firstMs = occurredMs;
        run.firstOccurredAt = event.occurredAt;
      }
      if (occurredMs > run.lastMs) {
        run.lastMs = occurredMs;
        run.lastOccurredAt = event.occurredAt;
      }
    }
    if (event.type === "run.created" || event.type === "run.status_changed") {
      const status = asObject(event.payload).status;
      if (typeof status === "string") run.finalStatus = status;
    }
  }
  for (const step of planSteps) {
    const run = step.runId ? runMap.get(step.runId) : undefined;
    if (run) run.steps.push({ id: step.id, title: step.title });
  }
  const runs = [...runMap.values()].sort((left, right) => left.firstSequence - right.firstSequence);

  const statusCounts = { completed: 0, failed: 0, waiting_review: 0, other: 0 };
  for (const run of runs) {
    if (run.finalStatus === "completed") statusCounts.completed += 1;
    else if (run.finalStatus === "failed") statusCounts.failed += 1;
    else if (run.finalStatus === "waiting_review") statusCounts.waiting_review += 1;
    else statusCounts.other += 1;
  }

  const verificationByRun = new Map();
  let verificationPassed = 0;
  let verificationFailed = 0;
  let verificationNeedsReview = 0;
  for (const event of events) {
    if (event.type !== "verification.completed") continue;
    const payload = asObject(event.payload);
    const passed = payload.passed === true;
    const needsReview = payload.needsReview === true;
    if (passed) verificationPassed += 1;
    else if (needsReview) verificationNeedsReview += 1;
    else verificationFailed += 1;
    if (event.runId) {
      const list = verificationByRun.get(event.runId) ?? [];
      list.push({ sequence: event.sequence, passed, needsReview });
      verificationByRun.set(event.runId, list);
    }
  }

  const usageRecords = [];
  for (const event of events) {
    if (event.type !== "usage.recorded") continue;
    const payload = asObject(event.payload);
    const input = numberOrZero(payload.inputTokens);
    const output = numberOrZero(payload.outputTokens);
    const total = payload.totalTokens === undefined ? input + output : numberOrZero(payload.totalTokens);
    const runId = typeof payload.runId === "string" ? payload.runId : event.runId;
    usageRecords.push({
      runId: runId ?? null,
      source: typeof payload.source === "string" && payload.source ? payload.source : "unknown",
      input,
      output,
      total,
      modelCalls: numberOrZero(payload.modelCalls),
      durationMs: numberOrZero(payload.durationMs),
    });
  }

  const tokenTotals = { total: 0, input: 0, output: 0, modelCalls: 0, durationMs: 0 };
  const tokenBySourceMap = new Map();
  const tokenByRunMap = new Map();
  for (const record of usageRecords) {
    tokenTotals.total += record.total;
    tokenTotals.input += record.input;
    tokenTotals.output += record.output;
    tokenTotals.modelCalls += record.modelCalls;
    tokenTotals.durationMs += record.durationMs;
    const sourceEntry = tokenBySourceMap.get(record.source) ?? { total: 0, input: 0, output: 0, modelCalls: 0, durationMs: 0 };
    sourceEntry.total += record.total;
    sourceEntry.input += record.input;
    sourceEntry.output += record.output;
    sourceEntry.modelCalls += record.modelCalls;
    sourceEntry.durationMs += record.durationMs;
    tokenBySourceMap.set(record.source, sourceEntry);
    if (record.runId) {
      const runEntry = tokenByRunMap.get(record.runId) ?? { total: 0, input: 0, output: 0, modelCalls: 0 };
      runEntry.total += record.total;
      runEntry.input += record.input;
      runEntry.output += record.output;
      runEntry.modelCalls += record.modelCalls;
      tokenByRunMap.set(record.runId, runEntry);
    }
  }
  const tokensPerRunMap = new Map();
  let completedRunTokens = 0;
  for (const run of runs) {
    const entry = tokenByRunMap.get(run.id) ?? { total: 0, input: 0, output: 0, modelCalls: 0 };
    tokensPerRunMap.set(run.id, entry);
    if (run.finalStatus === "completed") completedRunTokens += entry.total;
  }
  const completedRuns = statusCounts.completed;
  const referencedAcCount = referencedAcIds.length;

  let firstEvent = null;
  let lastEvent = null;
  for (const event of events) {
    const occurredMs = Date.parse(event.occurredAt);
    if (!Number.isFinite(occurredMs)) continue;
    if (!firstEvent || occurredMs < firstEvent.ms) firstEvent = { ms: occurredMs, at: event.occurredAt };
    if (!lastEvent || occurredMs > lastEvent.ms) lastEvent = { ms: occurredMs, at: event.occurredAt };
  }
  const spanMs = firstEvent && lastEvent ? lastEvent.ms - firstEvent.ms : 0;

  const toolStarted = events.filter((event) => event.type === "agent.tool_started").length;
  const toolCompleted = events.filter((event) => event.type === "agent.tool_completed");
  const toolByToolMap = new Map();
  let toolErrors = 0;
  let toolDurationMs = 0;
  for (const event of toolCompleted) {
    const payload = asObject(event.payload);
    const tool = typeof payload.tool === "string" && payload.tool ? payload.tool : "unknown";
    const isError = payload.isError === true;
    const durationMs = numberOrZero(payload.durationMs);
    toolErrors += isError ? 1 : 0;
    toolDurationMs += durationMs;
    const entry = toolByToolMap.get(tool) ?? { calls: 0, errors: 0, durationMs: 0 };
    entry.calls += 1;
    entry.errors += isError ? 1 : 0;
    entry.durationMs += durationMs;
    toolByToolMap.set(tool, entry);
  }

  const progressModelCalls = events.filter((event) => {
    if (event.type !== "execution.progress") return false;
    const message = asObject(event.payload).message;
    return typeof message === "string" && message.trim().toLowerCase() === "model call";
  }).length;

  const summariesByRun = new Map();
  for (const event of events) {
    if (event.type !== "execution.completed" && event.type !== "subagent.completed") continue;
    if (!event.runId) continue;
    const summary = asObject(event.payload).summary;
    if (typeof summary !== "string" || summary.trim() === "") continue;
    const list = summariesByRun.get(event.runId) ?? [];
    list.push({ source: event.type, sequence: event.sequence, summary });
    summariesByRun.set(event.runId, list);
  }

  const passedVerificationRuns = runs.filter((run) => {
    const list = verificationByRun.get(run.id) ?? [];
    return list.some((entry) => entry.passed);
  });
  const falseGreenFlagged = [];
  const falseGreenClean = [];
  const falseGreenUnknown = [];
  for (const run of passedVerificationRuns) {
    const summaries = summariesByRun.get(run.id) ?? [];
    if (summaries.length === 0) {
      falseGreenUnknown.push(run.id);
      continue;
    }
    const signals = new Set();
    const sources = new Set();
    for (const summary of summaries) {
      const matched = failingTestSignals(summary.summary);
      if (matched.length === 0) continue;
      sources.add(summary.source);
      for (const signal of matched) signals.add(signal);
    }
    if (signals.size > 0) {
      falseGreenFlagged.push({
        runId: run.id,
        finalStatus: run.finalStatus,
        sources: [...sources].sort(),
        signals: [...signals].sort(),
      });
    } else {
      falseGreenClean.push(run.id);
    }
  }
  falseGreenFlagged.sort((left, right) => (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0));
  falseGreenClean.sort();
  falseGreenUnknown.sort();
  const falseGreenStatus = falseGreenFlagged.length > 0 ? "detected" : falseGreenUnknown.length > 0 ? "unknown" : "none";

  const failedRuns = runs.filter((run) => run.finalStatus === "failed");
  const redispatches = [];
  const failedRunsNotRedispatched = [];
  for (const failedRun of failedRuns) {
    let match = null;
    for (const laterRun of runs) {
      if (laterRun.firstSequence <= failedRun.firstSequence) continue;
      const pairs = runMatchPairs(failedRun, laterRun);
      if (pairs.length === 0) continue;
      match = {
        failedRunId: failedRun.id,
        nextRunId: laterRun.id,
        nextRunStatus: laterRun.finalStatus,
        matchedStepPairs: pairs.length,
        matches: pairs,
      };
      break;
    }
    if (match) redispatches.push(match);
    else failedRunsNotRedispatched.push(failedRun.id);
  }
  redispatches.sort((left, right) => (left.failedRunId < right.failedRunId ? -1 : left.failedRunId > right.failedRunId ? 1 : 0));
  failedRunsNotRedispatched.sort();

  const runsWithVerification = runs.filter((run) => (verificationByRun.get(run.id) ?? []).length > 0);
  const firstVerificationPassed = runsWithVerification.filter((run) => {
    const list = verificationByRun.get(run.id) ?? [];
    return list[0]?.passed === true;
  }).length;

  let replyInfo = { provided: false };
  if (reply) {
    const replyText = readFileSync(reply, "utf8");
    const replySignals = failingTestSignals(replyText);
    replyInfo = {
      provided: true,
      bytes: Buffer.byteLength(replyText, "utf8"),
      sha256: createHash("sha256").update(replyText).digest("hex"),
      mentionsFailingTest: replySignals.length > 0,
      signals: replySignals,
    };
  }

  const perRun = new Map();
  for (const run of runs) {
    perRun.set(run.id, {
      finalStatus: run.finalStatus,
      events: run.events,
      planStepIds: run.steps.map((step) => step.id),
    });
  }
  const perRunWall = new Map();
  for (const run of runs) {
    const durationMs = Number.isFinite(run.firstMs) && Number.isFinite(run.lastMs) ? run.lastMs - run.firstMs : 0;
    perRunWall.set(run.id, {
      firstOccurredAt: run.firstOccurredAt,
      lastOccurredAt: run.lastOccurredAt,
      durationMs,
    });
  }

  return {
    schemaVersion: 1,
    kind: "long-task-scorecard",
    inputs: {
      journalEvents: events.length,
      specAcCount: specAcIds.length,
      specSha256,
      reply: replyInfo,
    },
    plans: {
      count: plans.length,
      steps: {
        distinct: stepOccurrenceMap.size,
        occurrences: planSteps.length,
        occurrencesById: stepOccurrencesById,
        dispatchedMoreThanOnce: repeatedStepIds,
        dispatchedMoreThanOnceCount: repeatedStepIds.length,
        extraOccurrences: extraStepOccurrences,
      },
    },
    runs: {
      total: runs.length,
      completed: statusCounts.completed,
      failed: statusCounts.failed,
      waitingReview: statusCounts.waiting_review,
      other: statusCounts.other,
      perRun: sortObject(perRun),
    },
    verification: {
      total: verificationPassed + verificationFailed + verificationNeedsReview,
      passed: verificationPassed,
      failed: verificationFailed,
      needsReview: verificationNeedsReview,
      notPassed: verificationFailed + verificationNeedsReview,
    },
    acCoverage: {
      total: specAcIds.length,
      referenced: referencedAcIds.length,
      referencedIds: referencedAcIds,
      neverReferenced: neverReferencedAcIds,
      unexpectedReferenced: unexpectedReferencedAcIds,
      estimatedCovered: referencedAcIds.length,
      estimatedCoverageRate: specAcIds.length === 0 ? null : round(referencedAcIds.length / specAcIds.length, 4),
      heuristic:
        "Estimated coverage counts AC-N ids from the spec that appear textually in any plan step's instructions or acceptanceCriteria. It is a reference proxy, not proof the criterion was implemented or tested.",
    },
    rework: {
      stepOccurrences: planSteps.length,
      distinctStepIds: stepOccurrenceMap.size,
      stepIdsDispatchedMoreThanOnce: repeatedStepIds,
      extraStepOccurrences,
      failedRuns: failedRuns.length,
      failedRunsRedispatched: redispatches.length,
      reworkCount: redispatches.length,
      redispatches,
      failedRunsNotRedispatched,
      firstPlanCorrectProxy: {
        runsWithVerification: runsWithVerification.length,
        firstVerificationPassed,
        rate: runsWithVerification.length === 0 ? null : round(firstVerificationPassed / runsWithVerification.length, 4),
        note: "Proxy only: the run's first verification.completed passed. A run can pass after rework, so this is not a true first-plan-correct rate.",
      },
      heuristic:
        "A failed run counts as re-dispatched when a later run's plan shares a step id, a hyphen-prefixed step id, or a similar step title (normalized equal/contains or character-bigram Jaccard >= 0.5).",
    },
    tokens: {
      records: usageRecords.length,
      total: tokenTotals.total,
      input: tokenTotals.input,
      output: tokenTotals.output,
      modelCalls: tokenTotals.modelCalls,
      durationMs: tokenTotals.durationMs,
      bySource: sortObject(tokenBySourceMap),
      perRun: sortObject(tokensPerRunMap),
      completedRunTokens,
      tokensPerCompletedRun: completedRuns === 0 ? null : round(tokenTotals.total / completedRuns, 2),
      tokensPerAcReferenced: referencedAcCount === 0 ? null : round(tokenTotals.total / referencedAcCount, 2),
      definitions: {
        tokensPerCompletedRun: "total usage.recorded tokens (including main-agent usage) divided by completed runs",
        completedRunTokens: "usage.recorded tokens attributed to runs whose final status is completed",
        tokensPerAcReferenced: "total usage.recorded tokens divided by AC ids referenced by plan steps",
      },
    },
    wallTime: {
      firstOccurredAt: firstEvent?.at ?? null,
      lastOccurredAt: lastEvent?.at ?? null,
      spanMs,
      spanSeconds: round(spanMs / 1000, 3),
      spanHours: round(spanMs / 3_600_000, 2),
      spanHuman: formatDuration(spanMs),
      perRun: sortObject(perRunWall),
    },
    tools: {
      started: toolStarted,
      completed: toolCompleted.length,
      total: toolCompleted.length,
      errors: toolErrors,
      errorRate: toolCompleted.length === 0 ? null : round(toolErrors / toolCompleted.length, 4),
      durationMs: toolDurationMs,
      byTool: sortObject(toolByToolMap),
    },
    modelCalls: {
      executionProgressModelCall: progressModelCalls,
      usageRecordedTotal: tokenTotals.modelCalls,
      usageRecordedWorker: tokenBySourceMap.get("native-worker")?.modelCalls ?? 0,
      usageRecordedMainAgent: tokenBySourceMap.get("main-agent")?.modelCalls ?? 0,
      workerMatchesExecutionProgress:
        progressModelCalls === (tokenBySourceMap.get("native-worker")?.modelCalls ?? 0),
    },
    falseGreen: {
      status: falseGreenStatus,
      passedVerificationRuns: passedVerificationRuns.length,
      flagged: falseGreenFlagged,
      clean: falseGreenClean,
      unknown: falseGreenUnknown,
      heuristic:
        "Scans execution.completed and subagent.completed summary text for FAILED <node>, N failed with N > 0, exit <nonzero>, or N 个测试失败. It does not read tool output or test logs.",
      explanation:
        falseGreenStatus === "detected"
          ? `${falseGreenFlagged.length} of ${passedVerificationRuns.length} passed-verification runs have a worker/subagent summary that mentions a failing test run; verification passed is not proof tests passed.`
          : falseGreenStatus === "unknown"
            ? `No failing-test mention was found, but ${falseGreenUnknown.length} passed-verification runs have no execution.completed/subagent.completed summary in the journal, so their test outcome is unknown.`
            : `All ${passedVerificationRuns.length} passed-verification runs had a summary and none mentioned a failing test run.`,
    },
  };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }
  try {
    const scorecard = scoreReplay(args);
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(scorecard, null, 2)}\n`, "utf8");
    console.log(`Wrote ${args.out}`);
  } catch (error) {
    console.error(`score-replay: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

main();
