import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { buildInstructions, decideTool, effectiveRoundLimit, NativeAgentWorker, type NativeModelClient } from "../src/workers/native-agent-worker.ts";
import type { AgentModelRequest, AgentModelResponse } from "../src/agent/loop.ts";
import { fileTools } from "../src/workers/native-worker-factory.ts";
import type { ExecutionAssignment, ExecutionEvent } from "../src/core/contracts.ts";
import { resolveGrants } from "../src/authority/path-gateway.ts";

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-native-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function assignment(path: string, scopes: ExecutionAssignment["step"]["scopes"] = []): ExecutionAssignment {
  return {
    run: { id: "run-1", taskId: "task-1", status: "running", createdAt: "", updatedAt: "" },
    task: { id: "task-1", triggerId: "t", title: "t", objective: "read a file", acceptanceCriteria: [], createdAt: "" },
    step: { id: "s1", title: "s1", instructions: "Read the note.", risk: "read_only", acceptanceCriteria: ["note read"], scopes },
    executor: { agentId: "native", providerId: "native" },
    workspacePath: path,
  };
}

function fakeClient(
  responses: Array<AgentModelResponse | ((request: AgentModelRequest) => AgentModelResponse)>,
  requests: AgentModelRequest[] = [],
): NativeModelClient {
  let index = 0;
  return {
    async complete(request) {
      requests.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next === undefined) throw new Error("No scripted response.");
      return typeof next === "function" ? next(request) : next;
    },
  };
}

test("the gate refuses writes outside the write roots, network without a scope, and external effects", async (t) => {
  const directory = await workspace(t);
  const grants = { readRoots: [realpathSync(directory)], writeRoots: [realpathSync(directory)], network: false };
  const root = realpathSync(directory);
  assert.deepEqual(decideTool({ risk: "read", grants, workspace: root }), { allowed: true });
  assert.equal(decideTool({ risk: "read", grants, workspace: root, path: join(root, "..", "outside.md") }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants, workspace: root, path: "notes/today.md" }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants, workspace: root, path: "../escape.md" }).allowed, false);
  assert.equal(decideTool({ risk: "network", grants, workspace: directory }).allowed, false);
  assert.equal(decideTool({ risk: "external", grants, workspace: directory }).allowed, false);
  // The worker never offers a tool whose risk the step did not grant, so a
  // network tool is refused at the offering stage; the gate also refuses it.
  // Worker 从不提供步骤未授权风险等级的工具，因此网络工具在提供阶段就被排除；闸门同样会拒绝。
  assert.equal(decideTool({ risk: "network", grants: { ...grants, network: true }, workspace: directory }).allowed, true);
});

test("a scoped compatibility review sees the actual edit and can correct it before finalizing", async (t) => {
  const directory = realpathSync(await workspace(t));
  const target = join(directory, "contract.js");
  await writeFile(target, "export const result = 'original';\n");
  const edit = (id: string, old_text: string, new_text: string) => ({ id, name: "edit_file", arguments: JSON.stringify({ path: "contract.js", old_text, new_text }) });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native", label: "Worker", tools: fileTools(), maxRounds: 6,
    createClient: () => fakeClient([
      { content: null, toolCalls: [], finishReason: "length" },
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /previous response reached the output limit/);
        return { content: null, toolCalls: [edit("first", "'original'", "'intermediate'")] };
      },
      { content: "Draft complete.", toolCalls: [] },
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /Before:\n'original'\nAfter:\n'intermediate'/);
        return { content: null, toolCalls: [edit("correct", "'intermediate'", "'finished'")] };
      },
      { content: "Compatibility checked.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: {
    ...base.step, risk: "reversible_write", sourceWorkspace: directory, reviewSourceChange: true,
    scopes: [{ domain: "files", resource: target, access: "write" }], workerBrief: "Change the result and keep the export name.",
  } })) events.push(event);
  assert.equal(requests.length, 5);
  assert.equal(await readFile(target, "utf8"), "export const result = 'finished';\n");
  const completed = events.find((event) => event.type === "completed");
  assert.equal(completed?.summary, "Compatibility checked.");
});

test("a worker receives workspace rules and root documentation in its system prompt", async (t) => {
  const directory = realpathSync(await workspace(t));
  await writeFile(join(directory, "AGENTS.md"), "KEEP_PUBLIC_API\n");
  await writeFile(join(directory, "README.md"), "OWN_PROPERTIES_ONLY\n");
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    createClient: () => fakeClient([{ content: "Done.", toolCalls: [] }], requests),
  });
  for await (const _event of worker.execute(assignment(directory))) {
    // Consume the execution stream.
    // 消费执行事件流。
  }
  const system = String(requests[0]?.messages.find((message) => message.role === "system")?.content ?? "");
  const user = String(requests[0]?.messages.find((message) => message.role === "user")?.content ?? "");
  assert.match(system, /KEEP_PUBLIC_API/);
  assert.match(system, /OWN_PROPERTIES_ONLY/);
  assert.doesNotMatch(user, /OWN_PROPERTIES_ONLY/, "workspace docs stay in the system context owned by the Worker");
});

test("an order-level write scope narrows the Worker below the step scopes", async (t) => {
  const directory = realpathSync(await workspace(t));
  const a = join(directory, "a.txt");
  const b = join(directory, "b.txt");
  await writeFile(a, "alpha\n");
  await writeFile(b, "beta\n");
  const edit = (id: string, file: string, old_text: string, new_text: string) => ({
    id,
    name: "edit_file",
    arguments: JSON.stringify({ path: file, old_text, new_text }),
  });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [edit("escape", "b.txt", "beta", "hacked")] },
      { content: null, toolCalls: [edit("inside", "a.txt", "alpha", "changed")] },
      { content: "Done.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [
    { domain: "files", resource: a, access: "write" },
    { domain: "files", resource: b, access: "write" },
  ]);
  const workOrder: NonNullable<ExecutionAssignment["workOrder"]> = {
    id: "write-a",
    role: "maker",
    title: "Write A",
    objective: "Change A only.",
    inputs: [{ name: "request", description: "Change A only.", required: true }],
    requiredCapabilities: ["filesystem_read", "filesystem_write"],
    expectedArtifacts: [{ id: "a-artifact", kind: "artifact", description: "A changed.", required: true, locatorRequired: true }],
    acceptanceCriteria: ["A changed."],
    risk: "reversible_write",
    budget: { maxDurationMs: 60_000, maxAttempts: 1 },
    workerBrief: "Edit only a.txt inside your granted write scope.",
    scopes: [{ domain: "files", resource: a, access: "write" }],
  };
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    workOrder,
    step: { ...base.step, risk: "reversible_write", sourceWorkspace: directory, workerBrief: "Change A only." },
  })) events.push(event);
  assert.equal(await readFile(b, "utf8"), "beta\n");
  assert.equal(await readFile(a, "utf8"), "changed\n");
  assert.equal(events.at(-1)?.type, "completed");
  const denied = requests[1]?.messages
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content))
    .join("\n") ?? "";
  assert.match(denied, /outside the step's granted write roots/);
});

test("a named-check source worker leaves room to write and correct an invalid check call", async (t) => {
  const directory = realpathSync(await workspace(t));
  const target = join(directory, "state.js");
  await writeFile(target, "export const ready = false;\n");
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native", label: "Worker", tools: fileTools(), maxRounds: 5,
    createClient: () => fakeClient([
      { content: null, toolCalls: [call("read", "read_file", { path: "state.js" })] },
      (request) => {
        assert.match(String(request.messages.find((message) => String(message.content).includes("Budget notice"))?.content), /4 model round\(s\) remain.*smallest remaining edit/);
        return { content: "I found the file.", toolCalls: [] };
      },
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /No source change has been recorded/);
        return { content: null, toolCalls: [
          call("write", "edit_file", { path: "state.js", old_text: "false", new_text: "true" }),
          call("invalid", "run_check", { name: "test", path: "state.js" }),
        ] };
      },
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /run_check requires only.*"name": "test"/);
        return { content: null, toolCalls: [call("check", "run_check", { name: "test" })] };
      },
      { content: "Changed state.js. The test passed.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [{ domain: "files", resource: target, access: "write" }]);
  const checked: string[] = [];
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: {
    ...base.step, risk: "reversible_write", sourceWorkspace: directory, workerBrief: "Fix the state and run the approved check.",
  }, sourceChecks: {
    names: ["test"],
    async run(name) {
      checked.push(await readFile(target, "utf8"));
      return { passed: true, detail: `${name} exited 0` };
    },
  } })) events.push(event);
  assert.equal(requests.length, 5);
  assert.deepEqual(checked, ["export const ready = true;\n"]);
  assert.equal(events.at(-1)?.type, "completed");
});

test("a round-limited worker without named checks gets a wrap-up notice", async (t) => {
  const directory = realpathSync(await workspace(t));
  const target = join(directory, "state.js");
  await writeFile(target, "export const ready = false;\n");
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    maxRounds: 5,
    createClient: () => fakeClient([
      { content: null, toolCalls: [call("read", "read_file", { path: "state.js" })] },
      (request) => {
        const notice = request.messages.find((message) => String(message.content).includes("Budget notice"));
        assert.match(String(notice?.content), /wrap-up window.*stop exploring.*unverified gaps/);
        return { content: null, toolCalls: [call("edit", "edit_file", { path: "state.js", old_text: "false", new_text: "true" })] };
      },
      { content: "Changed state.js and reported the unverified check.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [{ domain: "files", resource: target, access: "write" }]);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: {
    ...base.step,
    risk: "reversible_write",
    sourceWorkspace: directory,
    workerBrief: "Change the ready flag and report the result.",
  } })) events.push(event);
  assert.equal(requests.length, 3);
  assert.equal(await readFile(target, "utf8"), "export const ready = true;\n");
  assert.equal(events.at(-1)?.type, "completed");
});

test("a successful write runs the workspace's tests without asking the worker to run them again", async (t) => {
  const directory = realpathSync(await workspace(t));
  const target = join(directory, "state.js");
  await writeFile(target, "export const ready = false;\n");
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    maxRounds: 6,
    createClient: () => fakeClient([
      { content: null, toolCalls: [call("edit", "edit_file", { path: "state.js", old_text: "false", new_text: "true" })] },
      { content: "Changed state.js and ran the tests.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [{ domain: "files", resource: target, access: "write" }]);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: {
    ...base.step, risk: "reversible_write", workerBrief: "Change the ready flag and run the tests.",
  } })) events.push(event);
  assert.equal(requests.length, 2, "the Kernel's test run satisfies verification without another model round");
  assert.match(String(requests[1]?.messages.filter((message) => message.role === "tool").at(-1)?.content), /\[run_tests\][\s\S]*exit 0/);
  assert.equal(await readFile(target, "utf8"), "export const ready = true;\n");
  assert.equal(events.at(-1)?.type, "completed");
});

test("a source write worker that explores past halfway is reminded to edit before its budget runs out", async (t) => {
  const directory = realpathSync(await workspace(t));
  const target = join(directory, "state.js");
  await writeFile(target, "export const ready = false;\n");
  for (let index = 1; index <= 8; index += 1) {
    await writeFile(join(directory, `note${index}.js`), `export const note = ${index};\n`);
  }
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const read = (index: number) => ({ content: null, toolCalls: [call(`read${index}`, "read_file", { path: `note${index}.js` })] });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native", label: "Worker", tools: fileTools(), maxRounds: 12,
    createClient: () => fakeClient([
      read(1), read(2), read(3), read(4), read(5),
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /Progress checkpoint: 6 of 12 model rounds.*no file has been written.*edit_file/);
        return read(6);
      },
      read(7), read(8),
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /Progress checkpoint: 4 model round\(s\) remain.*Make the smallest complete edit now/);
        return { content: null, toolCalls: [call("write", "edit_file", { path: "state.js", old_text: "false", new_text: "true" })] };
      },
      { content: "Changed state.js.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [{ domain: "files", resource: target, access: "write" }]);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: {
    ...base.step, risk: "reversible_write", sourceWorkspace: directory, workerBrief: "Change the ready flag and report the result.",
  } })) events.push(event);
  assert.equal(requests.length, 10);
  assert.equal(await readFile(target, "utf8"), "export const ready = true;\n");
  assert.equal(events.at(-1)?.type, "completed");
});

test("a source worker whose named check already passed is not failed for repeating the check", async (t) => {
  const directory = realpathSync(await workspace(t));
  const target = join(directory, "state.js");
  await writeFile(target, "export const ready = false;\n");
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const responses: AgentModelResponse[] = [
    { content: null, toolCalls: [call("read", "read_file", { path: "state.js" })] },
    { content: null, toolCalls: [call("write", "edit_file", { path: "state.js", old_text: "false", new_text: "true" })] },
    ...Array.from({ length: 5 }, (_value, index) => ({ content: null, toolCalls: [call(`check${index}`, "run_check", { name: "test" })] })),
  ];
  const worker = new NativeAgentWorker({
    id: "native", label: "Worker", tools: fileTools(), maxRounds: 12,
    createClient: () => fakeClient(responses),
  });
  const base = assignment(directory, [{ domain: "files", resource: target, access: "write" }]);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: {
    ...base.step, risk: "reversible_write", sourceWorkspace: directory, workerBrief: "Fix the state and run the approved check.",
  }, sourceChecks: {
    names: ["test"],
    async run(name) { return { passed: true, detail: `${name} exited 0` }; },
  } })) events.push(event);
  assert.equal(events.at(-1)?.type, "completed");
  assert.match(String((events.at(-1) as { summary?: string }).summary), /changed source and passed/);
});

test("a refused call returns a tool error to the model instead of killing the run", async (t) => {
  const directory = await workspace(t);
  await writeFile(join(directory, "note.md"), "remember the blue template", "utf8");
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Native",
    createClient: () => fakeClient([
      {
        content: null,
        toolCalls: [
          { id: "r", name: "read_file", arguments: JSON.stringify({ path: "note.md" }) },
          { id: "w", name: "write_file", arguments: JSON.stringify({ path: "../escape.md" }) },
          { id: "f", name: "fetch_url", arguments: JSON.stringify({ url: "https://example.com" }) },
        ],
      },
      { content: "read the note", toolCalls: [] },
    ], requests),
    tools: [
      { name: "read_file", description: "read", risk: "read", pathOf: (input) => String(input.path), run: async (c) => ({ output: await readFile(join(directory, String(c.input.path)), "utf8") }) },
      { name: "write_file", description: "write", risk: "write", pathOf: (input) => String(input.path), run: async () => ({ output: "written" }) },
      // Offered but not granted: the worker filters it out before the model sees it.
      // 提供但未授权：Worker 在模型看到它之前就把它过滤掉。
      { name: "fetch_url", description: "fetch", risk: "network", run: async () => ({ output: "fetched" }) },
    ],
  });

  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: { ...base.step, risk: "reversible_write" } })) events.push(event);
  const toolMessages = requests[1]!.messages.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 3);
  assert.match(String(toolMessages[0]!.content), /blue template/);
  // The write is refused because its path escapes; the network tool is not offered.
  // 写入因路径逃逸被拒；网络工具根本不会被提供。
  assert.match(String(toolMessages[1]!.content), /outside the step's granted write roots/);
  assert.match(String(toolMessages[2]!.content), /No tool named fetch_url/);
  assert.equal(events.at(-1)?.type, "completed");
});

test("a read-only step's instructions say what was refused", async (t) => {
  const directory = await workspace(t);
  const grants = resolveGrants([{ domain: "files", resource: "/", access: "read" }] as never, { workspace: directory, home: "/home/owner" });
  const text = buildInstructions(assignment(directory), grants.dropped.map((item) => `${item.scope.domain}:${item.scope.resource} (${item.reason})`));
  assert.match(text, /Read the note/);
  assert.match(text, /Acceptance criteria/);
  assert.match(text, /too broad/);
  // The worker must know where it is, and must not answer about a project it
  // cannot see by reviewing whatever this workspace contains.
  // Worker 必须知道自己在哪里，也不能用这个工作区里的内容冒充它看不到的项目。
  assert.ok(text.includes(`Your workspace is ${directory}.`), "the workspace path must reach the worker");
  assert.match(text, /do not review this workspace in its place/);
});

test("a realpath-mismatched workspace still admits paths inside it, and refuses escapes", async (t) => {
  // The workspace root itself may be behind a symlink that the grants already
  // canonicalised (/tmp -> /private/tmp on macOS). Resolving the target but not
  // the workspace used to refuse every file inside it.
  // 工作区根可能位于授权已规范化的符号链接之后（macOS 上 /tmp -> /private/tmp）。
  // 只规范化目标而不规范化工作区，会把其中每个文件都拒掉。
  const directory = await workspace(t);
  const root = realpathSync(directory);
  const grants = { readRoots: [root], writeRoots: [root], network: false };
  // The workspace is named through its uncanonicalised path here.
  // 这里用未规范化的路径指代工作区。
  assert.equal(decideTool({ risk: "write", grants, workspace: directory, path: "out/hello.txt" }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants, workspace: directory, path: "../escape.md" }).allowed, false);
});

test("exact usage from the model client reaches the completed event", async (t) => {
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "agent-1",
    label: "A",
    providerId: "native",
    workCapabilities: ["drafting", "external_action"],
    tools: [],
    createClient: () => fakeClient([
      { content: "done", toolCalls: [], firstTokenMs: 87, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    ]),
  });
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);
  const completed = events.find((event) => event.type === "completed");
  assert.ok(completed !== undefined && completed.type === "completed");
  const usage = completed.usage;
  assert.ok(usage !== undefined);
  assert.equal(usage.inputTokens, 10);
  assert.equal(usage.outputTokens, 5);
  assert.equal(usage.totalTokens, 15);
  assert.equal(usage.modelCalls, 1);
  assert.equal(usage.firstTokenMs, 87);
  assert.equal(typeof usage.durationMs, "number");

  const capabilities = await worker.capabilities();
  assert.equal(worker.id, "agent-1");
  assert.equal(worker.providerId, "native");
  assert.deepEqual(capabilities.work, ["drafting"]);
});

test("successful writes become artifact evidence the verifier can check", async (t) => {
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "w", name: "write_file", arguments: JSON.stringify({ path: "out/note.md", content: "hi" }) }] },
      { content: "wrote it", toolCalls: [] },
    ]),
  });
  const base = assignment(directory, [{ domain: "files", resource: directory, access: "write" }]);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: { ...base.step, risk: "reversible_write" } })) events.push(event);
  const evidence = events.filter((event) => event.type === "evidence");
  assert.ok(evidence.some((event) => event.type === "evidence" && event.evidence.kind === "artifact" && event.evidence.locator === "out/note.md"));
  assert.equal(await readFile(join(directory, "out/note.md"), "utf8"), "hi");
});

test("a write worker that stops before editing is asked once to produce its artifact", async (t) => {
  const directory = await workspace(t);
  const target = join(directory, "state.js");
  await writeFile(target, "export const ready = false;\n");
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "r", name: "read_file", arguments: JSON.stringify({ path: "state.js" }) }] },
      { content: "I read the file and have a plan.", toolCalls: [] },
      (request) => {
        assert.match(String(request.messages.at(-1)?.content), /No file has been written yet/);
        assert.match(String(request.messages.at(-1)?.content), /state\.js is updated/);
        return { content: null, toolCalls: [{ id: "e", name: "edit_file", arguments: JSON.stringify({ path: "state.js", old_text: "false", new_text: "true" }) }] };
      },
      { content: "Updated state.js.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [{ domain: "files", resource: directory, access: "write" }]);
  const workOrder: NonNullable<ExecutionAssignment["workOrder"]> = {
    id: "update-state",
    role: "maker",
    title: "Update state",
    objective: "Update state.js.",
    inputs: [],
    requiredCapabilities: ["filesystem_read", "filesystem_write"],
    expectedArtifacts: [{ id: "state", kind: "artifact", description: "state.js is updated", required: true, locatorRequired: true }],
    acceptanceCriteria: ["state.js is updated."],
    risk: "reversible_write",
    budget: { maxDurationMs: 60_000, maxAttempts: 1 },
    workerBrief: "Change state.js from false to true.",
  };
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    workOrder,
    step: { ...base.step, risk: "reversible_write", workerBrief: "Change state.js from false to true." },
  })) events.push(event);
  assert.equal(requests.length, 4);
  assert.equal(await readFile(target, "utf8"), "export const ready = true;\n");
  assert.equal(events.at(-1)?.type, "completed");
  assert.equal(events.filter((event) => event.type === "evidence" && event.evidence.kind === "artifact").length, 1);
});

test("a missing declared required input fails instead of allowing invention", async (t) => {
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      {
        content: null,
        toolCalls: [
          { id: "r", name: "read_file", arguments: JSON.stringify({ path: "docs/absent.md" }) },
          { id: "w", name: "write_file", arguments: JSON.stringify({ path: "out/summary.md", content: "invented" }) },
        ],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
      { content: "done", toolCalls: [] },
    ]),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    // The path is required because the work order declares it, not because it
    // appears in the prose. A path only in the instructions no longer fails.
    // 该路径必需，是因为工作单声明了它，而不是因为它出现在文字里。只出现在指令中的路径
    // 不再导致失败。
    workOrder: {
      id: "wo-1",
      role: "maker",
      title: "Read the note",
      objective: "Read docs/absent.md and write out/summary.md.",
      inputs: [{ name: "docs/absent.md", description: "The note", required: true }],
      requiredCapabilities: ["filesystem_read", "filesystem_write"],
      expectedArtifacts: [],
      acceptanceCriteria: [],
      risk: "reversible_write",
      budget: { maxDurationMs: 10_000, maxAttempts: 1 },
    },
    step: { ...base.step, instructions: "Read docs/absent.md and write out/summary.md." },
  })) events.push(event);
  const failed = events.find((event) => event.type === "failed");
  assert.ok(failed !== undefined && failed.type === "failed");
  assert.equal(failed.report?.category, "no_artifact");
  assert.equal(failed.report?.signature, "native-missing-input");
  assert.equal(failed.usage?.totalTokens, 15);
  assert.equal(events.some((event) => event.type === "completed"), false);
});

test("a failed read the instructions do not name is returned to the model, not fatal", async (t) => {
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "r", name: "read_file", arguments: JSON.stringify({ path: "wrong/guess.md" }) }] },
      { content: "recovered", toolCalls: [] },
    ]),
  });
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);
  assert.equal(events.some((event) => event.type === "completed"), true);
});

test("a budget-exhausted worker reports a comparable budget category", async (t) => {
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "r", name: "read_file", arguments: JSON.stringify({ path: "a.md" }) }] },
    ]),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    workOrder: {
      id: "w",
      role: "custom",
      title: "t",
      objective: "read",
      inputs: [],
      requiredCapabilities: [],
      expectedArtifacts: [],
      acceptanceCriteria: [],
      risk: "read_only",
      budget: { maxDurationMs: 10_000, maxAttempts: 1, maxToolCalls: 1 },
    },
  })) events.push(event);
  const failed = events.find((event) => event.type === "failed");
  assert.ok(failed?.type === "failed");
  assert.equal(failed.report?.category, "budget_exceeded");
  assert.equal(failed.report?.signature, "budget-tool-calls");
});

test("a model-call budget is reported when the loop cannot finish in time", async (t) => {
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: [],
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "a", name: "missing", arguments: "{}" }] },
      { content: null, toolCalls: [{ id: "b", name: "missing", arguments: "{}" }] },
    ]),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    workOrder: {
      id: "w",
      role: "custom",
      title: "t",
      objective: "loop",
      inputs: [],
      requiredCapabilities: [],
      expectedArtifacts: [],
      acceptanceCriteria: [],
      risk: "read_only",
      budget: { maxDurationMs: 10_000, maxAttempts: 1, maxModelCalls: 1 },
    },
  })) events.push(event);
  const failed = events.find((event) => event.type === "failed");
  assert.ok(failed?.type === "failed");
  assert.equal(failed.report?.category, "budget_exceeded");
  assert.equal(failed.report?.signature, "budget-model-calls");
});

test("a worker that repeats the same call reports no_progress instead of completed", async (t) => {
  // The 2026-11-19 loop stopped the Main Agent at five identical calls; the
  // worker maps the same terminal reason to a failed event with its own
  // category and signature. Without this case a regression could publish the
  // repetition as a completed step again.
  // 2026-11-19 的循环在五次相同调用时停下主 Agent；Worker 把同一个终止原因映射成带自己的
  // category 与 signature 的 failed 事件。没有这条用例，回退可能再次把重复发布成完成的步骤。
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient(Array.from({ length: 5 }, (_, index) => ({
      content: null,
      toolCalls: [{ id: `r${index}`, name: "read_file", arguments: JSON.stringify({ path: "a.md" }) }],
    }))),
  });
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);
  const failed = events.find((event) => event.type === "failed");
  assert.ok(failed?.type === "failed");
  assert.equal(failed.report?.category, "no_progress");
  assert.equal(failed.report?.signature, "native-worker-no-progress");
  assert.match(failed.message, /making no progress/);
  assert.equal(events.some((event) => event.type === "completed"), false);
});

test("a step's later requests carry no more tool-result text than the transcript budget", async (t) => {
  // In the Workspace-Bench pilot one worker step grew from 2,061 to 83,612
  // tokens over 31 calls, because every window it read stayed in the
  // transcript. Twelve windows of one file stand in for that step; without
  // the budget the twelfth request carries all twelve again.
  // Workspace-Bench 试点中一个 Worker 步骤在 31 次调用里从 2,061 增长到 83,612 token，因为它
  // 读过的每个窗口都留在对话记录里。这里用同一个文件的十二个窗口代表那个步骤；没有这项预算时，
  // 第十二次请求会再次携带全部十二个窗口。
  const directory = await workspace(t);
  await writeFile(join(directory, "big.txt"), Array.from({ length: 2_400 }, (_value, index) => `${String(index).padStart(5, "0")} ${"x".repeat(95)}\n`).join(""), "utf8");
  const sent: number[] = [];
  const resultChars = (messages: AgentModelRequest["messages"]): number => messages
    .filter((message) => message.role === "tool")
    .reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0);
  const responses: Array<AgentModelResponse | ((request: AgentModelRequest) => AgentModelResponse)> = Array.from({ length: 12 }, (_value, index) => (request: AgentModelRequest) => {
    // The model receives the live transcript, so each request is measured as it is made.
    // 模型收到的是活的对话记录，所以每次请求在发出时测量。
    sent.push(resultChars(request.messages));
    return { content: null, toolCalls: [{ id: `w${index}`, name: "read_file", arguments: JSON.stringify({ path: "big.txt", offset: 1 + index * 200, limit: 200 }) }] };
  });
  responses.push((request: AgentModelRequest) => {
    sent.push(resultChars(request.messages));
    return { content: "Read every window.", toolCalls: [] };
  });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({ id: "n", label: "N", tools: fileTools(), createClient: () => fakeClient(responses, requests) });
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);
  assert.equal(events.some((event) => event.type === "completed"), true, "the step still completes");

  // Each window is cut to 8,000 characters as it is read. The first seven
  // requests grow as before; the rest carry at most the worker's budget of
  // 48,000 characters, where twelve such windows make 95,976.
  // 每个窗口在读到时就被裁到 8,000 个字符。前七次请求照常增长；其余请求携带的不超过 Worker 的
  // 48,000 字符预算，而十二个这样的窗口共有 95,976 个字符。
  assert.deepEqual(sent, [0, 7_998, 15_996, 23_994, 31_992, 39_990, 47_988, 47_998, 47_998, 47_998, 47_998, 47_998, 47_998]);
  // The oldest window keeps its header and its last line, so the model still
  // knows which window it may read again. Its marker counts from what the
  // tool returned, 20,459 characters, and not only from the cut the
  // transcript budget made.
  // 最旧的窗口保留它的头部与最后一行，模型仍知道可以重新读哪个窗口。它的标记从工具返回的
  // 20,459 个字符算起，而不只算对话记录预算裁掉的部分。
  const oldest = requests.at(-1)!.messages.find((message) => message.role === "tool")!;
  assert.match(
    String(oldest.content),
    /^\(2401 lines total; showing 1-200; continue with offset=201\)\n[^\n]{40}\n\.\.\. \[20259 characters truncated\] \.\.\.\n[^\n]{100}$/,
  );
});

test("a source worker keeps a larger read window and transcript for a real repository", async (t) => {
  const directory = realpathSync(await workspace(t));
  await writeFile(
    join(directory, "big.txt"),
    Array.from({ length: 1_200 }, (_value, index) => `${String(index).padStart(5, "0")} ${"x".repeat(95)}\n`).join(""),
    "utf8",
  );
  const sent: number[] = [];
  const resultChars = (messages: AgentModelRequest["messages"]): number => messages
    .filter((message) => message.role === "tool")
    .reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length : 0), 0);
  const responses: Array<AgentModelResponse | ((request: AgentModelRequest) => AgentModelResponse)> = Array.from(
    { length: 6 },
    (_value, index) => (request: AgentModelRequest) => {
      sent.push(resultChars(request.messages));
      return { content: null, toolCalls: [{ id: `w${index}`, name: "read_file", arguments: JSON.stringify({ path: "big.txt", offset: 1 + index * 100, limit: 100 }) }] };
    },
  );
  responses.push({ content: "Read the relevant windows.", toolCalls: [] });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({ id: "n", label: "N", tools: fileTools(), createClient: () => fakeClient(responses, requests) });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: { ...base.step, sourceWorkspace: directory } })) events.push(event);
  assert.equal(events.some((event) => event.type === "completed"), true);
  assert.ok(sent[1]! > 9_000, `a source read should keep a 10KB window, got ${sent[1]}`);
  assert.ok(sent.at(-1)! > 48_000, `a source transcript should keep more than the generic 48KB budget, got ${sent.at(-1)}`);
  const firstTool = requests.at(-1)!.messages.find((message) => message.role === "tool");
  assert.doesNotMatch(String(firstTool?.content), /output limit reached/);
});

test("the worker has no round cap unless the plan or owner sets one", () => {
  // Without a plan budget or owner setting there is no cap: the model decides.
  // 没有计划预算或所有者设置时没有上限：由模型决定。
  assert.equal(effectiveRoundLimit(undefined, undefined), undefined);
  assert.equal(effectiveRoundLimit(7, undefined), 7);
  assert.equal(effectiveRoundLimit(undefined, 9), 9);
});

test("built-in search tools locate anchors inside the workspace", async (t) => {
  const directory = realpathSync(await workspace(t));
  await mkdir(join(directory, "src"), { recursive: true });
  await writeFile(join(directory, "src", "rules.py"), "def target_anchor():\n    return 1\n");
  const tools = fileTools();
  const search = tools.find((tool) => tool.name === "search_text");
  const find = tools.find((tool) => tool.name === "find_files");
  assert.ok(search);
  assert.ok(find);
  const found = await search.run({ name: "search_text", input: { query: "target_anchor", path: "." } }, { workspace: directory });
  assert.match(found.output, /src\/rules\.py:1: def target_anchor/);
  const files = await find.run({ name: "find_files", input: { pattern: "*.py", path: "." } }, { workspace: directory });
  assert.match(files.output, /src\/rules\.py/);
});

test("one file read returns several exact ranges without crossing the source workspace", async (t) => {
  const directory = realpathSync(await workspace(t));
  const outside = realpathSync(await workspace(t));
  const filename = "source.py";
  await writeFile(join(directory, filename), "one\n  two\n    three\nfour\nfive\nsix\nseven\n  eight\nnine\nten\n");
  await writeFile(join(outside, filename), "OUTSIDE_SENTINEL\n");
  const ranges = [{ start: 8, end: 9 }, { start: 3, end: 4 }, { start: 2, end: 3 }];
  const call = (id: string, path: string) => ({ id, name: "read_file", arguments: JSON.stringify({ path, ranges }) });
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({ id: "native", label: "Worker", tools: fileTools(), createClient: () => fakeClient([
    { content: null, toolCalls: [call("inside", filename), call("outside", join(outside, filename))] },
    { content: "Read the requested ranges.", toolCalls: [] },
  ], requests) });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: { ...base.step, sourceWorkspace: directory } })) events.push(event);
  assert.equal(events.at(-1)?.type, "completed");
  const results = requests[1]!.messages.filter((message) => message.role === "tool");
  assert.equal(results[0]?.content, "(11 lines total)\n(lines 2-4)\n  two\n    three\nfour\n(lines 8-9)\n  eight\nnine");
  assert.match(String(results[1]?.content), /outside the selected/);
  assert.doesNotMatch(String(results[1]?.content), /OUTSIDE_SENTINEL/);

  const read = fileTools().find(({ name }) => name === "read_file")!;
  const invalid = await read.run({ name: "read_file", input: { path: filename, offset: 2, ranges } }, { workspace: directory });
  assert.equal(invalid.isError, true);
  const description = "X".repeat(1_000);
  await writeFile(join(directory, filename), Array.from({ length: 20 }, (_, i) => `${i + 1} ${description}`).join("\n"));
  const bounded = await read.run({ name: "read_file", input: { path: filename, ranges: [{ start: 2, end: 6 }, { start: 9, end: 11 }] } }, { workspace: directory, maxTextChars: 2_600 });
  assert.ok(bounded.output.length <= 2_600);
  assert.match(bounded.output, /\(lines 2-3\)/);
  assert.match(bounded.output, /first unread line 4/);
});

test("a round limit set by the owner is still reported as a failure", async (t) => {
  const directory = await workspace(t);
  // No work order, hence no plan budget: the limit is the owner's setting.
  // 没有 WorkOrder，因此没有计划预算：上限来自所有者的设置。
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    maxRounds: 1,
    tools: [],
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "a", name: "missing", arguments: "{}" }] },
      { content: null, toolCalls: [{ id: "b", name: "missing", arguments: "{}" }] },
    ]),
  });
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute(assignment(directory))) events.push(event);
  const failed = events.find((event) => event.type === "failed");
  assert.ok(failed?.type === "failed", "a round limit must not be reported as completed");
  assert.equal(failed.report?.category, "budget_exceeded");
  assert.equal(events.some((event) => event.type === "completed"), false);
});

test("cancel stops a running worker instead of letting it finish its timeout", async (t) => {
  const directory = await workspace(t);
  let reachedModel = false;
  let sawAbort = false;
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: [],
    timeoutMs: 30_000,
    createClient: () => ({
      async complete(input) {
        reachedModel = true;
        await new Promise<void>((_resolve, reject) => {
          input.signal.addEventListener("abort", () => { sawAbort = true; reject(new Error("aborted")); }, { once: true });
        });
        return { content: "never", toolCalls: [] };
      },
    }),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  const run = (async () => {
    for await (const event of worker.execute({ ...base, step: { ...base.step, risk: "reversible_write" } })) events.push(event);
  })();
  while (!reachedModel) await new Promise((resolve) => setTimeout(resolve, 5));
  const sessionId = events.find((event) => event.type === "session_started");
  assert.ok(sessionId?.type === "session_started");
  await worker.cancel(sessionId.sessionId);
  await run;
  assert.equal(sawAbort, true, "the model call must be aborted");
  const failed = events.find((event) => event.type === "failed");
  assert.ok(failed?.type === "failed", "a cancelled execution ends as failed/aborted, not completed");
});

test("the worker reports every model call and tool call to the Kernel", async (t) => {
  // The Kernel's budgets count `model_call`, `tool_started` and `tool_completed`;
  // the worker used to yield only the outcome, so both budgets were inert and an
  // audit showed no tool activity at all.
  // Kernel 的预算统计 `model_call`、`tool_started` 与 `tool_completed`；Worker 过去只 yield
  // 结果，两个预算因此空转，审计里也看不到任何工具活动。
  const directory = await workspace(t);
  await writeFile(join(directory, "note.md"), "hi", "utf8");
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "r1", name: "read_file", arguments: JSON.stringify({ path: "note.md" }) }] },
      { content: "done", toolCalls: [] },
    ]),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({ ...base, step: { ...base.step, risk: "reversible_write" } })) events.push(event);
  const types = events.map((event) => event.type);
  assert.equal(types.filter((type) => type === "model_call").length, 2, "one event per model round trip");
  const started = events.find((event) => event.type === "tool_started");
  assert.ok(started?.type === "tool_started");
  assert.equal(started.tool, "read_file");
  const completed = events.find((event) => event.type === "tool_completed");
  assert.ok(completed?.type === "tool_completed");
  assert.equal(completed.isError, false);
  assert.equal(typeof completed.durationMs, "number");
});

test("a failed read of a file the plan never named is not a missing required input", async (t) => {
  // `requiredText.includes(failedPath)` matched a path that merely occurred
  // inside a longer string, so a failed read of src/style.css aborted a step
  // that had already produced its artifact. Only whole, named paths count.
  // `requiredText.includes(failedPath)` 会命中只是嵌在更长字符串里的路径，于是一次
  // src/style.css 的失败读取中止了已经产出工件的步骤。只有完整点名的路径才算。
  const directory = await workspace(t);
  const worker = new NativeAgentWorker({
    id: "n",
    label: "N",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "r", name: "read_file", arguments: JSON.stringify({ path: "src/style.css" }) }] },
      { content: "recovered", toolCalls: [] },
    ]),
  });
  const base = assignment(directory);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    step: {
      ...base.step,
      instructions: "Follow AGENTS.md and the project rules, then write the scene.",
    },
  })) events.push(event);
  assert.equal(events.some((event) => event.type === "completed"), true);
  assert.equal(events.some((event) => event.type === "failed"), false);
});

test("a source-workspace worker is offered run_tests", async (t) => {
  const directory = realpathSync(await workspace(t));
  await writeFile(join(directory, "state.js"), "export const ready = false;\n");
  const requests: AgentModelRequest[] = [];
  const worker = new NativeAgentWorker({
    id: "native",
    label: "Worker",
    tools: fileTools(),
    createClient: () => fakeClient([
      { content: null, toolCalls: [{ id: "run", name: "run_tests", arguments: "{}" }] },
      { content: "Ran the tests.", toolCalls: [] },
    ], requests),
  });
  const base = assignment(directory, [{ domain: "files", resource: directory, access: "write" }]);
  const events: ExecutionEvent[] = [];
  for await (const event of worker.execute({
    ...base,
    step: { ...base.step, risk: "reversible_write", sourceWorkspace: directory, workerBrief: "Run the workspace's tests." },
  })) events.push(event);
  const offered = (requests[0]?.tools ?? []).map((tool) => tool.name);
  assert.ok(offered.includes("run_tests"), `run_tests must be offered in a source workspace, got [${offered.join(", ")}]`);
});
