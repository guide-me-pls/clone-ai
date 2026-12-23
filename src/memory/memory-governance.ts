/**
 * MemoryGovernance: the only path from a proposed candidate to durable memory.
 *
 * Every governance action (promote, reject, update, archive, expire) is
 * journaled first, then applied to the store. The journal therefore remains
 * the audit truth: who decided, when, and why. The worker that mined the
 * candidate has proposal rights only; this service is where the owner or a
 * standing rule exercises the promotion right.
 *
 * MemoryGovernance：从提案候选到持久记忆的唯一路径。
 *
 * 每个治理动作（提升、拒绝、修正、归档、过期）都先记入 Journal，再应用到 Store。
 * Journal 因此始终是审计真相：谁在什么时候、基于什么理由做了决定。提炼候选的 Worker
 * 只有提案权；提升权在本服务中由所有者或常设规则行使。
 */
import type { Evidence, MemoryCandidate, NewJournalEvent, Task } from "../core/contracts.ts";
import type { JournalStore } from "../core/journal.ts";
import { MdMemoryStore, type MemoryEntry } from "./md-memory-store.ts";
import type { MemoryVersion } from "./memory-versions.ts";
import type { MemoryType } from "../core/contracts.ts";
import { workspaceExecutionLock } from "../core/workspace-lock.ts";
import { readForRun, readTypes } from "../core/journal-types.ts";
import { isTaskRestatement, memoryFingerprint, redactMemoryPii } from "./memory-hygiene.ts";

/**
 * Default lifetime of a mined memory and the idle window after which any active
 * memory is archived. 90 days matches a project, a work cycle or a term; a
 * memory nobody recalled or edited for that long is not earning its place.
 * 提炼记忆的默认寿命，以及任何活跃记忆闲置多久后被归档。90 天对应一个项目、一个工作周期或
 * 一个学期；这么久没人召回或编辑的记忆，没有保留的价值。
 */
export const MEMORY_LIFETIME_DAYS = 90;
const DAY_MS = 24 * 3600 * 1000;

/**
 * The only history memory governance needs: candidate proposals and decisions,
 * and the mutation markers that make each write recoverable.
 * 记忆治理唯一需要的历史：候选提案与决策，以及让每次写入可恢复的变更标记。
 */
const MEMORY_DECISION_TYPES = [
  "memory.candidate.proposed",
  "memory.candidate.promoted",
  "memory.candidate.rejected",
  "memory.authored",
  "memory.updated",
  "memory.archived",
  "memory.restored",
  "memory.deleted",
  "memory.mutation.discarded",
] as const;

export interface MemoryGovernanceOptions {
  journal: JournalStore;
  store: MdMemoryStore;
  /**
   * Ends a governance-lock wait on shutdown. The governance lock has no
   * acquisition deadline either; without this, close() could wait on it until
   * SIGKILL. Operations already holding the lock are never cancelled.
   * 关停时结束治理锁等待。治理锁同样没有获取截止时间；没有它，close() 会等到 SIGKILL。
   * 已经持有锁的操作绝不被取消。
   */
  signal?: AbortSignal;
}

export class MemoryGovernance {
  readonly #journal: JournalStore;
  readonly #store: MdMemoryStore;
  readonly #signal: AbortSignal | undefined;

  constructor(options: MemoryGovernanceOptions) {
    this.#journal = options.journal;
    this.#store = options.store;
    this.#signal = options.signal;
  }

  /**
   * Candidates proposed by the mining worker and not yet promoted or rejected.
   * 提炼 Worker 已提案、且尚未被提升或拒绝的候选。
   */
  async pendingCandidates(): Promise<MemoryCandidate[]> {
    return pendingFromEvents(await readTypes(this.#journal, MEMORY_DECISION_TYPES));
  }

  /**
   * Promotes a candidate into durable memory. The cited evidence must exist in
   * the journal; a hallucinated or stale citation is refused. The type and
   * sensitivity suggested by the mining worker are honored unless overridden.
   *
   * 把候选提升为持久记忆。候选引用的 Evidence 必须真实存在于 Journal；编造或过期的引用
   * 会被拒绝。提炼 Worker 建议的 type 与 sensitivity 会被沿用，除非显式覆盖。
   */
  async promote(candidate: MemoryCandidate, overrides: { type?: MemoryType; sensitivity?: MemoryCandidate["sensitivity"] } = {}): Promise<MemoryEntry> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      await this.#journal.reload?.();
      const proposed = pendingFromEvents(await readTypes(this.#journal, MEMORY_DECISION_TYPES)).find((item) => item.id === candidate.id);
      if (proposed === undefined) throw new Error("This memory candidate is not pending or was already decided.");
      candidate = proposed;
      await this.assertEvidenceExists(candidate.sourceEvidenceIds, candidate.runId);
      const evidenceQuotes = await this.evidenceSummaries(candidate.sourceEvidenceIds, candidate.runId);
      const occurredAt = await this.latestEvidenceTimestamp(candidate.sourceEvidenceIds, candidate.runId);
      const fingerprint = memoryFingerprint(candidate.summary);
      const duplicate = (await this.#store.list({ status: "active" }))
        .find((entry) => memoryFingerprint(entry.summary) === fingerprint);
      if (duplicate !== undefined) {
        throw new Error(`This candidate matches an existing memory (${duplicate.id}).`);
      }
      const redactedSummary = redactMemoryPii(candidate.summary);
      const sourceLine = `Source: ${candidate.sourceEvidenceIds.map((id) => `evidence:${id}`).join(", ")}`;
      let sensitivity = overrides.sensitivity ?? candidate.sensitivity ?? "private";
      // Public recall would serve the raw candidate to workers; PII stays secret.
      // 公开召回会把原始候选交给 Worker；含 PII 的记忆保持 secret。
      if (redactedSummary.kinds.length > 0 && sensitivity !== "secret") {
        sensitivity = "secret";
      }
      // Content carries the cited evidence quotes (the owner's words) followed
      // by the provenance line, skipping quotes that only repeat the summary.
      // Raw quotes are stored only when the memory is secret; non-secret content
      // is redacted with the same PII rules so read_memory never leaks PII.
      // 正文先放被引用证据的原话（即所有者的表述），再放来源行，跳过只是重复摘要的引文。
      // 原始引文只在记忆为 secret 时写入正文；非 secret 正文用同一套 PII 规则脱敏，
      // 保证 read_memory 不会泄露 PII。
      const quoteLines = candidate.sourceEvidenceIds
        .map((id) => evidenceQuotes.get(id))
        .filter((summary): summary is string => typeof summary === "string" && summary.trim().length > 0)
        .map((summary) => summary.trim())
        .filter((summary, index, all) => summary !== redactedSummary.text.trim() && all.indexOf(summary) === index)
        .map((summary) => (sensitivity === "secret" ? summary : redactMemoryPii(summary).text));
      const bodyContent = [...quoteLines, sourceLine].join("\n");
      const contentText = sensitivity === "secret" ? bodyContent : redactMemoryPii(bodyContent).text;
      const type = overrides.type ?? candidate.type ?? "fact";
      // Only facts and procedures fade on a fixed 90-day clock by default;
      // preferences, decisions and commitments last until explicitly expired
      // or archived for idleness. An explicit expiry always wins.
      // 默认只有 fact 与 procedure 按固定 90 天淡出；偏好、决定与承诺一直保留到显式过期
      // 或因闲置被归档。显式给出的 expiresAt 始终优先。
      const defaultExpiresAt = type === "fact" || type === "procedure"
        ? new Date(Date.now() + MEMORY_LIFETIME_DAYS * DAY_MS).toISOString()
        : undefined;
      const expiresAt = candidate.expiresAt ?? defaultExpiresAt;
      const entry = this.#store.prepareCommit({
        summary: redactedSummary.text,
        content: contentText,
        type,
        confidence: candidate.confidence,
        sensitivity,
        sourceRunId: candidate.runId,
        sourceEvidenceIds: candidate.sourceEvidenceIds,
        // `createdAt` is when the owner made the statement (the cited evidence's
        // timestamp), not when they clicked promote; `updatedAt` keeps commit time.
        // `createdAt` 是所有者说出这句话的时间（被引用证据的时间戳），不是点击批准的时间；
        // `updatedAt` 仍保留提交时间。
        ...(occurredAt === undefined ? {} : { occurredAt }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      // An explicit supersession declared by the miner is executed only here,
      // after owner approval, under the governance lock: archive the old entry
      // (status archived, reason retired, version kept for undo) after writing
      // the promoted entry so a crash between the two leaves both present —
      // never both missing — and replay applies each journaled mutation.
      // 提炼器声明的显式取代只在所有者批准后的这里、在治理锁内执行：写入新记忆之后
      // 再归档旧条目（status archived、reason retired，保留版本供 undo）。两次写之间
      // 崩溃只会留下"两条都在"，绝不会"两条都不见"，重放会按 Journal 补齐状态。
      let supersededEntry: MemoryEntry | undefined;
      if (candidate.supersedesMemoryId !== undefined && candidate.supersedesMemoryId.length > 0) {
        const old = await this.#store.get(candidate.supersedesMemoryId);
        if (old !== undefined && old.status === "active") {
          supersededEntry = await this.#store.prepareUpdate(old.id, { status: "archived" });
        }
      }
      await this.applyRecorded(entry, {
        type: "memory.candidate.promoted",
        runId: candidate.runId,
        payload: {
          candidateId: candidate.id,
          memoryId: entry.id,
          summary: entry.summary,
          type: entry.type,
          sensitivity: entry.sensitivity,
          ...(supersededEntry === undefined ? {} : { supersedesMemoryId: supersededEntry.id }),
          fingerprint,
          ...(redactedSummary.kinds.length === 0 ? {} : { piiRedacted: redactedSummary.kinds }),
          decidedAt: new Date().toISOString(),
        },
      });
      if (supersededEntry !== undefined) {
        await this.applyRecorded(supersededEntry, {
          type: "memory.archived",
          payload: {
            memoryId: supersededEntry.id,
            reason: "retired",
            supersededBy: entry.id,
            archivedAt: new Date().toISOString(),
          },
        }, { recordVersionAs: "memory.archived:retired" });
      }
      return entry;
    });
  }

  /** Rejects a candidate; the decision is journaled for audit. 拒绝候选；决定记入 Journal 供审计。 */
  async reject(candidateId: string, reason?: string): Promise<void> {
    await this.withLock(async () => {
      await this.recoverUnlocked();
      await this.#journal.reload?.();
      if (!pendingFromEvents(await readTypes(this.#journal, MEMORY_DECISION_TYPES)).some((candidate) => candidate.id === candidateId)) {
        throw new Error("This memory candidate is not pending or was already decided.");
      }
      await this.#journal.append({
        type: "memory.candidate.rejected",
        payload: {
          candidateId,
          ...(reason === undefined || reason.trim().length === 0 ? {} : { reason: reason.trim() }),
          decidedAt: new Date().toISOString(),
        },
      });
    });
  }

  /**
   * Rejects pending candidates that only restate the task they came from.
   *
   * This is the one-time repair for candidates the retired deterministic miner
   * wrote before the pipeline stopped proposing objective copies. It is a policy
   * decision, not an owner decision, so each rejection is journaled with the
   * reason; a candidate whose run has no task marker, or whose task event is
   * missing, is left alone rather than guessed at.
   *
   * 拒绝那些只是在复述来源任务的待确认候选。
   *
   * 这是对已退役的确定性提炼器在流水线停止提出目标复制之前写下的候选所做的一次性修复。
   * 这是策略决定而非所有者决定，因此每次拒绝都记录理由；其 Run 没有任务标记、或任务事件
   * 缺失的候选会被保留，而不是靠猜测处理。
   */
  async rejectRestatedCandidates(
    reason = "The candidate restated its task objective; a finished task is not durable memory.",
  ): Promise<string[]> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      await this.#journal.reload?.();
      const pending = pendingFromEvents(await readTypes(this.#journal, MEMORY_DECISION_TYPES));
      if (pending.length === 0) return [];

      // Only the task objective can answer whether a summary restates its task,
      // and both markers live outside the candidate event. They are read by
      // type once instead of scanning every run's history.
      // 只有任务目标能回答摘要是否在复述任务，而两个标记都在候选事件之外。按类型读一次，
      // 而不是扫描每个 Run 的历史。
      const markers = await readTypes(this.#journal, ["run.created", "task.created"]);
      const taskIdByRun = new Map<string, string>();
      for (const event of markers) {
        if (event.type !== "run.created" || event.runId === undefined) continue;
        const taskId = (event.payload as { taskId?: unknown } | null)?.taskId;
        if (typeof taskId === "string") taskIdByRun.set(event.runId, taskId);
      }
      const objectiveByTask = new Map<string, string>();
      for (const event of markers) {
        if (event.type !== "task.created" || event.taskId === undefined) continue;
        const objective = (event.payload as Task | null)?.objective;
        if (typeof objective === "string") objectiveByTask.set(event.taskId, objective);
      }

      const restated = pending.filter((candidate) => {
        const taskId = taskIdByRun.get(candidate.runId);
        const objective = taskId === undefined ? undefined : objectiveByTask.get(taskId);
        return objective !== undefined && isTaskRestatement(candidate, objective);
      });
      if (restated.length === 0) return [];

      const decidedAt = new Date().toISOString();
      const events: NewJournalEvent[] = restated.map((candidate) => ({
        type: "memory.candidate.rejected",
        payload: { candidateId: candidate.id, reason, decidedAt },
      }));
      if (this.#journal.appendBatch !== undefined) {
        await this.#journal.appendBatch(events);
      } else {
        for (const event of events) await this.#journal.append(event);
      }
      return restated.map((candidate) => candidate.id);
    });
  }

  /**
   * The owner writing a memory by hand. This is the one commit path that cites
   * no evidence, and it is legitimate precisely because the owner is the
   * evidence — a stated preference is true by virtue of being stated. A mined
   * candidate has no such standing, which is why promote() still demands
   * citations.
   *
   * 所有者手写一条记忆。这是唯一不引用证据的提交路径，而它之所以正当，恰恰因为所有者
   * 本人就是证据——一条被声明的偏好，因其被声明而为真。被提炼的候选没有这种地位，
   * 所以 promote() 依然强制要求引用。
   */
  async author(input: {
    summary: string;
    content?: string;
    type?: MemoryType;
    confidence?: MemoryCandidate["confidence"];
    sensitivity?: MemoryCandidate["sensitivity"];
    expiresAt?: string;
  }): Promise<MemoryEntry> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const entry = this.#store.prepareCommit({
        summary: input.summary,
        ...(input.content === undefined ? {} : { content: input.content }),
        type: input.type ?? "preference",
        // Owner-authored memory is high confidence by definition: it is not an
        // inference about the owner, it is the owner speaking.
        // 所有者手写的记忆按定义就是高置信：它不是对所有者的推断，而是所有者本人在说话。
        confidence: input.confidence ?? "high",
        sensitivity: input.sensitivity ?? "private",
        sourceRunId: "owner",
        sourceEvidenceIds: [],
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      });
      await this.applyRecorded(entry, {
        type: "memory.authored",
        payload: {
          memoryId: entry.id,
          summary: entry.summary,
          type: entry.type,
          sensitivity: entry.sensitivity,
          authoredAt: entry.createdAt,
        },
      });
      return entry;
    });
  }

  /** Corrects a committed memory. 修正一条已提交的记忆。 */
  async update(memoryId: string, update: { summary?: string; content?: string; type?: MemoryType; confidence?: MemoryCandidate["confidence"]; sensitivity?: MemoryCandidate["sensitivity"]; expiresAt?: string }): Promise<MemoryEntry> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const entry = await this.#store.prepareUpdate(memoryId, update);
      await this.applyRecorded(entry, {
        type: "memory.updated",
        payload: {
          memoryId,
          fields: Object.keys(update),
          updatedAt: entry.updatedAt,
        },
      }, { recordVersionAs: "memory.updated" });
      return entry;
    });
  }

  /**
   * Restores the state before the most recent change and journals the undo.
   *
   * The undo is an ordinary `memory.updated` event, not a new event type: from
   * the outside it is a change like any other, and every consumer of the
   * journal already understands it. The payload says `source: "undo"` and names
   * the version restored, so the audit trail shows a reversal rather than an
   * unexplained edit. A second undo takes back the change before it, which is
   * why the restored state is itself versioned.
   *
   * 恢复最近一次变更之前的状态，并记录这次撤销。
   *
   * 撤销是一条普通的 `memory.updated` 事件，而不是新的事件类型：从外部看它与其他变更无异，所有
   * Journal 消费者本来就能理解。载荷写明 `source: "undo"` 并指出恢复的是哪个版本，因此审计轨迹显示
   * 的是一次回退，而不是一次无从解释的编辑。第二次撤销会撤回再往前的那次变更——这正是被恢复的状态
   * 本身也要写入版本的原因。
   */
  async undo(memoryId: string): Promise<{ memory: MemoryEntry; restored: MemoryVersion }> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const version = this.#store.undoVersionOf(memoryId);
      if (version === undefined) throw new Error("This memory has no recorded change to undo.");
      const before = version.entry;
      const current = await this.#store.get(memoryId);
      if (current === undefined) throw new Error("This memory does not exist.");
      const entry = await this.#store.prepareUpdate(memoryId, {
        summary: before.summary,
        content: before.content,
        type: before.type,
        confidence: before.confidence,
        sensitivity: before.sensitivity,
        status: before.status,
        ...(before.expiresAt === undefined ? {} : { expiresAt: before.expiresAt }),
      });
      await this.applyRecorded(entry, {
        type: "memory.updated",
        payload: {
          memoryId,
          source: "undo",
          restoredVersion: version.id,
          restoredRecordedAt: version.recordedAt,
          fields: ["summary", "content", "type", "confidence", "sensitivity", "status", "expiresAt"],
          updatedAt: entry.updatedAt,
        },
      }, { recordVersionAs: "memory.updated:undo" });
      // Consume only after the write landed: a failed undo must leave the same
      // version available to retry, not silently point at the one before it.
      // 只在写入落地后消费：失败的撤销必须让同一版本仍可重试，而不是悄悄指向再前一个。
      this.#store.consumeVersion(version.id);
      return { memory: entry, restored: version };
    });
  }

  /** The recorded versions of one memory, newest first. 某条记忆的记录版本，最新在前。 */
  async versions(memoryId: string): Promise<MemoryVersion[]> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      return this.#store.versionsOf(memoryId);
    });
  }

  /** Archives a memory with the reason recorded. 归档一条记忆并记录原因。 */
  async archive(memoryId: string, reason: "manual" | "expired" | "idle" | "retired" | "deleted" = "manual"): Promise<MemoryEntry> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const entry = await this.#store.prepareUpdate(memoryId, { status: "archived" });
      await this.applyRecorded(entry, {
        type: "memory.archived",
        payload: { memoryId, reason, archivedAt: new Date().toISOString() },
      }, { recordVersionAs: `memory.archived:${reason}` });
      return entry;
    });
  }

  /** Archives every expired memory and returns their ids. 归档全部过期记忆并返回其 id。 */
  async expireDue(): Promise<string[]> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const now = new Date().toISOString();
      const expired = (await this.#store.list({ status: "active" })).filter((entry) => entry.expiresAt !== undefined && entry.expiresAt <= now);
      for (const memory of expired) {
        const entry = await this.#store.prepareUpdate(memory.id, { status: "archived" });
        await this.applyRecorded(entry, {
          type: "memory.archived",
          payload: { memoryId: memory.id, reason: "expired", archivedAt: new Date().toISOString() },
        }, { recordVersionAs: "memory.archived:expired" });
      }
      return expired.map((entry) => entry.id);
    });
  }

  /**
   * Archives active memories that were neither recalled, read nor edited for
   * `idleDays`. Archiving rather than deleting keeps the decision reversible
   * through restore(); the journal records the reason as "idle".
   * 归档闲置超过 `idleDays` 天（既未被召回、读取也未被编辑）的活跃记忆。归档而非删除，使该决定
   * 可通过 restore() 撤销；Journal 把原因记为 "idle"。
   */
  async archiveIdle(idleDays = MEMORY_LIFETIME_DAYS): Promise<string[]> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const cutoff = new Date(Date.now() - idleDays * DAY_MS).toISOString();
      const idle = (await this.#store.list({ status: "active" })).filter((entry) => (
        [entry.createdAt, entry.updatedAt, entry.lastAccessedAt ?? ""].reduce((latest, value) => (value > latest ? value : latest)) < cutoff
      ));
      for (const memory of idle) {
        const entry = await this.#store.prepareUpdate(memory.id, { status: "archived" });
        await this.applyRecorded(entry, {
          type: "memory.archived",
          payload: { memoryId: memory.id, reason: "idle", idleDays, archivedAt: new Date().toISOString() },
        }, { recordVersionAs: "memory.archived:idle" });
      }
      return idle.map((entry) => entry.id);
    });
  }

  /** Brings an archived memory back into use. 让一条已归档的记忆重新生效。 */
  async restore(memoryId: string): Promise<MemoryEntry> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const entry = await this.#store.prepareUpdate(memoryId, { status: "active" });
      await this.applyRecorded(entry, {
        type: "memory.restored",
        payload: { memoryId, restoredAt: entry.updatedAt },
      }, { recordVersionAs: "memory.restored" });
      return entry;
    });
  }

  /**
   * Permanently deletes an archived memory.
   *
   * This is the one irreversible memory action, so it is only allowed after the
   * memory was archived: active memories go through the reversible `archive()`
   * first, and a stray request cannot destroy a memory the owner is still using.
   * The journal records the decision — with the summary, so the audit can still
   * say what was there — before the store removes any file or row. If the
   * physical removal then fails, the retry journals a second deletion event;
   * the first one stays as the record of the attempt.
   *
   * 永久删除一条已归档的记忆。
   *
   * 这是唯一不可逆的记忆动作，因此只允许在记忆归档之后执行：使用中的记忆先走可逆的
   * `archive()`，越权的请求无法毁掉所有者仍在使用的记忆。Journal 在 Store 移除任何文件
   * 或行之前记录这次决定——连同摘要，使审计仍能说明那里曾有什么。若随后的物理删除失败，
   * 重试会再记一条删除事件；第一条保留为尝试的记录。
   */
  async remove(memoryId: string): Promise<MemoryEntry> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      const entry = await this.#store.get(memoryId);
      if (entry === undefined) throw new Error(`Memory ${memoryId} does not exist.`);
      if (entry.status !== "archived") throw new Error("Archive this memory before deleting it.");
      await this.#journal.append({
        type: "memory.deleted",
        payload: {
          memoryId,
          summary: entry.summary,
          type: entry.type,
          deletedAt: new Date().toISOString(),
        },
      });
      return (await this.#store.remove(memoryId)) ?? entry;
    });
  }

  /**
   * Folds hand edits made directly to the .md files back into the index.
   *
   * The files are the content layer the owner owns, so an edit made in a text
   * editor is as legitimate as one made in the GUI — but the index would not
   * know about it until something looks. This is that look, and it is journaled
   * so the audit trail shows the index changed without a GUI action.
   *
   * 把直接在 .md 文件上做的手动编辑折回索引。
   *
   * 文件是所有者拥有的内容层，因此在文本编辑器里做的修改与在 GUI 里做的一样正当——
   * 只是在有人去看之前，索引不会知道。这里就是那次"去看"，并且写入 Journal，
   * 使审计轨迹能显示索引在没有 GUI 动作的情况下发生了变化。
   */
  async syncFromFiles(): Promise<{ added: number; archived: number; updated: number }> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      return this.#store.syncFromFiles(async (entry, action) => {
        await this.applyRecorded(entry, action === "archived"
          ? { type: "memory.archived", payload: { memoryId: entry.id, reason: "deleted", source: "files", archivedAt: entry.updatedAt } }
          : { type: "memory.updated", payload: { memoryId: entry.id, source: "files", action, updatedAt: entry.updatedAt } }, { acceptFileEdit: true, recordVersionAs: action === "archived" ? "memory.archived:deleted" : "memory.updated:files" });
      });
    });
  }

  /**
   * Read one memory body by id. Judgement stays with the caller; this only adds
   * the usage count a recall would have added.
   * 按 id 读取一条记忆的正文。判断留给调用方；这里只补上召回本来也会加的使用计数。
   */
  async read(id: string): Promise<MemoryEntry | undefined> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      return this.#store.read(id);
    });
  }

  /** Path of the .md file the owner can open and edit. 所有者可以直接打开编辑的 .md 文件路径。 */
  filePathFor(entry: MemoryEntry): string {
    return this.#store.filePathFor(entry.id, entry.status);
  }

  async list(options: { status?: "active" | "archived"; type?: MemoryType } = {}): Promise<MemoryEntry[]> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      return this.#store.list(options);
    });
  }

  async recall(query: string, options: { maxResults?: number; includeSecret?: boolean } = {}): Promise<ReturnType<MdMemoryStore["recall"]> extends Promise<infer T> ? T : never> {
    return this.withLock(async () => {
      await this.recoverUnlocked();
      return this.#store.recall(query, options);
    });
  }

  async stats(): Promise<{ active: number; archived: number; total: number; pending: number; contentDirectory: string }> {
    await this.recover();
    const storeStats = await this.#store.stats();
    const pending = (await this.pendingCandidates()).length;
    return { ...storeStats, pending, contentDirectory: this.#store.contentDirectory };
  }

  /** Releases the underlying SQLite handle. 释放底层 SQLite 句柄。 */
  async close(): Promise<void> {
    await this.#store.close();
  }

  async recover(): Promise<void> {
    await this.withLock(() => this.recoverUnlocked());
  }

  async inspectPending(): Promise<{ memories: MemoryEntry[]; stats: { active: number; archived: number; total: number; pending: number; contentDirectory: string }; conflicts: Array<{ id: string; memoryId: string; summary: string }> }> {
    return this.withLock(async () => {
      await this.#journal.reload?.();
      // Only candidate decisions and mutation markers are read here; a full scan
      // of every run's history would grow with the journal and say nothing new.
      // 这里只需候选决策与变更标记；扫描每个 Run 的历史只会随 Journal 增长而毫无新信息。
      const events = await readTypes(this.#journal, MEMORY_DECISION_TYPES);
      const recorded = new Set(events.map((event) => (event.payload as { mutationId?: unknown } | null)?.mutationId).filter((id): id is string => typeof id === "string"));
      return {
        memories: await this.#store.list(),
        stats: { ...await this.#store.stats(), pending: pendingFromEvents(events).length, contentDirectory: this.#store.contentDirectory },
        conflicts: this.#store.pendingMutations().filter((item) => recorded.has(item.id)),
      };
    });
  }

  async keepConflictingFile(mutationId: string): Promise<void> {
    await this.withLock(async () => {
      await this.#journal.reload?.();
      const events = await readTypes(this.#journal, MEMORY_DECISION_TYPES);
      const pending = this.#store.pendingMutations().find((item) => item.id === mutationId);
      const recorded = events.some((event) => event.type !== "memory.mutation.discarded"
        && (event.payload as { mutationId?: unknown } | null)?.mutationId === mutationId);
      if (pending === undefined || !recorded) throw new Error("The pending memory change does not exist.");
      await this.#journal.append({
        type: "memory.mutation.discarded",
        payload: { mutationId, memoryId: pending.memoryId, reason: "owner_kept_file", decidedAt: new Date().toISOString() },
      });
      this.#store.discardMutation(mutationId);
    });
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    return workspaceExecutionLock.run(
      this.#store.governanceLockPath,
      operation,
      this.#signal === undefined ? {} : { signal: this.#signal },
    );
  }

  private async recoverUnlocked(): Promise<void> {
    const pending = new Set(this.#store.pendingMutationIds());
    if (pending.size === 0) return;
    await this.#journal.reload?.();
    const events = await readTypes(this.#journal, MEMORY_DECISION_TYPES);
    const discarded = new Set(events.filter((event) => event.type === "memory.mutation.discarded")
      .map((event) => (event.payload as { mutationId?: unknown } | null)?.mutationId)
      .filter((id): id is string => typeof id === "string"));
    for (const id of discarded) {
      if (!pending.has(id)) continue;
      this.#store.discardMutation(id);
      pending.delete(id);
    }
    for (const event of events) {
      const payload = event.payload as { mutationId?: unknown } | null;
      const id = payload?.mutationId;
      if (typeof id !== "string" || !pending.has(id)) continue;
      // The journal assigned the sequence before the crash, so the replayed
      // version row points at the same event the live write would have named.
      // Journal 在崩溃前已分配序号，因此重放的版本行指向与实时写入相同的那个事件。
      await this.#store.applyMutation(id, event.sequence);
      pending.delete(id);
    }
    // Under the cross-process governance lock, an unjournaled stage cannot be
    // an in-flight writer. It never became authoritative and can be discarded.
    // 持有跨进程治理锁时，未入账的暂存不可能仍在写入，且从未生效，可以丢弃。
    for (const id of pending) this.#store.discardMutation(id);
  }

  private async applyRecorded(entry: MemoryEntry, event: NewJournalEvent, options: { acceptFileEdit?: boolean; recordVersionAs?: string } = {}): Promise<void> {
    // The version rows travel with the staged mutation, so a recovery replay
    // records the same history the live write did. `recordVersionAs` marks a
    // change that rewrites an existing memory — an undo is one — and never a
    // first write, which has no prior state worth keeping.
    // 版本行随暂存变更一起保存，因此恢复重放记录的历史与实时写入相同。`recordVersionAs` 标记的是
    // 重写已有记忆的变更——撤销就是一种——而非首次写入，后者没有值得保留的先前状态。
    const previous = options.recordVersionAs === undefined ? undefined : await this.#store.get(entry.id);
    const mutationId = this.#store.stageMutation(entry, {
      ...options,
      ...(previous === undefined || options.recordVersionAs === undefined
        ? {}
        : { version: { change: options.recordVersionAs, entryBefore: previous } }),
    });
    const recorded = await this.#journal.append({
      ...event,
      payload: { ...(event.payload as Record<string, unknown>), mutationId },
    });
    await this.#store.applyMutation(mutationId, recorded.sequence);
    // The undo's own row is history, not something a later undo should
    // restore: consuming it immediately keeps "undo, undo" walking backwards.
    // 撤销自身写下的那行是历史，不是后续撤销应恢复的目标：立即消费它，使"撤销、再撤销"持续回退。
    if (options.recordVersionAs === "memory.updated:undo" && previous !== undefined) {
      this.#store.consumeVersionOfSequence(recorded.sequence);
    }
  }

  private async assertEvidenceExists(evidenceIds: readonly string[], runId: string): Promise<void> {
    if (evidenceIds.length === 0) {
      throw new Error("A memory candidate must cite at least one evidence id.");
    }
    // Evidence belongs to one run, so this asks for that run only instead of
    // scanning the whole journal for every promotion.
    // 证据属于单个 Run，因此这里只取该 Run 的事件，而不是每次提升都扫描整本 Journal。
    const events = await readForRun(this.#journal, runId);
    const known = new Set(
      events.filter((event) => event.type === "evidence.recorded" && event.runId === runId && (event.payload as Evidence).runId === runId)
        .map((event) => (event.payload as Evidence).id),
    );
    const missing = evidenceIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw new Error(`A memory candidate cites evidence that does not exist in its run: ${missing.join(", ")}.`);
    }
  }

  /** Reads the summaries of the cited evidence items for this run. 读取本 Run 内被引用证据条目的摘要。 */
  private async evidenceSummaries(evidenceIds: readonly string[], runId: string): Promise<Map<string, string>> {
    const wanted = new Set(evidenceIds);
    const summaries = new Map<string, string>();
    if (wanted.size === 0) return summaries;
    // Reuse the run index when the journal has one, just like the existence check.
    // 像存在性校验一样，优先使用 Journal 的 Run 索引，避免扫描整本历史。
    const events = await readForRun(this.#journal, runId);
    for (const event of events) {
      if (event.type !== "evidence.recorded" || event.runId !== runId) continue;
      const evidence = event.payload as Evidence;
      if (evidence.runId === runId && wanted.has(evidence.id) && typeof evidence.summary === "string") {
        summaries.set(evidence.id, evidence.summary);
      }
    }
    return summaries;
  }

  /** Latest timestamp among the cited evidence items, for `occurredAt`. 被引用证据中最晚的时间戳，用作 `occurredAt`。 */
  private async latestEvidenceTimestamp(evidenceIds: readonly string[], runId: string): Promise<string | undefined> {
    const wanted = new Set(evidenceIds);
    if (wanted.size === 0) return undefined;
    const events = await readForRun(this.#journal, runId);
    let latest: string | undefined;
    for (const event of events) {
      if (event.type !== "evidence.recorded" || event.runId !== runId) continue;
      const evidence = event.payload as Evidence;
      if (evidence.runId !== runId || !wanted.has(evidence.id)) continue;
      const stamp = evidence.createdAt;
      if (typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) && (latest === undefined || stamp > latest)) {
        latest = stamp;
      }
    }
    return latest;
  }
}

function pendingFromEvents(events: readonly import("../core/contracts.ts").JournalEvent[]): MemoryCandidate[] {
  const decided = new Set(events
    .filter((event) => event.type === "memory.candidate.promoted" || event.type === "memory.candidate.rejected")
    .map((event) => String((event.payload as { candidateId?: unknown }).candidateId ?? "")));
  return events.filter((event) => event.type === "memory.candidate.proposed")
    .map((event) => event.payload as MemoryCandidate)
    .filter((candidate) => !decided.has(candidate.id));
}

/** Rebuilds the governance view from journal events; used by tests and reloads. 从 Journal 事件重建治理视图；供测试与重载使用。 */
export function candidateDecisions(events: readonly import("../core/contracts.ts").JournalEvent[]): { promoted: string[]; rejected: string[] } {
  const promoted: string[] = [];
  const rejected: string[] = [];
  for (const event of events) {
    if (event.type === "memory.candidate.promoted") {
      promoted.push(String((event.payload as { candidateId?: unknown }).candidateId ?? ""));
    } else if (event.type === "memory.candidate.rejected") {
      rejected.push(String((event.payload as { candidateId?: unknown }).candidateId ?? ""));
    }
  }
  return { promoted, rejected };
}
