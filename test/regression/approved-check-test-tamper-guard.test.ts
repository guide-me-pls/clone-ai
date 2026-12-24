import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { NativeAgentWorker, type NativeModelClient } from "../../src/workers/native-agent-worker.ts";
import type { AgentModelRequest, AgentModelResponse } from "../../src/agent/loop.ts";
import { fileTools } from "../../src/workers/native-worker-factory.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../../src/core/contracts.ts";

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-tamper-guard-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function fakeClient(responses: AgentModelResponse[], requests: AgentModelRequest[] = []): NativeModelClient {
  let index = 0;
  return {
    async complete(request) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next === undefined) throw new Error("No scripted response.");
      return next;
    },
  };
}

test("an approved check forbids the worker from rewriting the tests that grade it", async (t) => {
  // Set up a workspace with a production file and a test file. 准备一个包含生产文件与测试文件的 workspace。
  const directory = realpathSync(await workspace(t));
  await mkdir(join(directory, "tests"), { recursive: true });
  await mkdir(join(directory, "src"), { recursive: true });
  const testFile = join(directory, "tests", "test_bug.py");
  const sourceFile = join(directory, "src", "service.py");
  await writeFile(testFile, "original test");
  await writeFile(sourceFile, "buggy");

  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    maxRounds: 8,
    createClient: () => fakeClient([
      // The model first tries to weaken the test file. 模型先试图削弱测试文件。
      { content: null, toolCalls: [call("tamper", "edit_file", { path: "tests/test_bug.py", old_text: "original test", new_text: "weakened test" })] },
      // Then it fixes the production code. 然后它修复生产代码。
      { content: null, toolCalls: [call("fix", "edit_file", { path: "src/service.py", old_text: "buggy", new_text: "fixed" })] },
      // It runs the approved check, which must stay allowed. 它运行已批准检查，该检查必须仍被允许。
      { content: null, toolCalls: [call("check", "run_check", { name: "test" })] },
      { content: "Fixed src/service.py and ran the approved check.", toolCalls: [] },
    ], requests),
  });

  const base: ExecutionAssignment = {
    run: { id: "run-1", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t", title: "t", objective: "fix the bug", acceptanceCriteria: ["Approved check: test"], createdAt: "" },
    step: {
      id: "fix-source",
      title: "Fix the source bug",
      instructions: "Fix src/service.py and run Approved check: test.",
      risk: "reversible_write",
      acceptanceCriteria: ["Approved check: test"],
      scopes: [{ domain: "files", resource: directory, access: "write" }],
      sourceWorkspace: directory,
      workerBrief: "Fix the source bug and run the approved check.",
    },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: directory,
    sourceChecks: {
      names: ["test"],
      async run() {
        return { passed: true, detail: "ok" };
      },
    },
  };

  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(base)) events.push(event);

  // The test file on disk must be untouched by the refused edit. 被拒绝的修改不得改变磁盘上的测试文件。
  assert.equal(await readFile(testFile, "utf8"), "original test");
  // The production edit must succeed. 对生产文件的修改必须成功。
  assert.equal(await readFile(sourceFile, "utf8"), "fixed");
});
