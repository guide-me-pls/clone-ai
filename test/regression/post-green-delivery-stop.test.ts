import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { NativeAgentWorker } from "../../src/workers/native-agent-worker.ts";
import { fileTools } from "../../src/workers/native-worker-factory.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";

test("a worker that verified green delivers even when the model keeps tinkering", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clone-ai-post-green-")));
  const data = mkdtempSync(join(tmpdir(), "clone-ai-post-green-data-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  });
  writeFileSync(join(root, "service.mjs"), "export const v = () => {\n  return 1;\n};\n");
  mkdirSync(join(root, "tests"), { recursive: true });
  for (let index = 1; index <= 6; index += 1) writeFileSync(join(root, `note${index}.txt`), `note ${index}\n`);

  const repro = "import test from 'node:test';\n"
    + "import assert from 'node:assert/strict';\n"
    + "import { v } from '../service.mjs';\n"
    + "test('v', () => assert.equal(v(), 2));\n";
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  let turn = 0;
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    maxRounds: 8,
    dataDirectory: data,
    createClient: () => ({
      async complete() {
        turn += 1;
        if (turn === 1) return { content: null, toolCalls: [call("new-test", "write_file", { path: "tests/repro.test.mjs", content: repro })] };
        if (turn === 2) return { content: null, toolCalls: [call("fix", "edit_file", { path: "service.mjs", old_text: "return 1;", new_text: "return 2;" })] };
        if (turn === 3) return { content: null, toolCalls: [call("verify", "verify_reproduction", {})] };
        return { content: null, toolCalls: [call(`look-${turn}`, "read_file", { path: `note${turn - 3}.txt` })] };
      },
    }),
  });
  const base: ExecutionAssignment = {
    run: { id: "run-1", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t", title: "t", objective: "fix service", acceptanceCriteria: [], createdAt: "" },
    step: {
      id: "s1", title: "s1", instructions: "Fix the value.", risk: "reversible_write", acceptanceCriteria: ["Approved check: test"],
      scopes: [
        { domain: "files", resource: root, access: "write" },
        { domain: "files", resource: join(root, "service.mjs"), access: "write" },
        { domain: "files", resource: join(root, "tests"), access: "write" },
      ],
    },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: root,
  };
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    step: { ...base.step, sourceWorkspace: root, workerBrief: "Fix the value and verify it." },
    sourceChecks: {
      names: ["test"],
      async run(name) { return { passed: true, detail: `${name} exited 0` }; },
    },
  })) events.push(event);

  const summary = JSON.stringify(events.at(-1));
  assert.equal(events.some((event) => event.type === "failed"), false, `worker failed after verified green: ${summary}`);
  assert.equal(events.some((event) => event.type === "completed"), true, `worker did not deliver after verified green: ${summary}`);
});
