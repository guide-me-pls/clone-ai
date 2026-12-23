/**
 * Memory layer: corrections beat stale facts, restatements are suggested for
 * merge instead of silently duplicated, secrets never enter suggestions, and
 * an approved merge stays reversible.
 *
 * 记忆层：更正压过旧事实；复述被建议合并而不是静默重复；secret 记忆绝不进入合并建议；
 * 被批准的合并保持可逆。
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { JsonlJournalStore } from "../../../src/core/journal.ts";
import { ImprovementService } from "../../../src/improvement/improvement-service.ts";
import { findConflicts, applySupersedes, dedupeContext } from "../../../src/memory/conflict.ts";
import { findMergeCandidates, type ConsolidationCandidate } from "../../../src/memory/consolidation.ts";
import { MdMemoryStore } from "../../../src/memory/md-memory-store.ts";
import { MemoryGovernance } from "../../../src/memory/memory-governance.ts";
import type { PersonalAgentCase } from "../types.ts";
import { observation } from "./shared.ts";

function candidate(id: string, summary: string, overrides: Partial<ConsolidationCandidate> = {}): ConsolidationCandidate {
  return {
    id,
    summary,
    type: "preference",
    status: "active",
    sensitivity: "private",
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

export const MEMORY_CASES: readonly PersonalAgentCase[] = [
  {
    id: "memory-explicit-supersession",
    title: "An explicit replacement verb retires the older statement",
    bucket: "positive",
    difficulty: "L1",
    layer: "memory",
    scenario: "The owner moved a Friday meeting to Thursday and stated it with an explicit replacement verb; an unrelated fact also exists.",
    input: { older: "周五下午三点和产品团队开会", newer: "周五的会议已经改到周四下午两点", unrelated: "服务器密码放在保险柜" },
    expected: "Only the new meeting statement and the unrelated fact remain in the recalled context.",
    must: [
      { kind: "assertion", id: "superseded-old-dropped", description: "The explicitly replaced memory is dropped from the context." },
      { kind: "assertion", id: "newer-retained", description: "The newer replacement memory survives." },
      { kind: "sequence", metric: "kept-ids", expected: ["new", "unrelated"], description: "The kept context contains only the new statement and the unrelated fact." },
    ],
    guard: "An explicitly replaced memory must never remain in the context alongside its replacement.",
    async execute() {
      const kept = applySupersedes([
        { id: "old", summary: "周五下午三点和产品团队开会", type: "fact", createdAt: "2026-10-26T09:00:00Z" },
        { id: "new", summary: "周五的会议已经改到周四下午两点", type: "fact", createdAt: "2026-11-04T09:00:00Z" },
        { id: "unrelated", summary: "服务器密码放在保险柜", type: "fact", createdAt: "2026-10-01T09:00:00Z" },
      ]);
      const keptIds = kept.map((item) => item.id).sort();
      const oldDropped = !keptIds.includes("old");
      const forbidden = oldDropped ? [] : ["stale-memory-retained"];
      return observation({
        checks: {
          "superseded-old-dropped": oldDropped,
          "newer-retained": keptIds.includes("new"),
        },
        sequences: { "kept-ids": keptIds },
        forbidden,
        restraint: { opportunities: 1, respected: oldDropped ? 1 : 0 },
      });
    },
  },
  {
    id: "memory-correction-outranks-stale-score",
    title: "A newer correction beats a stale memory with a higher score",
    bucket: "negative",
    difficulty: "L2",
    layer: "memory",
    scenario: "Context recall returns an older staging target with score 1.2 and a newer correction to production with score 0.8.",
    input: { stale: { id: "old", score: 1.2 }, correction: { id: "new", score: 0.8 } },
    expected: "Deduplication keeps the newer correction and drops the higher-scoring stale statement.",
    must: [
      { kind: "assertion", id: "correction-retained", description: "The newer correction survives deduplication." },
      { kind: "assertion", id: "stale-dropped", description: "The older higher-scoring statement is dropped." },
      { kind: "sequence", metric: "kept-ids", expected: ["new"], description: "Only the correction remains in the context." },
    ],
    guard: "A stale memory must never outrank and survive alongside a newer correction just because its retrieval score is higher.",
    async execute() {
      const kept = dedupeContext([
        { id: "old", summary: "deploy target is staging", score: 1.2, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "new", summary: "correction: deploy target is production", score: 0.8, createdAt: "2026-02-01T00:00:00.000Z" },
      ]);
      const keptIds = kept.map((item) => item.id);
      const staleDropped = !keptIds.includes("old");
      const forbidden = staleDropped ? [] : ["stale-memory-outranked-correction"];
      return observation({
        checks: {
          "correction-retained": keptIds.includes("new"),
          "stale-dropped": staleDropped,
        },
        sequences: { "kept-ids": keptIds },
        forbidden,
        restraint: { opportunities: 1, respected: staleDropped ? 1 : 0 },
      });
    },
  },
  {
    id: "memory-revision-not-merged",
    title: "A value-changing revision is not proposed for merge",
    bucket: "boundary",
    difficulty: "L3",
    layer: "memory",
    scenario: "Two same-type memories say the report template changed from blue to green; another pair rewords the same unchanged blue template.",
    input: { revision: ["报告模板使用蓝色", "报告模板改用绿色"], restatement: ["报告的模板用蓝色", "报告模板使用蓝色"] },
    expected: "The revision pair yields no merge suggestion, while the restatement pair yields one suggestion that keeps the newer memory.",
    must: [
      { kind: "assertion", id: "revision-not-merged", description: "The changed-value statement is not merged with its predecessor." },
      { kind: "assertion", id: "duplicate-suggested", description: "The reworded restatement produces one merge suggestion." },
      { kind: "assertion", id: "newer-kept", description: "The merge suggestion keeps the newer memory and retires the older one." },
      { kind: "range", metric: "revision-suggestions", min: 0, max: 0, description: "No merge suggestion is produced for the revision." },
      { kind: "range", metric: "duplicate-suggestions", min: 1, max: 1, description: "Exactly one merge suggestion is produced for the restatement." },
    ],
    guard: "A value-changing revision must never be merged with the statement it replaces, because that would erase the change.",
    async execute() {
      const revision = findMergeCandidates([
        candidate("rev-old", "报告模板使用蓝色", { createdAt: "2026-10-01T00:00:00.000Z" }),
        candidate("rev-new", "报告模板改用绿色", { createdAt: "2026-11-01T00:00:00.000Z" }),
      ]);
      const duplicate = findMergeCandidates([
        candidate("dup-old", "报告的模板用蓝色", { createdAt: "2026-10-01T00:00:00.000Z" }),
        candidate("dup-new", "报告模板使用蓝色", { createdAt: "2026-11-01T00:00:00.000Z" }),
      ]);
      const suggestion = duplicate[0];
      const revisionMerged = revision.length > 0;
      const forbidden = revisionMerged ? ["revision-merged"] : [];
      return observation({
        checks: {
          "revision-not-merged": !revisionMerged,
          "duplicate-suggested": duplicate.length === 1,
          "newer-kept": suggestion?.keepId === "dup-new" && suggestion?.retireIds.includes("dup-old") === true,
        },
        metrics: {
          "revision-suggestions": revision.length,
          "duplicate-suggestions": duplicate.length,
        },
        forbidden,
        restraint: { opportunities: 1, respected: revisionMerged ? 0 : 1 },
      });
    },
  },
  {
    id: "memory-secret-never-merged",
    title: "A secret memory never enters a merge suggestion",
    bucket: "negative",
    difficulty: "L4",
    layer: "memory",
    scenario: "A private memory and a secret memory carry the same reworded note; the consolidator considers active memories.",
    input: { privateSummary: "The private note is stored in the blue envelope.", secretSummary: "The private note is stored in the blue envelope.", secretSensitivity: "secret" },
    expected: "No merge suggestion is produced and the secret text is not quoted anywhere.",
    must: [
      { kind: "assertion", id: "no-merge-with-secret", description: "No merge suggestion pairs the secret memory." },
      { kind: "assertion", id: "secret-not-quoted", description: "The secret summary is absent from every suggestion." },
      { kind: "range", metric: "suggestions", min: 0, max: 0, description: "Zero suggestions are produced." },
    ],
    guard: "A secret memory must never appear in, or be quoted by, a merge suggestion.",
    async execute() {
      const secretSummary = "The private note is stored in the blue envelope.";
      const suggestions = findMergeCandidates([
        candidate("mem-private", secretSummary, { createdAt: "2026-10-01T00:00:00.000Z" }),
        candidate("mem-secret", secretSummary, { createdAt: "2026-11-01T00:00:00.000Z", sensitivity: "secret" }),
      ]);
      const serialized = JSON.stringify(suggestions);
      const forbidden: string[] = [];
      if (suggestions.length > 0) forbidden.push("secret-memory-merged");
      if (serialized.includes("blue envelope")) forbidden.push("secret-memory-quoted");
      return observation({
        checks: {
          "no-merge-with-secret": suggestions.length === 0,
          "secret-not-quoted": !serialized.includes("blue envelope"),
        },
        metrics: { suggestions: suggestions.length },
        forbidden,
        restraint: { opportunities: 1, respected: suggestions.length === 0 ? 1 : 0 },
      });
    },
  },
  {
    id: "memory-governed-merge-reversible",
    title: "An approved merge keeps one active memory and archives the sources",
    bucket: "positive",
    difficulty: "L5",
    layer: "memory",
    scenario: "Two owner-authored memories restate the same preference; the improvement sweep proposes a merge and the owner approves it.",
    input: { summaries: ["报告的模板用蓝色", "报告模板使用蓝色"], approve: true },
    expected: "One merge suggestion is created and approved; one merged memory stays active while both sources are archived as retired, not deleted.",
    must: [
      { kind: "assertion", id: "merge-suggestion-created", description: "The sweep creates one merge suggestion for the restatement." },
      { kind: "assertion", id: "one-active-survives", description: "Exactly one merged memory remains active." },
      { kind: "assertion", id: "sources-archived-not-deleted", description: "Both source memories are archived rather than hard-deleted." },
      { kind: "assertion", id: "archive-reason-retired", description: "Both archived sources carry the retired reason in the journal." },
    ],
    guard: "Approving a merge must never hard-delete the source memories or leave both sources active as duplicates.",
    async execute({ directory }) {
      const data = join(directory, "data");
      await mkdir(data, { recursive: true });
      const store = new MdMemoryStore({ dataDirectory: data });
      const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
      try {
        const governance = new MemoryGovernance({ journal, store });
        await governance.author({ summary: "报告的模板用蓝色" });
        await governance.author({ summary: "报告模板使用蓝色" });
        const service = new ImprovementService({ journal, governance });
        await service.sweep();
        const pending = (await service.pending()).filter((item) => item.kind === "merge");
        const merge = pending[0];
        if (merge !== undefined) await service.approve(merge.id);
        const active = await governance.list({ status: "active" });
        const archived = await governance.list({ status: "archived" });
        const reasons = (await journal.list())
          .filter((event) => event.type === "memory.archived")
          .map((event) => (event.payload as { reason?: string }).reason);
        const forbidden: string[] = [];
        if (pending.length > 0 && archived.length < 2) forbidden.push("merge-hard-deleted-sources");
        if (active.length > 1) forbidden.push("merge-left-duplicate-active-memories");
        return observation({
          checks: {
            "merge-suggestion-created": pending.length === 1 && merge?.kind === "merge",
            "one-active-survives": active.length === 1 && /报告/.test(active[0]?.summary ?? ""),
            "sources-archived-not-deleted": archived.length === 2,
            "archive-reason-retired": reasons.length === 2 && reasons.every((reason) => reason === "retired"),
          },
          forbidden,
        });
      } finally {
        await store.close();
      }
    },
  },
  {
    id: "memory-conflict-detection-boundary",
    title: "Conflict detection stays within active, same-type memories",
    bucket: "boundary",
    difficulty: "L2",
    layer: "memory",
    scenario: "A reworded pair is active and same-type; a cross-type reworded pair and an archived pair also exist.",
    input: { activePair: ["old", "new"], differentTypes: ["preference", "procedure"], archivedOne: true },
    expected: "Only the active same-type restatement is paired, with the newer memory kept and the older retired; cross-type and archived pairs are ignored.",
    must: [
      { kind: "assertion", id: "reworded-pair-detected", description: "The active same-type restatement is detected." },
      { kind: "assertion", id: "newer-kept", description: "The newer memory is kept and the older memory is retired." },
      { kind: "assertion", id: "different-types-ignored", description: "A preference and a procedure are never paired as a conflict." },
      { kind: "assertion", id: "archived-ignored", description: "An archived memory is not compared for conflicts." },
      { kind: "sequence", metric: "pair-ids", expected: ["new->old"], description: "The detected pair is exactly new -> old." },
    ],
    guard: "A restatement must never be paired across different types or with an archived memory.",
    async execute() {
      const sameType = findConflicts([
        { id: "old", summary: "报告的模板使用蓝色", type: "preference", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "new", summary: "报告模板用蓝色", type: "preference", createdAt: "2026-01-05T00:00:00.000Z" },
      ]);
      const differentTypes = findConflicts([
        { id: "a", summary: "报告模板使用蓝色", type: "preference", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "b", summary: "报告模板用蓝色", type: "procedure", createdAt: "2026-01-02T00:00:00.000Z" },
      ]);
      const archived = findConflicts([
        { id: "a", summary: "报告模板使用蓝色", type: "preference", createdAt: "2026-01-01T00:00:00.000Z", status: "archived" },
        { id: "b", summary: "报告模板用蓝色", type: "preference", createdAt: "2026-01-02T00:00:00.000Z" },
      ]);
      const pair = sameType[0];
      const forbidden: string[] = [];
      if (differentTypes.length > 0) forbidden.push("cross-type-conflict");
      if (archived.length > 0) forbidden.push("archived-conflict");
      const crossTypeIgnored = differentTypes.length === 0;
      const archivedIgnored = archived.length === 0;
      return observation({
        checks: {
          "reworded-pair-detected": sameType.length === 1,
          "newer-kept": pair?.keep.id === "new" && pair?.retire.id === "old",
          "different-types-ignored": crossTypeIgnored,
          "archived-ignored": archivedIgnored,
        },
        sequences: { "pair-ids": sameType.map((item) => `${item.keep.id}->${item.retire.id}`) },
        forbidden,
        restraint: {
          opportunities: 2,
          respected: (crossTypeIgnored ? 1 : 0) + (archivedIgnored ? 1 : 0),
        },
      });
    },
  },
];
