import assert from "node:assert/strict";
import test from "node:test";

import { buildFallbackPlan, buildResponsibilityPlan, isReadOnlyRequest } from "../src/planning/fallback-planner.ts";

/** The one production executor after the worker roster collapsed. 名单收拢后唯一的执行者。 */
const PRODUCTION_AGENTS = new Set(["worker"]);

test("a read-only review of uncommitted files is not an external action", () => {
  // "未提交" contains the external-action term "提交", but it is a state word.
  // 未提交 含有外部动作词 提交，但它是一个状态词。
  const plan = buildFallbackPlan("只读审查这 9 个未提交的 ToolBox 文件；不要修改任何文件。", PRODUCTION_AGENTS);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]?.risk, "read_only");
  assert.equal(plan.steps[0]?.agentId, "worker");
});

test("a quoted external-action error does not make a read-only review external", () => {
  // The request quotes the old denial verbatim; the quote asks for nothing.
  // 请求原样引用了旧的拒绝文案；引用并没有请求任何动作。
  const plan = buildFallbackPlan(
    "只读审查这 9 个未提交的文件。上次原话：外部执行 Agent 已关闭，请先在设置中启用它，再提交这个外部动作。",
    PRODUCTION_AGENTS,
  );
  assert.equal(plan.steps[0]?.risk, "read_only");
  assert.equal(plan.steps[0]?.agentId, "worker");
});

test("a state word without a read-only marker still does not plan an external step", () => {
  const plan = buildFallbackPlan("看看这些未提交的文件，告诉我有什么风险。", PRODUCTION_AGENTS);
  assert.ok(plan.steps.every((step) => step.id !== "external-commitment"));
});

test("a genuine external request names the missing connector", () => {
  assert.throws(
    () => buildFallbackPlan("把结论发给团队。", PRODUCTION_AGENTS),
    /外部动作连接器尚未实现/,
  );
});

test("a named submission target after a read-only review is still external", () => {
  assert.throws(
    () => buildFallbackPlan("只读审查后提交 PR。", PRODUCTION_AGENTS),
    /外部动作连接器尚未实现/,
  );
});

test("direct requests stay direct instead of creating child agents", () => {
  const plan = buildFallbackPlan("解释一下这个术语是什么意思");

  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]?.agentId, "worker");
  assert.equal(plan.steps[0]?.subagents, undefined);
});

test("drafting requests receive only the preparation role they need", () => {
  const plan = buildFallbackPlan("帮我写一封给客户的项目更新邮件草稿");
  const orders = plan.steps[0]?.subagents ?? [];

  assert.equal(orders.length, 1);
  assert.deepEqual(orders.map((order) => order.id), ["draft"]);
  assert.equal(plan.steps.length, 1);
});

test("complex external work uses a dependent review and a separate approval step", () => {
  // A governed external operator is not part of the default roster; this unit
  // test supplies one to exercise the plan shape the Kernel would gate.
  // 受治理的外部执行者不在默认名单中；这个单元测试提供一个，以验证 Kernel 会校验的计划形状。
  const plan = buildFallbackPlan("调研三个供应商的报价和风险，比较后形成推荐方案，并发布最终采购结果给团队", new Set(["worker", "external-operator"]));
  const orders = plan.steps[0]?.subagents ?? [];

  assert.deepEqual(orders.map((order) => order.id), ["context", "draft", "review"]);
  assert.deepEqual(orders[2]?.dependsOn, ["context", "draft"]);
  assert.equal(plan.steps[1]?.id, "external-commitment");
  assert.equal(plan.steps[1]?.risk, "external_side_effect");
});

test("an explicit read-only request is one read-only step, not a draft artifact", () => {
  // This request used to contain "项目", land in DELIVERY_TERMS, and become a
  // draft work order whose required artifact a read-only worker cannot produce.
  // 这个请求以前因为含"项目"落入 DELIVERY_TERMS，变成 draft 工作单；只读 Worker 产不出
  // 它要求的工件，Run 以 Missing required artifact 失败。
  const plan = buildFallbackPlan("只读取工作区根目录的 README.md，用三句话说明这个项目是什么；不要修改任何文件。");
  assert.equal(plan.steps.length, 1);
  const step = plan.steps[0]!;
  assert.equal(step.risk, "read_only");
  assert.equal(step.agentId, "worker");
  assert.equal(step.subagents, undefined, "a read-only request must not create an artifact-bearing work order");
  assert.match(step.instructions ?? "", /README\.md/);
});

test("a read-only code review also stays one read-only step", () => {
  const plan = buildFallbackPlan("只读审查这个项目的代码，指出检索链路的优化空间，不要修改文件。");
  assert.equal(plan.steps[0]?.agentId, "worker");
  assert.equal(plan.steps[0]?.risk, "read_only");
  assert.equal(plan.steps[0]?.subagents, undefined);
});

test("a no-write phrase containing 写 does not turn a read-only request into delivery", () => {
  const plan = buildFallbackPlan("只读取 README.md，不要写任何文件，用三句话说明项目。");
  assert.equal(plan.steps[0]?.risk, "read_only");
  assert.equal(plan.steps[0]?.subagents, undefined);
});


test("a bare write-target verb does not outrank a read-only marker", () => {
  // Under a read-only marker a write-target verb without a path is wording;
  // only a named output path counts as delivery.
  // 只读标记之下，不带路径的"写入"只是措辞；只有点名了输出路径才算交付。
  const plan = buildFallbackPlan("只读审查这个项目的代码，把结论写入文档；不要修改文件");
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]?.id, "read-only-lookup");
  assert.equal(plan.steps[0]?.risk, "read_only");
});

test("a named output target still wins over a no-write constraint", () => {
  // "不要修改现有文件" constrains the existing tree, not the requested report.
  // "不要修改现有文件"约束的是已有文件，而不是被请求的报告。
  const plan = buildFallbackPlan("不要修改现有文件，但把报告写到 out/report.md。");
  assert.ok((plan.steps[0]?.subagents ?? []).some((order) => order.id === "draft"));
});

test("a report verb inside a read-only request does not become a report artifact", () => {
  // "如无法读取则如实报告" contains 报告 as a verb. A bare artifact noun must
  // not outrank the request's explicit read-only constraint.
  // "如无法读取则如实报告"里的"报告"是动词。裸的产物名词不得压过请求里显式的只读约束。
  const plan = buildFallbackPlan("仅读取当前工作区根目录的 README.md，基于其内容用中文三句话说明项目是什么；不要读取其他文件，也不要修改任何文件。如文件不存在或无法读取则如实报告。");
  const step = plan.steps[0];
  assert.equal(step?.id, "read-only-lookup");
  assert.equal(step?.risk, "read_only");
  assert.equal(step?.subagents, undefined);
});

test("the read-only classifier follows the deterministic plan", () => {
  // The classifier is the deterministic plan's own verdict, so the read-only
  // step id and the boolean cannot drift apart.
  // 分类器直接采用确定性计划的判定，因此只读步骤 id 与布尔值不会漂移。
  assert.equal(isReadOnlyRequest("仅读取当前工作区根目录的 README.md，用三句话说明项目；不要修改任何文件。"), true);
  assert.equal(isReadOnlyRequest("只读审查这个项目的代码，不要修改文件。"), true);
  assert.equal(isReadOnlyRequest("帮我写一份报告到 out/report.md"), false);
  assert.equal(isReadOnlyRequest("解释一下这个术语"), false);
});

test("an analysis request with no deliverable is read-only without a marker", () => {
  // "看一下这个项目有什么优化空间" asks for an answer, not a file, even
  // though it names a project and contains no 只读/不要修改 phrase.
  // "看一下这个项目有什么优化空间"要的是回答，不是文件——即使它点名了项目，也没有
  // 只读/不要修改之类的措辞。
  const plan = buildFallbackPlan("看一下 knowledge-base 这个项目，看一下 RAG 代码有什么优化的空间");
  const step = plan.steps[0];
  assert.equal(step?.id, "read-only-lookup");
  assert.equal(step?.risk, "read_only");
  assert.equal(step?.subagents, undefined);
});

test("the draft order carries the owner's request, because the worker sees only the objective", () => {
  // The worker reads `workOrder.objective` and nothing else of the request
  // (`buildInstructions` prefers it). A generic objective is why a concrete
  // build request produced zero files in the Forbidden City benchmark.
  // Worker 只读 `workOrder.objective`，看不到请求其余部分（`buildInstructions` 优先用它）。
  // 通用的 objective 正是故宫基准里具体构建请求产出 0 个文件的原因。
  const request = "用 Three.js 实现一个紫禁城 3D 场景，交付 index.html、src/ 与 README.md，并截图自查。";
  const plan = buildFallbackPlan(request);
  const draft = (plan.steps[0]?.subagents ?? []).find((order) => order.id === "draft");
  assert.ok(draft, "a drafting request must produce a draft order");
  assert.ok(draft.objective.includes("紫禁城"), `the objective must name the task, got: ${draft.objective}`);
  assert.ok(draft.acceptanceCriteria.some((criterion) => criterion.includes("紫禁城")), "the criterion must too");
  assert.doesNotMatch(draft.objective, /^只在本地准备可修改、可回退的结果。?$/, "the generic sentence must not stand alone");
});

test("a very long request is truncated at a sentence boundary and says so", () => {
  const long = `${"请按以下规格实现系统。".repeat(120)}最后交付。`;
  const plan = buildFallbackPlan(`实现${long}`);
  const draft = (plan.steps[0]?.subagents ?? []).find((order) => order.id === "draft");
  assert.ok(draft);
  assert.ok(draft.objective.length < 1_600, `objective should be bounded, got ${draft.objective.length}`);
  assert.match(draft.objective, /truncated/);
});

test("a one-line modelling request goes to a worker, not a written answer", () => {
  // "give me a 3D model of X" is a delivery request even without a verb like
  // 实现/写. The direct responder would answer in prose and create no files,
  // which is why the one-line prompt produced nothing before.
  // "给我一个 X 的 3D 模型"即使没有"实现/写"这类动词也是交付请求。direct responder 只会
  // 用散文回答、不创建任何文件——这正是一句话提示此前产出为空的原因。
  for (const request of ["给我一个故宫的3d建模结构图", "做一个极其好看的故宫 3D 模型", "生成一个 3D 故宫模型"]) {
    const plan = buildFallbackPlan(request);
    assert.equal(plan.steps[0]?.agentId, undefined, `${request} must not go to the direct responder`);
    assert.ok((plan.steps[0]?.subagents ?? []).some((order) => order.id === "draft"), `${request} must reach a worker`);
  }
  // A genuine question still gets a direct answer.
  // 真正的问题仍然直接回答。
  assert.equal(buildFallbackPlan("解释一下这个术语是什么意思").steps[0]?.agentId, "worker");
});

/**
 * The deterministic planner is the default planner, so its plans are asserted
 * whole: every field of every step and work order for one request of each
 * kind. A rule that changes any of them is then caught whatever line it sits on.
 * 确定性规划器是默认规划器，因此它的计划按整体断言：每一类请求各取一个，逐步骤、逐工作单地
 * 断言每个字段。改变其中任何一处的规则都会被抓住，无论它写在哪一行。
 */
const EXTERNAL_ROSTER = new Set(["worker", "external-operator"]);
const READ_ONLY_STEP_INSTRUCTIONS = "\n\nThis is a read-only step: read only what the request needs, answer from that evidence, and do not write or modify any file.";
const WORK_ORDER_BUDGET = { maxDurationMs: 600_000, maxToolCalls: 200, maxAttempts: 2 };
const REQUEST_INPUT = { name: "request", description: "The owner's request and bounded plan-step instructions.", required: true };

test("a direct request is one direct step, field by field", () => {
  const query = "解释一下这个术语是什么意思";
  assert.deepEqual(buildFallbackPlan(query), {
    summary: "The request can be handled directly with no child-agent delegation.",
    steps: [{
      id: "direct-response",
      agentId: "worker",
      requiredCapabilities: ["direct_response"],
      title: "直接处理请求",
      instructions: "这个请求不需要拆分或授权外部操作，直接在本地完成。",
      risk: "read_only",
      acceptanceCriteria: ["已生成可核对的直接结果"],
    }],
  });
  void query;
});

test("a drafting request is one maker order, field by field", () => {
  const query = "帮我写一封给客户的项目更新邮件草稿";
  assert.deepEqual(buildFallbackPlan(query), {
    summary: "Use 1 bounded preparation role chosen for this request.",
    steps: [{
      id: "prepare",
      title: "在本地准备结果",
      instructions: "根据请求所需的角色准备上下文、草案与复核证据。",
      risk: "reversible_write",
      acceptanceCriteria: ["所有被分配的准备工作都有证据"],
      subagents: [{
        id: "draft",
        agentId: "worker",
        role: "maker",
        title: "准备本地交付物",
        objective: `在本地完成所有者的请求，不产生外部影响：${query}`,
        inputs: [REQUEST_INPUT],
        requiredCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
        // The draft is the proof the Kernel checks, so it must be required and
        // carry a locator the verifier can open.
        // 草案是 Kernel 能检查的证明，因此必须必需，并带有验证者能打开的 locator。
        expectedArtifacts: [{ id: "local-draft", kind: "artifact", description: "A reviewable local draft or implementation artifact.", required: true, locatorRequired: true }],
        acceptanceCriteria: [`完成请求要求的本地交付物：${query}`],
        risk: "reversible_write",
        budget: WORK_ORDER_BUDGET,
      }],
    }],
  });
});

test("a short research-and-delivery request gets a reader and a maker, field by field", () => {
  const query = "调研供应商报价并写出对比报告";
  assert.deepEqual(buildFallbackPlan(query), {
    summary: "Use 2 bounded preparation roles chosen for this request.",
    steps: [{
      id: "prepare",
      title: "在本地准备结果",
      instructions: "根据请求所需的角色准备上下文、草案与复核证据。",
      risk: "reversible_write",
      acceptanceCriteria: ["所有被分配的准备工作都有证据"],
      subagents: [
        {
          id: "context",
          agentId: "worker",
          role: "researcher",
          title: "梳理相关上下文",
          objective: `只读查找完成该请求所需的约束、已有信息与待确认事项：${query}`,
          inputs: [{ name: "request", description: "The owner's current request and recalled local context.", required: true }],
          requiredCapabilities: ["research", "filesystem_read"],
          // A read phase can only offer what a read produces: an observation
          // with a path, never an artifact.
          // 读取阶段只能提供读取产生的东西：一条带路径的观察，绝不是产物。
          expectedArtifacts: [{ id: "context-note", kind: "observation", description: "A recorded context note: constraints, existing information and open questions observed in the files the worker read.", required: true, locatorRequired: true }],
          acceptanceCriteria: ["形成一份可核对的上下文说明"],
          risk: "read_only",
          budget: WORK_ORDER_BUDGET,
        },
        {
          id: "draft",
          agentId: "worker",
          role: "maker",
          title: "形成可执行草案",
          objective: `在本地完成所有者的请求，不产生外部影响：${query}`,
          inputs: [REQUEST_INPUT],
          requiredCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
          expectedArtifacts: [{ id: "local-draft", kind: "artifact", description: "A reviewable local draft or implementation artifact.", required: true, locatorRequired: true }],
          acceptanceCriteria: [`完成请求要求的本地交付物：${query}`],
          risk: "reversible_write",
          budget: WORK_ORDER_BUDGET,
        },
      ],
    }],
  });
});

test("a long research-and-delivery request adds a review that depends on both preparations", () => {
  const base = "调研供应商报价并写出对比报告";
  const query = `${base}${"细".repeat(38 - base.length)}`;
  assert.equal(query.length, 38, "the review threshold is 38 characters, inclusive");

  const orders = buildFallbackPlan(query).steps[0]?.subagents ?? [];
  assert.equal(orders.length, 3);
  assert.deepEqual(orders[2], {
    id: "review",
    agentId: "worker",
    role: "reviewer",
    title: "复核计划与证据",
    objective: `复核以下请求的准备是否足以支持下一步，并明确保留的不确定性：${query}`,
    // The reviewer reads what the other two produced; both inputs are required.
    // 复核员读的是另外两方产出的东西；两个输入都是必需的。
    inputs: [
      { name: "context-evidence", description: "Verified evidence from 梳理相关上下文.", sourceWorkOrderId: "context", required: true },
      { name: "draft-evidence", description: "Verified evidence from 形成可执行草案.", sourceWorkOrderId: "draft", required: true },
    ],
    requiredCapabilities: ["review"],
    expectedArtifacts: [{ id: "review-note", kind: "observation", description: "A review note on the dependency evidence the worker read. The same worker may run this pass, so it is a second look, not an independent reviewer.", required: true, locatorRequired: true }],
    acceptanceCriteria: ["形成一份复核说明"],
    risk: "read_only",
    budget: WORK_ORDER_BUDGET,
    dependsOn: ["context", "draft"],
  });
});

test("the review is reserved for research that ends in a delivery", () => {
  // One character below the threshold there is no review.
  // 低阈值一个字符时没有复核。
  const base = "调研供应商报价并写出对比报告";
  const ids = (query: string) => (buildFallbackPlan(query).steps[0]?.subagents ?? []).map((order) => order.id);
  assert.deepEqual(ids(`${base}${"细".repeat(37 - base.length)}`), ["context", "draft"]);

  // A long delivery with nothing to research has nothing to review.
  // 没有调研内容的长交付请求没有可复核的东西。
  const delivery = "写一份关于季度销售的报告";
  assert.deepEqual(ids(`${delivery}${"细".repeat(40 - delivery.length)}`), ["draft"]);

  // An external send with no research is a delivery plus an approval step, and
  // a review of a single draft adds nothing.
  // 没有调研的外部发送是一次交付加一个审批步骤；复核唯一的草案没有意义。
  const send = "把报告发给团队";
  const plan = buildFallbackPlan(send, EXTERNAL_ROSTER);
  assert.deepEqual(plan.steps.map((step) => step.id), ["prepare", "external-commitment"]);
  assert.deepEqual((plan.steps[0]?.subagents ?? []).map((order) => order.id), ["draft"]);
});

test("a read-only request is one read-only step, field by field", () => {
  const query = "只读取工作区根目录的 README.md，用三句话说明这个项目是什么；不要修改任何文件。";
  assert.deepEqual(buildFallbackPlan(query), {
    summary: "One read-only step answers this request without writing files.",
    steps: [{
      id: "read-only-lookup",
      agentId: "worker",
      requiredCapabilities: ["research", "filesystem_read"],
      title: "只读查看并回答",
      instructions: `${query}${READ_ONLY_STEP_INSTRUCTIONS}`,
      risk: "read_only",
      acceptanceCriteria: ["只读取所需内容并给出有依据的回答，不修改任何文件。"],
    }],
  });
});

test("an external request adds its own approval-gated step after the preparation", () => {
  const query = "调研三个供应商的报价和风险，比较后形成推荐方案，并发布最终采购结果给团队";
  const plan = buildFallbackPlan(query, EXTERNAL_ROSTER);

  assert.equal(plan.summary, "Use 3 bounded preparation roles chosen for this request. An external step remains separately approval-gated.");
  assert.equal(plan.steps.length, 2);
  assert.deepEqual(plan.steps[1], {
    id: "external-commitment",
    agentId: "external-operator",
    requiredCapabilities: ["external_action"],
    title: "执行外部操作",
    instructions: "仅在用户确认这一个具体步骤后才允许影响外部系统。",
    risk: "external_side_effect",
    acceptanceCriteria: ["保留外部操作的回执"],
  });

  // A destructive external action is marked irreversible, in the title and in
  // the risk the Kernel gates on.
  // 破坏性的外部动作标为不可逆：标题与 Kernel 据以放行的 risk 都是。
  const destructive = buildFallbackPlan(`${query}，然后删除旧记录`, EXTERNAL_ROSTER);
  assert.equal(destructive.steps[1]?.title, "执行不可逆外部操作");
  assert.equal(destructive.steps[1]?.risk, "irreversible");
});

test("an imperative submission is an external action even without a read-only marker", () => {
  // "提交 PR" asks for something outside the machine. Only the state word
  // ("未提交的文件") is excluded, and only an explicit read-only request needs
  // the named target.
  // "提交 PR"要求的是机器之外的动作。只有状态词（"未提交的文件"）被排除，也只有显式的
  // 只读请求才需要点名目标。
  const query = "帮我提交 PR";
  assert.throws(() => buildFallbackPlan(query), /外部动作连接器尚未实现/);
  const plan = buildFallbackPlan(query, EXTERNAL_ROSTER);
  // Nothing is prepared locally, so the request is answered directly and the
  // submission waits behind its own approval.
  // 本地不准备任何东西，因此请求直接回答，提交在它自己的审批之后。
  assert.deepEqual(plan.steps.map((step) => step.id), ["direct-response", "external-commitment"]);

  // A read-only request that still asks for the submission keeps both steps.
  // 仍然要求提交的只读请求保留两个步骤。
  const review = buildFallbackPlan("只读审查后提交 PR", EXTERNAL_ROSTER);
  assert.deepEqual(review.steps.map((step) => step.id), ["read-only-lookup", "external-commitment"]);
  assert.equal(review.summary, "One read-only step answers this request without writing files. An external step remains separately approval-gated.");
});

test("a bare only-look phrase is not a read-only constraint when the request asks for a file", () => {
  // "只查看" marks the whole task as read-only only together with a no-write
  // phrase. Paired with a delivery noun it describes the reading, not the task.
  // "只查看"只有与禁止写入的措辞同时出现才把整条任务标为只读。与交付名词同时出现时，
  // 它描述的是读取方式，而不是整条任务。
  const plan = buildFallbackPlan("只查看配置文件，并整理一份报告");
  assert.deepEqual((plan.steps[0]?.subagents ?? []).map((order) => order.id), ["draft"]);
  const marked = buildFallbackPlan("只查看配置文件，不修改任何内容");
  assert.equal(marked.steps[0]?.id, "read-only-lookup");
});

test("recalled memory reaches every step and every work order, and no memory adds nothing", () => {
  // Without a memory the plan is returned untouched: no empty suffix on any
  // instruction or objective.
  // 没有记忆时计划原样返回：任何指令或 objective 上都没有空的后缀。
  const bare = buildFallbackPlan("调研供应商报价并写出对比报告", undefined, []);
  assert.doesNotMatch(JSON.stringify(bare), /local memory/);

  const plan = buildFallbackPlan("调研供应商报价并写出对比报告", undefined, ["偏好简洁", "使用中文"]);
  const context = " Owner-approved local memory for this work: 偏好简洁 | 使用中文";
  assert.ok(plan.steps[0]?.instructions.endsWith(context));
  for (const order of plan.steps[0]?.subagents ?? []) assert.ok(order.objective.endsWith(context), `${order.id} must carry the memory`);
});

test("a responsibility plan is asserted whole for a read and for a write", () => {
  const read = "读取三份需求文档并提取接口";
  assert.deepEqual(buildResponsibilityPlan({ query: read, responsibility: "read", executorId: "worker" }), {
    summary: "One read-only step answers this request without writing files.",
    steps: [{
      id: "read-only-lookup",
      agentId: "worker",
      requiredCapabilities: ["research", "filesystem_read"],
      title: "只读查看并回答",
      instructions: `${read}${READ_ONLY_STEP_INSTRUCTIONS}`,
      risk: "read_only",
      acceptanceCriteria: ["只读取所需内容并给出有依据的回答，不修改任何文件。"],
    }],
  });

  // The Main Agent's criteria are trimmed, and twelve is the most a step carries.
  // 主 Agent 的标准会被裁剪，一个步骤最多带十二条。
  const criteria = ["  api 实现上传接口  ", "", ...Array.from({ length: 12 }, (_, index) => `补充标准 ${index + 1}`)];
  const write = buildResponsibilityPlan({ query: "  按照需求文档实现  上传接口 ", responsibility: "write", executorId: "worker", acceptanceCriteria: criteria });
  const expected = ["api 实现上传接口", ...Array.from({ length: 11 }, (_, index) => `补充标准 ${index + 1}`)];
  assert.equal(expected.length, 12);
  assert.deepEqual(write, {
    summary: "One local write step carries out this request; writes stay inside the step's scopes.",
    steps: [{
      id: "local-delivery",
      title: "在本地完成请求",
      // The step keeps the request as it was typed; the objective is the cleaned copy.
      // 步骤保留请求输入时的原样；objective 是清理后的副本。
      instructions: "  按照需求文档实现  上传接口 \n\nThis is a local write step: create or change only the files the brief names, and do not touch any external system.",
      risk: "reversible_write",
      acceptanceCriteria: expected,
      subagents: [{
        id: "deliver",
        agentId: "worker",
        role: "maker",
        title: "完成本地交付",
        objective: "按照需求文档实现 上传接口",
        inputs: [{ name: "request", description: "The owner's request and the step's brief.", required: true }],
        requiredCapabilities: ["drafting", "filesystem_read", "filesystem_write"],
        expectedArtifacts: [{ id: "local-delivery", kind: "artifact", description: "A durable file the worker created or changed.", required: true, locatorRequired: true }],
        acceptanceCriteria: expected,
        risk: "reversible_write",
        budget: WORK_ORDER_BUDGET,
      }],
    }],
  });
});

test("criteria that are blank after trimming count as no criteria", () => {
  // A blank line is noise, not a criterion. Left in, it would become an
  // acceptance criterion the Kernel can never check.
  // 裁剪后为空的行是噪声，不是标准。留下来它会变成一条 Kernel 永远无法核对的标准。
  const read = buildResponsibilityPlan({ query: "看一下这个库", responsibility: "read", executorId: "worker", acceptanceCriteria: ["  ", ""] });
  assert.deepEqual(read.steps[0]?.acceptanceCriteria, ["只读取所需内容并给出有依据的回答，不修改任何文件。"]);
  const write = buildResponsibilityPlan({ query: "实现这个功能", responsibility: "write", executorId: "worker", acceptanceCriteria: [" ", ""] });
  assert.deepEqual(write.steps[0]?.subagents?.[0]?.acceptanceCriteria, ["完成请求要求的本地交付物：实现这个功能"]);
});

test("the objective carries the owner's request whole up to the limit, then cuts at a sentence boundary", () => {
  const objective = (query: string) => (buildFallbackPlan(query).steps[0]?.subagents ?? []).find((order) => order.id === "draft")?.objective ?? "";
  const marker = " …(request truncated; see the step instructions)";
  const prefix = "在本地完成所有者的请求，不产生外部影响：";
  // Whitespace is collapsed, wherever it falls.
  // 无论落在哪里，空白都会被折叠。
  assert.equal(objective("写  一份\n报告"), `${prefix}写 一份 报告`);

  // A request at the limit is not truncated and says nothing about truncation.
  // 恰好到上限的请求不被截断，也不提截断。
  const atLimit = `写${"甲".repeat(1_198)}。`;
  assert.equal(atLimit.length, 1_200);
  assert.equal(objective(atLimit), `${prefix}${atLimit}`);

  // Past the limit the cut follows the last sentence end, but only while that
  // end lies in the last two fifths of the budget; nearer the start it would
  // throw away too much, and the limit is used instead.
  // 超过上限后沿着最后一个句末截断，但只有当句末位于预算后五分之三时才这样；太靠近开头
  // 会丢掉太多内容，此时按上限截断。
  const withSentenceEnd = (endAt: number) => `写${"甲".repeat(endAt - 1)}。${"乙".repeat(1_300 - endAt - 2)}`;
  const late = withSentenceEnd(721);
  assert.equal(objective(late), `${prefix}${late.slice(0, 722).trim()}${marker}`);
  for (const early of [720, 300]) {
    const query = withSentenceEnd(early);
    assert.equal(objective(query), `${prefix}${query.slice(0, 1_200)}${marker}`, `a sentence end at ${early} is too early to cut at`);
  }
});
