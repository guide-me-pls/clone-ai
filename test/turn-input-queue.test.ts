/**
 * The per-turn input queue: what the owner sends while the turn is still running.
 * 每回合输入队列：回合仍在运行时所有者发来的内容。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_TURN_INPUT_LIMIT,
  formatQueuedInput,
  OWNER_FOLLOW_UP_CLOSE,
  OWNER_FOLLOW_UP_OPEN,
  TurnInputQueue,
  type QueuedTurnInput,
} from "../src/main-agent/turn-input-queue.ts";

const fixedNow = (): Date => new Date("2026-12-17T08:30:00.000Z");

test("a fresh queue holds nothing", () => {
  const queue = new TurnInputQueue();
  assert.equal(queue.size, 0);
  assert.deepEqual(queue.peek(), []);
  assert.deepEqual(queue.drain(), []);
  assert.equal(queue.limit, DEFAULT_TURN_INPUT_LIMIT);
});

test("each message keeps its own id, its trimmed text and the time it was queued", () => {
  const queue = new TurnInputQueue({ now: fixedNow });
  const first = queue.enqueue("  stop after the second file  ");
  const second = queue.enqueue("then summarize");
  const third = queue.enqueue("do not touch the tests");
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  assert.equal(first.text, "stop after the second file");
  assert.equal(first.at, "2026-12-17T08:30:00.000Z");
  assert.equal(new Set([first.id, second.id, third.id]).size, 3, "ids are unique per message");
  assert.deepEqual(queue.drain().map((entry) => entry.text), [
    "stop after the second file",
    "then summarize",
    "do not touch the tests",
  ]);
  assert.equal(queue.size, 0);
});

test("a whitespace-only message is refused without taking a slot", () => {
  const queue = new TurnInputQueue({ limit: 2 });
  assert.equal(queue.enqueue("   \n\t "), undefined);
  assert.equal(queue.size, 0);
  assert.ok(queue.enqueue("a real correction") !== undefined);
  assert.ok(queue.enqueue("another correction") !== undefined);
  assert.equal(queue.size, 2, "the blank message did not consume a slot");
});

test("a full queue drops the newest message and keeps the owner's earlier corrections", () => {
  const queue = new TurnInputQueue();
  for (let index = 0; index < DEFAULT_TURN_INPUT_LIMIT; index += 1) {
    assert.ok(queue.enqueue(`message ${index}`) !== undefined, `message ${index} should be queued`);
  }
  assert.equal(queue.enqueue("one message too many"), undefined);
  assert.equal(queue.size, DEFAULT_TURN_INPUT_LIMIT);
  const drained = queue.drain();
  assert.equal(drained.length, DEFAULT_TURN_INPUT_LIMIT);
  assert.equal(drained[0]?.text, "message 0");
  assert.equal(drained[drained.length - 1]?.text, `message ${DEFAULT_TURN_INPUT_LIMIT - 1}`);
});

test("a limit that is not a positive integer is refused", () => {
  assert.throws(() => new TurnInputQueue({ limit: 0 }), RangeError);
  assert.throws(() => new TurnInputQueue({ limit: -3 }), RangeError);
  assert.throws(() => new TurnInputQueue({ limit: 2.5 }), RangeError);
  assert.throws(() => new TurnInputQueue({ limit: Number.NaN }), RangeError);
  assert.equal(new TurnInputQueue({ limit: 1 }).limit, 1);
});

test("wait resolves once a message is queued, and the message is then visible", async () => {
  const queue = new TurnInputQueue();
  let resolved = false;
  const waiting = queue.wait().then(() => { resolved = true; });
  assert.equal(resolved, false, "an empty queue keeps the waiter pending");
  queue.enqueue("the owner changed their mind");
  await waiting;
  assert.equal(resolved, true);
  assert.deepEqual(queue.peek().map((entry) => entry.text), ["the owner changed their mind"]);
});

test("wait resolves on clear without delivering anything", async () => {
  const queue = new TurnInputQueue();
  let resolved = false;
  const waiting = queue.wait().then(() => { resolved = true; });
  assert.equal(resolved, false, "an empty queue keeps the waiter pending");
  queue.clear();
  await waiting;
  assert.equal(resolved, true);
  assert.equal(queue.size, 0);
  assert.deepEqual(queue.drain(), []);
  assert.ok(queue.enqueue("a message the turn will never read") !== undefined, "clear does not close the queue");
  queue.clear();
  assert.equal(queue.size, 0);
});

test("wait resolves when its signal aborts, and a later message is still accepted", async () => {
  const queue = new TurnInputQueue();
  const controller = new AbortController();
  const waiting = queue.wait(controller.signal);
  controller.abort();
  await waiting;
  assert.equal(queue.size, 0);
  assert.equal(queue.enqueue("sent after the abort")?.text, "sent after the abort");
  assert.equal(queue.size, 1);
});

test("wait on a non-empty queue resolves immediately", async () => {
  const queue = new TurnInputQueue();
  queue.enqueue("already queued");
  await queue.wait();
  await queue.wait(new AbortController().signal);
  assert.equal(queue.size, 1, "waiting does not consume the message");
  assert.deepEqual(queue.drain().map((entry) => entry.text), ["already queued"]);
});

test("a queued message is wrapped in both owner markers, with the text once between them", () => {
  const input: QueuedTurnInput = { id: "e6a0c1f0-0000-4000-8000-000000000001", text: "use the staging bucket instead", at: "2026-12-17T08:30:00.000Z" };
  const formatted = formatQueuedInput(input);
  assert.ok(formatted.startsWith(`${OWNER_FOLLOW_UP_OPEN}\n`), "the opening marker comes first");
  assert.ok(formatted.endsWith(`\n${OWNER_FOLLOW_UP_CLOSE}`), "the closing marker comes last");
  assert.equal(formatted, `${OWNER_FOLLOW_UP_OPEN}\nuse the staging bucket instead\n${OWNER_FOLLOW_UP_CLOSE}`);
  assert.equal(formatted.split("use the staging bucket instead").length - 1, 1);
  assert.match(OWNER_FOLLOW_UP_OPEN, /owner/);
  assert.match(OWNER_FOLLOW_UP_OPEN, /not a tool result/);
  assert.match(OWNER_FOLLOW_UP_CLOSE, /owner follow-up/);
});

test("one message resolves every waiter that is already waiting", async () => {
  const queue = new TurnInputQueue();
  const waiters = Array.from({ length: 10 }, () => queue.wait());
  queue.enqueue("a single message for ten waiters");
  await Promise.all(waiters);
  assert.equal(queue.size, 1);
  assert.equal(queue.peek().length, 1);
});

test("clear after a message empties the queue", () => {
  const queue = new TurnInputQueue();
  queue.enqueue("first");
  queue.enqueue("second");
  queue.clear();
  assert.equal(queue.size, 0);
  assert.deepEqual(queue.drain(), []);
});
