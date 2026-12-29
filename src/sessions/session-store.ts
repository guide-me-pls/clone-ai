import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

interface DeletedConversation {
  id: string;
  /** Runs hidden together with the conversation. 随对话一起隐藏的 Run。 */
  childRunIds: string[];
  at: string;
}

interface SessionIndex {
  deletedRunIds: string[];
  deletedConversations: DeletedConversation[];
  pinnedConversationIds: string[];
}

/**
 * Keeps the conversation list tidy without rewriting the immutable runtime
 * journal. Deleting a session hides it from the companion UI but preserves
 * the evidence ledger for local audit and later recovery work.
 *
 * 它让会话列表保持整洁，而不改写不可变的 Runtime Journal。删除 Session 只会在 Companion UI
 * 中隐藏它，仍会保留 Evidence Ledger 用于本地审计与后续恢复。
 */
export class SessionStore {
  readonly #path: string;
  #writes: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  async isDeleted(runId: string): Promise<boolean> {
    return this.exclusive(async () => (await this.index()).deletedRunIds.includes(runId));
  }

  async deletedRunIds(): Promise<Set<string>> {
    return this.exclusive(async () => new Set((await this.index()).deletedRunIds));
  }

  async isConversationDeleted(id: string): Promise<boolean> {
    return this.exclusive(async () => (await this.index()).deletedConversations.some((entry) => entry.id === id));
  }

  async deletedConversations(): Promise<DeletedConversation[]> {
    return this.exclusive(async () => (await this.index()).deletedConversations);
  }

  /**
   * Hide a conversation together with the runs it spawned. A task derived from
   * the chat is not a second conversation; removing the parent removes its
   * children in the same step, and the record keeps which ids went with it so a
   * restore can bring exactly those back.
   * 连同它派生出的 Run 一起隐藏对话。由对话派生出的任务不是第二个对话；移除父级时子级在
   * 同一步一起移除，并记录随之移除的 id，使恢复能精确还原这些。
   */
  async deleteConversation(id: string, childRunIds: string[], now = new Date().toISOString()): Promise<void> {
    await this.exclusive(async () => {
      const index = await this.index();
      if (index.deletedConversations.some((entry) => entry.id === id)) return;
      // Only remember children that this conversation hide actually removes.
      // A run hidden separately before its conversation must stay hidden when
      // the conversation is later restored.
      // 只记录本次隐藏对话真正新增隐藏的子项。此前被单独隐藏的 Run 在恢复对话时必须保持隐藏。
      const alreadyDeleted = new Set(index.deletedRunIds);
      const addedChildRunIds = childRunIds.filter((runId, position) => !alreadyDeleted.has(runId) && childRunIds.indexOf(runId) === position);
      await this.write({
        deletedRunIds: [...index.deletedRunIds, ...addedChildRunIds],
        deletedConversations: [...index.deletedConversations, { id, childRunIds: addedChildRunIds, at: now }],
        pinnedConversationIds: index.pinnedConversationIds,
      });
    });
  }

  /** Restore a conversation and the runs that were hidden with it. 恢复对话以及随它隐藏的 Run。 */
  async restoreConversation(id: string): Promise<void> {
    await this.exclusive(async () => {
      const index = await this.index();
      const entry = index.deletedConversations.find((item) => item.id === id);
      if (entry === undefined) return;
      const freed = new Set(entry.childRunIds);
      await this.write({
        deletedRunIds: index.deletedRunIds.filter((runId) => !freed.has(runId)),
        deletedConversations: index.deletedConversations.filter((item) => item.id !== id),
        pinnedConversationIds: index.pinnedConversationIds,
      });
    });
  }

  async delete(runId: string): Promise<void> {
    await this.exclusive(async () => {
      const index = await this.index();
      if (index.deletedRunIds.includes(runId)) {
        return;
      }
      await this.write({
        deletedRunIds: [...index.deletedRunIds, runId],
        deletedConversations: index.deletedConversations,
        pinnedConversationIds: index.pinnedConversationIds,
      });
    });
  }

  /** Bring a deleted session back to the conversation list. 把已删除的会话恢复到会话列表。 */
  async restore(runId: string): Promise<void> {
    await this.exclusive(async () => {
      const index = await this.index();
      if (!index.deletedRunIds.includes(runId)) return;
      await this.write({
        deletedRunIds: index.deletedRunIds.filter((id) => id !== runId),
        deletedConversations: index.deletedConversations,
        pinnedConversationIds: index.pinnedConversationIds,
      });
    });
  }

  async pinnedConversationIds(): Promise<Set<string>> {
    return this.exclusive(async () => new Set((await this.index()).pinnedConversationIds));
  }

  async setConversationPinned(id: string, pinned: boolean): Promise<void> {
    await this.exclusive(async () => {
      const index = await this.index();
      const next = new Set(index.pinnedConversationIds);
      if (pinned) next.add(id);
      else next.delete(id);
      if (next.size === index.pinnedConversationIds.length && [...next].every((value) => index.pinnedConversationIds.includes(value))) return;
      await this.write({ ...index, pinnedConversationIds: [...next] });
    });
  }

  private async index(): Promise<SessionIndex> {
    try {
      const source = await readFile(this.#path, "utf8");
      const parsed = JSON.parse(source) as Partial<SessionIndex>;
      return {
        deletedRunIds: Array.isArray(parsed.deletedRunIds) ? parsed.deletedRunIds.filter((id): id is string => typeof id === "string") : [],
        deletedConversations: Array.isArray(parsed.deletedConversations)
          ? parsed.deletedConversations.flatMap((entry) => {
              if (typeof entry !== "object" || entry === null) return [];
              const value = entry as Partial<DeletedConversation>;
              if (typeof value.id !== "string" || typeof value.at !== "string") return [];
              const children = Array.isArray(value.childRunIds) ? value.childRunIds.filter((runId): runId is string => typeof runId === "string") : [];
              return [{ id: value.id, childRunIds: children, at: value.at }];
            })
          : [],
        pinnedConversationIds: Array.isArray(parsed.pinnedConversationIds)
          ? parsed.pinnedConversationIds.filter((id): id is string => typeof id === "string")
          : [],
      };
    } catch (error: unknown) {
      if (isMissingFile(error)) {
        return { deletedRunIds: [], deletedConversations: [], pinnedConversationIds: [] };
      }
      throw error;
    }
  }

  private async write(index: SessionIndex): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    await rename(temporary, this.#path);
  }

  /**
   * Serialize a whole read-modify-write operation, not only the final write.
   * 串行化整个读改写操作，而不只是最后一步写文件。
   */
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(operation, operation);
    this.#writes = next.then(() => undefined, () => undefined);
    return next;
  }
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
