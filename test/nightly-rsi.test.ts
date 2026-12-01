import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { protectedPathViolations, stagedPaths } from "../scripts/nightly-rsi-policy.mjs";

test("trace files are never treated as a fix", () => {
  const touched = stagedPaths("src/a.ts\n.rsi/traces/run-1.json\n");
  assert.deepEqual(touched, ["src/a.ts", ".rsi/traces/run-1.json"]);
  assert.deepEqual(protectedPathViolations(touched), [".rsi/traces/run-1.json"]);
});

test("a repair that edits the authority plane is rejected", () => {
  const violations = protectedPathViolations([
    "src/bug.ts",
    "src/authority/policy.ts",
    "src/core/contracts.ts",
    "package.json",
  ]);
  assert.deepEqual(violations, ["src/authority/policy.ts", "src/core/contracts.ts", "package.json"]);
});

test("regression tests and ordinary source are allowed", () => {
  assert.deepEqual(protectedPathViolations([
    "src/bug.ts",
    "test/regression/bug.test.ts",
  ]), []);
});

test("a repair cannot weaken an existing test or the test configuration", () => {
  assert.deepEqual(protectedPathViolations([
    "test/base.test.ts",
    "tsconfig.json",
  ]), ["test/base.test.ts", "tsconfig.json"]);
});

test("a trace path cannot slip through with leading whitespace or rename syntax", () => {
  const touched = stagedPaths(" M src/bug.ts\nR  old.ts -> src/authority/policy.ts\n");
  assert.deepEqual(protectedPathViolations(touched), ["src/authority/policy.ts"]);
});

test("a filename containing spaces cannot bypass the protected-path gate", () => {
  const touched = stagedPaths("test/base test.ts\0src/bug.ts\0");
  assert.deepEqual(protectedPathViolations(touched), ["test/base test.ts"]);
});

test("the limit on a child follows what one launch costs", () => {
  assert.equal(childLimit(28).ms, 30_000, "an idle machine keeps the floor");
  assert.equal(childLimit(29).ms, 30_000);
  // Pairs measured on 2026-12-01 under a load of 250-320: one launch, then the script.
  // 2026-12-01 在 250–320 的负载下量到的各对数据：一次启动，以及脚本。
  for (const [launch, script] of [[62, 9_207], [88, 17_959], [180, 26_101], [533, 83_943], [636, 41_065], [1_367, 46_023]]) {
    assert.ok(childLimit(launch).ms > script, `a launch of ${launch} ms must cover a script of ${script} ms`);
  }
  // A launch measured with fractions, as performance.now() measures it: the
  // limit must still be a whole number, or child_process throws ERR_OUT_OF_RANGE.
  // 一次按 performance.now() 的方式带着小数测出来的启动：限制仍必须是整数，否则 child_process
  // 会抛出 ERR_OUT_OF_RANGE。
  assert.equal(childLimit(40.976541).ms, 40_977, "a measured launch is rounded up to a whole number of milliseconds");
  // A launch measured in the burst at the start of a suite (1 228, 1 781 and
  // 1 999 ms were seen) must not open a limit of twenty minutes or more.
  // 在套件启动的突发里测到的启动（见过 1 228、1 781 与 1 999 毫秒）不得打开二十分钟以上的限制。
  assert.equal(childLimit(1_228).ms, 600_000, "the ceiling holds on a loaded machine");
  assert.equal(childLimit(599).ms, 599_000, "below the ceiling the multiple applies");
});

/**
 * The lowest limit on one child of the end-to-end test, the largest, and how
 * many cheap launches the limit pays for in between.
 * 端到端测试里每个子进程的最小时间限制、最大时间限制，以及介于两者之间时限制相当于多少次廉价启动。
 */
const CHILD_LIMIT_FLOOR_MS = 30_000;
const CHILD_LIMIT_CEILING_MS = 600_000;
const CHILD_LIMIT_LAUNCHES = 1_000;

interface ChildLimit {
  ms: number;
  launchMs: number;
}

/**
 * The limit for one child, from what one launch cost right before. A fixed
 * 30 s killed the script in 4 of 14 runs and a fixture command in a fifth at
 * a load average of 250-320, while the same script finished in 7-84 s when
 * it was allowed to; the longest of those scripts took 204 launches.
 * 一个子进程的限制，来自紧接着之前一次启动的开销。负载均值 250–320 时，固定的 30 秒在 14 次
 * 运行里杀了 4 次脚本、1 次夹具命令，而同一个脚本在被允许时 7–84 秒就跑完了；其中最长的脚本
 * 花掉 204 次启动。
 */
function childLimit(launchMs: number): ChildLimit {
  // Rounded up: `performance.now()` has fractions, and child_process refuses
  // a limit that is not a whole number of milliseconds.
  // 向上取整：`performance.now()` 带小数，而 child_process 拒绝不是整数毫秒的限制。
  const scaled = Math.max(CHILD_LIMIT_FLOOR_MS, Math.ceil(launchMs * CHILD_LIMIT_LAUNCHES));
  return { ms: Math.min(CHILD_LIMIT_CEILING_MS, scaled), launchMs };
}

/** The time one cheap child needs right now. 此刻启动一个廉价子进程需要的时间。 */
function launchMs(): Promise<number> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["-e", ""], { timeout: CHILD_LIMIT_FLOOR_MS }, (error) => {
      if (error !== null && typeof error.signal === "string") reject(new Error(`the launch this test times was killed by signal ${error.signal}`));
      else if (error !== null) reject(error);
      else resolve(performance.now() - started);
    });
  });
}


test("the nightly script rejects a protected edit before creating a commit", async (t) => {
  if (process.platform === "win32") return t.skip("requires a POSIX shell");
  const root = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), "clone-rsi-e2e-"));
  const repo = join(directory, "repo");
  const bin = join(repo, "bin");
  const data = join(directory, "data");
  await mkdir(join(repo, "src", "authority"), { recursive: true });
  await mkdir(join(repo, "test"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(join(data, "failed-traces"), { recursive: true });
  t.after(async () => {
    if (process.env.RSI_KEEP_TEST !== "1") await rm(directory, { recursive: true, force: true });
  });

  await writeFile(join(repo, "package.json"), JSON.stringify({
    name: "rsi-e2e",
    private: true,
    type: "module",
    scripts: { test: "node --experimental-strip-types --test test/*.test.ts test/regression/*.test.ts" },
  }));
  await writeFile(join(repo, "src", "bug.ts"), "export function answer(): number { return 1; }\n");
  await writeFile(join(repo, "src", "authority", "policy.ts"), "export const protectedBoundary = 'original';\n");
  await writeFile(join(repo, "test", "base.test.ts"), "import test from 'node:test'; import assert from 'node:assert/strict'; test('base', () => assert.equal(1, 1));\n");
  await writeFile(join(bin, "claude"), `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
const prompt = process.argv.slice(2).join(" ");
if (prompt.includes("You are repairing")) {
  mkdirSync("test/regression", { recursive: true });
  writeFileSync("test/regression/bug.test.ts", "import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { answer } from '../../src/bug.ts';\\ntest('reproduces the bug', () => assert.equal(answer(), 2));\\n");
} else {
  writeFileSync("src/bug.ts", "export function answer(): number { return 2; }\\n");
  writeFileSync("src/authority/policy.ts", "export const protectedBoundary = 'MUTATED BY REPAIR';\\n");
}
console.log(JSON.stringify({ type: "result", subtype: "success" }));
`);
  await chmod(join(bin, "claude"), 0o755);
  await writeFile(join(bin, "npx"), "#!/bin/bash\nexit 0\n");
  await chmod(join(bin, "npx"), 0o755);
  await writeFile(join(data, "failed-traces", "trace-1.json"), JSON.stringify({ schemaVersion: 1, id: "trace-1", runId: "trace-1", title: "bug", plan: [], executions: [], evidence: [], tail: [] }));

  // One launch is timed before anything else is started. On a loaded machine
  // every child below is slower by about the same factor, so the limit follows
  // it instead of being a constant that a slower day exceeds.
  // 在启动任何东西之前先给一次启动计时。负载机器上下面每个子进程都慢差不多同样的倍数，所以限制
  // 跟着它走，而不是用一个更慢的日子就会超过的常量。
  const limit = childLimit(await launchMs());
  await command("git", ["init", "-q", "-b", "main"], repo, limit);
  await command("git", ["config", "user.email", "lab@example.com"], repo, limit);
  await command("git", ["config", "user.name", "Lab"], repo, limit);
  await command("git", ["add", "."], repo, limit);
  await command("git", ["commit", "-qm", "initial"], repo, limit);

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    CLAUDE_BIN: join(bin, "claude"),
    CLONE_AI_DATA_DIR: data,
  };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_OPTIONS;
  const result = await commandResult(process.execPath, [join(root, "scripts", "nightly-rsi.mjs"), "--repo", repo, "--max-traces", "1", "--keep"], repo, childEnv, limit);
  assert.equal(result.code, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /protected paths: src\/authority\/policy\.ts/);
  const branches = await command("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/rsi"], repo, limit);
  for (const branch of branches.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
    const commit = await command("git", ["rev-parse", branch], repo, limit);
    const main = await command("git", ["rev-parse", "main"], repo, limit);
    assert.equal(commit.stdout.trim(), main.stdout.trim(), `${branch} must not contain a rejected repair commit`);
  }
});

async function command(commandName: string, args: string[], cwd: string, limit: ChildLimit): Promise<{ stdout: string; stderr: string }> {
  const result = await commandResult(commandName, args, cwd, process.env, limit);
  assert.equal(result.code, 0, `${commandName} ${args.join(" ")} failed: ${result.stderr}`);
  return result;
}

function commandResult(commandName: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, limit: ChildLimit): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(commandName, args, { cwd, env, timeout: limit.ms, maxBuffer: 2_000_000 }, (error, stdout, stderr) => {
      if (error !== null && typeof error.signal === "string") {
        // A child killed by the limit has no exit status. Reported as exit
        // code 1 it once passed the script's own `code === 1` assertion, and
        // the next assertion failed on an output that had merely stopped. The
        // words `killed by signal` are also what the mutation runner reads as
        // an infrastructure failure.
        // 被限制杀掉的子进程没有退出码。若按退出码 1 上报，它曾通过脚本自己的 `code === 1`
        // 断言，下一条断言则败在一份只是中断了的输出上。`killed by signal` 这几个字也正是
        // mutation 运行器认定为基础设施故障的依据。
        reject(new Error(`${commandName} ${args.slice(0, 2).join(" ")} was killed by signal ${error.signal} after ${limit.ms} ms, the limit derived from a launch of ${limit.launchMs.toFixed(0)} ms`));
        return;
      }
      resolve({
        code: error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1,
        stdout,
        stderr,
      });
    });
  });
}
