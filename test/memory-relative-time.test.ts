/**
 * Deterministic unit tests for relative-time resolution on memory lines.
 * 记忆行相对时间确定性换算的单元测试（边界：星期三、上周/下周、周末区间、月末夹紧、中英文）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { addCalendarMonthsClamped, renderRelativeTimeNotes, resolveRelativeTimes } from "../src/memory/relative-time.ts";
import { recallMemories } from "../src/main-agent/tools/kernel-tools.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";

test("English relative weekdays, weekends and nested phrases resolve exactly in UTC", () => {
  // 2022-09-14 was a Wednesday. 2022-09-14 是周三。
  const wed = resolveRelativeTimes("He went last Monday and will meet next Friday.", "2022-09-14T12:00:00.000Z", 4);
  assert.deepEqual(wed.map((x) => x.resolved), ["2022-09-12", "2022-09-16"]);
  const sameDay = resolveRelativeTimes("last Wednesday", "2022-09-14");
  assert.equal(sameDay[0]?.resolved, "2022-09-07");

  // 2022-11-07 was a Monday: last weekend is Nov 5-6. 2022-11-07 是周一，last weekend 是 11 月 5–6 日。
  const wknd = resolveRelativeTimes("I had a super fun last weekend.", "2022-11-07");
  assert.equal(wknd.length, 1, "nested weekend must not produce duplicate phrases");
  assert.equal(wknd[0]?.resolved, "2022-11-05..2022-11-06");

  const nested = resolveRelativeTimes("The day before yesterday I called mom.", "2023-05-08");
  assert.deepEqual(nested.map((x) => x.resolved), ["2023-05-06"]);
});

test("Month arithmetic clamps day-of-month to destination month length", () => {
  assert.equal(addCalendarMonthsClamped(new Date(Date.UTC(2023, 0, 31, 12)), 1).toISOString().slice(0, 10), "2023-02-28");
  assert.equal(addCalendarMonthsClamped(new Date(Date.UTC(2024, 0, 31, 12)), 1).toISOString().slice(0, 10), "2024-02-29");
  assert.equal(addCalendarMonthsClamped(new Date(Date.UTC(2023, 2, 31, 12)), -1).toISOString().slice(0, 10), "2023-02-28");
  const m = resolveRelativeTimes("I plan to travel next month.", "2023-01-31");
  assert.equal(m[0]?.resolved, "2023-02");
});

test("Chinese relative dates and Chinese weekday expressions resolve accurately", () => {
  // 2023-05-10 was Wednesday (2023-05-08 Monday). 2023-05-10 是周三。
  assert.equal(renderRelativeTimeNotes("我们昨天去爬山了", "2023-05-10T12:00:00.000Z"), ' (time ref: "昨天"=2023-05-09)');
  assert.equal(renderRelativeTimeNotes("计划下周三开会", "2023-05-10"), ' (time ref: "下周三"=2023-05-17)');
  const wd = resolveRelativeTimes("上周六见的面", "2023-05-10");
  assert.equal(wd[0]?.resolved, "2023-05-06");
  const n = resolveRelativeTimes("三个月前开始的", "2023-05-10");
  assert.equal(n[0]?.resolved, "2023-02-10");
});

test("recallMemories attaches relative-time annotations on lines containing relative phrases only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clone-reltime-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const store = new MdMemoryStore({ dataDirectory: dir });
  try {
    await store.commit({
      summary: "John: I worked with a game developer on a project last weekend.",
      content: "John: I worked with a game developer on a project last weekend.",
      type: "fact", confidence: "high", sensitivity: "public", sourceRunId: "r",
      speaker: "John", occurredAt: "2022-11-07T12:00:00.000Z",
    });
    await store.commit({
      summary: "John: I love chess openings and strategy.",
      content: "John: I love chess openings and strategy.",
      type: "fact", confidence: "high", sensitivity: "public", sourceRunId: "r",
      speaker: "John", occurredAt: "2022-11-07T12:00:00.000Z",
    });
  } finally {
    await store.close();
  }
  const text = await recallMemories(dir, "game developer project", "test", { mode: "lexical" });
  assert.match(text, /time ref: "last weekend"=2022-11-05\.\.2022-11-06/);
});
