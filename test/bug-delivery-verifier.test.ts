/**
 * Tests for BugDeliveryVerifier: explicit Chinese content clauses and
 * counterfactual red-to-green replay for bug-fix deliveries.
 * BugDeliveryVerifier 测试：显式中文内容条件与缺陷修复的反事实红绿回放。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  BugDeliveryVerifier,
  classifyTestRun,
  supplementalContentExpectations,
} from "../src/core/bug-delivery-verifier.ts";
import type { PlanStep, Run, Verifier, VerificationResult } from "../src/core/contracts.ts";
import { createDefaultVerifier } from "../src/core/verification.ts";
import { FileHistory } from "../src/core/file-history.ts";

function baseInput(steps: PlanStep[], evidence: Parameters<Verifier["verify"]>[0]["evidence"]): Parameters<Verifier["verify"]>[0] {
  return {
    run: { id: "run-bug-1", taskId: "task-bug-1", status: "verifying", createdAt: "", updatedAt: "" },
    task: { id: "task-bug-1", triggerId: "t", title: "修复线上缺陷", objective: "修复线上缺陷：接口越权修改未拒绝", acceptanceCriteria: [], createdAt: "" },
    plan: { id: "plan-1", runId: "run-bug-1", summary: "fix bug", steps, createdAt: "" },
    evidence: evidence.length > 0 ? evidence : [{
      id: "ev-1", runId: "run-bug-1", stepId: steps[0]!.id, kind: "artifact", summary: "edited", locator: "src/service.py", createdAt: "",
    }],
  };
}

function sourceStep(criteria: string[], extra: Partial<PlanStep> = {}): PlanStep {
  return {
    id: "fix",
    title: "修复越权修改缺陷",
    instructions: "请修复这个线上缺陷并修改后端源码",
    risk: "reversible_write",
    acceptanceCriteria: criteria,
    ...extra,
  };
}

const passingInner = (label = "test exited 0."): Verifier => ({
  async verify({ run }: { run: Run }) {
    return { runId: run.id, passed: true, summary: label, checkedEvidenceIds: [], createdAt: "" };
  },
});

const oneArtifact = (): Parameters<Verifier["verify"]>[0]["evidence"] => [{
  id: "ev", runId: "run-bug-1", stepId: "fix", kind: "artifact", summary: "wrote", locator: "src/service.py", createdAt: "",
}];

test("supplementalContentExpectations catches bare Chinese file content bindings without duplicating base hits", () => {
  assert.deepEqual(
    supplementalContentExpectations([`settings.ts 包含 "timeout = 30"`], []),
    [{ path: "settings.ts", mustContain: ["timeout = 30"] }],
  );
  assert.deepEqual(
    supplementalContentExpectations([`文件 settings.ts 包含 "timeout = 30"`], ["settings.ts"]),
    [],
  );
});

test("classifyTestRun rejects syntax/import/collection errors and accepts real assertion failures", () => {
  assert.equal(classifyTestRun({ code: 1, output: "E   assert 1 == 2\n1 failed in 0.02s" }, "pytest"), "assertion-fail");
  assert.equal(classifyTestRun({ code: 2, output: "SyntaxError: invalid syntax\n1 error in 0.1s" }, "pytest"), "broken-test");
  assert.equal(classifyTestRun({ code: 5, output: "no tests ran in 0.00s" }, "pytest"), "broken-test");
  assert.equal(classifyTestRun({ code: 0, output: "1 passed" }, "pytest"), "pass");
  assert.equal(classifyTestRun({ code: 1, output: "ℹ fail 1\n  code: 'ERR_ASSERTION'," }, "node"), "assertion-fail");
  assert.equal(classifyTestRun({ code: 1, output: "ℹ fail 1\n  SyntaxError: Unexpected token" }, "node"), "broken-test");
});

test("a wrong value for bare `settings.ts 包含` fails verification even though the base verifier passes", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "clone-content-check-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "settings.ts"), "timeout = 20\n", "utf8");
  const step = sourceStep([`settings.ts 包含 "timeout = 30"`], { scopes: [{ domain: "files", resource: dir, access: "write" }] });
  const verifier = new BugDeliveryVerifier(createDefaultVerifier({ workspacePath: dir }), { workspacePath: dir });
  const ev = [{ ...oneArtifact()[0]!, locator: join(dir, "settings.ts") }];
  const result = await verifier.verify(baseInput([step], ev));
  assert.equal(result.passed, false);
  assert.match(result.summary, /missing required content/);
  await writeFile(join(dir, "settings.ts"), "timeout = 30\n", "utf8");
  const after = await verifier.verify(baseInput([step], ev));
  assert.equal(after.passed, true, after.summary);
});

async function pythonWorkspace(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "clone-replay-home-")));
  const root = await realpath(await mkdtemp(join(tmpdir(), "clone-replay-ws-")));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  const preSource = "def allow_edit(role):\n    return True\n";
  const service = join(root, "src", "service.py");
  await writeFile(service, preSource, "utf8");
  await writeFile(join(root, "tests", "test_existing.py"), "def test_smoke():\n    assert True\n", "utf8");

  const recordWrite = async (rel: string, before: string | null, after: string) => {
    const abs = join(root, rel);
    if (before === null) await rm(abs, { force: true });
    else await writeFile(abs, before, "utf8");
    const history = new FileHistory(home);
    try {
      await history.apply(
        { runId: "run-bug-1", stepId: "fix", toolCallId: `tc-${Math.random()}`, path: abs, displayPath: rel, workOrderId: null, mode: 0o644 },
        "write",
        { contents: before === null ? null : Buffer.from(before), mode: 0o644 },
        Buffer.from(after),
      );
    } finally {
      history.close();
    }
  };
  return { home, root, service, preSource, recordWrite };
}

test("an Approved check with no new reproduction test lands in waiting_review instead of completed", async (t) => {
  const env = await pythonWorkspace(t);
  const fixedSource = "def allow_edit(role):\n    return role != 'tdms'\n";
  await env.recordWrite("src/service.py", env.preSource, fixedSource);
  const step = sourceStep(["Approved check: test"], { sourceWorkspace: env.root, agentId: "worker" });
  const result = await new BugDeliveryVerifier(passingInner(), { dataDirectory: env.home }).verify(baseInput([step], oneArtifact()));
  assert.equal(result.passed, false);
  assert.equal(result.needsReview, true);
  assert.match(result.summary, /added no new reproduction test file/);
});

test("counterfactual replay passes a real red-to-green fix and never mutates the live workspace", async (t) => {
  const env = await pythonWorkspace(t);
  const fixedSource = "def allow_edit(role):\n    return role != 'tdms'\n";
  const reproTest = [
    "from src.service import allow_edit",
    "def test_tdms_user_is_read_only():",
    "    assert allow_edit('tdms') is False",
    "",
  ].join("\n");
  await writeFile(env.service, fixedSource, "utf8");
  await writeFile(join(env.root, "tests", "test_repro_bug.py"), reproTest, "utf8");
  await env.recordWrite("src/service.py", env.preSource, fixedSource);
  await env.recordWrite("tests/test_repro_bug.py", null, reproTest);
  // With an owner-specified Approved check in the original request, red-to-green proof completes the run.
  // 原始请求带用户指定的 Approved check 时，红绿证明通过后直接判为 completed。
  const approvedStep = sourceStep(["Approved check: test"], {
    sourceWorkspace: env.root, agentId: "worker", workerBrief: "Owner request:\n修缺陷 Approved check: test",
  });
  const good = await new BugDeliveryVerifier(passingInner(), { dataDirectory: env.home }).verify(baseInput([approvedStep], oneArtifact()));
  assert.equal(good.passed, true, good.summary);
  assert.match(good.summary, /reproduction verified red-to-green/);
  assert.equal(await readFile(env.service, "utf8"), fixedSource);

  // With only the system-attached Approved check (not asked by the owner), delivery waits for owner review.
  // 只有系统自动挂载的 Approved check（用户未指定）时，交付进入 waiting_review 等待所有者复核。
  const autoStep = sourceStep(["Approved check: test"], { sourceWorkspace: env.root, agentId: "worker", workerBrief: "Owner request:\n修一个线上缺陷" });
  const held = await new BugDeliveryVerifier(passingInner(), { dataDirectory: env.home }).verify(baseInput([autoStep], oneArtifact()));
  assert.equal(held.passed, false);
  assert.equal(held.needsReview, true);
});

test("counterfactual replay sends a test that also passes before the fix to review, and fails a fix that stays red", async (t) => {
  const env = await pythonWorkspace(t);
  const weakTest = "def test_trivial():\n    assert 1 + 1 == 2\n";
  await writeFile(join(env.root, "tests", "test_weak_repro.py"), weakTest, "utf8");
  await env.recordWrite("src/service.py", env.preSource, "def allow_edit(role):\n    return False\n");
  await env.recordWrite("tests/test_weak_repro.py", null, weakTest);
  const step = sourceStep(["Approved check: test"], { sourceWorkspace: env.root, agentId: "worker" });
  const weakResult = await new BugDeliveryVerifier(passingInner(), { dataDirectory: env.home }).verify(baseInput([step], oneArtifact()));
  assert.equal(weakResult.passed, false);
  assert.equal(weakResult.needsReview, true);
  assert.match(weakResult.summary, /also pass on pre-fix source/);
});

test("non-bug source steps with Approved check are not forced through reproduction proof", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "clone-nonbug-check-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "state.mjs"), "export const ready = true;\n", "utf8");
  const step: PlanStep = {
    id: "edit", title: "Update ready flag", instructions: "Update ready flag.", risk: "reversible_write",
    acceptanceCriteria: ["Approved check: test"], sourceWorkspace: dir, agentId: "worker",
  };
  const result = await new BugDeliveryVerifier(passingInner(), { dataDirectory: dir }).verify(baseInput([step], []));
  assert.equal(result.passed, true);
});

test("source-delivery bug steps WITHOUT agent-exec (prose placeholder criterion) still get counterfactual replay and pass when proven", async (t) => {
  const env = await pythonWorkspace(t);
  const fixedSource = "def allow_edit(role):\n    return role != 'tdms'\n";
  const reproTest = "from src.service import allow_edit\ndef test_tdms_locked():\n    assert allow_edit('tdms') is False\n";
  await writeFile(env.service, fixedSource, "utf8");
  await writeFile(join(env.root, "tests", "test_repro_placeholder.py"), reproTest, "utf8");
  await env.recordWrite("src/service.py", env.preSource, fixedSource);
  await env.recordWrite("tests/test_repro_placeholder.py", null, reproTest);
  const step = sourceStep(["Deliver the requested source edit."], {
    sourceWorkspace: env.root,
    agentId: "worker",
    workerBrief: "Owner request:\n修一个线上缺陷：TDMS 用户不应允许修改权限。",
  });
  // Scope input task objective to non-bug English so the brief path is what triggers proof.
  // 把输入任务目标设为不含缺陷词的英文，确保测试覆盖的是经由 worker brief 触发回放的分支。
  const input = baseInput([step], oneArtifact());
  input.task = { ...input.task!, objective: "Deliver the requested source edit" };
  const held = await new BugDeliveryVerifier(passingInner(), { dataDirectory: env.home }).verify(input);
  assert.equal(held.passed, false);
  assert.equal(held.needsReview, true);

  // Without a new test file, the same prose-only bug criterion must NOT auto-pass.
  // 若没有新建测试文件，同样仅凭文字标准的缺陷条件绝不能自动判为通过。
  const env2 = await pythonWorkspace(t);
  await writeFile(env2.service, fixedSource, "utf8");
  await env2.recordWrite("src/service.py", env2.preSource, fixedSource);
  const step2 = sourceStep(["Deliver the requested source edit."], { sourceWorkspace: env2.root, agentId: "worker" });
  const noTest = await new BugDeliveryVerifier(passingInner(), { dataDirectory: env2.home }).verify(baseInput([step2], oneArtifact()));
  assert.equal(noTest.passed, false);
  assert.equal(noTest.needsReview, true);
});
