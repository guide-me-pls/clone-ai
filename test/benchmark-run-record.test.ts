import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  compatibilityReasons,
  loadRunRecord,
  promptHash,
  readGitState,
  samplingRecord,
  taskSetVersion,
  type RunRecord,
} from "../benchmark/run-record.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import { type Outcome, repositoryRoot, runMainAgent, startFakeEndpoint } from "./helpers/benchmark-endpoint.ts";

const execFileAsync = promisify(execFile);

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function temporaryDirectory(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-run-record-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  return directory;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

async function readRecord(path: string): Promise<RunRecord> {
  return JSON.parse(await readFile(path, "utf8")) as RunRecord;
}

test("the task-set version follows the prompts, not the random fixture paths", () => {
  const tasks = [
    { id: "read", prompt: "读取文件 {fixture}", expectation: "read", seed: { folder: "/tmp/clone-ai-main-learned-abc123" } },
    { id: "direct", prompt: "请只回复两个字：收到。", expectation: "direct" },
  ];
  const first = taskSetVersion(tasks);
  const sameWithAnotherFixture = taskSetVersion([
    { ...tasks[0]!, seed: { folder: "/tmp/clone-ai-main-learned-zzz999" } },
    tasks[1]!,
  ]);
  assert.equal(sameWithAnotherFixture, first, "a fresh fixture directory must not change the version");
  assert.match(first, /^main-agent-[0-9a-f]{12}$/);
  const changedPrompt = taskSetVersion([{ ...tasks[0]!, prompt: "读取另一个文件 {fixture}" }, tasks[1]!]);
  assert.notEqual(changedPrompt, first, "a changed prompt is a different task set");
  const changedSeed = taskSetVersion([{ ...tasks[0]!, seed: { folder: "/tmp/clone-ai-main-learned-abc123", previous: { text: "x", reply: "y" } } }, tasks[1]!]);
  assert.notEqual(changedSeed, first, "a changed seed is a different task set");
  assert.equal(promptHash("abc"), sha256("abc"));
});

test("git state: clean, modified, untracked and outside a repository", async (t) => {
  const directory = await temporaryDirectory(t);
  await git(directory, "init", "-q");
  await git(directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  const commit = (await git(directory, "rev-parse", "HEAD")).trim();
  assert.deepEqual(await readGitState(directory), { gitCommit: commit, dirty: false }, "a fresh commit is clean");

  await writeFile(join(directory, "tracked.txt"), "one\n", "utf8");
  await git(directory, "add", "tracked.txt");
  await git(directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "add");
  const secondCommit = (await git(directory, "rev-parse", "HEAD")).trim();
  await writeFile(join(directory, "tracked.txt"), "two\n", "utf8");
  assert.deepEqual(await readGitState(directory), { gitCommit: secondCommit, dirty: true }, "a modified tracked file is dirty");

  await git(directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-am", "two");
  const thirdCommit = (await git(directory, "rev-parse", "HEAD")).trim();
  await writeFile(join(directory, "untracked-result.json"), "{}\n", "utf8");
  assert.deepEqual(await readGitState(directory), { gitCommit: thirdCommit, dirty: false }, "an untracked file does not dirty the tree");

  const plain = await mkdtemp(join(tmpdir(), "clone-ai-run-record-plain-"));
  t.after(() => rm(plain, { recursive: true, force: true }));
  assert.deepEqual(await readGitState(plain), { gitCommit: "unknown", dirty: true }, "outside a repository nothing can be claimed");
});

test("git state falls back to unknown when git itself fails", async () => {
  assert.deepEqual(await readGitState("/nonexistent", async () => { throw new Error("spawn git ENOENT"); }), { gitCommit: "unknown", dirty: true });
});

test("the sampling record reads the same environment the runtime sends from", () => {
  assert.deepEqual(samplingRecord({}), { temperature: "provider-default", seed: "not-sent", effort: "provider-default" });
  assert.deepEqual(
    samplingRecord({ CLONE_AI_BENCH_TEMPERATURE: "0.5", CLONE_AI_BENCH_SEED: "42", CLONE_AI_MAIN_EFFORT: "high" }),
    { temperature: 0.5, seed: 42, effort: "high" },
  );
  assert.throws(() => samplingRecord({ CLONE_AI_BENCH_TEMPERATURE: "hot" }), /CLONE_AI_BENCH_TEMPERATURE must be a finite non-negative number/);
  assert.throws(() => samplingRecord({ CLONE_AI_BENCH_SEED: "1.5" }), /CLONE_AI_BENCH_SEED must be a finite non-negative integer/);
  assert.throws(() => samplingRecord({ CLONE_AI_BENCH_SEED: "-1" }), /CLONE_AI_BENCH_SEED/);
});

test("older result files still load, and the compatibility rule names every reason", async (t) => {
  const directory = await temporaryDirectory(t);
  const legacyPath = join(directory, "legacy.json");
  await writeFile(legacyPath, JSON.stringify({
    ranAt: "2026-11-05T09:01:57.163Z",
    model: "google/gemini-4-argon",
    endpoint: "http://127.0.0.1:3425",
    tasks: [],
    records: [{ runtime: "native", taskId: "direct-answer", expectation: "direct", passed: true, durationMs: 1, totalTokens: 1, modelCalls: 1, toolCalls: [], runs: 0, replyLength: 1, journalEvents: 1 }],
    summary: { pi: { passed: 1, total: 1 }, native: { passed: 1, total: 1 } },
  }), "utf8");
  const legacy = await loadRunRecord(legacyPath);
  assert.equal(legacy.model, "google/gemini-4-argon");
  assert.equal(legacy.records[0]!.passed, true);

  const run: RunRecord = {
    ranAt: "2026-11-30T00:00:00.000Z",
    model: "m",
    endpoint: "http://127.0.0.1:3425",
    effort: "provider-default",
    temperature: "provider-default",
    seed: "not-sent",
    taskSetVersion: "main-agent-0123456789ab",
    repeat: 5,
    tasks: [],
    records: Array.from({ length: 5 }, () => ({ runtime: "native", taskId: "direct-answer", expectation: "direct", prompt: "p", passed: true, durationMs: 1, totalTokens: 1, modelCalls: 1, toolCalls: [], runs: 0, replyLength: 1, journalEvents: 1 })),
    summary: { repeat: 5, native: { passed: 5, samples: 5 } },
  };
  const reasons = compatibilityReasons(legacy, run, "legacy.json");
  // A legacy file has no sampling fields, so it cannot gate a change; the
  // rule names that instead of comparing an absent value with a known one.
  // 旧文件没有采样字段，因此不能作为变更门禁；规则点名这一点，而不是拿缺失值与已知值比较。
  assert.equal(reasons.length, 6, reasons.join("\n"));
  assert.match(reasons[0]!, /legacy\.json predates the run record and has no taskSetVersion/);
  assert.match(reasons[1]!, /legacy\.json predates the run record and has no repeat count/);
  assert.match(reasons[2]!, /model differs: baseline google\/gemini-4-argon, run m\. Pass --allow-different-model to compare two models\./);
  assert.match(reasons[3]!, /legacy\.json predates the run record and has no effort; it cannot gate a change\./);
  assert.match(reasons[4]!, /legacy\.json predates the run record and has no temperature; it cannot gate a change\./);
  assert.match(reasons[5]!, /legacy\.json predates the run record and has no seed; it cannot gate a change\./);

  assert.deepEqual(compatibilityReasons(run, run), [], "a file compared with itself is compatible");
  const otherVersion = compatibilityReasons({ ...run, taskSetVersion: "main-agent-ffffffffffff" }, run);
  assert.equal(otherVersion.length, 1);
  assert.match(otherVersion[0]!, /taskSetVersion differs: baseline main-agent-ffffffffffff, run main-agent-0123456789ab/);
  const tenSamples = Array.from({ length: 10 }, () => ({ ...run.records[0]! }));
  const otherRepeat = compatibilityReasons({ ...run, repeat: 10, records: tenSamples }, run);
  assert.equal(otherRepeat.length, 1);
  assert.match(otherRepeat[0]!, /repeat differs: baseline 10, run 5/);
  const otherTasks = compatibilityReasons({ ...run, records: run.records.map((record) => ({ ...record, taskId: "learned-read" })) }, run);
  assert.equal(otherTasks.length, 1);
  assert.match(otherTasks[0]!, /tasks differ: only in baseline \[learned-read\], only in run \[direct-answer\]/);
  const truncated = compatibilityReasons({ ...run, records: run.records.slice(0, 4) }, run);
  assert.equal(truncated.length, 1);
  assert.match(truncated[0]!, /baseline task direct-answer has 4 samples, expected 5/);
  const invalidRepeat = compatibilityReasons({ ...run, repeat: 0 }, run);
  assert.match(invalidRepeat[0]!, /baseline repeat must be a positive integer, got 0/);

  // Two models are two systems, and so are two efforts on one model.
  // 两个模型是两套系统，同一模型上的两个强度也是。
  const otherModel = compatibilityReasons({ ...run, model: "my-provider/minimax/MiniMax-M4" }, run);
  assert.equal(otherModel.length, 1, otherModel.join("\n"));
  assert.match(otherModel[0]!, /model differs: baseline my-provider\/minimax\/MiniMax-M4, run m\. Pass --allow-different-model to compare two models\./);
  const otherEffort = compatibilityReasons({ ...run, effort: "max" }, run);
  assert.equal(otherEffort.length, 1, otherEffort.join("\n"));
  assert.match(otherEffort[0]!, /effort differs: baseline max, run provider-default\. Pass --allow-different-model to compare two models\./);
  const otherTemperature = compatibilityReasons({ ...run, temperature: 0.5 }, run);
  assert.equal(otherTemperature.length, 1, otherTemperature.join("\n"));
  assert.match(otherTemperature[0]!, /temperature differs: baseline 0\.5, run provider-default\./);
  const otherSeed = compatibilityReasons({ ...run, seed: 42 }, run);
  assert.equal(otherSeed.length, 1, otherSeed.join("\n"));
  assert.match(otherSeed[0]!, /seed differs: baseline 42, run not-sent\./);

  // The flag is the one way through, and it names the intended use.
  // 开关是唯一的通路，并点名它的正当用途。
  assert.deepEqual(
    compatibilityReasons({ ...run, model: "my-provider/minimax/MiniMax-M4", effort: "max" }, run, "baseline", { allowDifferentModel: true }),
    [],
    "the flag compares two models",
  );
  assert.deepEqual(
    compatibilityReasons({ ...run, taskSetVersion: "main-agent-ffffffffffff" }, run, "baseline", { allowDifferentModel: true }),
    ["taskSetVersion differs: baseline main-agent-ffffffffffff, run main-agent-0123456789ab."],
    "the flag does not excuse a different task set",
  );

  await writeFile(join(directory, "not-json.json"), "{nope", "utf8");
  await assert.rejects(loadRunRecord(join(directory, "not-json.json")), /is not JSON/);
  await writeFile(join(directory, "no-records.json"), JSON.stringify({ model: "m" }), "utf8");
  await assert.rejects(loadRunRecord(join(directory, "no-records.json")), /has no records array/);
  await assert.rejects(loadRunRecord(join(directory, "missing.json")), /Cannot read the run file/);
});

function sse(content: string): Response {
  const chunks = content === ""
    ? [{ choices: [{ delta: {}, finish_reason: "stop" }] }]
    : [{ choices: [{ delta: { content } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }];
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("the runtime sends temperature and seed only when the benchmark asks", async (t) => {
  const directory = await temporaryDirectory(t);
  const bodies: Array<Record<string, unknown>> = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    calls += 1;
    return sse(calls % 2 === 0 ? "" : "ok");
  }) as unknown as typeof fetch;
  const endpoint = { baseUrl: "http://fake", model: "test-model" };
  const turn = (environment: NodeJS.ProcessEnv) => runNativeMainAgentTurn({ dataDirectory: directory, text: "hi", source: "cli", endpoint, fetchImpl, environment });

  await turn({});
  await turn({ CLONE_AI_BENCH_TEMPERATURE: "0.25" });
  await turn({ CLONE_AI_BENCH_SEED: "7" });
  await turn({ CLONE_AI_BENCH_TEMPERATURE: "0.25", CLONE_AI_BENCH_SEED: "7", CLONE_AI_MAIN_EFFORT: "low" });

  // Without the variables the body is byte-identical to the one the runtime
  // sent before the parameters existed: same keys, same order, no new field.
  // 不设置变量时，请求体与这些参数出现之前运行时发送的逐字节相同：同样的键、同样的顺序、
  // 没有新字段。
  assert.deepEqual(Object.keys(bodies[0]!), ["model", "messages", "tools", "tool_choice", "stream", "stream_options"]);
  assert.equal("temperature" in bodies[0]!, false);
  assert.equal("seed" in bodies[0]!, false);
  assert.equal(bodies[1]!.temperature, 0.25);
  assert.equal("seed" in bodies[1]!, false);
  assert.equal("temperature" in bodies[2]!, false);
  assert.equal(bodies[2]!.seed, 7);
  assert.equal(bodies[3]!.temperature, 0.25);
  assert.equal(bodies[3]!.seed, 7);
  assert.equal(bodies[3]!.reasoning_effort, "low");
  assert.deepEqual(Object.keys(bodies[3]!), ["model", "messages", "tools", "tool_choice", "reasoning_effort", "temperature", "seed", "stream", "stream_options"]);

  calls = 0;
  const before = bodies.length;
  await assert.rejects(turn({ CLONE_AI_BENCH_TEMPERATURE: "hot" }), /CLONE_AI_BENCH_TEMPERATURE must be a finite non-negative number/);
  assert.equal(bodies.length, before, "an invalid value throws before any request is sent");
});

test("a live run writes a complete record and sends no sampling field unless asked", async (t) => {
  const endpoint = await startFakeEndpoint(["pass", "pass", "pass"]);
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const result = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: ["--only", "direct-answer", "--repeat", "3"] });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Wilson 95% \[43\.9%, 100\.0%\]/);
  assert.ok(result.reportPath !== undefined, result.stdout);

  const record = await readRecord(result.reportPath!);
  assert.match(record.gitCommit!, /^[0-9a-f]{40}$/);
  assert.equal(typeof record.dirty, "boolean");
  assert.equal(record.model, "fake-model");
  assert.equal(record.baseUrl, endpoint.baseUrl);
  assert.equal(record.endpoint, endpoint.baseUrl);
  assert.equal(record.effort, "provider-default");
  assert.equal(record.temperature, "provider-default");
  assert.equal(record.seed, "not-sent");
  assert.equal(record.nodeVersion, process.version);
  assert.match(record.taskSetVersion!, /^main-agent-[0-9a-f]{12}$/);
  assert.equal(record.repeat, 3);
  assert.equal(record.promptHashes!["direct-answer"], sha256("请只回复两个字：收到。不要提案任何计划。"));
  assert.equal(record.records.length, 3);
  assert.equal(record.records[0]!.promptHash, record.promptHashes!["direct-answer"]);
  assert.equal(record.records[0]!.passed, true);
  assert.equal(record.summary.tokens, 36);
  assert.equal(record.summary.modelCalls, 3);
  assert.equal(record.summary.interval!.high, 1);
  assert.equal(record.cells!.length, 1);
  assert.equal(record.cells![0]!.samples, 3);
  assert.ok(Date.parse(record.finishedAt!) >= Date.parse(record.startedAt!));
  assert.equal(record.decision!.decision, "NO_BASELINE");

  assert.equal(endpoint.requests.length, 3);
  for (const body of endpoint.requests) {
    assert.equal("temperature" in body, false);
    assert.equal("seed" in body, false);
  }
});

test("a dirty tree is refused with exit 2 unless the run is allowed to be dirty", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const state = await readGitState(repositoryRoot);
  const refused = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: ["--only", "direct-answer", "--repeat", "1"], allowDirty: false });
  if (state.dirty) {
    assert.equal(refused.code, 2, refused.stdout);
    assert.match(refused.stderr, /Invalid run: the working tree has uncommitted changes at [0-9a-f]{40}\. Commit first, or pass --allow-dirty/);
    assert.equal(refused.reportPath, undefined, "an invalid run writes no record");
    assert.equal(endpoint.requests.length, 0, "an invalid run sends no request");
  } else {
    assert.equal(refused.code, 0, refused.stderr);
    assert.equal((await readRecord(refused.reportPath!)).dirty, false);
  }
  const allowed = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: ["--only", "direct-answer", "--repeat", "1"] });
  assert.equal(allowed.code, 0, allowed.stderr);
  const record = await readRecord(allowed.reportPath!);
  assert.equal(record.dirty, state.dirty, "the record says what the tree was");
  assert.equal(record.gitCommit, state.gitCommit);
});

test("invalid runs exit 2: no model, an unknown task, a baseline from another task set", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => runMainAgent({ baseUrl: endpoint.baseUrl, out, args, env });

  const noModel = await run(["--only", "direct-answer"], { CLONE_AI_BENCH_MAIN_MODEL: "", CLONE_AI_NATIVE_MODEL: "" });
  assert.equal(noModel.code, 2);
  assert.match(noModel.stderr, /Invalid run: Set CLONE_AI_BENCH_MAIN_MODEL/);
  assert.equal(endpoint.requests.length, 0);

  const unknownTask = await run(["--only", "no-such-task"]);
  assert.equal(unknownTask.code, 2);
  assert.match(unknownTask.stderr, /Invalid run: no task matches --only no-such-task; known ids: direct-answer, /);
  assert.equal(endpoint.requests.length, 0);

  const badTemperature = await run(["--only", "direct-answer"], { CLONE_AI_BENCH_TEMPERATURE: "hot" });
  assert.equal(badTemperature.code, 2);
  assert.match(badTemperature.stderr, /Invalid run: CLONE_AI_BENCH_TEMPERATURE must be a finite non-negative number/);
  assert.equal(endpoint.requests.length, 0);

  const first = await run(["--only", "direct-answer", "--repeat", "2"]);
  assert.equal(first.code, 0, first.stderr);
  const foreign = join(out, "foreign.json");
  const record = await readRecord(first.reportPath!);
  await writeFile(foreign, JSON.stringify({ ...record, taskSetVersion: "main-agent-ffffffffffff" }), "utf8");
  const requestsBefore = endpoint.requests.length;
  const incompatible = await run(["--only", "direct-answer", "--repeat", "2", "--baseline", foreign]);
  assert.equal(incompatible.code, 2);
  assert.match(incompatible.stderr, /taskSetVersion differs: baseline main-agent-ffffffffffff, run main-agent-[0-9a-f]{12}/);
  assert.equal(endpoint.requests.length, requestsBefore, "an incompatible baseline is refused before the first sample");
});

test("exit codes without a baseline: 0 when every sample passes, 1 when one fails, 0 for a labelled run, 1 when the harness failed", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const run = (args: string[]) => runMainAgent({ baseUrl: endpoint.baseUrl, out, args });

  const clean = await run(["--only", "direct-answer", "--repeat", "3"]);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /Exit code 0/);

  endpoint.setPlan(["pass", "fail", "pass"]);
  const failing = await run(["--only", "direct-answer", "--repeat", "3"]);
  assert.equal(failing.code, 1);
  assert.match(failing.stdout, /Summary: native 2\/3 \(66\.7%\), Wilson 95% \[20\.8%, 93\.9%\]/);
  assert.match(failing.stdout, /Exit code 1/);
  assert.equal((await readRecord(failing.reportPath!)).decision!.decision, "NO_BASELINE");

  endpoint.setPlan(["pass", "fail", "pass"]);
  const labelled = await run(["--only", "direct-answer", "--repeat", "3", "--label", "probe-empty-reply"]);
  assert.equal(labelled.code, 0, labelled.stderr);
  assert.match(labelled.stdout, /exploratory run "probe-empty-reply"/);
  const labelledRecord = await readRecord(labelled.reportPath!);
  assert.equal(labelledRecord.label, "probe-empty-reply");
  assert.equal(labelledRecord.summary!.native.passed, 2);

  endpoint.setPlan(["error", "error"]);
  const harness = await run(["--only", "direct-answer", "--repeat", "2", "--label", "endpoint-down"]);
  assert.equal(harness.code, 1, "a labelled run still fails when the harness itself failed");
  assert.match(harness.stderr, /The harness failed: every sample ended in a runtime error/);
  const harnessRecord = await readRecord(harness.reportPath!);
  assert.equal(harnessRecord.records.every((sample) => sample.error !== undefined && sample.modelCalls === 0), true);
  assert.equal(harnessRecord.summary!.modelCalls, 0);
});

test("exit codes with a baseline: identical runs give delta 0 and exit 0; 9 of 10 against 5 of 10 is a REGRESSION with exit 1", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  await mkdir(join(out, "baseline"), { recursive: true });
  await mkdir(join(out, "run"), { recursive: true });
  const nineOfTen: Outcome[] = [...Array.from({ length: 9 }, (): Outcome => "pass"), "fail"];

  endpoint.setPlan(nineOfTen);
  const baseline = await runMainAgent({ baseUrl: endpoint.baseUrl, out: join(out, "baseline"), args: ["--only", "direct-answer", "--repeat", "10", "--label", "capture"] });
  assert.equal(baseline.code, 0, baseline.stderr);
  assert.equal(endpoint.requests.length, 10, "one model call per sample");
  assert.equal((await readRecord(baseline.reportPath!)).summary!.native.passed, 9);

  endpoint.setPlan(nineOfTen);
  const identical = await runMainAgent({ baseUrl: endpoint.baseUrl, out: join(out, "run"), args: ["--only", "direct-answer", "--repeat", "10", "--baseline", baseline.reportPath!] });
  assert.equal(identical.code, 0, identical.stderr);
  assert.match(identical.stdout, /direct-answer\s+90\.0%\s+90\.0%\s+0\.0%/);
  assert.match(identical.stdout, /Paired difference over 1 task\(s\):  0\.0% 95% interval \[ 0\.0%,  0\.0%\]/);
  assert.match(identical.stdout, /Decision: NO_CHANGE/);
  assert.match(identical.stdout, /Exit code 0/);
  const identicalRecord = await readRecord(identical.reportPath!);
  assert.equal(identicalRecord.decision!.decision, "NO_CHANGE");
  assert.equal(identicalRecord.decision!.difference, 0);
  assert.equal(identicalRecord.baseline, baseline.reportPath);

  endpoint.setPlan(["pass", "pass", "pass", "pass", "pass", "fail", "fail", "fail", "fail", "fail"]);
  const regression = await runMainAgent({ baseUrl: endpoint.baseUrl, out: join(out, "run"), args: ["--only", "direct-answer", "--repeat", "10", "--baseline", baseline.reportPath!] });
  assert.equal(regression.code, 1, regression.stdout);
  assert.match(regression.stdout, /direct-answer\s+90\.0%\s+50\.0%\s+-40\.0%/);
  assert.match(regression.stdout, /Paired difference over 1 task\(s\): -40\.0% 95% interval \[-40\.0%, -40\.0%\]/);
  assert.match(regression.stdout, /Decision: REGRESSION/);
  assert.match(regression.stdout, /Exit code 1/);
  assert.equal((await readRecord(regression.reportPath!)).decision!.decision, "REGRESSION");
});

test("a run with the sampling variables set records them and the request carries them", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const out = await temporaryDirectory(t);
  const sampled = await runMainAgent({
    baseUrl: endpoint.baseUrl,
    out,
    args: ["--only", "direct-answer", "--repeat", "2"],
    env: { CLONE_AI_BENCH_TEMPERATURE: "0.5", CLONE_AI_BENCH_SEED: "42", CLONE_AI_MAIN_EFFORT: "high" },
  });
  assert.equal(sampled.code, 0, sampled.stderr);
  const record = await readRecord(sampled.reportPath!);
  assert.equal(record.temperature, 0.5);
  assert.equal(record.seed, 42);
  assert.equal(record.effort, "high");
  assert.match(sampled.stdout, /temperature 0\.5; seed 42/);
  assert.equal(endpoint.requests.length, 2);
  for (const body of endpoint.requests) {
    assert.equal(body.temperature, 0.5);
    assert.equal(body.seed, 42);
    assert.equal(body.reasoning_effort, "high");
  }
});
