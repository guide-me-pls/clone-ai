import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentModelRequest, AgentModelResponse } from "../../src/agent/loop.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";
import { NativeAgentWorker, type NativeModelClient } from "../../src/workers/native-agent-worker.ts";
import { fileTools } from "../../src/workers/native-worker-factory.ts";

test("a source worker reads past 24 pre-write files without a read-budget denial", async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "clone-ai-read-budget-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (let index = 0; index < 30; index += 1) {
    writeFileSync(join(directory, `a${index}.txt`), `hello ${index}\n`);
  }

  const read = (id: string, path: string): AgentModelResponse => ({
    content: null,
    toolCalls: [{ id, name: "read_file", arguments: JSON.stringify({ path }) }],
  });
  const script: AgentModelResponse[] = [];
  for (let index = 0; index < 30; index += 1) script.push(read(`read-${index}`, `a${index}.txt`));
  script.push({
    content: null,
    toolCalls: [{ id: "write", name: "write_file", arguments: JSON.stringify({ path: "note.md", content: "hello" }) }],
  });
  script.push(read("read-after-1", "a0.txt"));
  script.push(read("read-after-2", "a1.txt"));

  const client: NativeModelClient = {
    async complete(_request: AgentModelRequest): Promise<AgentModelResponse> {
      const next = script.shift();
      return next ?? { content: "done", toolCalls: [] };
    },
  };

  const base: ExecutionAssignment = {
    run: { id: "run-1", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t", title: "t", objective: "write the reproduction", acceptanceCriteria: [], createdAt: "" },
    step: {
      id: "s1",
      title: "s1",
      instructions: "Implement the change in the selected workspace.",
      risk: "reversible_write",
      acceptanceCriteria: ["done"],
      scopes: [{ domain: "files", resource: directory, access: "write" }],
    },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: directory,
  };
  const assignment = {
    ...base,
    sourceWorkspace: directory,
    step: { ...base.step, sourceWorkspace: directory },
  } as unknown as ExecutionAssignment;

  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    createClient: () => client,
  });

  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment)) events.push(event);

  const completions = events.filter((event) => event.type === "tool_completed") as Array<{
    tool?: string;
    isError?: boolean;
  }>;
  const writeIndex = completions.findIndex((event) => event.tool === "write_file");
  assert.notEqual(writeIndex, -1, "the worker must write the new file");

  const readsBeforeWrite = completions
    .slice(0, writeIndex)
    .filter((event) => event.tool === "read_file" && event.isError !== true);
  const readsAfterWrite = completions
    .slice(writeIndex + 1)
    .filter((event) => event.tool === "read_file");

  assert.equal(readsBeforeWrite.length, 30,
    `expected all 30 distinct pre-write reads to execute, saw ${readsBeforeWrite.length}`);
  assert.equal(completions.slice(0, writeIndex).every((event) => event.isError !== true), true,
    "no pre-write read may be refused for a read budget");
  assert.equal(completions[writeIndex]?.isError, false, "the write must succeed");
  assert.equal(readsAfterWrite.length >= 1 && readsAfterWrite.every((event) => event.isError !== true), true,
    "reading stays open after the first write");
  assert.equal(events.some((event) => event.type === "completed"), true,
    "the turn must finish instead of dying on no_progress");
});
