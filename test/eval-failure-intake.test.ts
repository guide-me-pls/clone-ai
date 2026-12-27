import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Failure → regression intake tests: recording, --check, --list, broken links
// and the registry schema. Every case runs the real CLI against a temp repo.
// 失败 → 回归资产登记测试：记录、--check、--list、断链与登记表结构。每个用例都在临时仓库里运行真实 CLI。

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "eval-failure-intake.mjs");

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface FixtureRepo {
  root: string;
  registry: string;
}

interface RegistryDocument {
  schemaVersion: number;
  failures: Array<Record<string, unknown>>;
}

function runIntake(args: string[], cwd?: string): CliResult {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: cwd ?? REPO_ROOT, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function writeFixture(root: string, relativePath: string, content: string): Promise<void> {
  const absolute = join(root, relativePath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

async function fixtureRepo(t: TestContext): Promise<FixtureRepo> {
  const root = await mkdtemp(join(tmpdir(), "failure-intake-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  await writeFixture(root, "test/regression/sample.test.ts", "// fixture regression test 回归夹具\n");
  await writeFixture(root, "test/verification-extra.test.ts", "// fixture test 夹具\n");
  await writeFixture(root, "test/regression/helper.ts", "export {};\n");
  await writeFixture(root, "benchmark/gate/cassettes/sample-cassette.json", JSON.stringify({ schemaVersion: 1, id: "sample-cassette" }));
  await writeFixture(root, "benchmark/gate/verdict-cases.json", JSON.stringify({ schemaVersion: 1, cases: [{ id: "sample-verdict-case" }] }));
  await writeFixture(root, "benchmark/gate/policy-cases.json", JSON.stringify({ schemaVersion: 1, cases: [{ id: "sample-policy-case" }] }));
  await writeFixture(root, "benchmark/gate/memory-cases.json", JSON.stringify({ schemaVersion: 1, cases: [] }));
  await writeFixture(root, "benchmark/gate/routing-cases.json", JSON.stringify({ schemaVersion: 1, cases: [] }));
  return { root, registry: join(root, "benchmark", "failure-regressions.json") };
}

async function readRegistry(file: string): Promise<RegistryDocument> {
  return JSON.parse(await readFile(file, "utf8")) as RegistryDocument;
}

test("records a failure link, lists it and passes --check", async (t) => {
  const fixture = await fixtureRepo(t);
  const recorded = runIntake([
    "record", "8a5946e1",
    "--signature", "\"threading.Lock\" was promised but does not exist on disk",
    "--source", "doctranslate attempt-6 journal run 8a5946e1",
    "--regression", "test/regression/sample.test.ts",
    "--created-at", "2026-12-26T04:33:06.796Z",
    "--root", fixture.root,
  ]);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(recorded.stdout, /Recorded 8a5946e1 -> test\/regression\/sample\.test\.ts/);

  const registry = await readRegistry(fixture.registry);
  assert.equal(registry.schemaVersion, 1);
  assert.equal(registry.failures.length, 1);
  assert.deepEqual(registry.failures[0], {
    failureId: "8a5946e1",
    signature: "\"threading.Lock\" was promised but does not exist on disk",
    source: "doctranslate attempt-6 journal run 8a5946e1",
    regression: "test/regression/sample.test.ts",
    status: "linked",
    createdAt: "2026-12-26T04:33:06.796Z",
  });

  const listed = runIntake(["--list", "--root", fixture.root]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /8a5946e1\tlinked\ttest\/regression\/sample\.test\.ts/);

  const checked = runIntake(["--check", "--root", fixture.root]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /ok\s+8a5946e1 -> test\/regression\/sample\.test\.ts/);
  assert.match(checked.stdout, /PASS/);
});

test("records an open failure without a regression and links it later", async (t) => {
  const fixture = await fixtureRepo(t);
  const opened = runIntake([
    "record", "a802f1cf",
    "--signature", "no progress",
    "--source", "doctranslate attempt-6 journal run a802f1cf",
    "--created-at", "2026-12-26T05:20:22.823Z",
    "--root", fixture.root,
  ]);
  assert.equal(opened.status, 0, opened.stderr);
  const first = await readRegistry(fixture.registry);
  assert.equal(first.failures[0]?.status, "open");
  assert.equal(first.failures[0]?.regression, null);

  const openCheck = runIntake(["--check", "--root", fixture.root]);
  assert.equal(openCheck.status, 0, openCheck.stderr);
  assert.match(openCheck.stdout, /open\s+a802f1cf \(no regression yet\)/);

  const linked = runIntake(["record", "a802f1cf", "--regression", "test/regression/sample.test.ts", "--root", fixture.root]);
  assert.equal(linked.status, 0, linked.stderr);
  assert.match(linked.stdout, /Updated a802f1cf -> test\/regression\/sample\.test\.ts/);
  const second = await readRegistry(fixture.registry);
  assert.equal(second.failures.length, 1);
  assert.equal(second.failures[0]?.status, "linked");
  assert.equal(second.failures[0]?.regression, "test/regression/sample.test.ts");
  assert.equal(second.failures[0]?.signature, "no progress");
  assert.equal(second.failures[0]?.source, "doctranslate attempt-6 journal run a802f1cf");
  assert.equal(second.failures[0]?.createdAt, "2026-12-26T05:20:22.823Z");
});

test("refuses to record a regression asset that does not exist", async (t) => {
  const fixture = await fixtureRepo(t);
  const missingFile = runIntake([
    "record", "bad-file",
    "--signature", "missing test",
    "--source", "unit test",
    "--regression", "test/regression/missing.test.ts",
    "--root", fixture.root,
  ]);
  assert.notEqual(missingFile.status, 0);
  assert.match(missingFile.stderr, /regression asset not found: test\/regression\/missing\.test\.ts/);

  const missingCase = runIntake([
    "record", "bad-case",
    "--signature", "missing gate case",
    "--source", "unit test",
    "--regression", "gate:verdict:no-such-case",
    "--root", fixture.root,
  ]);
  assert.notEqual(missingCase.status, 0);
  assert.match(missingCase.stderr, /gate case verdict\/no-such-case does not exist/);

  const missingCassette = runIntake([
    "record", "bad-cassette",
    "--signature", "missing cassette",
    "--source", "unit test",
    "--regression", "benchmark/gate/cassettes/no-such-cassette.json",
    "--root", fixture.root,
  ]);
  assert.notEqual(missingCassette.status, 0);
  assert.match(missingCassette.stderr, /regression asset not found: benchmark\/gate\/cassettes\/no-such-cassette\.json/);

  // Nothing is written when every record attempt is refused. 每次记录都被拒绝时，不写入任何内容。
  await assert.rejects(readFile(fixture.registry, "utf8"));
});

test("accepts test files, gate cassettes and gate case ids, then detects broken links", async (t) => {
  const fixture = await fixtureRepo(t);
  const entries: Array<[string, string]> = [
    ["case-test", "test/verification-extra.test.ts"],
    ["case-cassette", "benchmark/gate/cassettes/sample-cassette.json"],
    ["case-gate-explicit", "gate:verdict:sample-verdict-case"],
    ["case-gate-short", "sample-policy-case"],
  ];
  for (const [failureId, regression] of entries) {
    const result = runIntake([
      "record", failureId,
      "--signature", `signature for ${failureId}`,
      "--source", "unit test fixture",
      "--regression", regression,
      "--created-at", "2026-12-26T00:00:00.000Z",
      "--root", fixture.root,
    ]);
    assert.equal(result.status, 0, result.stderr);
  }
  const registry = await readRegistry(fixture.registry);
  assert.equal(registry.failures.length, 4);
  assert.equal(registry.failures[2]?.regression, "gate:verdict:sample-verdict-case");
  assert.equal(registry.failures[3]?.regression, "gate:policy:sample-policy-case");

  const passing = runIntake(["--check", "--root", fixture.root]);
  assert.equal(passing.status, 0, passing.stderr);
  assert.match(passing.stdout, /4 entries · 4 linked · 0 open/);
  assert.match(passing.stdout, /PASS/);

  // Break two links: delete the cassette and remove the verdict case. 破坏两条链接：删除磁带并移除 verdict 用例。
  await rm(join(fixture.root, "benchmark/gate/cassettes/sample-cassette.json"));
  await writeFixture(fixture.root, "benchmark/gate/verdict-cases.json", JSON.stringify({ schemaVersion: 1, cases: [] }));

  const failing = runIntake(["--check", "--root", fixture.root]);
  assert.notEqual(failing.status, 0);
  assert.match(failing.stdout, /BROKEN\s+case-cassette -> benchmark\/gate\/cassettes\/sample-cassette\.json: regression asset not found/);
  assert.match(failing.stdout, /BROKEN\s+case-gate-explicit -> gate:verdict:sample-verdict-case: gate case verdict\/sample-verdict-case does not exist/);
  assert.match(failing.stdout, /FAIL \(2 broken links\)/);

  const json = runIntake(["--check", "--json", "--root", fixture.root]);
  assert.notEqual(json.status, 0);
  const report = JSON.parse(json.stdout) as { ok: boolean; errors: string[] };
  assert.equal(report.ok, false);
  assert.equal(report.errors.length, 2);
});

test("records a failure from an exported trace file", async (t) => {
  const fixture = await fixtureRepo(t);
  const tracePath = join(fixture.root, "trace.json");
  await writeFile(tracePath, JSON.stringify({
    schemaVersion: 1,
    id: "trace-run-1",
    runId: "trace-run-1",
    capturedAt: "2026-12-26T05:20:22.823Z",
    title: "Fix the parser",
    failure: { stage: "execution", category: "no_progress", reason: "The agent repeated read_file five times." },
    plan: [],
    executions: [],
    evidence: [],
    tail: [],
  }), "utf8");
  const result = runIntake([
    "record", tracePath,
    "--regression", "test/regression/sample.test.ts",
    "--root", fixture.root,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const registry = await readRegistry(fixture.registry);
  assert.equal(registry.failures[0]?.failureId, "trace-run-1");
  assert.equal(registry.failures[0]?.signature, "The agent repeated read_file five times.");
  assert.equal(registry.failures[0]?.source, `trace file ${tracePath}`);
  assert.equal(registry.failures[0]?.createdAt, "2026-12-26T05:20:22.823Z");
  assert.equal(registry.failures[0]?.status, "linked");
});

test("rejects an invalid registry schema on --check and --list", async (t) => {
  const fixture = await fixtureRepo(t);
  const invalidDocuments: Array<[string, unknown]> = [
    ["wrong schema version", { schemaVersion: 2, failures: [] }],
    ["unknown top-level field", { schemaVersion: 1, failures: [], extra: true }],
    ["duplicate failure id", {
      schemaVersion: 1,
      failures: [
        { failureId: "dup", signature: "s", source: "src", regression: "test/regression/sample.test.ts", status: "linked", createdAt: "2026-12-26T00:00:00.000Z" },
        { failureId: "dup", signature: "s", source: "src", regression: "test/regression/sample.test.ts", status: "linked", createdAt: "2026-12-26T00:00:00.000Z" },
      ],
    }],
    ["linked without regression", {
      schemaVersion: 1,
      failures: [
        { failureId: "bad", signature: "s", source: "src", regression: null, status: "linked", createdAt: "2026-12-26T00:00:00.000Z" },
      ],
    }],
    ["open with regression", {
      schemaVersion: 1,
      failures: [
        { failureId: "bad", signature: "s", source: "src", regression: "test/regression/sample.test.ts", status: "open", createdAt: "2026-12-26T00:00:00.000Z" },
      ],
    }],
    ["unknown entry field", {
      schemaVersion: 1,
      failures: [
        { failureId: "bad", signature: "s", source: "src", regression: "test/regression/sample.test.ts", status: "linked", createdAt: "2026-12-26T00:00:00.000Z", note: "extra" },
      ],
    }],
    ["bad createdAt", {
      schemaVersion: 1,
      failures: [
        { failureId: "bad", signature: "s", source: "src", regression: "test/regression/sample.test.ts", status: "linked", createdAt: "not-a-date" },
      ],
    }],
  ];
  for (const [label, document] of invalidDocuments) {
    await writeFile(fixture.registry, `${JSON.stringify(document)}\n`, "utf8");
    const checked = runIntake(["--check", "--root", fixture.root]);
    assert.notEqual(checked.status, 0, `${label} should fail --check`);
    assert.match(checked.stdout, /invalid registry/, `${label} should name the invalid registry`);
    const listed = runIntake(["--list", "--root", fixture.root]);
    assert.notEqual(listed.status, 0, `${label} should fail --list`);
  }
  await writeFile(fixture.registry, "{ not json", "utf8");
  const malformed = runIntake(["--check", "--root", fixture.root]);
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stdout, /not valid JSON/);
});

test("rejects contradictory options and unsafe regression paths", async (t) => {
  const fixture = await fixtureRepo(t);
  const noSignature = runIntake(["record", "x", "--source", "src", "--root", fixture.root]);
  assert.notEqual(noSignature.status, 0);
  assert.match(noSignature.stderr, /needs --signature/);

  const linkedWithoutRegression = runIntake([
    "record", "x", "--signature", "s", "--source", "src", "--status", "linked", "--root", fixture.root,
  ]);
  assert.notEqual(linkedWithoutRegression.status, 0);
  assert.match(linkedWithoutRegression.stderr, /status linked needs --regression/);

  const openWithRegression = runIntake([
    "record", "x", "--signature", "s", "--source", "src", "--status", "open",
    "--regression", "test/regression/sample.test.ts", "--root", fixture.root,
  ]);
  assert.notEqual(openWithRegression.status, 0);
  assert.match(openWithRegression.stderr, /status open cannot carry a regression reference/);

  const absolute = runIntake([
    "record", "x", "--signature", "s", "--source", "src",
    "--regression", join(fixture.root, "test/regression/sample.test.ts"), "--root", fixture.root,
  ]);
  assert.notEqual(absolute.status, 0);
  assert.match(absolute.stderr, /regression path must be repository-relative/);

  const escape = runIntake([
    "record", "x", "--signature", "s", "--source", "src",
    "--regression", "../outside.test.ts", "--root", fixture.root,
  ]);
  assert.notEqual(escape.status, 0);
  assert.match(escape.stderr, /regression path escapes the repository root/);

  const wrongKind = runIntake([
    "record", "x", "--signature", "s", "--source", "src",
    "--regression", "test/regression/helper.ts", "--root", fixture.root,
  ]);
  assert.notEqual(wrongKind.status, 0);
  assert.match(wrongKind.stderr, /must be a test file under test\//);

  const conflicting = runIntake(["--check", "--list", "--root", fixture.root]);
  assert.notEqual(conflicting.status, 0);
  assert.match(conflicting.stderr, /mutually exclusive/);
});

test("the committed failure registry satisfies the schema and passes --check", async () => {
  const registry = await readRegistry(join(REPO_ROOT, "benchmark", "failure-regressions.json"));
  assert.equal(registry.schemaVersion, 1);
  assert.ok(registry.failures.length >= 4);
  const ids = new Set<string>();
  for (const failure of registry.failures) {
    assert.deepEqual(Object.keys(failure).sort(), ["createdAt", "failureId", "regression", "signature", "source", "status"]);
    assert.equal(typeof failure.failureId, "string");
    assert.equal(typeof failure.signature, "string");
    assert.equal(typeof failure.source, "string");
    assert.equal(typeof failure.createdAt, "string");
    assert.ok(!Number.isNaN(Date.parse(String(failure.createdAt))));
    assert.ok(failure.status === "linked" || failure.status === "open");
    if (failure.status === "linked") {
      assert.equal(typeof failure.regression, "string");
    } else {
      assert.equal(failure.regression, null);
    }
    assert.ok(!ids.has(String(failure.failureId)));
    ids.add(String(failure.failureId));
  }
  for (const expected of ["8a5946e1", "1d7dba72", "8a39e433", "a802f1cf"]) {
    assert.ok(ids.has(expected), `expected seeded failure ${expected}`);
  }
  const checked = runIntake(["--check"]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /PASS/);
  assert.match(checked.stdout, /open\s+a802f1cf \(no regression yet\)/);
});
