import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compareRecords, formatComparison } from "../benchmark/compare.ts";
import { IncompatibleRunError, type RunRecord } from "../benchmark/run-record.ts";
import { type Outcome, repositoryRoot, runMainAgent, startFakeEndpoint } from "./helpers/benchmark-endpoint.ts";

const compare = join(repositoryRoot, "benchmark", "compare.ts");

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function compareCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", compare, ...args], { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

async function readRecord(path: string): Promise<RunRecord> {
  return JSON.parse(await readFile(path, "utf8")) as RunRecord;
}

function synthetic(taskId: string, passed: number, failed: number, repeat: number): RunRecord {
  return {
    ranAt: "2026-11-30T00:00:00.000Z",
    gitCommit: "0".repeat(40),
    dirty: false,
    model: "m",
    endpoint: "http://127.0.0.1:1",
    taskSetVersion: "main-agent-0123456789ab",
    repeat,
    tasks: [],
    records: Array.from({ length: passed + failed }, (_, index) => ({
      runtime: "native", taskId, expectation: "direct", prompt: "p", passed: index < passed, durationMs: 1, totalTokens: 12, modelCalls: 1, toolCalls: [], runs: 0, replyLength: 1, journalEvents: 1,
    })),
    summary: { repeat, native: { passed, samples: passed + failed } },
  };
}

test("compareRecords pairs per-task rates and formatComparison prints the table and the decision", () => {
  const baseline = synthetic("a", 9, 1, 10);
  const identical = compareRecords(baseline, synthetic("a", 9, 1, 10));
  assert.deepEqual(identical.tasks, [{ taskId: "a", baseline: 0.9, run: 0.9, delta: 0 }]);
  assert.equal(identical.decision, "NO_CHANGE");
  assert.deepEqual(formatComparison(identical), [
    "Per-task pass rate:",
    "task                baseline  run       delta",
    "a                   90.0%     90.0%      0.0%",
    "",
    "Paired difference over 1 task(s):  0.0% 95% interval [ 0.0%,  0.0%] (2000 bootstrap replicates, seed 20261130)",
    "Decision: NO_CHANGE",
  ]);

  const regression = compareRecords(baseline, synthetic("a", 5, 5, 10), { samples: 100, seed: 4 });
  assert.deepEqual(regression.tasks, [{ taskId: "a", baseline: 0.9, run: 0.5, delta: -0.4 }]);
  assert.equal(regression.decision, "REGRESSION");
  assert.deepEqual([regression.paired.low, regression.paired.high, regression.paired.samples, regression.paired.seed], [-0.4, -0.4, 100, 4]);
  const lines = formatComparison(regression);
  assert.equal(lines[2], "a                   90.0%     50.0%     -40.0%");
  assert.match(lines[4]!, /Paired difference over 1 task\(s\): -40\.0% 95% interval \[-40\.0%, -40\.0%\] \(100 bootstrap replicates, seed 4\)/);
  assert.equal(lines[5], "Decision: REGRESSION");

  // The table follows the baseline's task order, whatever the run's order.
  // 表格按基线的任务顺序排列，与运行文件自身的顺序无关。
  const twoBaseline: RunRecord = { ...synthetic("x", 4, 0, 4), records: [...synthetic("x", 4, 0, 4).records, ...synthetic("y", 0, 4, 4).records] };
  const twoRun: RunRecord = { ...synthetic("y", 4, 0, 4), records: [...synthetic("y", 2, 2, 4).records, ...synthetic("x", 4, 0, 4).records] };
  const two = compareRecords(twoBaseline, twoRun);
  assert.deepEqual(two.tasks, [
    { taskId: "x", baseline: 1, run: 1, delta: 0 },
    { taskId: "y", baseline: 0, run: 0.5, delta: 0.5 },
  ]);
  assert.equal(two.decision, "NO_CHANGE");
});

test("compareRecords refuses files that do not measure the same thing", () => {
  const baseline = synthetic("a", 9, 1, 10);
  assert.throws(() => compareRecords({ ...baseline, taskSetVersion: "main-agent-ffffffffffff" }, baseline), (error: unknown) => {
    assert.ok(error instanceof IncompatibleRunError);
    assert.deepEqual(error.reasons, ["taskSetVersion differs: baseline main-agent-ffffffffffff, run main-agent-0123456789ab."]);
    return true;
  });
  assert.throws(() => compareRecords({ ...baseline, repeat: 5 }, baseline), /repeat differs: baseline 5, run 10\./);
  assert.throws(() => compareRecords({ ...baseline, taskSetVersion: undefined, repeat: undefined }, baseline), (error: unknown) => {
    assert.ok(error instanceof IncompatibleRunError);
    assert.equal(error.reasons.length, 2);
    assert.match(error.reasons[0]!, /baseline predates the run record and has no taskSetVersion/);
    return true;
  });
  assert.throws(() => compareRecords(synthetic("a", 9, 1, 10), synthetic("b", 5, 5, 10)), /tasks differ: only in baseline \[a\], only in run \[b\]/);
});

test("the compare CLI: identical runs give delta 0 and exit 0; 9 of 10 against 5 of 10 is REGRESSION with exit 1", async (t) => {
  const endpoint = await startFakeEndpoint();
  t.after(() => endpoint.close());
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-bench-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const out = join(directory, "records");
  const nineOfTen: Outcome[] = [...Array.from({ length: 9 }, (): Outcome => "pass"), "fail"];

  endpoint.setPlan(nineOfTen);
  const baseline = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: ["--only", "direct-answer", "--repeat", "10", "--label", "baseline"] });
  assert.equal(baseline.code, 0, baseline.stderr);

  endpoint.setPlan(nineOfTen);
  const identical = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: ["--only", "direct-answer", "--repeat", "10", "--label", "same"] });
  assert.equal(identical.code, 0, identical.stderr);
  const same = await compareCli(["--baseline", baseline.reportPath!, "--run", identical.reportPath!]);
  assert.equal(same.code, 0, same.stderr);
  assert.match(same.stdout, /^Baseline: .+ \(commit [0-9a-f]{40}, model fake-model\)$/m);
  assert.match(same.stdout, /^Run:      .+ \(commit [0-9a-f]{40}, model fake-model\)$/m);
  assert.match(same.stdout, /direct-answer\s+90\.0%\s+90\.0%\s+0\.0%/);
  assert.match(same.stdout, /Paired difference over 1 task\(s\):  0\.0% 95% interval \[ 0\.0%,  0\.0%\]/);
  assert.match(same.stdout, /Decision: NO_CHANGE/);

  endpoint.setPlan(["pass", "pass", "pass", "pass", "pass", "fail", "fail", "fail", "fail", "fail"]);
  const worse = await runMainAgent({ baseUrl: endpoint.baseUrl, out, args: ["--only", "direct-answer", "--repeat", "10", "--label", "worse"] });
  assert.equal(worse.code, 0, worse.stderr);
  const regression = await compareCli(["--baseline", baseline.reportPath!, "--run", worse.reportPath!, "--samples", "300", "--seed", "9"]);
  assert.equal(regression.code, 1, regression.stdout);
  assert.match(regression.stdout, /direct-answer\s+90\.0%\s+50\.0%\s+-40\.0%/);
  assert.match(regression.stdout, /Paired difference over 1 task\(s\): -40\.0% 95% interval \[-40\.0%, -40\.0%\] \(300 bootstrap replicates, seed 9\)/);
  assert.match(regression.stdout, /Decision: REGRESSION/);

  const reversed = await compareCli(["--baseline", worse.reportPath!, "--run", baseline.reportPath!]);
  assert.equal(reversed.code, 0, "the better side as the run is an IMPROVEMENT");
  assert.match(reversed.stdout, /Decision: IMPROVEMENT/);
});

test("the compare CLI refuses (exit 2) files whose taskSetVersion or repeat differ, and says why", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-bench-compare-refuse-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const record = synthetic("a", 9, 1, 10);
  const runPath = join(directory, "run.json");
  await writeFile(runPath, JSON.stringify(record), "utf8");

  const otherVersion = join(directory, "other-version.json");
  await writeFile(otherVersion, JSON.stringify({ ...record, taskSetVersion: "main-agent-ffffffffffff" }), "utf8");
  const refused = await compareCli(["--baseline", otherVersion, "--run", runPath]);
  assert.equal(refused.code, 2);
  assert.equal(refused.stdout, "", "a refusal prints no table");
  assert.match(refused.stderr, /The baseline cannot be compared with this run:\n  - taskSetVersion differs: baseline main-agent-ffffffffffff, run main-agent-0123456789ab\./);

  const otherRepeat = join(directory, "other-repeat.json");
  await writeFile(otherRepeat, JSON.stringify({ ...record, repeat: 5 }), "utf8");
  const repeatRefused = await compareCli(["--baseline", otherRepeat, "--run", runPath]);
  assert.equal(repeatRefused.code, 2);
  assert.match(repeatRefused.stderr, /repeat differs: baseline 5, run 10\./);

  const { taskSetVersion: _version, repeat: _repeat, ...legacy } = record;
  const legacyPath = join(directory, "legacy.json");
  await writeFile(legacyPath, JSON.stringify(legacy), "utf8");
  const legacyRefused = await compareCli(["--baseline", legacyPath, "--run", runPath]);
  assert.equal(legacyRefused.code, 2);
  assert.match(legacyRefused.stderr, /legacy\.json predates the run record and has no taskSetVersion\.\n  - .*legacy\.json predates the run record and has no repeat count\./);

  const missing = await compareCli(["--run", runPath]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /compare needs --baseline <file> and --run <file>/);
  const unreadable = await compareCli(["--baseline", join(directory, "nope.json"), "--run", runPath]);
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.stderr, /Cannot read the run file/);
  const help = await compareCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--baseline <file>   the earlier run record \(the reference\)/);
});
