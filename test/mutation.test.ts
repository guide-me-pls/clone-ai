import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applyDesignedMutant,
  applyMutant,
  buildImportGraph,
  candidatesInSource,
  collectCandidates,
  collectSourceMap,
  createRng,
  directoryOf,
  historyLine,
  isInfrastructureFailure,
  isUnitTestFile,
  judgeSteps,
  judgeTestRun,
  parseTestOutput,
  renderReport,
  sampleCandidates,
  scoreRecords,
  selectTests,
  stepVerdict,
  wilsonInterval,
  type DesignedMutant,
  type MutantRecord,
} from "../src/eval/mutation.ts";

const root = process.cwd();

function ids(mutants: { id: string }[]): string[] {
  return mutants.map((mutant) => mutant.id);
}

test("candidate generation never touches strings, template text, comments or regex literals", () => {
  const source = [
    'const a = "x === y && z";',
    "const b = 'p !== q';",
    "const c = `left < right && ${flag === true}`;",
    "// if (a === b) return true;",
    "/* a || b */",
    "const re = /ab||cd===ef/;",
    "const d = x !== y;",
  ].join("\n");
  const mutants = candidatesInSource("src/sample.ts", source);
  assert.deepEqual(
    mutants.map((mutant) => `${mutant.line}:${mutant.column}:${mutant.operator}`),
    ["3:35:=== -> !==", "3:39:true -> false", "7:13:!== -> ==="],
  );
  assert.equal(source.slice(mutants[0].start, mutants[0].end), "===");
  assert.equal(mutants[0].code, "const c = `left < right && ${flag === true}`;");
});

test("boundary operators are whole tokens: arrows, shifts, generics and chains are left alone", () => {
  const source = [
    "const f = (a, b) => a < b;",
    "const g = a <= b;",
    "const h = a > b;",
    "const i = a >= b;",
    "const j = (a << 2) >> 1;",
    "const k: Array<string> = [];",
    "const l = a < b && c > d;",
    "const m = a == b || c != d;",
    "const n = a === b && c !== d;",
  ].join("\n");
  const mutants = candidatesInSource("src/sample.ts", source);
  assert.deepEqual(
    mutants.map((mutant) => `${mutant.line}:${mutant.column}:${mutant.operator}`),
    [
      "1:23:< -> <=",
      "2:13:<= -> <",
      "3:13:> -> >=",
      "4:13:>= -> >",
      "7:13:< -> <=",
      "7:17:&& -> ||",
      "7:22:> -> >=",
      "8:18:|| -> &&",
      "9:13:=== -> !==",
      "9:19:&& -> ||",
      "9:24:!== -> ===",
    ],
  );
});

test("true and false flip as values but not as member names, object keys or type literals", () => {
  const source = [
    "const a = flag === true;",
    "const b = obj.true;",
    "const c = { true: 1, false: 2 };",
    "const d = cond ? true : false;",
    "type R = { ok: true } | { ok: false; error: string };",
    "const e = { hidden: true as const };",
    "const f = cond ? true : b;",
  ].join("\n");
  const mutants = candidatesInSource("src/sample.ts", source);
  assert.deepEqual(
    mutants.map((mutant) => `${mutant.line}:${mutant.column}:${mutant.operator}`),
    ["1:16:=== -> !==", "1:20:true -> false", "4:18:true -> false", "4:25:false -> true", "6:21:true -> false", "7:18:true -> false"],
  );
});

test("the same seed gives the same sample in the same order, and the sample is a subset without repeats", () => {
  const pool = collectCandidates(root);
  assert.ok(pool.length > 1000, `pool should hold thousands of mutants, got ${pool.length}`);
  const first = sampleCandidates(pool, 20, createRng(20261130));
  const second = sampleCandidates(pool, 20, createRng(20261130));
  assert.deepEqual(ids(first), ids(second));
  assert.equal(new Set(ids(first)).size, 20);
  for (const mutant of first) assert.ok(pool.some((candidate) => candidate.id === mutant.id));
  assert.notDeepEqual(ids(first), ids(sampleCandidates(pool, 20, createRng(20261131))));
  assert.equal(sampleCandidates(pool, 5, createRng(1)).length, 5);
  assert.equal(sampleCandidates(pool.slice(0, 3), 5, createRng(1)).length, 3);
  assert.equal(sampleCandidates(pool, 0, createRng(1)).length, 0);
});

test("every candidate names a real token in the real source, and .d.ts files are not in the pool", () => {
  const pool = collectCandidates(root);
  const texts = new Map<string, string>();
  for (const mutant of pool) {
    if (!texts.has(mutant.file)) texts.set(mutant.file, readFileSync(join(root, mutant.file), "utf8"));
    const text = texts.get(mutant.file) as string;
    assert.equal(text.slice(mutant.start, mutant.end), mutant.from, mutant.id);
    assert.equal(text.slice(0, mutant.start).split("\n").length, mutant.line, mutant.id);
    assert.ok(mutant.file.startsWith("src/"), `${mutant.id} is outside src/`);
    assert.ok(!mutant.file.endsWith(".d.ts"));
    const mutated = applyMutant(text, mutant);
    assert.equal(mutated.slice(mutant.start, mutant.start + mutant.to.length), mutant.to);
  }
});

test("the Wilson interval for 33 of 68 is 0.371 to 0.602, and no valid mutant means no interval", () => {
  const interval = wilsonInterval(33, 68);
  assert.ok(interval);
  assert.equal(interval.lower.toFixed(3), "0.371");
  assert.equal(interval.upper.toFixed(3), "0.602");
  assert.equal(wilsonInterval(0, 0), null);
  const none = wilsonInterval(0, 10);
  const all = wilsonInterval(10, 10);
  assert.ok(none && all);
  assert.equal(none.upper.toFixed(3), "0.278");
  assert.equal(all.lower.toFixed(3), "0.722");
});

function record(id: string, outcome: MutantRecord["outcome"], extra: Partial<MutantRecord> = {}): MutantRecord {
  return {
    id,
    file: `src/core/${id}.ts`,
    line: 1,
    column: 1,
    start: 0,
    end: 3,
    from: "===",
    to: "!==",
    operator: "=== -> !==",
    code: "",
    outcome,
    killers: outcome === "killed" ? ["tests"] : [],
    killingTests: outcome === "killed" ? ["test/a.test.ts"] : [],
    killDetails: outcome === "killed" ? [{ file: "test/a.test.ts", title: "a", errorHead: "AssertionError" }] : [],
    gateExit: 0,
    infraFailures: 0,
    flakyFailures: 0,
    selectionFallback: false,
    testsRun: 1,
    seconds: 1,
    ...extra,
  };
}

test("a mutant that fails typecheck is excluded from the valid count and the score, and the pool is the caller's number", () => {
  const score = scoreRecords([record("a", "invalid"), record("b", "killed"), record("c", "survived", { infraFailures: 2 }), record("d", "killed", { file: "src/x/d.ts", flakyFailures: 1 })], 8631);
  assert.equal(score.invalid, 1);
  assert.equal(score.valid, 3);
  assert.equal(score.killed, 2);
  assert.equal(score.score?.toFixed(4), "0.6667");
  assert.equal(score.interval?.lower.toFixed(3), "0.208");
  assert.equal(score.infraOnly, 1);
  assert.equal(score.flaky, 1);
  // The pool the sample came from, not the four records: a report that says
  // "sample 4 of 4" contradicts the dry run for the same seed.
  // 是抽样所用的池，而不是这四条记录：打印 "sample 4 of 4" 的报告会与同一种子的 dry run 矛盾。
  assert.equal(score.poolSize, 8631);
  assert.equal(directoryOf("src/companion-server.ts"), "src/");
  assert.equal(directoryOf("src/core/runtime.ts"), "src/core");
  assert.equal(directoryOf("src/a/b/c.ts"), "src/a");
});

test("a step the runner killed or could not spawn is inconclusive: never a gate kill, never an invalid mutant", () => {
  const finished = (status: number) => ({ status, signal: null, timedOut: false, error: null });
  assert.equal(stepVerdict(finished(0)), "pass");
  assert.equal(stepVerdict(finished(1)), "fail");
  // A 1 ms gate timeout: the runner SIGKILLs the process group, `close` fires with a null status.
  // 1 毫秒的 gate 超时：运行器对进程组发 SIGKILL，`close` 触发时 status 为 null。
  assert.equal(stepVerdict({ status: null, signal: "SIGKILL", timedOut: true, error: null }), "inconclusive");
  assert.equal(stepVerdict({ status: null, signal: "SIGTERM", timedOut: false, error: null }), "inconclusive");
  assert.equal(stepVerdict({ status: null, signal: null, timedOut: false, error: "Error: spawn npm ENOENT" }), "inconclusive");
  const noTests = { killed: false, inconclusive: false };
  // Before the fix a null gate status read as `!== 0` and scored 100% on a 1 ms timeout.
  // 修复之前，null 的 gate 状态被 `!== 0` 读成失败，1 毫秒超时下打出 100% 的分。
  assert.deepEqual(judgeSteps("pass", "inconclusive", noTests), { outcome: "hang", killers: [] });
  assert.deepEqual(judgeSteps("pass", "inconclusive", { killed: true, inconclusive: false }), { outcome: "killed", killers: ["tests"] });
  assert.deepEqual(judgeSteps("inconclusive", null, noTests), { outcome: "hang", killers: [] });
  assert.deepEqual(judgeSteps("fail", null, noTests), { outcome: "invalid", killers: [] });
  assert.deepEqual(judgeSteps("pass", "fail", noTests), { outcome: "killed", killers: ["gate"] });
  assert.deepEqual(judgeSteps("pass", "pass", { killed: true, inconclusive: false }), { outcome: "killed", killers: ["tests"] });
  assert.deepEqual(judgeSteps("pass", "pass", { killed: true, inconclusive: true }), { outcome: "killed", killers: ["tests"] });
  assert.deepEqual(judgeSteps("pass", "pass", { killed: false, inconclusive: true }), { outcome: "hang", killers: [] });
  assert.deepEqual(judgeSteps("pass", "pass", noTests), { outcome: "survived", killers: [] });
});

test("the infrastructure classifier ignores a busy port and a timeout but keeps an assertion and a stack overflow", () => {
  assert.equal(isInfrastructureFailure("Error: listen EADDRINUSE: address already in use 127.0.0.1:4318\n at X.start (file.ts:1:1)"), true);
  assert.equal(isInfrastructureFailure("Error: test timed out after 20000ms"), true);
  assert.equal(isInfrastructureFailure("Error: spawn node ETIMEDOUT"), true);
  assert.equal(isInfrastructureFailure("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n + 'irreversible'"), false);
  assert.equal(isInfrastructureFailure("RangeError: Maximum call stack size exceeded"), false);
  assert.equal(isInfrastructureFailure("TypeError: Cannot read properties of undefined (reading 'kind')"), false);
});

const SPEC_OUTPUT = `✔ suite (10ms)
ℹ tests 1184
ℹ pass 1182
ℹ fail 2
ℹ cancelled 0
ℹ duration_ms 12586.7

✖ failing tests:

test at test/authority.test.ts:140:1
✖ the default 全部放行 lets a declared scope through (7.9ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  + 'approval_required'
  - 'allowed'
      at TestContext.<anonymous> (file:///private/tmp/w1/test/authority.test.ts:152:12)

test at /private/tmp/w1/test/whatsapp-bridge.test.ts:373:1
✖ the binding UI can save secrets (8104.5ms)
  Error: listen EADDRINUSE: address already in use 127.0.0.1:4318
      at WhatsAppSetupService.startBridge (file:///private/tmp/w1/src/mobile/whatsapp-setup.ts:259:13)
`;

test("a kill is a new non-infrastructure failure; control failures and busy ports are not kills", () => {
  const run = parseTestOutput(SPEC_OUTPUT, "/private/tmp/w1");
  assert.deepEqual(run.summary, { tests: 1184, pass: 1182, fail: 2, durationMs: 12586.7 });
  assert.deepEqual(
    run.failing.map((failure) => [failure.at, failure.title, failure.infra]),
    [
      ["test/authority.test.ts:140:1", "the default 全部放行 lets a declared scope through", false],
      ["test/whatsapp-bridge.test.ts:373:1", "the binding UI can save secrets", true],
    ],
  );
  const fresh = judgeTestRun(run, new Set());
  assert.equal(fresh.killed, true);
  assert.deepEqual(fresh.killingTests, ["test/authority.test.ts"]);
  assert.equal(fresh.infraFailures, 1);
  assert.equal(fresh.unparsedFailures, false);
  const alreadyFailing = judgeTestRun(run, new Set(["test/authority.test.ts:140:1 :: the default 全部放行 lets a declared scope through"]));
  assert.equal(alreadyFailing.killed, false);
  assert.equal(alreadyFailing.infraFailures, 1);
  const unparsed = judgeTestRun({ summary: { tests: 3, pass: 2, fail: 1, durationMs: 1 }, failing: [] }, new Set());
  assert.equal(unparsed.killed, false);
  assert.equal(unparsed.unparsedFailures, true);
});

test("test selection follows imports, dynamic imports and helpers to the test files that reach the module", () => {
  const sources = new Map<string, string>([
    ["src/a.ts", 'import { b } from "./b.ts";\nexport const a = b;'],
    ["src/b.ts", 'const c = await import("./c.ts");\nexport const b = c;\nimport("node:fs/promises");'],
    ["src/c.ts", "export const c = 1;"],
    ["src/d.ts", 'import { c } from "./c.ts";\nexport const d = c;'],
    ["test/helpers/cases.ts", 'import { c } from "../../src/c.ts";\nexport const cases = [c];'],
    ["test/direct.test.ts", 'import { c } from "../src/c.ts";\ntest("direct", () => c);'],
    ["test/indirect.test.ts", 'import { a } from "../src/a.ts";\ntest("indirect", () => a);'],
    ["test/helper.test.ts", 'import { cases } from "./helpers/cases.ts";\ntest("via helper", () => cases.length);'],
    ["test/unrelated.test.ts", 'import { d } from "../src/d.ts";\ntest("unrelated", () => d);'],
    ["test/source-text.test.ts", 'import { readFileSync } from "node:fs";\ntest("text", () => readFileSync("src/c.ts", "utf8"));'],
    ["scripts/tool.mjs", 'import { c } from "../src/c.ts";\nconsole.log(c);'],
    ["test/script.test.ts", 'import "../scripts/tool.mjs";\ntest("script", () => 1);'],
  ]);
  const graph = buildImportGraph(sources);
  // unrelated.test.ts imports d.ts, which imports c.ts: a real transitive chain.
  // unrelated.test.ts 导入 d.ts，d.ts 导入 c.ts：这是一条真实的传递链。
  assert.deepEqual(selectTests("src/c.ts", graph), [
    "test/direct.test.ts",
    "test/helper.test.ts",
    "test/indirect.test.ts",
    "test/script.test.ts",
    "test/source-text.test.ts",
    "test/unrelated.test.ts",
  ]);
  assert.deepEqual(selectTests("src/a.ts", graph), ["test/indirect.test.ts"]);
  assert.deepEqual(selectTests("src/d.ts", graph), ["test/unrelated.test.ts"]);
  assert.deepEqual(selectTests("src/missing.ts", graph), []);
  assert.equal(isUnitTestFile("test/x.test.ts"), true);
  assert.equal(isUnitTestFile("test/regression/x.test.js"), true);
  assert.equal(isUnitTestFile("test/helpers/x.ts"), false);
  assert.equal(isUnitTestFile("benchmark/x.test.ts"), false);
});

test("the known-answer set: import selection reaches a recorded killer for every mutant the full suite killed", () => {
  const known = JSON.parse(readFileSync(join(root, "test/fixtures/mutation-known-answer.json"), "utf8")) as { mutants: DesignedMutant[] };
  const killed = known.mutants.filter((mutant) => mutant.killingTests.length > 0);
  assert.equal(known.mutants.length, 60);
  assert.equal(killed.length, 29);
  const graph = buildImportGraph(collectSourceMap(root));
  const missed = killed.filter((mutant) => !selectTests(mutant.file, graph).some((file) => mutant.killingTests.includes(file)));
  assert.deepEqual(missed.map((mutant) => mutant.id), []);
  for (const mutant of killed) for (const file of mutant.killingTests) assert.ok(isUnitTestFile(file), file);
});

test("a designed mutant whose line moved is relocated by its text, and a no-op is refused", () => {
  const text = ["const a = 1;", "    if (x === y) {", "      run();", "    }"].join("\n");
  const moved = applyDesignedMutant(text, { line: 9, original: "  if (x === y) {", mutated: "  if (x !== y) {" });
  assert.equal(moved.ok, true);
  assert.equal(moved.how, "relocated-trimmed");
  assert.equal(moved.line, 2);
  assert.equal(moved.text, "const a = 1;\n    if (x !== y) {\n      run();\n    }");
  const exact = applyDesignedMutant(text, { line: 2, original: "    if (x === y) {", mutated: "    if (x !== y) {" });
  assert.equal(exact.how, "line");
  assert.equal(applyDesignedMutant(text, { line: 2, original: "same", mutated: "same" }).ok, false);
  assert.equal(applyDesignedMutant(text, { line: 2, original: "not here", mutated: "x" }).ok, false);
  const known = JSON.parse(readFileSync(join(root, "test/fixtures/mutation-known-answer.json"), "utf8")) as { mutants: DesignedMutant[] };
  const shifted = known.mutants.find((mutant) => mutant.id === "audit-run-audit-01");
  assert.ok(shifted);
  // The live line is found by its text, never by a fixed number: other changes
  // move lines in this file, and the relocation is what is under test.
  // 现网行按文本查找，而不是写死行号：其他变更会移动这个文件里的行，被测的是重定位本身。
  const source = readFileSync(join(root, shifted.file), "utf8").split("\n");
  const expectedLine = source.findIndex((line) => line.trim() === shifted.original.trim()) + 1;
  assert.ok(expectedLine > 0, "the recorded original line still exists in the live file");
  assert.notEqual(expectedLine, shifted.line, "the recorded line has moved, so this is a relocation");
  const applied = applyDesignedMutant(source.join("\n"), shifted);
  assert.equal(applied.ok, true);
  assert.equal(applied.how, "relocated-trimmed");
  assert.equal(applied.line, expectedLine);
  // The probe recorded two extra spaces of indent; the live file keeps its own.
  // 探针记录的缩进多了两个空格；现网文件保留自己的缩进。
  assert.equal(applied.text?.split("\n")[expectedLine - 1]?.trim(), 'if (p.verdict === "pass") {');
});

test("applyMutant refuses an offset that no longer holds the token", () => {
  assert.equal(applyMutant("if (a === b)", { start: 6, end: 9, from: "===", to: "!==" }), "if (a !== b)");
  assert.throws(() => applyMutant("if (a === b)", { start: 4, end: 7, from: "===", to: "!==" }), /offset mismatch/);
});

test("collectCandidates reads src/ only and honours a directory prefix", () => {
  const directory = mkdtempSync(join(tmpdir(), "mutation-pool-"));
  try {
    mkdirSync(join(directory, "src", "core"), { recursive: true });
    mkdirSync(join(directory, "test"), { recursive: true });
    writeFileSync(join(directory, "src", "core", "a.ts"), "export const a = x === y;\n");
    writeFileSync(join(directory, "src", "core", "b.d.ts"), "export const b: x === y;\n");
    writeFileSync(join(directory, "src", "other.ts"), "export const c = x !== y;\n");
    writeFileSync(join(directory, "test", "a.test.ts"), "export const d = x === y;\n");
    const all = collectCandidates(directory);
    assert.deepEqual(ids(all), ["src/core/a.ts:1:20:===->!==", "src/other.ts:1:20:!==->==="]);
    assert.deepEqual(ids(collectCandidates(directory, "src/core")), ["src/core/a.ts:1:20:===->!=="]);
    assert.deepEqual(ids(collectCandidates(directory, "src/core/")), ["src/core/a.ts:1:20:===->!=="]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the report and the history line carry the numbers a reader needs to reproduce the run", () => {
  const records = [
    record("a", "killed", { file: "src/core/a.ts", killingTests: ["test/a.test.ts"] }),
    record("b", "survived", { file: "src/core/b.ts", code: "if (a === b) {" }),
    record("c", "invalid", { file: "src/main-agent/x/c.ts" }),
  ];
  const report = {
    commit: "abc1234",
    dirty: false,
    generatedAt: "2026-11-30T00:00:00.000Z",
    seed: 7,
    sampleSize: 3,
    directory: null,
    selection: "imports" as const,
    jobs: 2,
    nodeVersion: "v26.8.1",
    score: scoreRecords(records, 8631),
    byDirectory: [{ name: "src/core", valid: 2, killed: 1 }],
    byOperator: [{ name: "=== -> !==", valid: 2, killed: 1 }],
    killingTests: [{ name: "test/a.test.ts", valid: 1, killed: 1 }],
    validation: { commit: "abc1234", total: 29, killed: 29, misses: [] },
    mutants: records,
    durationSeconds: 75,
  };
  const text = renderReport(report);
  assert.match(text, /score 50\.0% · Wilson 95% interval 9\.5% to 90\.5%/);
  // The header names the pool the three records were sampled from, not "3 of 3".
  // 头部写出这三条记录所来自的候选池，而不是 "3 of 3"。
  assert.match(text, /sample 3 of 8631 candidates in src\//);
  assert.equal(report.score.poolSize, 8631);
  assert.match(text, /29 of 29 known-answer kills/);
  assert.match(text, /survivors \(1\)/);
  assert.match(text, /src\/core\/b\.ts:1  === -> !==  if \(a === b\) \{/);
  const line = JSON.parse(historyLine(report));
  assert.deepEqual(
    { ...line, score: line.score, lower: Number(line.lower.toFixed(3)), upper: Number(line.upper.toFixed(3)) },
    {
      date: "2026-11-30T00:00:00.000Z",
      commit: "abc1234",
      seed: 7,
      sample: 3,
      valid: 2,
      killed: 1,
      score: 0.5,
      lower: 0.095,
      upper: 0.905,
      selection: "imports",
      selectionValidated: "29/29",
      jobs: 2,
      durationSeconds: 75,
    },
  );
});
