/**
 * Explicit `supersedesMemoryId` contract: chosen from related active memories
 * shown to the miner, validated against that list, and applied on promote.
 *
 * 显式 `supersedesMemoryId` 契约：从展示给提炼器的活跃记忆列表中选择，对照该列表校验，
 * 并在所有者提升候选时才执行。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { MemoryGovernance } from "../src/memory/memory-governance.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import { ConversationMemoryWorker } from "../src/memory/conversation-memory-worker.ts";
import { pushRelevantMemories } from "../src/main-agent/memory-push.ts";
import type { MemoryCandidate } from "../src/core/contracts.ts";

async function setup(t: TestContext) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "explicit-supersede-"));
  const journal = createJournalStore(dataDirectory);
  const store = new MdMemoryStore({ dataDirectory });
  const governance = new MemoryGovernance({ journal, store });
  t.after(async () => {
    await governance.close();
    (journal as { close?: () => void }).close?.();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { dataDirectory, journal, store, governance };
}

test("miner-declared supersedesMemoryId archives only the named old memory on promote and supports undo", async (t) => {
  const { dataDirectory, journal, governance } = await setup(t);
  const firstCandidate: MemoryCandidate = {
    id: "c-old",
    runId: "run-old",
    sourceEvidenceIds: ["ev-old"],
    summary: "每天读书二十分钟",
    confidence: "high",
    status: "proposed",
    createdAt: "2026-12-20T08:00:00.000Z",
    type: "commitment",
  };
  await journal.append({
    type: "evidence.recorded",
    runId: "run-old",
    payload: { id: "ev-old", runId: "run-old", stepId: "conversation", kind: "observation", summary: "我打算每天读书二十分钟", createdAt: "2026-12-20T08:00:00.000Z" },
  });
  await journal.append({ type: "memory.candidate.proposed", runId: "run-old", payload: firstCandidate });
  const oldMemory = await governance.promote(firstCandidate);
  const unrelated = await governance.author({ summary: "每周五和产品开会", type: "fact" });

  const newCandidate: MemoryCandidate = {
    id: "c-new",
    runId: "run-new",
    sourceEvidenceIds: ["ev-new"],
    summary: "每天读书十分钟",
    confidence: "high",
    status: "proposed",
    createdAt: "2026-12-23T08:00:00.000Z",
    type: "fact",
    supersedesMemoryId: oldMemory.id,
  };
  await journal.append({
    type: "evidence.recorded",
    runId: "run-new",
    payload: { id: "ev-new", runId: "run-new", stepId: "conversation", kind: "observation", summary: "读书改成每天十分钟了，之前说的二十分钟不算了", createdAt: "2026-12-23T08:00:00.000Z" },
  });
  await journal.append({ type: "memory.candidate.proposed", runId: "run-new", payload: newCandidate });
  await governance.promote(newCandidate);

  // The named old memory is archived (retired); the unrelated fact stays active.
  // 被点名的旧记忆已归档（retired）；无关的事实保持活跃。
  assert.equal((await governance.read(oldMemory.id))?.status, "archived");
  assert.equal((await governance.read(unrelated.id))?.status, "active");

  const pushed = await pushRelevantMemories({ dataDirectory, journal, query: "我现在每天读书几分钟？" });
  assert.ok(pushed !== undefined);
  assert.match(pushed.text, /十分钟/);
  assert.doesNotMatch(pushed.text, /二十分钟/);

  // Undo the archive of the old memory: it comes back as active.
  // 撤销旧记忆的归档：它恢复为活跃状态。
  await governance.undo(oldMemory.id);
  assert.equal((await governance.read(oldMemory.id))?.status, "active");
});

test("supersedesMemoryId is validated against the related active list shown to the model", async () => {
  let promptText = "";
  const worker = new ConversationMemoryWorker({
    miner: {
      complete: async (prompt) => {
        promptText = prompt;
        return JSON.stringify([
          { type: "fact", summary: "每天读书十分钟", confidence: "high", sourceEvidenceIds: ["ev-1"], supersedesMemoryId: "mem-real" },
          { type: "fact", summary: "编造的取代目标", confidence: "high", sourceEvidenceIds: ["ev-1"], supersedesMemoryId: "mem-hallucinated" },
        ]);
      },
    },
  });
  const job = {
    run: { id: "run-1", taskId: "t-1", status: "completed" as const, createdAt: "", updatedAt: "" },
    task: { id: "t-1", triggerId: "c", title: "c", objective: "Conversation with the owner", acceptanceCriteria: [], createdAt: "" },
    evidence: [{ id: "ev-1", runId: "run-1", stepId: "conversation", kind: "observation" as const, summary: "读书改成每天十分钟了", createdAt: "" }],
    relatedActiveMemories: [{ id: "mem-real", summary: "每天读书二十分钟", type: "commitment" as const }],
  };
  const candidates = await worker.extract(job);
  assert.match(promptText, /mem-real/);
  assert.match(promptText, /supersedesMemoryId/);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0]?.supersedesMemoryId, "mem-real");
  assert.equal(candidates[1]?.supersedesMemoryId, undefined, "an invented memory id is dropped by validateCandidates");
});

test("a promoted memory's createdAt is the cited statement's time while updatedAt is promote time", async (t) => {
  const { journal, governance } = await setup(t);
  const candidate: MemoryCandidate = {
    id: "c-time",
    runId: "run-time",
    sourceEvidenceIds: ["ev-1", "ev-2"],
    summary: "周报喜欢先看结论",
    confidence: "high",
    status: "proposed",
    createdAt: "2026-12-23T09:00:00.000Z",
    type: "preference",
  };
  for (const [id, createdAt] of [["ev-1", "2026-12-20T08:00:00.000Z"], ["ev-2", "2026-12-21T10:00:00.000Z"]] as const) {
    await journal.append({
      type: "evidence.recorded",
      runId: "run-time",
      payload: { id, runId: "run-time", stepId: "conversation", kind: "observation", summary: "周报先看结论", createdAt },
    });
  }
  await journal.append({ type: "memory.candidate.proposed", runId: "run-time", payload: candidate });
  const promoted = await governance.promote(candidate);
  assert.equal(promoted.createdAt, "2026-12-21T10:00:00.000Z");
  assert.ok(Date.parse(promoted.updatedAt) > Date.parse(promoted.createdAt), "updatedAt is when promotion ran");
});
