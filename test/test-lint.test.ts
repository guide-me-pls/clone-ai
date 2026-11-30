import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  formatTestLintReport,
  lintTestSources,
  lintTestTree,
  readTestLintAllowList,
  type TestLintAllowEntry,
  type TestLintResult,
} from "../src/eval/test-lint.ts";

const root = process.cwd();

/** Every snippet is a complete test file: the imports the rules recognize, then the body. 每个片段都是完整的测试文件：规则识别的导入，然后是正文。 */
const PRELUDE = `import assert from "node:assert/strict";
import test from "node:test";
`;

/** The real helper, so the import-following rule is exercised against the code the suite uses. 真实的辅助函数，让跟随导入的规则面对的是测试集实际使用的代码。 */
const PIN_ENV_SOURCE = await readFile(join(root, "test/helpers/pinned-env.ts"), "utf8");

function lint(body: string, options: { file?: string; sources?: Array<{ file: string; text: string }>; allowList?: TestLintAllowEntry[] } = {}): TestLintResult {
  const file = options.file ?? "a.test.ts";
  return lintTestSources([{ file, text: PRELUDE + body }, ...(options.sources ?? [])], { allowList: options.allowList });
}

/** `rule@line` for every finding, so a test can assert both at once. 每条发现的 `rule@line`，测试可以一次断言两者。 */
function findings(result: TestLintResult): string[] {
  return result.findings.map((finding) => `${finding.rule}@${finding.line}`).sort();
}

// Rule 1: an assertion that cannot fail. 规则 1：不可能失败的断言。
test("assert.ok on a literal, a complementary disjunction or a non-negative length is refused", () => {
  assert.deepEqual(findings(lint(`test("a", () => { assert.ok(true); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { assert.ok(1); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", (x) => { assert.ok(x !== undefined || x === undefined); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", (x) => { assert.ok(x.length >= 0); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", (x) => { assert.ok(0 <= x.size); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", (x) => { assert.ok(typeof x === "string" || typeof x !== "string"); });`)), ["assert-cannot-fail@3"]);
  const reason = lint(`test("a", () => { assert.ok(true); });`).findings[0]?.reason ?? "";
  assert.match(reason, /literal/);
});

test("an equality with identical operands or two literals is refused", () => {
  assert.deepEqual(findings(lint(`test("a", (x) => { assert.equal(x, x); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", (x) => { assert.deepEqual(x.items, x.items); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { assert.deepStrictEqual({ a: 1 }, { a: 1 }); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { assert.equal(1, 2); });`)), ["assert-cannot-fail@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { assert.strictEqual("on", "on"); });`)), ["assert-cannot-fail@3"]);
});

test("assertions that can fail stay silent", () => {
  for (const body of [
    `test("a", (x) => { assert.ok(x !== undefined); });`,
    `test("a", (x) => { assert.ok(x === undefined || x === null); });`,
    `test("a", (x) => { assert.ok(x.length > 0); });`,
    `test("a", (x) => { assert.ok(!x); });`,
    `test("a", (x) => { assert.equal(x, 1); });`,
    `test("a", (x) => { assert.equal(x, undefined); });`,
    `test("a", () => { assert.equal(JSON.parse("1"), 1); });`,
    `test("a", (x) => { assert.equal(x?.length ?? 0, 1); });`,
  ]) {
    assert.deepEqual(findings(lint(body)), [], body);
  }
});

test("an assertion that only looks like a violation inside a string or a comment is not seen", () => {
  const body = `test("a", (x) => {
  // a comment such as assert.ok(true) is not code 注释里的 assert.ok(true) 不是代码
  const explained = "assert.ok(x !== undefined || x === undefined)";
  assert.equal(explained.length > 0, true);
});`;
  assert.deepEqual(findings(lint(body)), []);
});

test("named and aliased assert imports are recognized", () => {
  const strictAlias = lintTestSources([{ file: "b.test.ts", text: `import { strict as assert } from "node:assert";\nimport { test } from "node:test";\ntest("a", (x) => { assert.ok(x !== undefined || x === undefined); });` }]);
  assert.deepEqual(findings(strictAlias), ["assert-cannot-fail@3"]);
  const named = lintTestSources([{ file: "c.test.ts", text: `import { deepStrictEqual, ok } from "node:assert/strict";\nimport { test } from "node:test";\ntest("a", () => { ok(true); deepStrictEqual([1], [1]); });` }]);
  assert.deepEqual(findings(named), ["assert-cannot-fail@3", "assert-cannot-fail@3"]);
});

// Rule 2: a test with no assertion. 规则 2：没有断言的测试。
test("a test body with no assertion is refused, and the reason names the test", () => {
  const result = lint(`test("does a thing", () => { compute(); });`);
  assert.deepEqual(findings(result), ["test-without-assertion@3"]);
  assert.match(result.findings[0]?.reason ?? "", /"does a thing"/);
});

test("assert.rejects, assert.throws, a same-file helper and an imported helper all count as assertions", () => {
  assert.deepEqual(findings(lint(`test("a", async () => { await assert.rejects(compute()); });`)), []);
  assert.deepEqual(findings(lint(`test("a", () => { assert.throws(() => compute()); });`)), []);
  assert.deepEqual(findings(lint(`function expectTwo(value: number) { assert.equal(value, 2); }\ntest("a", () => { expectTwo(compute()); });`)), []);
  const imported = lint(`import { expectTwo } from "./helpers/expect.ts";\ntest("a", () => { expectTwo(compute()); });`, {
    sources: [{ file: "helpers/expect.ts", text: `import assert from "node:assert/strict";\nexport function expectTwo(value: number) { assert.equal(value, 2); }` }],
  });
  assert.deepEqual(findings(imported), []);
});

// Rule 3: a fixed listening port. 规则 3：固定的监听端口。
test("listen(N), a port: N fixture and a positional port for a function that listens are refused", () => {
  assert.deepEqual(findings(lint(`test("a", () => { server.listen(4318, "127.0.0.1"); assert.equal(1, compute()); });`)), ["fixed-port@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { const config = { host: "127.0.0.1", port: 4318 }; void config; assert.equal(1, compute()); });`)), ["fixed-port@3"]);
  assert.deepEqual(findings(lint(`function start(port: number) { return createServer().listen(port, "127.0.0.1"); }\ntest("a", () => { start(8080); assert.equal(1, compute()); });`)), ["fixed-port@4"]);
  const reason = lint(`test("a", () => { server.listen(4318, "127.0.0.1"); assert.equal(1, compute()); });`).findings[0]?.reason ?? "";
  assert.match(reason, /listen\(0\)/);
});

test("port 0, a number that is not a port, and a function that only dials its port stay silent", () => {
  for (const body of [
    `test("a", () => { server.listen(0, "127.0.0.1"); assert.equal(1, compute()); });`,
    `test("a", () => { const config = { host: "127.0.0.1", port: 0 }; void config; assert.equal(1, compute()); });`,
    `test("a", (status) => { assert.equal(status.port, 8135); });`,
    `test("a", () => { const url = new URL("http://127.0.0.1:3425/v1"); assert.equal(url.port, "3425"); });`,
    `const smtpFor = (port: number) => ({ host: "example.com", port });\ntest("a", () => { assert.equal(smtpFor(25).port, 25); });`,
    `test("a", (url) => { assert.equal(isLocalPreviewUrl(url, 8135), true); });`,
    `test("a", () => { assert.equal([1, 2, 3].at(-1), 3); });`,
  ]) {
    assert.deepEqual(findings(lint(body)), [], body);
  }
});

// Rule 4: process.env changed without a restore. 规则 4：改动了 process.env 却没有恢复。
test("process.env assigned, deleted or assigned in bulk inside a test is refused without a restore", () => {
  assert.deepEqual(findings(lint(`test("a", () => { process.env.CLONE_AI_NATIVE_MODEL = "m"; assert.equal(1, compute()); });`)), ["env-without-restore@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { delete process.env.CLONE_AI_NATIVE_MODEL; assert.equal(1, compute()); });`)), ["env-without-restore@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { process.env["CLONE_AI_NATIVE_MODEL"] = "m"; assert.equal(1, compute()); });`)), ["env-without-restore@3"]);
  assert.deepEqual(findings(lint(`test("a", () => { Object.assign(process.env, { A: "1" }); assert.equal(1, compute()); });`)), ["env-without-restore@3"]);
  const reason = lint(`test("a", () => { process.env.A_B = "1"; assert.equal(1, compute()); });`).findings[0]?.reason ?? "";
  assert.match(reason, /process\.env\.A_B/);
});

test("a restore in t.after, a helper that restores, and a module-level assignment stay silent", () => {
  const restoredByHand = `test("a", (t) => {
  const saved = process.env.A;
  process.env.A = "1";
  t.after(() => { if (saved === undefined) delete process.env.A; else process.env.A = saved; });
  assert.equal(1, compute());
});`;
  assert.deepEqual(findings(lint(restoredByHand)), []);
  const localHelper = `function pinMiningOff(t) {
  process.env.MINING = "off";
  t.after(() => { delete process.env.MINING; });
}
test("a", (t) => { pinMiningOff(t); assert.equal(1, compute()); });`;
  assert.deepEqual(findings(lint(localHelper)), []);
  const importedHelper = lint(`import { pinEnv } from "./helpers/pinned-env.ts";\ntest("a", (t) => { pinEnv(t, { A: "1", B: undefined }); assert.equal(1, compute()); });`, {
    sources: [{ file: "helpers/pinned-env.ts", text: PIN_ENV_SOURCE }],
  });
  assert.deepEqual(findings(importedHelper), []);
  const moduleLevel = `process.env.MINING = "off";\ntest("a", () => { assert.equal(1, compute()); });`;
  assert.deepEqual(findings(lint(moduleLevel)), []);
});

test("a restore of another variable does not cover the change, and a write in a called helper leaks too", () => {
  const wrongKey = `test("a", (t) => {
  process.env.A = "1";
  t.after(() => { delete process.env.B; });
  assert.equal(1, compute());
});`;
  assert.deepEqual(findings(lint(wrongKey)), ["env-without-restore@4"]);
  const helperLeaks = `function configure() { process.env.A = "1"; }\ntest("a", () => { configure(); assert.equal(1, compute()); });`;
  assert.deepEqual(findings(lint(helperLeaks)), ["env-without-restore@3"]);
});

// The allow-list. 白名单。
test("an allow-list entry suppresses exactly one finding at its file:line", () => {
  const body = `test("a", () => { process.env.A = "1"; process.env.B = "2"; assert.equal(1, compute()); });`;
  const allowList = [{ file: "a.test.ts", line: 3, rule: "env-without-restore", reason: "one deliberate leak for this test" }];
  const result = lint(body, { allowList });
  assert.equal(result.findings.length, 1, "the second finding on the same line stays visible");
  assert.equal(result.staleAllowEntries.length, 0);
  const otherRule = lint(body, { allowList: [{ file: "a.test.ts", line: 3, rule: "fixed-port", reason: "wrong rule" }] });
  assert.equal(otherRule.findings.length, 2);
  assert.equal(otherRule.staleAllowEntries.length, 1);
});

test("a stale allow-list entry and an entry without a reason both fail the lint", () => {
  const stale = lint(`test("a", () => { assert.equal(compute(), 1); });`, { allowList: [{ file: "a.test.ts", line: 3, rule: "fixed-port", reason: "was here once" }] });
  assert.deepEqual(findings(stale), []);
  assert.equal(stale.staleAllowEntries.length, 1);
  assert.match(stale.staleAllowEntries[0]?.reason ?? "", /no longer matches/);
  const noReason = lint(`test("a", () => { assert.equal(compute(), 1); });`, { allowList: [{ file: "a.test.ts", line: 3, rule: "fixed-port", reason: "  " }] });
  assert.equal(noReason.invalidAllowEntries.length, 1);
  const unknownRule = lint(`test("a", () => { assert.equal(compute(), 1); });`, { allowList: [{ file: "a.test.ts", line: 3, rule: "made-up", reason: "typo" }] });
  assert.equal(unknownRule.invalidAllowEntries.length, 1);
  assert.match(unknownRule.invalidAllowEntries[0]?.reason ?? "", /unknown rule/);
});

test("the report prints file:line, the rule and one reason per line", () => {
  const report = formatTestLintReport(lint(`test("a", () => { assert.ok(true); });`));
  assert.match(report, /^a\.test\.ts:3  assert-cannot-fail  assert\.ok\(true\) is a literal/m);
  assert.match(report, /1 finding, 0 allow-list problems in 1 file/);
  assert.equal(formatTestLintReport(lint(`test("a", () => { assert.equal(compute(), 1); });`)), "test lint: 1 file clean");
});

// The suite itself. 测试集本身。
test("the test tree is clean and every allow-list entry still matches", async () => {
  const allow = await readTestLintAllowList(join(root, "benchmark/gate/test-lint-allow.json"));
  assert.equal(allow.error, undefined);
  assert.ok(allow.entries.length > 0, "the allow-list holds the SMTP dial targets");
  const result = await lintTestTree([join(root, "test")], { root, allowList: allow.entries });
  assert.deepEqual(result.findings, [], result.findings.map((finding) => `${finding.file}:${finding.line} ${finding.reason}`).join("\n"));
  assert.deepEqual(result.staleAllowEntries, []);
  assert.deepEqual(result.invalidAllowEntries, []);
  assert.ok(result.fileCount > 100, `linted ${result.fileCount} files`);
});

test("a missing allow-list is an error, not an empty list", async () => {
  const missing = await readTestLintAllowList(join(root, "benchmark/gate/does-not-exist.json"));
  assert.match(missing.error ?? "", /cannot read the allow-list/);
  assert.deepEqual(missing.entries, []);
});

test("the command exits 1 naming the line for a planted tautology and 0 once it is gone", async (t) => {
  type Run = { code: number; stdout: string; stderr: string };
  const run = promisify(execFile);
  const directory = await mkdtemp(join(tmpdir(), "clone-test-lint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const planted = `${PRELUDE}test("a", (x) => { assert.ok(x !== undefined || x === undefined); });\n`;
  const clean = `${PRELUDE}test("a", (x) => { assert.ok(x !== undefined); });\n`;
  await writeFile(join(directory, "planted.test.ts"), planted);
  await writeFile(join(directory, "allow.json"), JSON.stringify({ entries: [] }));
  const command = ["--experimental-strip-types", join(root, "scripts/lint-tests.mjs"), directory, "--allow", join(directory, "allow.json")];
  const failed = await run(process.execPath, command).then((): Run => ({ code: 0, stdout: "", stderr: "" }), (error: Run): Run => error);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /planted\.test\.ts:3  assert-cannot-fail  .*always true/);
  await writeFile(join(directory, "planted.test.ts"), clean);
  // execFile only resolves on exit 0, so reaching the assertion is the exit-code check.
  // execFile 只在退出码为 0 时 resolve，因此能走到这条断言就是退出码检查。
  const passed = await run(process.execPath, command);
  assert.match(passed.stdout, /test lint: 1 file clean/);
});
