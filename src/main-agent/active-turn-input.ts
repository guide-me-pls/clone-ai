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
  controller: AbortController;
  unregister: () => void;
}

export interface ActiveDesktopTurnInfo {
  conversationId: string;
  turnId: string;
  currentTool: string;
  startedAt: string;
}

export type EnqueueActiveTurnInputResult =
  | { ok: true; input: QueuedTurnInput }
  | { ok: false; reason: "no-active-turn" | "queue-full" };

interface ActiveTurnInput {
  conversationId: string;
  turnId: string;
  queue: TurnInputQueue;
  controller: AbortController;
  startedAtMs: number;
  lastDesktopTool?: { name: string; atMs: number };
}

const activeTurns = new Map<string, ActiveTurnInput>();

/** Register the queue a running turn drains. 注册运行中回合要排空的队列。 */
export function registerActiveTurnInput(
  dataDirectory: string,
  conversationId: string,
  turnId: string,
  queue = new TurnInputQueue(),
  externalSignal?: AbortSignal,
): ActiveTurnInputHandle {
  const key = activeKey(dataDirectory, conversationId);
  if (activeTurns.has(key)) {
    throw new Error(`A turn is already running for conversation ${conversationIdOf(conversationId)}.`);
  }
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort(externalSignal?.reason);
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }
  const active: ActiveTurnInput = { conversationId: conversationIdOf(conversationId), turnId, queue, controller, startedAtMs: Date.now() };
  activeTurns.set(key, active);
  return {
    turnId,
    queue,
    controller,
    unregister: () => {
      externalSignal?.removeEventListener("abort", forwardAbort);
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

/** Record that a running turn is driving desktop tools, for the live desktop HUD. 记录运行中回合正在操作桌面，供桌面 HUD 实时展示。 */
export function noteActiveDesktopTool(dataDirectory: string, conversationId: string, toolName: string): void {
  const active = activeTurns.get(activeKey(dataDirectory, conversationId));
  if (active !== undefined) active.lastDesktopTool = { name: toolName, atMs: Date.now() };
}

/** Abort the running turn of a conversation immediately. 立即中止指定对话正在运行的回合。 */
export function abortActiveTurn(dataDirectory: string, conversationId: string, reason = "Stopped by owner from desktop HUD"): boolean {
  const active = activeTurns.get(activeKey(dataDirectory, conversationId));
  if (active === undefined || active.controller.signal.aborted) return false;
  active.controller.abort(new Error(reason));
  return true;
}

/** List conversations whose active turn has recently used computer-use tools. 列出活动回合近期调用过桌面工具的对话。 */
export function listActiveDesktopTurns(dataDirectory: string, maxIdleMs = 30_000): ActiveDesktopTurnInfo[] {
  const now = Date.now();
  const result: ActiveDesktopTurnInfo[] = [];
  for (const active of activeTurns.values()) {
    if (active.controller.signal.aborted) continue;
    const last = active.lastDesktopTool;
    if (last === undefined || now - last.atMs > maxIdleMs) continue;
    result.push({
      conversationId: active.conversationId,
      turnId: active.turnId,
      currentTool: last.name,
      startedAt: new Date(last.atMs).toISOString(),
    });
  }
  return result;
}
