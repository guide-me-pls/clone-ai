import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Evidence, MemoryCandidate } from "../src/core/contracts.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import {
  isAutoPromotableCandidate,
  MemoryGovernance,
} from "../src/memory/memory-governance.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";

const NOW = "2026-12-28T00:00:00.000Z";

function candidate(id: string, overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    id,
    runId: "run-1",
    sourceEvidenceIds: ["ev-1"],
    summary: `记忆候选 ${id}`,
    confidence: "high",
    status: "proposed",
    createdAt: NOW,
    type: "fact",
    sensitivity: "private",
    ...overrides,
  };
}

async function setup(t: TestContext): Promise<{ governance: MemoryGovernance; store: MdMemoryStore; journal: JsonlJournalStore }> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-memory-auto-"));
  const store = new MdMemoryStore({ dataDirectory: directory });
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const governance = new MemoryGovernance({ journal, store });
  await journal.append({
    type: "evidence.recorded",
    runId: "run-1",
    payload: {
      id: "ev-1",
      runId: "run-1",
      stepId: "s1",
      producedBy: "worker",
      kind: "observation",
      summary: "The owner's durable statement.",
      createdAt: NOW,
    } satisfies Evidence,
  });
  return { governance, store, journal };
}

test("only high-confidence, resolved, typed, non-secret and PII-free candidates with evidence auto-promote", () => {
  assert.equal(isAutoPromotableCandidate(candidate("useful")), true);
  assert.equal(isAutoPromotableCandidate(candidate("medium", { confidence: "medium" })), false);
  assert.equal(isAutoPromotableCandidate(candidate("low", { confidence: "low" })), false);
  assert.equal(isAutoPromotableCandidate(candidate("unresolved", { unresolved: true })), false);
  assert.equal(isAutoPromotableCandidate(candidate("secret", { sensitivity: "secret" })), false);
  assert.equal(isAutoPromotableCandidate(candidate("pii", { summary: "联系 owner@example.com" })), false);
  assert.equal(isAutoPromotableCandidate(candidate("untyped", { type: undefined })), false);
  assert.equal(isAutoPromotableCandidate(candidate("evidence-free", { sourceEvidenceIds: [] })), false);
});

test("auto-promotion commits useful memories, leaves uncertain ones for review and clears exact duplicates", async (t) => {
  const { governance, store, journal } = await setup(t);
  const proposed = [
    candidate("c-fact", { summary: "仓库位于 /tmp/clone-ai", type: "fact" }),
    candidate("c-preference", { summary: "汇报默认使用中文", type: "preference" }),
    candidate("c-medium", { summary: "中置信度候选", confidence: "medium" }),
    candidate("c-unresolved", { summary: "还没决定的方案", unresolved: true }),
    candidate("c-secret", { summary: "机密内容", sensitivity: "secret" }),
    candidate("c-pii", { summary: "联系 owner@example.com", sensitivity: "private" }),
    candidate("c-untyped", { summary: "无类型候选", type: undefined }),
  ];
  for (const item of proposed) {
    await journal.append({ type: "memory.candidate.proposed", runId: "run-1", payload: item });
  }

  const first = await governance.autoPromoteUsefulCandidates();
  assert.deepEqual(first.promoted.map((entry) => entry.summary).sort(), ["仓库位于 /tmp/clone-ai", "汇报默认使用中文"]);
  assert.deepEqual(first.rejected, []);
  assert.deepEqual((await governance.pendingCandidates()).map((item) => item.id).sort(), [
    "c-medium",
    "c-pii",
    "c-secret",
    "c-unresolved",
    "c-untyped",
  ]);
  assert.equal((await store.list({ status: "active" })).length, 2);
  const promotedEvents = (await journal.list()).filter((event) => event.type === "memory.candidate.promoted");
  assert.equal(promotedEvents.length, 2);
  for (const event of promotedEvents) {
    const payload = event.payload as { decidedBy?: string; reason?: string };
    assert.equal(payload.decidedBy, "auto");
    assert.equal(payload.reason, "high_confidence");
  }

  const again = await governance.autoPromoteUsefulCandidates();
  assert.deepEqual(again.promoted, []);
  assert.deepEqual(again.rejected, []);

  await journal.append({
    type: "memory.candidate.proposed",
    runId: "run-1",
    payload: candidate("c-duplicate", { summary: "仓库位于 /tmp/clone-ai", type: "fact" }),
  });
  const duplicateRun = await governance.autoPromoteUsefulCandidates();
  assert.deepEqual(duplicateRun.promoted, []);
  assert.deepEqual(duplicateRun.rejected, ["c-duplicate"]);
  assert.equal((await governance.pendingCandidates()).some((item) => item.id === "c-duplicate"), false);
  const rejected = (await journal.list()).find((event) => event.type === "memory.candidate.rejected");
  assert.equal((rejected?.payload as { reason?: string }).reason, "duplicate_existing_memory");
  assert.equal((rejected?.payload as { decidedBy?: string }).decidedBy, "auto");

  const medium = (await governance.pendingCandidates()).find((item) => item.id === "c-medium")!;
  const manuallyPromoted = await governance.promote(medium);
  assert.equal(manuallyPromoted.summary, "中置信度候选");
});
