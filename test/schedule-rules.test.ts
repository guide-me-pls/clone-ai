import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { LocalScheduler } from "../src/scheduling/local-scheduler.ts";
import { describeSchedule, localDayKey, ScheduleStore, type CreateScheduleInput, type LocalSchedule } from "../src/scheduling/schedule-store.ts";

/** A local date, with the month counted from one as people count it. 本地日期，月份按人们的习惯从一数起。 */
function day(year: number, month: number, date: number, hour = 0, minute = 0): Date {
  return new Date(year, month - 1, date, hour, minute);
}

async function home(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-schedule-rules-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function storeIn(directory: string): ScheduleStore {
  return new ScheduleStore(join(directory, "schedules.json"));
}

/**
 * The promise, or an error saying what did not happen when the deadline
 * passes. The wait is on the promise and the deadline is generous, so a loaded
 * machine does not turn a slow dispatch into a failure, while a dispatch that
 * never comes fails the test instead of leaving it waiting forever.
 * 返回这个 Promise 的结果；过了期限则报错说明什么事没有发生。等待的是 Promise 本身，期限给得很宽，
 * 因此高负载的机器不会把一次慢的派发变成失败，而永远不会到来的派发会让测试失败，而不是无限等待。
 */
async function within<T>(promise: Promise<T>, what: string, ms = 30_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits in short steps until the condition holds, or for about thirty seconds. 分小步等待直到条件成立，或等约三十秒。 */
async function until(condition: () => boolean): Promise<void> {
  for (let step = 0; step < 1_500 && !condition(); step += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function schedule(kind: LocalSchedule["kind"], extra: Partial<LocalSchedule> = {}): LocalSchedule {
  return { id: "schedule", kind, query: "the request", enabled: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra };
}

test("a schedule is described in the owner's words, by kind", () => {
  assert.equal(describeSchedule(schedule("daily", { time: "09:30" })), "每天 09:30");
  assert.equal(describeSchedule(schedule("weekly", { weekdays: [0, 1, 6], time: "09:00" })), "每周 日、一、六 09:00");
  assert.equal(describeSchedule(schedule("monthly", { dayOfMonth: 15, time: "10:00" })), "每月 15 日 10:00");
  assert.equal(describeSchedule(schedule("yearly", { month: 7, dayOfMonth: 26, time: "11:00" })), "每年 7 月 26 日 11:00");
  // Whole hours are said in hours; anything else stays in minutes.
  // 整点用小时说；其余的仍用分钟。
  assert.equal(describeSchedule(schedule("interval", { intervalMinutes: 60 })), "每隔 1 小时");
  assert.equal(describeSchedule(schedule("interval", { intervalMinutes: 1_440 })), "每隔 24 小时");
  assert.equal(describeSchedule(schedule("interval", { intervalMinutes: 90 })), "每隔 90 分钟");
  assert.equal(describeSchedule(schedule("cron", { cron: "0 9 * * 1-5" })), "Cron · 0 9 * * 1-5");
  assert.equal(localDayKey(day(2026, 1, 2)), "2026-01-02");
  assert.equal(localDayKey(day(2026, 11, 5)), "2026-11-05");
});

test("a new schedule is active, cleaned and stored whole", async (t) => {
  const store = storeIn(await home(t));

  const weekly = await store.add({ query: "  每周一准备本周计划  ", kind: "weekly", weekdays: [6, 1, 1, 0], time: "09:00" });
  const cron = await store.add({ query: "工作日上午检查", kind: "cron", cron: "  0 9 * * *  " });

  // A schedule the owner just made runs; it is not created paused.
  // 所有者刚建的计划是要运行的，而不是以暂停状态创建。
  assert.equal(weekly.enabled, true);
  assert.equal(weekly.query, "每周一准备本周计划");
  assert.deepEqual(weekly.weekdays, [0, 1, 6], "the days are sorted and each appears once");
  assert.equal(weekly.createdAt, weekly.updatedAt);
  assert.equal(cron.cron, "0 9 * * *");
  // What is stored is what was added: the stored copy drops the keys that
  // were not set, so both sides are read the way the store writes them.
  // 存的就是加进去的：存储副本会丢掉没有设置的键，因此两边都按存储写入的方式来读。
  const asStored = (items: unknown): unknown => JSON.parse(JSON.stringify(items));
  assert.deepEqual(asStored(await store.list()), asStored([weekly, cron]));
});

test("a paused schedule is not claimed, and is again once it is resumed", async (t) => {
  const store = storeIn(await home(t));
  const added = await store.addDaily({ query: "暂停期间不要触发", time: "08:00" });
  const when = day(2035, 1, 2, 9, 0);

  await store.setEnabled(added.id, false);
  assert.deepEqual(await store.claimDue(when), [], "a paused schedule is not claimed");
  assert.deepEqual(await store.listOccurrences(), [], "and nothing is queued for it to run later");

  const resumed = await store.setEnabled(added.id, true);
  assert.equal(resumed.enabled, true);
  assert.equal((await store.claimDue(when)).length, 1, "once resumed it is claimed at its next due time");
});

test("an interval schedule waits one full interval, then runs once per interval", async (t) => {
  // The clock is driven by hand so the buckets do not depend on when the test runs.
  // 时钟由手工驱动，因此时间桶不取决于测试何时运行。
  t.mock.timers.enable({ apis: ["Date"] });
  const start = day(2026, 1, 2, 9, 0).getTime();
  t.mock.timers.setTime(start);
  const store = storeIn(await home(t));
  const at = (minutes: number): Date => new Date(start + minutes * 60_000);

  const added = await store.add({ query: "每小时看一眼", kind: "interval", intervalMinutes: 60 });
  assert.equal(added.intervalMinutes, 60);
  assert.deepEqual(await store.claimDue(at(0)), [], "a new interval schedule does not run at once");
  assert.deepEqual(await store.claimDue(at(59)), []);
  assert.deepEqual((await store.claimDue(at(60))).map((item) => item.query), ["每小时看一眼"]);
  assert.deepEqual(await store.claimDue(at(90)), [], "the same interval is not claimed twice");
  assert.deepEqual((await store.claimDue(at(120))).map((item) => item.query), ["每小时看一眼"]);
});

test("a schedule whose time has passed today first runs tomorrow", async (t) => {
  // Creating a 09:30 schedule at ten in the morning must not fire it at once.
  // 上午十点创建一个 09:30 的计划，不能立刻触发它。
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(day(2026, 1, 2, 10, 0).getTime());
  const store = storeIn(await home(t));
  const added = await store.addDaily({ query: "早上整理", time: "09:30" });
  const due = async (when: Date): Promise<number> => (await store.claimDue(when)).length;

  assert.equal(added.lastRunKey, "2026-01-02", "today's slot counts as already handled");
  assert.equal(await due(day(2026, 1, 2, 10, 0)), 0);
  assert.equal(await due(day(2026, 1, 3, 9, 29)), 0);
  assert.equal(await due(day(2026, 1, 3, 9, 30)), 1, "tomorrow at its time it runs");
});

test("a yearly schedule runs on its date only", async (t) => {
  const store = storeIn(await home(t));
  await store.add({ query: "年度目标回顾", kind: "yearly", month: 7, dayOfMonth: 26, time: "11:00" });
  const due = async (when: Date): Promise<string[]> => (await store.claimDue(when)).map((item) => item.query);

  assert.deepEqual(await due(day(2024, 6, 26, 11, 0)), [], "the same day of another month is not the date");
  assert.deepEqual(await due(day(2024, 7, 10, 11, 0)), [], "another day of the month is not the date either");
  assert.deepEqual(await due(day(2024, 7, 26, 10, 59)), [], "and not before its time");
  assert.deepEqual(await due(day(2024, 7, 26, 11, 0)), ["年度目标回顾"]);
});

test("a schedule's fields are checked at their limits", async (t) => {
  const store = storeIn(await home(t));
  const base: CreateScheduleInput = { query: "检查字段", kind: "daily", time: "09:30" };
  const accepted: Array<[string, CreateScheduleInput]> = [
    ["an interval of one minute", { query: "q", kind: "interval", intervalMinutes: 1 }],
    ["an interval of seven days", { query: "q", kind: "interval", intervalMinutes: 10_080 }],
    ["a weekday of 0 and one of 6", { query: "q", kind: "weekly", weekdays: [0, 6], time: "09:30" }],
    ["the first and the last day of a month", { query: "q", kind: "monthly", dayOfMonth: 1, time: "09:30" }],
    ["the last day of a month", { query: "q", kind: "monthly", dayOfMonth: 31, time: "09:30" }],
    ["the first month", { query: "q", kind: "yearly", month: 1, dayOfMonth: 15, time: "09:30" }],
    ["the last month", { query: "q", kind: "yearly", month: 12, dayOfMonth: 15, time: "09:30" }],
    ["midnight", { query: "q", kind: "daily", time: "00:00" }],
    ["one minute to midnight", { query: "q", kind: "daily", time: "23:59" }],
  ];
  const refused: Array<[string, unknown, RegExp]> = [
    ["a kind that does not exist", { query: "q", kind: "hourly" }, /Unsupported schedule kind/],
    ["an interval of no minutes", { query: "q", kind: "interval", intervalMinutes: 0 }, /between 1 minute and 7 days/],
    ["an interval of more than seven days", { query: "q", kind: "interval", intervalMinutes: 10_081 }, /between 1 minute and 7 days/],
    ["a fractional interval", { query: "q", kind: "interval", intervalMinutes: 1.5 }, /between 1 minute and 7 days/],
    ["an interval written as text", { query: "q", kind: "interval", intervalMinutes: "60" }, /between 1 minute and 7 days/],
    ["no interval at all", { query: "q", kind: "interval" }, /between 1 minute and 7 days/],
    ["a weekly schedule with no days", { query: "q", kind: "weekly", time: "09:30" }, /one or more weekdays/],
    ["a weekly schedule with an empty list of days", { query: "q", kind: "weekly", weekdays: [], time: "09:30" }, /one or more weekdays/],
    ["weekday 7", { query: "q", kind: "weekly", weekdays: [7], time: "09:30" }, /one or more weekdays/],
    ["weekday -1", { query: "q", kind: "weekly", weekdays: [-1], time: "09:30" }, /one or more weekdays/],
    ["a fractional weekday", { query: "q", kind: "weekly", weekdays: [1.5], time: "09:30" }, /one or more weekdays/],
    ["a weekday written as text", { query: "q", kind: "weekly", weekdays: ["1"], time: "09:30" }, /one or more weekdays/],
    ["day 0 of a month", { query: "q", kind: "monthly", dayOfMonth: 0, time: "09:30" }, /between 1 and 31/],
    ["day 32 of a month", { query: "q", kind: "monthly", dayOfMonth: 32, time: "09:30" }, /between 1 and 31/],
    ["a fractional day", { query: "q", kind: "monthly", dayOfMonth: 1.5, time: "09:30" }, /between 1 and 31/],
    ["a yearly schedule without a day", { query: "q", kind: "yearly", month: 7, time: "09:30" }, /between 1 and 31/],
    ["month 0", { query: "q", kind: "yearly", month: 0, dayOfMonth: 15, time: "09:30" }, /between 1 and 12/],
    ["month 13", { query: "q", kind: "yearly", month: 13, dayOfMonth: 15, time: "09:30" }, /between 1 and 12/],
    ["a fractional month", { query: "q", kind: "yearly", month: 7.5, dayOfMonth: 15, time: "09:30" }, /between 1 and 12/],
    ["an hour of 24", { ...base, time: "24:00" }, /HH:mm/],
    ["a minute of 60", { ...base, time: "23:60" }, /HH:mm/],
    ["a one-digit hour", { ...base, time: "9:30" }, /HH:mm/],
    ["no time at all", { query: "q", kind: "daily" }, /HH:mm/],
    ["a time written in words", { ...base, time: "half past nine" }, /HH:mm/],
  ];

  for (const [what, input] of accepted) {
    const added = await store.add(structuredClone(input));
    assert.equal(added.query, "q", `${what} must be accepted`);
  }
  for (const [what, input, message] of refused) {
    await assert.rejects(store.add(structuredClone(input) as CreateScheduleInput), message, `${what} must be refused`);
  }
  // Nothing refused left a schedule behind.
  // 被拒绝的没有留下任何计划。
  assert.equal((await store.list()).length, accepted.length);
});

test("a Cron expression needs five fields, and each field stays inside its own range", async (t) => {
  const store = storeIn(await home(t));
  const fields = /five fields/;
  const accepted = [
    "5-5 * * * *",
    "0 9 15-15 * *",
    "0 9 * * 1-5",
    "0-59 * * * *",
    "0 0 1-31 * *",
    "0 0 * 1-12 *",
    "0 0 * * 0-6",
    "59 * * * *",
    "0 23 * * *",
    "0 0 31 * *",
    "0 0 * 12 *",
    "0 0 * * 6",
    "0 0 * * *",
    "*/1 * * * *",
    "*/60 * * * *",
    "0 */24 * * *",
    "0 0 */31 * *",
    "0 0 * */12 *",
    "0 0 * * */7",
    "1,15,30 8-18 1,15 1 1",
    "0  9 * * *",
  ];
  const refused = [
    "*/0 * * * *",
    "*/61 * * * *",
    "0 */25 * * *",
    "0 0 */32 * *",
    "0 0 * */13 *",
    "0 0 * * */8",
    "*/x * * * *",
    "1-60 * * * *",
    "0-70 * * * *",
    "59-0 * * * *",
    "5-0 * * * *",
    "0 0 0-3 * *",
    "0 0 1-32 * *",
    "60 * * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 32 * *",
    "0 0 * 0 *",
    "0 0 * 13 *",
    "0 0 * * 7",
    "-1 * * * *",
    "a * * * *",
    "1,,2 * * * *",
    "0 9 * *",
    "0 9 * * * *",
    "*",
  ];

  for (const cron of accepted) {
    const added = await store.add({ query: `cron ${cron}`, kind: "cron", cron });
    assert.equal(added.cron, cron, `${cron} must be accepted`);
  }
  for (const cron of refused) {
    await assert.rejects(store.add({ query: `cron ${cron}`, kind: "cron", cron }), fields, `${cron} must be refused`);
  }
  await assert.rejects(store.add({ query: "cron without an expression", kind: "cron" }), fields);
  await assert.rejects(store.add({ query: "cron with an empty expression", kind: "cron", cron: "   " }), fields);
  assert.equal((await store.list()).length, accepted.length);
});

test("a legacy schedule file is imported whole or not at all", async (t) => {
  const directory = await home(t);
  const valid = {
    id: "legacy", kind: "daily", query: "保留原来的计划", time: "08:00", enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const malformed = /legacy schedule file is malformed/;
  const files: Array<[string, unknown]> = [
    ["no list of schedules at all", {}],
    ["a list written as text", { schedules: "legacy" }],
    ["an entry that is null", { schedules: [null] }],
    ["an entry written as text", { schedules: ["legacy"] }],
    ["a kind that does not exist", { schedules: [{ ...valid, kind: "hourly" }] }],
    ["an id that is not text", { schedules: [{ ...valid, id: 7 }] }],
    ["a request that is not text", { schedules: [{ ...valid, query: 5 }] }],
    ["an enabled flag that is not a flag", { schedules: [{ ...valid, enabled: "yes" }] }],
    ["a creation time that is not text", { schedules: [{ ...valid, createdAt: 1 }] }],
    ["an update time that is missing", { schedules: [{ ...valid, updatedAt: undefined }] }],
    ["a time outside HH:mm", { schedules: [{ ...valid, time: "8:00" }] }],
    ["a weekly schedule without days", { schedules: [{ ...valid, kind: "weekly" }] }],
    ["a Cron expression with four fields", { schedules: [{ ...valid, kind: "cron", cron: "0 9 * *" }] }],
  ];
  const legacy = async (name: string, body: unknown): Promise<string> => {
    const folder = join(directory, name);
    await mkdir(folder, { recursive: true });
    const path = join(folder, "schedules.json");
    await writeFile(path, typeof body === "string" ? body : JSON.stringify(body), "utf8");
    return path;
  };

  const whole = await legacy("whole", { schedules: [valid] });
  assert.deepEqual((await new ScheduleStore(whole).list()).map((item) => item.id), ["legacy"]);
  for (const [index, [what, body]] of files.entries()) {
    const path = await legacy(`bad-${index}`, body);
    await assert.rejects(new ScheduleStore(path).list(), malformed, `${what} must refuse the whole file`);
  }
  // A file that cannot be read is an error, not an empty schedule list.
  // 读不了的文件是一个错误，而不是一份空的计划列表。
  const blocked = join(directory, "unreadable", "schedules.json");
  await mkdir(blocked, { recursive: true });
  await assert.rejects(new ScheduleStore(blocked).list(), (error: unknown) => (error as NodeJS.ErrnoException).code === "EISDIR");
});

test("an occurrence left by another process is recovered only when that process is gone", async (t) => {
  // The store is shared by more than one daemon. A dispatch recorded under a
  // process that no longer exists is marked unknown; one under a process that
  // is alive belongs to it, whoever runs it, and is left alone.
  // 这个存储被多个守护进程共用。记录在一个已不存在的进程名下的派发被标为未知；记录在一个活着的
  // 进程名下的派发属于它——无论是谁在运行——并被原样保留。
  const directory = await home(t);
  const store = storeIn(directory);
  const queries = ["dead", "root", "parent", "zero", "fraction", "negative"];
  for (const query of queries) await store.addDaily({ query, time: "00:00" });
  const when = day(2035, 1, 2, 9, 0);
  assert.equal((await store.claimDue(when)).length, queries.length);
  const occurrences = await store.listOccurrences();
  for (const occurrence of occurrences) assert.ok(await store.beginOccurrence(occurrence.id, "the-dispatcher"));
  // A process that has already exited.
  // 一个已经退出的进程。
  const exited = spawnSync(process.execPath, ["-e", ""]);
  const pidOf: Record<string, number> = {
    dead: exited.pid ?? -1,
    root: 1,
    parent: process.ppid,
    zero: 0,
    fraction: 1.5,
    negative: -1,
  };
  const database = new DatabaseSync(join(directory, "schedules.sqlite3"));
  try {
    const update = database.prepare("UPDATE schedule_occurrences SET owner_pid = ? WHERE id = ?");
    for (const occurrence of occurrences) update.run(pidOf[occurrence.schedule.query]!, occurrence.id);
  } finally {
    database.close();
  }

  await store.recoverAbandonedOccurrences(() => true);

  const after = new Map((await store.listOccurrences()).map((occurrence) => [occurrence.schedule.query, occurrence]));
  const stopped = "Dispatcher stopped after starting; check the outcome before retrying.";
  for (const query of ["dead", "zero", "fraction", "negative"]) {
    assert.equal(after.get(query)?.status, "unknown", `${query}: the dispatch is marked unknown`);
    assert.equal(after.get(query)?.error, stopped);
    assert.equal(after.get(query)?.ownerId, undefined);
    assert.equal(after.get(query)?.ownerPid, undefined);
  }
  for (const query of ["root", "parent"]) {
    assert.equal(after.get(query)?.status, "dispatching", `${query}: a live process still owns its dispatch`);
    assert.equal(after.get(query)?.ownerId, "the-dispatcher");
  }
});

test("a started scheduler scans by itself and only once until it is stopped", async (t) => {
  // Both clocks are driven by hand: the wall clock, so the schedule is due at
  // a known time, and the scanner's, so the count does not depend on how busy
  // the machine is.
  // 两个时钟都由手工驱动：墙上时钟让计划在一个已知的时刻到期，扫描器的时钟让计数不取决于机器有多忙。
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  t.mock.timers.setTime(day(2026, 1, 2, 8, 0).getTime());
  const store = storeIn(await home(t));
  await store.addDaily({ query: "每天早上", time: "08:30" });
  const calls: string[] = [];
  const scheduler = new LocalScheduler({ store, run: async (item) => { calls.push(item.query); } });
  const scans: number[] = [];
  const tick = scheduler.tick.bind(scheduler);
  scheduler.tick = async (now?: Date): Promise<void> => { scans.push(1); await tick(now); };
  // What one interval period is worth once the immediate scan is out of the way.
  // 排除立即执行的那次扫描之后，一个间隔内的扫描次数。
  const scansPerPeriod = async (): Promise<number> => {
    const before = scans.length;
    t.mock.timers.tick(25);
    await new Promise((resolve) => setImmediate(resolve));
    return scans.length - before;
  };

  t.mock.timers.setTime(day(2026, 1, 2, 9, 0).getTime());
  scheduler.start(25);
  await until(() => calls.length > 0);
  assert.deepEqual(calls, ["每天早上"], "a started scheduler dispatches due work without a manual tick");
  assert.equal((await store.listOccurrences())[0]?.status, "dispatched");
  assert.equal(await scansPerPeriod(), 1, "one scanner after start");
  scheduler.start(25);
  assert.equal(await scansPerPeriod(), 1, "a second start does not add a scanner");

  await scheduler.stop();
  assert.equal(await scansPerPeriod(), 0, "nothing scans once the scheduler is stopped");

  t.mock.timers.setTime(day(2026, 1, 3, 9, 0).getTime());
  scheduler.start(25);
  await until(() => calls.length > 1);
  assert.deepEqual(calls, ["每天早上", "每天早上"], "a scheduler that was stopped scans again once started");
  await scheduler.stop();
});
