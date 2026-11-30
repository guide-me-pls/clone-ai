import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runQuery, shouldUseDeterministicPlanner } from "../src/application/run-query.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { createScriptedAgentRegistry } from "./fixtures/scripted-adapter.ts";
import { LlmWorkPlanner, OpenAIResponsesPlannerModel, type PlanningAgent, type StructuredPlannerModel } from "../src/planning/llm-planner.ts";

const agents: PlanningAgent[] = [
  { id: "direct-responder", providerId: "codex-cli", role: "direct", capabilities: ["direct_response"] },
  { id: "context-researcher", providerId: "claude-code", role: "research", capabilities: ["research", "filesystem_read"] },
  { id: "evidence-reviewer", providerId: "pi", role: "review", capabilities: ["review"] },
];

test("LLM planner converts a bounded structured proposal into a WorkPlan", async () => {
  const planner = new LlmWorkPlanner(new ScriptedPlannerModel([directPlan()]));

  const plan = await planner.plan({ query: "解释术语", recalledMemories: ["回答尽量简洁"], availableAgents: agents });

  assert.equal(plan.steps[0]?.agentId, "direct-responder");
  assert.deepEqual(plan.steps[0]?.requiredCapabilities, ["direct_response"]);
});

test("LLM planner requests one correction when the model selects a missing capability", async () => {
  const invalid = directPlan();
  const execution = invalid.steps[0]?.execution as Record<string, unknown>;
  execution.requiredCapabilities = ["external_action"];
  const model = new ScriptedPlannerModel([invalid, directPlan()]);
  const planner = new LlmWorkPlanner(model);

  const plan = await planner.plan({ query: "解释术语", recalledMemories: [], availableAgents: agents });

  assert.equal(plan.steps[0]?.id, "answer");
  assert.match(model.corrections[1] ?? "", /previous work-plan proposal was rejected/i);
});

test("LLM planner rejects an external work order without a durable receipt", async () => {
  const unsafe = {
    summary: "Publish a note.",
    steps: [{
      id: "publish",
      title: "Publish",
      instructions: "Publish the approved note.",
      risk: "external_side_effect",
      acceptanceCriteria: ["A receipt exists."],
      execution: {
        kind: "subagents",
        agentId: null,
        requiredCapabilities: [],
        orders: [{
          id: "publish-note",
          agentId: null,
          role: "custom",
          title: "Publish note",
          objective: "Publish a note.",
          requiredCapabilities: ["review"],
          expectedArtifacts: [{ id: "note", kind: "artifact", description: "A note", required: true, locatorRequired: false }],
          acceptanceCriteria: ["It is published."],
          risk: "external_side_effect",
          dependsOn: [],
        }],
      },
    }],
  };
  const planner = new LlmWorkPlanner(new ScriptedPlannerModel([unsafe, unsafe]));

  await assert.rejects(
    () => planner.plan({ query: "发布", recalledMemories: [], availableAgents: agents }),
    /durable receipt contract/,
  );
});


test("a risky work order is single-shot while an ordinary one may retry", async () => {
  // Retrying an external action can duplicate a real-world effect.
  // 重试外部动作可能重复真实世界的副作用。
  const external = {
    summary: "Publish a note.",
    steps: [{
      id: "publish", title: "Publish", instructions: "Publish the approved note.",
      risk: "external_side_effect", acceptanceCriteria: ["A receipt exists."],
      execution: {
        kind: "subagents", agentId: null, requiredCapabilities: [],
        orders: [{
          id: "publish-note", agentId: null, role: "custom", title: "Publish note", objective: "Publish a note.",
          requiredCapabilities: ["review"],
          expectedArtifacts: [
            { id: "note", kind: "artifact", description: "A note", required: true, locatorRequired: false },
            { id: "receipt", kind: "receipt", description: "The gateway receipt", required: true, locatorRequired: true },
          ],
          acceptanceCriteria: ["It is published."], risk: "external_side_effect", dependsOn: [],
        }],
      },
    }],
  };
  const publish = await new LlmWorkPlanner(new ScriptedPlannerModel([external]))
    .plan({ query: "发布", recalledMemories: [], availableAgents: agents });
  assert.equal(publish.steps[0]?.subagents?.[0]?.budget.maxAttempts, 1);

  const research = await new LlmWorkPlanner(new ScriptedPlannerModel([researchPlan()]))
    .plan({ query: "调研这个主题", recalledMemories: [], availableAgents: agents });
  assert.equal(research.steps[0]?.subagents?.[0]?.budget.maxAttempts, 2);
});

test("a proposal with four steps is accepted", async () => {
  // The bound is eight steps; a four-step plan is a valid plan.
  // 上限是八个步骤；四步的计划是合法计划。
  const proposal = { summary: "Four steps.", steps: [1, 2, 3, 4].map((index) => ({ ...directPlan().steps[0], id: `answer-${index}` })) };

  const plan = await new LlmWorkPlanner(new ScriptedPlannerModel([proposal]))
    .plan({ query: "解释术语", recalledMemories: [], availableAgents: agents });

  assert.equal(plan.steps.length, 4);
});

test("LLM planner permits a first-wave work order with no dependencies", async () => {
  const planner = new LlmWorkPlanner(new ScriptedPlannerModel([researchPlan()]));

  const plan = await planner.plan({ query: "调研这个主题", recalledMemories: [], availableAgents: agents });

  const [order] = plan.steps[0]?.subagents ?? [];
  assert.equal(order?.id, "research");
  assert.deepEqual(order?.dependsOn, undefined);
  assert.deepEqual(order?.inputs.map((input) => input.name), ["request"]);
});

test("OpenAI Responses planner forces exactly one structured function call", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "test-key",
    model: "test-model",
    fetcher: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(directPlan()) }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const proposal = await model.createWorkPlan({ planning: { query: "解释术语", recalledMemories: [], availableAgents: agents } });

  assert.equal((requestBody?.tool_choice as { name?: string }).name, "create_work_plan");
  assert.equal(((requestBody?.tools as Array<{ strict?: boolean }>)[0]?.strict), true);
  assert.equal((proposal as { summary?: string }).summary, "Answer directly.");
});

test("the strict create_work_plan schema closes every object, down to the expected artifacts", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "test-key",
    model: "test-model",
    fetcher: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(researchPlan()) }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  await model.createWorkPlan({ planning: { query: "调研这个主题", recalledMemories: [], availableAgents: agents } });

  // Strict mode refuses a tool whose objects allow extra properties, and the
  // expected artifact is the smallest object in the schema; a stray key there
  // must be refused by the API rather than silently dropped by the decoder.
  // 严格模式会拒绝对象允许额外属性的工具，而预期产物是 schema 里最小的对象；
  // 那里多出的键应由 API 拒绝，而不是被解码器静默丢弃。
  const at = (node: unknown, ...keys: string[]): Record<string, unknown> => keys.reduce<Record<string, unknown>>(
    (current, key) => current[key] as Record<string, unknown>, node as Record<string, unknown>);
  const tools = requestBody?.tools as Array<{ parameters: Record<string, unknown> }>;
  const orders = at(tools[0]!.parameters, "properties", "steps", "items", "properties", "execution", "properties", "orders", "items");
  assert.equal(orders.additionalProperties, false);
  assert.equal(at(orders, "properties", "expectedArtifacts", "items").additionalProperties, false);
});

test("OpenAI Responses planner copies token usage from the API body", async () => {
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "test-key",
    model: "test-model",
    fetcher: async () => new Response(JSON.stringify({
      output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(directPlan()) }],
      usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
  });

  await model.createWorkPlan({ planning: { query: "解释术语", recalledMemories: [], availableAgents: agents } });
  const usage = model.takeLastUsage();
  assert.equal(usage?.modelId, "test-model");
  assert.equal(usage?.provider, "openai");
  assert.equal(usage?.inputTokens, 11);
  assert.equal(usage?.outputTokens, 7);
  assert.equal(usage?.totalTokens, 18);
});

test("OpenAI Responses planner retries 429 then succeeds", async () => {
  let calls = 0;
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "test-key",
    model: "test-model",
    retryDelaysMs: [0],
    fetcher: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(directPlan()) }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const proposal = await model.createWorkPlan({ planning: { query: "解释术语", recalledMemories: [], availableAgents: agents } });
  assert.equal(calls, 2);
  assert.equal((proposal as { summary?: string }).summary, "Answer directly.");
});

test("OpenAI Responses planner does not retry a 400", async () => {
  let calls = 0;
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "test-key",
    model: "test-model",
    retryDelaysMs: [0],
    fetcher: async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "bad request" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  await assert.rejects(
    () => model.createWorkPlan({ planning: { query: "解释术语", recalledMemories: [], availableAgents: agents } }),
    /OpenAI Responses API error \(400\)/,
  );
  assert.equal(calls, 1);
});

test("a read-only request bypasses the injected LLM planner", async () => {
  assert.equal(shouldUseDeterministicPlanner("仅读取当前工作区根目录 README.md；不要修改任何文件。"), true);
  assert.equal(shouldUseDeterministicPlanner("解释这个术语"), false);
  assert.equal(shouldUseDeterministicPlanner("解释这个术语", "只读取 README，不要修改任何文件。"), true);

  const directory = await mkdtemp(join(tmpdir(), "clone-ai-read-only-planner-"));
  try {
    // An empty script throws if the planner is called at all. The run must use
    // the deterministic read-only step instead.
    // 空脚本一旦被调用就抛错；运行必须改用确定性的只读步骤。
    const model = new ScriptedPlannerModel([]);
    const result = await runQuery(directory, "仅读取当前工作区根目录 README.md，用中文三句话说明项目是什么；不要读取其他文件，也不要修改任何文件。", {}, undefined, {
      planner: new LlmWorkPlanner(model),
      agents: createScriptedAgentRegistry(),
    });
    assert.equal(model.corrections.length, 0, "the LLM planner must not be called for a read-only request");
    assert.notEqual(result.status, "failed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("workflow uses an injected LLM planner before it dispatches an executor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-llm-planner-"));
  try {
    // The one executor is "worker"; a planner may only name an available agent.
    // 唯一的执行者是 "worker"；Planner 只能点名可用的 Agent。
    const proposal = directPlan();
    (proposal.steps[0]!.execution as Record<string, unknown>).agentId = "worker";
    const model = new ScriptedPlannerModel([proposal]);
    // The registry is injected explicitly: production has no implicit fake
    // fallback, so a test that must not reach a real provider says so.
    // Registry 显式注入：生产环境没有隐式的假 Registry 回退，因此不希望触达真实
    // Provider 的测试必须自己声明。
    const result = await runQuery(directory, "解释这个术语", {}, undefined, {
      planner: new LlmWorkPlanner(model),
      agents: createScriptedAgentRegistry(),
    });

    assert.equal(result.status, "completed");
    // One planner call; the first call carries no correction.
    // 一次 Planner 调用；第一次调用不带纠正。
    assert.equal(model.corrections.length, 1);
    assert.equal(model.corrections[0], undefined);
    const journal = createJournalStore(directory);
    try {
      const usage = (await journal.list()).filter((event) => event.type === "usage.recorded");
      assert.ok(usage.length >= 1, "the planner turn must land in the journal");
      assert.equal((usage[0]?.payload as { source?: string }).source, "planner");
      assert.equal(typeof (usage[0]?.payload as { durationMs?: number }).durationMs, "number");
    } finally {
      (journal as { close?: () => void }).close?.();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a planner built with one attempt fails closed after a single invalid proposal", async () => {
  // One attempt is a valid bound. It means exactly one model call and no
  // correction round; the bound itself is still checked.
  // 一次尝试是合法的上限，意思是恰好一次模型调用、没有纠正轮；上限本身仍被校验。
  const invalid = directPlan();
  (invalid.steps[0]!.execution as Record<string, unknown>).agentId = "nobody";
  const model = new ScriptedPlannerModel([invalid, directPlan()]);
  const planner = new LlmWorkPlanner(model, { maxAttempts: 1 });

  await assert.rejects(
    () => planner.plan({ query: "解释术语", recalledMemories: [], availableAgents: agents }),
    /could not produce a safe WorkPlan: steps\[0\] selected unavailable agent nobody/,
  );
  assert.deepEqual(model.corrections, [undefined], "no correction may be requested after the only attempt");
  assert.equal(planner.takeUsage()?.source, "planner");
  assert.throws(() => new LlmWorkPlanner(model, { maxAttempts: 0 }), /positive integer/);
});

test("a plan with no steps or with nine is rejected; eight steps are still a plan", async () => {
  // The model's proposal is untrusted input: an empty plan would reach the
  // Kernel as a run with nothing to execute, and the step bound is what keeps
  // a plan reviewable.
  // 模型的提案是不可信输入：空计划会作为一个无事可执行的 Run 抵达 Kernel；步骤上限让计划保持可审阅。
  const step = directPlan().steps[0]!;
  const numbered = (count: number) => Array.from({ length: count }, (_, index) => ({ ...step, id: `answer-${index}` }));
  // Each planner gets its invalid proposal twice: the first is corrected, and
  // the second is the one whose rejection the test reads.
  // 每个 planner 的不合法提案都给两份：第一份触发纠正，测试读的是第二份被拒绝的理由。
  const plan = (steps: unknown[]) => new LlmWorkPlanner(new ScriptedPlannerModel([{ summary: "Steps.", steps }, { summary: "Steps.", steps }]))
    .plan({ query: "解释术语", recalledMemories: [], availableAgents: agents });

  await assert.rejects(() => plan([]), /between 1 and 8 steps/);
  await assert.rejects(() => plan(numbered(9)), /between 1 and 8 steps/);
  assert.equal((await plan(numbered(8))).steps.length, 8);
});

test("a work order cannot depend on itself or on an order its step does not hold", async () => {
  // A dependency is the only context path between children. One that points at
  // nothing, or at itself, hands the Kernel an input that no order produces.
  // 依赖是子 Agent 之间唯一的上下文路径。指向空处或自身的依赖，会把一个无人产出的输入交给 Kernel。
  const plan = (dependsOn: string[]) => {
    const proposal = researchPlan();
    ((proposal.steps[0]!.execution as Record<string, unknown>).orders as Array<Record<string, unknown>>)[0]!.dependsOn = dependsOn;
    return new LlmWorkPlanner(new ScriptedPlannerModel([proposal, proposal]))
      .plan({ query: "调研这个主题", recalledMemories: [], availableAgents: agents });
  };

  await assert.rejects(() => plan(["research"]), /Work order research in prepare has an invalid dependency: research\./);
  await assert.rejects(() => plan(["ghost"]), /Work order research in prepare has an invalid dependency: ghost\./);
});

test("an external action needs a receipt that is both required and located", async () => {
  // Each half alone leaves the owner without proof: an optional receipt may
  // never arrive, and a receipt with no locator cannot be checked.
  // 只占一半都会让所有者拿不到证明：可选的回执可能永远不会出现，没有 locator 的回执无法核对。
  const proposal = (receipt: { required: boolean; locatorRequired: boolean }) => publishPlan({ kind: "receipt", description: "The gateway receipt", ...receipt });
  const plan = (receipt: { required: boolean; locatorRequired: boolean }) => new LlmWorkPlanner(new ScriptedPlannerModel([
    proposal(receipt), proposal(receipt),
  ])).plan({ query: "发布", recalledMemories: [], availableAgents: agents });

  await assert.rejects(() => plan({ required: false, locatorRequired: true }), /durable receipt contract/);
  await assert.rejects(() => plan({ required: true, locatorRequired: false }), /durable receipt contract/);
  const accepted = await plan({ required: true, locatorRequired: true });
  assert.equal(accepted.steps[0]?.subagents?.[0]?.expectedArtifacts[1]?.locatorRequired, true);
});

test("a decoded step and its work orders are asserted whole", async () => {
  // The Kernel reads every field below. An optional input would let a worker
  // start without the evidence it depends on; a dropped agentId or brief would
  // send the task to the wrong executor with the wrong text.
  // Kernel 会读到下面每个字段。可选的输入会让 Worker 在缺少所依赖的证据时开工；丢掉的
  // agentId 或简报会把任务连同错误的文本交给错误的执行者。
  const proposal = researchPlan();
  const orders = (proposal.steps[0]!.execution as Record<string, unknown>).orders as Array<Record<string, unknown>>;
  const research = orders[0]!;
  orders[0] = { ...research, agentId: "context-researcher", workerBrief: "Read the notes and stop." };
  orders.push({
    ...research, id: "review", agentId: null, workerBrief: null, role: "reviewer", title: "Review", objective: "Review the facts.",
    dependsOn: ["research"], requiredCapabilities: ["review"],
    expectedArtifacts: [{ id: "review-note", kind: "observation", description: "A review note", required: true, locatorRequired: true }],
    acceptanceCriteria: ["The note lists open questions."],
  });
  const plan = await new LlmWorkPlanner(new ScriptedPlannerModel([proposal]))
    .plan({ query: "调研这个主题", recalledMemories: [], availableAgents: agents });
  const request = { name: "request", description: "The owner's current request and approved context.", required: true };
  const budget = { maxDurationMs: 600_000, maxToolCalls: 100, maxAttempts: 2 };

  assert.deepEqual(plan.steps, [{
    id: "prepare",
    title: "Research",
    instructions: "Collect the facts needed for a later decision.",
    risk: "read_only",
    acceptanceCriteria: ["A source-backed research note exists."],
    subagents: [
      {
        id: "research",
        agentId: "context-researcher",
        role: "researcher",
        title: "Research the topic",
        objective: "Collect reliable facts and uncertainty.",
        workerBrief: "Read the notes and stop.",
        inputs: [request],
        requiredCapabilities: ["research", "filesystem_read"],
        expectedArtifacts: [{ id: "research-note", kind: "artifact", description: "A research note", required: true, locatorRequired: false }],
        acceptanceCriteria: ["The note names sources and uncertainty."],
        risk: "read_only",
        budget,
      },
      {
        id: "review",
        role: "reviewer",
        title: "Review",
        objective: "Review the facts.",
        inputs: [
          request,
          { name: "research-evidence", description: "Verified evidence produced by research.", sourceWorkOrderId: "research", required: true },
        ],
        requiredCapabilities: ["review"],
        expectedArtifacts: [{ id: "review-note", kind: "observation", description: "A review note", required: true, locatorRequired: true }],
        acceptanceCriteria: ["The note lists open questions."],
        risk: "read_only",
        budget,
        dependsOn: ["research"],
      },
    ],
  }]);
});

test("a step holds one to eight work orders, each with at least one required contract", async () => {
  // The order bound keeps a step reviewable, and an order whose every evidence
  // contract is optional can finish having proved nothing.
  // 工作单数量上限让步骤保持可审阅；所有证据合同都可选的工作单可以在什么都没证明时完成。
  const order = researchPlan().steps[0]!.execution.orders[0]!;
  const withOrders = (count: number, required = true) => {
    const proposal = researchPlan();
    (proposal.steps[0]!.execution as Record<string, unknown>).orders = Array.from({ length: count }, (_, index) => ({
      ...order, id: `research-${index}`,
      expectedArtifacts: [{ id: `note-${index}`, kind: "artifact", description: "A note", required, locatorRequired: false }],
    }));
    return proposal;
  };
  const plan = (proposal: unknown) => new LlmWorkPlanner(new ScriptedPlannerModel([proposal, proposal]))
    .plan({ query: "调研这个主题", recalledMemories: [], availableAgents: agents });

  await assert.rejects(() => plan(withOrders(0)), /prepare needs between 1 and 8 bounded subagent work orders/);
  await assert.rejects(() => plan(withOrders(9)), /prepare needs between 1 and 8 bounded subagent work orders/);
  assert.equal((await plan(withOrders(8))).steps[0]?.subagents?.length, 8);
  await assert.rejects(() => plan(withOrders(1, false)), /prepare\.orders\[0\] needs at least one required artifact contract/);
});

test("a proposal that is not an object is refused by name", async () => {
  // The refusal is the correction the model receives, so it must say what was
  // wrong rather than fail later on a missing field.
  // 这条拒绝就是模型收到的纠正，因此必须说清错在哪里，而不是稍后在某个缺失字段上失败。
  const planning = { query: "解释术语", recalledMemories: [], availableAgents: agents };
  for (const proposal of ["not an object", null, []]) {
    await assert.rejects(
      () => new LlmWorkPlanner(new ScriptedPlannerModel([proposal, proposal])).plan(planning),
      /could not produce a safe WorkPlan: work plan must be an object\./,
    );
  }
});

test("the retry covers the whole 5xx range and nothing outside it", async () => {
  const planning = { query: "解释术语", recalledMemories: [], availableAgents: agents };
  const ok = () => new Response(JSON.stringify({
    output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(directPlan()) }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  // One planner per case; each call answers with the next status in its list,
  // repeating the last one.
  // 每个用例一个 planner；每次调用按列表里的下一个状态应答，最后一个状态重复使用。
  const answerer = (statuses: number[]) => {
    let calls = 0;
    const model = new OpenAIResponsesPlannerModel({
      apiKey: "unit-test-key",
      model: "test-model",
      retryDelaysMs: [0, 0, 0],
      fetcher: async () => {
        const status = statuses[Math.min(calls, statuses.length - 1)] as number;
        calls += 1;
        // A status above 599 cannot be built as a Response, so the fetcher
        // answers with the three fields the model reads.
        // 高于 599 的状态无法构造成 Response，因此 fetcher 用模型会读取的三个字段应答。
        return status === 200 ? ok() : { ok: false, status, json: async () => ({ error: { message: "try again" } }) } as unknown as Response;
      },
    });
    return { model, calls: () => calls };
  };

  // Both ends of the range are server faults and are retried.
  // 区间两端都是服务端故障，都会重试。
  for (const status of [500, 599]) {
    const planner = answerer([status, 200]);
    await planner.model.createWorkPlan({ planning });
    assert.equal(planner.calls(), 2, `${status} must be retried`);
  }
  // A client fault and anything above the range are final.
  // 客户端错误与区间之上的状态都是终态。
  for (const status of [499, 600]) {
    const planner = answerer([status, 200]);
    await assert.rejects(() => planner.model.createWorkPlan({ planning }), new RegExp(`OpenAI Responses API error \\(${status}\\)`));
    assert.equal(planner.calls(), 1, `${status} must not be retried`);
  }
});

test("a zero token count is left out of the usage record", async () => {
  // Zero is "nothing to account", not a measurement: leaving it out keeps a
  // usage report from summing empty calls as if they had been counted.
  // 零表示"没有可记账的"，不是一次测量：不记录它，用量报告就不会把空调用当成已计数来求和。
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "unit-test-key",
    model: "test-model",
    fetcher: async () => new Response(JSON.stringify({
      output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(directPlan()) }],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
  });

  await model.createWorkPlan({ planning: { query: "解释术语", recalledMemories: [], availableAgents: agents } });
  assert.deepEqual(model.takeLastUsage(), { modelId: "test-model", provider: "openai" });
});

test("the planner request is not stored and closes every object of its strict schema", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const model = new OpenAIResponsesPlannerModel({
    apiKey: "unit-test-key",
    model: "test-model",
    fetcher: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        output: [{ type: "function_call", name: "create_work_plan", arguments: JSON.stringify(researchPlan()) }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  await model.createWorkPlan({ planning: { query: "调研这个主题", recalledMemories: [], availableAgents: agents } });

  // The provider must not keep the owner's request. Local-first is a property
  // of the request body, not a setting on the account.
  // Provider 不得保留所有者的请求。本地优先是请求体的属性，而不是账户上的某个设置。
  assert.equal(requestBody?.store, false);
  // Strict mode refuses a tool with an open object. The root and the step
  // objects are as much a part of the tool as the leaf that was checked first.
  // 严格模式会拒绝含开放对象的工具。根对象与步骤对象和最先被检查的叶子一样，都是工具的一部分。
  const closed = new Map<string, unknown>();
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (record.type === "object") closed.set(path, record.additionalProperties);
    for (const [key, value] of Object.entries(record)) walk(value, `${path}.${key}`);
  };
  walk(requestBody?.tools, "tools");
  assert.deepEqual([...closed], [
    ["tools[0].parameters", false],
    ["tools[0].parameters.properties.steps.items", false],
    ["tools[0].parameters.properties.steps.items.properties.execution", false],
    ["tools[0].parameters.properties.steps.items.properties.execution.properties.orders.items", false],
    ["tools[0].parameters.properties.steps.items.properties.execution.properties.orders.items.properties.expectedArtifacts.items", false],
  ]);
});

class ScriptedPlannerModel implements StructuredPlannerModel {
  readonly #responses: unknown[];
  readonly corrections: Array<string | undefined> = [];

  constructor(responses: unknown[]) {
    this.#responses = responses;
  }

  async createWorkPlan(input: { correction?: string }): Promise<unknown> {
    this.corrections.push(input.correction);
    const next = this.#responses.shift();
    if (next === undefined) throw new Error("The scripted planner ran out of responses.");
    return structuredClone(next);
  }
}

/** An external work order, with the note artifact and the receipt it is given. 一个外部工作单，带笔记产物与给它的回执。 */
function publishPlan(receipt: { kind: string; description: string; required: boolean; locatorRequired: boolean }) {
  return {
    summary: "Publish a note.",
    steps: [{
      id: "publish", title: "Publish", instructions: "Publish the approved note.",
      risk: "external_side_effect", acceptanceCriteria: ["A receipt exists."],
      execution: {
        kind: "subagents", agentId: null, requiredCapabilities: [],
        orders: [{
          id: "publish-note", agentId: null, role: "custom", title: "Publish note", objective: "Publish a note.",
          requiredCapabilities: ["review"],
          expectedArtifacts: [
            { id: "note", kind: "artifact", description: "A note", required: true, locatorRequired: false },
            { id: "receipt", ...receipt },
          ],
          acceptanceCriteria: ["It is published."], risk: "external_side_effect", dependsOn: [],
        }],
      },
    }],
  };
}

function directPlan() {
  return {
    summary: "Answer directly.",
    steps: [{
      id: "answer",
      title: "Answer",
      instructions: "Explain the requested term clearly.",
      risk: "read_only",
      acceptanceCriteria: ["A clear answer is prepared."],
      execution: {
        kind: "single",
        agentId: "direct-responder",
        requiredCapabilities: ["direct_response"],
        orders: [],
      },
    }],
  };
}

function researchPlan() {
  return {
    summary: "Research before deciding.",
    steps: [{
      id: "prepare",
      title: "Research",
      instructions: "Collect the facts needed for a later decision.",
      risk: "read_only",
      acceptanceCriteria: ["A source-backed research note exists."],
      execution: {
        kind: "subagents",
        agentId: null,
        requiredCapabilities: [],
        orders: [{
          id: "research",
          agentId: null,
          role: "researcher",
          title: "Research the topic",
          objective: "Collect reliable facts and uncertainty.",
          requiredCapabilities: ["research", "filesystem_read"],
          expectedArtifacts: [{ id: "research-note", kind: "artifact", description: "A research note", required: true, locatorRequired: false }],
          acceptanceCriteria: ["The note names sources and uncertainty."],
          risk: "read_only",
          dependsOn: [],
        }],
      },
    }],
  };
}
