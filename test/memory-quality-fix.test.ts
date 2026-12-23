import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { applySupersedes, dedupeContext, sharesSubject } from "../src/memory/conflict.ts";
import { shouldMine } from "../src/memory/mining-policy.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import type { Evidence, MemoryCandidate } from "../src/core/contracts.ts";

function candidate(id: string, overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    id,
    runId: "run-1",
    sourceEvidenceIds: ["ev-1"],
    summary: "每周五提交周报",
    confidence: "high",
    status: "proposed",
    createdAt: new Date().toISOString(),
    type: "preference",
    sensitivity: "private",
    ...overrides,
  };
}

async function seedCandidate(
  t: TestContext,
  input: Partial<MemoryCandidate>,
  quote: string,
): Promise<Awaited<ReturnType<MemoryGovernance["promote"]>>> {
  const directory = await mkdtemp(join(tmpdir(), "clone-memory-quality-"));
  const store = new MdMemoryStore({ dataDirectory: directory });
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await journal.append({
    type: "evidence.recorded",
    runId: "run-1",
    payload: {
      id: "ev-1",
      runId: "run-1",
      stepId: "s1",
      producedBy: "worker",
      kind: "observation",
      summary: quote,
      createdAt: new Date().toISOString(),
    } satisfies Evidence,
  });
  await journal.append({ type: "memory.candidate.proposed", runId: "run-1", payload: candidate("c-1", input) });
  const governance = new MemoryGovernance({ journal, store });
  return governance.promote((await governance.pendingCandidates())[0]!);
}

test("promote content carries the original evidence quote alongside Source and read returns it", async (t) => {
  const entry = await seedCandidate(t, { summary: "回答先说结论" }, "以后回复先说结论，别铺垫");
  assert.match(entry.content, /以后回复先说结论，别铺垫/);
  assert.match(entry.content, /Source: evidence:ev-1/);
});

test("secret keeps raw quote while non-secret candidate gets PII redacted content", async (t) => {
  const secretEntry = await seedCandidate(
    t,
    { summary: "提醒联系人", sensitivity: "secret" },
    "以后提醒我联系 13812345678",
  );
  assert.equal(secretEntry.sensitivity, "secret");
  assert.match(secretEntry.content, /13812345678/);

  const redactedEntry = await seedCandidate(
    t,
    { summary: "定期给团队发提醒邮件", sensitivity: "private", sourceEvidenceIds: ["ev-1"] },
    "每周给 owner@example.com 发提醒邮件",
  );
  assert.notEqual(redactedEntry.sensitivity, "secret");
  assert.doesNotMatch(redactedEntry.content, /owner@example\.com/);
});

test("preference, decision and commitment promotions do not get a 90-day expiry, fact and procedure do", async (t) => {
  for (const type of ["preference", "decision", "commitment"] as const) {
    const entry = await seedCandidate(t, { type }, "用户陈述的长期约定");
    assert.equal(entry.expiresAt, undefined, `${type} should not get default expiry`);
  }
  for (const type of ["fact", "procedure"] as const) {
    const entry = await seedCandidate(t, { type }, "事实或流程条目");
    const days = (Date.parse(entry.expiresAt!) - Date.now()) / 86_400_000;
    assert.ok(days > 89.9 && days <= 90, `${type} expiry days: ${days}`);
  }
});

test("sharesSubject rejects person-only or generic-word overlap", () => {
  assert.equal(sharesSubject("张三负责前端", "张三负责后端"), false);
  assert.equal(applySupersedes([
    { id: "a", summary: "周五下午和产品开会", type: "fact", createdAt: "2026-01-01T00:00:00Z" },
    { id: "b", summary: "周五下午和设计开会", type: "fact", createdAt: "2026-01-02T00:00:00Z" },
  ]).length, 2);
  assert.equal(sharesSubject("报告的模板用蓝色", "报告模板改用绿色"), true);
});

test("applySupersedes keeps unrelated facts even when one has a replacement verb", () => {
  const kept = applySupersedes([
    { id: "fact", summary: "张三负责前端", type: "fact", createdAt: "2026-01-01T00:00:00Z" },
    { id: "new", summary: "张三改到负责后端", type: "fact", createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(kept.map((item) => item.id), ["fact", "new"]);

  const deploys = applySupersedes([
    { id: "target", summary: "deploy target is staging", type: "fact", createdAt: "2026-01-01T00:00:00Z" },
    { id: "note", summary: "deploy script changed to v2", type: "fact", createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.equal(deploys.length, 2);
});

test("dedupeContext breaks undated same-subject value ties by score and keeps different topics apart", () => {
  const blueGreenUndated = dedupeContext([
    { id: "a", summary: "报告的模板用蓝色", score: 0.9 },
    { id: "b", summary: "报告的模板用绿色", score: 0.8 },
  ]);
  assert.deepEqual(blueGreenUndated.map((item) => item.id), ["a"]);
  const differentTopics = dedupeContext([
    { id: "a", summary: "报告的模板用蓝色", score: 0.9 },
    { id: "b", summary: "会议室的椅子换成绿色", score: 0.8 },
  ]);
  assert.equal(differentTopics.length, 2);
});

test("dedupeContext prefers the newer value for rephrased corrections without a correction keyword", () => {
  const color = dedupeContext([
    { id: "old", summary: "模板用蓝色", score: 0.95, createdAt: "2026-01-01T00:00:00Z" },
    { id: "new", summary: "模板换成绿色", score: 0.7, createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(color.map((item) => item.id), ["new"]);

  const duration = dedupeContext([
    { id: "old", summary: "每天读20分钟", score: 0.95, createdAt: "2026-01-01T00:00:00Z" },
    { id: "new", summary: "每天读10分钟", score: 0.7, createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(duration.map((item) => item.id), ["new"]);

  const fallbackToScore = dedupeContext([
    { id: "old", summary: "每天读20分钟", score: 0.4 },
    { id: "new", summary: "每天读10分钟", score: 0.9 },
  ]);
  assert.deepEqual(fallbackToScore.map((item) => item.id), ["new"]);
});

test("dedupeContext never merges two different values just because words overlap", () => {
  const meeting = dedupeContext([
    { id: "a", summary: "周五下午和产品开会", score: 0.9 },
    { id: "b", summary: "周五下午和设计开会", score: 0.8 },
  ]);
  assert.equal(meeting.length, 2);
});

test("mining policy catches plans, standing rules and intentions but rejects questions and one-off commands", () => {
  assert.equal(shouldMine("我打算每天读书二十分钟", "filtered"), true);
  assert.equal(shouldMine("这周先把阅读改成十分钟", "filtered"), true);
  assert.equal(shouldMine("以后回复先说结论", "filtered"), true);
  assert.equal(shouldMine("I plan to read 20 minutes daily", "filtered"), true);
  assert.equal(shouldMine("我计划在月底前完成迁移", "filtered"), true);
  assert.equal(shouldMine("今天天气怎么样？", "filtered"), false);
  assert.equal(shouldMine("为什么我总是忘记带钥匙?", "filtered"), false);
  assert.equal(shouldMine("帮我修一下这个报错", "filtered"), false);
  assert.equal(shouldMine("帮我查一下我的快递", "filtered"), false);
  assert.equal(shouldMine("写个脚本", "filtered"), false);
  assert.equal(shouldMine("我想在周末去爬山", "filtered"), false);
});

test("pushRelevantMemories applies supersession and dedup across standing owner memories and recalled hits", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-memory-push-quality-"));
  const store = new MdMemoryStore({ dataDirectory: directory });
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const old = await store.commit({
    summary: "每天读书20分钟",
    type: "commitment",
    confidence: "high",
    sensitivity: "private",
    sourceRunId: "owner",
    occurredAt: "2026-01-01T00:00:00.000Z",
  });
  const newer = await store.commit({
    summary: "每天读书改成10分钟",
    type: "commitment",
    confidence: "high",
    sensitivity: "private",
    sourceRunId: "owner",
    occurredAt: "2026-02-01T00:00:00.000Z",
  });
  const unrelated = await store.commit({
    summary: "服务器密码放在保险柜",
    type: "fact",
    confidence: "high",
    sensitivity: "private",
    sourceRunId: "owner",
    occurredAt: "2025-12-01T00:00:00.000Z",
  });

  const pushed = await pushRelevantMemories({ dataDirectory: directory, query: "书读多久", journal });
  assert.ok(pushed !== undefined);
  assert.ok(pushed.memoryIds.includes(newer.id));
  assert.ok(!pushed.memoryIds.includes(old.id), "stale owner-authored commitment must not be pushed alongside its replacement");
  assert.doesNotMatch(pushed.text, /每天读书20分钟/);

  const unrelatedPush = await pushRelevantMemories({ dataDirectory: directory, query: "保险柜在哪", journal });
  assert.ok(unrelatedPush !== undefined);
  assert.ok(unrelatedPush.memoryIds.includes(unrelated.id));
  const events = await journal.list();
  const recalled = events.filter((event) => event.type === "memory.recalled");
  assert.ok(recalled.length >= 2);
});

test("cross-type fact/preference/decision/commitment corrections supersede when structured values conflict, procedure stays separate", () => {
  const reading = applySupersedes([
    { id: "old", summary: "我打算每天读书二十分钟", type: "commitment", createdAt: "2026-01-01T00:00:00Z" },
    { id: "new", summary: "每天读书改成十分钟", type: "fact", createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(reading.map((item) => item.id), ["new"], "newer fact must supersede older commitment about the same daily reading habit");

  const unmarkedReading = dedupeContext([
    { id: "old", summary: "我打算每天读书二十分钟", type: "commitment", score: 0.95, createdAt: "2026-01-01T00:00:00Z" },
    { id: "new", summary: "我现在每天读书十分钟", type: "fact", score: 0.8, createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(unmarkedReading.map((item) => item.id), ["new"], "unmarked cross-type structured duration conflict keeps newer fact in context");

  const marked = dedupeContext([
    { id: "old", summary: "每天读书二十分钟", type: "commitment", score: 0.95, createdAt: "2026-01-01T00:00:00Z" },
    { id: "new", summary: "读书时间改成每天十分钟", type: "preference", score: 0.7, createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(marked.map((item) => item.id), ["new"]);

  const procedureAndPreference = dedupeContext([
    { id: "proc", summary: "读书流程是每天读二十分钟并写笔记", type: "procedure", score: 0.9, createdAt: "2026-01-01T00:00:00Z" },
    { id: "pref", summary: "每天读书改成十分钟", type: "preference", score: 0.8, createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.equal(procedureAndPreference.length, 2, "procedure is a how-to and must not be retired by a preference duration");

  const differentSubjects = applySupersedes([
    { id: "pref", summary: "周报模板用蓝色", type: "preference", createdAt: "2026-01-01T00:00:00Z" },
    { id: "fact", summary: "会议端口改成8080", type: "fact", createdAt: "2026-02-01T00:00:00Z" },
  ]);
  assert.equal(differentSubjects.length, 2);
});

test("bare shared category nouns do not link distinct qualified subjects into supersession or dedupe", () => {
  const portSupersede = applySupersedes([
    { id: "db", summary: "数据库端口是5432", type: "fact", createdAt: "2026-01-04T00:00:00Z" },
    { id: "web", summary: "服务端口改成8080", type: "fact", createdAt: "2026-01-05T00:00:00Z" },
  ]);
  assert.deepEqual(portSupersede.map((item) => item.id), ["db", "web"], "service port correction must not retire database port");

  const portDedupe = dedupeContext([
    { id: "web", summary: "服务端口改成8080", type: "fact", score: 0.9, createdAt: "2026-01-05T00:00:00Z" },
    { id: "db", summary: "数据库端口是5432", type: "fact", score: 0.8, createdAt: "2026-01-04T00:00:00Z" },
  ]);
  assert.equal(portDedupe.length, 2, "conflicting numbers on service port and database port are not the same subject");

  const templateDedupe = dedupeContext([
    { id: "report", summary: "报告模板用蓝色", type: "preference", score: 0.9, createdAt: "2026-01-05T00:00:00Z" },
    { id: "minutes", summary: "会议纪要模板用绿色", type: "preference", score: 0.8, createdAt: "2026-01-04T00:00:00Z" },
  ]);
  assert.equal(templateDedupe.length, 2, "report template and meeting-minutes template are different subjects");

  const budgetDedupe = dedupeContext([
    { id: "project", summary: "项目预算改成10万元", type: "decision", score: 0.9, createdAt: "2026-01-05T00:00:00Z" },
    { id: "dept", summary: "部门预算改成5万元", type: "decision", score: 0.8, createdAt: "2026-01-04T00:00:00Z" },
  ]);
  assert.equal(budgetDedupe.length, 2, "project budget and department budget are different subjects");

  const addressSupersede = applySupersedes([
    { id: "home", summary: "家庭地址是上海", type: "fact", createdAt: "2026-01-04T00:00:00Z" },
    { id: "contact", summary: "联系地址改成北京", type: "fact", createdAt: "2026-01-05T00:00:00Z" },
  ]);
  assert.equal(addressSupersede.length, 2, "home address and contact address must both survive");

  assert.equal(sharesSubject("服务端口", "数据库端口"), false);
  assert.equal(sharesSubject("报告模板", "会议纪要模板"), false);
  assert.equal(sharesSubject("报告的模板用蓝色", "报告模板改用绿色"), true);
  assert.equal(sharesSubject("服务端口是8080", "服务端口是9090"), true);
});

test("dedupeContext and applySupersedes handle the owner examples conservatively", () => {
  const sharedBlue = dedupeContext([
    { id: "weekly", summary: "周报用蓝色模板", type: "preference", score: 0.9, createdAt: "2026-01-05T00:00:00Z" },
    { id: "minutes", summary: "会议纪要用蓝色模板", type: "preference", score: 0.85, createdAt: "2026-01-04T00:00:00Z" },
  ]);
  assert.equal(sharedBlue.length, 2, "sharing the value token 蓝色 must never merge different subjects");

  const habits = dedupeContext([
    { id: "read", summary: "每天读20分钟书", type: "commitment", score: 0.9, createdAt: "2026-01-05T00:00:00Z" },
    { id: "run", summary: "每天跑步30分钟", type: "commitment", score: 0.85, createdAt: "2026-01-04T00:00:00Z" },
  ]);
  assert.equal(habits.length, 2, "reading 20 minutes and running 30 minutes are different subjects");

  const newerPlainWins = dedupeContext([
    { id: "older-marked", summary: "报告模板改成绿色", type: "preference", score: 0.95, createdAt: "2026-01-02T00:00:00Z" },
    { id: "newer-plain", summary: "报告模板用蓝色", type: "preference", score: 0.7, createdAt: "2026-01-05T00:00:00Z" },
  ]);
  assert.deepEqual(newerPlainWins.map((item) => item.id), ["newer-plain"], "an older 改成 statement must not beat a newer statement on date and score");
});

test("unresolved items never supersede decided memories and never merge with them", () => {
  const decided = { id: "decided", summary: "我每天晚上读书二十分钟", score: 0.5, type: "commitment", createdAt: "2026-12-01T00:00:00.000Z" };
  const undecided = { id: "undecided", summary: "我在考虑把读书改成早上十分钟，还没决定", type: "fact", unresolved: true, createdAt: "2026-12-20T00:00:00.000Z" };

  assert.deepEqual(
    dedupeContext([decided, { ...undecided, score: 0.9 }]).map((item) => item.id),
    ["decided", "undecided"],
    "a newer undecided conflict never drops the decided memory in dedupeContext",
  );
  assert.deepEqual(
    dedupeContext([{ ...undecided, score: 0.9 }, decided]).map((item) => item.id),
    ["undecided", "decided"],
    "input order does not change unresolved-vs-decided protection",
  );
  assert.deepEqual(
    applySupersedes([decided, { ...undecided, summary: "读书时间改成早上十分钟" }]).map((item) => item.id),
    ["decided", "undecided"],
    "an unresolved item with an explicit change verb never supersedes in applySupersedes",
  );

  const olderUndecided = { id: "old-u", summary: "我打算每天读书二十分钟，还没定下来", type: "commitment", unresolved: true, createdAt: "2026-12-01T00:00:00.000Z" };
  const newerDecided = { id: "new-d", summary: "改成每天读书二十分钟，每天读书十分钟", type: "fact", createdAt: "2026-12-20T00:00:00.000Z" };
  assert.deepEqual(
    applySupersedes([olderUndecided, newerDecided]).map((item) => item.id),
    ["old-u", "new-d"],
    "applySupersedes never pairs an undecided item with a decided item",
  );

  const twoUndecided = dedupeContext([
    { id: "u1", summary: "考虑周末去学陶艺，尚未决定", score: 0.6, type: "preference", unresolved: true },
    { id: "u2", summary: "考虑周末去学陶艺，尚未决定", score: 0.8, type: "preference", unresolved: true },
  ]);
  assert.deepEqual(twoUndecided.map((item) => item.id), ["u2"], "two unresolved near-duplicates still deduplicate normally");
});
