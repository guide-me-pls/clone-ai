import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runMainAgentQuery } from "../src/application/run-main-query.ts";
import { readInvocations } from "../src/audit/invocation-ledger.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { PROJECT_INSTRUCTIONS_END, type WorkPlan } from "../src/core/contracts.ts";
import { extractFileExpectations } from "../src/core/verification.ts";
import { CloneConfigStore } from "../src/config/clone-config.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { agentExecSandboxPath, agentExecSandboxProfile, agentExecServer } from "../src/integrations/agent-exec-mcp.ts";
import { OwnerQuestionBroker } from "../src/main-agent/owner-questions.ts";
import { isSourceEditRequest, limitedSourcePaths } from "../src/planning/source-edit-request.ts";
import { NativeAgentWorker } from "../src/workers/native-agent-worker.ts";
import { fileTools } from "../src/workers/native-worker-factory.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

interface ModelRequest {
  model?: string;
  messages: Array<{ role: string; content: unknown }>;
  /** Chat-completions form: the name sits under `function`. chat-completions 的形式：名字在 `function` 下面。 */
  tools?: Array<{ name?: string; function?: { name?: string } }>;
}

/** The content of a turn's own user message, the last one in the request. 回合自己的用户消息（请求里最后一条）的内容。 */
function userContent(request: ModelRequest): unknown {
  return request.messages.at(-1)?.content;
}

function toolNames(request: ModelRequest): string[] {
  return (request.tools ?? []).flatMap((tool) => {
    const name = tool.function?.name ?? tool.name;
    return name === undefined ? [] : [name];
  });
}

/**
 * A companion turn against an in-process model endpoint. The server listens on
 * port 0, keeps every request body, and answers each request with the plan's
 * next outcome: `reply` streams a visible answer, `reject` answers 400 the way
 * a gateway refuses a model, and `hold` leaves the request open until the
 * harness is told to let it go.
 * 面向进程内模型端点的一次 companion 回合。服务器监听 0 端口，保留每个请求体，并按计划里的
 * 下一个结果应答：`reply` 流式返回可见的回答，`reject` 像网关拒绝模型那样返回 400，
 * `hold` 则让请求一直开着，直到通知实验室工具放行。
 */
async function turnHarness(t: TestContext, plan: Array<"reply" | "reject" | "hold"> = []) {
  const requests: ModelRequest[] = [];
  const queue = [...plan];
  const held: Array<() => void> = [];
  // Model requests whose connection is still open.
  // 连接仍然开着的模型请求。
  let open = 0;
  let noteArrival = (): void => undefined;
  const arrived = new Promise<void>((resolve) => { noteArrival = resolve; });
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    let raw = "";
    open += 1;
    // `close` fires when the connection goes away or the answer was sent.
    // 连接消失或应答发出时触发 `close`。
    request.on("close", () => { open -= 1; });
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(raw) as ModelRequest);
      noteArrival();
      const outcome = queue.shift();
      if (outcome === "hold") {
        // Only the answer is held; the connection stays open.
        // 只扣住应答，连接保持打开。
        held.push(() => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "late" } }] })}\n\ndata: [DONE]\n\n`);
        });
        return;
      }
      if (outcome === "reject") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "model `test-model` is not served by this gateway", type: "invalid_request_error" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "收到" } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake model did not bind a port.");
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-main-query-"));
  // The endpoint comes from the environment, never from the owner's settings,
  // and the caller detected from the environment is fixed so an explicit one
  // can be told apart from it.
  // 端点来自环境变量，绝不来自所有者的设置；从环境检测出的调用者也固定下来，使显式给出的
  // 调用者能与它区分开。
  pinEnv(t, {
    CLONE_AI_NATIVE_MODEL: "test-model",
    CLONE_AI_NATIVE_BASE_URL: `http://127.0.0.1:${address.port}`,
    CLONE_AI_NATIVE_API_KEY: undefined,
    CLONE_AI_CALLER: "detected-caller",
  });
  t.after(async () => {
    for (const letGo of held.splice(0)) letGo();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    requests,
    dataDirectory,
    arrived,
    openRequests: (): number => open,
    letGo: (): void => { held.splice(0).forEach((letGo) => letGo()); },
  };
}

test("a turn carries its text, images and documents to the model and closes its ledger record", async (t) => {
  const { requests, dataDirectory } = await turnHarness(t, ["reply"]);

  const result = await runMainAgentQuery(dataDirectory, "看看这张图", {
    surface: "desktop",
    caller: { kind: "companion", label: "desktop app" },
    workspacePath: dataDirectory,
    images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    documents: [{ type: "document", name: "notes.md", mimeType: "text/markdown", text: "# Notes" }],
    model: "picked-model",
    effort: "low",
    turnId: "turn-42",
  });

  assert.equal(result.error, undefined);
  assert.equal(result.reply, "收到");
  assert.equal(requests.length, 1);
  // The model the owner picked in the composer is the model that is asked.
  // 所有者在输入框里选的模型就是被请求的模型。
  assert.equal(requests[0]?.model, "picked-model");
  const parts = userContent(requests[0]!) as Array<Record<string, unknown>>;
  assert.deepEqual(parts.map((part) => part.type), ["text", "image_url"]);
  const text = String(parts[0]?.text);
  assert.match(text, /^看看这张图\n/, "the typed text reaches the model, ahead of the documents");
  assert.match(text, /<document name="notes\.md" media-type="text\/markdown">/, "the document reaches the model as a data block");
  assert.deepEqual(parts[1]?.image_url, { url: "data:image/png;base64,AAAA" }, "the image reaches the model as an image part");

  const records = await readInvocations({ dataDirectory });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, "completed");
  // The ledger keeps the typed text and a manifest of the documents, never
  // their bodies, and names who asked.
  // 台账保留输入的正文与随行文档的清单，绝不记正文，并写明是谁在提问。
  assert.equal(records[0]?.prompt, "看看这张图\n\n[attached documents: notes.md (7 characters)]");
  assert.equal(records[0]?.caller.kind, "companion", "an explicit caller wins over the one detected from the environment");
  assert.equal(records[0]?.caller.label, "desktop app");
  assert.equal(records[0]?.surface, "desktop");
  assert.equal(records[0]?.modelId, "picked-model");
  assert.equal(records[0]?.effort, "low");
  // The desktop turn's id is what links this ledger row to the turn the owner
  // sees in the conversation.
  // 桌面回合的 id 把这条台账行与所有者在对话里看到的那个回合对应起来。
  assert.equal(records[0]?.turnId, "turn-42");
  assert.equal(records[0]?.reply, "收到");
});

test("a durable owner statement becomes an atomic conversation mining request", async (t) => {
  const { dataDirectory } = await turnHarness(t, ["reply"]);
  const result = await runMainAgentQuery(dataDirectory, "我以后周五不加班", {
    surface: "desktop",
    workspacePath: dataDirectory,
  });
  assert.equal(result.error, undefined);

  const journal = createJournalStore(dataDirectory);
  t.after(() => (journal as { close?: () => void }).close?.());
  const events = await journal.list();
  const request = events.find((event) => event.type === "memory.conversation.requested");
  assert.ok(request !== undefined);
  const evidence = events.filter((event) => event.type === "evidence.recorded" && event.runId === request.runId);
  assert.equal(evidence.length, 1);
  assert.match((evidence[0]!.payload as { summary?: string }).summary ?? "", /周五不加班/);
});

test("an explicit source edit keeps the full request, a scoped write and the owner approval boundary", async (t) => {
  const { requests, dataDirectory } = await turnHarness(t);
  const project = await mkdtemp(join(tmpdir(), "clone-main-project-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const workspacePath = await realpath(project);
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath });
  t.after(assembly.close);
  await assembly.authority.setDomainLevel("files", "act_with_approval");
  await writeFile(
    join(workspacePath, "AGENTS.md"),
    "Preserve the project's renderer contracts. Example modules: api/suppliers_api.py and services/suppliers_service.py.\n",
  );

  const prompt = `项目根目录是 ${workspacePath}。交付实际源码修改。\n\n修复渲染代码。保留结构化引用与字面显示。`;
  const result = await runMainAgentQuery(dataDirectory, prompt, { workspacePath, conversationId: "project-task" });

  assert.equal(requests.length, 0);
  assert.equal(result.newRuns.length, 1);
  const [run] = result.newRuns;
  assert.equal(run?.status, "queued");
  const events = await assembly.journal.list();
  const plan = events.find((event) => event.type === "plan.created" && event.runId === run?.id)?.payload as WorkPlan;
  assert.equal(plan.steps.length, 1);
  const [step] = plan.steps;
  assert.equal(step?.risk, "reversible_write");
  assert.equal(step?.sourceWorkspace, workspacePath);
  assert.equal(step?.reviewSourceChange, true);
  assert.deepEqual(step?.scopes, [{ domain: "files", resource: workspacePath, access: "write" }]);
  assert.equal(step?.subagents?.length, 1);
  const workerBrief = step?.subagents?.[0]?.workerBrief ?? "";
  assert.match(workerBrief, /Preserve the project's renderer contracts/);
  assert.match(workerBrief, /Do not search for or inspect test files/);
  assert.equal(workerBrief.includes(PROJECT_INSTRUCTIONS_END), true);
  assert.match(workerBrief, /End of project instructions\.\n\nOwner request:/);
  assert.equal(workerBrief.endsWith(`Owner request:\n${prompt}`), true);
  assert.deepEqual(extractFileExpectations(step!), [],
    "paths listed as examples in AGENTS.md cannot become promised deliverables");
  assert.deepEqual((await readInvocations({ dataDirectory }))[0]?.newRuns, result.newRuns);

  await assembly.runtime.refresh();
  const execution = await assembly.runtime.execute(run!.id, new StaticAgentRegistry([]));
  assert.equal(execution.status, "waiting_approval");
});

test("the source edit route carries the installed named check to the Kernel", { skip: process.platform !== "darwin" }, async (t) => {
  const { requests, dataDirectory } = await turnHarness(t);
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-main-check-"));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  const profile = agentExecSandboxPath(dataDirectory);
  const configPath = join(dataDirectory, "agent-exec.json");
  await writeFile(profile, "(version 1)\n(allow default)\n");
  await writeFile(configPath, JSON.stringify({ workspace: workspacePath, sandboxProfile: profile, commands: [{ name: "test", argv: ["/usr/bin/true"] }] }));
  await writeFile(join(dataDirectory, "mcp.json"), JSON.stringify({ servers: [agentExecServer({ workspace: workspacePath, configPath, serverPath: "unused" })] }));
  const result = await runMainAgentQuery(dataDirectory, "Fix the parser in src/parser.ts, preserve the API and verify it. Approved check: test", { workspacePath });

  assert.equal(requests.length, 0);
  assert.equal(result.newRuns.length, 1);
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath });
  try {
    const plan = (await assembly.journal.list()).find((event) => event.type === "plan.created")?.payload as WorkPlan;
    assert.deepEqual(plan.steps[0]?.acceptanceCriteria, ["Approved check: test"]);
    assert.equal(plan.steps[0]?.reviewSourceChange, true);
  } finally {
    assembly.close();
  }
});

test("explicit file limits work with runtime behavior constraints and several source paths", () => {
  const english = "On a conflict, return the current record without writing. Limit the changes to `src/read.ts` and add `src/types.ts`.";
  const chinese = "修正 src/list.py 中的排序。不要修改传入的数组。只改这个实现文件。";
  const scopedObject = "请修复 services/toolbox/parse.py 的任务级 CIR 工具详情。在工具项中保存副本，不得改动本地 CIR 源对象。请在当前工程里定位、修改并验证。";
  assert.equal(isSourceEditRequest(english), true);
  assert.deepEqual(limitedSourcePaths(english), ["src/read.ts", "src/types.ts"]);
  assert.equal(isSourceEditRequest(chinese), true);
  assert.deepEqual(limitedSourcePaths(chinese), ["src/list.py"]);
  assert.equal(isSourceEditRequest(scopedObject), true);
  assert.equal(isSourceEditRequest("只读审查 services/toolbox/parse.py，不得改动本地 CIR 源对象。"), false);
  assert.equal(isSourceEditRequest("Explain the reported change without writing. Limit the changes to src/read.ts."), false);
  assert.equal(limitedSourcePaths("Only edit this file. See src/read.ts and src/types.ts."), undefined);
});

test("a Git project named from the desktop root receives edits and both check results", { skip: process.platform !== "darwin" }, async (t) => {
  const { requests, dataDirectory } = await turnHarness(t);
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-main-coding-project-"));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  await mkdir(join(workspacePath, ".git"));
  await writeFile(join(workspacePath, "state.mjs"), "export const ready = false;\n");
  await writeFile(join(workspacePath, "accept.mjs"), "import { ready } from './state.mjs'; if (!ready) { console.error('Expected ready state'); process.exitCode = 7; }\n");
  const profile = agentExecSandboxPath(dataDirectory);
  const configPath = join(dataDirectory, "agent-exec.json");
  await writeFile(profile, agentExecSandboxProfile(workspacePath));
  await writeFile(configPath, JSON.stringify({ workspace: workspacePath, sandboxProfile: profile, commands: [{ name: "test", argv: [process.execPath, "accept.mjs"] }] }));
  await writeFile(join(dataDirectory, "mcp.json"), JSON.stringify({ servers: [agentExecServer({ workspace: workspacePath, configPath, serverPath: "unused" })] }));

  const outside = join(dataDirectory, "outside.mjs");
  const danglingTarget = join(dataDirectory, "not-created.mjs");
  await writeFile(outside, "outside sentinel");
  await symlink(outside, join(workspacePath, "outside-link.mjs"));
  await symlink(danglingTarget, join(workspacePath, "dangling-link.mjs"));
  await mkdir(join(workspacePath, "src"));
  await writeFile(join(workspacePath, "src", "restricted.mjs"), "policy sentinel");
  const result = await runMainAgentQuery(dataDirectory, `Workspace root is ${workspacePath}. The expected ready state is true. Limit the changes to \`state.mjs\`. Approved check: test`, { workspacePath: "/" });
  assert.equal(requests.length, 0);
  const [run] = result.newRuns;
  assert.equal(run?.status, "queued");

  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath: "/" });
  t.after(assembly.close);
  await assembly.authority.addPolicy({
    label: "Protect one project file", maxAutonomy: "observe",
    scopes: [{ domain: "files", resource: join(workspacePath, "src"), access: "write" }],
  });
  let round = 0;
  const tools = fileTools();
  const call = (id: string, name: string, args: Record<string, string>) => ({ id, name, arguments: JSON.stringify(args) });
  const worker = new NativeAgentWorker({
    id: "worker", label: "Worker", workCapabilities: ["drafting", "filesystem_read", "filesystem_write"], tools, maxRounds: 3,
    createClient: () => ({
      async complete(request) {
        round += 1;
        const results = request.messages.filter((message) => message.role === "tool");
        if (round === 1) return { content: null, toolCalls: [
          call("outside", "read_file", { path: outside }),
          call("in-project-other", "edit_file", { path: "accept.mjs", old_text: "7", new_text: "0" }),
          call("symlink", "write_file", { path: "outside-link.mjs", content: "must not write" }),
          call("dangling", "write_file", { path: "dangling-link.mjs", content: "must not create" }),
          call("restricted", "write_file", { path: "src/restricted.mjs", content: "must not write" }),
          call("other", "run_check", { name: "unapproved" }),
          call("no-op", "edit_file", { path: "state.mjs", old_text: "false", new_text: "false" }),
          call("before", "run_check", { name: "test" }),
        ] };
        if (round === 2) {
          assert.match(String(results.find((row) => row.toolCallId === "outside")?.content), /outside the selected/);
          assert.match(String(results.find((row) => row.toolCallId === "in-project-other")?.content), /outside the step's granted write roots/);
          assert.match(String(results.find((row) => row.toolCallId === "symlink")?.content), /outside the selected/);
          assert.match(String(results.find((row) => row.toolCallId === "dangling")?.content), /does not resolve/);
          assert.match(String(results.find((row) => row.toolCallId === "restricted")?.content), /only allow observing/);
          assert.match(String(results.find((row) => row.toolCallId === "other")?.content), /Choose a check/);
          assert.match(String(results.find((row) => row.toolCallId === "no-op")?.content), /No change/);
          assert.match(String(results.find((row) => row.toolCallId === "before")?.content), /Expected ready state/);
          return { content: null, toolCalls: [
            call("failing-edit", "edit_file", { path: "state.mjs", old_text: "export const", new_text: "export let" }),
            call("failing-check", "run_check", { name: "test" }),
          ] };
        }
        assert.match(String(results.find((row) => row.toolCallId === "failing-check")?.content), /Expected ready state/);
        return { content: null, toolCalls: [
          call("edit", "edit_file", { path: "state.mjs", old_text: "let ready = false", new_text: "const ready = true" }),
          call("after", "run_check", { name: "test" }),
        ] };
      },
    }),
  });
  const execution = await assembly.runtime.execute(run!.id, new StaticAgentRegistry([worker]));
  const failure = (await assembly.journal.list()).find((event) => event.type === "execution.failed");
  assert.equal(execution.status, "completed", JSON.stringify(failure?.payload ?? execution.verification ?? execution.run));
  assert.match(execution.verification?.summary ?? "", /test exited 0/);
  assert.equal(await readFile(join(workspacePath, "state.mjs"), "utf8"), "export const ready = true;\n");
  assert.equal(await readFile(outside, "utf8"), "outside sentinel");
  await assert.rejects(readFile(danglingTarget), { code: "ENOENT" });
  assert.equal(await readFile(join(workspacePath, "src", "restricted.mjs"), "utf8"), "policy sentinel");
});

test("review, examples, staged changes and external work stay on the conversational path", async (t) => {
  const { requests, dataDirectory } = await turnHarness(t);
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-main-review-"));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  const prompts = [
    "Review the patch for src/parser.ts. Do not edit the code.",
    "The reported request was ‘make a change’. \"Fix the parser in src/parser.ts.\"",
    "Example request `Please fix the parser in src/parser.ts.`",
    "Example request `Limit the changes to src/parser.ts`",
    "Please explain how to limit the changes to src/parser.ts.",
    "帮我看一下怎么修复代码。",
    "先给出方案再等我批准，然后修改代码。",
    "Fix the parser in src/parser.ts and git push the branch.",
    "Help me with src/parser.ts.",
    "Workspace root is /some/other/project. Fix the parser.",
    "Fix the parser. Approved check: missing",
  ];
  for (const prompt of prompts) {
    const result = await runMainAgentQuery(dataDirectory, prompt, { workspacePath });
    assert.deepEqual(result.newRuns, [], prompt);
  }
  const fallback = await runMainAgentQuery(dataDirectory, "Fix the parser in src/parser.ts.", { workspacePath: "/" });
  assert.deepEqual(fallback.newRuns, []);
  assert.equal(requests.length, prompts.length + 1);
});

test("an image-only turn, an empty one and a document-only one are each named in the ledger", async (t) => {
  const { requests, dataDirectory } = await turnHarness(t, ["reply", "reply", "reply"]);
  const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
  const document = { type: "document" as const, name: "a.txt", mimeType: "text/plain", text: "body" };

  await runMainAgentQuery(dataDirectory, "", { images: [image] });
  await runMainAgentQuery(dataDirectory, "", {});
  await runMainAgentQuery(dataDirectory, "", { documents: [document] });

  const records = (await readInvocations({ dataDirectory })).sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  // A blank prompt row would be indistinguishable from a lost one, so each
  // kind of empty turn says what it was; a document-only turn keeps the
  // manifest without a leading blank line.
  // 空白的 prompt 行与丢失的行无法区分，所以每一种空回合都写明自己是什么；只有文档的回合
  // 保留清单，但不带开头的空行。
  assert.deepEqual(records.map((record) => record.prompt), [
    "(see attached image)",
    "(empty message)",
    "[attached documents: a.txt (4 characters)]",
  ]);
  // The model is told the same about a turn without typed text.
  // 对于没有输入文字的回合，模型得到的是同样的说明。
  assert.deepEqual(userContent(requests[0]!), [
    { type: "text", text: "(see attached image)" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ]);
  assert.equal(userContent(requests[1]!), "(empty message)");
  assert.match(String(userContent(requests[2]!)), /^The owner attached the following documents[\s\S]*<document name="a\.txt"/);
});

test("the model may ask the owner only when the turn has a question broker", async (t) => {
  // Without a broker a question has no way back to the owner, so the tool is
  // not offered; the model answers in text instead of waiting for a click
  // that cannot come.
  // 没有经纪人，问题无法回到所有者那里，所以不提供这个工具；模型用文字回答，而不是等待
  // 一个永远不会到来的点击。
  const { requests, dataDirectory } = await turnHarness(t, ["reply", "reply"]);

  await runMainAgentQuery(dataDirectory, "first", {});
  await runMainAgentQuery(dataDirectory, "second", { questions: new OwnerQuestionBroker() });

  assert.equal(toolNames(requests[0]!).includes("ask_owner"), false);
  assert.equal(toolNames(requests[1]!).includes("ask_owner"), true, `tools offered: ${toolNames(requests[1]!).join(", ")}`);
});

test("a turn the model refuses is failed in the ledger with its reason", async (t) => {
  const { dataDirectory } = await turnHarness(t, ["reject"]);

  const result = await runMainAgentQuery(dataDirectory, "hello", {});
  assert.match(result.error ?? "", /answered 400/);

  const records = await readInvocations({ dataDirectory });
  assert.equal(records.length, 1);
  // A refused turn is not a completed one: the ledger must show the failure
  // and the reason, and must not show a reply.
  // 被拒绝的回合不是完成的回合：台账必须显示失败与原因，且不能显示回答。
  assert.equal(records[0]?.status, "failed");
  assert.equal(records[0]?.error, result.error);
  assert.equal(records[0]?.reply, undefined);
});

test("the ledger follows an explicit audit home instead of the data directory", async (t) => {
  const { dataDirectory } = await turnHarness(t, ["reply"]);
  const auditHome = join(dataDirectory, "shared-audit");

  await runMainAgentQuery(dataDirectory, "hello", { auditHome });

  assert.equal((await readInvocations({ dataDirectory, auditHome })).length, 1);
  assert.equal((await readInvocations({ dataDirectory })).length, 0);
});

test("aborting the turn's signal closes the model request, not only the caller's wait", async (t) => {
  // The owner stopped the turn. Reporting the cancellation to the caller is
  // not enough: the model call itself must go, or it keeps its connection and
  // spends the owner's money after they walked away.
  // 所有者停止了回合。只向调用方报告取消并不够：模型调用本身必须结束，否则它会继续占着
  // 连接，在所有者离开之后继续花钱。
  const { dataDirectory, arrived, openRequests } = await turnHarness(t, ["hold"]);
  const controller = new AbortController();
  const outcome = runMainAgentQuery(dataDirectory, "take your time", { signal: controller.signal }).then(
    (result) => ({ error: result.error ?? "" }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the turn kept waiting on the model after its signal was aborted")), 30_000);
  });
  t.after(() => clearTimeout(timer));

  await Promise.race([arrived, deadline]);
  controller.abort();
  const settled = await Promise.race([outcome, deadline]);

  assert.match(settled.error, /cancel|abort/i);
  const records = await readInvocations({ dataDirectory });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, "failed");
  assert.equal(records[0]?.reply, undefined);
  // The server still holds the answer, so a closed connection can only mean
  // the client gave the request up.
  // 服务器仍扣着应答，所以连接关闭只能意味着客户端放弃了这个请求。
  for (let attempt = 0; attempt < 100 && openRequests() > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(openRequests(), 0, "the model request must be closed when the turn is aborted");
});

test("aborting the signal ends a turn that is waiting for a capacity slot", async (t) => {
  // A busy machine makes a turn wait, and waiting is where the owner is most
  // likely to give up. The turn must then leave the queue; otherwise it takes
  // a slot later and answers a question nobody is waiting for any more.
  // 机器忙时回合要排队，而排队时所有者最容易放弃。此时回合必须离开队列；否则它稍后会占用
  // 槽位，回答一个已经没人在等的问题。
  const { requests, dataDirectory, arrived, letGo } = await turnHarness(t, ["hold", "reply"]);
  // One slot: the first turn takes it and is held on the model.
  // 只有一个槽位：第一个回合占用它，并被扣在模型上。
  await new CloneConfigStore(resolveClonePaths({ dataDirectory })).update({ maxConcurrentMainAgents: 1 });
  const holding = runMainAgentQuery(dataDirectory, "hold the slot", {}).catch(() => undefined);
  await arrived;

  // The second turn is another conversation, so it waits for the slot rather
  // than colliding with the first turn's conversation lock.
  // 第二个回合属于另一个对话，因此它等待槽位，而不是与第一个回合的对话锁碰撞。
  const queued: number[] = [];
  const controller = new AbortController();
  const second = runMainAgentQuery(dataDirectory, "wait for a slot", {
    conversationId: "another-conversation",
    signal: controller.signal,
    onQueued: (info) => { queued.push(info.limit); },
  }).then(
    (result) => ({ error: result.error ?? "" }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the turn kept waiting for a slot after its signal was aborted")), 30_000);
  });
  t.after(() => clearTimeout(timer));
  // The wait for the queue report shares the deadline: it is a condition with
  // a generous limit, not a fixed number of short sleeps.
  // 等待排队报告与期限共用同一个上限：这是带宽裕限度的条件等待，而不是固定次数的短睡眠。
  for (const started = Date.now(); queued.length === 0 && Date.now() - started < 30_000; ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(queued, [1], "the second turn must report that it is waiting for the one slot");

  controller.abort();
  const settled = await Promise.race([second, deadline]);

  assert.match(settled.error, /cancel|abort/i);
  assert.equal(requests.length, 1, "a turn that gave up its wait must never reach the model");
  letGo();
  await holding;
  assert.equal(requests.length, 1);
});
