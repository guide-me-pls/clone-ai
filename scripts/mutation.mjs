#!/usr/bin/env node
/**
 * Mutation score — `npm run mutation`.
 *
 * Generates single-token mutants in src/, samples them with a seeded PRNG, runs
 * each one through typecheck, the gate and the unit tests in a scratch export
 * of HEAD, and prints the kill rate with a Wilson 95% interval. The rules live
 * in src/eval/mutation.ts; this file only owns the side effects.
 *
 *   npm run mutation -- --dry-run --seed 20261130 --sample 20    list the sample, run nothing
 *   npm run mutation -- --seed 20261130 --sample 150 --json out.json
 *   npm run mutation -- --validate --sample 0                    replay the known-answer set
 *   npm run mutation -- --append-history                         add a line to the history file
 *
 * The checkout is never mutated. `git archive HEAD` is unpacked once into a
 * pristine scratch directory and copied into each worker before every mutant;
 * node_modules is linked in. A run on a dirty tree measures HEAD, says so in
 * the report, and refuses to append to the history.
 *
 * 变异分——`npm run mutation`。
 *
 * 在 src/ 里生成单 token 变异体，用带种子的随机数发生器抽样，把每个变异体在 HEAD 的
 * 临时导出副本里跑一遍 typecheck、门禁与单元测试，并打印带 Wilson 95% 区间的击杀率。
 * 规则都在 src/eval/mutation.ts 里；本文件只负责副作用。
 *
 *   npm run mutation -- --dry-run --seed 20261130 --sample 20    只列样本，什么都不跑
 *   npm run mutation -- --seed 20261130 --sample 150 --json out.json
 *   npm run mutation -- --validate --sample 0                    重放已知答案集
 *   npm run mutation -- --append-history                         向历史文件追加一行
 *
 * 检出目录从不被修改。`git archive HEAD` 只解包一次到干净的临时目录，每个变异体之前
 * 再复制到各个 worker；node_modules 以链接接入。在脏树上运行测的是 HEAD，报告里会
 * 写明，并拒绝追加历史。
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyDesignedMutant,
  applyMutant,
  buildImportGraph,
  collectCandidates,
  collectSourceMap,
  createRng,
  historyLine,
  isUnitTestFile,
  judgeSteps,
  judgeTestRun,
  killingTestCounts,
  parseTestOutput,
  renderReport,
  sampleCandidates,
  scoreByDirectory,
  scoreByOperator,
  scoreRecords,
  selectTests,
  stepVerdict,
} from "../src/eval/mutation.ts";

const HELP = `Usage: npm run mutation -- [options]

  --seed <n>            seed for the PRNG (default 20261130)
  --sample <n>          mutants to run (default 150; 0 with --validate replays only)
  --directory <prefix>  restrict candidates to a path under src/, e.g. src/core
  --select <mode>       imports (default: only the tests that import the module) or full
  --jobs <n>            scratch copies in parallel (default min(4, cpus - 2))
  --dry-run             print the sampled mutants and exit without running anything
  --validate            replay the known-answer set with test selection before the run
  --json <path>         write the full report as JSON
  --append-history      append one line to docs/engineering/mutation-scores.jsonl (clean tree only)
  --keep                keep the scratch directory
  --help                this text
`;

const TYPECHECK_TIMEOUT_MS = 180_000;
const GATE_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 420_000;
const OUTPUT_CAP = 64 * 1024 * 1024;
const HISTORY_FILE = "docs/engineering/mutation-scores.jsonl";
const KNOWN_ANSWER_FILE = "test/fixtures/mutation-known-answer.json";

function parseArgs(argv) {
  const options = {
    seed: 20261130,
    sample: 150,
    directory: null,
    select: "imports",
    jobs: null,
    dryRun: false,
    validate: false,
    json: null,
    appendHistory: false,
    keep: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === "--seed") options.seed = Number(value());
    else if (arg === "--sample") options.sample = Number(value());
    else if (arg === "--directory") options.directory = value();
    else if (arg === "--select") options.select = value();
    else if (arg === "--jobs") options.jobs = Number(value());
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--validate") options.validate = true;
    else if (arg === "--json") options.json = value();
    else if (arg === "--append-history") options.appendHistory = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!Number.isInteger(options.seed) || options.seed < 0) throw new Error("--seed must be a non-negative integer");
  if (!Number.isInteger(options.sample) || options.sample < 0) throw new Error("--sample must be a non-negative integer");
  if (options.select !== "imports" && options.select !== "full") throw new Error("--select must be imports or full");
  if (options.jobs !== null && (!Number.isInteger(options.jobs) || options.jobs < 1)) throw new Error("--jobs must be a positive integer");
  return options;
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

// Run one command in its own process group so a timeout kills the whole tree:
// `npm test` spawns one node process per test file and a bare child.kill()
// would leave them holding ports and temp directories. On timeout the group
// gets SIGKILL and the result says so.
// 在独立的进程组里运行命令，超时时整棵进程树一起被杀：`npm test` 会为每个测试文件派生
// 一个 node 进程，只 kill 直接子进程会让它们继续占着端口与临时目录。超时时整组收到
// SIGKILL，结果里会写明。
function run(command, args, cwd, timeoutMs) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk) => {
      if (output.length < OUTPUT_CAP) output += chunk;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolveRun({ status: null, signal: null, timedOut: false, error: String(error), output, seconds: (Date.now() - started) / 1000 });
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolveRun({ status, signal, timedOut, error: null, output, seconds: (Date.now() - started) / 1000 });
    });
  });
}

function killGroup(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function defaultJobs() {
  return Math.max(1, Math.min(4, availableParallelism() - 2));
}

class Scratch {
  constructor(root, keep) {
    this.root = root;
    this.keep = keep;
    this.directory = join(tmpdir(), `clone-mutation-${process.pid}`);
    this.pristine = join(this.directory, "pristine");
    this.nodeModules = realpathSync(join(root, "node_modules"));
    this.serial = 0;
    this.stuck = new Set();
  }

  export() {
    rmSync(this.directory, { recursive: true, force: true });
    mkdirSync(this.pristine, { recursive: true });
    const result = spawnSync("sh", ["-c", `git archive HEAD | tar -x -C "$1"`, "sh", this.pristine], { cwd: this.root, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git archive failed: ${result.stderr}`);
    symlinkSync(this.nodeModules, join(this.pristine, "node_modules"), "dir");
  }

  // Every mutant gets a fresh copy of the pristine export, in a new directory:
  // a test may leave files behind (a stale file would leak into the next
  // mutant), and a detached daemon a mutant kept alive would still be writing
  // into the old directory while it was being deleted (rmSync then fails with
  // ENOTEMPTY). Old directories are released afterwards, best effort.
  // 每个变异体都拿到干净导出的一份新副本，放在新目录里：测试可能留下文件（残留文件会
  // 泄漏到下一个变异体），而被变异体弄得关不掉的守护进程还会往旧目录里写——此时删除
  // 旧目录会让 rmSync 以 ENOTEMPTY 失败。旧目录随后尽力释放。
  worker(index) {
    this.serial += 1;
    const directory = join(this.directory, `w${index}-${this.serial}`);
    cpSync(this.pristine, directory, { recursive: true, dereference: false });
    return directory;
  }

  release(directory) {
    if (this.keep || this.stuck.has(directory) || !directory.startsWith(this.directory)) return;
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      this.stuck.add(directory);
    }
  }

  // A process whose working directory is under `directory` is a stray from a
  // finished run: find it through lsof (when installed) and kill it, so a
  // daemon that survived a mutant stops holding ports or files.
  // 工作目录位于 `directory` 之下的进程是已结束运行的残留：通过 lsof（若已安装）
  // 找到并杀掉，让挺过变异体的守护进程不再占着端口或文件。
  killStrays(directory) {
    const listing = spawnSync("lsof", ["-d", "cwd", "-Fpn"], { encoding: "utf8" });
    if (listing.status !== 0) return;
    let pid = null;
    for (const line of listing.stdout.split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1);
      else if (line.startsWith("n") && pid !== null) {
        const cwd = line.slice(1);
        if ((cwd === directory || cwd.startsWith(`${directory}/`)) && pid !== String(process.pid)) {
          try {
            process.kill(Number(pid), "SIGKILL");
          } catch {
            // not ours or already gone 不是本用户的进程，或已经退出
          }
        }
        pid = null;
      }
    }
  }

  cleanup() {
    if (this.keep) {
      console.error(`scratch kept at ${this.directory}`);
      return;
    }
    for (const directory of this.stuck) this.killStrays(directory);
    try {
      rmSync(this.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      console.error(`could not remove the scratch directory ${this.directory}; remove it by hand`);
    }
  }
}

async function pool(items, count, task) {
  let next = 0;
  const results = new Array(items.length);
  const workers = Array.from({ length: Math.min(count, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const commit = git(root, ["rev-parse", "HEAD"]);
  const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]).length > 0;
  const jobs = options.jobs ?? defaultJobs();
  const generatedAt = new Date().toISOString();

  if (options.dryRun) {
    const candidates = collectCandidates(root, options.directory);
    const sampled = sampleCandidates(candidates, options.sample, createRng(options.seed));
    process.stdout.write(`dry run — commit ${commit}${dirty ? " (dirty tree: candidates come from the working tree)" : ""}\n`);
    process.stdout.write(`seed ${options.seed} · ${sampled.length} of ${candidates.length} candidates in src/${options.directory ? ` under ${options.directory}` : ""} · test selection: ${options.select} · nothing was run\n`);
    for (const mutant of sampled) process.stdout.write(`${mutant.id}  ${mutant.code.slice(0, 120)}\n`);
    return 0;
  }

  if (options.appendHistory && dirty) {
    console.error(`Refusing to --append-history: the tree is dirty (tracked files differ from ${commit}). Commit or stash first.`);
    return 1;
  }

  const scratch = new Scratch(root, options.keep);
  const started = Date.now();
  try {
    scratch.export();
    const candidates = collectCandidates(scratch.pristine, options.directory);
    const sampled = sampleCandidates(candidates, options.sample, createRng(options.seed));
    console.error(`commit ${commit}${dirty ? " (dirty: HEAD exported, working-tree changes not measured)" : ""} · ${sampled.length} of ${candidates.length} candidates · seed ${options.seed} · jobs ${jobs} · selection ${options.select}`);

    const sources = collectSourceMap(scratch.pristine);
    const graph = buildImportGraph(sources);
    const testFiles = [...sources.keys()].filter(isUnitTestFile).sort();
    const selectionFor = (mutant) => (options.select === "imports" ? selectTests(mutant.file, graph) : []);

    const typecheck = (cwd) => run("npm", ["run", "typecheck"], cwd, TYPECHECK_TIMEOUT_MS);
    const gate = (cwd) => run("npm", ["run", "gate"], cwd, GATE_TIMEOUT_MS);
    const runTests = (cwd, files) =>
      files && files.length > 0
        ? run(process.execPath, ["--experimental-strip-types", "--test", ...files], cwd, TEST_TIMEOUT_MS)
        : run("npm", ["test"], cwd, TEST_TIMEOUT_MS);

    // A kill must reproduce. When a run finds a kill, only the test files that
    // killed it run again, together in one process, and only the failures
    // that repeat count: a timing-sensitive test (workspace-watch) fails on an
    // unmutated tree under the load of four parallel closures, and without the
    // rerun that is a false kill. A failure that vanishes is reported as an
    // unstable kill in the header.
    // 击杀必须能复现。某次运行发现击杀时，只把击杀它的测试文件再跑一遍——放在同一个
    // 进程里——只有重复出现的失败才算数：一个对时序敏感的测试（workspace-watch）在
    // 四个并行闭包的负载下连未变异的树都会失败，不重跑的话那就是一次假击杀。消失的
    // 失败在头部记为不稳定击杀。
    const judgeWithRerun = async (cwd, files, controlKeys) => {
      const first = await runTests(cwd, files);
      const verdict = judgeTestRun(parseTestOutput(first.output, cwd), controlKeys);
      const flags = { timedOut: first.timedOut, error: first.error, signal: first.signal };
      if (!verdict.killed) return { verdict, flakyFailures: 0, ...flags };
      const again = await runTests(cwd, [...new Set(verdict.killingTests)]);
      flags.timedOut ||= again.timedOut;
      flags.error ??= again.error;
      flags.signal ??= again.signal;
      const repeated = judgeTestRun(parseTestOutput(again.output, cwd), controlKeys);
      const keys = new Set(repeated.killDetails.map((kill) => `${kill.file} :: ${kill.title}`));
      const stable = verdict.killDetails.filter((kill) => keys.has(`${kill.file} :: ${kill.title}`));
      return {
        verdict: {
          killed: stable.length > 0,
          killingTests: [...new Set(stable.map((kill) => kill.file))],
          killDetails: stable,
          infraFailures: verdict.infraFailures,
          unparsedFailures: verdict.unparsedFailures,
        },
        flakyFailures: verdict.killDetails.length - stable.length,
        ...flags,
      };
    };

    let validation = null;
    if (options.validate) {
      if (options.select !== "imports") {
        console.error("--validate needs --select imports (a full-suite run has nothing to validate)");
        return 1;
      }
      const known = JSON.parse(readFileSync(join(root, KNOWN_ANSWER_FILE), "utf8"));
      const killed = known.mutants.filter((mutant) => mutant.killingTests.length > 0);
      console.error(`validating test selection on ${killed.length} known-answer kills (probed at ${known.probedAt.commit})`);
      let replayed = 0;
      const replays = await pool(killed, jobs, async (mutant, index) => {
        const cwd = scratch.worker(index % jobs);
        try {
          const original = readFileSync(join(scratch.pristine, mutant.file), "utf8");
          const applied = applyDesignedMutant(original, mutant);
          const replay = { id: mutant.id, file: mutant.file, killed: false, reason: applied.reason, selected: 0 };
          if (applied.ok) {
            writeFileSync(join(cwd, mutant.file), applied.text);
            const typecheckVerdict = stepVerdict(await typecheck(cwd));
            if (typecheckVerdict !== "pass") replay.reason = typecheckVerdict === "fail" ? "typecheck failed" : "typecheck inconclusive";
            else {
              const selected = selectTests(mutant.file, graph);
              replay.selected = selected.length;
              const { verdict, timedOut } = await judgeWithRerun(cwd, selected, new Set());
              replay.killed = verdict.killed;
              replay.reason = replay.killed ? null : timedOut ? "timeout" : selected.length === 0 ? "no test selected" : "selected tests passed";
            }
          }
          replayed += 1;
          console.error(`[${replayed}/${killed.length}] ${replay.killed ? "killed " : "MISSED "} ${replay.id.padEnd(40)} selected ${String(replay.selected).padStart(3)} ${replay.reason ?? ""}`);
          return replay;
        } finally {
          scratch.release(cwd);
        }
      });
      const misses = replays.filter((replay) => !replay.killed);
      validation = { commit, total: killed.length, killed: killed.length - misses.length, misses };
      console.error(`validation: ${validation.killed} of ${validation.total} known-answer kills reproduced${misses.length > 0 ? `; misses: ${misses.map((miss) => `${miss.id} (${miss.reason})`).join(", ")}` : ""}`);
    }

    // Control: the unmutated export must typecheck, pass the gate and record
    // which tests already fail on this machine, so a pre-existing failure is
    // never counted as a kill.
    // 对照：未变异的导出必须通过 typecheck 与门禁，并记下本机上本来就失败的测试，
    // 既有的失败绝不会被算成击杀。
    const controlDirectory = scratch.worker(0);
    let controlTypes;
    let controlGate;
    let controlTests;
    try {
      controlTypes = await typecheck(controlDirectory);
      const controlTypesVerdict = stepVerdict(controlTypes);
      if (controlTypesVerdict !== "pass") {
        console.error(`Baseline typecheck ${controlTypesVerdict === "fail" ? "failed" : "did not finish (runner timeout, signal or spawn error)"} on the exported HEAD; a score would measure nothing.\n` + tail(controlTypes.output));
        return 1;
      }
      controlGate = await gate(controlDirectory);
      const controlGateVerdict = stepVerdict(controlGate);
      if (controlGateVerdict !== "pass") {
        console.error(`Baseline gate ${controlGateVerdict === "fail" ? "failed" : "did not finish (runner timeout, signal or spawn error)"} on the exported HEAD; a score would measure nothing.\n` + tail(controlGate.output));
        return 1;
      }
      controlTests = await run("npm", ["test"], controlDirectory, TEST_TIMEOUT_MS);
    } finally {
      scratch.release(controlDirectory);
    }
    const control = parseTestOutput(controlTests.output, controlDirectory);
    const controlKeys = new Set(control.failing.map((failure) => `${failure.at} :: ${failure.title}`));
    console.error(`control: ${control.summary.tests} tests, ${control.summary.fail ?? "?"} failing on the unmutated export${control.failing.length > 0 ? ` (${control.failing.map((failure) => failure.title.slice(0, 60)).join("; ")})` : ""}`);

    let done = 0;
    const records = await pool(sampled, jobs, async (mutant, index) => {
      const cwd = scratch.worker(index % jobs);
      const startedAt = Date.now();
      const record = { ...mutant, outcome: "survived", killers: [], killingTests: [], killDetails: [], gateExit: null, infraFailures: 0, flakyFailures: 0, selectionFallback: false, testsRun: 0, seconds: 0 };
      try {
        writeFileSync(join(cwd, mutant.file), applyMutant(readFileSync(join(scratch.pristine, mutant.file), "utf8"), mutant));
        // A step the runner killed or could not spawn reports `status: null`;
        // `!== 0` would read that as a failure — a false gate kill, or a
        // silent exclusion as invalid. Only a real exit status decides; the
        // rule lives in judgeSteps so a unit test pins it.
        // 被运行器杀掉或无法派生的步骤上报 `status: null`；用 `!== 0` 判断会把它读成失败——
        // 一次假的 gate 击杀，或悄悄当作 invalid 排除。只有真实的退出状态才能下结论；规则
        // 放在 judgeSteps 里，由单元测试钉住。
        const typecheckVerdict = stepVerdict(await typecheck(cwd));
        let gateVerdict = null;
        let tests = { killed: false, inconclusive: false };
        if (typecheckVerdict === "pass") {
          const gateRun = await gate(cwd);
          record.gateExit = gateRun.status;
          gateVerdict = stepVerdict(gateRun);
          let files = selectionFor(mutant);
          record.selectionFallback = options.select === "imports" && files.length === 0;
          const { verdict, flakyFailures, timedOut, error, signal } = await judgeWithRerun(cwd, files, controlKeys);
          record.killingTests = verdict.killingTests;
          record.killDetails = verdict.killDetails;
          record.infraFailures = verdict.infraFailures;
          record.flakyFailures = flakyFailures;
          record.testsRun = record.selectionFallback ? testFiles.length : files.length;
          tests = { killed: verdict.killed, inconclusive: timedOut || error !== null || signal !== null || verdict.unparsedFailures };
        }
        const decision = judgeSteps(typecheckVerdict, gateVerdict, tests);
        record.killers = decision.killers;
        record.outcome = decision.outcome;
      } finally {
        record.seconds = (Date.now() - startedAt) / 1000;
        scratch.release(cwd);
      }
      done += 1;
      console.error(`[${done}/${sampled.length}] ${record.outcome.padEnd(9)} ${mutant.id}  ${record.outcome === "killed" ? record.killers.join("+") : record.outcome === "invalid" ? "typecheck" : record.outcome === "hang" ? "inconclusive" : `${record.testsRun} test files`}  ${record.seconds.toFixed(1)}s`);
      return record;
    });

    const report = {
      commit,
      dirty,
      generatedAt,
      seed: options.seed,
      sampleSize: sampled.length,
      directory: options.directory,
      selection: options.select,
      jobs,
      nodeVersion: process.version,
      score: scoreRecords(records, candidates.length),
      byDirectory: scoreByDirectory(records),
      byOperator: scoreByOperator(records),
      killingTests: killingTestCounts(records),
      validation,
      mutants: records,
      durationSeconds: (Date.now() - started) / 1000,
    };
    process.stdout.write(renderReport(report));
    if (options.json) {
      const path = resolve(process.cwd(), options.json);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
      process.stdout.write(`json report written to ${path}\n`);
    }
    if (options.appendHistory) {
      appendFileSync(join(root, HISTORY_FILE), `${historyLine(report)}\n`);
      process.stdout.write(`history appended to ${HISTORY_FILE}\n`);
    }
    return 0;
  } finally {
    scratch.cleanup();
  }
}

function tail(output) {
  return output.split("\n").filter((line) => /error TS|FAIL|✖/.test(line)).slice(0, 10).join("\n");
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
