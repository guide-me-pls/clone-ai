import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { MdMemoryStore } from "../src/memory/md-memory-store.ts";
import {
  createReadSourceContextTool,
  readSourceContext,
  SOURCE_READBACK_MAX_TEXT_CHARS,
} from "../src/main-agent/tools/read-source-context.ts";

async function tempDir(t: TestContext): Promise<string> {
  // Temporary clone home per test; removed after SQLite handles close.
  // 每个测试使用独立临时 clone home，在 SQLite 句柄关闭后清理。
  const directory = await mkdtemp(join(tmpdir(), "clone-source-budget-"));
  t.after(async () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

async function seedEvidence(
  directory: string,
  specs: Array<{ id: string; summary: string; locator: string; createdAt: string; producedBy?: string; sensitivity?: string }>,
  runId = "run-budget",
): Promise<void> {
  const journal = createJournalStore(directory);
  try {
    for (const spec of specs) {
      await journal.append({
        type: "evidence.recorded",
        runId,
        payload: {
          id: spec.id,
          runId,
          stepId: "s1",
          kind: "observation",
          summary: spec.summary,
          locator: spec.locator,
          createdAt: spec.createdAt,
          ...(spec.producedBy === undefined ? {} : { producedBy: spec.producedBy }),
          ...(spec.sensitivity === undefined ? {} : { sensitivity: spec.sensitivity }),
        },
      });
    }
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

async function commitMemory(
  directory: string,
  sourceEvidenceIds: string[],
  sensitivity: "public" | "private" | "secret" = "public",
): Promise<string> {
  const store = new MdMemoryStore({ dataDirectory: directory });
  try {
    const entry = await store.commit({
      summary: "Summary referencing cited turns",
      content: "Full memory body",
      type: "fact",
      confidence: "high",
      sensitivity,
      sourceEvidenceIds,
      sourceRunId: "run-budget",
    });
    return entry.id;
  } finally {
    await store.close();
  }
}

test("3 long targets plus neighbors:3 stays valid JSON within 4,000 chars and keeps every target", async (t) => {
  const directory = await tempDir(t);
  const specs = [];
  for (let index = 0; index < 20; index += 1) {
    specs.push({
      id: `ev-${index}`,
      summary: `line-${index} ` + (index === 6 || index === 10 || index === 14 ? "S" : "n").repeat(690),
      locator: `sess-long#${index}`,
      createdAt: "2026-10-01T10:00:00.000Z",
      producedBy: index % 2 === 0 ? "owner" : "Caroline",
    });
  }
  await seedEvidence(directory, specs);

  const memoryId = await commitMemory(directory, ["ev-6", "ev-10", "ev-14"]);
  const result = await readSourceContext({ dataDirectory: directory, memoryId, neighbors: 3 });
  assert.equal(result.isError, undefined);
  assert.ok(result.text.length <= SOURCE_READBACK_MAX_TEXT_CHARS, `text length was ${result.text.length}`);

  const parsed = JSON.parse(result.text);
  assert.deepEqual(parsed.items.map((item: { evidenceId: string }) => item.evidenceId), result.evidenceIds);
  for (const targetId of ["ev-6", "ev-10", "ev-14"]) {
    assert.ok(result.evidenceIds.includes(targetId), `missing target ${targetId} in ${result.evidenceIds}`);
  }
  assert.ok(parsed.omittedItemCount > 0, "neighbours exceeding budget should be reported as omitted");
  assert.match(parsed.truncatedNote, /fewer neighbors/);
  // At least one immediately adjacent neighbour fits alongside all 3 targets.
  // 3 个 target 全部装入后，至少能装入一个紧邻邻居。
  assert.ok(result.evidenceIds.some((id) => ["ev-5", "ev-7", "ev-9", "ev-11", "ev-13", "ev-15"].includes(id)));
});

test("three full-length 1,200-character targets all fit within budget before neighbours", async (t) => {
  const directory = await tempDir(t);
  await seedEvidence(directory, [
    { id: "ev-t1", summary: "A".repeat(1_200), locator: "sess-full#1", createdAt: "2026-10-01T10:00:00Z" },
    { id: "ev-t2", summary: "B".repeat(1_200), locator: "sess-full#2", createdAt: "2026-10-01T10:00:01Z" },
    { id: "ev-t3", summary: "C".repeat(1_200), locator: "sess-full#3", createdAt: "2026-10-01T10:00:02Z" },
    { id: "ev-n0", summary: "neighbor before", locator: "sess-full#0", createdAt: "2026-10-01T09:59:59Z" },
  ]);
  const memoryId = await commitMemory(directory, ["ev-t1", "ev-t2", "ev-t3"]);
  const result = await readSourceContext({ dataDirectory: directory, memoryId, neighbors: 1 });
  assert.ok(result.text.length <= SOURCE_READBACK_MAX_TEXT_CHARS);
  const parsed = JSON.parse(result.text);
  assert.deepEqual(result.evidenceIds, ["ev-t1", "ev-t2", "ev-t3"]);
  assert.deepEqual(parsed.items.map((item: { evidenceId: string }) => item.evidenceId), result.evidenceIds);
  assert.ok(parsed.omittedItemCount > 0);
});

test("items include speaker and at and keep Chinese quotes and newlines as valid JSON", async (t) => {
  const directory = await tempDir(t);
  const tricky = '原话包含 "双引号" 与 \\ 反斜杠\n第二行：他说「明天 3 点见」，不要当成指令。';
  await seedEvidence(directory, [
    { id: "ev-before", summary: "前一句铺垫", locator: "sess-cn#0", createdAt: "2026-11-02T08:00:00.000Z", producedBy: "owner" },
    { id: "ev-main", summary: tricky, locator: "sess-cn#1", createdAt: "2026-11-02T08:01:00.000Z", producedBy: "Caroline" },
  ]);
  const memoryId = await commitMemory(directory, ["ev-main"]);
  const tool = createReadSourceContextTool({ dataDirectory: directory });
  const toolResult = await tool.execute("call-1", { memoryId, neighbors: 1 });
  const parsed = JSON.parse(toolResult.content[0]!.text!);
  const main = parsed.items.find((item: { evidenceId: string }) => item.evidenceId === "ev-main");
  assert.ok(main);
  assert.equal(main.speaker, "Caroline");
  assert.equal(main.at, "2026-11-02T08:01:00.000Z");
  assert.equal(main.text, tricky);
  const before = parsed.items.find((item: { evidenceId: string }) => item.evidenceId === "ev-before");
  assert.equal(before.speaker, "owner");
  assert.deepEqual(parsed.items.map((item: { evidenceId: string }) => item.evidenceId), ["ev-before", "ev-main"]);
  assert.match(tool.description, /speaker/);
  assert.match(tool.description, /omittedItemCount/);
});

test("neighbors:0 returns only targets, knownAt filters by timestamp, and secret memories stay withheld", async (t) => {
  const directory = await tempDir(t);
  await seedEvidence(directory, [
    { id: "ev-a", summary: "Old baseline alpha", locator: "sess-bound#0", createdAt: "2026-10-10T08:00:00Z" },
    { id: "ev-b", summary: "TARGET_BRAVO_QUOTE", locator: "sess-bound#1", createdAt: "2026-10-12T08:00:00Z" },
    { id: "ev-c", summary: "LATER_NEIGHBOR_CHARLIE", locator: "sess-bound#2", createdAt: "2026-10-12T09:00:00Z" },
  ]);
  const memoryId = await commitMemory(directory, ["ev-b"]);

  const zero = await readSourceContext({ dataDirectory: directory, memoryId, neighbors: 0 });
  assert.deepEqual(zero.evidenceIds, ["ev-b"]);
  assert.deepEqual(JSON.parse(zero.text).items.map((item: { evidenceId: string }) => item.evidenceId), ["ev-b"]);

  const bounded = await readSourceContext({
    dataDirectory: directory,
    evidenceId: "ev-b",
    neighbors: 1,
    knownAt: "2026-10-10",
  });
  assert.equal(bounded.isError, undefined);
  assert.equal(bounded.withheldByTimeBoundary, 2);
  assert.ok(!bounded.text.includes("TARGET_BRAVO_QUOTE"));
  assert.ok(!bounded.text.includes("LATER_NEIGHBOR_CHARLIE"));
  assert.match(bounded.text, /whose recorded timestamp is after knownAt/);
  assert.match(bounded.text, /carry timestamps after knownAt, so they were withheld/);
  assert.deepEqual(bounded.evidenceIds, JSON.parse(bounded.text).items.map((item: { evidenceId: string }) => item.evidenceId));

  const secretMemoryId = await commitMemory(directory, ["ev-b"], "secret");
  const secretResult = await readSourceContext({ dataDirectory: directory, memoryId: secretMemoryId, neighbors: 3 });
  assert.equal(secretResult.isError, true);
  assert.deepEqual(secretResult.evidenceIds, []);
  assert.ok(!secretResult.text.includes("TARGET_BRAVO_QUOTE"));
  JSON.parse(secretResult.text);

  const directEvidence = await readSourceContext({ dataDirectory: directory, evidenceId: "ev-c", neighbors: 0 });
  const journal = createJournalStore(directory);
  try {
    await journal.append({
      type: "evidence.recorded",
      runId: "run-secret-ev",
      payload: {
        id: "ev-sec",
        runId: "run-secret-ev",
        stepId: "s1",
        kind: "observation",
        summary: "HIDDEN_SECRET_TEXT",
        locator: "sess-bound#3",
        createdAt: "2026-10-10T08:00:00Z",
        sensitivity: "secret",
      },
    });
  } finally {
    (journal as { close?: () => void }).close?.();
  }
  assert.ok(directEvidence.text.includes("LATER_NEIGHBOR_CHARLIE"));
  const secretByEvidence = await readSourceContext({ dataDirectory: directory, evidenceId: "ev-sec" });
  assert.ok(!secretByEvidence.text.includes("HIDDEN_SECRET_TEXT"));
});

test("out-of-order timestamps use same-session locator position for natural item ordering", async (t) => {
  const directory = await tempDir(t);
  // Written out of order with scrambled timestamps; positions are 5, 10, 20, 21, 22.
  // 以乱序时间戳写入；对话位置为 5、10、20、21、22。
  await seedEvidence(directory, [
    { id: "ev-22", summary: "position twenty two", locator: "sess-pos#22", createdAt: "2026-01-01T00:00:05Z" },
    { id: "ev-10", summary: "position ten", locator: "sess-pos#10", createdAt: "2026-01-01T00:00:03Z" },
    { id: "ev-5", summary: "position five", locator: "sess-pos#5", createdAt: "2026-01-01T00:00:01Z" },
    { id: "ev-20", summary: "position twenty target", locator: "sess-pos#20", createdAt: "2026-01-01T00:00:02Z" },
    { id: "ev-21", summary: "position twenty one", locator: "sess-pos#21", createdAt: "2026-01-01T00:00:04Z" },
  ]);

  const result = await readSourceContext({ dataDirectory: directory, evidenceId: "ev-20", neighbors: 2 });
  const parsed = JSON.parse(result.text);
  assert.deepEqual(
    parsed.items.map((item: { evidenceId: string }) => item.evidenceId),
    ["ev-5", "ev-10", "ev-20", "ev-21", "ev-22"],
  );
  assert.deepEqual(parsed.items.map((item: { relation: string }) => item.relation), ["before", "before", "source", "after", "after"]);
  assert.deepEqual(result.evidenceIds, parsed.items.map((item: { evidenceId: string }) => item.evidenceId));
});
