/** Repeated refusals with changing arguments must stop the turn. 参数变化时重复拒绝也必须终止回合。 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  runAgentLoop,
  type AgentLoopEvent,
  type AgentModel,
  type AgentModelRequest,
  type AgentToolResult,
  type AgentToolSpec,
} from "../../src/agent/loop.ts";

async function runScenario(resultForRun: (n: number) => AgentToolResult) {
  const requests: AgentModelRequest[] = [];
  const events: AgentLoopEvent[] = [];
  let runs = 0;
  const model: AgentModel = {
    async complete(request) {
      requests.push({ ...request, messages: [...request.messages] });
      const n = requests.length;
      return n <= 8
        ? {
          content: null,
          toolCalls: [{
            id: `call-${n}`,
            name: "dispatch_task",
            arguments: JSON.stringify({
              objective: `Write the report, attempt ${n}`,
              acceptance_criteria: ["report.md exists"],
              responsibility: "write",
            }),
          }],
        }
        : { content: "Done", toolCalls: [] };
    },
  };
  const tool: AgentToolSpec = {
    name: "dispatch_task",
    description: "Dispatch a task",
    async run() {
      runs += 1;
      return resultForRun(runs);
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [tool],
    messages: [{ role: "user", content: "Write the report." }],
    onEvent: (event) => { events.push(event); },
  });
  return { result, requests, events, runs };
}

test("eight identical isError refusals in different words stop at five", async () => {
  const { result, requests, events, runs } = await runScenario(() => ({
    content: "The task needs at least one acceptance criterion.",
    isError: true,
  }));
  assert.equal(result.terminalReason, "no_progress", "identical refusals should stop the turn");
  assert.equal(result.toolCalls, 5, "only five calls should execute");
  assert.equal(runs, 5, "the tool must not run after the fifth refusal");
  assert.equal(requests.length, 5, "the sixth model request must not be sent");
  assert.deepEqual(events.find((event) => event.type === "no_progress"),
    { type: "no_progress", tool: "dispatch_task", repeats: 5 }, "the stop event identifies the repeated refusal");
  assert.match(result.error ?? "", /dispatch_task 5 times/, "the stop message identifies the repeated tool");
  assert.equal(requests[3]?.messages.some((message) =>
    message.role === "system" && typeof message.content === "string" && message.content.includes("No progress")),
  true, "the fourth request contains the warning after three refusals");
  assert.equal((result.error ?? "").includes("same arguments"), false, "the stop message must not claim the arguments matched");
});

test("the pilot's shape: a JSON refusal with isError unset", async () => {
  const { result } = await runScenario(() => ({
    content: JSON.stringify({ accepted: false, error: "The task needs at least one acceptance criterion." }),
  }));
  assert.equal(result.terminalReason, "no_progress", "JSON refusals should stop the turn");
  assert.equal(result.toolCalls, 5, "JSON refusals should stop at five calls");
});

test("a text that begins with Error", async () => {
  const { result } = await runScenario(() => ({
    content: "Error: old_text is not present in the file; read it and retry with an exact excerpt.",
  }));
  assert.equal(result.terminalReason, "no_progress", "error text should stop the turn");
  assert.equal(result.toolCalls, 5, "error text should stop at five calls");
});

test("different successful results are not stopped", async () => {
  const { result } = await runScenario((n) => ({ content: `accepted ${n}` }));
  assert.equal(result.terminalReason, "completed", "changing successful results are progress");
  assert.equal(result.toolCalls, 8, "all eight successful calls should execute");
});

test("an identical successful result with different arguments is not stopped", async () => {
  const { result } = await runScenario(() => ({ content: "Run run-1: running" }));
  assert.equal(result.terminalReason, "completed", "different successful calls must not be conflated");
  assert.equal(result.toolCalls, 8, "all eight distinct successful calls should execute");
});
