import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeAgentWorker } from "../../src/workers/native-agent-worker.ts";
import { fileTools } from "../../src/workers/native-worker-factory.ts";

type Assignment = Parameters<NativeAgentWorker["execute"]>[0];

async function makeWorkspace(): Promise<string> {
  const base = realpathSync(await mkdtemp(join(tmpdir(), "clone-gate-ws-")));
  await writeFile(join(base, "package.json"), JSON.stringify({ type: "module" }));
  await mkdir(join(base, "test"), { recursive: true });
  await writeFile(
    join(base, "test", "sample.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("sample", () => { assert.equal(1, 1); });',
      "",
    ].join("\n"),
  );
  return base;
}

function toolNamesOf(request: unknown): string[] {
  const names: string[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 5 || value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== null && typeof item === "object") {
          const candidate = item as { name?: unknown; parameters?: unknown; description?: unknown };
          if (typeof candidate.name === "string" && (candidate.parameters !== undefined || candidate.description !== undefined)) {
            names.push(candidate.name);
          }
        }
        walk(item, depth + 1);
      }
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "messages") continue;
      walk(child, depth + 1);
    }
  };
  walk(request, 0);
  return names;
}

function scriptedWorker(
  turns: Array<{ content: string; toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> }>,
  onRequest?: (request: unknown, index: number) => void,
): NativeAgentWorker {
  let turn = 0;
  return new NativeAgentWorker({
    id: "w",
    label: "w",
    tools: fileTools(),
    createClient: () => ({
      complete: async (request: unknown) => {
        onRequest?.(request, turn);
        const reply = turns[Math.min(turn, turns.length - 1)]!;
        turn += 1;
        return {
          content: reply.content,
          toolCalls: reply.toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) })),
        };
      },
    }) as never,
  });
}

function sourceAssignment(wsReal: string): Assignment {
  return {
    run: { id: "run-1", taskId: "task-1", createdAt: "2026-12-24T00:00:00.000Z" },
    task: { id: "task-1", title: "Fix the translation defect", objective: "Fix the translation defect", triggerId: "manual", createdAt: "2026-12-24T00:00:00.000Z" },
    step: {
      id: "local-delivery",
      title: "Deliver locally",
      instructions: "Fix the defect and keep the approved check green.",
      risk: "reversible_write",
      acceptanceCriteria: ["Approved check: test"],
      scopes: [{ domain: "files", resource: wsReal, access: "write" }],
      sourceWorkspace: wsReal,
      requiredCapabilities: [],
      expectedArtifacts: [],
      inputs: [],
    },
    workspacePath: wsReal,
    sourceChecks: {
      names: ["test"],
      run: async () => ({ passed: true, detail: "exited 0", output: "" }),
    },
  } as unknown as Assignment;
}

test("native worker declares retrySafeAfterInterruption", async () => {
  const worker = new NativeAgentWorker({
    id: "w",
    label: "w",
    tools: [],
    createClient: () => ({ complete: async () => ({ content: "ok", toolCalls: [] }) }) as never,
  });
  const capabilities = await worker.capabilities();
  assert.equal(capabilities.retrySafeAfterInterruption, true);
});

test("run_tests on a pre-existing test file runs, while edit_file on it is refused and journalled", async () => {
  const wsReal = await makeWorkspace();
  const worker = scriptedWorker([
    { content: "", toolCalls: [{ id: "c1", name: "run_tests", arguments: { paths: ["test/sample.test.mjs"] } }] },
    { content: "", toolCalls: [{ id: "c2", name: "edit_file", arguments: { path: "test/sample.test.mjs", old_text: "assert.equal(1, 1)", new_text: "assert.equal(1, 2)" } }] },
    { content: "done", toolCalls: [] },
  ]);
  const events: Array<Record<string, unknown>> = [];
  for await (const event of worker.execute(sourceAssignment(wsReal))) {
    events.push(event as unknown as Record<string, unknown>);
  }
  const runTests = events.find((event) => event.type === "tool_completed" && event.tool === "run_tests");
  assert.notEqual(runTests, undefined, "run_tests produced no tool_completed event");
  assert.equal(runTests!.isError, false, "run_tests on a pre-existing test file must not be refused");
  const editFile = events.find((event) => event.type === "tool_completed" && event.tool === "edit_file");
  assert.notEqual(editFile, undefined, "edit_file produced no tool_completed event");
  assert.equal(editFile!.isError, true, "edit_file on a pre-existing test file must be refused");
  const journalled = events
    .filter((event) => event.type === "progress" || event.type === "evidence")
    .map((event) => JSON.stringify(event))
    .join("\n");
  assert.match(journalled, /refus|Approved check|pre-existing/i);
});

test("verify_reproduction is offered when source checks are declared", async () => {
  const wsReal = await makeWorkspace();
  const offered: string[][] = [];
  const worker = scriptedWorker([{ content: "done", toolCalls: [] }], (request, index) => {
    if (index === 0) offered.push(toolNamesOf(request));
  });
  for await (const _event of worker.execute(sourceAssignment(wsReal))) {
    void _event;
  }
  assert.ok(offered.length > 0, "the worker never called the model");
  assert.ok(offered[0]!.includes("verify_reproduction"), `verify_reproduction missing from offered tools: ${offered[0]!.join(", ")}`);
});
