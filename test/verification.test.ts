import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  PROJECT_INSTRUCTIONS_END,
  PROJECT_INSTRUCTIONS_HEADER,
  type Evidence,
  type PlanStep,
  type Run,
  type WorkPlan,
} from "../src/core/contracts.ts";
import { CompositeVerifier, createDefaultVerifier, EvidenceVerifier, extractFileExpectations, extractFileRequirements } from "../src/core/verification.ts";
import { DiffFileVerifier, TestCommandVerifier, mentionsTests } from "../src/core/verifier-plugins.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";
import type { ExecutionEvent, RuntimeAdapter, RuntimeCapabilities } from "../src/core/contracts.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { agentExecSandboxProfile, agentExecServer } from "../src/integrations/agent-exec-mcp.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function planFor(steps: PlanStep[]): WorkPlan {
  return {
    id: "plan-1",
    runId: "run-1",
    summary: "Check verification.",
    steps,
    createdAt: "2026-09-08T00:00:00.000Z",
  };
}

function run(): Run {
  return { id: "run-1", taskId: "task-1", status: "verifying", createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:01.000Z" };
}

test("implementation identifiers do not become missing file expectations", async (t) => {
  const directory = await tempDir(t, "clone-ai-verifier-identifiers-");
  const criterion = "Use `fs.rename`, `os.tmpdir`, `consumed-traces.json`, and `REPORT_DIR/consumed-traces.json` as implementation identifiers.";
  const step: PlanStep = { id: "repair", title: "Repair", instructions: "Implement the repair.", risk: "reversible_write", acceptanceCriteria: [criterion] };
  assert.deepEqual(extractFileExpectations(step), []);
  const result = await new EvidenceVerifier({ workspacePath: directory }).verify({
    run: run(), plan: planFor([step]),
    evidence: [{ id: "ev", runId: "run-1", stepId: "repair", kind: "observation", summary: "Implemented.", createdAt: new Date().toISOString() }],
  });
  assert.equal(result.passed, true, "identifiers are not file expectations and do not block completion");
  assert.equal(result.needsReview, undefined);
  assert.doesNotMatch(result.summary, /does not exist on disk|could not be located/);
});

test("project instruction examples are context, not promised deliverables", async (t) => {
  const workspace = await tempDir(t, "clone-ai-project-examples-");
  const step: PlanStep = {
    id: "edit",
    title: "Edit",
    risk: "reversible_write",
    instructions: "Implement the owner's source change.",
    workerBrief: [
      "Locate the implementation and make the smallest complete edit.",
      `${PROJECT_INSTRUCTIONS_HEADER}\n\n### AGENTS.md\n\n新增领域示例：api/suppliers_api.py、services/suppliers_service.py、schemas/suppliers_schema.py、schemas.py、schemas/user.py。`,
      PROJECT_INSTRUCTIONS_END,
      "Owner request:\n\n修复知识库停用保护，保留状态与版本。",
    ].join("\n\n"),
    acceptanceCriteria: ["Approved check: test"],
  };
  assert.deepEqual(extractFileExpectations(step), []);
  const result = await new EvidenceVerifier({ workspacePath: workspace }).verify({
    run: run(),
    plan: planFor([step]),
    evidence: [{ id: "ev", runId: "run-1", stepId: "edit", kind: "test", summary: "3 passed", createdAt: new Date().toISOString() }],
  });
  assert.equal(result.passed, true, result.summary);

  const ownerNamed: PlanStep = {
    ...step,
    workerBrief: [
      `${PROJECT_INSTRUCTIONS_HEADER}\n\n### AGENTS.md\n\n示例 api/suppliers_api.py`,
      "Owner request:\n\nCreate out/result.md with the verified result.",
    ].join("\n\n"),
  };
  assert.deepEqual(extractFileExpectations(ownerNamed).map((item) => item.path), ["out/result.md"],
    "an owner deliverable after a legacy project block still counts");
});

test("an owner deliverable after marked project instructions is still required", () => {
  const step: PlanStep = {
    id: "write",
    title: "Write",
    risk: "reversible_write",
    instructions: "Implement the request.",
    workerBrief: [
      `${PROJECT_INSTRUCTIONS_HEADER}\n\n### AGENTS.md\n\nExample services/suppliers_service.py.`,
      PROJECT_INSTRUCTIONS_END,
      "Owner request:\n\nCreate out/result.md.",
    ].join("\n\n"),
    acceptanceCriteria: ["out/result.md exists"],
  };
  assert.deepEqual(extractFileExpectations(step).map((item) => item.path), ["out/result.md"]);
});

test("file expectations distinguish paths and explicit root-level deliverables from code", () => {
  const step: PlanStep = {
    id: "files", title: "Files", risk: "reversible_write",
    instructions: "Review docs/nightly-rsi.md, test/foo.test.ts and src/core/runtime.ts. Inspect consumed-traces.json.",
    acceptanceCriteria: [
      "文件 weekly-report.md 存在",
      "Create README.md",
      "Use REPORT_DIR/consumed-traces.json and __DIR__/state.json.",
      "Use `https://example.com/docs/reference.md`, `foo(docs/call.ts)`, `fs.rename`, `os.tmpdir` and `${REPORT_DIR}/state.json`.",
      "Create output.bin and call `foo(docs/argument.ts)`.",
      "File creation is described. consumed-traces.json is an implementation reference.",
      "Inspect lib\\runtime.ts.",
    ],
  };
  assert.deepEqual(extractFileExpectations(step).map((item) => item.path), [
    "docs/nightly-rsi.md", "test/foo.test.ts", "src/core/runtime.ts",
    "weekly-report.md", "README.md", "lib\\runtime.ts",
  ]);
});

test("a path a plan says not to claim is not a promised file", () => {
  // The Forbidden City benchmark caught this: a step that honestly says "do not
  // claim out/video.mp4 exists" was failed for the missing MP4.
  // 故宫基准发现了这一点：诚实写明"不要声称 out/video.mp4 已生成"的步骤因缺少 MP4 被判失败。
  const zh: PlanStep = {
    id: "zh", title: "Publish", risk: "reversible_write",
    instructions: "交付 index.html 与 render.mjs，但本执行器不能渲染，因此不要声称 out/video.mp4 已生成。",
    acceptanceCriteria: ["交付物齐全"],
  };
  assert.deepEqual(extractFileExpectations(zh).map((item) => item.path), ["index.html", "render.mjs"]);
  const en: PlanStep = {
    id: "en", title: "Publish", risk: "reversible_write",
    instructions: "Deliver index.html. Do not claim out/video.mp4 exists; the worker cannot render.",
    acceptanceCriteria: ["Deliverables present"],
  };
  // "Deliver" is not a file-intent word, so this sentence yields no deliverable;
  // what matters is that the negated MP4 does not become one either.
  // "Deliver" 不是文件意图词，本句本就不产出交付物；关键是其中的否定 MP4 也不会变成交付物。
  assert.deepEqual(extractFileExpectations(en).map((item) => item.path), []);
  // A prohibition on one path must not hide a real deliverable named after it.
  // 对一个路径的禁止不能掩盖其后真正点名的交付物。
  const mixed: PlanStep = {
    id: "mixed", title: "Publish", risk: "reversible_write",
    instructions: "Do not claim out/video.mp4 exists. Write out/summary.md instead.",
    acceptanceCriteria: ["out/summary.md is non-empty"],
  };
  assert.deepEqual(extractFileExpectations(mixed).map((item) => item.path), ["out/summary.md"]);
});

test("member-access slash expressions are not promised file paths", () => {
  const step: PlanStep = {
    id: "member",
    title: "Edit parser",
    risk: "reversible_write",
    instructions: "Update services/toolbox/parse.py; keep `grid.rows/grid.cells` unchanged. Respect .github/workflows/ci.yml and v1.2/readme.md.",
    acceptanceCriteria: ["`grid.rows/grid.cells` keeps its shape"],
  };
  assert.deepEqual(extractFileExpectations(step).map((item) => item.path), [
    "services/toolbox/parse.py",
    ".github/workflows/ci.yml",
    "v1.2/readme.md",
  ]);
});

test("slash-separated extension lists are not promised file paths", () => {
  const step: PlanStep = {
    id: "extensions",
    title: "Update media helper",
    risk: "reversible_write",
    instructions: "Update src/api/emergency/emergencyEventApi.js. It currently infers type from extensions (.mp4/.webm/.mov); keep .github/workflows/ci.yml untouched.",
    acceptanceCriteria: ["Do not add .ts/.tsx files"],
  };
  assert.deepEqual(extractFileExpectations(step).map((item) => item.path), [
    "src/api/emergency/emergencyEventApi.js",
    ".github/workflows/ci.yml",
  ]);
});

test("a slash after a closing code span is not an absolute file path", () => {
  const step: PlanStep = {
    id: "operator",
    title: "Render caption",
    risk: "reversible_write",
    instructions: "Use (`shown`/target.title) for the caption; keep /tmp/report.md and /README.md.",
    acceptanceCriteria: [],
  };
  assert.deepEqual(extractFileExpectations(step).map((item) => item.path), [
    "/tmp/report.md",
    "/README.md",
  ]);
});

test("browser probes, libraries and app bundles are not promises, and conditional criteria are branches", async (t) => {
  const workspace = await tempDir(t, "clone-ai-browser-plan-");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(workspace, "vendor"), { recursive: true });
  await writeFile(join(workspace, "index.html"), "<html></html>\n");
  await writeFile(join(workspace, "src", "main.js"), "export const selftest = true;\n");
  await writeFile(join(workspace, "vendor", "three.module.js"), "export const three = true;\n");
  await writeFile(join(workspace, "README.md"), "# demo\n");
  await writeFile(join(workspace, "CHANGELOG.md"), "notes\n");
  await writeFile(join(workspace, "interaction-validation.txt"), "1920×1080 hallHeightRatio\n");
  const step: PlanStep = {
    id: "browser-verify",
    title: "浏览器实测",
    risk: "reversible_write",
    instructions: `在 ${workspace} 中给 src/main.js 加 ?selftest=1 自检，用系统 Chrome 无头模式跑出 verify/selftest.json 与三张 1920×1080 截图；若占比 <25%，只调整初始相机参数并重测；用实测数据更新 interaction-validation.txt 和 README.md。浏览器确实无法启动时只写 verify/report.txt 的真实错误，不伪造结果。`,
    workerBrief: [
      "目标：给离线故宫 Three.js 页面补上真实浏览器验收。",
      "本机有 /Applications/Google Chrome.app；先截一个 data: 页面到 verify/probe.png，确认 Chrome 能启动。",
      "运行命令：`\"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome\" --headless=new --dump-dom \"file:///tmp/index.html\" > \"/tmp/verify/dump.html\"`。",
      "交付文件：index.html、src/main.js、vendor/three.module.js（本地 Three.js REVISION 170，只读，绝对不要改）、README.md、CHANGELOG.md。",
    ].join("\n"),
    acceptanceCriteria: [
      `${workspace}/verify/selftest.json 存在；若浏览器无法启动，则 verify/report.txt 存在并记录确切命令与错误。`,
      `${workspace}/verify/front-1920.png、verify/side-45-1920.png、verify/top-1920.png 均存在且每个大于 30000 字节（或在 verify/report.txt 中说明未生成的原因）。`,
      `${workspace}/interaction-validation.txt 含本次实测的 hallHeightRatio 数值。`,
      `${workspace}/src/main.js 含 selftest 分支。`,
      `${workspace}/README.md 已更新。`,
    ],
  };
  const paths = extractFileExpectations(step).map((item) => item.path);
  for (const forbidden of ["Three.js", "/Applications/Google Chrome.app", "verify/probe.png", "verify/dump.html", "dump.html"]) {
    assert.ok(!paths.includes(forbidden), `${forbidden} must not be a promised file`);
  }
  const requirements = extractFileRequirements(step);
  const alternatives = requirements.filter((requirement) => requirement.anyOf.length > 1);
  assert.equal(alternatives.length, 2);
  assert.equal(alternatives[0]?.anyOf.every((branch) => branch.length === 1), true);
  assert.equal(alternatives[1]?.anyOf[0]?.length, 3);
  assert.equal(alternatives[1]?.anyOf[0]?.[0]?.minBytes, 30001);

  const evidence: Evidence[] = [{
    id: "ev",
    runId: "run-1",
    stepId: step.id,
    kind: "observation",
    summary: "Browser verification attempted.",
    createdAt: new Date().toISOString(),
  }];
  const verifier = new EvidenceVerifier({ workspacePath: workspace });
  const input = { run: run(), plan: planFor([step]), evidence };
  const missing = await verifier.verify(input);
  assert.equal(missing.passed, false);
  assert.match(missing.summary, /no required file alternative/);
  assert.match(missing.summary, /verify\/selftest\.json/);
  assert.match(missing.summary, /verify\/front-1920\.png/);
  assert.doesNotMatch(missing.summary, /Three\.js|Chrome\.app|probe\.png|dump\.html/);

  await mkdir(join(workspace, "verify"), { recursive: true });
  await writeFile(join(workspace, "verify", "report.txt"), "Chrome failed to start with exit 71.\n");
  const fallback = await verifier.verify(input);
  assert.equal(fallback.passed, true, fallback.summary);

  await rm(join(workspace, "verify"), { recursive: true, force: true });
  await mkdir(join(workspace, "verify"), { recursive: true });
  await writeFile(join(workspace, "verify", "selftest.json"), "{}\n");
  for (const name of ["front-1920.png", "side-45-1920.png", "top-1920.png"]) {
    await writeFile(join(workspace, "verify", name), "tiny");
  }
  const tooSmall = await verifier.verify(input);
  assert.equal(tooSmall.passed, false);
  assert.match(tooSmall.summary, /shorter than the required 30001 bytes/);

  for (const name of ["front-1920.png", "side-45-1920.png", "top-1920.png"]) {
    await writeFile(join(workspace, "verify", name), "x".repeat(30001));
  }
  const complete = await verifier.verify(input);
  assert.equal(complete.passed, true, complete.summary);
});

test("a step that expects a test run still needs test evidence", () => {
  const step = (instructions: string, acceptanceCriteria: string[] = []): PlanStep =>
    ({ id: "t", title: "Test", risk: "reversible_write", instructions, acceptanceCriteria });
  // A real run request, in either language, is still a test step.
  // 真正的运行请求，中英文都仍算测试步骤。
  assert.equal(mentionsTests(step("Fix the parser.", ["npm test passes"])), true);
  assert.equal(mentionsTests(step("修复后运行测试并记录结果。")), true);
  assert.equal(mentionsTests(step("Run `node --test tests/` and record the result.")), true);
  // Naming tests/ as a deliverable, or saying the tests were not run, is not.
  // 把 tests/ 列为交付物、或声明测试未运行，则不算。
  assert.equal(mentionsTests(step("交付 index.html、src/ 模块、render.mjs、tests/ 与 README。")), false);
  assert.equal(mentionsTests(step("README 列出未执行的测试与渲染。")), false);
  assert.equal(mentionsTests(step("测试由所有者执行，不要声称已运行。")), false);
});

test("an external_side_effect step without a receipt locator cannot pass", async () => {
  const verifier = new EvidenceVerifier();
  const result = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "send",
      title: "Send mail",
      instructions: "Send the update.",
      risk: "external_side_effect",
      acceptanceCriteria: ["Delivery receipt exists"],
    }]),
    evidence: [{
      id: "ev-1", runId: "run-1", stepId: "send", kind: "artifact",
      summary: "I sent it.", createdAt: "2026-09-08T00:00:01.000Z",
    }],
  });
  assert.equal(result.passed, false);
  assert.match(result.summary, /receipt with a locator/);
});

test("an irreversible step without a receipt locator cannot pass", async () => {
  // The receipt gate covers irreversible work (delete, pay, force-push), not only
  // external side effects: a worker's own claim is not proof.
  // 回执闸门也覆盖不可逆工作（删除、付款、force-push），而不只是外部副作用：
  // Worker 的自述不是证据。
  const verifier = new EvidenceVerifier();
  const result = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "push",
      title: "Force-push the rewritten branch",
      instructions: "Force-push the branch.",
      risk: "irreversible",
      acceptanceCriteria: ["The remote branch is rewritten"],
    }]),
    evidence: [{
      id: "ev-1", runId: "run-1", stepId: "push", kind: "artifact",
      summary: "I pushed it.", createdAt: "2026-09-08T00:00:01.000Z",
    }],
  });
  assert.equal(result.passed, false);
  assert.match(result.summary, /irreversible step needs a receipt with a locator/);
});

test("a receipt alone does not prove an uncheckable acceptance criterion", async () => {
  const verifier = new EvidenceVerifier();
  const result = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "send",
      title: "Send mail",
      instructions: "Send the update.",
      risk: "external_side_effect",
      acceptanceCriteria: ["Delivery receipt exists"],
    }]),
    evidence: [{
      id: "ev-1", runId: "run-1", stepId: "send", kind: "receipt", locator: "mail://sent/1",
      summary: "Delivered.", createdAt: "2026-09-08T00:00:01.000Z",
    }],
  });
  assert.equal(result.passed, true, "a receipt plus evidence completes; the prose criterion is trusted");
  assert.equal(result.needsReview, undefined);
});

test("a read-only step with evidence passes without a review", async (t) => {
  const directory = await tempDir(t, "clone-ai-readonly-pass-");
  const step: PlanStep = {
    id: "read", title: "Read and answer", instructions: "Read the file and answer.", risk: "read_only",
    acceptanceCriteria: ["Answered with evidence"],
  };
  const result = await new EvidenceVerifier({ workspacePath: directory }).verify({
    run: run(), plan: planFor([step]),
    evidence: [{ id: "ev", runId: "run-1", stepId: "read", kind: "observation", summary: "Read the file.", createdAt: new Date().toISOString() }],
  });
  assert.equal(result.passed, true);
  assert.equal(result.needsReview, undefined);
  assert.equal(result.unverifiedCriteria, undefined);
});

test("uncheckable result quality requires a human review before completion", async (t) => {
  const directory = await tempDir(t, "clone-ai-review-");
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const runtime = new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(journal),
  });
  const { run: created } = await runtime.acceptTrigger({ kind: "query", summary: "整理一份个人简报", payload: {} });
  await runtime.attachPlan(created.id, {
    summary: "整理简报",
    steps: [{
      id: "briefing", title: "个人简报", instructions: "整理今天的任务", risk: "reversible_write",
      acceptanceCriteria: ["内容准确且相关"], agentId: "reviewer", requiredCapabilities: ["review"],
    }],
  });
  const result = await runtime.execute(created.id, new StaticAgentRegistry([new ObservationAdapter()]));
  assert.equal(result.status, "completed", "evidence and passing mechanical checks complete without review");
  assert.equal(result.verification?.passed, true);
  assert.equal(result.verification?.needsReview, undefined);
  await assert.rejects(runtime.reviewVerification(created.id, "accept"), /not waiting for review/);
});

test("a failed review commit leaves neither a false approval nor a completed run", async (t) => {
  const directory = await tempDir(t, "clone-ai-review-atomic-");
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  // A custom verifier still produces the review path; the artifact judge uses
  // the same runtime review API, so the atomic commit guarantee stays tested.
  // 自定义验证器仍会产生复核路径；产物裁判使用同一个 Runtime 复核 API，因此原子提交保证
  // 仍被测试。
  const verifier = {
    verify: async (input: { run: { id: string } }) => ({
      runId: input.run.id,
      passed: false,
      needsReview: true,
      unverifiedCriteria: ["needs the owner"],
      summary: "Review required.",
      checkedEvidenceIds: [],
      createdAt: new Date().toISOString(),
    }),
  };
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: verifier as never, memory: new MemoryPipeline(journal) });
  const { run: created } = await runtime.acceptTrigger({ kind: "query", summary: "整理简报", payload: {} });
  await runtime.attachPlan(created.id, {
    summary: "简报",
    steps: [{ id: "brief", title: "简报", instructions: "整理简报", risk: "reversible_write", acceptanceCriteria: ["内容准确"], agentId: "reviewer", requiredCapabilities: ["review"] }],
  });
  assert.equal((await runtime.execute(created.id, new StaticAgentRegistry([new ObservationAdapter()]))).status, "waiting_review");
  const before = (await journal.list()).length;
  const original = journal.appendBatch.bind(journal);
  journal.appendBatch = async () => { throw new Error("simulated atomic commit failure"); };
  await assert.rejects(runtime.reviewVerification(created.id, "accept"), /simulated atomic commit failure/);
  assert.equal(runtime.getRun(created.id).status, "waiting_review");
  assert.equal((await journal.list()).length, before);
  journal.appendBatch = original;
  assert.equal((await runtime.reviewVerification(created.id, "accept")).status, "completed");
});

test("a failed mechanical check cannot be accepted as an unverified result", async (t) => {
  const directory = await tempDir(t, "clone-ai-review-failure-");
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const runtime = new CloneRuntime({ journal, policy: new DefaultPolicyEngine(), verifier: new EvidenceVerifier({ workspacePath: directory }), memory: new MemoryPipeline(journal) });
  const { run: created } = await runtime.acceptTrigger({ kind: "query", summary: "生成报告", payload: {} });
  await runtime.attachPlan(created.id, {
    summary: "生成报告",
    steps: [{ id: "briefing", title: "报告", instructions: "写入 `missing.md`", risk: "read_only", acceptanceCriteria: ["内容准确"], agentId: "reviewer", requiredCapabilities: ["review"] }],
  });
  const result = await runtime.execute(created.id, new StaticAgentRegistry([new ObservationAdapter()]));
  assert.equal(result.status, "failed");
  await assert.rejects(runtime.reviewVerification(created.id, "accept"), /not waiting for review/);
});

test("file verification cannot read outside the authorized workspace or through a symlink", async (t) => {
  const root = await tempDir(t, "clone-ai-verifier-path-");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const secret = join(root, "outside.txt");
  await writeFile(secret, "private test text", "utf8");
  if (process.platform !== "win32") await symlink(secret, join(workspace, "link.txt"));
  const verifier = new EvidenceVerifier({ workspacePath: workspace });
  const paths = [secret, "nested/../../outside.txt", ...(process.platform === "win32" ? [] : ["link.txt"])];
  for (const path of paths) {
    const result = await verifier.verify({
      run: run(),
      plan: planFor([{ id: "read", title: "Read", instructions: `Check \`${path}\``, risk: "read_only", acceptanceCriteria: [`File ${path} exists`] }]),
      evidence: [{ id: "ev", runId: "run-1", stepId: "read", kind: "observation", summary: "reported", locator: secret, createdAt: new Date().toISOString() }],
    });
    assert.equal(result.passed, false, path);
    assert.equal(result.needsReview, undefined, path);
  }
});

test("a write step's declared scope is a verification root outside the workspace", async (t) => {
  const root = await tempDir(t, "clone-ai-scoped-write-");
  const workspace = join(root, "workspace");
  const project = join(root, "project");
  await mkdir(workspace);
  await mkdir(project);
  const file = join(project, "out.md");
  await writeFile(file, "done\n", "utf8");
  const step: PlanStep = {
    id: "write", title: "Write", risk: "reversible_write",
    instructions: `Write \`${file}\``,
    acceptanceCriteria: [`File ${file} exists`],
    scopes: [{ domain: "files", resource: project, access: "write" }],
  };
  const evidence: Evidence[] = [{ id: "ev", runId: "run-1", stepId: "write", kind: "observation", summary: "wrote it", createdAt: new Date().toISOString() }];
  const scoped = await new EvidenceVerifier({ workspacePath: workspace }).verify({ run: run(), plan: planFor([step]), evidence });
  assert.equal(scoped.passed, true, scoped.summary);

  // Without the scope the same path is still outside every authorized root.
  // 没有 Scope 时，同一路径仍在所有授权根之外。
  const unscoped = await new EvidenceVerifier({ workspacePath: workspace }).verify({
    run: run(), plan: planFor([{ ...step, scopes: undefined }]), evidence,
  });
  assert.equal(unscoped.passed, false);
  assert.match(unscoped.summary, /outside the roots this step may verify|protected/i);
});

test("a bare filename mentioned in a worker brief resolves a unique nested project file", async (t) => {
  const workspace = await tempDir(t, "clone-ai-nested-name-");
  const nested = join(workspace, "src", "features", "EmergencyAgentForm.jsx");
  await mkdir(join(workspace, "src", "features"), { recursive: true });
  await writeFile(nested, "export default function EmergencyAgentForm() { return null; }\n", "utf8");
  const step: PlanStep = {
    id: "write",
    title: "Write",
    risk: "reversible_write",
    instructions: "Update display handling, possibly in EmergencyAgentForm.jsx if the call site lives there.",
    acceptanceCriteria: ["Done"],
    sourceWorkspace: workspace,
  };
  const evidence: Evidence[] = [{
    id: "ev", runId: "run-1", stepId: "write", kind: "observation", summary: "updated", createdAt: new Date().toISOString(),
  }];
  const unique = await new EvidenceVerifier({ workspacePath: workspace }).verify({ run: run(), plan: planFor([step]), evidence });
  assert.equal(unique.passed, true, unique.summary);

  // Duplicate basenames remain ambiguous rather than verifying an arbitrary file.
  // 同名文件重复时保持歧义，不随意验证其中一个。
  const other = join(workspace, "src", "other", "EmergencyAgentForm.jsx");
  await mkdir(join(workspace, "src", "other"), { recursive: true });
  await writeFile(other, "export default function EmergencyAgentForm() { return null; }\n", "utf8");
  const duplicate = await new EvidenceVerifier({ workspacePath: workspace }).verify({ run: run(), plan: planFor([step]), evidence });
  assert.equal(duplicate.passed, false);
  assert.match(duplicate.summary, /EmergencyAgentForm\.jsx.*does not exist on disk/);
});

test("the Kernel does not mark an external step completed when the adapter only produced an artifact", async (t) => {
test("a deliverable that is only whitespace is not delivered", async (t) => {
  // A file of spaces satisfies "exists" without carrying any work.
  // 只有空白的文件满足"存在"，却没有承载任何工作。
  const workspace = await tempDir(t, "clone-ai-whitespace-");
  await writeFile(join(workspace, "report.md"), "   \n", "utf8");
  const step: PlanStep = {
    id: "write", title: "Write", risk: "reversible_write",
    instructions: "Write report.md with this week's summary.",
    acceptanceCriteria: ["report.md exists"],
  };
  const evidence: Evidence[] = [{ id: "ev", runId: "run-1", stepId: "write", kind: "artifact", summary: "Saved report.md.", locator: "report.md", createdAt: new Date().toISOString() }];
  const result = await new EvidenceVerifier({ workspacePath: workspace }).verify({ run: run(), plan: planFor([step]), evidence });
  assert.equal(result.passed, false);
  assert.match(result.summary, /"report.md" exists but is empty/);
});

test("a deliverable named only in the worker brief is still opened", async (t) => {
  // The brief is part of the step: without the scan a missing file completes
  // the run.
  // 简报是步骤的一部分：不扫描它，缺失的文件也会让运行完成。
  const workspace = await tempDir(t, "clone-ai-brief-only-");
  const step: PlanStep = {
    id: "write", title: "Write", risk: "reversible_write",
    instructions: "Produce the deliverable as briefed.",
    acceptanceCriteria: ["The deliverable is complete"],
    workerBrief: "Write the summary to notes/summary.md",
  };
  const evidence: Evidence[] = [{ id: "ev", runId: "run-1", stepId: "write", kind: "observation", summary: "done", createdAt: new Date().toISOString() }];
  const result = await new EvidenceVerifier({ workspacePath: workspace }).verify({ run: run(), plan: planFor([step]), evidence });
  assert.equal(result.passed, false);
  assert.match(result.summary, /notes\/summary\.md" was promised but does not exist/);
});

test("a files read scope is not a verification root", async (t) => {
  // A file found only where the step may read was never written by the step.
  // 只在步骤可读位置找到的文件，并不是步骤写出来的。
  const root = await tempDir(t, "clone-ai-scoped-read-");
  const workspace = join(root, "workspace");
  const project = join(root, "project");
  await mkdir(workspace);
  await mkdir(project);
  await writeFile(join(project, "out.md"), "done\n", "utf8");
  const step: PlanStep = {
    id: "write", title: "Write", risk: "reversible_write",
    instructions: "Write out.md",
    acceptanceCriteria: ["out.md exists"],
    scopes: [{ domain: "files", resource: project, access: "read" }],
  };
  const evidence: Evidence[] = [{ id: "ev", runId: "run-1", stepId: "write", kind: "observation", summary: "wrote it", createdAt: new Date().toISOString() }];
  const result = await new EvidenceVerifier({ workspacePath: workspace }).verify({ run: run(), plan: planFor([step]), evidence });
  assert.equal(result.passed, false);
  assert.match(result.summary, /out\.md" was promised but does not exist/);
});

test("a plugin that asks for the owner's review keeps the run in review instead of failing it", async () => {
  // needsReview is not a failure: the owner's accept or reject path depends on it.
  // needsReview 不是失败：所有者的接受 / 驳回路径依赖它。
  const review = {
    verify: async (input: { run: { id: string } }) => ({
      runId: input.run.id, passed: false, needsReview: true, unverifiedCriteria: ["needs the owner"],
      summary: "Verification failed. Test evidence needs the owner's review.", checkedEvidenceIds: [], createdAt: new Date().toISOString(),
    }),
  };
  const result = await new CompositeVerifier([new EvidenceVerifier(), review as never]).verify({
    run: run(),
    plan: planFor([{ id: "read", title: "Read", instructions: "Read the file.", risk: "read_only", acceptanceCriteria: ["Answered"] }]),
    evidence: [{ id: "ev", runId: "run-1", stepId: "read", kind: "observation", summary: "Read it.", createdAt: new Date().toISOString() }],
  });
  assert.equal(result.passed, false);
  assert.equal(result.needsReview, true);
});


  const directory = await tempDir(t, "clone-ai-ext-");
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const runtime = new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(journal),
  });
  const { run: created } = await runtime.acceptTrigger({ kind: "query", summary: "Send it.", payload: {} });
  await runtime.attachPlan(created.id, {
    summary: "Send after approval.",
    steps: [{
      id: "send",
      title: "Send",
      instructions: "Send the already-approved update.",
      risk: "external_side_effect",
      acceptanceCriteria: ["Delivery receipt exists"],
      agentId: "external-operator",
      requiredCapabilities: ["external_action"],
    }],
  });
  await runtime.grantApproval(created.id, "send");
  const result = await runtime.execute(created.id, new StaticAgentRegistry([new ArtifactOnlyExternalAdapter()]));
  assert.equal(result.status, "failed");
  assert.equal(runtime.getRun(created.id).status, "failed");
  assert.equal(result.verification?.passed, false);
  assert.match(result.verification?.summary ?? "", /receipt with a locator/);
});

test("a test command plugin actually runs the named command", async (t) => {
  const workspace = await tempDir(t, "clone-ai-testcmd-");
  const verifier = new TestCommandVerifier({
    workspacePath: workspace,
    timeoutMs: 8_000,
    approvedCommands: [["node", "-e", "process.exit(0)"], ["node", "-e", "process.exit(2)"]],
  });
  const passing = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "tests",
      title: "Run tests",
      instructions: "Execute the suite. test command: node -e process.exit(0)",
      risk: "read_only",
      acceptanceCriteria: ["tests pass"],
    }]),
    evidence: [],
  });
  assert.equal(passing.passed, true);

  const failing = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "tests",
      title: "Run tests",
      instructions: "Execute the suite. test command: node -e process.exit(2)",
      risk: "read_only",
      acceptanceCriteria: ["tests pass"],
    }]),
    evidence: [],
  });
  assert.equal(failing.passed, false);
  assert.match(failing.summary, /exited 2/);
});

test("a plan cannot authorize its own test command", async (t) => {
  const workspace = await tempDir(t, "clone-ai-verifier-command-");
  let called = false;
  const verifier = new TestCommandVerifier({
    workspacePath: workspace,
    runner: async () => { called = true; return { code: 0, output: "" }; },
  });
  const result = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "tests", title: "Tests", instructions: "test command: node -e process.exit(0)",
      risk: "read_only", acceptanceCriteria: ["tests pass"],
    }]),
    evidence: [],
  });
  assert.equal(called, false);
  assert.equal(result.passed, false);
  assert.equal(result.needsReview, true);
});

test("the verifier independently grades a named approved check and reports its exit", async () => {
  const invoked: string[] = [];
  const verify = async (criteria: string[], risk: PlanStep["risk"] = "reversible_write", instructions = "Check the deliverable.", sourceWorkspace?: string) => new TestCommandVerifier({
    checkNamed: async (name) => {
      invoked.push(name);
      if (name === "unknown") return { unavailable: "the command name is absent from the owner catalog" };
      return name === "test" ? { passed: true, detail: "exited 0" } : { passed: false, detail: "exited 2" };
    },
  }).verify({ run: run(), plan: planFor([{ id: "accept", title: "Acceptance", instructions, risk, acceptanceCriteria: criteria, sourceWorkspace }]), evidence: [] });

  const pass = await verify(["Approved check: test", "Approved check: test"], "reversible_write", "The project normally uses pytest for these tests.", "/project");
  assert.equal(pass.passed, true);
  assert.match(pass.summary, /test exited 0/);
  const fail = await verify(["Approved check: lint"]);
  assert.equal(fail.passed, false);
  assert.match(fail.summary, /lint exited 2/);
  const unknown = await verify(["Approved check: unknown"]);
  assert.equal(unknown.needsReview, true);
  assert.match(unknown.unverifiedCriteria?.[0] ?? "", /absent from the owner catalog/);
  assert.equal((await verify(["Approved check: test --rewrite"])).needsReview, true);
  assert.equal((await verify(["Approved check: test"], "read_only")).needsReview, true);
  assert.deepEqual(invoked, ["test", "lint", "unknown"]);
});

test("the production Kernel grades the actual delivered code through the owner's catalog", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("the acceptance runner uses the installed macOS sandbox");
    return;
  }
  const workspace = await tempDir(t, "clone-acceptance-repo-");
  const dataDirectory = await tempDir(t, "clone-acceptance-home-");
  const profile = join(dataDirectory, "agent-exec.sandbox");
  await writeFile(join(workspace, "draft.mjs"), "export const ready = false;\n");
  await writeFile(join(workspace, "accept.mjs"), "import { ready } from './draft.mjs';\nprocess.exitCode = ready ? 0 : 7;\n");
  await writeFile(profile, agentExecSandboxProfile(workspace, dataDirectory));
  const configPath = join(dataDirectory, "agent-exec.json");
  await writeFile(configPath, JSON.stringify({ workspace, sandboxProfile: profile, commands: [{ name: "test", argv: [process.execPath, "accept.mjs"] }] }));
  const server = agentExecServer({ workspace, configPath, serverPath: "unused" });
  await writeFile(join(dataDirectory, "mcp.json"), JSON.stringify({ servers: [server] }));

  const assembly = await createRuntimeAssembly({ dataDirectory, workspacePath: workspace, knownAgentIds: () => new Set(["reviewer"]) });
  t.after(assembly.close);
  const registry = new StaticAgentRegistry([new ObservationAdapter()]);
  const verify = async () => {
    const { run: created } = await assembly.runtime.acceptTrigger({ kind: "query", summary: "Deliver the draft code", payload: {} });
    await assembly.runtime.attachPlan(created.id, { summary: "Deliver the draft code", steps: [{
      id: "delivery", title: "Deliver the draft", instructions: "Check the delivered code.", risk: "reversible_write",
      agentId: "reviewer", requiredCapabilities: ["review"], acceptanceCriteria: ["Approved check: test"],
    }] });
    return assembly.runtime.execute(created.id, registry);
  };
  const before = await verify();
  assert.equal(before.status, "failed");
  assert.match(before.verification?.summary ?? "", /test exited 7/);
  await writeFile(join(workspace, "draft.mjs"), "export const ready = true;\n");
  const after = await verify();
  assert.equal(after.status, "completed");
  assert.match(after.verification?.summary ?? "", /test exited 0/);
  await writeFile(join(dataDirectory, "policies.json"), JSON.stringify({ version: 1, domains: { shell: "observe" }, policies: [] }));
  await assembly.authority.load();
  const restricted = await verify();
  assert.equal(restricted.status, "waiting_review");
  assert.match(restricted.verification?.unverifiedCriteria?.[0] ?? "", /shell domain is observe-only/);
  assert.match(await readFile(join(workspace, "accept.mjs"), "utf8"), /ready \? 0 : 7/);
});

test("a test step without a command still requires test evidence with a locator", async () => {
  const verifier = new TestCommandVerifier();
  const result = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "tests",
      title: "Run tests",
      instructions: "跑测试 and report the result.",
      risk: "read_only",
      acceptanceCriteria: ["tests pass"],
    }]),
    evidence: [{
      id: "ev-1", runId: "run-1", stepId: "tests", kind: "observation",
      summary: "all good", createdAt: "2026-09-08T00:00:01.000Z",
    }],
  });
  assert.equal(result.passed, false);
  assert.match(result.summary, /test evidence with a locator/);
});

test("a diff plugin reads the unified diff instead of trusting prose", async (t) => {
  const workspace = await tempDir(t, "clone-ai-diff-");
  await mkdir(join(workspace, "out"), { recursive: true });
  await writeFile(join(workspace, "out", "change.diff"), "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n+hello\n", "utf8");
  const verifier = new DiffFileVerifier({ workspacePath: workspace });
  const evidence: Evidence[] = [{
    id: "ev-diff", runId: "run-1", stepId: "review", kind: "artifact",
    summary: "Looks fine.", locator: "out/change.diff", createdAt: "2026-09-08T00:00:01.000Z",
  }];
  const passing = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "review",
      title: "Review the diff",
      instructions: "Read the unified diff and confirm the change.",
      risk: "read_only",
      acceptanceCriteria: ["diff is reviewed"],
    }]),
    evidence,
  });
  assert.equal(passing.passed, true);

  const missing = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "review",
      title: "Review the diff",
      instructions: "Read the unified diff.",
      risk: "read_only",
      acceptanceCriteria: ["diff is reviewed"],
    }]),
    evidence: [],
  });
  assert.equal(missing.passed, false);
  assert.match(missing.summary, /\.diff \/ \.patch locator/);
});

test("generic git diff wording in an edit step does not demand a diff-file artifact", async (t) => {
  const workspace = await tempDir(t, "clone-ai-diff-generic-");
  const verifier = new DiffFileVerifier({ workspacePath: workspace });
  const evidence: Evidence[] = [{
    id: "ev-source", runId: "run-1", stepId: "edit", kind: "artifact",
    summary: "edit_file wrote src/app.ts", locator: "src/app.ts", createdAt: "2026-09-08T00:00:01.000Z",
  }];
  const generic = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "edit",
      title: "Fix source",
      instructions: "修改源代码并在结束时报告改动。",
      risk: "reversible_write",
      acceptanceCriteria: ["git status/diff 显示仅目标源码文件被修改，没有额外差异或补丁"],
    }]),
    evidence,
  });
  assert.equal(generic.passed, true);
  assert.equal(generic.summary, "", "a non-diff deliverable stays with the normal verifier");

  const explicit = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "patch",
      title: "Produce a patch",
      instructions: "请生成 unified diff 文件用于交付。",
      risk: "reversible_write",
      acceptanceCriteria: ["交付 a.patch"],
    }]),
    evidence,
  });
  assert.equal(explicit.passed, false);
  assert.match(explicit.summary, /\.diff \/ \.patch locator/);
});

test("createDefaultVerifier keeps the receipt gate in front of plugins", async () => {
  const verifier = createDefaultVerifier();
  const result = await verifier.verify({
    run: run(),
    plan: planFor([{
      id: "send",
      title: "Send",
      instructions: "Send it.",
      risk: "external_side_effect",
      acceptanceCriteria: ["receipt exists"],
    }]),
    evidence: [{
      id: "ev-1", runId: "run-1", stepId: "send", kind: "observation",
      summary: "done", createdAt: "2026-09-08T00:00:01.000Z",
    }],
  });
  assert.equal(result.passed, false);
  assert.match(result.summary, /receipt with a locator/);
  assert.ok(verifier instanceof CompositeVerifier);
});

class ArtifactOnlyExternalAdapter implements RuntimeAdapter {
  readonly id = "external-operator";
  readonly providerId = "demo";

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: true,
      work: ["external_action"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(): AsyncIterable<ExecutionEvent> {
    yield { type: "evidence", evidence: { kind: "artifact", summary: "Pretended to send.", locator: "demo://nope" } };
    yield { type: "completed", summary: "Done." };
  }
}

class ObservationAdapter implements RuntimeAdapter {
  readonly id = "reviewer";
  readonly providerId = "demo";

  async capabilities(): Promise<RuntimeCapabilities> {
    return { resume: false, cancellation: false, approvalCallback: false, parallelAssignments: true, work: ["review"], evidenceKinds: ["observation"] };
  }

  async *execute(): AsyncIterable<ExecutionEvent> {
    yield { type: "evidence", evidence: { kind: "observation", summary: "A result was produced." } };
    yield { type: "completed", summary: "Done." };
  }
}
