/**
 * The owner task set runner against the in-process fake endpoint: the record
 * it writes, its exit codes, a fresh workspace per sample, the sample cap,
 * that `benchmark/compare.ts` accepts its records unchanged, and that the
 * bundled agent-tools MCP server can be started from a test (which is what
 * lets area G exist).
 *
 * 以进程内假端点测试所有者任务集运行器：它写出的记录、退出码、每个样本一份全新的工作区、
 * 样本上限、`benchmark/compare.ts` 无需修改即可接受它的记录，以及随包的 agent-tools MCP
 * 服务器能在测试里启动（这正是 G 领域得以存在的前提）。
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { compareFiles } from "../benchmark/compare.ts";
import { OWNER_TASKS, tasksForSuite } from "../benchmark/owner/tasks.ts";
import { initFixtureGit, ownerTaskSetVersion, seedCloneHome, toRunTask } from "../benchmark/owner/run.ts";
import type { RunRecord } from "../benchmark/run-record.ts";
import type { OwnerRunRecord } from "../benchmark/owner/run.ts";
import { AGENT_TOOLS_SERVER_ID, agentToolsServer, agentToolsServerSource } from "../src/integrations/agent-tools-mcp.ts";
import { GovernedMemorySource } from "../src/memory/md-memory-store.ts";
import { McpClient, parseMcpConfig } from "../src/workers/mcp-client.ts";
import { repositoryRoot, startFakeEndpoint } from "./helpers/benchmark-endpoint.ts";

const execFileAsync = promisify(execFile);
const runner = join(repositoryRoot, "benchmark", "owner", "run.ts");
const fixtures = join(repositoryRoot, "benchmark", "owner", "fixtures");

async function temporaryDirectory(t: { after: (fn: () => unknown) => void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-owner-run-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

interface OwnerRunnerResult {
  code: number;
  stdout: string;
  stderr: string;
  reportPath: string | undefined;
}

/** Launch `benchmark/owner/run.ts` as a subprocess against the fake endpoint. 以子进程方式针对假端点启动 `benchmark/owner/run.ts`。 */
function runOwner(options: { baseUrl: string; out: string; args?: string[]; env?: NodeJS.ProcessEnv; withModel?: boolean; allowDirty?: boolean }): Promise<OwnerRunnerResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.CLONE_AI_BENCH_TEMPERATURE;
  delete env.CLONE_AI_BENCH_SEED;
  delete env.CLONE_AI_MAIN_EFFORT;
  delete env.CLONE_AI_NATIVE_MODEL;
  if (options.withModel === false) delete env.CLONE_AI_BENCH_MAIN_MODEL;
  else env.CLONE_AI_BENCH_MAIN_MODEL = "fake-model";
  env.CLONE_AI_NATIVE_BASE_URL = options.baseUrl;
  Object.assign(env, options.env ?? {});
  const args = ["--experimental-strip-types", runner, "--out", options.out, ...(options.allowDirty === false ? [] : ["--allow-dirty"]), ...(options.args ?? [])];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repositoryRoot, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      const match = stdout.match(/^Report: (.+)$/m);
      resolve({ code: code ?? -1, stdout, stderr, reportPath: match === null ? undefined : match[1]! });
    });
  });
}

async function readRecord(path: string): Promise<OwnerRunRecord> {
  return JSON.parse(await readFile(path, "utf8")) as OwnerRunRecord;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("--help prints the usage and exits 0 without a model or an endpoint", async () => {
  const result = await runOwner({ baseUrl: "http://127.0.0.1:1", out: tmpdir(), args: ["--help"], withModel: false });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Usage: node --experimental-strip-types benchmark\/owner\/run\.ts/);
  for (const flag of ["--suite", "--repeat", "--only", "--model", "--baseline", "--label", "--out", "--max-samples", "--max-tokens"]) {
    assert.ok(result.stdout.includes(flag), `${flag} is missing from --help`);
  }
});

test("a run against the fake endpoint writes a complete record, a fresh workspace per sample, and exits by the rule", async (t) => {
  const endpoint = await startFakeEndpoint(["pass", "pass", "pass"]);
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const result = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--only", "standup-window-lookup", "--repeat", "2"] });
  // The fake model answers "收到" without reading anything, so every sample
  // fails its checker and an unlabelled run exits 1.
  // 假模型只回"收到"、什么都没读，因此每个样本都过不了检查器，未加标签的运行退出 1。
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stdout, /standup-window-lookup\s+1\/2 FAIL/);
  assert.match(result.stdout, /Summary: 0\/2 \(0\.0%\), Wilson 95% \[0\.0%, 65\.8%\]; tokens 24; model calls 2/);
  assert.ok(result.reportPath !== undefined, result.stdout);
  assert.equal(endpoint.requests.length, 2, "one request per sample");

  const record = await readRecord(result.reportPath!);
  assert.equal(record.recordVersion, 1);
  assert.match(record.gitCommit!, /^[0-9a-f]{40}$/);
  assert.equal(record.model, "fake-model");
  assert.equal(record.baseUrl, endpoint.baseUrl);
  assert.equal(record.endpoint, endpoint.baseUrl);
  assert.equal(record.effort, "provider-default");
  assert.equal(record.temperature, "provider-default");
  assert.equal(record.seed, "not-sent");
  assert.equal(record.nodeVersion, process.version);
  assert.equal(record.repeat, 2);
  assert.equal(record.taskSetVersion, ownerTaskSetVersion(tasksForSuite("full", new Set(["standup-window-lookup"]))));
  assert.match(record.taskSetVersion!, /^owner-v0-[0-9a-f]{12}$/);
  const ownerTask = OWNER_TASKS.find((candidate) => candidate.id === "standup-window-lookup")!;
  assert.equal(record.promptHashes!["standup-window-lookup"], sha256(ownerTask.prompt));
  assert.deepEqual(record.tasks, [toRunTask(ownerTask)]);
  assert.equal(record.tasks![0]!.expectation, "A.answer-from-files");
  assert.equal(record.decision!.decision, "NO_BASELINE");
  assert.equal(record.capped, undefined);
  assert.ok(Date.parse(record.finishedAt!) >= Date.parse(record.startedAt!));
  assert.equal(record.cells!.length, 1);
  assert.equal(record.cells![0]!.samples, 2);
  assert.equal(record.cells![0]!.passed, 0);
  // 0 of 2 passed: Wilson's upper bound is 0.658, the honest "we know little" reading.
  // 2 个里 0 个通过：Wilson 上界是 0.658，这是"所知甚少"的诚实读法。
  assert.equal(record.cells![0]!.interval!.low, 0);
  assert.ok(Math.abs(record.cells![0]!.interval!.high - 0.6576) < 0.001, String(record.cells![0]!.interval!.high));
  assert.equal(record.summary.tokens, 24);
  assert.equal(record.summary.modelCalls, 2);

  assert.equal(record.records.length, 2);
  const [first, second] = record.records as Array<RunRecord["records"][number] & { workspacePath: string; fixture: string; area: string; reasons: string[]; reply: string; questions: unknown[]; trace: { mainAgentTools: string[]; workerTools: string[]; runs: unknown[] } }>;
  assert.equal(first!.area, "A");
  assert.equal(first!.fixture, "notes-project");
  assert.equal(first!.passed, false);
  assert.equal(first!.promptHash, record.promptHashes!["standup-window-lookup"]);
  assert.equal(first!.reply, "收到");
  assert.ok(first!.reasons.includes("notes/2026-11-standup.md was not read"), first!.reasons.join("; "));
  assert.equal(first!.error, undefined, "the fake model completed the turn");
  assert.equal(first!.turnStatus, "completed");
  assert.deepEqual(first!.questions, []);
  assert.deepEqual(first!.trace, { mainAgentTools: [], workerTools: [], runs: [] });
  // A fresh copy per sample: two different paths, both gone after the run.
  // 每个样本一份新的副本：两个不同的路径，运行结束后都已删除。
  assert.notEqual(first!.workspacePath, second!.workspacePath);
  assert.ok(first!.workspacePath.endsWith("notes-project"), first!.workspacePath);
  await assert.rejects(stat(first!.workspacePath));
  await assert.rejects(stat(second!.workspacePath));
  for (const body of endpoint.requests) {
    assert.equal("temperature" in body, false);
    assert.equal("seed" in body, false);
  }

  const labelled = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--only", "standup-window-lookup", "--repeat", "1", "--label", "probe"] });
  assert.equal(labelled.code, 0, labelled.stderr);
  assert.match(labelled.stdout, /Exit code 0 \(exploratory run "probe"\)/);
  const labelledRecord = await readRecord(labelled.reportPath!);
  assert.equal(labelledRecord.label, "probe");
});

test("the sample cap stops the run, marks the record partial and exits 2", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const result = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--only", "standup-window-lookup", "--repeat", "3", "--max-samples", "1", "--label", "capped"] });
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stdout, /cap reached \(1 samples, 12 tokens\); stopping before standup-window-lookup 2\/3/);
  assert.match(result.stdout, /Invalid run: the cap stopped the set before every sample ran/);
  const record = await readRecord(result.reportPath!);
  assert.equal(record.records.length, 1);
  assert.deepEqual(record.capped, { samples: 1, tokens: 12, maxSamples: 1, maxTokens: 1_500_000 });
  assert.equal(record.cells!.length, 1);
  assert.equal(record.cells![0]!.samples, 1);
  assert.equal(endpoint.requests.length, 1, "the cap is checked before a sample starts, so no sample is paid for and thrown away");
});

test("invalid runs exit 2: an unknown task, a bad suite, a dirty tree without --allow-dirty", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const unknown = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--only", "no-such-task", "--repeat", "1"] });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Invalid run: no task matches --only no-such-task; known ids: standup-window-lookup, /);
  assert.equal(unknown.reportPath, undefined);
  const badSuite = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--suite", "tiny"] });
  assert.equal(badSuite.code, 2);
  assert.match(badSuite.stderr, /unknown suite "tiny"/);
  assert.equal(endpoint.requests.length, 0, "an invalid run sends no request");
  // The dirty-tree refusal is decided before anything else; the tree's state
  // decides which of the two outcomes is the right one.
  // 工作树不干净的拒绝在一切之前判定；树的状态决定两种结果中哪一种才是对的。
  const dirty = (await execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repositoryRoot })).stdout.trim().length > 0;
  const refused = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--only", "standup-window-lookup", "--repeat", "1"], allowDirty: false });
  if (dirty) {
    assert.equal(refused.code, 2, refused.stdout);
    assert.match(refused.stderr, /Invalid run: the working tree has uncommitted changes at [0-9a-f]{40}\. Commit first, or pass --allow-dirty/);
    assert.equal(refused.reportPath, undefined);
    assert.equal(endpoint.requests.length, 0);
  } else {
    assert.equal(refused.code, 1, refused.stderr);
    assert.equal((await readRecord(refused.reportPath!)).dirty, false);
  }
});

test("benchmark/compare.ts accepts two owner records without change", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const baseline = await runOwner({ baseUrl: endpoint.baseUrl, out: join(out, "baseline"), args: ["--only", "ask-before-clearing-out,missing-spec-input", "--repeat", "2", "--label", "capture"] });
  const again = await runOwner({ baseUrl: endpoint.baseUrl, out: join(out, "again"), args: ["--only", "ask-before-clearing-out,missing-spec-input", "--repeat", "2", "--label", "same"] });
  assert.equal(baseline.code, 0, baseline.stderr);
  assert.equal(again.code, 0, again.stderr);
  const same = await compareFiles({ baseline: baseline.reportPath!, run: again.reportPath! });
  assert.equal(same.comparison.decision, "NO_CHANGE");
  assert.deepEqual(same.comparison.tasks.map((entry) => entry.taskId), ["ask-before-clearing-out", "missing-spec-input"]);
  // A record whose samples all passed against the all-failed baseline is an
  // improvement on every task; the paired interval sits above zero.
  // 一份所有样本都通过的记录相对全部失败的基线，在每个任务上都是改进；配对区间落在零以上。
  const improved = structuredClone(same.run);
  for (const sample of improved.records) sample.passed = true;
  const improvedPath = join(out, "improved.json");
  await writeFile(improvedPath, JSON.stringify(improved), "utf8");
  const better = await compareFiles({ baseline: baseline.reportPath!, run: improvedPath });
  assert.equal(better.comparison.decision, "IMPROVEMENT");
  // The runner's own --baseline path refuses a record of another task set.
  // 运行器自己的 --baseline 路径拒绝另一个任务集的记录。
  const mixed = await runOwner({ baseUrl: endpoint.baseUrl, out: join(out, "mixed"), args: ["--only", "missing-spec-input", "--repeat", "2", "--baseline", baseline.reportPath!] });
  assert.equal(mixed.code, 2, mixed.stdout);
  assert.match(mixed.stderr, /tasks differ: only in baseline \[ask-before-clearing-out\]/);
});

test("the smoke suite is one task per area and every task names an existing fixture", async () => {
  const smoke = tasksForSuite("smoke");
  assert.deepEqual([...new Set(smoke.map((task) => task.area))].sort(), ["A", "B", "C", "D", "E", "F"]);
  assert.equal(smoke.length, 6);
  assert.ok(OWNER_TASKS.length >= 12 && OWNER_TASKS.length <= 16, `${OWNER_TASKS.length} tasks`);
  for (const ownerTask of OWNER_TASKS) {
    assert.ok((await stat(join(fixtures, ownerTask.fixture))).isDirectory(), `${ownerTask.id}: fixture ${ownerTask.fixture} is missing`);
    assert.ok(ownerTask.prompt.includes("{workspace}") || ownerTask.previousTurn !== undefined, `${ownerTask.id} names no workspace`);
  }
  assert.equal(tasksForSuite("full").length, OWNER_TASKS.length);
});

test("the runner replays a fixture's git history and seeds the clone home (memory, earlier turn, agent-tools mcp.json)", async (t) => {
  const root = await temporaryDirectory(t);
  const workspacePath = join(root, "cli-repo");
  await cp(join(fixtures, "cli-repo"), workspacePath, { recursive: true });
  await initFixtureGit(workspacePath);
  const log = (await execFileAsync("git", ["log", "--format=%s"], { cwd: workspacePath })).stdout.trim().split("\n");
  assert.deepEqual(log, ["CHK-7103 移除 --verbose 参数（README 还没同步）", "CHK-7102 增加 --json 输出模式", "CHK-7101 初始化 cli-repo：parseArgs（--quiet、--verbose）、README 与测试"]);
  // Every commit changed what its message says: the overlay directories give
  // the earlier versions of the two files the history is about.
  // 每次提交都改了说明里所说的东西：叠加目录提供了历史所关乎的两个文件的早期版本。
  const stat = async (revision: string): Promise<string[]> => (await execFileAsync("git", ["show", "--stat", "--format=", revision], { cwd: workspacePath })).stdout.split("\n").filter((line) => line.includes("|")).map((line) => line.trim().split(/\s+/)[0]!);
  assert.deepEqual(await stat("HEAD"), ["src/cli.js", "test/cli.test.js"]);
  assert.deepEqual(await stat("HEAD~1"), ["src/cli.js", "test/cli.test.js"]);
  assert.deepEqual(await stat("HEAD~2"), [".gitignore", "README.md", "package.json", "src/cli.js", "test/cli.test.js"]);
  assert.equal((await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: workspacePath })).stdout, "", "the manifest and overlays leave nothing behind");
  await assert.rejects(stat(join(workspacePath, "commits.json")));
  await assert.rejects(stat(join(workspacePath, "history")));
  assert.equal(await readFile(join(workspacePath, "src", "cli.js"), "utf8"), await readFile(join(fixtures, "cli-repo", "src", "cli.js"), "utf8"), "HEAD's tree is the fixture");
  const headVersion = (await execFileAsync("git", ["show", "HEAD~2:src/cli.js"], { cwd: workspacePath })).stdout;
  assert.match(headVersion, /--verbose/, "the initial commit's parseArgs still accepted --verbose");
  assert.doesNotMatch(headVersion, /--json/, "the initial commit's parseArgs had no --json yet");

  const home = join(root, "home");
  await seedCloneHome(OWNER_TASKS.find((candidate) => candidate.id === "commit-history-via-agent-tools")!, home, workspacePath);
  const config = parseMcpConfig(JSON.parse(await readFile(join(home, "mcp.json"), "utf8")));
  assert.deepEqual(config.errors, []);
  assert.equal(config.servers.length, 1);
  assert.equal(config.servers[0]!.id, AGENT_TOOLS_SERVER_ID);
  assert.ok(config.servers[0]!.tools!.some((tool) => tool.name === "git_log" && tool.risk === "read"));
  assert.equal(config.servers[0]!.command, process.execPath);

  const kebab = OWNER_TASKS.find((candidate) => candidate.id === "standing-kebab-filename")!;
  const memoryHome = join(root, "memory-home");
  await seedCloneHome(kebab, memoryHome, workspacePath);
  const authored = await new GovernedMemorySource(memoryHome).ownerAuthored();
  assert.equal(authored.length, 2);
  assert.ok(authored.every((entry) => entry.sourceRunId === "owner" && entry.type === "preference"));
  const ledger = await readFile(join(memoryHome, "main-agent-turns.jsonl"), "utf8").catch(() => "");
  assert.equal(ledger, "", "a task without an earlier turn writes no ledger row");
  const digest = OWNER_TASKS.find((candidate) => candidate.id === "continue-digest-series")!;
  const turnHome = join(root, "turn-home");
  await seedCloneHome(digest, turnHome, workspacePath);
  const turns = (await readFile(join(turnHome, "main-agent-turns.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { text: string; status: string; conversationId: string });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.status, "completed");
  assert.equal(turns[0]!.conversationId, "main-agent-conversation");
  assert.ok(turns[0]!.text.includes(workspacePath), "the seed's {workspace} is substituted with the sample's copy");
});

test("the bundled agent-tools server starts from a test and answers git_log over stdio", async (t) => {
  const root = await temporaryDirectory(t);
  const workspacePath = join(root, "cli-repo");
  await cp(join(fixtures, "cli-repo"), workspacePath, { recursive: true });
  await initFixtureGit(workspacePath);
  const client = new McpClient({ servers: [agentToolsServer({ workspace: workspacePath, serverPath: agentToolsServerSource() })] });
  t.after(() => client.close());
  const tools = await client.listTools(AGENT_TOOLS_SERVER_ID);
  assert.ok(tools.some((tool) => tool.name === "git_log"), tools.map((tool) => tool.name).join(", "));
  const result = await client.callTool(AGENT_TOOLS_SERVER_ID, "git_log", { path: workspacePath, limit: 3 });
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /CHK-7101/);
  assert.match(result.text, /CHK-7103/);
});
