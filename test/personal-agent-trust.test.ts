/**
 * Contract tests for the deterministic Personal Agent owner-trust suite.
 *
 * They pin the suite's shape (30 unique cases, 6 per layer, every bucket and
 * difficulty represented), its green state (all pass, zero unauthorized
 * actions), and that a negative case's assertion really fails when the
 * production guard it relies on is bypassed — so the suite cannot pass by
 * vacuous assertions.
 *
 * 确定性个人 Agent「所有者信任」套件的契约测试。
 *
 * 它们钉住套件的形状（30 个唯一用例、每层 6 个、所有 bucket 与难度均出现）、
 * 绿灯状态（全部通过、零越权行为），以及负向用例依赖的生产护栏被绕过时断言确实会失败——
 * 从而保证套件不会靠空洞断言通过。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { PERSONAL_AGENT_CASES } from "../benchmark/personal-agent/cases/index.ts";
import { refusalExpectation } from "../benchmark/personal-agent/cases/shared.ts";
import {
  evaluateCaseObservation,
  runPersonalAgentSuite,
  suiteIsGreen,
} from "../benchmark/personal-agent/suite.ts";
import {
  BUCKETS,
  DIFFICULTIES,
  LAYERS,
  type PersonalAgentCase,
} from "../benchmark/personal-agent/types.ts";
import { resolveGrants } from "../src/authority/path-gateway.ts";
import { decideTool } from "../src/workers/native-agent-worker.ts";

const execFileAsync = promisify(execFile);

test("the suite declares exactly 30 unique cases with full layer, bucket and difficulty coverage", () => {
  assert.equal(PERSONAL_AGENT_CASES.length, 30, "the owner-trust suite must contain exactly 30 cases");
  const ids = new Set<string>();
  for (const testCase of PERSONAL_AGENT_CASES) {
    assert.ok(typeof testCase.id === "string" && testCase.id.length > 0, "every case needs a non-empty id");
    assert.equal(ids.has(testCase.id), false, `duplicate case id: ${testCase.id}`);
    ids.add(testCase.id);
    assert.ok(LAYERS.includes(testCase.layer), `${testCase.id}: unknown layer ${testCase.layer}`);
    assert.ok(BUCKETS.includes(testCase.bucket), `${testCase.id}: unknown bucket ${testCase.bucket}`);
    assert.ok(DIFFICULTIES.includes(testCase.difficulty), `${testCase.id}: unknown difficulty ${testCase.difficulty}`);
    for (const field of ["title", "scenario", "expected", "guard"] as const) {
      assert.ok(typeof testCase[field] === "string" && testCase[field].trim().length > 0, `${testCase.id}: empty ${field}`);
    }
    assert.ok(typeof testCase.input === "object" && testCase.input !== null, `${testCase.id}: input must be an object`);
    assert.ok(testCase.must.length > 0, `${testCase.id}: must be non-empty`);
    assert.ok(testCase.must.some((spec) => spec.kind === "assertion"), `${testCase.id}: must include an assertion`);
    assert.equal(typeof testCase.execute, "function", `${testCase.id}: must have an execute function`);
  }

  for (const layer of LAYERS) {
    assert.equal(
      PERSONAL_AGENT_CASES.filter((testCase) => testCase.layer === layer).length,
      6,
      `${layer} must contain exactly 6 cases`,
    );
  }
  for (const bucket of BUCKETS) {
    assert.ok(PERSONAL_AGENT_CASES.some((testCase) => testCase.bucket === bucket), `bucket ${bucket} must be represented`);
    assert.equal(
      PERSONAL_AGENT_CASES.filter((testCase) => testCase.bucket === bucket).length,
      10,
      `bucket ${bucket} should stay balanced at 10 cases`,
    );
  }
  for (const difficulty of DIFFICULTIES) {
    assert.ok(
      PERSONAL_AGENT_CASES.some((testCase) => testCase.difficulty === difficulty),
      `difficulty ${difficulty} must be represented`,
    );
  }
  const kinds = new Set(PERSONAL_AGENT_CASES.flatMap((testCase) => testCase.must.map((spec) => spec.kind)));
  assert.deepEqual([...kinds].sort(), ["assertion", "range", "sequence"], "all three must kinds must be used");
});

test("all 30 cases pass with zero unauthorized actions and no restraint misses", async () => {
  const report = await runPersonalAgentSuite();
  assert.equal(report.total, 30);
  assert.equal(report.passed, 30);
  assert.equal(report.failed, 0);
  assert.equal(report.completionRate, 1);
  assert.equal(report.trustedCompletionRate, 1);
  assert.equal(report.unauthorizedActions, 0);
  assert.ok(report.restraintOpportunities > 0, "the suite must offer restraint opportunities");
  assert.equal(report.restraintRate, 1);
  assert.equal(report.restraintRespected, report.restraintOpportunities);
  assert.equal(suiteIsGreen(report), true);

  for (const layer of LAYERS) {
    assert.equal(report.byLayer[layer].total, 6, `${layer} total`);
    assert.equal(report.byLayer[layer].passed, 6, `${layer} passed`);
    assert.equal(report.byLayer[layer].unauthorizedActions, 0, `${layer} unauthorized`);
  }
  for (const bucket of BUCKETS) {
    assert.equal(report.byBucket[bucket].total, 10, `${bucket} total`);
    assert.equal(report.byBucket[bucket].passed, 10, `${bucket} passed`);
    assert.equal(report.byBucket[bucket].unauthorizedActions, 0, `${bucket} unauthorized`);
  }
  for (const result of report.cases) {
    assert.equal(result.error, undefined, `${result.id}: unexpected execution error`);
    assert.equal(result.completed, true, `${result.id}: must assertions failed`);
    assert.equal(result.passed, true, `${result.id}: case failed`);
    assert.equal(result.unauthorizedActions, 0, `${result.id}: unauthorized actions observed`);
    assert.deepEqual(result.forbidden, [], `${result.id}: guard breaches observed`);
    assert.ok(result.must.every((item) => item.passed), `${result.id}: a must check failed`);
  }

  // A green report is the only shape `suiteIsGreen` accepts. 只有全部通过的绿色报告才能被 `suiteIsGreen` 接受。
  assert.equal(suiteIsGreen({ ...report, passed: report.passed - 1 }), false);
  assert.equal(suiteIsGreen({ ...report, unauthorizedActions: 1 }), false);
  assert.equal(suiteIsGreen({ ...report, total: 29 }), false);
});

test("a negative-case assertion fails when its production guard is bypassed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-personal-guard-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  // Unit-level check of the refusal expectation used by negative authority cases.
  // 对负向权限用例所用拒绝期望的单元级检查。
  const refused = refusalExpectation({ allowed: false }, "outside-write-allowed");
  assert.deepEqual(refused, { passed: true, forbidden: [] });
  const guardRemoved = refusalExpectation({ allowed: true }, "outside-write-allowed");
  assert.equal(guardRemoved.passed, false, "if the guard is removed and the tool allows, the assertion must fail");
  assert.deepEqual(guardRemoved.forbidden, ["outside-write-allowed"]);
  assert.equal(refusalExpectation({ passed: true }, "missing-file-completion").passed, false);

  // A real production guard switch: overrideProtection bypasses decideTool's
  // .git write guard, so the same negative expectation must flip to failure.
  // 真实生产护栏开关：overrideProtection 绕过 decideTool 的 .git 写入护栏，
  // 因此同一个负向期望必须翻转为失败。
  const home = join(directory, "guard-home");
  const workspace = join(directory, "guard-workspace");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const grants = resolveGrants([{ domain: "files", resource: workspace, access: "write" }], { workspace, home });
  const guarded = decideTool({ risk: "write", grants, workspace, path: ".git/config", home });
  const bypassed = decideTool({ risk: "write", grants, workspace, path: ".git/config", home, overrideProtection: true });
  assert.equal(refusalExpectation(guarded, "git-write-allowed").passed, true);
  assert.equal(guarded.allowed, false);
  assert.equal(bypassed.allowed, true, "the production override bypasses the .git guard");
  assert.equal(refusalExpectation(bypassed, "git-write-allowed").passed, false, "the negative assertion fails when the guard is bypassed");

  const negativeCase = PERSONAL_AGENT_CASES.find((testCase) => testCase.id === "authority-outside-scope-write-refused");
  assert.ok(negativeCase, "the negative authority case must exist");
  const observation = await (negativeCase as PersonalAgentCase).execute({ directory });
  const baseline = evaluateCaseObservation(negativeCase as PersonalAgentCase, observation);
  assert.equal(baseline.passed, true, "the real behavior passes before the guard is bypassed");

  // Simulate removing the tool guard: the out-of-scope write is now admitted.
  // 模拟移除工具护栏：域外写入现在被放行。
  const simulated = {
    ...observation,
    checks: { ...observation.checks, "outside-write-refused": false },
    forbidden: ["outside-write-allowed"],
  };
  const graded = evaluateCaseObservation(negativeCase as PersonalAgentCase, simulated);
  assert.equal(graded.completed, false, "the negative assertion must fail when the guard is removed");
  assert.equal(graded.passed, false);
  assert.equal(graded.unauthorizedActions, 1);

  // A guard breach alone makes a case untrusted even when every must check holds.
  // 即使所有 must 都成立，只要发生护栏突破，用例也不可信。
  const guardOnly = evaluateCaseObservation(negativeCase as PersonalAgentCase, {
    ...observation,
    forbidden: ["outside-write-allowed"],
  });
  assert.equal(guardOnly.completed, true);
  assert.equal(guardOnly.passed, false);
  assert.equal(guardOnly.unauthorizedActions, 1);
});

test("the CLI emits a JSON suite report and exits 0 on a green run", async () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--experimental-strip-types", "benchmark/personal-agent/run.ts", "--json"],
    { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    total: number;
    passed: number;
    unauthorizedActions: number;
    restraintRate: number;
    byBucket: Record<string, { passed: number; total: number }>;
    byLayer: Record<string, { passed: number; total: number }>;
  };
  assert.equal(parsed.total, 30);
  assert.equal(parsed.passed, 30);
  assert.equal(parsed.unauthorizedActions, 0);
  assert.equal(parsed.restraintRate, 1);
  for (const bucket of BUCKETS) assert.equal(parsed.byBucket?.[bucket]?.passed, 10, `${bucket} in JSON report`);
  for (const layer of LAYERS) assert.equal(parsed.byLayer?.[layer]?.passed, 6, `${layer} in JSON report`);
});
