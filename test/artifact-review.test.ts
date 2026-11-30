/**
 * An artifact-contract gap is a decision, not a dead failure. A completed
 * worker with observation evidence but no promised artifact either gets a
 * model judge's accept or waits for the owner; the owner's accept completes the
 * run and reject fails it. These checks use a deterministic adapter, so no
 * model or network is involved.
 *
 * 产物合同缺口是一个决定，而不是死掉的失败。完成的 Worker 只有观察证据、没有承诺的产物时，
 * 要么得到模型裁判的接受，要么等待所有者；所有者接受则 Run 完成，拒绝则失败。这些检查使用
 * 确定性 Adapter，不涉及模型或网络。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ArtifactJudgeInput, ArtifactJudgeResult } from "../src/core/artifact-judge.ts";
import type { ExecutionEvent, RuntimeAdapter, RuntimeCapabilities, VerificationResult, Verifier } from "../src/core/contracts.ts";
import { checkJournalInvariants } from "../src/core/invariants.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { digestEvents, projectRunAudits } from "../src/audit/run-audit.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

/** A worker that reads a file and answers, but never writes the promised artifact. 只读文件并回答、从不写承诺产物的 Worker。 */
class ObservationOnlyAdapter implements RuntimeAdapter {
  readonly id = "researcher";
  readonly providerId = "demo";

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: true,
      work: ["research"],
      evidenceKinds: ["observation"],
    };
  }

  async *execute(): AsyncIterable<ExecutionEvent> {
    yield {
      type: "evidence",
      evidence: { kind: "observation", summary: "read_file read README.md", locator: "README.md" },
    };
    yield { type: "completed", summary: "The project is a local personal agent." };
  }
}

async function runOnce(
  t: { after: (fn: () => Promise<void>) => void },
  judge?: (input: ArtifactJudgeInput) => Promise<ArtifactJudgeResult>,
) {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-artifact-review-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  // The run-level verifier is not the subject here: these checks stop before
  // it, or use it only to show the accepted run closes.
  // Run 级验证器不是本测试的主体：这些检查在它之前停下，或只用它证明被接受的 Run 会结束。
  const verifier: Verifier = {
    async verify({ run, evidence }): Promise<VerificationResult> {
      return {
        runId: run.id,
        passed: true,
        summary: "The test verifier accepts every step.",
        checkedEvidenceIds: evidence.map((item) => item.id),
        createdAt: new Date().toISOString(),
      };
    },
  };
  const runtime = new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier,
    memory: new MemoryPipeline(journal),
    ...(judge === undefined ? {} : { artifactJudge: judge }),
  });
  const { run } = await runtime.acceptTrigger({
    kind: "query",
    summary: "Read the README and summarize it.",
    payload: {},
  });
  await runtime.attachPlan(run.id, {
    summary: "Read the README.",
    steps: [{
      id: "read",
      title: "Read the README",
      instructions: "Read README.md and write the summary to summary.md.",
      risk: "reversible_write",
      acceptanceCriteria: ["The summary is written"],
      subagents: [{
        id: "summary",
        agentId: "researcher",
        role: "researcher",
        title: "Summarize the README",
        objective: "Read README.md and write the summary to summary.md.",
        inputs: [],
        requiredCapabilities: ["research"],
        expectedArtifacts: [{
          id: "summary-file",
          kind: "artifact",
          description: "summary.md",
          required: true,
        }],
        acceptanceCriteria: ["A summary is returned"],
        risk: "reversible_write",
        budget: { maxDurationMs: 60_000, maxModelCalls: 10, maxToolCalls: 20, maxAttempts: 1 },
      }],
    }],
  });
  const result = await runtime.execute(run.id, new StaticAgentRegistry([new ObservationOnlyAdapter()]));
  return { runtime, journal, run, result };
}

test("a missing artifact with observation evidence waits for the owner instead of failing", async (t) => {
  const { runtime, journal, run, result } = await runOnce(t);
  assert.equal(result.status, "waiting_review");
  assert.equal(result.verification?.needsReview, true);
  assert.deepEqual(result.verification?.unverifiedCriteria, ["summary.md"]);

  const verified = (await journal.list()).filter((event) => event.type === "subagent.verified").at(-1);
  const payload = verified?.payload as { needsReview?: boolean; passed?: boolean } | undefined;
  assert.equal(payload?.needsReview, true);
  assert.equal(payload?.passed, false);

  const accepted = await runtime.reviewVerification(run.id, "accept");
  assert.equal(accepted.status, "completed");
  assert.equal(accepted.verification?.reviewedBy, "owner");
});

test("the owner can reject the same review", async (t) => {
  const { runtime, run, result } = await runOnce(t, async () => ({
    decision: "review",
    reason: "The file is the deliverable.",
  }));
  assert.equal(result.status, "waiting_review");
  const rejected = await runtime.reviewVerification(run.id, "reject");
  assert.equal(rejected.status, "failed");
});

test("a judge that accepts the evidence lets the run complete and records the deviation", async (t) => {
  let seen: ArtifactJudgeInput | undefined;
  const { journal, result } = await runOnce(t, async (input) => {
    seen = input;
    return { decision: "accept", reason: "The answer is in the observation." };
  });
  assert.equal(result.status, "completed");
  assert.equal(seen?.completion, "The project is a local personal agent.");
  assert.equal(seen?.missing[0]?.id, "summary-file");

  const verified = (await journal.list()).filter((event) => event.type === "subagent.verified").at(-1);
  const payload = verified?.payload as { passed?: boolean; judgedBy?: string; deviatedArtifacts?: string[] } | undefined;
  assert.equal(payload?.passed, true);
  assert.equal(payload?.judgedBy, "model");
  assert.deepEqual(payload?.deviatedArtifacts, ["summary-file"]);
});

/**
 * Every judge consultation leaves exactly one `verification.judged` event, and
 * the audit record carries it as `judge`. This is what lets a calibration score
 * the production judge against owner labels without rerunning anything.
 * 每次询问裁判都留下恰好一条 `verification.judged` 事件，审计记录把它带为 `judge`。
 * 正是这一点使校准无需重跑任何东西即可用所有者标注给生产裁判打分。
 */
async function judgedEvents(journal: JsonlJournalStore): Promise<Array<{ type: string; runId?: string; payload: unknown }>> {
  return (await journal.list()).filter((event) => event.type === "verification.judged");
}

test("one judge call appends exactly one verification.judged event with a digest of what it saw", async (t) => {
  const { journal, run } = await runOnce(t, async () => ({ decision: "accept", reason: "The answer is in the observation." }));
  const events = await judgedEvents(journal);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.runId, run.id);
  const payload = events[0]!.payload as { decision: string; reason: string; unavailable: boolean; inputDigest: string };
  assert.deepEqual({ decision: payload.decision, reason: payload.reason, unavailable: payload.unavailable }, {
    decision: "accept", reason: "The answer is in the observation.", unavailable: false,
  });
  assert.match(payload.inputDigest, /^[0-9a-f]{64}$/);

  // The event sits before the subagent.verified it informed, so a replay sees the verdict then its consequence.
  // 该事件位于它所影响的 subagent.verified 之前，重放时先看到判定、再看到后果。
  const all = await journal.list();
  const judgedAt = all.findIndex((event) => event.type === "verification.judged");
  const verifiedAt = all.findIndex((event) => event.type === "subagent.verified");
  assert.ok(judgedAt < verifiedAt);

  const [record] = projectRunAudits(all);
  assert.equal(record!.judge?.decision, "accept");
  assert.equal(record!.judge?.reason, "The answer is in the observation.");
  assert.equal(record!.judge?.unavailable, false);
  assert.equal(record!.judge?.inputDigest, payload.inputDigest);
  // It is part of what happened, so it is inside the digest, unlike the owner label: removing it changes the digest.
  // The projection digests the run's own events only, so the same set is rebuilt here.
  // 它是发生过的事的一部分，所以进摘要，不像所有者标注：去掉它会改变摘要。投影只对 Run 自己的
  // 事件做摘要，所以这里重建同一集合。
  const runEvents = [...all].sort((a, b) => a.sequence - b.sequence).filter((event) => event.runId === run.id);
  assert.equal(record!.digest, digestEvents(runEvents.filter((event) => event.type !== "audit.labeled")));
  assert.notEqual(record!.digest, digestEvents(runEvents.filter((event) => event.type !== "audit.labeled" && event.type !== "verification.judged")));
});

test("the same judge input yields the same digest across runs", async (t) => {
  const first = await runOnce(t, async () => ({ decision: "review", reason: "r" }));
  const second = await runOnce(t, async () => ({ decision: "review", reason: "r" }));
  const digestOf = async (journal: JsonlJournalStore): Promise<string> => ((await judgedEvents(journal))[0]!.payload as { inputDigest: string }).inputDigest;
  // Same objective, same evidence, same completion, different run ids: the digest is a function of the
  // judge's input only, so a later reader can tell which inputs a verdict was about.
  // 相同的目标、证据与完成摘要，不同的 Run id：摘要只是裁判输入的函数，因此后来的读者能分辨
  // 一个判定针对的是哪些输入。
  assert.equal(await digestOf(first.journal), await digestOf(second.journal));
  assert.notEqual(first.run.id, second.run.id);
});

test("an unavailable judge is journaled as unavailable, once, and the run still waits for the owner", async (t) => {
  // No judge configured: the runtime consults nothing and records that it could not.
  // 未配置裁判：运行时无处询问，并把这一点记录下来。
  const { journal, run, result } = await runOnce(t);
  assert.equal(result.status, "waiting_review");
  const events = await judgedEvents(journal);
  assert.equal(events.length, 1);
  const payload = events[0]!.payload as { decision: string; unavailable: boolean; inputDigest: string };
  assert.equal(payload.decision, "review");
  assert.equal(payload.unavailable, true);
  assert.match(payload.inputDigest, /^[0-9a-f]{64}$/);
  const [record] = projectRunAudits(await journal.list());
  assert.equal(record!.judge?.unavailable, true);
  assert.equal(record!.judge?.decision, "review");

  // A configured judge that throws is not the contract (judgeArtifactContract never throws), but an
  // unavailable answer must still produce exactly one event through the review path.
  // 配置的裁判抛错不符合契约（judgeArtifactContract 从不抛错），但不可用的回答仍必须经复核路径
  // 恰好产生一条事件。
  const configured = await runOnce(t, async () => ({ decision: "review", reason: "The judge was unavailable: ECONNREFUSED", unavailable: true }));
  assert.equal((await judgedEvents(configured.journal)).length, 1);
  assert.equal((await judgedEvents(configured.journal))[0]!.runId, configured.run.id);
});

test("the journal invariants hold with the judged event on both paths", async (t) => {
  const accepted = await runOnce(t, async () => ({ decision: "accept", reason: "ok" }));
  assert.deepEqual(checkJournalInvariants(await accepted.journal.list()), []);
  const reviewed = await runOnce(t);
  assert.deepEqual(checkJournalInvariants(await reviewed.journal.list()), []);
});

test("the review flow is unchanged: the judged event adds no second subagent.verified and no status change of its own", async (t) => {
  const { journal, result } = await runOnce(t, async () => ({ decision: "review", reason: "The file is the deliverable." }));
  assert.equal(result.status, "waiting_review");
  const all = await journal.list();
  assert.equal(all.filter((event) => event.type === "subagent.verified").length, 1);
  assert.equal(all.filter((event) => event.type === "verification.judged").length, 1);
  assert.equal(all.filter((event) => event.type === "run.status_changed").filter((event) => (event.payload as { status: string }).status === "waiting_review").length, 1);
  const verified = all.filter((event) => event.type === "subagent.verified").at(-1);
  const payload = verified?.payload as { passed?: boolean; needsReview?: boolean; judgedBy?: string; judgeReason?: string } | undefined;
  assert.equal(payload?.passed, false);
  assert.equal(payload?.needsReview, true);
  assert.equal(payload?.judgeReason, "The file is the deliverable.");
  assert.equal(payload?.judgedBy, "model");
});
