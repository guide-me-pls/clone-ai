/**
 * The live input queue for each conversation's running turn.
 *
 * The queue is process-local on purpose: it belongs to the turn that is
 * running now, and a daemon restart loses the turn and the queue together.
 * 每个对话运行中回合的实时输入队列。
 *
 * 队列刻意只存在于进程内：它属于当前正在运行的回合，守护进程重启会同时失去回合与队列。
 */
import { resolve } from "node:path";

import { conversationIdOf } from "./conversation.ts";
import { TurnInputQueue, type QueuedTurnInput } from "./turn-input-queue.ts";

export interface ActiveTurnInputHandle {
  turnId: string;
  queue: TurnInputQueue;
  unregister: () => void;
}

export type EnqueueActiveTurnInputResult =
  | { ok: true; input: QueuedTurnInput }
  | { ok: false; reason: "no-active-turn" | "queue-full" };

interface ActiveTurnInput {
  turnId: string;
  queue: TurnInputQueue;
}

const activeTurns = new Map<string, ActiveTurnInput>();

/** Register the queue a running turn drains. 注册运行中回合要排空的队列。 */
export function registerActiveTurnInput(
  dataDirectory: string,
  conversationId: string,
  turnId: string,
  queue = new TurnInputQueue(),
): ActiveTurnInputHandle {
  const key = activeKey(dataDirectory, conversationId);
  if (activeTurns.has(key)) {
    throw new Error(`A turn is already running for conversation ${conversationIdOf(conversationId)}.`);
  }
  const active = { turnId, queue };
  activeTurns.set(key, active);
  return {
    turnId,
    queue,
    unregister: () => {
      if (activeTurns.get(key) === active) activeTurns.delete(key);
    },
  };
}

/** Append a follow-up to the running turn, if one exists. 如果存在运行中回合，追加跟进。 */
export function enqueueActiveTurnInput(
  dataDirectory: string,
  conversationId: string,
  text: string,
): EnqueueActiveTurnInputResult {
  const active = activeTurns.get(activeKey(dataDirectory, conversationId));
  if (active === undefined) return { ok: false, reason: "no-active-turn" };
  const input = active.queue.enqueue(text);
  return input === undefined ? { ok: false, reason: "queue-full" } : { ok: true, input };
}

/** The running turn for a conversation, for tests and diagnostics. 对话的运行中回合，供测试与诊断。 */
export function activeTurnInput(
  dataDirectory: string,
  conversationId: string,
): { turnId: string; queue: TurnInputQueue } | undefined {
  return activeTurns.get(activeKey(dataDirectory, conversationId));
}

function activeKey(dataDirectory: string, conversationId: string): string {
  return `${resolve(dataDirectory)}\u0000${conversationIdOf(conversationId)}`;
}
