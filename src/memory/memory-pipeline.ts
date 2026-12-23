import type { Evidence, JournalEvent, MemoryCandidate, NewJournalEvent, Run, Task } from "../core/contracts.ts";
import type { JournalStore } from "../core/journal.ts";
import { workspaceExecutionLock, type WorkspaceLockOptions } from "../core/workspace-lock.ts";
import { readForRun, readTypes } from "../core/journal-types.ts";
import { isTaskRestatement, isUngroundedFailureLesson, redactMemoryPii } from "./memory-hygiene.ts";
import { isRealTaskTrigger, runLinkEvents, taskOutcomeFromEvents, type TaskOutcomeContext } from "./task-outcome.ts";

export interface PendingMemoryJob {
  run: Run;
  task: Task;
  evidence: Evidence[];
  /**
   * How the run ended. A failed run is mined for lessons (what went wrong and
   * how to avoid it) rather than for facts about a delivered result.
   * Run 的结局。失败的 Run 被用来提炼教训（哪里出错、如何避免），而不是交付结果的事实。
   */
  outcome?: "completed" | "failed";
  /**
   * How the run actually ended, rebuilt from the Journal: the final answer,
   * the verification verdict, the recorded failure, the owner's label. Context
   * for the miner, never a citation.
   * Run 真正的结局，由 Journal 重建：最终答复、验证结论、已记录的失败、所有者判定。
   * 供提炼器作为上下文，永远不是引用。
   */
  outcomeContext?: TaskOutcomeContext;
  /**
   * Whether the run's trigger marks it as the owner's or the Main Agent's real
   * work. A benchmark or repair-lane probe is not, and is not mined.
   * Run 的触发是否表明它是所有者或主 Agent 的真实工作。benchmark 或修复通道探针不是，
   * 也不被提炼。
   */
  realTask?: boolean;
  /** Replaces the built-in mining prompt; a function receives the job enriched with `relatedActiveMemories`. 替换内建提炼 Prompt；函数形式可拿到补齐 `relatedActiveMemories` 后的任务。 */
  promptOverride?: string | ((job: PendingMemoryJob) => string);
  /**
   * Marks a prompt override that already renders its own related-memory list,
   * so the miner does not append a duplicate supersession block.
   * 标记已经自行渲染相关记忆列表的 Prompt 覆盖，使提炼器不再重复追加取代规则块。
   */
  promptIncludesRelated?: boolean;
  /** Active memories related to this job's evidence, offered for `supersedesMemoryId`. 与本任务证据相关、可被选为 `supersedesMemoryId` 的活跃记忆。 */
  relatedActiveMemories?: Array<{ id: string; summary: string; type?: import("../core/contracts.ts").MemoryType }>;
}

export interface MemoryWorker {
  extract(job: PendingMemoryJob): Promise<MemoryCandidate[]>;
  /**
   * Optional detailed extraction that also reports validation rejections for audit.
   * 可选的详细提炼接口，同时返回校验拒绝明细供审计记录。
   */
  extractDetailed?(job: PendingMemoryJob): Promise<{ accepted: MemoryCandidate[]; rejected: Array<{ reason: string; summary: string }> }>;
}

/**
 * Memory is deliberately asynchronous. Completion of a user task records a
 * durable request, while extraction and later human/policy review happen out
 * of band. The worker never writes durable personal memory directly.
 *
 * Memory 被刻意设计为异步：任务完成只会写入一条持久化请求；提取以及后续的人或 Policy
 * 审核在主执行链之外进行。Worker 无权直接写入长期个人记忆。
 */
export class MemoryPipeline {
  readonly #journal: JournalStore;
  readonly #worker: MemoryWorker;
  readonly #lockPath?: string;
  #pending: PendingMemoryJob[] = [];

  constructor(journal: JournalStore, worker: MemoryWorker = new NoMiningWorker(), options: { lockPath?: string } = {}) {
    this.#journal = journal;
    this.#worker = worker;
    this.#lockPath = options.lockPath;
  }

  async request(run: Run, task: Task, evidence: Evidence[], outcome: "completed" | "failed" = "completed"): Promise<void> {
    await this.#journal.append(this.requestEvent(run, task, evidence, outcome));
    this.enqueue(run, task, evidence, outcome);
  }

  requestEvent(run: Run, task: Task, evidence: Evidence[], outcome: "completed" | "failed" = "completed"): NewJournalEvent {
    return {
      type: "memory.candidate.requested",
      runId: run.id,
      taskId: task.id,
      payload: {
        taskObjective: task.objective,
        sourceEvidenceIds: evidence.map((item) => item.id),
        outcome,
      },
    };
  }

  /**
   * Requests mining for a run that is already in the journal, e.g. one the owner
   * later labeled a failure. Returns false when the run cannot be rebuilt or was
   * already requested for this outcome.
   * 为已在 Journal 中的 Run 请求提炼，例如所有者事后标为失败的 Run。Run 无法重建或该结局已请求过时返回 false。
   */
  async requestFromJournal(runId: string, outcome: "completed" | "failed"): Promise<boolean> {
    // Only this run can answer whether it was already requested, so the read is
    // scoped to it instead of the whole journal.
    // 只有这个 Run 能回答"是否已被请求过"，因此读取范围限定在它上面。
    const events = await readForRun(this.#journal, runId);
    const already = events.some((event) => event.type === "memory.candidate.requested" && event.runId === runId
      && ((event.payload as { outcome?: unknown } | null)?.outcome === "failed" ? "failed" : "completed") === outcome);
    if (already) return false;
    const taskId = events.find((event) => event.type === "run.created" && event.runId === runId)?.taskId;
    if (taskId === undefined) return false;
    // The task event is indexed by task, not by run, so the run-scoped read above
    // cannot contain it. Fetch just the task marker rather than the whole journal.
    // 任务事件按 Task 而非 Run 索引，因此上面按 Run 的读取不会包含它。只取那条任务标记，
    // 而不是整本 Journal。
    const task = (await readTypes(this.#journal, ["task.created"])).find((event) => event.taskId === taskId);
    const job = rehydrateJob(task === undefined ? events : [...events, task], { runId, taskId, payload: { outcome } } as JournalEvent);
    if (job === undefined) return false;
    await this.request(job.run, job.task, job.evidence, outcome);
    return true;
  }

  enqueue(run: Run, task: Task, evidence: Evidence[], outcome: "completed" | "failed" = "completed", context: { outcomeContext?: TaskOutcomeContext; realTask?: boolean } = {}): void {
    if (!this.#pending.some((job) => job.run.id === run.id && (job.outcome ?? "completed") === outcome)) {
      this.#pending.push({
        run,
        task,
        evidence,
        outcome,
        ...(context.outcomeContext === undefined ? {} : { outcomeContext: context.outcomeContext }),
        ...(context.realTask === undefined ? {} : { realTask: context.realTask }),
      });
    }
  }

  async rebuild(): Promise<void> {
    // Only mining markers matter here; reading them by type keeps a rebuild from
    // walking the whole history.
    // 这里只关心提炼标记；按类型读取使重建不必走完整段历史。
    const events = await readTypes(this.#journal, [
      "memory.candidate.requested",
      "memory.candidate.extracted",
      "memory.candidate.proposed",
      "run.created",
      "task.created",
      "evidence.recorded",
      "trigger.received",
      "execution.completed",
      "execution.failed",
      "verification.completed",
      "run.status_changed",
      "audit.labeled",
    ]);
    const processedRunIds = processedRuns(events);

    const requested = events.filter((event) => event.type === "memory.candidate.requested");
    for (const request of requested) {
      const requestOutcome = (request.payload as { outcome?: unknown } | null)?.outcome === "failed" ? "failed" : "completed";
      if (request.runId === undefined || processedRunIds.has(`${request.runId}:${requestOutcome}`)) {
        continue;
      }
      const job = rehydrateJob(events, request);
      if (job !== undefined) {
        this.enqueue(job.run, job.task, job.evidence, job.outcome);
      }
    }
  }

  async processNext(runId?: string, options: WorkspaceLockOptions = {}): Promise<MemoryCandidate[]> {
    const index = runId === undefined ? 0 : this.#pending.findIndex((job) => job.run.id === runId);
    const job = index < 0 ? undefined : this.#pending.splice(index, 1)[0];
    return job === undefined ? [] : await this.processJob(job, options);
  }

  /**
   * Runs one job built from the journal rather than the in-memory queue. Used
   * by the conversation path, whose jobs accumulate in the journal and would
   * otherwise never be drained after a restart.
   * 处理一个从 Journal 构建、而非来自内存队列的任务。供对话路径使用：它的任务累积在
   * Journal 中，否则重启后永远不会被处理。
   */
  async processJob(job: PendingMemoryJob, options: WorkspaceLockOptions = {}): Promise<MemoryCandidate[]> {
    try {
      const process = async (): Promise<MemoryCandidate[]> => {
        await this.#journal.reload?.();
        const runEvents = await readForRun(this.#journal, job.run.id);
        if (processedRuns(runEvents).has(`${job.run.id}:${job.outcome ?? "completed"}`)) return [];
        // A trigger event carries no run id, so the Task marker and the trigger
        // it names are read by type and linked here.
        // 触发事件不带 Run id，因此按类型读取 Task 标记与它指向的触发，并在此关联。
        const linkEvents = runLinkEvents(runEvents, await readTypes(this.#journal, ["task.created", "trigger.received"]));
        // A run whose trigger does not mark it as real work is not mined: a
        // benchmark's synthetic objective would become durable memory about
        // something the owner never did. The verdict is rebuilt from the
        // Journal, so an enqueued job and a rehydrated one are judged alike.
        // 触发没有表明是真实工作的 Run 不被提炼：benchmark 的合成目标会变成关于所有者
        // 从未做过之事的持久记忆。判定从 Journal 重建，因此排队的任务与重建的任务受同样对待。
        if (!isRealTaskTrigger(linkEvents)) return [];
        // The outcome context is rebuilt here, so a job enqueued in memory and
        // one rehydrated from the Journal carry the same facts.
        // 结局上下文在此重建，使内存中排队的任务与从 Journal 重建的任务携带同样的事实。
        const enriched: PendingMemoryJob = {
          ...job,
          outcomeContext: taskOutcomeFromEvents(runEvents),
          realTask: isRealTaskTrigger(linkEvents),
        };
        const { accepted: candidates, rejected: validationRejected } = this.#worker.extractDetailed !== undefined
          ? await this.#worker.extractDetailed(enriched)
          : { accepted: await this.#worker.extract(enriched), rejected: [] };
        // A candidate that only repeats the task is refused before it can reach
        // the owner's review list: "what I was asked to do" is not something to
        // remember, and a miner that echoes the objective has learned nothing.
        // The type guard keeps a typed preference/fact/decision/commitment:
        // the owner may have stated exactly what the task asked for.
        // A failed run adds a second refusal: a procedure lesson that does not
        // cite an evidence item recording the failure is a guess about the
        // task, not a lesson from the run.
        // 只复述任务的候选在进入所有者审核列表前就被拒绝：“我被要求做什么”不是要记住的东西，
        // 复述目标的提炼器什么也没有学到。类型闸门会保留有类型的偏好/事实/决定/承诺：
        // 所有者可能原样说出了任务要求的事。失败 Run 还有第二道拒绝：没有引用记录失败的
        // Evidence 的 procedure 教训，只是对任务的猜测，不是从 Run 学到的教训。
        const restated = candidates.filter((candidate) => isTaskRestatement(candidate, job.task.objective));
        const ungrounded = candidates.filter((candidate) => !restated.includes(candidate)
          && isUngroundedFailureLesson(candidate, job.outcome, job.evidence));
        const dropped = [...restated, ...ungrounded];
        const droppedIds = new Set(dropped.map((candidate) => candidate.id));
        const durable = candidates.filter((candidate) => !droppedIds.has(candidate.id));
        const evidence = new Set(job.evidence.map((item) => item.id));
        if (durable.some((candidate) => candidate.runId !== job.run.id || candidate.sourceEvidenceIds.length === 0
          || candidate.sourceEvidenceIds.some((id) => !evidence.has(id)))) {
          throw new Error("A memory candidate cites evidence outside its source run.");
        }
        if (this.#journal.appendBatch === undefined) throw new Error("The journal cannot atomically publish memory candidates.");
        await this.#journal.appendBatch([
          ...durable.map((candidate): NewJournalEvent => ({
            type: "memory.candidate.proposed", runId: job.run.id, taskId: job.task.id, payload: candidate,
          })),
          {
            type: "memory.candidate.extracted",
            runId: job.run.id,
            taskId: job.task.id,
            payload: {
              count: durable.length,
              // The dropped text is journaled with PII redacted so a false
              // positive stays auditable instead of vanishing behind a count.
              // 被丢弃的文本经 PII 脱敏后写入 Journal，使假阳性可审计，而不是只剩一个计数。
              ...(dropped.length === 0 ? {} : {
                droppedRestatements: restated.length,
                ...(ungrounded.length === 0 ? {} : { droppedUngroundedFailureLessons: ungrounded.length }),
                droppedCandidates: dropped.map((candidate) => ({
                  id: candidate.id,
                  summary: redactMemoryPii(candidate.summary).text,
                  reason: restated.includes(candidate) ? "restatement" : "ungrounded_failure_lesson",
                })),
              }),
              // Validation rejections are audited with PII-redacted text only when non-empty.
              // 校验拒绝记录仅在非空时写入审计载荷，摘要一律先做 PII 脱敏。
              ...(validationRejected.length === 0 ? {} : {
                validationRejectedCount: validationRejected.length,
                validationRejected: validationRejected.map((item) => ({
                  reason: item.reason,
                  summary: redactMemoryPii(item.summary).text.slice(0, 200),
                })),
              }),
              outcome: job.outcome ?? "completed",
            },
          },
        ]);
        return durable;
      };
      return this.#lockPath === undefined ? await process() : await workspaceExecutionLock.run(this.#lockPath, process, options);
    } catch (error) {
      this.enqueue(job.run, job.task, job.evidence, job.outcome);
      throw error;
    }
  }

  hasPending(): boolean {
    return this.#pending.length > 0;
  }
}

/**
 * Keys are `runId:outcome`, so a run mined as completed can still be mined again
 * for lessons after the owner labels it a failure. Legacy events carry no
 * outcome and count as completed.
 * 键为 `runId:outcome`，因此按“完成”提炼过的 Run，在所有者把它标为失败后仍可再按教训提炼。
 * 旧事件没有 outcome，按“完成”计。
 */
function processedRuns(events: readonly JournalEvent[]): Set<string> {
  const keys = new Set<string>();
  const extracted = new Set<string>();
  for (const event of events) {
    if (event.runId === undefined || event.type !== "memory.candidate.extracted") continue;
    extracted.add(event.runId);
    keys.add(`${event.runId}:${(event.payload as { outcome?: unknown } | null)?.outcome === "failed" ? "failed" : "completed"}`);
  }
  // A proposal with no extraction marker is a legacy batch.
  // 没有提炼完成标记的提案属于旧批次。
  for (const event of events) {
    if (event.runId !== undefined && event.type === "memory.candidate.proposed" && !extracted.has(event.runId)) keys.add(`${event.runId}:completed`);
  }
  return keys;
}

/**
 * The pipeline's default worker: without a model there is no lesson to extract
 * from a finished task, so it proposes nothing.
 *
 * The previous default copied the task objective into a "procedure" candidate.
 * That turned every completed run into a review item whose text was the work
 * order said twice; every candidate in the owner's journal was that copy. A
 * miner is selected explicitly by `CLONE_AI_MEMORY_MINING=all`, and a missing
 * miner is not an error for a finished task.
 *
 * 流水线的默认 Worker：没有模型时，已完成任务里没有教训可提炼，因此它不提出任何候选。
 *
 * 上一版默认实现把任务目标复制成“流程”候选，使每个已完成的 Run 都变成一个审核项，而内容
 * 只是把工作单再说一遍；所有者 Journal 里的每一条候选都是这种复制。提炼器由
 * `CLONE_AI_MEMORY_MINING=all` 显式选择，缺少提炼器对已完成任务不是错误。
 */
class NoMiningWorker implements MemoryWorker {
  async extract(): Promise<MemoryCandidate[]> {
    return [];
  }
}

function rehydrateJob(events: JournalEvent[], request: JournalEvent): PendingMemoryJob | undefined {
  const run = events.find((event) => event.type === "run.created" && event.runId === request.runId)?.payload as Run | undefined;
  if (run === undefined) {
    return undefined;
  }

  const task = events.find((event) => event.type === "task.created" && event.taskId === request.taskId)?.payload as Task | undefined;
  if (task === undefined) {
    return undefined;
  }

  const evidence = events
    .filter((event) => event.type === "evidence.recorded" && event.runId === request.runId)
    .map((event) => event.payload as Evidence);
  const outcome = (request.payload as { outcome?: unknown } | null)?.outcome === "failed" ? "failed" : "completed";
  const runEvents = events.filter((event) => event.runId === request.runId);
  const linkEvents = runLinkEvents(runEvents, events);
  return {
    run,
    task,
    evidence,
    outcome,
    outcomeContext: taskOutcomeFromEvents(runEvents),
    realTask: isRealTaskTrigger(linkEvents),
  };
}
