import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  UnderpoweredComparisonError,
  compareRecords,
  powerRefusalReasons,
} from "../benchmark/compare.ts";
import {
  compatibilityReasons,
  loadRunRecord,
  recordReliability,
  type RunRecord,
} from "../benchmark/run-record.ts";
import {
  bootstrapSetRate,
  groupPassFlags,
  powerNote,
  summarizeRecordReliability,
  summarizeReliability,
  wilson,
} from "../benchmark/stats.ts";
import { minSampleSize, passAtK, passPowerK } from "../src/eval/significance.ts";

const threeTasks = [
  [true, true, true, true, false],
  [true, false, true, false, false],
  [true, true, true, true, true],
];

test("summarizeReliability computes pass@1, pass@k, pass^k, variance and both intervals", () => {
  const summary = summarizeReliability(threeTasks, { bootstrap: { samples: 500, seed: 20261130 } });
  assert.equal(summary.tasks, 3);
  assert.equal(summary.samples, 15);
  assert.equal(summary.passed, 11);
  assert.ok(Math.abs(summary.passRate - 11 / 15) < 1e-12);
  assert.ok(Math.abs(summary.passAt1! - 2.2 / 3) < 1e-12, `pass@1 ${summary.passAt1}`);
  assert.equal(summary.k, 5);
  assert.equal(summary.passAtK, 1);
  assert.ok(Math.abs(summary.passPowerK! - 1 / 3) < 1e-12, `pass^5 ${summary.passPowerK}`);
  assert.ok(Math.abs(summary.variance - 0.06222222222222223) < 1e-12, `variance ${summary.variance}`);
  assert.deepEqual(summary.wilson, wilson(11, 15));
  assert.equal(summary.bootstrap.samples, 500);
  assert.equal(summary.bootstrap.seed, 20261130);
  assert.ok(Math.abs(summary.bootstrap.low - 0.365) < 1e-12, `bootstrap low ${summary.bootstrap.low}`);
  assert.equal(summary.bootstrap.high, 1);
  assert.deepEqual(summary.bootstrap, bootstrapSetRate(threeTasks, { samples: 500, seed: 20261130 }));
  assert.equal(summary.power.units, 3);
  assert.equal(summary.power.minimumDetectableEffect, 1);
  assert.equal(summary.power.powered, null);

  const k2 = summarizeReliability(threeTasks, { k: 2, bootstrap: { samples: 100, seed: 1 } });
  assert.equal(k2.k, 2);
  assert.ok(Math.abs(k2.passAtK! - 0.9) < 1e-12, `pass@2 ${k2.passAtK}`);
  assert.ok(Math.abs(k2.passPowerK! - 1.7 / 3) < 1e-12, `pass^2 ${k2.passPowerK}`);
  assert.equal(k2.passAtK, (passAtK(5, 4, 2) + passAtK(5, 2, 2) + passAtK(5, 5, 2)) / 3);
  assert.equal(k2.passPowerK, (passPowerK(5, 4, 2) + passPowerK(5, 2, 2) + passPowerK(5, 5, 2)) / 3);
});

test("summarizeReliability handles empty and uniform task sets without inventing rates", () => {
  const empty = summarizeReliability([]);
  assert.equal(empty.tasks, 0);
  assert.equal(empty.samples, 0);
  assert.equal(empty.passAt1, null);
  assert.equal(empty.passAtK, null);
  assert.equal(empty.passPowerK, null);
  assert.equal(empty.variance, 0);
  assert.deepEqual(empty.wilson, wilson(0, 0));
  assert.deepEqual(empty.bootstrap, { low: 0, high: 1, samples: 2000, seed: 20261130 });
  assert.equal(empty.power.units, 0);
  assert.equal(empty.power.minimumDetectableEffect, null);
  assert.equal(empty.power.powered, null);
  assert.deepEqual(summarizeReliability([[], []]), empty);

  const perfect = summarizeReliability([[true, true]], { k: 2 });
  assert.equal(perfect.passAt1, 1);
  assert.equal(perfect.passAtK, 1);
  assert.equal(perfect.passPowerK, 1);
  assert.equal(perfect.variance, 0);
  assert.equal(perfect.wilson.high, 1);
  assert.deepEqual(perfect.bootstrap, { low: 1, high: 1, samples: 2000, seed: 20261130 });
  assert.throws(() => summarizeReliability(threeTasks, { k: 0 }), RangeError);
  assert.throws(() => summarizeReliability(threeTasks, { k: 1.5 }), RangeError);
});

test("powerNote reports the minimum detectable effect and required samples", () => {
  const powered = powerNote(30, 0.4);
  assert.equal(powered.units, 30);
  assert.ok(Math.abs(powered.minimumDetectableEffect! - Math.sqrt(3.92 / 30)) < 1e-12);
  assert.equal(powered.observedEffect, 0.4);
  assert.equal(powered.requiredSamples, minSampleSize(0.4));
  assert.equal(powered.requiredSamples, 25);
  assert.equal(powered.powered, true);
  assert.match(powered.note, /needs 25 task\(s\)/);

  const underpowered = powerNote(10, 0.4);
  assert.equal(underpowered.requiredSamples, 25);
  assert.equal(underpowered.powered, false);
  assert.match(underpowered.note, /underpowered/);

  const zero = powerNote(10, 0);
  assert.equal(zero.requiredSamples, 0);
  assert.equal(zero.powered, true);

  const noEffect = powerNote(10);
  assert.equal(noEffect.observedEffect, null);
  assert.equal(noEffect.powered, null);
  assert.ok(Math.abs(noEffect.minimumDetectableEffect! - Math.sqrt(0.392)) < 1e-12);
  assert.match(noEffect.note, /392 task\(s\)/);

  const maximum = powerNote(10, 1);
  assert.equal(maximum.requiredSamples, null);
  assert.equal(maximum.powered, false);
  assert.match(maximum.note, /maximum/);

  const none = powerNote(0, 0.4);
  assert.equal(none.units, 0);
  assert.equal(none.minimumDetectableEffect, null);
  assert.equal(none.requiredSamples, 25);
  assert.equal(none.powered, false);
});

function syntheticRecord(taskCount: number, passed: number, repeat: number): RunRecord {
  const records = Array.from({ length: taskCount }, (_, taskIndex) =>
    Array.from({ length: repeat }, (_, sampleIndex) => ({
      runtime: "native",
      taskId: `t${taskIndex}`,
      expectation: "direct",
      prompt: "p",
      passed: sampleIndex < passed,
      durationMs: 1,
      totalTokens: 1,
      modelCalls: 1,
      toolCalls: [],
      runs: 0,
      replyLength: 1,
      journalEvents: 1,
    }))).flat();
  return {
    ranAt: "2026-12-26T00:00:00.000Z",
    model: "m",
    endpoint: "http://127.0.0.1:1",
    effort: "provider-default",
    temperature: "provider-default",
    seed: "not-sent",
    taskSetVersion: "main-agent-0123456789ab",
    repeat,
    tasks: [],
    records,
    summary: { repeat, native: { passed: taskCount * passed, samples: taskCount * repeat } },
  };
}

test("compareRecords refuses an underpowered claim only when asked, keeping legacy behavior", () => {
  const baseline = syntheticRecord(1, 9, 10);
  const run = syntheticRecord(1, 5, 10);
  const legacy = compareRecords(baseline, run, { samples: 100, seed: 4 });
  assert.equal(legacy.decision, "REGRESSION");
  assert.equal(legacy.power?.powered, false);
  assert.equal(legacy.reliability, undefined, "records without reliability keep the legacy report shape");
  assert.match(powerRefusalReasons(legacy)[0]!, /needs 25 task\(s\).*has 1 task\(s\)/);

  assert.throws(
    () => compareRecords(baseline, run, { samples: 100, seed: 4, requirePower: true }),
    (error: unknown) => {
      assert.ok(error instanceof UnderpoweredComparisonError);
      assert.equal(error.comparison.decision, "REGRESSION");
      assert.match(error.reasons[0]!, /needs 25 task\(s\).*has 1 task\(s\)/);
      return true;
    },
  );

  const enoughTasks = syntheticRecord(30, 9, 10);
  const enoughRun = syntheticRecord(30, 5, 10);
  const powered = compareRecords(enoughTasks, enoughRun, { samples: 200, seed: 1, requirePower: true });
  assert.equal(powered.decision, "REGRESSION");
  assert.equal(powered.power?.powered, true);
  assert.deepEqual(powerRefusalReasons(powered), []);
  assert.notEqual(powered.reliability, undefined);
  assert.equal(powered.reliability!.baseline.tasks, 30);
  assert.equal(powered.reliability!.run.tasks, 30);

  const same = compareRecords(syntheticRecord(5, 5, 10), syntheticRecord(5, 5, 10), { samples: 100, seed: 1, requirePower: true });
  assert.equal(same.decision, "NO_CHANGE");
  assert.equal(same.power?.powered, true, "a zero observed difference needs no power");
});

test("the compare CLI --require-power refuses with exit 2 and names the shortfall", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-reliability-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, "baseline.json");
  const runPath = join(directory, "run.json");
  await writeFile(baselinePath, JSON.stringify(syntheticRecord(1, 9, 10)), "utf8");
  await writeFile(runPath, JSON.stringify(syntheticRecord(1, 5, 10)), "utf8");
  const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
  const compare = join(repositoryRoot, "benchmark", "compare.ts");
  const runCli = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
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

  const legacyCli = await runCli(["--baseline", baselinePath, "--run", runPath, "--samples", "100", "--seed", "4"]);
  assert.equal(legacyCli.code, 1, legacyCli.stderr);
  assert.match(legacyCli.stdout, /Decision: REGRESSION/);

  const refused = await runCli(["--baseline", baselinePath, "--run", runPath, "--samples", "100", "--seed", "4", "--require-power"]);
  assert.equal(refused.code, 2, refused.stderr);
  assert.equal(refused.stdout, "", "a refusal prints no decision table");
  assert.match(refused.stderr, /The comparison is underpowered/);
  assert.match(refused.stderr, /needs 25 task\(s\).*has 1 task\(s\)/);
});

test("recordReliability and legacy records without stored reliability still work", async (t) => {
  const records = syntheticRecord(2, 1, 2).records;
  const summary = recordReliability(records, { k: 2 });
  assert.equal(summary.tasks, 2);
  assert.equal(summary.samples, 4);
  assert.equal(summary.passed, 2);
  assert.equal(summary.passAt1, 0.5);
  assert.deepEqual(summary, summarizeRecordReliability(records, { k: 2 }));
  assert.deepEqual(summarizeReliability(groupPassFlags(records), { k: 2 }), summary);

  const directory = await mkdtemp(join(tmpdir(), "clone-ai-legacy-reliability-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const legacyPath = join(directory, "legacy.json");
  const legacy = syntheticRecord(1, 1, 1);
  await writeFile(legacyPath, JSON.stringify(legacy), "utf8");
  const loaded = await loadRunRecord(legacyPath);
  assert.equal(loaded.environment, undefined);
  assert.equal(loaded.reliability, undefined);
  assert.equal(loaded.summary.reliability, undefined);
  assert.deepEqual(compatibilityReasons(legacy, legacy), []);
  assert.equal(recordReliability(loaded.records, { k: 1 }).passAt1, 1);
  const compared = compareRecords(legacy, legacy, { samples: 50, seed: 1 });
  assert.equal(compared.decision, "NO_CHANGE");
  assert.equal(compared.reliability, undefined);
});
