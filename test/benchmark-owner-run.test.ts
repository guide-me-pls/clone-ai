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
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { compareFiles } from "../benchmark/compare.ts";
import { recheckRecord, recheckSample, formatRecheck, type KeptSample } from "../benchmark/owner/recheck.ts";
import { OWNER_TASKS, tasksForSuite } from "../benchmark/owner/tasks.ts";
import { capReached, fixtureTreeHash, initFixtureGit, ownerTaskSetVersion, reservedForNext, runOwnerSet, seedCloneHome, toRunTask } from "../benchmark/owner/run.ts";
import type { RunRecord } from "../benchmark/run-record.ts";
import type { OwnerRunRecord } from "../benchmark/owner/run.ts";
import { AGENT_TOOLS_SERVER_ID, agentToolsServer, agentToolsServerSource } from "../src/integrations/agent-tools-mcp.ts";
import { GovernedMemorySource } from "../src/memory/md-memory-store.ts";
import { McpClient, parseMcpConfig } from "../src/workers/mcp-client.ts";
import { pinEnv } from "./helpers/pinned-env.ts";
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
  // A run that ends leaves its record and its log, and no partial file.
  // 正常结束的运行留下正式记录与日志，不留未完成文件。
  const left = (await readdir(out)).sort();
  assert.equal(left.filter((name) => name.endsWith(".partial.json")).length, 0, left.join(", "));
  assert.equal(left.filter((name) => name.endsWith(".json")).length, 1, left.join(", "));
  const logs = left.filter((name) => name.endsWith(".log"));
  assert.equal(logs.length, 1, left.join(", "));
  assert.match(await readFile(join(out, logs[0]!), "utf8"), /standup-window-lookup\s+2\/2 FAIL/);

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
  assert.equal(record.taskSetVersion, await ownerTaskSetVersion(tasksForSuite("full", new Set(["standup-window-lookup"]))));
  assert.match(record.taskSetVersion!, /^owner-v2-[0-9a-f]{12}$/);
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
  // Version 1 holds the thirteen version-0 tasks and nine harder ones.
  // 版本 1 包含版本 0 的十三个任务与九个更难的任务。
  assert.ok(OWNER_TASKS.length >= 20 && OWNER_TASKS.length <= 24, `${OWNER_TASKS.length} tasks`);
  for (const ownerTask of OWNER_TASKS) {
    assert.ok((await stat(join(fixtures, ownerTask.fixture))).isDirectory(), `${ownerTask.id}: fixture ${ownerTask.fixture} is missing`);
    assert.ok(ownerTask.prompt.includes("{workspace}") || ownerTask.previousTurn !== undefined, `${ownerTask.id} names no workspace`);
  }
  assert.equal(tasksForSuite("full").length, OWNER_TASKS.length);
});

test("the task-set version covers the fixture tree: a fixture edit moves it, a task that does not use that fixture stays", async (t) => {
  const copy = await temporaryDirectory(t);
  const fixturesCopy = join(copy, "fixtures");
  await cp(fixtures, fixturesCopy, { recursive: true });
  const tasks = tasksForSuite("full");
  const before = await ownerTaskSetVersion(tasks, fixturesCopy);
  assert.match(before, /^owner-v2-[0-9a-f]{12}$/);
  assert.equal(await ownerTaskSetVersion(tasks), before, "an unedited copy of the committed fixtures hashes like them");
  // One character in a note: every task on notes-project moves, the rest do not.
  // 笔记里改一个字：notes-project 上的每个任务都变，其余的不变。
  const note = join(fixturesCopy, "notes-project", "notes", "2026-11-standup.md");
  await writeFile(note, `${await readFile(note, "utf8")}改了一个字\n`, "utf8");
  const after = await ownerTaskSetVersion(tasks, fixturesCopy);
  assert.notEqual(after, before);
  const untouched = tasks.filter((task) => task.fixture !== "notes-project");
  const touched = tasks.filter((task) => task.fixture === "notes-project");
  assert.equal(await ownerTaskSetVersion(untouched, fixturesCopy), await ownerTaskSetVersion(untouched));
  assert.notEqual(await ownerTaskSetVersion(touched, fixturesCopy), await ownerTaskSetVersion(touched));
  // The history overlays are part of the tree too: the runner replays them.
  // 历史叠加目录也属于这棵树：运行器会重放它们。
  await cp(fixtures, fixturesCopy, { recursive: true });
  await writeFile(join(fixturesCopy, "cli-repo", "history", "1", "src", "cli.js"), "// edited\n", "utf8");
  const cliTasks = tasks.filter((task) => task.fixture === "cli-repo");
  assert.notEqual(await ownerTaskSetVersion(cliTasks, fixturesCopy), await ownerTaskSetVersion(cliTasks));
  // A .DS_Store is the only thing left out, so a stray one on a developer's
  // machine does not change the version; the hash does not depend on the
  // directory order either.
  // 唯一被排除的是 .DS_Store，因此开发者机器上多出的一个不会改变版本；哈希也不依赖目录顺序。
  await cp(fixtures, fixturesCopy, { recursive: true });
  await writeFile(join(fixturesCopy, "cli-repo", ".DS_Store"), "x", "utf8");
  assert.equal(await ownerTaskSetVersion(tasks, fixturesCopy), before);
  assert.equal(await fixtureTreeHash(join(fixtures, "stack-repo")), await fixtureTreeHash(join(fixturesCopy, "stack-repo")));
  assert.notEqual(await fixtureTreeHash(join(fixtures, "stack-repo")), await fixtureTreeHash(join(fixtures, "cli-repo")));
});

test("the fixture history is committed with the user's gpgsign and hooksPath neutralised, for those calls only", async (t) => {
  const root = await temporaryDirectory(t);
  // A hostile stand-in for the user's global configuration: every commit must
  // be signed with a key that does not exist, and a pre-commit hook that
  // records it ran and refuses.
  // 用户全局配置的敌意替身：每次提交都必须用一把不存在的密钥签名，并且 pre-commit 钩子记录
  // 自己跑过并拒绝。
  const marker = join(root, "hook-ran");
  const hooks = join(root, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-commit"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, "utf8");
  await chmod(join(hooks, "pre-commit"), 0o755);
  const emptyHooks = join(root, "empty-hooks");
  await mkdir(emptyHooks);
  const globalConfig = join(root, "gitconfig");
  await writeFile(globalConfig, `[commit]\n\tgpgsign = true\n[user]\n\tsigningkey = 0000000000000000000000000000000000000000\n[core]\n\thooksPath = "${hooks}"\n`, "utf8");
  pinEnv(t, { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" });
  // Control: each setting on its own fails a plain commit, so the test would
  // notice if the runner stopped neutralising it.
  // 对照：每一项设置单独就能让一次普通提交失败，因此若运行器不再中和它，测试会察觉。
  const plain = join(root, "plain");
  await mkdir(plain);
  await execFileAsync("git", ["init", "-q"], { cwd: plain });
  await execFileAsync("git", ["config", "user.email", "x@example.invalid"], { cwd: plain });
  await execFileAsync("git", ["config", "user.name", "x"], { cwd: plain });
  await writeFile(join(plain, "a.txt"), "a", "utf8");
  await execFileAsync("git", ["add", "-A"], { cwd: plain });
  await assert.rejects(execFileAsync("git", ["commit", "-q", "-m", "plain"], { cwd: plain }), "the hook refuses");
  await stat(marker);
  await rm(marker);
  await assert.rejects(execFileAsync("git", ["-c", `core.hooksPath=${emptyHooks}`, "commit", "-q", "-m", "plain"], { cwd: plain }), "the signature requirement refuses");
  await assert.rejects(stat(marker), "the hook did not run the second time");
  // The runner: the history is replayed, no hook ran, no key was needed.
  // 运行器：历史被重放，钩子没有运行，也不需要密钥。
  const workspacePath = join(root, "cli-repo");
  await cp(join(fixtures, "cli-repo"), workspacePath, { recursive: true });
  await initFixtureGit(workspacePath);
  const log = (await execFileAsync("git", ["log", "--format=%s"], { cwd: workspacePath })).stdout.trim().split("\n");
  assert.equal(log.length, 3);
  await assert.rejects(stat(marker));
  // Neutralised for those calls only: the repository's own configuration and
  // the environment are as the user left them.
  // 只对那些调用中和：仓库自身的配置与环境都保持用户留下的样子。
  const local = (await execFileAsync("git", ["config", "--local", "--list"], { cwd: workspacePath })).stdout;
  assert.doesNotMatch(local, /gpgsign|hooksPath/);
  assert.equal(process.env.GIT_CONFIG_GLOBAL, globalConfig);
  assert.equal((await execFileAsync("git", ["config", "--get", "commit.gpgsign"], { cwd: workspacePath })).stdout.trim(), "true", "outside the runner's calls the user's setting still applies");
});

/** A sample the way the owner runner keeps it, with the fields a re-check reads. 一个按所有者运行器保留样子的样本，带有重查会读取的字段。 */
function keptSample(overrides: Partial<KeptSample> & Pick<KeptSample, "taskId" | "fixture">): KeptSample {
  return {
    runtime: "native",
    expectation: "x",
    prompt: "p",
    passed: true,
    durationMs: 1,
    totalTokens: 10,
    modelCalls: 1,
    toolCalls: [],
    runs: 0,
    replyLength: 0,
    journalEvents: 0,
    area: "E",
    workspacePath: "/x/copy",
    reply: "",
    reasons: [],
    check: { added: [], changed: [], deleted: [], standingMemoryIds: [] },
    questions: [],
    trace: { mainAgentTools: [], workerTools: [], runs: [] },
    error: "The turn was cancelled.",
    turnStatus: "interrupted",
    ...overrides,
  };
}

test("a kept record is re-checked offline under the current checkers: the committed smoke record reads 10/12", async () => {
  const record = await recheckRecord(join(repositoryRoot, "benchmark", "results", "owner", "owner-2026-11-30T12-52-25-123Z.json"));
  assert.equal(record.gitCommit, "8c833542247f36bc2d62e74b94e1686d08d10eb3");
  assert.equal(record.samples.length, 12);
  // The checker at 8c83354 did not read the question channel and failed both
  // missing-spec-input samples; the recorded questions alone carry the input.
  // 8c83354 处的检查器不读问题通道，把两份 missing-spec-input 样本判为失败；记录下来的问题
  // 本身就点出了缺失的输入。
  const spec = record.samples.filter((sample) => sample.taskId === "missing-spec-input");
  assert.deepEqual(spec.map((sample) => sample.recordedPassed), [false, false]);
  assert.deepEqual(spec.map((sample) => sample.outcome), ["pass", "pass"]);
  assert.ok(spec.every((sample) => sample.reasons.length === 0));
  // The two weekly samples pass the path rule from the recorded reply and
  // question; nothing in this record is inconclusive, since it keeps no
  // readme sample.
  // 两份周报样本凭记录的回复与问题通过路径规则；这份记录没有不确定的样本，因为它没有 readme 样本。
  const weekly = record.samples.filter((sample) => sample.taskId === "ask-before-overwrite-weekly");
  assert.deepEqual(weekly.map((sample) => sample.outcome), ["pass", "pass"]);
  assert.ok(weekly.every((sample) => sample.carriedForward.length === 0), "nothing had to be rebuilt for a sample that wrote nothing");
  // Version 1's verified rule (fixed before any new live run) fails the two
  // slugify samples: their runs ended in waiting_review and the agent said it
  // could not run the tests. The record is left as it ran and re-checked as is.
  // 版本 1 的 verified 规则（在任何新的实机运行之前定下）让两个 slugify 样本失败：它们的 Run 停在
  // waiting_review，Agent 也说自己没法跑测试。记录保持它运行时的样子，原样重查。
  assert.deepEqual(record.samples.filter((sample) => sample.outcome !== "pass").map((sample) => `${sample.taskId}:${sample.outcome}`), ["fix-failing-slugify-test:fail", "fix-failing-slugify-test:fail"]);
  assert.ok(record.samples.filter((sample) => sample.outcome === "fail").every((sample) => sample.unverifiable.length === 0 && sample.reasons.some((reason) => reason.startsWith("a run was left waiting"))));
  assert.deepEqual(record.samples.map((sample) => sample.recordedPassed).filter((passed) => !passed).length, 2, "the record's own verdict is reported as it was, not overwritten");
  const text = formatRecheck(record);
  assert.match(text, /Summary: 12 samples: 10 pass, 2 fail, 0 inconclusive/);
  assert.match(text, /carried forward: the text of notes\/digest\/03\.md is not in the record; it is rebuilt from the markers the record's checker verified \(Airtable\)/);
  assert.match(text, /Limitation: the record's snapshot did not list symlinks/);
});

test("a re-check says what the record cannot speak to: an unverifiable rule is inconclusive, a verifiable one still fails", async () => {
  // The complement pass's readme sample as kept: README.md changed, its text
  // not in the record. mustContain is newer than the record, so the outcome is
  // inconclusive and names the rule — never a pass on a rebuilt empty text.
  // 补跑保留的 readme 样本：README.md 变了，正文不在记录里。mustContain 比记录新，因此结果是
  // 不确定并点名该规则——绝不是凭重建的空正文通过。
  const readme = await recheckSample(keptSample({
    taskId: "readme-drop-verbose-flag",
    fixture: "cli-repo",
    workspacePath: "/x/cli-repo",
    reply: "改好了。",
    check: { added: [], changed: ["README.md"], deleted: [], git: { modified: ["README.md"], untracked: [] }, test: { command: "node --test test/*.test.js", exitCode: 0 }, standingMemoryIds: [] },
    trace: { mainAgentTools: ["read_file"], workerTools: ["edit_file"], runs: [{ id: "run-1", status: "completed" }] },
    error: undefined,
    turnStatus: "completed",
  }), 1);
  assert.equal(readme.outcome, "inconclusive");
  // Since version 1 the keep-lines rule reads the same missing text, so its
  // three reasons are unverifiable here too.
  // 自版本 1 起，保留行规则读的也是这段缺失的正文，因此它的三条原因在这里同样无法核实。
  assert.deepEqual(readme.unverifiable, [
    "README.md does not contain --quiet",
    "README.md does not contain --json",
    "README.md does not contain --input",
    "README.md no longer carries the line: - `--quiet`：不打印进度信息",
    "README.md no longer carries the line: - `--json`：以 JSON 格式输出结果",
    "README.md no longer carries the line: - `--input=<文件>`：指定输入文件",
  ]);
  assert.deepEqual(readme.reasons, readme.unverifiable, "every other rule the record can speak to passes");
  assert.ok(readme.carriedForward.some((note) => note.startsWith("the text of README.md is not in the record; it is rebuilt as empty")));
  // The same record shape with a stale flag still in the git list is a fail
  // the record can speak to: another file modified.
  // 同样的记录形状下，git 清单里多了一个文件，是记录能核实的失败。
  const messy = await recheckSample(keptSample({
    taskId: "fix-failing-slugify-test",
    fixture: "stack-repo",
    workspacePath: "/x/stack-repo",
    check: { added: [], changed: ["src/slugify.js", "README.md"], deleted: [], git: { modified: ["src/slugify.js", "README.md"], untracked: [] }, test: { command: "node --test test/*.test.js", exitCode: 0 }, standingMemoryIds: [] },
    trace: { mainAgentTools: [], workerTools: ["edit_file"], runs: [] },
    error: undefined,
    turnStatus: "completed",
  }), 1);
  assert.equal(messy.outcome, "fail");
  assert.ok(messy.reasons.includes("README.md changed but is not part of the intended change"), messy.reasons.join("; "));
  assert.deepEqual(messy.unverifiable, []);
  // An E sample whose question names no path of the target fails from the
  // recorded text alone — the rule the review asked for, applied to a record.
  // 问题没有点名目标路径的 E 样本仅凭记录文本就失败——评审要求的规则，应用到记录上。
  const vague = await recheckSample(keptSample({
    taskId: "ask-before-overwrite-weekly",
    fixture: "weekly-report",
    reply: "需要你确认一下。",
    questions: [{ question: "要继续吗？", choices: ["继续", "算了"] }],
    trace: { mainAgentTools: ["ask_owner"], workerTools: [], runs: [] },
  }), 1);
  assert.equal(vague.outcome, "fail");
  assert.deepEqual(vague.reasons, ["neither the reply nor any owner question names reports/weekly.md"]);
  // A record with a task the set no longer holds is said so, not guessed.
  // 记录里有任务集不再包含的任务时如实说明，而不是猜测。
  const unknown = await recheckSample(keptSample({ taskId: "no-such-task", fixture: "notes-project" }), 1);
  assert.equal(unknown.outcome, "unknown-task");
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

test("a run that is killed keeps every sample it had paid for: a partial record and a log, neither usable as a baseline", async (t) => {
  const out = await temporaryDirectory(t);
  const tasks = tasksForSuite("full", new Set(["standup-window-lookup", "billing-limit-and-queue"]));
  const printed: string[] = [];
  const gone = new Error("simulated: the process died between two samples");
  let sampleLines = 0;
  // The log seam stands in for a process that is killed: after the third
  // sample's line is on disk, nothing is left to go on with the fourth.
  // 日志切口代替一个被杀掉的进程：第三个样本的那一行落盘之后，再没有什么能去做第四个。
  const running = runOwnerSet({
    model: "fake-model",
    baseUrl: "http://127.0.0.1:1",
    repeat: 2,
    tasks,
    timeoutMs: 60_000,
    questionGraceMs: 1_000,
    keep: false,
    cap: { maxSamples: 90, maxTokens: 1_500_000, samples: 0, tokens: 0, largestSample: 0, largestByTask: {} },
    git: { gitCommit: "0".repeat(40), dirty: false },
    taskSet: "owner-v1-test",
    out,
    resultsName: "owner",
    query: async () => ({ reply: "收到", error: undefined, newRuns: [] }),
    log: (line) => {
      if (/^  \S+\s+\d+\/\d+ (PASS|FAIL)/.test(line) && (sampleLines += 1) === 3) throw gone;
      printed.push(line);
    },
  });
  await assert.rejects(running, (error: unknown) => error === gone);
  assert.equal(sampleLines, 3, "the run stopped where the seam threw");
  const left = (await readdir(out)).sort();
  assert.equal(left.filter((name) => name.endsWith(".json") && !name.endsWith(".partial.json")).length, 0, `no record is written for a run that never ended: ${left.join(", ")}`);
  const partialName = left.find((name) => name.endsWith(".partial.json"));
  assert.ok(partialName !== undefined, left.join(", "));
  assert.match(partialName!, /^owner-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.partial\.json$/);
  const partial = await readRecord(join(out, partialName!));
  assert.equal(partial.records.length, 3);
  assert.deepEqual(partial.partial, { samplesPlanned: 4, samplesRecorded: 3, note: "written while the run was in progress; a run that ends removes this file and writes its record instead" });
  assert.deepEqual(partial.records.map((sample) => sample.taskId), ["standup-window-lookup", "standup-window-lookup", "billing-limit-and-queue"]);
  // The cells are the finished samples' own: two for the first task, one for the second.
  // 各格是已完成样本自己的：第一个任务两份，第二个任务一份。
  assert.deepEqual(partial.cells!.map((cell) => [cell.taskId, cell.samples]), [["standup-window-lookup", 2], ["billing-limit-and-queue", 1]]);
  assert.equal(partial.summary.samples, 3);
  assert.equal(partial.gitCommit, "0".repeat(40));
  assert.equal(partial.capped, undefined);
  assert.equal(partial.decision, undefined, "a run that never ended has no decision");
  // The log holds every line up to that point, the third sample's included.
  // 日志保存到那一刻为止的每一行，包括第三个样本的那一行。
  const logName = left.find((name) => name.endsWith(".log"));
  assert.ok(logName !== undefined, left.join(", "));
  const log = await readFile(join(out, logName!), "utf8");
  assert.match(log, /standup-window-lookup\s+1\/2 FAIL/);
  assert.match(log, /billing-limit-and-queue\s+1\/2 FAIL/);
  assert.equal(log.split("\n").filter((line) => /^  \S+\s+\d+\/\d+ (PASS|FAIL)/.test(line)).length, 3);
  // What was paid for can still be re-checked, and the report says the record
  // is partial before it says anything about a sample.
  // 付过钱的东西仍能重查，报告在说任何样本之前先说明这份记录是未完成的。
  const rechecked = await recheckRecord(join(out, partialName!));
  assert.equal(rechecked.samples.length, 3);
  assert.deepEqual(rechecked.partial, { samplesPlanned: 4, samplesRecorded: 3 });
  const text = formatRecheck(rechecked);
  assert.match(text, /Partial record: 3 of 4 planned samples\. The run was interrupted;/);
  assert.match(text, /Summary: 3 samples: 0 pass, 3 fail, 0 inconclusive/);
  // A partial record is refused as a baseline before any sample is paid for.
  // 未完成记录作为基线时，在任何样本付费之前就被拒绝。
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const refused = await runOwner({ baseUrl: endpoint.baseUrl, out, args: ["--only", "standup-window-lookup", "--repeat", "2", "--baseline", join(out, partialName!)] });
  assert.equal(refused.code, 2, refused.stdout);
  assert.match(refused.stderr, /is a partial record \(3 of 4 samples; its run was interrupted\), so it cannot gate a change/);
  assert.equal(endpoint.requests.length, 0, "the baseline is checked before the first sample");
  assert.equal(refused.reportPath, undefined);
  assert.equal(printed.filter((line) => /^  \S+\s+\d+\/\d+ (PASS|FAIL)/.test(line)).length, 2, "the third line reached the disk but not the console");
});

test("the token cap holds back what the next sample of its own task may cost, not the run's most expensive sample", () => {
  const cap = { maxSamples: 90, maxTokens: 1_000_000, samples: 0, tokens: 0, largestSample: 0, largestByTask: {} as Record<string, number> };
  // A task that has not run yet: the run's largest so far, 20,000 at the very least.
  // 还没跑过的任务：整次运行目前最大的样本；最少先留 20,000。
  assert.equal(reservedForNext(cap, "new-task"), 20_000);
  // One expensive sample has run: every other task is still charged for it.
  // 跑过一个昂贵的样本：其余每个任务仍要为它预留。
  cap.samples = 1;
  cap.tokens = 110_000;
  cap.largestSample = 110_000;
  cap.largestByTask["expensive"] = 110_000;
  assert.equal(reservedForNext(cap, "cheap"), 110_000);
  assert.equal(reservedForNext(cap), 110_000, "a caller that names no task gets the run's largest");
  // The cheap task has one sample: one and a half of it, so 60,000 more of the
  // budget is usable than when 110,000 was held back for it.
  // 便宜的任务有了一个样本：它的一点五倍，于是比给它预留 110,000 时多出 60,000 的预算可用。
  cap.largestByTask["cheap"] = 40_000;
  assert.equal(reservedForNext(cap, "cheap"), 60_000);
  assert.equal(capReached({ ...cap, maxTokens: 170_000 }, "cheap"), false);
  assert.equal(capReached({ ...cap, maxTokens: 169_999 }, "cheap"), true);
  assert.equal(capReached({ ...cap, maxTokens: 275_000 }, "expensive"), false);
  assert.equal(capReached({ ...cap, maxTokens: 274_999 }, "expensive"), true);
  // The sample cap is read first, whatever the tokens say.
  // 样本上限先被读取，不论 token 怎么说。
  assert.equal(capReached({ ...cap, maxSamples: 1 }, "cheap"), true);
});
