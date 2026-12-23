/**
 * Bitemporal memory tests: pure resolution, SQLite/front-matter persistence,
 * temporary-override restoration, and future-dated announcements.
 *
 * 双时间记忆测试：纯函数解析、SQLite 与 front matter 持久化、
 * 临时覆盖到期恢复，以及未来生效预告的推迟取代。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { MemoryCandidate } from "../src/core/contracts.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import {
  MdMemoryStore,
  parseMemoryFile,
  renderMemoryFile,
  type MemoryEntry,
} from "../src/memory/md-memory-store.ts";
import { dayOf, resolveTemporal, toEffectiveInstant, toKnownInstant, type TemporalCandidateInput } from "../src/memory/temporal.ts";

function localDayOffset(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

async function setup(t: TestContext): Promise<{
  directory: string;
  journal: ReturnType<typeof createJournalStore>;
  store: MdMemoryStore;
  governance: MemoryGovernance;
}> {
  const directory = await mkdtemp(join(tmpdir(), "memory-temporal-"));
  const journal = createJournalStore(directory);
  const store = new MdMemoryStore({ dataDirectory: directory });
  const governance = new MemoryGovernance({ journal, store });
  t.after(async () => {
    await governance.close();
    (journal as { close?: () => void }).close?.();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { directory, journal, store, governance };
}

async function promoteText(
  journal: ReturnType<typeof createJournalStore>,
  governance: MemoryGovernance,
  overrides: Partial<MemoryCandidate> & { summary: string },
): Promise<MemoryEntry> {
  const suffix = overrides.id ?? `c-${Math.random().toString(36).slice(2, 10)}`;
  const runId = `run-${suffix}`;
  const evidenceId = `ev-${suffix}`;
  const createdAt = overrides.createdAt ?? new Date().toISOString();
  const candidate: MemoryCandidate = {
    id: suffix,
    runId,
    sourceEvidenceIds: [evidenceId],
    confidence: "high",
    status: "proposed",
    createdAt,
    type: "preference",
    ...overrides,
  };
  await journal.append({
    type: "evidence.recorded",
    runId,
    payload: { id: evidenceId, runId, stepId: "conversation", kind: "observation", summary: candidate.summary, createdAt },
  });
  await journal.append({ type: "memory.candidate.proposed", runId, payload: candidate });
  return governance.promote(candidate);
}

test("dayOf, toEffectiveInstant and toKnownInstant pin inclusive day boundaries", () => {
  assert.equal(dayOf("2026-06-18T15:30:00.000Z"), "2026-06-18");
  assert.equal(toEffectiveInstant("2026-06-18"), Date.parse("2026-06-18T00:00:00.000Z"));
  assert.equal(toKnownInstant("2026-06-18"), Date.parse("2026-06-18T23:59:59.999Z"));
  assert.equal(toKnownInstant("2026-06-18T08:00:00Z"), Date.parse("2026-06-18T08:00:00Z"));
});

test("resolveTemporal resolves the May 2nd four-date vector across knownAt and effectiveAt", () => {
  const e1: TemporalCandidateInput = {
    id: "e1-20min",
    status: "archived",
    summary: "全局每天20分钟",
    createdAt: "2026-06-01T08:00:00.000Z",
    recordedAt: "2026-06-01T08:05:00.000Z",
    validFrom: "2026-06-01",
    supersededBy: "e2-10min",
  };
  const e2: TemporalCandidateInput = {
    id: "e2-10min",
    status: "active",
    summary: "读书每天10分钟",
    createdAt: "2026-06-05T08:00:00.000Z",
    recordedAt: "2026-06-05T08:05:00.000Z",
    validFrom: "2026-06-05",
  };
  const e3: TemporalCandidateInput = {
    id: "e3-25min",
    status: "active",
    summary: "预告6月18日起25分钟",
    createdAt: "2026-06-16T08:00:00.000Z",
    recordedAt: "2026-06-16T08:05:00.000Z",
    validFrom: "2026-06-18",
  };
  const e4: TemporalCandidateInput = {
    id: "e4-12min",
    status: "active",
    summary: "补录6月10日起至6月15日临时12分钟",
    createdAt: "2026-06-19T08:00:00.000Z",
    recordedAt: "2026-06-19T08:05:00.000Z",
    validFrom: "2026-06-10",
    expiresAt: "2026-06-16T00:00:00.000Z",
  };
  const pool = [e1, e2, e3, e4];
  assert.equal(resolveTemporal(pool, { effectiveAt: "2026-06-12", knownAt: "2026-06-12" }).value?.id, "e2-10min");
  assert.equal(resolveTemporal(pool, { effectiveAt: "2026-06-12", knownAt: "2026-06-20" }).value?.id, "e4-12min");
  assert.equal(resolveTemporal(pool, { effectiveAt: "2026-06-17", knownAt: "2026-06-20" }).value?.id, "e2-10min");
  assert.equal(resolveTemporal(pool, { effectiveAt: "2026-06-20", knownAt: "2026-06-20" }).value?.id, "e3-25min");
  const sameDayBoundary = resolveTemporal(pool, { effectiveAt: "2026-06-18", knownAt: "2026-06-16" });
  assert.equal(sameDayBoundary.value?.id, "e3-25min", "knownAt date includes the whole calendar day");
});

test("resolveTemporal falls back from an expired temporary override to its superseded long-term predecessor", () => {
  const longTerm: TemporalCandidateInput = {
    id: "long-20",
    status: "archived",
    summary: "平时阅读20分钟",
    createdAt: "2026-06-01T00:00:00.000Z",
    recordedAt: "2026-06-01T00:01:00.000Z",
    validFrom: "2026-06-01",
    supersededBy: "tmp-10",
  };
  const temporary: TemporalCandidateInput = {
    id: "tmp-10",
    status: "active",
    summary: "本周临时阅读10分钟",
    createdAt: "2026-06-05T00:00:00.000Z",
    recordedAt: "2026-06-05T00:01:00.000Z",
    validFrom: "2026-06-05",
    expiresAt: "2026-06-10T00:00:00.000Z",
  };
  const manualArchived: TemporalCandidateInput = {
    id: "manual-old",
    status: "archived",
    summary: "手动归档的旧习惯",
    createdAt: "2026-05-01T00:00:00.000Z",
    recordedAt: "2026-05-01T00:01:00.000Z",
  };
  assert.equal(resolveTemporal([longTerm, temporary, manualArchived], { effectiveAt: "2026-06-08", knownAt: "2026-06-08" }).value?.id, "tmp-10");
  const afterExpiry = resolveTemporal([longTerm, temporary, manualArchived], { effectiveAt: "2026-06-15", knownAt: "2026-06-15" });
  assert.equal(afterExpiry.value?.id, "long-20", "expired override drops out and archived predecessor returns");
  assert.equal(afterExpiry.chain.some((item) => item.id === "manual-old"), false, "manually archived items are never chain candidates");
});

test("store round-trips temporal fields in SQLite and markdown and clears them with explicit undefined", async (t) => {
  const { directory, store } = await setup(t);
  const committed = await store.commit({
    summary: "临时阅读安排",
    type: "preference",
    confidence: "high",
    validFrom: "2026-06-05",
    recordedAt: "2026-06-01T09:00:00.000Z",
    unresolved: true,
  });
  const linked = await store.update(committed.id, { supersededBy: "mem-other-1" });
  assert.equal(linked.recordedAt, "2026-06-01T09:00:00.000Z", "prepareUpdate preserves recordedAt when other fields change");
  const filePath = store.filePathFor(linked.id, "active");
  const text = await readFile(filePath, "utf8");
  const parsed = parseMemoryFile(text);
  assert.ok(parsed !== undefined);
  const rehydrated: MemoryEntry = { ...parsed, id: linked.id, accessCount: 0, createdAt: linked.createdAt, updatedAt: linked.updatedAt };
  assert.equal(renderMemoryFile(rehydrated), text);
  assert.equal(parsed.validFrom, "2026-06-05");
  assert.equal(parsed.recordedAt, "2026-06-01T09:00:00.000Z");
  assert.equal(parsed.supersededBy, "mem-other-1");
  assert.equal(parsed.unresolved, true);
  const cleared = await store.update(linked.id, { supersededBy: undefined, validFrom: undefined, unresolved: undefined });
  assert.equal(cleared.supersededBy, undefined);
  assert.equal(cleared.validFrom, undefined);
  assert.equal(cleared.unresolved, undefined);
  assert.equal(cleared.recordedAt, "2026-06-01T09:00:00.000Z");
  const reopened = new MdMemoryStore({ dataDirectory: directory });
  t.after(() => reopened.close());
  const fromSql = await reopened.get(linked.id);
  assert.equal(fromSql?.supersededBy, undefined);
  assert.equal(fromSql?.validFrom, undefined);
  assert.equal(fromSql?.unresolved, undefined);
  assert.equal(fromSql?.recordedAt, "2026-06-01T09:00:00.000Z");
});

test("governance expires temporary override and restores the superseded long-term memory in recall", async (t) => {
  const { journal, store, governance } = await setup(t);
  const longTerm = await promoteText(journal, governance, { summary: "平时回复简短一点", type: "preference" });
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const temporary = await promoteText(journal, governance, {
    summary: "本周临时回复详细完整",
    type: "preference",
    supersedesMemoryId: longTerm.id,
    expiresAt: tomorrow,
  });
  const archivedLong = await store.get(longTerm.id);
  assert.equal(archivedLong?.status, "archived");
  assert.equal(archivedLong?.supersededBy, temporary.id);
  const beforeRecall = await governance.recall("回复");
  assert.deepEqual(beforeRecall.map((hit) => hit.entry.id), [temporary.id]);
  await store.update(temporary.id, { expiresAt: "2020-01-01T00:00:00.000Z" });
  const expired = await governance.expireDue();
  assert.deepEqual(expired, [temporary.id]);
  const restoredLong = await store.get(longTerm.id);
  assert.equal(restoredLong?.status, "active");
  assert.equal(restoredLong?.supersededBy, undefined);
  assert.equal((await store.get(temporary.id))?.status, "archived");
  const afterRecall = await governance.recall("回复");
  assert.ok(afterRecall.some((hit) => hit.entry.id === longTerm.id), "long-term memory is recalled again after override expires");
  const restoredEvent = (await journal.list()).find((event) => event.type === "memory.restored");
  assert.equal((restoredEvent?.payload as { reason?: string }).reason, "override_inactive");
});

test("future-dated promotion keeps current entry active until validFrom arrives, then retires it", async (t) => {
  const { journal, store, governance } = await setup(t);
  const base = await promoteText(journal, governance, { summary: "每天背英语单词二十分钟", type: "commitment" });
  const future = localDayOffset(2);
  const planned = await promoteText(journal, governance, {
    summary: "每天背英语单词四十分钟",
    type: "commitment",
    supersedesMemoryId: base.id,
    validFrom: future,
  });
  assert.equal((await store.get(base.id))?.status, "active", "future validFrom must not archive the active entry today");
  assert.equal(planned.unresolved, undefined);
  const recallToday = await governance.recall("英语单词");
  assert.deepEqual(recallToday.map((hit) => hit.entry.id), [base.id], "future-dated B is filtered from ordinary recall");
  const promotedEvent = (await journal.list()).filter((event) => event.type === "memory.candidate.promoted")
    .find((event) => (event.payload as { memoryId?: string }).memoryId === planned.id);
  assert.equal((promotedEvent?.payload as { supersedesMemoryId?: string }).supersedesMemoryId, base.id);
  await store.update(planned.id, { validFrom: localDayOffset(-1) });
  await governance.expireDue();
  const retiredBase = await store.get(base.id);
  assert.equal(retiredBase?.status, "archived");
  assert.equal(retiredBase?.supersededBy, planned.id);
  const recallAfter = await governance.recall("英语单词");
  assert.deepEqual(recallAfter.map((hit) => hit.entry.id), [planned.id]);
});

test("unresolved candidate never archives a formal entry and stays in the unresolved lane of resolveAt", async (t) => {
  const { directory, journal, store, governance } = await setup(t);
  const formal = await promoteText(journal, governance, { summary: "平时每天阅读三十分钟", type: "commitment" });
  const pendingDecision = await promoteText(journal, governance, {
    summary: "还没想好要不要改成每天阅读一小时",
    type: "commitment",
    unresolved: true,
    supersedesMemoryId: formal.id,
  });
  assert.equal((await store.get(formal.id))?.status, "active");
  assert.equal(pendingDecision.unresolved, true);
  const raw = await readFile(store.filePathFor(pendingDecision.id, "active"), "utf8");
  assert.match(raw, /unresolved: true/);
  assert.equal(parseMemoryFile(raw)?.unresolved, true);
  const resolved = await governance.resolveAt({
    effectiveAt: new Date().toISOString().slice(0, 10),
    knownAt: new Date().toISOString().slice(0, 10),
    subject: "阅读",
  });
  assert.equal(resolved.value?.id, formal.id);
  assert.ok(resolved.unresolved.some((item) => item.id === pendingDecision.id));
  assert.ok(!resolved.chain.some((item) => item.id === pendingDecision.id));
  assert.ok(directory.length > 0);
});

test("a promoted decision settles matching unresolved items and leaves unrelated ones open", async (t) => {
  // When the owner says "decided, watering moves to evening", the earlier "considering evening, undecided" entry must close,
  // while an unrelated open question ("whether to join weekend yoga") stays open and undo can bring it back.
  // 当所有者说“决定了，改成傍晚浇”时，先前的“考虑傍晚、还没决定”必须消解，而无关未决项保持未决，且可用 undo 恢复。
  const { journal, store, governance } = await setup(t);
  const record = async (id: string, summary: string, at: string, extra: Record<string, unknown> = {}) => {
    await journal.append({ type: "evidence.recorded", runId: id, payload: { id: `ev-${id}`, runId: id, stepId: "conversation", kind: "observation", summary, createdAt: at } });
    const candidate = { id, runId: id, sourceEvidenceIds: [`ev-${id}`], summary, confidence: "high" as const, status: "proposed" as const, createdAt: at, type: "preference" as const, ...extra };
    await journal.append({ type: "memory.candidate.proposed", runId: id, payload: candidate });
    return candidate;
  };
  const morning = await governance.promote(await record("c-morning", "阳台薄荷早上浇水，只浇根部", "2026-12-20T08:00:00.000Z"));
  const pendingWater = await governance.promote(await record("c-pend-water", "考虑把阳台薄荷浇水改到傍晚，尚未决定", "2026-12-20T09:00:00.000Z", { unresolved: true }));
  const pendingYoga = await governance.promote(await record("c-pend-yoga", "考虑周末要不要去学瑜伽，尚未决定", "2026-12-20T09:30:00.000Z", { unresolved: true }));

  assert.equal((await governance.read(pendingWater.id))?.status, "active", "unresolved item stays active before decision");
  assert.equal((await governance.read(morning.id))?.status, "active", "unresolved item never archives the morning plan");

  const decided = await governance.promote(await record("c-decided", "阳台薄荷傍晚浇根部，不淋叶子", "2026-12-20T10:00:00.000Z", { supersedesMemoryId: morning.id }));
  assert.equal((await governance.read(morning.id))?.status, "archived");
  const settledWater = await governance.read(pendingWater.id);
  assert.equal(settledWater?.status, "archived", "matching unresolved item is resolved and archived");
  assert.equal(settledWater?.supersededBy, decided.id);
  assert.equal((await governance.read(pendingYoga.id))?.status, "active", "unrelated undecided item stays open");

  await governance.undo(pendingWater.id);
  assert.equal((await governance.read(pendingWater.id))?.status, "active", "undo restores the resolved unresolved entry");
});
