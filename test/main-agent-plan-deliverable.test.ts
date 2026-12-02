/**
 * A proposed plan must deliver what the owner asked for.
 *
 * Task 269 ended with an empty output directory: after two refused dispatches
 * the Main Agent proposed two read-only steps, promised the write step "once
 * step 1 and step 2 report back", and ended the turn — and nothing resumes a
 * Main Agent when a proposed run finishes. These tests pin the two changes
 * that close the gap: the declaration check on propose_work_plan
 * (validatePlanDeliverable, run before anything reaches the Kernel) and the
 * charter rule that tells the model why.
 *
 * 提案的计划必须交付所有者所要求的东西。
 *
 * 任务 269 结束时输出目录是空的：两次派发被拒之后，Main Agent 提案了两个只读步骤，
 * 承诺"等第 1 步和第 2 步汇报后再"写文件，然后结束了回合——而计划运行结束时，没有
 * 任何东西会重新唤起 Main Agent。这些测试钉住弥补这一缺口的两处改动：
 * propose_work_plan 上的声明检查（validatePlanDeliverable，在任何东西到达 Kernel 之前
 * 运行），以及告诉模型原因的 charter 规则。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { PlanStep } from "../src/core/contracts.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { MAIN_AGENT_CHARTER } from "../src/main-agent/prompt.ts";
import {
  createKernelRuntimeSession,
  kernelToolDefinitions,
  proposePlanToKernel,
  validatePlanDeliverable,
  type PlainKernelTool,
} from "../src/main-agent/tools/kernel-tools.ts";

/**
 * A step the Kernel accepts as written: a real executor id, capabilities that
 * match the risk, and a brief. 一个 Kernel 原样接受的步骤：真实的执行者 id、与风险
 * 等级相符的能力，以及一份简报。
 */
function step(id: string, risk: PlanStep["risk"]): Record<string, unknown> {
  return {
    id,
    title: `${id} title`,
    instructions: `${id} instructions.`,
    risk,
    acceptanceCriteria: [`${id} is done`],
    agentId: "worker",
    requiredCapabilities: risk === "read_only" ? ["research"] : ["research", "filesystem_write"],
    workerBrief: `Do ${id}: read what you need, then report.`,
  };
}

const READ_ONLY_PLAN = [step("read-a", "read_only"), step("read-b", "read_only")];
const WRITE_PLAN = [...READ_ONLY_PLAN, step("write-summary", "reversible_write")];

async function journalEvents(directory: string) {
  const journal = createJournalStore(directory);
  try {
    return await journal.list();
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

/**
 * A clone home, a workspace and the registered propose_work_plan tool, the
 * way the native Main Agent receives it.
 * 一个 clone home、一个工作区，以及原生 Main Agent 拿到的那份已注册的
 * propose_work_plan 工具。
 */
async function sandbox(t: TestContext): Promise<{ dataDirectory: string; tool: PlainKernelTool }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-plan-deliverable-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-plan-deliverable-ws-"));
  t.after(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  const tool = kernelToolDefinitions({ dataDirectory, workspacePath }).find((candidate) => candidate.name === "propose_work_plan");
  assert.ok(tool, "the tool table must offer propose_work_plan");
  return { dataDirectory, tool };
}

async function propose(tool: PlainKernelTool, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await tool.execute("call-propose", params);
  return JSON.parse(result.content.map((part) => part.text ?? "").join("\n")) as Record<string, unknown>;
}

test("validatePlanDeliverable refuses informationOnly together with a deliverable step and names one or the other", () => {
  const result = validatePlanDeliverable(WRITE_PLAN, { deliverableStepId: "write-summary", informationOnly: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /one or the other/);
  assert.match(result.error, /deliverableStepId/);
  assert.match(result.error, /informationOnly/);
});

test("validatePlanDeliverable accepts informationOnly on its own", () => {
  assert.deepEqual(validatePlanDeliverable(READ_ONLY_PLAN, { informationOnly: true }), {
    ok: true,
    declaration: { informationOnly: true },
  });
});

test("validatePlanDeliverable treats a null declaration field as absent", () => {
  // Tool parameters arrive as the model wrote them, and a model that means
  // "leave it out" writes null as often as "". Before this, null beside
  // informationOnly was refused as "one or the other" while "" and undefined
  // were accepted beside it.
  // 工具参数按模型写的样子到达，想说"不填"的模型写 null 和写 "" 一样多。在此之前，
  // null 与 informationOnly 并列会被拒为"二选一"，而 "" 与 undefined 并列却被接受。
  assert.deepEqual(validatePlanDeliverable(READ_ONLY_PLAN, { deliverableStepId: null, informationOnly: true }), {
    ok: true,
    declaration: { informationOnly: true },
  });
  assert.deepEqual(validatePlanDeliverable(WRITE_PLAN, { deliverableStepId: "write-summary", informationOnly: null }), {
    ok: true,
    declaration: { deliverableStepId: "write-summary" },
  });
  // Null on both sides is still neither, and the refusal names the two ways out.
  // 两侧都是 null 仍然是"都没给"，拒绝要点名两条出路。
  const neither = validatePlanDeliverable(WRITE_PLAN, { deliverableStepId: null, informationOnly: null });
  assert.equal(neither.ok, false);
  assert.match(neither.error, /what the owner asked for/);
});

test("validatePlanDeliverable names the type a wrongly typed declaration field needs", () => {
  // A model that sends "true" or 7 gets the refusal it got before plus one
  // sentence about the field it mistyped, so it learns the type and not only
  // that something is missing.
  // 发送 "true" 或 7 的模型得到的仍是以前的拒绝，外加一句关于写错类型的字段的话，
  // 使它学到需要的类型，而不只是缺了什么。
  const typedId = validatePlanDeliverable(WRITE_PLAN, { deliverableStepId: 7 });
  assert.equal(typedId.ok, false);
  assert.match(typedId.error, /what the owner asked for/);
  assert.match(typedId.error, /deliverableStepId must be a string/);
  assert.match(typedId.error, /the number 7/);

  for (const informationOnly of ["true", false, 1]) {
    const typedFlag = validatePlanDeliverable(WRITE_PLAN, { informationOnly });
    assert.equal(typedFlag.ok, false, String(informationOnly));
    assert.match(typedFlag.error, /what the owner asked for/);
    assert.match(typedFlag.error, /informationOnly must be the boolean true/);
    assert.equal((typedFlag as { error: string }).error.includes("deliverableStepId must be a string"), false);
  }
  assert.match((validatePlanDeliverable(WRITE_PLAN, { informationOnly: "true" }) as { error: string }).error, /the string "true"/);

  // A mistyped id beside informationOnly is still "one or the other", and the
  // sentence names the mistyped field.
  // 类型错误的 id 与 informationOnly 并列仍是"二选一"，且这句话点名写错的字段。
  const both = validatePlanDeliverable(WRITE_PLAN, { deliverableStepId: 7, informationOnly: true });
  assert.equal(both.ok, false);
  assert.match(both.error, /one or the other/);
  assert.match(both.error, /deliverableStepId must be a string/);

  // A well-typed declaration adds no sentence.
  // 类型正确的声明不添加这句话。
  const clean = validatePlanDeliverable(READ_ONLY_PLAN, { deliverableStepId: "write-summary" }) as { error: string };
  assert.match(clean.error, /what the owner asked for/);
  assert.doesNotMatch(clean.error, /must be a string/);
  assert.doesNotMatch(clean.error, /must be the boolean true/);
});

test("validatePlanDeliverable lists the ids a plan has as they are written, a numeric one included", () => {
  // The list is what the model compares its id with; dropping every id that
  // was not a string left "(none)" under a plan that had steps.
  // 这份清单是模型用来比对自己的 id 的；丢掉每个非字符串的 id，会让一份有步骤的计划
  // 下面写着"(none)"。
  const steps = [{ ...step("read-a", "read_only"), id: 7 }, step("read-b", "read_only")];
  const result = validatePlanDeliverable(steps, { deliverableStepId: "write-summary" }) as { error: string };
  assert.match(result.error, /The plan has these step ids: 7, "read-b"\./);
  assert.doesNotMatch(result.error, /\(none\)/);
});

test("the registered tool accepts informationOnly beside a null deliverableStepId, and the journal keeps only the declaration", async (t) => {
  const { dataDirectory, tool } = await sandbox(t);
  const result = await propose(tool, { summary: "Answer a question", steps: READ_ONLY_PLAN, deliverableStepId: null, informationOnly: true });

  assert.equal(result.accepted, true, JSON.stringify(result));
  assert.equal(result.runStatus, "queued");
  const trigger = (await journalEvents(dataDirectory)).find((event) => event.type === "trigger.received");
  assert.ok(trigger);
  assert.deepEqual((trigger.payload as { payload: Record<string, unknown> }).payload.ownerDeliverable, { informationOnly: true });
});

test("validatePlanDeliverable refuses a missing, empty or non-string deliverable step and names the two ways out", () => {
  for (const declaration of [
    {},
    { informationOnly: false },
    { informationOnly: "yes" },
    { deliverableStepId: "" },
    { deliverableStepId: "   " },
    { deliverableStepId: 7 },
    { deliverableStepId: ["write-summary"] },
    { deliverableStepId: null },
  ]) {
    const result = validatePlanDeliverable(WRITE_PLAN, declaration);
    assert.equal(result.ok, false, JSON.stringify(declaration));
    assert.match(result.error, /what the owner asked for/);
    assert.match(result.error, /deliverableStepId/);
    assert.match(result.error, /informationOnly/);
  }
});

test("validatePlanDeliverable refuses a deliverable step the plan does not have and lists the ids it has", () => {
  const result = validatePlanDeliverable(READ_ONLY_PLAN, { deliverableStepId: "write-summary" });
  assert.equal(result.ok, false);
  assert.match(result.error, /write-summary/);
  assert.match(result.error, /read-a/);
  assert.match(result.error, /read-b/);
});

test("validatePlanDeliverable refuses a read-only deliverable step and says how to get out", () => {
  // A read-only step cannot produce a deliverable the owner keeps; this is
  // the shape task 269 proposed.
  // 只读步骤产不出所有者能留下来的交付物；这正是任务 269 提案的形状。
  const result = validatePlanDeliverable(READ_ONLY_PLAN, { deliverableStepId: "read-a" });
  assert.equal(result.ok, false);
  assert.match(result.error, /read-a/);
  assert.match(result.error, /read_only/);
  assert.match(result.error, /write step/);
  assert.match(result.error, /informationOnly/);
});

test("validatePlanDeliverable accepts every other risk class as the delivering step", () => {
  for (const risk of ["reversible_write", "external_side_effect", "irreversible"] as const) {
    const plan = [step("read-a", "read_only"), step("deliver", risk)];
    assert.deepEqual(validatePlanDeliverable(plan, { deliverableStepId: "deliver" }), {
      ok: true,
      declaration: { deliverableStepId: "deliver" },
    }, risk);
  }
});

test("validatePlanDeliverable leaves steps the Kernel will reject to the Kernel", () => {
  // The deliverable check is about the declaration; malformed steps are the
  // Kernel's refusal, with the Kernel's message.
  // 交付检查只管声明；畸形的步骤由 Kernel 拒绝，用的是 Kernel 的消息。
  for (const steps of [undefined, null, "steps", 3, {}, ["not-an-object"], [null], [READ_ONLY_PLAN[0], 42]]) {
    assert.deepEqual(validatePlanDeliverable(steps, { deliverableStepId: "anything" }), {
      ok: true,
      declaration: { deliverableStepId: "anything" },
    }, JSON.stringify(steps));
    assert.deepEqual(validatePlanDeliverable(steps, { informationOnly: true }), {
      ok: true,
      declaration: { informationOnly: true },
    }, JSON.stringify(steps));
  }
});

test("the registered tool refuses a read-only plan with no declaration before any run is created", async (t) => {
  const { dataDirectory, tool } = await sandbox(t);
  const result = await propose(tool, { summary: "Read two things", steps: READ_ONLY_PLAN });

  assert.equal(result.accepted, false);
  assert.match(String(result.error), /what the owner asked for/);
  assert.match(String(result.error), /deliverableStepId/);
  assert.match(String(result.error), /informationOnly/);
  // The refusal carries the executors the way every other rejection does.
  // 这次拒绝与其他拒绝一样附上合法执行者。
  assert.ok(typeof result.validExecutors === "string" && result.validExecutors.length > 0);
  assert.equal(result.runId, undefined);

  const events = await journalEvents(dataDirectory);
  assert.equal(events.filter((event) => event.type === "trigger.received" || event.type === "run.created").length, 0);
});

test("the registered tool refuses a read-only plan that names a read-only deliverable step", async (t) => {
  const { dataDirectory, tool } = await sandbox(t);
  const result = await propose(tool, { summary: "Read two things", steps: READ_ONLY_PLAN, deliverableStepId: "read-b" });

  assert.equal(result.accepted, false);
  assert.match(String(result.error), /read_only/);
  assert.equal((await journalEvents(dataDirectory)).filter((event) => event.type === "run.created").length, 0);
});

test("the registered tool accepts a read-only plan declared informationOnly", async (t) => {
  const { dataDirectory, tool } = await sandbox(t);
  const result = await propose(tool, { summary: "Answer a question", steps: READ_ONLY_PLAN, informationOnly: true });

  assert.equal(result.accepted, true);
  assert.ok(typeof result.runId === "string");
  assert.equal(result.runStatus, "queued");

  const trigger = (await journalEvents(dataDirectory)).find((event) => event.type === "trigger.received");
  assert.ok(trigger);
  assert.deepEqual((trigger.payload as { payload: Record<string, unknown> }).payload.ownerDeliverable, { informationOnly: true });
});

test("the registered tool accepts a plan whose deliverable step writes, and the journal keeps the claim", async (t) => {
  const { dataDirectory, tool } = await sandbox(t);
  const result = await propose(tool, { summary: "Read then write", steps: WRITE_PLAN, deliverableStepId: "write-summary" });

  assert.equal(result.accepted, true);
  assert.ok(typeof result.runId === "string");
  assert.ok(typeof result.planId === "string");

  const events = await journalEvents(dataDirectory);
  const trigger = events.find((event) => event.type === "trigger.received");
  assert.ok(trigger);
  const payload = (trigger.payload as { payload: Record<string, unknown> }).payload;
  assert.equal(payload.source, "main-agent");
  assert.deepEqual(payload.ownerDeliverable, { deliverableStepId: "write-summary" });
  const plan = events.find((event) => event.type === "plan.created");
  assert.ok(plan, "an accepted proposal is journaled as a plan");
});

test("proposePlanToKernel without a declaration behaves as before", async (t) => {
  // About ten tests call proposePlanToKernel directly with a read-only review
  // step; the declaration is the tool's duty, not the Kernel path's.
  // 约十个测试直接用只读的审查步骤调用 proposePlanToKernel；声明是工具的职责，不是
  // Kernel 路径的。
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-plan-deliverable-direct-"));
  const { runtime, close } = await createKernelRuntimeSession(dataDirectory);
  t.after(async () => {
    close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  const result = await proposePlanToKernel(runtime, {
    summary: "Review",
    steps: [{ ...step("review-step", "read_only"), requiredCapabilities: ["research"] }],
  });
  assert.equal(result.accepted, true);

  const trigger = (await journalEvents(dataDirectory)).find((event) => event.type === "trigger.received");
  assert.ok(trigger);
  assert.equal("ownerDeliverable" in (trigger.payload as { payload: Record<string, unknown> }).payload, false);
});

test("propose_work_plan describes the two declaration fields to the model", () => {
  const dataDirectory = join(tmpdir(), "clone-ai-plan-deliverable-undescribed");
  const tool = kernelToolDefinitions({ dataDirectory }).find((candidate) => candidate.name === "propose_work_plan");
  assert.ok(tool);
  assert.match(tool.description, /what the owner asked for/);
  const properties = (tool.parameters as { properties: Record<string, { type?: string; description?: string }> }).properties;
  assert.equal(properties.deliverableStepId?.type, "string");
  assert.match(properties.deliverableStepId?.description ?? "", /owner asked for/);
  assert.equal(properties.informationOnly?.type, "boolean");
  assert.match(properties.informationOnly?.description ?? "", /question or a check/);
});

test("the charter tells the model that a plan must end with the step that delivers", () => {
  const bullet = MAIN_AGENT_CHARTER.split("\n").find((line) => line.startsWith("- Use propose_work_plan"));
  assert.ok(bullet, "the charter keeps its propose_work_plan bullet");
  assert.match(bullet, /every step the request needs/);
  assert.match(bullet, /nothing resumes the turn/);
  assert.match(bullet, /A worker that writes also reads/);
  assert.match(bullet, /read first with dispatch_task/);
  assert.match(bullet, /deliverableStepId/);
  assert.match(bullet, /informationOnly/);
  // The rule is added to the bullet, not in place of its closing instruction.
  // 规则是加在这条里的，而不是替换掉它收尾的指令。
  assert.match(bullet, /Tell the owner the runId and what happens next, then end the turn\.$/);
});
