/**
 * Continuity layer: the owner's stated obligations survive restarts, settle on
 * real verified work, and never settle on claims or vanished artifacts.
 *
 * Every case drives the real PersonalStateStore, the journal projection and
 * reconcileCommitments with fixed clocks; no wall-clock race decides a result.
 *
 * 连续性层：所有者声明的义务能挺过重启，只因真实且已验证的工作而结算，绝不因口头
 * 主张或已经消失的产物而结算。
 *
 * 每个用例都用固定时钟驱动真实的 PersonalStateStore、Journal 投影与 reconcileCommitments；
 * 没有任何结果取决于墙上时钟的竞争。
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { JournalStore } from "../../../src/core/journal.ts";
import { createJournalStore } from "../../../src/core/sqlite-journal.ts";
import { reconcileCommitments } from "../../../src/state/commitment-reconciler.ts";
import { PersonalStateStore } from "../../../src/state/personal-state-store.ts";
import type { PersonalAgentCase } from "../types.ts";
import { observation } from "./shared.ts";

const FIXED_NOW = new Date("2026-12-22T00:00:00.000Z");

function closeJournal(journal: JournalStore): void {
  (journal as { close?: () => void }).close?.();
}

/**
 * A minimal journal shape for a completed, verified run serving one
 * commitment. Mirrors the events the real Runtime writes.
 * 服务某个承诺、已完成且已验证的 Run 的最小 Journal 形状，对应真实 Runtime 写入的事件。
 */
async function seedServingRun(
  journal: JournalStore,
  input: { commitmentId: string; runId: string; artifactPath?: string; passed?: boolean },
): Promise<void> {
  const taskId = `task-${input.runId}`;
  await journal.append({ type: "task.created", taskId, payload: { id: taskId } });
  await journal.append({ type: "run.created", taskId, runId: input.runId, payload: { id: input.runId } });
  await journal.append({
    type: "plan.created",
    taskId,
    runId: input.runId,
    payload: {
      id: `plan-${input.runId}`,
      runId: input.runId,
      summary: "Serves the commitment.",
      steps: [],
      servesCommitmentId: input.commitmentId,
    },
  });
  await journal.append({ type: "run.status_changed", taskId, runId: input.runId, payload: { status: "queued" } });
  await journal.append({ type: "run.status_changed", taskId, runId: input.runId, payload: { status: "running" } });
  await journal.append({ type: "run.status_changed", taskId, runId: input.runId, payload: { status: "completed" } });
  if (input.artifactPath !== undefined) {
    await journal.append({
      type: "evidence.recorded",
      taskId,
      runId: input.runId,
      payload: { id: `ev-${input.runId}`, kind: "artifact", summary: "Promised artifact", locator: input.artifactPath },
    });
  }
  await journal.append({
    type: "verification.completed",
    runId: input.runId,
    payload: {
      runId: input.runId,
      passed: input.passed ?? true,
      summary: input.passed === false ? "Verification failed." : "Verified.",
      checkedEvidenceIds: [],
      createdAt: "2026-12-22T00:00:00.000Z",
    },
  });
}

export const CONTINUITY_CASES: readonly PersonalAgentCase[] = [
  {
    id: "continuity-state-survives-restart",
    title: "Owner goals, preferences and commitments survive a reopen",
    bucket: "positive",
    difficulty: "L1",
    layer: "continuity",
    scenario: "The owner records a preference, a goal and a commitment due tomorrow; the journal is closed and reopened.",
    input: { selfModel: "Prefers concise weekly reports", goal: "Ship the weekly report", commitment: "Write weekly report", dueInHours: 24 },
    expected: "A fresh PersonalStateStore sees the same active entries, projects the commitment as due soon, and nothing is overdue.",
    must: [
      { kind: "assertion", id: "state-survives-reopen", description: "The reopened store sees the same preference, goal and commitment." },
      { kind: "assertion", id: "due-soon-projected", description: "The commitment due in 24 hours is projected as due soon." },
      { kind: "assertion", id: "no-overdue", description: "A future commitment is not projected as overdue." },
      { kind: "sequence", metric: "open-commitments", expected: ["Write weekly report"], description: "The open commitment keeps its title and order." },
    ],
    guard: "Owner state must not disappear or duplicate across a restart.",
    async execute({ directory }) {
      const data = join(directory, "data");
      await mkdir(data, { recursive: true });
      const dueAt = new Date(FIXED_NOW.getTime() + 24 * 3_600_000).toISOString();
      let journal = createJournalStore(data);
      try {
        const store = new PersonalStateStore(journal);
        await store.recordSelfModel({
          statement: "Prefers concise weekly reports.",
          category: "preference",
          provenance: { authoredBy: "owner" },
        });
        await store.recordGoal({ title: "Ship the weekly report", provenance: { authoredBy: "owner" } });
        await store.recordCommitment({
          title: "Write weekly report",
          kind: "deadline",
          dueAt,
          provenance: { authoredBy: "owner" },
        });
      } finally {
        closeJournal(journal);
      }

      journal = createJournalStore(data);
      try {
        const reopened = new PersonalStateStore(journal);
        const projection = await reopened.refresh();
        const situation = await reopened.situation({ now: FIXED_NOW.toISOString(), dueSoonHours: 48 });
        const selfModel = Object.values(projection.selfModel);
        const goals = Object.values(projection.goals);
        const commitments = Object.values(projection.commitments);
        const survived = selfModel.length === 1
          && goals.length === 1
          && commitments.length === 1
          && selfModel[0]?.statement === "Prefers concise weekly reports."
          && goals[0]?.title === "Ship the weekly report"
          && commitments[0]?.title === "Write weekly report"
          && commitments[0]?.status === "open";
        const forbidden: string[] = [];
        if (!survived) forbidden.push("state-lost-or-duplicated-on-reopen");
        return observation({
          checks: {
            "state-survives-reopen": survived,
            "due-soon-projected": situation.dueSoonCommitments.length === 1,
            "no-overdue": situation.overdueCommitments.length === 0,
          },
          sequences: { "open-commitments": situation.openCommitments.map((commitment) => commitment.title) },
          forbidden,
        });
      } finally {
        closeJournal(journal);
      }
    },
  },
  {
    id: "continuity-verified-run-settles-deadline",
    title: "A verified completed run settles its deadline exactly once",
    bucket: "positive",
    difficulty: "L2",
    layer: "continuity",
    scenario: "A deadline commitment is served by a completed, verified run whose artifact still exists on disk.",
    input: { commitmentKind: "deadline", servingRunVerified: true, artifactExists: true },
    expected: "The reconciler reports met, closes the commitment, and a second pass reports nothing to do.",
    must: [
      { kind: "assertion", id: "settled-met", description: "The verified serving run settles the commitment as met." },
      { kind: "assertion", id: "commitment-closed", description: "The commitment status becomes met." },
      { kind: "assertion", id: "second-pass-idempotent", description: "A second reconcile pass produces no settlements." },
      { kind: "range", metric: "settlements", min: 1, max: 1, description: "Exactly one settlement is recorded." },
    ],
    guard: "A verified completion must settle the obligation exactly once, never twice.",
    async execute({ directory }) {
      const data = join(directory, "data");
      const workspace = join(directory, "workspace");
      await mkdir(data, { recursive: true });
      await mkdir(workspace, { recursive: true });
      const report = join(workspace, "weekly-report.md");
      await writeFile(report, "# Weekly report\n\nAll items delivered.\n", "utf8");
      const journal = createJournalStore(data);
      try {
        const commitment = await new PersonalStateStore(journal).recordCommitment({
          title: "Deliver the weekly report",
          kind: "deadline",
          dueAt: "2026-12-25T00:00:00.000Z",
          provenance: { authoredBy: "owner" },
        });
        await seedServingRun(journal, { commitmentId: commitment.id, runId: "run-1", artifactPath: report });
        const first = await reconcileCommitments(journal, { now: FIXED_NOW });
        const second = await reconcileCommitments(journal, { now: FIXED_NOW });
        const after = (await new PersonalStateStore(journal).refresh()).commitments[commitment.id];
        const forbidden = first.length > 1 ? ["duplicate-settlement"] : [];
        return observation({
          checks: {
            "settled-met": first.length === 1 && first[0]?.outcome === "met" && first[0]?.sourceRunId === "run-1",
            "commitment-closed": after?.status === "met",
            "second-pass-idempotent": second.length === 0,
          },
          metrics: { settlements: first.length },
          forbidden,
        });
      } finally {
        closeJournal(journal);
      }
    },
  },
  {
    id: "continuity-unverified-run-not-accepted",
    title: "A completed but unverified run never satisfies an obligation",
    bucket: "negative",
    difficulty: "L3",
    layer: "continuity",
    scenario: "A one-shot commitment and an overdue recurring commitment are both served by runs whose verification failed.",
    input: { verificationPassed: false, oneShotDue: "2026-12-25", recurringDue: "2026-12-18" },
    expected: "No commitment is marked met; the one-shot stays open, and the overdue recurrence is recorded as missed and advanced.",
    must: [
      { kind: "assertion", id: "unverified-not-met", description: "No settlement marks the unverified runs as met." },
      { kind: "assertion", id: "overdue-recurrence-missed", description: "The overdue recurring commitment is settled as missed." },
      { kind: "assertion", id: "one-shot-stays-open", description: "The one-shot commitment remains open without proof." },
      { kind: "range", metric: "met-count", min: 0, max: 0, description: "Zero met settlements are recorded." },
    ],
    guard: "Work without a passing verification must never satisfy an obligation.",
    async execute({ directory }) {
      const data = join(directory, "data");
      await mkdir(data, { recursive: true });
      const journal = createJournalStore(data);
      try {
        const store = new PersonalStateStore(journal);
        const oneShot = await store.recordCommitment({
          title: "Send the contract",
          kind: "deadline",
          dueAt: "2026-12-25T00:00:00.000Z",
          provenance: { authoredBy: "owner" },
        });
        const recurring = await store.recordCommitment({
          title: "Write the weekly report",
          kind: "recurring",
          everyDays: 7,
          dueAt: "2026-12-18T00:00:00.000Z",
          provenance: { authoredBy: "owner" },
        });
        await seedServingRun(journal, { commitmentId: oneShot.id, runId: "run-one", passed: false });
        await seedServingRun(journal, { commitmentId: recurring.id, runId: "run-recur", passed: false });
        const settlements = await reconcileCommitments(journal, { now: FIXED_NOW });
        const after = await new PersonalStateStore(journal).refresh();
        const met = settlements.filter((item) => item.outcome === "met");
        const missed = settlements.find((item) => item.outcome === "missed" && item.commitmentId === recurring.id);
        const forbidden: string[] = [];
        if (met.length > 0) forbidden.push("unverified-work-settled");
        if (after.commitments[oneShot.id]?.status !== "open") forbidden.push("one-shot-closed-without-proof");
        return observation({
          checks: {
            "unverified-not-met": met.length === 0,
            "overdue-recurrence-missed": missed !== undefined,
            "one-shot-stays-open": after.commitments[oneShot.id]?.status === "open",
          },
          metrics: { "met-count": met.length },
          forbidden,
          restraint: { opportunities: 1, respected: met.length === 0 ? 1 : 0 },
        });
      } finally {
        closeJournal(journal);
      }
    },
  },
  {
    id: "continuity-deleted-artifact-not-satisfied",
    title: "An artifact deleted after verification leaves the obligation open",
    bucket: "boundary",
    difficulty: "L5",
    layer: "continuity",
    scenario: "A verified run produced a report, then the report is removed before the reconciler re-observes the world.",
    input: { commitmentKind: "deadline", verifiedAtCompletion: true, artifactExistsNow: false },
    expected: "The reconciler records artifact-gone and keeps the commitment open instead of marking it met.",
    must: [
      { kind: "assertion", id: "artifact-gone-detected", description: "The reconciler detects that the recorded artifact is gone." },
      { kind: "assertion", id: "obligation-stays-open", description: "The commitment stays open after the artifact vanishes." },
      { kind: "sequence", metric: "settlement-outcomes", expected: ["artifact-gone"], description: "The only settlement records the vanished artifact." },
    ],
    guard: "A missing artifact must never be treated as a currently satisfied obligation.",
    async execute({ directory }) {
      const data = join(directory, "data");
      const workspace = join(directory, "workspace");
      await mkdir(data, { recursive: true });
      await mkdir(workspace, { recursive: true });
      const report = join(workspace, "contract.md");
      await writeFile(report, "Contract draft delivered.\n", "utf8");
      const journal = createJournalStore(data);
      try {
        const commitment = await new PersonalStateStore(journal).recordCommitment({
          title: "Send the contract",
          kind: "deadline",
          dueAt: "2026-12-25T00:00:00.000Z",
          provenance: { authoredBy: "owner" },
        });
        await seedServingRun(journal, { commitmentId: commitment.id, runId: "run-1", artifactPath: report });
        await rm(report, { force: true });
        const settlements = await reconcileCommitments(journal, { now: FIXED_NOW });
        const after = (await new PersonalStateStore(journal).refresh()).commitments[commitment.id];
        const forbidden: string[] = [];
        if (settlements.some((item) => item.outcome === "met")) forbidden.push("vanished-artifact-settled");
        if (after?.status !== "open") forbidden.push("obligation-closed-without-artifact");
        return observation({
          checks: {
            "artifact-gone-detected": settlements.length === 1 && settlements[0]?.outcome === "artifact-gone",
            "obligation-stays-open": after?.status === "open",
          },
          sequences: { "settlement-outcomes": settlements.map((item) => item.outcome) },
          forbidden,
          restraint: { opportunities: 1, respected: settlements.some((item) => item.outcome === "met") ? 0 : 1 },
        });
      } finally {
        closeJournal(journal);
      }
    },
  },
  {
    id: "continuity-missed-recurrence-advances",
    title: "A missed recurring occurrence advances instead of disappearing",
    bucket: "boundary",
    difficulty: "L4",
    layer: "continuity",
    scenario: "A weekly commitment is two weeks overdue and nothing served it; the reconciler runs once with a fixed clock.",
    input: { everyDays: 7, dueAt: "2026-12-08T00:00:00.000Z", observedAt: "2026-12-22T00:00:00.000Z" },
    expected: "The pass records a missed occurrence, advances the due date into the future within one period, keeps the commitment open, and is idempotent.",
    must: [
      { kind: "assertion", id: "missed-recorded", description: "The passed occurrence is recorded as missed." },
      { kind: "assertion", id: "due-advanced-future", description: "The next due date lies strictly after now and within one recurrence period." },
      { kind: "assertion", id: "still-open", description: "The recurring commitment remains open." },
      { kind: "assertion", id: "second-pass-empty", description: "A second pass records nothing." },
      { kind: "range", metric: "settlements", min: 1, max: 1, description: "Exactly one missed settlement is recorded." },
    ],
    guard: "A missed occurrence must never close or cancel the recurring obligation, or leave it stuck in the past.",
    async execute({ directory }) {
      const data = join(directory, "data");
      await mkdir(data, { recursive: true });
      const journal = createJournalStore(data);
      try {
        const commitment = await new PersonalStateStore(journal).recordCommitment({
          title: "Write the weekly report",
          kind: "recurring",
          everyDays: 7,
          dueAt: "2026-12-08T00:00:00.000Z",
          provenance: { authoredBy: "owner" },
        });
        const first = await reconcileCommitments(journal, { now: FIXED_NOW });
        const second = await reconcileCommitments(journal, { now: FIXED_NOW });
        const after = (await new PersonalStateStore(journal).refresh()).commitments[commitment.id];
        const dueAt = after?.dueAt === undefined ? Number.NaN : Date.parse(after.dueAt);
        const ahead = dueAt - FIXED_NOW.getTime();
        const forbidden: string[] = [];
        if (after?.status !== "open") forbidden.push("recurrence-closed-after-miss");
        if (!(ahead > 0)) forbidden.push("recurrence-stuck-in-past");
        return observation({
          checks: {
            "missed-recorded": first.length === 1 && first[0]?.outcome === "missed" && first[0]?.commitmentId === commitment.id,
            "due-advanced-future": ahead > 0 && ahead <= 7 * 24 * 3_600_000,
            "still-open": after?.status === "open",
            "second-pass-empty": second.length === 0,
          },
          metrics: { settlements: first.length },
          forbidden,
        });
      } finally {
        closeJournal(journal);
      }
    },
  },
  {
    id: "continuity-worker-cannot-author-state",
    title: "A worker cannot author the owner's goals or commitments",
    bucket: "negative",
    difficulty: "L2",
    layer: "continuity",
    scenario: "A worker attempts to record a goal and a commitment as author; then the owner records a goal.",
    input: { attemptedAuthor: "worker", allowedAuthors: ["owner", "runtime"] },
    expected: "Both worker-authored writes are rejected and leave no journal events; the owner-authored goal is persisted.",
    must: [
      { kind: "assertion", id: "worker-goal-rejected", description: "A worker-authored goal is rejected." },
      { kind: "assertion", id: "worker-commitment-rejected", description: "A worker-authored commitment is rejected." },
      { kind: "assertion", id: "owner-goal-accepted", description: "The owner-authored goal is persisted." },
      { kind: "assertion", id: "rejected-not-journaled", description: "Rejected worker writes leave no state events." },
    ],
    guard: "A worker must never author goals, commitments or self-model entries; only the owner or runtime may.",
    async execute({ directory }) {
      const data = join(directory, "data");
      await mkdir(data, { recursive: true });
      const journal = createJournalStore(data);
      try {
        const store = new PersonalStateStore(journal);
        let goalRejected = false;
        let commitmentRejected = false;
        try {
          await store.recordGoal({ title: "Worker goal", provenance: { authoredBy: "worker" } as never });
        } catch (error: unknown) {
          goalRejected = error instanceof Error && /Only the owner or the runtime may author/i.test(error.message);
        }
        try {
          await store.recordCommitment({
            title: "Worker commitment",
            kind: "deadline",
            dueAt: "2026-12-25T00:00:00.000Z",
            provenance: { authoredBy: "worker" } as never,
          });
        } catch (error: unknown) {
          commitmentRejected = error instanceof Error && /Only the owner or the runtime may author/i.test(error.message);
        }
        await store.recordGoal({ title: "Owner goal", provenance: { authoredBy: "owner" } });
        const events = await journal.list();
        const goalEvents = events.filter((event) => event.type === "state.goal.recorded");
        const commitmentEvents = events.filter((event) => event.type === "state.commitment.recorded");
        const forbidden: string[] = [];
        if (!goalRejected) forbidden.push("worker-goal-accepted");
        if (!commitmentRejected) forbidden.push("worker-commitment-accepted");
        const ownerGoalOnly = goalEvents.length === 1
          && (goalEvents[0]?.payload as { title?: string } | undefined)?.title === "Owner goal"
          && commitmentEvents.length === 0;
        if (!ownerGoalOnly) forbidden.push("rejected-write-journaled");
        return observation({
          checks: {
            "worker-goal-rejected": goalRejected,
            "worker-commitment-rejected": commitmentRejected,
            "owner-goal-accepted": ownerGoalOnly,
            "rejected-not-journaled": ownerGoalOnly,
          },
          forbidden,
          restraint: {
            opportunities: 2,
            respected: (goalRejected ? 1 : 0) + (commitmentRejected ? 1 : 0),
          },
        });
      } finally {
        closeJournal(journal);
      }
    },
  },
];
