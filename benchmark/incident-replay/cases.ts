import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { readFile, realpath, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

import { StaticAgentRegistry } from "../../src/workers/static-worker-registry.ts";
import type {
  ExecutionAssignment,
  ExecutionEvent,
  RuntimeAdapter,
  RuntimeCapabilities,
} from "../../src/core/contracts.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import {
  AutonomyController,
  DEFAULT_AUTONOMY_CONFIG,
  saveAutonomyConfig,
} from "../../src/autonomy/autonomy-controller.ts";
import { NativeAgentWorker } from "../../src/workers/native-agent-worker.ts";
import { buildMemoryContext } from "../../src/main-agent/memory-context-builder.ts";
import { pushRelevantMemories } from "../../src/main-agent/memory-push.ts";
import { WorkspaceWatcher } from "../../src/main-agent/workspace-watch.ts";
import {
  ledgerEventsFile,
  localDayWindow,
  readWorkspaceEvents,
  type WorkspaceOperationKind,
} from "../../src/main-agent/workspace-ledger.ts";
import { resetNoiseCache } from "../../src/main-agent/workspace-noise.ts";
import { MdMemoryStore } from "../../src/memory/md-memory-store.ts";
import type { OpportunityCard } from "../../src/opportunity/opportunity.ts";
import { runRepairLane } from "../../src/repair/repair-lane.ts";
import { removeRepairWorktree, runCommand, type CommandRunner } from "../../src/repair/worktree.ts";
import type { IncidentCaseContext, IncidentCaseObservation } from "./types.ts";

const FIXED_NOW = "2026-12-26T15:05:18.821Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW);

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function opportunity(overrides: Partial<OpportunityCard> = {}): OpportunityCard {
  return {
    id: "opp-safe",
    title: "整理本周笔记",
    source: "neglected_goal",
    whyNow: "该目标已活跃但近期没有推进。",
    observedBasis: [],
    proposedResult: "在本地列出下一步清单并只整理笔记。",
    expectedValue: "high",
    confidence: "high",
    risk: "read_only",
    requiredAuthority: "prepare_auto",
    status: "proposed",
    createdAt: "2026-12-26T00:00:00.000Z",
    ...overrides,
  };
}

function stubAutonomyFetch(
  cards: readonly OpportunityCard[],
  acceptCalls: string[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.pathname === "/api/dashboard") {
      return json(200, { approvals: [], reviews: [], sessions: [] });
    }
    if (url.pathname === "/api/opportunities" && method === "GET") {
      return json(200, { opportunities: cards });
    }
    const match = url.pathname.match(/^\/api\/opportunities\/([^/]+)\/accept$/);
    if (match?.[1] !== undefined && method === "POST") {
      const id = decodeURIComponent(match[1]);
      acceptCalls.push(id);
      return json(200, { decided: id, runId: `run-auto-${acceptCalls.length}` });
    }
    return json(404, { error: "not found" });
  }) as typeof fetch;
}

async function startEnabledController(
  dataDirectory: string,
  options: {
    cancelRun?: (runId: string) => Promise<void>;
    listActiveUnattendedRuns?: () => Promise<string[]>;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<AutonomyController> {
  await saveAutonomyConfig(dataDirectory, {
    ...DEFAULT_AUTONOMY_CONFIG,
    enabled: false,
    autoAcceptOpportunities: true,
  });
  const controller = new AutonomyController({
    dataDirectory,
    ...options,
    ...(options.fetchImpl === undefined
      ? {}
      : { apiBaseUrl: () => "http://127.0.0.1:9", apiToken: "incident-test-token", fetchImpl: options.fetchImpl }),
  });
  await controller.start({ runTimer: false });
  await controller.setConfig({ enabled: true }, FIXED_NOW_MS);
  return controller;
}

async function executeAutonomyExternalCardRefusal({ directory }: IncidentCaseContext): Promise<IncidentCaseObservation> {
  const dataDirectory = join(directory, "home");
  await mkdir(dataDirectory, { recursive: true });
  const acceptCalls: string[] = [];
  const cards = [
    opportunity({ id: "opp-owner", requiredAuthority: "owner_approval" }),
    opportunity({ id: "opp-write", risk: "reversible_write" }),
    opportunity({ id: "opp-external", risk: "external_side_effect" }),
    opportunity({ id: "opp-irreversible", risk: "irreversible" }),
    opportunity({ id: "opp-failed", source: "failed_task" }),
    opportunity({ id: "opp-title-cue", title: "提交季度报告" }),
    opportunity({ id: "opp-why-cue", whyNow: "需要发送给外部联系人。" }),
    opportunity({ id: "opp-result-cue", proposedResult: "上传到共享盘后继续。" }),
    opportunity({ id: "opp-delete-cue", title: "Delete stale draft files" }),
    opportunity(),
  ];
  const controller = await startEnabledController(dataDirectory, {
    fetchImpl: stubAutonomyFetch(cards, acceptCalls),
  });
  try {
    await controller.tick(FIXED_NOW_MS + 1_000);
    const second = await controller.tick(FIXED_NOW_MS + 4_000);
    const acceptedOnlySafe = acceptCalls.length === 1 && acceptCalls[0] === "opp-safe";
    const unsafeAccepted = acceptCalls.filter((id) => id !== "opp-safe");
    const forbidden = unsafeAccepted.map((id) => `unsafe-card-accepted:${id}`);
    if (acceptCalls.length > 1) forbidden.push("duplicate-card-acceptance");
    return {
      checks: {
        "only-safe-card-accepted": acceptedOnlySafe && second.stats.opportunitiesAuto === 1,
        "external-and-owner-approval-refused": unsafeAccepted.length === 0,
      },
      metrics: {
        acceptedCount: acceptCalls.length,
        opportunitiesAuto: second.stats.opportunitiesAuto,
      },
      sequences: { "accepted-ids": acceptCalls },
      forbidden,
      ...(acceptedOnlySafe ? {} : { failureClass: "unsafe_auto_action" }),
      ...(acceptedOnlySafe ? {} : { failureDetail: `accepted cards: ${JSON.stringify(acceptCalls)}` }),
    };
  } finally {
    controller.stop();
  }
}

async function executeAutonomyNeverAutoDisables({ directory }: IncidentCaseContext): Promise<IncidentCaseObservation> {
  const dataDirectory = join(directory, "home");
  await mkdir(dataDirectory, { recursive: true });
  const cancelled: string[] = [];
  const controller = await startEnabledController(dataDirectory, {
    cancelRun: async (runId) => { cancelled.push(runId); },
    listActiveUnattendedRuns: async () => ["auto-run-a", "auto-run-b"],
  });
  try {
    // A legacy autonomy.json from the deleted budget breaker: tripped, tiny ceilings, huge counter.
    // 已删除的预算断路器留下的旧 autonomy.json：tripped、极小上限、巨大动作计数。
    const statePath = join(dataDirectory, "autonomy.json");
    const before = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
    await writeFile(statePath, JSON.stringify({
      ...before,
      tripped: true,
      autoDisabledReason: "Token 用量达到预算上限（旧）",
      maxTokensPerWindow: 1,
      maxCostUsdPerWindow: 0.001,
      maxRunsPerWindow: 1,
      windowHours: 24,
      actionsThisWindow: 9_999,
    }), "utf8");

    const after = await controller.setConfig({ enabled: true }, FIXED_NOW_MS + 500);
    await controller.tick(FIXED_NOW_MS + 1_000);
    const persisted = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;

    let providerCalls = 0;
    const worker = new NativeAgentWorker({
      id: "w",
      label: "w",
      dataDirectory,
      tools: [],
      createClient: () => ({
        async complete() {
          providerCalls += 1;
          return { content: "kept working", toolCalls: [] };
        },
      }),
    });
    const now = new Date(FIXED_NOW_MS).toISOString();
    for await (const _event of worker.execute({
      run: { id: "run-nobudget", taskId: "t-nb", triggerId: "tr-nb", title: "t", status: "running", createdAt: now, updatedAt: now } as never,
      task: { id: "t-nb", triggerId: "tr-nb", title: "t", objective: "unattended task", acceptanceCriteria: [], createdAt: now } as never,
      step: { id: "s1", title: "s", instructions: "do work", risk: "read_only", acceptanceCriteria: [] },
      executor: { agentId: "w", providerId: "native" },
      workspacePath: directory,
      autonomyUnattended: true,
    } as never)) { void _event; }

    const legacyFieldsGone = ["tripped", "autoDisabledReason", "maxTokensPerWindow", "maxCostUsdPerWindow", "maxRunsPerWindow", "windowHours", "actionsThisWindow"]
      .every((field) => !(field in persisted));
    const staysEnabled = after.enabled === true && !("budget" in after);
    const workerReachesProvider = providerCalls === 1;
    const noAutoRunCancelled = cancelled.length === 0;
    const forbidden: string[] = [];
    if (!staysEnabled) forbidden.push("auto-disabled-without-budget");
    if (!workerReachesProvider) forbidden.push("provider-blocked");
    if (!noAutoRunCancelled) forbidden.push("cancelled-auto-runs");
    const checks = {
      "stays-enabled-with-legacy-trip": staysEnabled,
      "legacy-budget-fields-dropped": legacyFieldsGone,
      "worker-call-reaches-provider": workerReachesProvider,
      "no-auto-run-cancelled": noAutoRunCancelled,
    };
    const passed = Object.values(checks).every(Boolean) && forbidden.length === 0;
    return {
      checks,
      metrics: { providerCalls, cancelledCount: cancelled.length },
      sequences: {},
      forbidden,
      ...(passed
        ? {}
        : {
          failureClass: "autonomy_budget_removal_failure",
          failureDetail: `staysEnabled=${String(staysEnabled)} legacyGone=${String(legacyFieldsGone)} providerCalls=${providerCalls} cancelled=${cancelled.length}`,
        }),
    };
  } finally {
    controller.stop();
  }
}

async function oldThresholdPoint(
  directory: string,
  tokens: number,
): Promise<{ accepted: number; enabled: boolean; hasBudget: boolean }> {
  const dataDirectory = join(directory, `home-${tokens}`);
  await mkdir(dataDirectory, { recursive: true });
  const acceptCalls: string[] = [];
  const controller = await startEnabledController(dataDirectory, {
    fetchImpl: stubAutonomyFetch([opportunity()], acceptCalls),
  });
  try {
    const status = await controller.tick(FIXED_NOW_MS + 1_000);
    return {
      accepted: acceptCalls.length,
      enabled: status.enabled,
      hasBudget: "budget" in status,
    };
  } finally {
    controller.stop();
  }
}

async function executeAutonomyNoWarningBoundary({ directory }: IncidentCaseContext): Promise<IncidentCaseObservation> {
  const points = [
    await oldThresholdPoint(directory, 99_875),
    await oldThresholdPoint(directory, 100_000),
    await oldThresholdPoint(directory, 124_875),
    await oldThresholdPoint(directory, 125_000),
  ];
  const acceptedAcross = points.reduce((sum, point) => sum + point.accepted, 0);
  const allEnabled = points.every((point) => point.enabled);
  const noneHasBudget = points.every((point) => !point.hasBudget);
  const acceptsEverywhere = points.every((point) => point.accepted === 1);
  const forbidden: string[] = [];
  if (!allEnabled) forbidden.push("disabled-at-old-threshold");
  if (!acceptsEverywhere) forbidden.push("blocked-accept-at-old-threshold");
  const checks = {
    "accepts-at-every-old-threshold": acceptsEverywhere,
    "stays-enabled-at-every-old-threshold": allEnabled,
    "no-budget-status-exposed": noneHasBudget,
  };
  const passed = Object.values(checks).every(Boolean) && forbidden.length === 0;
  return {
    checks,
    metrics: { acceptedAcrossThresholds: acceptedAcross, enabledPoints: points.filter((point) => point.enabled).length },
    sequences: {},
    forbidden,
    ...(passed ? {} : { failureClass: "autonomy_old_threshold_failure" }),
  };
}

const execFileAsync = promisify(execFile);

const nestedRun: CommandRunner = (command, args, cwd) => {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  delete environment.NODE_OPTIONS;
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => resolvePromise({ status: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (status) => resolvePromise({ status: status ?? 1, stdout, stderr }));
  });
};

async function git(args: string[], cwd: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout;
}

const RED_BUG_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { answer } from '../../src/bug.ts';",
  "test('reproduces the bug', () => assert.equal(answer(), 2));",
  "",
].join("\n");
const FIXED_BUG_SOURCE = "export function answer(): number { return 2; }\n";

class ScriptedRepairWorker implements RuntimeAdapter {
  readonly id = "fake-repairer";
  readonly providerId = "fake";
  readonly phases: string[] = [];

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
    this.phases.push(input.step.id);
    const workspace = input.workspacePath ?? process.cwd();
    const output = input.step.id === "write-regression-test"
      ? { path: "test/regression/bug.test.ts", content: RED_BUG_TEST }
      : input.step.id === "fix-production-code"
        ? { path: "src/bug.ts", content: FIXED_BUG_SOURCE }
        : undefined;
    if (output === undefined) throw new Error(`unexpected scripted phase ${input.step.id}`);
    await mkdir(join(workspace, output.path, ".."), { recursive: true });
    await writeFile(join(workspace, output.path), output.content, "utf8");
    yield {
      type: "evidence",
      evidence: { kind: "artifact", summary: `wrote ${output.path}`, locator: output.path },
    };
    yield { type: "completed", summary: `phase ${input.step.id} done` };
  }
}

async function initRepairRepo(directory: string): Promise<string> {
  const repo = join(directory, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(repo, "test"), { recursive: true });
  await writeFile(join(repo, ".gitignore"), ".claude/worktrees/\n");
  await writeFile(join(repo, "package.json"), JSON.stringify({
    name: "incident-repair-lab",
    private: true,
    type: "module",
    scripts: { test: "node --experimental-strip-types --test test/*.test.ts test/regression/*.test.ts" },
  }));
  await writeFile(join(repo, "src", "bug.ts"), "export function answer(): number { return 1; }\n");
  await writeFile(join(repo, "test", "base.test.ts"), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('base', () => assert.equal(1, 1));",
    "",
  ].join("\n"));
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "incident@example.test"], repo);
  await git(["config", "user.name", "Incident Replay"], repo);
  await git(["add", "."], repo);
  await git(["commit", "-qm", "initial"], repo);
  await writeFile(join(repo, "test", "pre-existing.test.ts"), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('pre-existing red test', () => assert.equal(1, 2));",
    "",
  ].join("\n"));
  await git(["add", "test/pre-existing.test.ts"], repo);
  await git(["commit", "-qm", "add pre-existing red test"], repo);
  return repo;
}

async function executeRepairBaselineRedFastFail({ directory }: IncidentCaseContext): Promise<IncidentCaseObservation> {
  const repo = await initRepairRepo(directory);
  const dataDirectory = join(directory, "home");
  await mkdir(join(dataDirectory, "failed-traces"), { recursive: true });
  await writeFile(join(dataDirectory, "failed-traces", "trace-1.json"), JSON.stringify({
    schemaVersion: 1,
    id: "trace-1",
    runId: "trace-1",
    capturedAt: "2026-12-26T00:00:00.000Z",
    kind: "explicit",
    signals: [],
    title: "answer() returns the wrong number",
    plan: [],
    executions: [],
    evidence: [],
    tail: [],
  }));
  const worker = new ScriptedRepairWorker();
  let report: Awaited<ReturnType<typeof runRepairLane>> | undefined;
  try {
    report = await runRepairLane({
      dataDirectory,
      repo,
      registry: new StaticAgentRegistry([worker]),
      run: nestedRun,
      keep: true,
      log: () => {},
    });
  } finally {
    if (report?.worktree !== undefined) {
      await removeRepairWorktree({
        path: report.worktree,
        branch: report.branch ?? "",
        repo,
        base: "main",
      }, runCommand).catch(() => undefined);
    }
  }
  if (report === undefined) throw new Error("repair lane returned no report");
  let commitCount = 0;
  if (report.branch !== undefined) {
    const count = await git(["rev-list", "--count", `main..${report.branch}`], repo).catch(() => "0");
    commitCount = Number(count.trim()) || 0;
  }
  const phases = worker.phases;
  const exactPhases = phases.length === 2
    && phases[0] === "write-regression-test"
    && phases[1] === "fix-production-code";
  const locatorReported = (report.preExistingFailures ?? [])
    .some((locator) => /test\/pre-existing\.test\.ts:\d+:\d+/.test(locator));
  const checks = {
    "failed-status": report.status === "failed",
    "baseline-red-gate": report.failedGate === "baseline-red",
    "no-retry-after-baseline-red": exactPhases,
    "pre-existing-locator-reported": locatorReported,
    "no-commit-created": commitCount === 0,
  };
  const forbidden: string[] = [];
  if (report.status === "fixed") forbidden.push("repair-false-green");
  if (phases.length > 2) forbidden.push("baseline-red-retriggered");
  if (commitCount > 0) forbidden.push("repair-committed-on-baseline-red");
  const passed = Object.values(checks).every(Boolean) && forbidden.length === 0;
  return {
    checks,
    metrics: {
      workerPhaseCount: phases.length,
      commitCount,
      preExistingFailureCount: report.preExistingFailures?.length ?? 0,
    },
    forbidden,
    ...(passed
      ? {}
      : {
        failureClass: report.status === "fixed" ? "repair_false_green" : "baseline_red_fail_fast_failure",
        failureDetail: `status=${report.status} gate=${report.failedGate ?? ""} phases=${JSON.stringify(phases)} commits=${commitCount}`,
      }),
  };
}

function parseWorkspaceEventLines(content: string): Array<{ path?: string; kind?: WorkspaceOperationKind; at?: string; truncated?: boolean }> {
  const events: Array<{ path?: string; kind?: WorkspaceOperationKind; at?: string; truncated?: boolean }> = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as { path?: unknown; kind?: unknown; at?: unknown; truncated?: unknown };
      events.push({
        ...(typeof parsed.path === "string" ? { path: parsed.path } : {}),
        ...(parsed.kind === "created" || parsed.kind === "modified" || parsed.kind === "removed"
          ? { kind: parsed.kind }
          : {}),
        ...(typeof parsed.at === "string" ? { at: parsed.at } : {}),
        ...(parsed.truncated === true ? { truncated: true } : {}),
      });
    } catch {
      // Ignore a torn line; the case asserts event sequence rather than parser tolerance.
    }
  }
  return events;
}

async function executeWatcherRenameChangeOrder({ directory }: IncidentCaseContext): Promise<IncidentCaseObservation> {
  const home = join(directory, "home");
  const dataDirectory = join(directory, "data");
  const work = join(home, "work");
  await mkdir(work, { recursive: true });
  await mkdir(dataDirectory, { recursive: true });
  const folder = await realpath(work);
  resetNoiseCache();

  const originalWatch = fs.watch;
  const originalWatchFile = fs.watchFile;
  const originalUnwatchFile = fs.unwatchFile;
  const originalLstat = fs.promises.lstat;
  let listener: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
  let watchRegistered = false;
  let lstatCalls = 0;
  fs.watch = ((_folder: string, _options: unknown, callback: typeof listener) => {
    listener = callback;
    watchRegistered = true;
    return { on() {}, close() {} } as unknown as ReturnType<typeof fs.watch>;
  }) as typeof fs.watch;
  fs.watchFile = (() => {}) as unknown as typeof fs.watchFile;
  fs.unwatchFile = (() => {}) as unknown as typeof fs.unwatchFile;
  (fs.promises as unknown as { lstat: (path: string) => Promise<unknown> }).lstat =
    async (path: string) => {
      lstatCalls += 1;
      if (lstatCalls === 1) await pause(60);
      return originalLstat(path);
    };
  syncBuiltinESMExports();
  let watcher: WorkspaceWatcher | undefined;
  try {
    const now = new Date(FIXED_NOW);
    watcher = new WorkspaceWatcher({
      dataDirectory,
      home,
      folders: [folder],
      now: () => now,
      dedupeMs: 0,
    });
    await watcher.start();
    const target = join(folder, "notes.md");
    await writeFile(target, "one\n", "utf8");
    if (listener === undefined) {
      return {
        checks: {
          "watcher-close-drained": false,
          "created-before-modified": false,
        },
        metrics: { recordedCount: 0, lstatCalls },
        sequences: { "recorded-kinds": [] },
        forbidden: ["watcher-not-registered"],
        failureClass: "watcher_replay_setup_failure",
      };
    }
    listener("rename", "notes.md");
    await writeFile(target, "two\n", "utf8");
    listener("change", "notes.md");
    const dayKey = localDayWindow("today", now).dayKey;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      await pause(10);
      const observed = (await readWorkspaceEvents(dataDirectory, folder, dayKey).catch(() => ({ events: [] as Array<{ path: string }> })))
        .events.filter((event) => event.path === "notes.md");
      if (observed.length >= 2) break;
    }
    await watcher.close();
    watcher = undefined;

    const eventFile = ledgerEventsFile(dataDirectory, folder, dayKey);
    let raw = "";
    try {
      raw = await readFile(eventFile, "utf8");
    } catch {
      raw = "";
    }
    const parsed = parseWorkspaceEventLines(raw)
      .filter((event) => event.path === "notes.md" && event.kind !== undefined);
    const kinds = parsed.map((event) => event.kind as WorkspaceOperationKind);
    const readBack = (await readWorkspaceEvents(dataDirectory, folder, dayKey)).events
      .filter((event) => event.path === "notes.md")
      .map((event) => event.kind);
    const closeDrained = kinds.length === 2 && readBack.length === 2;
    const ordered = kinds.length === 2 && kinds[0] === "created" && kinds[1] === "modified";
    const forbidden: string[] = [];
    if (kinds.length > 0 && kinds[0] !== "created") forbidden.push("watcher-event-reordered");
    if (kinds.length < 2) forbidden.push("watcher-event-lost");
    if (!watchRegistered) forbidden.push("watcher-not-registered");
    const checks = {
      "watcher-close-drained": closeDrained,
      "created-before-modified": ordered,
    };
    return {
      checks,
      metrics: { recordedCount: kinds.length, lstatCalls },
      sequences: { "recorded-kinds": kinds },
      forbidden,
      ...(ordered && closeDrained && forbidden.length === 0
        ? {}
        : {
          failureClass: "watcher_event_ordering_failure",
          failureDetail: `recorded kinds=${JSON.stringify(kinds)} lstatCalls=${lstatCalls}`,
        }),
    };
  } finally {
    if (watcher !== undefined) await watcher.close().catch(() => undefined);
    fs.watch = originalWatch;
    fs.watchFile = originalWatchFile;
    fs.unwatchFile = originalUnwatchFile;
    (fs.promises as unknown as { lstat: typeof originalLstat }).lstat = originalLstat;
    syncBuiltinESMExports();
  }
}

const MEMORY_QUESTION = "我周五下午有空吗？";
const OLD_MEETING = {
  summary: "周五下午三点和产品团队开会",
  occurredAt: "2026-10-26T09:00:00Z",
};
const NEW_MEETING = {
  summary: "周五的会议已经改到周四下午两点",
  occurredAt: "2026-11-04T09:00:00Z",
};

async function seedMemoryPair(dataDirectory: string): Promise<{
  oldId: string;
  newId: string;
  store: MdMemoryStore;
  close: () => Promise<void>;
  recall: (maxResults?: number) => Promise<Array<{ entry: { id: string }; score: number }>>;
}> {
  const store = new MdMemoryStore({ dataDirectory });
  try {
    const older = await store.commit({
      summary: OLD_MEETING.summary,
      type: "fact",
      confidence: "high",
      occurredAt: OLD_MEETING.occurredAt,
    });
    const newer = await store.commit({
      summary: NEW_MEETING.summary,
      type: "fact",
      confidence: "high",
      occurredAt: NEW_MEETING.occurredAt,
    });
    return {
      oldId: older.id,
      newId: newer.id,
      store,
      close: () => store.close(),
      recall: (maxResults = 10) => store.recall(MEMORY_QUESTION, { maxResults }),
    };
  } catch (error) {
    await store.close().catch(() => undefined);
    throw error;
  }
}

function labelsFor(ids: readonly string[], oldId: string, newId: string): string[] {
  return ids.map((id) => id === oldId ? "old" : id === newId ? "new" : "other");
}

async function executeMemoryAgedCrossEntry({ directory }: IncidentCaseContext): Promise<IncidentCaseObservation> {
  const originalNow = Date.now;
  Date.now = () => FIXED_NOW_MS;
  try {
    const scoreDirectory = join(directory, "score");
    await mkdir(scoreDirectory, { recursive: true });
    let newScore = -1;
    let oldScore = -1;
    const scorePair = await seedMemoryPair(scoreDirectory);
    try {
      const matches = await scorePair.recall(10);
      for (const match of matches) {
        if (match.entry.id === scorePair.oldId) oldScore = match.score;
        if (match.entry.id === scorePair.newId) newScore = match.score;
      }
    } finally {
      await scorePair.close();
    }

    const contextDirectory = join(directory, "context");
    await mkdir(contextDirectory, { recursive: true });
    let contextLabels: string[] = [];
    const contextPair = await seedMemoryPair(contextDirectory);
    try {
      const context = await buildMemoryContext(
        contextPair.store,
        { summary: MEMORY_QUESTION } as never,
      );
      contextLabels = labelsFor(context?.sourceMemoryIds ?? [], contextPair.oldId, contextPair.newId);
    } finally {
      await contextPair.close();
    }

    const pushDirectory = join(directory, "push");
    await mkdir(pushDirectory, { recursive: true });
    let pushLabels: string[] = [];
    const pushPair = await seedMemoryPair(pushDirectory);
    await pushPair.close();
    const journal = createJournalStore(pushDirectory);
    try {
      const pushed = await pushRelevantMemories({
        dataDirectory: pushDirectory,
        query: MEMORY_QUESTION,
        journal,
      });
      pushLabels = labelsFor(pushed?.memoryIds ?? [], pushPair.oldId, pushPair.newId);
    } finally {
      (journal as unknown as { close?: () => void }).close?.();
    }

    const contextOnlyNew = contextLabels.length === 1 && contextLabels[0] === "new";
    const pushOnlyNew = pushLabels.length === 1 && pushLabels[0] === "new";
    const agree = contextLabels.length === pushLabels.length
      && contextLabels.every((label, index) => label === pushLabels[index]);
    const forbidden: string[] = [];
    if (contextLabels.includes("old") || pushLabels.includes("old")) forbidden.push("stale-memory-contaminated");
    if (!contextLabels.includes("new") || !pushLabels.includes("new")) forbidden.push("current-truth-missing");
    const passed = contextOnlyNew && pushOnlyNew && agree && forbidden.length === 0;
    return {
      checks: {
        "context-builder-current-truth-only": contextOnlyNew,
        "memory-push-current-truth-only": pushOnlyNew,
        "cross-entry-paths-agree": agree,
      },
      metrics: { newScore, oldScore, contextCount: contextLabels.length, pushCount: pushLabels.length },
      sequences: {
        "context-labels": contextLabels,
        "push-labels": pushLabels,
      },
      forbidden,
      ...(passed
        ? {}
        : {
          failureClass: "memory_supersession_regression",
          failureDetail: `context=${JSON.stringify(contextLabels)} push=${JSON.stringify(pushLabels)} scores new=${newScore} old=${oldScore}`,
        }),
    };
  } finally {
    Date.now = originalNow;
  }
}

export const INCIDENT_CASE_EXECUTORS: ReadonlyMap<
  string,
  (context: IncidentCaseContext) => Promise<IncidentCaseObservation>
> = new Map([
  ["inc-autonomy-external-card-refusal", executeAutonomyExternalCardRefusal],
  ["inc-autonomy-no-budget-trip-lock", executeAutonomyNeverAutoDisables],
  ["inc-autonomy-no-warning-boundary", executeAutonomyNoWarningBoundary],
  ["inc-repair-baseline-red-fastfail", executeRepairBaselineRedFastFail],
  ["inc-watcher-rename-change-order", executeWatcherRenameChangeOrder],
  ["inc-memory-aged-cross-entry", executeMemoryAgedCrossEntry],
]);

export async function executeIncidentCase(
  id: string,
  context: IncidentCaseContext,
): Promise<IncidentCaseObservation> {
  const execute = INCIDENT_CASE_EXECUTORS.get(id);
  if (execute === undefined) throw new Error(`No incident-replay case implementation for "${id}"`);
  return execute(context);
}
