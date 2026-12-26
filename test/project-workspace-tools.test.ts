import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { prepareCloneHome, resolveClonePaths } from "../src/config/clone-home.ts";
import {
  createAgentWorkspace,
  discardAgentWorkspace,
  registeredAgentWorkspace,
} from "../src/core/agent-workspace.ts";
import type { WorkPlan } from "../src/core/contracts.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { appendMainAgentTurnRecord } from "../src/main-agent/turn-audit.ts";
import { localizedWriteCompletion, runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import { discoverProjects, resolveDiscoveredProject } from "../src/main-agent/project-discovery.ts";
import { proposeSourceDelivery } from "../src/main-agent/source-delivery.ts";
import { dispatchTaskTool, expandWorkspaceAliases } from "../src/main-agent/tools/dispatch-task.ts";
import { kernelToolDefinitions } from "../src/main-agent/tools/kernel-tools.ts";
import { requestsIsolatedWorkspace } from "../src/planning/source-edit-request.ts";
import { NativeAgentWorker } from "../src/workers/native-agent-worker.ts";
import { fileTools } from "../src/workers/native-worker-factory.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

async function gitRepo(t: TestContext, name: string): Promise<{ root: string; work: string; repo: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "clone-project-tools-")));
  const work = join(root, "work");
  const repo = join(work, name);
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, ".gitignore"), ".venv/\n", "utf8");
  await writeFile(join(repo, "src", "value.py"), "VALUE = 'before'\n", "utf8");
  await mkdir(join(repo, ".venv", "lib"), { recursive: true });
  await writeFile(join(repo, ".venv", "lib", "marker.txt"), "linked dependency\n", "utf8");
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Clone AI Test");
  await git(repo, "config", "user.email", "clone-ai-test@example.invalid");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "fixture");
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, work, repo };
}

async function dataHome(t: TestContext): Promise<string> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-project-data-"));
  await prepareCloneHome(resolveClonePaths({ dataDirectory }));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  return dataDirectory;
}

async function teachFolder(dataDirectory: string, folder: string): Promise<void> {
  await appendMainAgentTurnRecord(dataDirectory, {
    id: `teach-${Math.random().toString(16).slice(2)}`,
    text: `平时在 ${folder} 里开发项目。`,
    status: "completed",
    startedAt: "2026-12-15T09:00:00.000Z",
    completedAt: "2026-12-15T09:00:05.000Z",
    conversationId: "seed",
  });
}

function toolMessages(request: { messages: ReadonlyArray<{ role?: string; content?: unknown }> }): string[] {
  return request.messages
    .filter((message) => message.role === "tool")
    .map((message) => typeof message.content === "string" ? message.content : "");
}

function sseResponse(reply: { content?: string; tool?: { id: string; name: string; args: unknown } }): Response {
  const events: unknown[] = [];
  if (reply.tool !== undefined) {
    events.push({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: reply.tool.id,
            type: "function",
            function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) },
          }],
        },
        finish_reason: null,
      }],
    });
    events.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
  } else {
    events.push({ choices: [{ delta: { content: reply.content ?? "" }, finish_reason: null }] });
    events.push({ choices: [{ delta: {}, finish_reason: "stop" }] });
  }
  events.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("project discovery resolves a normalized exact name from learned context and refuses guesses", async (t) => {
  const { root, work, repo } = await gitRepo(t, "doc_translate");
  const sibling = join(work, "doc_translate_web");
  await mkdir(join(sibling, ".git"), { recursive: true });
  const dataDirectory = await dataHome(t);
  await teachFolder(dataDirectory, work);

  const found = await discoverProjects({
    dataDirectory,
    query: "修复 doc-translate 项目中的缺陷，先找到仓库",
    home: root,
  });
  assert.equal(found[0]?.projectRoot, repo);
  assert.equal(found[0]?.score, 100);

  const resolved = await resolveDiscoveredProject({
    dataDirectory,
    query: "修复 doc-translate 项目中的缺陷",
    home: root,
  });
  assert.equal(resolved.kind, "resolved");
  assert.equal(resolved.kind === "resolved" ? resolved.project.projectRoot : "", repo);

  const second = join(root, "study", "doc_translate");
  await mkdir(join(second, ".git"), { recursive: true });
  await teachFolder(dataDirectory, join(root, "study"));
  const ambiguous = await resolveDiscoveredProject({
    dataDirectory,
    query: "修复 doc-translate 项目中的缺陷",
    home: root,
  });
  assert.equal(ambiguous.kind, "ambiguous");
  assert.equal(ambiguous.kind === "ambiguous" ? ambiguous.matches.filter((match) => match.score === 100).length : 0, 2);

  const spotlightPath = join(root, "outside", "spotlight_only");
  await mkdir(join(spotlightPath, ".git"), { recursive: true });
  const spotlight = await discoverProjects({
    dataDirectory,
    project: "spotlight_only",
    home: root,
    spotlight: async () => [spotlightPath],
  });
  assert.equal(spotlight.length, 1);
  assert.equal(spotlight[0]?.source, "spotlight");
});

test("create_workspace makes a unique branch and worktree while the owner checkout stays clean", async (t) => {
  const { root, repo } = await gitRepo(t, "ctx_alpha");
  const dataDirectory = await dataHome(t);

  const first = await createAgentWorkspace({ dataDirectory, projectRoot: repo, label: "ctx-alpha", home: root });
  const second = await createAgentWorkspace({ dataDirectory, projectRoot: repo, label: "ctx-alpha", home: root });
  t.after(async () => {
    await discardAgentWorkspace(first, { deleteBranch: true }).catch(() => undefined);
    await discardAgentWorkspace(second, { deleteBranch: true }).catch(() => undefined);
  });
  assert.notEqual(first.workspacePath, second.workspacePath);
  assert.notEqual(first.branch, second.branch);
  assert.match(first.branch, /^clone-agent\/ctx-alpha-/);
  assert.equal((await registeredAgentWorkspace(dataDirectory, first.workspacePath, root))?.branch, first.branch);
  assert.equal((await lstat(join(first.workspacePath, ".git"))).isFile(), true);
  assert.equal((await lstat(join(first.workspacePath, ".venv"))).isSymbolicLink(), true);
  assert.equal(await readFile(join(first.workspacePath, "src", "value.py"), "utf8"), "VALUE = 'before'\n");

  await writeFile(join(first.workspacePath, "src", "value.py"), "VALUE = 'after'\n", "utf8");
  assert.equal(await readFile(join(repo, "src", "value.py"), "utf8"), "VALUE = 'before'\n");
  assert.equal(await git(repo, "status", "--porcelain"), "");
  assert.equal(await registeredAgentWorkspace(dataDirectory, join(first.workspacePath, "src"), root), undefined);
});

test("an unqualified source edit discovers the project and creates an isolated worktree", async (t) => {
  const { root, work, repo } = await gitRepo(t, "ctx_beta");
  const dataDirectory = await dataHome(t);
  await teachFolder(dataDirectory, work);

  assert.equal(requestsIsolatedWorkspace("请在独立工作区中修改代码"), true);
  const result = await proposeSourceDelivery({
    dataDirectory,
    conversationId: "ctx-test",
    text: "Fix the code in ctx-beta project: replace VALUE 'before' with 'after' in src/value.py.",
  });
  assert.ok(result, "the source route should resolve the named project without a workspacePath");
  assert.equal(result?.isolated, true);
  assert.equal(result?.projectRoot, repo);
  assert.ok(result?.workspacePath);
  const workspacePath = result!.workspacePath!;
  t.after(async () => {
    if (result?.branch !== undefined) {
      await discardAgentWorkspace({ projectRoot: repo, workspacePath, branch: result.branch }, { deleteBranch: true }).catch(() => undefined);
    }
  });
  assert.equal((await stat(workspacePath)).isDirectory(), true);
  const journal = createJournalStore(dataDirectory);
  try {
    const events = await journal.list();
    const plan = events.find((event) => event.type === "plan.created" && event.runId === result?.id)?.payload as WorkPlan;
    assert.equal(plan.steps[0]?.sourceWorkspace, workspacePath);
    assert.deepEqual(plan.steps[0]?.scopes, [{ domain: "files", resource: workspacePath, access: "write" }]);
    assert.ok(events.some((event) => event.type === "workspace.agent_created"));
  } finally {
    (journal as { close?: () => void }).close?.();
  }
  assert.equal(await readFile(join(repo, "src", "value.py"), "utf8"), "VALUE = 'before'\n");
});

test("ambiguous discovery does not create a worktree or guess a repository", async (t) => {
  const { root, work } = await gitRepo(t, "ctx_gamma");
  const second = join(root, "study", "ctx_gamma");
  await mkdir(join(second, ".git"), { recursive: true });
  const dataDirectory = await dataHome(t);
  await teachFolder(dataDirectory, work);
  await teachFolder(dataDirectory, join(root, "study"));

  const result = await proposeSourceDelivery({
    dataDirectory,
    conversationId: "ctx-ambiguous",
    text: "Fix the code in ctx-gamma project and replace the value.",
  });
  assert.equal(result, undefined);
  assert.deepEqual(await readdir(join(dataDirectory, "isolated-workspaces")), []);
});

test("unregistered workspaces are refused by dispatch_task and propose_work_plan", async (t) => {
  const { root, repo } = await gitRepo(t, "ctx_delta");
  const dataDirectory = await dataHome(t);
  const dispatch = dispatchTaskTool({ dataDirectory });
  const rejected = await dispatch.execute("dispatch-unregistered", {
    objective: "Edit a file",
    acceptanceCriteria: ["file changed"],
    responsibility: "write",
    workspacePath: repo,
  });
  const payload = JSON.parse(rejected.content[0]!.text ?? "") as { accepted: boolean; error?: string };
  assert.equal(payload.accepted, false);
  assert.match(payload.error ?? "", /registered isolated worktree/);

  const propose = kernelToolDefinitions({ dataDirectory, workspacePath: "/" }).find((tool) => tool.name === "propose_work_plan");
  assert.ok(propose);
  const proposed = await propose.execute("propose-unregistered", {
    summary: "Edit outside a registered worktree",
    deliverableStepId: "edit",
    steps: [{
      id: "edit",
      title: "Edit",
      instructions: "Edit the project.",
      risk: "reversible_write",
      acceptanceCriteria: ["src/value.py changed"],
      agentId: "worker",
      requiredCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
      workerBrief: "Edit src/value.py.",
      sourceWorkspace: repo,
      scopes: [{ domain: "files", resource: repo, access: "write" }],
    }],
  });
  const proposal = JSON.parse(proposed.content[0]!.text ?? "") as { accepted: boolean; error?: string };
  assert.equal(proposal.accepted, false);
  assert.match(proposal.error ?? "", /registered isolated worktree/);
  assert.equal((await registeredAgentWorkspace(dataDirectory, repo, root)), undefined);
});

test("the Main Agent gets bounded search tools without a default working directory", async (t) => {
  const { repo } = await gitRepo(t, "ctx_search");
  const dataDirectory = await dataHome(t);
  const tools = kernelToolDefinitions({ dataDirectory, workspacePath: "/" });
  const search = tools.find((tool) => tool.name === "search_text");
  const find = tools.find((tool) => tool.name === "find_files");
  assert.ok(search, "search_text must be registered");
  assert.ok(find, "find_files must be registered");

  const missingRoot = await search.execute("search-no-root", { query: "VALUE" });
  assert.match(missingRoot.content[0]?.text ?? "", /explicit project directory/);
  const found = await search.execute("search-root", { query: "VALUE", path: repo });
  assert.match(found.content[0]?.text ?? "", /src\/value\.py:1:/);
  const files = await find.execute("find-root", { pattern: "*.py", path: repo });
  assert.match(files.content[0]?.text ?? "", /src\/value\.py/);
});

test("post-worktree discovery has a hard four-call budget in one Main Agent turn", async (t) => {
  const { repo } = await gitRepo(t, "ctx_budget");
  const dataDirectory = await dataHome(t);
  let requests = 0;
  let workspacePath = "";
  let sawBudgetNotice = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/models") && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    requests += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role?: string; content?: unknown }> };
    const latestTool = toolMessages(body).at(-1) ?? "";
    if (workspacePath.length === 0 && latestTool.startsWith("{")) {
      try {
        const created = JSON.parse(latestTool) as { workspacePath?: string };
        if (created.workspacePath !== undefined) workspacePath = created.workspacePath;
      } catch {
        // Not the workspace JSON; continue with the scripted creation call.
        // 不是工作区 JSON，继续使用脚本化的创建调用。
      }
    }
    if (latestTool.includes("Source discovery budget is exhausted")) {
      sawBudgetNotice = true;
      return sseResponse({ content: "已创建工作树，准备派发写任务。" });
    }
    if (workspacePath.length === 0) {
      return sseResponse({ tool: { id: "create", name: "create_workspace", args: { projectRoot: repo, label: "ctx-budget" } } });
    }
    return sseResponse({ tool: { id: `search-${requests}`, name: "search_text", args: { query: `VALUE`, path: workspacePath } } });
  };
  const turn = await runNativeMainAgentTurn({
    dataDirectory,
    text: "修复 ctx-budget 项目的值。",
    source: "companion",
    endpoint: { baseUrl: "http://fake.invalid", model: "fake-model" },
    environment: {},
    fetchImpl,
  });
  assert.equal(turn.error, undefined, turn.error);
  assert.equal(sawBudgetNotice, true);
  assert.equal(requests, 7, "create + four searches + one bounded refusal + final answer");
  assert.ok(workspacePath);
  if (workspacePath.length > 0) {
    const registered = await registeredAgentWorkspace(dataDirectory, workspacePath);
    assert.ok(registered);
    t.after(() => discardAgentWorkspace({ projectRoot: repo, workspacePath, branch: registered!.branch }, { deleteBranch: true }).catch(() => undefined));
  }
});

test("a dispatch_task result returns the post-worktree read budget so the Main Agent can verify", async (t) => {
  const { repo } = await gitRepo(t, "ctx_redispatch");
  const dataDirectory = await dataHome(t);
  let requests = 0;
  let workspacePath = "";
  let sawBudgetNotice = false;
  let sawDispatchResult = false;
  let sawReadAfterDispatch = false;
  let awaitingVerification = false;
  const fetchImpl: typeof fetch = async (_url, init) => {
    requests += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role?: string; content?: unknown }> };
    const latestTool = toolMessages(body).at(-1) ?? "";
    if (workspacePath.length === 0 && latestTool.startsWith("{")) {
      try {
        const created = JSON.parse(latestTool) as { workspacePath?: string };
        if (created.workspacePath !== undefined) workspacePath = created.workspacePath;
      } catch {
        // Not the workspace JSON; continue with the scripted creation call.
        // 不是工作区 JSON；继续使用脚本化的创建调用。
      }
    }
    if (latestTool.includes("Source discovery budget is exhausted")) {
      sawBudgetNotice = true;
      return sseResponse({ tool: { id: "dispatch", name: "dispatch_task", args: { objective: "probe" } } });
    }
    if (latestTool.includes("\"accepted\":false")) {
      sawDispatchResult = true;
      awaitingVerification = true;
      return sseResponse({ tool: { id: "verify-read", name: "search_text", args: { query: "VALUE", path: workspacePath } } });
    }
    if (awaitingVerification) {
      sawReadAfterDispatch = true;
      return sseResponse({ content: "已核对。" });
    }
    if (workspacePath.length === 0) {
      return sseResponse({ tool: { id: "create", name: "create_workspace", args: { projectRoot: repo, label: "ctx-redispatch" } } });
    }
    return sseResponse({ tool: { id: `search-${requests}`, name: "search_text", args: { query: `VALUE-${requests}`, path: workspacePath } } });
  };
  const turn = await runNativeMainAgentTurn({
    dataDirectory,
    text: "修复 ctx-redispatch 项目的值。",
    source: "companion",
    endpoint: { baseUrl: "http://fake.invalid", model: "fake-model" },
    environment: {},
    fetchImpl,
  });
  assert.equal(turn.error, undefined, turn.error);
  assert.equal(sawBudgetNotice, true, "the pre-dispatch budget still denies a fifth search");
  assert.equal(sawDispatchResult, true, "the scripted dispatch returns its result");
  assert.equal(sawReadAfterDispatch, true, "a read after the dispatch is allowed again");
  assert.ok(workspacePath);
  if (workspacePath.length > 0) {
    const registered = await registeredAgentWorkspace(dataDirectory, workspacePath);
    t.after(() => discardAgentWorkspace({ projectRoot: repo, workspacePath, branch: registered!.branch }, { deleteBranch: true }).catch(() => undefined));
  }
});

test("a completed single-file write withholds verification in the same turn unless review was requested", () => {
  const one = JSON.stringify({ accepted: true, status: "completed", changedFiles: ["services/example.py"] });
  const many = JSON.stringify({ accepted: true, status: "completed", changedFiles: ["a.py", "b.py"] });
  const params = { responsibility: "write" };
  assert.equal(localizedWriteCompletion("请修复 Geelib #1 的这个缺陷。", params, one), "services/example.py");
  assert.equal(localizedWriteCompletion("请修复 Geelib #1 的这个缺陷。", { responsibility: "read" }, one), undefined);
  assert.equal(localizedWriteCompletion("请修复 Geelib #1 的这个缺陷。", params, many), undefined);
  assert.equal(localizedWriteCompletion("请修复后帮我复核这个改动。", params, one), undefined);
  assert.equal(localizedWriteCompletion("Please change this file, then review the result.", params, one), undefined);
  assert.equal(localizedWriteCompletion("请修复这个缺陷。", params, JSON.stringify({ accepted: true, status: "waiting_approval" })), undefined);
});

test("a one-letter workspace alias in a dispatched brief expands to absolute paths", () => {
  const workspace = "/private/tmp/clone-ai-alias-workspace";
  const input = `工作目录 W=${workspace}。修改 W/src/app.js 和 W/tests/app.test.js；R=/other/root 下的 R/src/keep.js 保持不变。`;
  const expanded = expandWorkspaceAliases(input, workspace);
  assert.match(expanded, new RegExp(`修改 ${workspace}/src/app\\.js 和 ${workspace}/tests/app\\.test\\.js`));
  assert.match(expanded, /R=\/other\/root 下的 R\/src\/keep\.js 保持不变/);
  assert.equal(expandWorkspaceAliases(input, undefined), input);
});

test("the Main Agent can find a project, create its worktree, propose the plan, and execute inside it", async (t) => {
  const { root, work, repo } = await gitRepo(t, "ctx_epsilon");
  const dataDirectory = await dataHome(t);
  await teachFolder(dataDirectory, work);

  const requests: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role?: string; content?: unknown }> };
    requests.push(body);
    if (requests.length === 1) {
      return sseResponse({ tool: { id: "call-1", name: "find_project", args: { project: "ctx_epsilon" } } });
    }
    if (requests.length === 2) {
      assert.match(toolMessages(body)[0] ?? "", /ctx_epsilon/);
      return sseResponse({ tool: { id: "call-2", name: "create_workspace", args: { projectRoot: repo, label: "ctx-epsilon" } } });
    }
    if (requests.length === 3) {
      const created = JSON.parse(toolMessages(body).at(-1) ?? "{}") as { workspacePath?: string };
      assert.ok(created.workspacePath);
      return sseResponse({
        tool: {
          id: "call-3",
          name: "propose_work_plan",
          args: {
            summary: "Fix the isolated fixture",
            deliverableStepId: "edit",
            steps: [{
              id: "edit",
              title: "Fix fixture",
              instructions: "Update src/value.py in the isolated workspace.",
              risk: "reversible_write",
              acceptanceCriteria: ["src/value.py updated"],
              agentId: "worker",
              requiredCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
              workerBrief: "Read src/value.py, change 'before' to 'after', and report the edit.",
              sourceWorkspace: created.workspacePath,
              scopes: [{ domain: "files", resource: created.workspacePath, access: "write" }],
            }],
          },
        },
      });
    }
    return sseResponse({ content: "已在独立工作区创建修复计划。" });
  };

  const turn = await runNativeMainAgentTurn({
    dataDirectory,
    text: "请修复 ctx-epsilon 项目里的 value 缺陷，并创建独立工作区。",
    source: "companion",
    endpoint: { baseUrl: "http://fake.invalid", model: "fake-model" },
    environment: {},
    fetchImpl,
  });
  assert.equal(turn.error, undefined, turn.error);
  assert.match(turn.reply, /独立工作区/);
  assert.equal(turn.newRuns.length, 1);
  const runId = turn.newRuns[0]!.id;

  let workspacePath = "";
  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath: "/" });
  t.after(() => assembly.close());
  const events = await assembly.journal.list();
  const created = events.find((event) => event.type === "workspace.agent_created")?.payload as { workspacePath?: string; branch?: string };
  workspacePath = created.workspacePath ?? "";
  assert.ok(workspacePath, "create_workspace must be journaled");
  assert.match(created.branch ?? "", /^clone-agent\//);
  t.after(async () => {
    if (created.branch !== undefined) {
      await discardAgentWorkspace({ projectRoot: repo, workspacePath, branch: created.branch }, { deleteBranch: true }).catch(() => undefined);
    }
  });
  const plan = events.find((event) => event.type === "plan.created" && event.runId === runId)?.payload as WorkPlan;
  assert.equal(plan.steps[0]?.sourceWorkspace, workspacePath);
  assert.deepEqual(plan.steps[0]?.scopes, [{ domain: "files", resource: workspacePath, access: "write" }]);

  let workerRound = 0;
  const worker = new NativeAgentWorker({
    id: "worker",
    label: "Worker",
    workCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
    tools: fileTools(),
    maxRounds: 4,
    createClient: () => ({
      async complete() {
        workerRound += 1;
        if (workerRound === 1) {
          return {
            content: null,
            toolCalls: [{
              id: "edit-1",
              name: "edit_file",
              arguments: JSON.stringify({ path: "src/value.py", old_text: "VALUE = 'before'", new_text: "VALUE = 'after'" }),
            }],
          };
        }
        return { content: "Changed src/value.py inside the isolated worktree.", toolCalls: [] };
      },
    }),
  });
  await assembly.runtime.refresh();
  const execution = await assembly.runtime.execute(runId, new StaticAgentRegistry([worker]));
  assert.equal(execution.status, "completed", JSON.stringify(execution.verification ?? execution.run));
  assert.equal(await readFile(join(workspacePath, "src", "value.py"), "utf8"), "VALUE = 'after'\n");
  assert.equal(await readFile(join(repo, "src", "value.py"), "utf8"), "VALUE = 'before'\n");
  assert.equal(await git(repo, "status", "--porcelain"), "");
});
