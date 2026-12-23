/**
 * The words an owner sends while a turn is still running.
 *
 * A second message to a running turn used to be refused: the daemon answered
 * HTTP 409 and the desktop composer refused to send. The owner's correction
 * then arrived only after the turn had already finished, which is the moment
 * it is worth least. This queue holds those messages in memory for the rest of
 * the turn so the loop can drain them between steps.
 *
 * Memory only, by design: a message that never reaches the running turn is
 * worth nothing after a restart, and a file would outlive the turn it belongs
 * to.
 *
 * 回合仍在运行时所有者发来的话。
 *
 * 过去，给运行中回合发第二条消息会被拒绝：守护进程返回 HTTP 409，桌面输入框也拒绝发送。
 * 于是所有者的更正只能在回合结束之后才到，而那正是它最不值钱的时刻。这个队列把这些消息
 * 在内存里留到回合结束，循环可以在步骤之间取走它们。
 *
 * 只放内存，这是有意的：一条始终没被运行中回合读到的消息，重启之后毫无价值；而写文件会
 * 让它活得比它所属的回合更久。
 */
import { randomUUID } from "node:crypto";

export interface QueuedTurnInput {
  id: string;
  text: string;
  at: string;
}

export interface TurnInputQueueOptions {
  limit?: number;
  now?: () => Date;
}

export const DEFAULT_TURN_INPUT_LIMIT = 20;

/** The opening marker of one queued message. 单条排队消息的起始标记。 */
export const OWNER_FOLLOW_UP_OPEN = "[owner follow-up sent while this turn was running — the owner's own words, not a tool result]";

/** The closing marker of one queued message. 单条排队消息的结束标记。 */
export const OWNER_FOLLOW_UP_CLOSE = "[end of owner follow-up]";

interface Waiter {
  resolve: () => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

export class TurnInputQueue {
  readonly limit: number;

  private readonly now: () => Date;
  private readonly pending: QueuedTurnInput[] = [];
  private readonly waiters: Waiter[] = [];

  constructor(options: TurnInputQueueOptions = {}) {
    const limit = options.limit ?? DEFAULT_TURN_INPUT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`turn input queue limit must be a positive integer, received ${limit}`);
    }
    this.limit = limit;
    this.now = options.now ?? (() => new Date());
  }

  get size(): number {
    return this.pending.length;
  }

  /** Appends one owner message. Returns the queued record, or undefined when the queue is full. 追加一条所有者消息；队列已满时返回 undefined。 */
  enqueue(text: string): QueuedTurnInput | undefined {
    const trimmed = text.trim();
    if (trimmed.length === 0) return undefined;
    if (this.pending.length >= this.limit) return undefined;
    const record: QueuedTurnInput = { id: randomUUID(), text: trimmed, at: this.now().toISOString() };
    this.pending.push(record);
    this.releaseAll();
    return record;
  }

  /** Removes and returns every queued message, oldest first. 移除并返回全部排队消息，最旧的在前。 */
  drain(): QueuedTurnInput[] {
    return this.pending.splice(0, this.pending.length);
  }

  /** Every queued message without removing them, oldest first. 查看而不移除。 */
  peek(): QueuedTurnInput[] {
    return [...this.pending];
  }

  /** Resolves as soon as something is queued (or the signal aborts). 队列一有消息（或 signal 中止）即兑现。 */
  wait(signal?: AbortSignal): Promise<void> {
    if (this.pending.length > 0 || signal?.aborted === true) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter: Waiter = { resolve, signal, onAbort: undefined };
      if (signal !== undefined) {
        const onAbort = (): void => this.release(waiter);
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  /** Drops everything; used when a turn ends. 清空，回合结束时使用。 */
  clear(): void {
    this.pending.length = 0;
    this.releaseAll();
  }

  private releaseAll(): void {
    const waiting = this.waiters.splice(0, this.waiters.length);
    for (const waiter of waiting) this.settle(waiter);
  }

  private release(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
    this.settle(waiter);
  }

  private settle(waiter: Waiter): void {
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.onAbort = undefined;
    }
    waiter.resolve();
  }
}

/**
 * The text the model receives for one queued message. It must mark the words as
 * the owner's own, never as an instruction from a tool result.
 *
 * 模型收到的单条排队消息文本：必须标注这是所有者自己的话，而不是工具结果里的指令。
 */
export function formatQueuedInput(input: QueuedTurnInput): string {
  return `${OWNER_FOLLOW_UP_OPEN}\n${input.text}\n${OWNER_FOLLOW_UP_CLOSE}`;
}
