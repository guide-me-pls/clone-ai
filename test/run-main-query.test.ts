import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runMainAgentQuery } from "../src/application/run-main-query.ts";
import { readInvocations } from "../src/audit/invocation-ledger.ts";
import { CloneConfigStore } from "../src/config/clone-config.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { OwnerQuestionBroker } from "../src/main-agent/owner-questions.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

interface ModelRequest {
  model?: string;
  messages: Array<{ role: string; content: unknown }>;
  /** Chat-completions form: the name sits under `function`. chat-completions 的形式：名字在 `function` 下面。 */
  tools?: Array<{ name?: string; function?: { name?: string } }>;
}

/** The content of a turn's own user message, the last one in the request. 回合自己的用户消息（请求里最后一条）的内容。 */
function userContent(request: ModelRequest): unknown {
  return request.messages.at(-1)?.content;
}

function toolNames(request: ModelRequest): string[] {
  return (request.tools ?? []).flatMap((tool) => {
    const name = tool.function?.name ?? tool.name;
    return name === undefined ? [] : [name];
  });
}

/**
 * A companion turn against an in-process model endpoint. The server listens on
 * port 0, keeps every request body, and answers each request with the plan's
 * next outcome: `reply` streams a visible answer, `reject` answers 400 the way
 * a gateway refuses a model, and `hold` leaves the request open until the
 * harness is told to let it go.
 * 面向进程内模型端点的一次 companion 回合。服务器监听 0 端口，保留每个请求体，并按计划里的
 * 下一个结果应答：`reply` 流式返回可见的回答，`reject` 像网关拒绝模型那样返回 400，
 * `hold` 则让请求一直开着，直到通知实验室工具放行。
 */
async function turnHarness(t: TestContext, plan: Array<"reply" | "reject" | "hold"> = []) {
  const requests: ModelRequest[] = [];
  const queue = [...plan];
  const held: Array<() => void> = [];
  // Model requests whose connection is still open.
  // 连接仍然开着的模型请求。
  let open = 0;
  let noteArrival = (): void => undefined;
  const arrived = new Promise<void>((resolve) => { noteArrival = resolve; });
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    let raw = "";
    open += 1;
    // `close` fires when the connection goes away or the answer was sent.
    // 连接消失或应答发出时触发 `close`。
    request.on("close", () => { open -= 1; });
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(raw) as ModelRequest);
      noteArrival();
      const outcome = queue.shift();
      if (outcome === "hold") {
        // Only the answer is held; the connection stays open.
        // 只扣住应答，连接保持打开。
        held.push(() => {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "late" } }] })}\n\ndata: [DONE]\n\n`);
        });
        return;
      }
      if (outcome === "reject") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "model `test-model` is not served by this gateway", type: "invalid_request_error" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "收到" } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake model did not bind a port.");
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-main-query-"));
  // The endpoint comes from the environment, never from the owner's settings,
  // and the caller detected from the environment is fixed so an explicit one
  // can be told apart from it.
  // 端点来自环境变量，绝不来自所有者的设置；从环境检测出的调用者也固定下来，使显式给出的
  // 调用者能与它区分开。
  pinEnv(t, {
    CLONE_AI_NATIVE_MODEL: "test-model",
    CLONE_AI_NATIVE_BASE_URL: `http://127.0.0.1:${address.port}`,
    CLONE_AI_NATIVE_API_KEY: undefined,
    CLONE_AI_CALLER: "detected-caller",
  });
  t.after(async () => {
    for (const letGo of held.splice(0)) letGo();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    requests,
    dataDirectory,
    arrived,
    openRequests: (): number => open,
    letGo: (): void => { held.splice(0).forEach((letGo) => letGo()); },
  };
}

test("a turn carries its text, images and documents to the model and closes its ledger record", async (t) => {
  const { requests, dataDirectory } = await turnHarness(t, ["reply"]);

  const result = await runMainAgentQuery(dataDirectory, "看看这张图", {
    surface: "desktop",
    caller: { kind: "companion", label: "desktop app" },
    workspacePath: dataDirectory,
    images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    documents: [{ type: "document", name: "notes.md", mimeType: "text/markdown", text: "# Notes" }],
    model: "picked-model",
    effort: "low",
    turnId: "turn-42",
  });

  assert.equal(result.error, undefined);
  assert.equal(result.reply, "收到");
  assert.equal(requests.length, 1);
  // The model the owner picked in the composer is the model that is asked.
  // 所有者在输入框里选的模型就是被请求的模型。
  assert.equal(requests[0]?.model, "picked-model");
  const parts = userContent(requests[0]!) as Array<Record<string, unknown>>;
  assert.deepEqual(parts.map((part) => part.type), ["text", "image_url"]);
  const text = String(parts[0]?.text);
  assert.match(text, /^看看这张图\n/, "the typed text reaches the model, ahead of the documents");
  assert.match(text, /<document name="notes\.md" media-type="text\/markdown">/, "the document reaches the model as a data block");
  assert.deepEqual(parts[1]?.image_url, { url: "data:image/png;base64,AAAA" }, "the image reaches the model as an image part");

  const records = await readInvocations({ dataDirectory });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, "completed");
  // The ledger keeps the typed text and a manifest of the documents, never
  // their bodies, and names who asked.
  // 台账保留输入的正文与随行文档的清单，绝不记正文，并写明是谁在提问。
  assert.equal(records[0]?.prompt, "看看这张图\n\n[attached documents: notes.md (7 characters)]");
  assert.equal(records[0]?.caller.kind, "companion", "an explicit caller wins over the one detected from the environment");
  assert.equal(records[0]?.caller.label, "desktop app");
  assert.equal(records[0]?.surface, "desktop");
  assert.equal(records[0]?.modelId, "picked-model");
  assert.equal(records[0]?.effort, "low");
  // The desktop turn's id is what links this ledger row to the turn the owner
  // sees in the conversation.
  // 桌面回合的 id 把这条台账行与所有者在对话里看到的那个回合对应起来。
  assert.equal(records[0]?.turnId, "turn-42");
  assert.equal(records[0]?.reply, "收到");
});

test("an image-only turn, an empty one and a document-only one are each named in the ledger", async (t) => {
  const { requests, dataDirectory } = await turnHarness(t, ["reply", "reply", "reply"]);
  const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
  const document = { type: "document" as const, name: "a.txt", mimeType: "text/plain", text: "body" };

  await runMainAgentQuery(dataDirectory, "", { images: [image] });
  await runMainAgentQuery(dataDirectory, "", {});
  await runMainAgentQuery(dataDirectory, "", { documents: [document] });

  const records = (await readInvocations({ dataDirectory })).sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  // A blank prompt row would be indistinguishable from a lost one, so each
  // kind of empty turn says what it was; a document-only turn keeps the
  // manifest without a leading blank line.
  // 空白的 prompt 行与丢失的行无法区分，所以每一种空回合都写明自己是什么；只有文档的回合
  // 保留清单，但不带开头的空行。
  assert.deepEqual(records.map((record) => record.prompt), [
    "(see attached image)",
    "(empty message)",
    "[attached documents: a.txt (4 characters)]",
  ]);
  // The model is told the same about a turn without typed text.
  // 对于没有输入文字的回合，模型得到的是同样的说明。
  assert.deepEqual(userContent(requests[0]!), [
    { type: "text", text: "(see attached image)" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ]);
  assert.equal(userContent(requests[1]!), "(empty message)");
  assert.match(String(userContent(requests[2]!)), /^The owner attached the following documents[\s\S]*<document name="a\.txt"/);
});

test("the model may ask the owner only when the turn has a question broker", async (t) => {
  // Without a broker a question has no way back to the owner, so the tool is
  // not offered; the model answers in text instead of waiting for a click
  // that cannot come.
  // 没有经纪人，问题无法回到所有者那里，所以不提供这个工具；模型用文字回答，而不是等待
  // 一个永远不会到来的点击。
  const { requests, dataDirectory } = await turnHarness(t, ["reply", "reply"]);

  await runMainAgentQuery(dataDirectory, "first", {});
  await runMainAgentQuery(dataDirectory, "second", { questions: new OwnerQuestionBroker() });

  assert.equal(toolNames(requests[0]!).includes("ask_owner"), false);
  assert.equal(toolNames(requests[1]!).includes("ask_owner"), true, `tools offered: ${toolNames(requests[1]!).join(", ")}`);
});

test("a turn the model refuses is failed in the ledger with its reason", async (t) => {
  const { dataDirectory } = await turnHarness(t, ["reject"]);

  const result = await runMainAgentQuery(dataDirectory, "hello", {});
  assert.match(result.error ?? "", /answered 400/);

  const records = await readInvocations({ dataDirectory });
  assert.equal(records.length, 1);
  // A refused turn is not a completed one: the ledger must show the failure
  // and the reason, and must not show a reply.
  // 被拒绝的回合不是完成的回合：台账必须显示失败与原因，且不能显示回答。
  assert.equal(records[0]?.status, "failed");
  assert.equal(records[0]?.error, result.error);
  assert.equal(records[0]?.reply, undefined);
});

test("the ledger follows an explicit audit home instead of the data directory", async (t) => {
  const { dataDirectory } = await turnHarness(t, ["reply"]);
  const auditHome = join(dataDirectory, "shared-audit");

  await runMainAgentQuery(dataDirectory, "hello", { auditHome });

  assert.equal((await readInvocations({ dataDirectory, auditHome })).length, 1);
  assert.equal((await readInvocations({ dataDirectory })).length, 0);
});

test("aborting the turn's signal closes the model request, not only the caller's wait", async (t) => {
  // The owner stopped the turn. Reporting the cancellation to the caller is
  // not enough: the model call itself must go, or it keeps its connection and
  // spends the owner's money after they walked away.
  // 所有者停止了回合。只向调用方报告取消并不够：模型调用本身必须结束，否则它会继续占着
  // 连接，在所有者离开之后继续花钱。
  const { dataDirectory, arrived, openRequests } = await turnHarness(t, ["hold"]);
  const controller = new AbortController();
  const outcome = runMainAgentQuery(dataDirectory, "take your time", { signal: controller.signal }).then(
    (result) => ({ error: result.error ?? "" }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the turn kept waiting on the model after its signal was aborted")), 30_000);
  });
  t.after(() => clearTimeout(timer));

  await Promise.race([arrived, deadline]);
  controller.abort();
  const settled = await Promise.race([outcome, deadline]);

  assert.match(settled.error, /cancel|abort/i);
  const records = await readInvocations({ dataDirectory });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.status, "failed");
  assert.equal(records[0]?.reply, undefined);
  // The server still holds the answer, so a closed connection can only mean
  // the client gave the request up.
  // 服务器仍扣着应答，所以连接关闭只能意味着客户端放弃了这个请求。
  for (let attempt = 0; attempt < 100 && openRequests() > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(openRequests(), 0, "the model request must be closed when the turn is aborted");
});

test("aborting the signal ends a turn that is waiting for a capacity slot", async (t) => {
  // A busy machine makes a turn wait, and waiting is where the owner is most
  // likely to give up. The turn must then leave the queue; otherwise it takes
  // a slot later and answers a question nobody is waiting for any more.
  // 机器忙时回合要排队，而排队时所有者最容易放弃。此时回合必须离开队列；否则它稍后会占用
  // 槽位，回答一个已经没人在等的问题。
  const { requests, dataDirectory, arrived, letGo } = await turnHarness(t, ["hold", "reply"]);
  // One slot: the first turn takes it and is held on the model.
  // 只有一个槽位：第一个回合占用它，并被扣在模型上。
  await new CloneConfigStore(resolveClonePaths({ dataDirectory })).update({ maxConcurrentMainAgents: 1 });
  const holding = runMainAgentQuery(dataDirectory, "hold the slot", {}).catch(() => undefined);
  await arrived;

  // The second turn is another conversation, so it waits for the slot rather
  // than colliding with the first turn's conversation lock.
  // 第二个回合属于另一个对话，因此它等待槽位，而不是与第一个回合的对话锁碰撞。
  const queued: number[] = [];
  const controller = new AbortController();
  const second = runMainAgentQuery(dataDirectory, "wait for a slot", {
    conversationId: "another-conversation",
    signal: controller.signal,
    onQueued: (info) => { queued.push(info.limit); },
  }).then(
    (result) => ({ error: result.error ?? "" }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the turn kept waiting for a slot after its signal was aborted")), 30_000);
  });
  t.after(() => clearTimeout(timer));
  // The wait for the queue report shares the deadline: it is a condition with
  // a generous limit, not a fixed number of short sleeps.
  // 等待排队报告与期限共用同一个上限：这是带宽裕限度的条件等待，而不是固定次数的短睡眠。
  for (const started = Date.now(); queued.length === 0 && Date.now() - started < 30_000; ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(queued, [1], "the second turn must report that it is waiting for the one slot");

  controller.abort();
  const settled = await Promise.race([second, deadline]);

  assert.match(settled.error, /cancel|abort/i);
  assert.equal(requests.length, 1, "a turn that gave up its wait must never reach the model");
  letGo();
  await holding;
  assert.equal(requests.length, 1);
});
