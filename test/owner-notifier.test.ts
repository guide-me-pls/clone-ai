import assert from "node:assert/strict";
import test from "node:test";

import {
  createOwnerDecisionNotifier,
  ownerNoticeBody,
  ownerNotificationArgs,
  ownerNoticeTitle,
} from "../src/application/owner-notifier.ts";

test("an owner notice is passed as argv, so a title cannot inject AppleScript", () => {
  const notice = {
    kind: "approval" as const,
    title: 'Say "done" — task',
    detail: 'Step "x" needs confirmation.\nReason: external side effect.',
  };
  const args = ownerNotificationArgs(notice);
  assert.deepEqual(args.slice(0, 6), [
    "-e", "on run argv",
    "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
    "-e", "end run",
  ]);
  assert.equal(args[6], ownerNoticeBody(notice));
  assert.equal(args[7], ownerNoticeTitle(notice));
  assert.match(args[6] ?? "", /Say "done" — task｜Step "x"/);
  assert.ok(!args.includes('say "done"'), "no text is turned into script source");
});

test("the notice body is one bounded line", () => {
  const long = { kind: "review" as const, title: "t", detail: "x".repeat(500) };
  const body = ownerNoticeBody(long);
  assert.ok(body.length <= 240);
  assert.ok(body.endsWith("…"));
  assert.ok(!body.includes("\n"));
});

test("non-macOS and failing executors never throw", () => {
  const calls: unknown[] = [];
  const linux = createOwnerDecisionNotifier({
    platform: "linux",
    exec: ((...args: unknown[]) => { calls.push(args); return undefined as never; }) as never,
  });
  linux({ kind: "approval", title: "t", detail: "d" });
  assert.equal(calls.length, 0);

  const failing = createOwnerDecisionNotifier({
    platform: "darwin",
    exec: (() => { throw new Error("no osascript"); }) as never,
  });
  assert.doesNotThrow(() => failing({ kind: "approval", title: "t", detail: "d" }));
});

test("a notice body of exactly 240 characters is kept whole and one more is cut", () => {
  // The bound is "at most 240", so the limit itself is not cut; past it the
  // body keeps 239 characters and says with an ellipsis that it was cut.
  // 上限是"至多 240"，因此恰好到上限的不裁；超过时保留 239 个字符，并用省略号说明被裁过。
  // Two characters of title, the divider, and the rest.
  // 标题两个字符、一个分隔符，其余是正文。
  const detail = "x".repeat(240 - 2 - 1);
  const body = ownerNoticeBody({ kind: "approval", title: "任务", detail });
  assert.equal(body.length, 240);
  assert.equal(body, `任务｜${detail}`);

  const longer = ownerNoticeBody({ kind: "approval", title: "任务", detail: `${detail}y` });
  assert.equal(longer, `${body.slice(0, 239)}…`);
});

test("an approval asks for confirmation and a review for a check, as the notification title", () => {
  // The title is what the owner reads first in the notification centre; the
  // two kinds of decision must not be swapped.
  // 标题是所有者在通知中心最先读到的；两种决定不能对调。
  assert.equal(ownerNoticeTitle({ kind: "approval", title: "t", detail: "d" }), "Clone AI：需要你的确认");
  assert.equal(ownerNoticeTitle({ kind: "review", title: "t", detail: "d" }), "Clone AI：需要你的复核");
  // It travels as the last argument, after the body.
  // 它作为最后一个参数传递，排在正文之后。
  assert.deepEqual(ownerNotificationArgs({ kind: "review", title: "t", detail: "d" }).slice(6), ["t｜d", "Clone AI：需要你的复核"]);
});
