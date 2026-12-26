import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runMainAgentQuery } from "../src/application/run-main-query.ts";
import { readInvocations } from "../src/audit/invocation-ledger.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

/** What the pilot's gateway rows show for one rejected dispatch: about 60,000 tokens of context, sent again. 试点网关记录里一次被拒派发的开销：约 60,000 token 的上下文，再次发送。 */
const PILOT_RETRY_TOKENS = 60_000;

/**
 * An in-process model endpoint that answers every request with one
 * `dispatch_task` call the real tool refuses, each worded differently, for as
 * many requests as the pilot's Main Agent made dispatches; after that, or when
 * a request offers no tools (the final no-tools answer round), it answers in
 * text.
 * 一个进程内的模型端点：对每个请求都返回一次会被真实工具拒绝的 `dispatch_task` 调用，每次措辞
 * 不同，次数与试点中 Main Agent 发出派发的次数相同；之后改为文字回答。
 */
async function refusingModel(t: TestContext, dispatches: number): Promise<{ dataDirectory: string; requests: number }> {
  const requests: { count: number } = { count: 0 };
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    let raw = "";
    request.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    request.on("end", () => {
      requests.count += 1;
      const attempt = requests.count;
      let toolsOffered = true;
      try {
        const body = JSON.parse(raw) as { tools?: unknown[] };
        toolsOffered = Array.isArray(body.tools) && body.tools.length > 0;
      } catch {
        // A body that is not JSON keeps the tool-call behaviour.
        // 不是 JSON 的请求体保持工具调用行为。
      }
      const chunks = attempt <= dispatches && toolsOffered
        ? [
          // No acceptance criterion under either key: the tool refuses this
          // before any run is planned.
          // 两个键下都没有验收标准：工具在规划任何 Run 之前就拒绝它。
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: `dispatch-${attempt}`,
                  type: "function",
                  function: {
                    name: "dispatch_task",
                    arguments: JSON.stringify({ objective: `Write the onboarding manual, attempt ${attempt}`, responsibility: "write" }),
                  },
                }],
              },
            }],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: PILOT_RETRY_TOKENS, completion_tokens: 12, total_tokens: PILOT_RETRY_TOKENS + 12 } },
        ]
        : [
          { choices: [{ delta: { content: "I could not dispatch the work." } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: PILOT_RETRY_TOKENS, completion_tokens: 12, total_tokens: PILOT_RETRY_TOKENS + 12 } },
        ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The scripted model did not bind a port.");
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-repeated-rejection-"));
  // The endpoint comes from the environment, never from the owner's settings,
  // so no request can leave this process.
  // 端点来自环境变量，绝不来自所有者的设置，因此没有请求能离开本进程。
  pinEnv(t, {
    CLONE_AI_NATIVE_MODEL: "test-model",
    CLONE_AI_NATIVE_BASE_URL: `http://127.0.0.1:${address.port}`,
    CLONE_AI_NATIVE_API_KEY: undefined,
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dataDirectory, get requests() { return requests.count; } };
}

test("a Main Agent turn that keeps re-sending a refused dispatch stops after five, then answers once, not after the pilot's 36", async (t) => {
  // In the Workspace-Bench pilot (task 100) the Main Agent sent `dispatch_task`
  // 36 times for one objective. Twenty-one refusals carried the key
  // `acceptance_criteria`, each retry sent about 60,000 tokens of context
  // again, and the turn went on: 1,201,306 tokens, 31.4% of the task. The key
  // is accepted now, and a refusal that repeats ends the turn. This is the
  // second half, checked where the pilot ran: the production entry, the real
  // tool, and a model that will not stop.
  // Workspace-Bench 试点（100 题）中，Main Agent 为同一个目标发了 36 次 `dispatch_task`。其中 21 次
  // 拒绝带着 `acceptance_criteria` 这个键，每次重试都再次发送约 60,000 token 的上下文，而回合一直
  // 继续：共 1,201,306 token，占该题的 31.4%。现在这个键已被接受，重复的拒绝会让回合停下。这里
  // 检查的是后半部分，并且是在试点运行的地方检查：生产入口、真实工具，以及一个不肯停下的模型。
  const model = await refusingModel(t, 36);

  const result = await runMainAgentQuery(model.dataDirectory, "Write the onboarding manual", { workspacePath: model.dataDirectory });

  // Five refused dispatches, then one final no-tools model call for the
  // owner-facing report: six model calls, where the pilot's turn made 128.
  // 五次被拒派发，再加一次不带工具的最终模型调用用于给所有者的汇报：六次模型调用；试点的那一回合是 128 次。
  assert.equal(model.requests, 6);
  assert.equal(result.error, undefined);
  assert.equal(result.reply, "I could not dispatch the work.");
  const records = await readInvocations({ dataDirectory: model.dataDirectory });
  assert.equal(records.length, 1);
  // The repeat guard still stops the loop; the final no-tools round lets the
  // owner receive the model's report instead of a 0-byte failed turn.
  // 重复守卫仍会停下循环；最后的不带工具轮次让所有者收到模型汇报，而不是 0 字节的失败回合。
  assert.equal(records[0]?.status, "completed");
  assert.equal(records[0]?.reply, "I could not dispatch the work.");
});

test("the journal of such a turn shows five refusals plus one final answer call, where the pilot's turn paid for twenty-one refusals", async (t) => {
  // The scripted usage repeats the pilot's size for one rejected dispatch, so
  // the journal shows what the stop is worth: five calls against the
  // twenty-one refusals the pilot paid for. The token figures are the
  // endpoint's own; they stand for the mechanism and are not a measured
  // saving.
  // 脚本化的用量重复试点中一次被拒派发的规模，因此 journal 能显示这次停下的价值：五次调用，而试点
  // 为二十一次拒绝付了钱。这些 token 数字来自端点本身；它们代表的是机制，不是实测的节省量。
  const model = await refusingModel(t, 36);

  await runMainAgentQuery(model.dataDirectory, "Write the onboarding manual", { workspacePath: model.dataDirectory });

  const journal = createJournalStore(model.dataDirectory);
  try {
    const events = await journal.list();
    const usage = events.find((event) => event.type === "usage.recorded");
    assert.ok(usage !== undefined, "the turn records its usage");
    const payload = usage.payload as Record<string, unknown>;
    assert.equal(payload.modelCalls, 6);
    assert.equal(payload.totalTokens, 6 * (PILOT_RETRY_TOKENS + 12));
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});
