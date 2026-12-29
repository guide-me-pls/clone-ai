/**
 * A streaming turn that is waiting on a long Worker/model call must not look
 * dead to the client, and the daemon must keep the machine awake while it runs.
 * 正在等待长时间 Worker/模型调用的流式回合不能被客户端误判为停滞；运行期间 Daemon 必须
 * 阻止机器空闲休眠。
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startCompanionServer } from "../../src/companion-server.ts";
import { companionFetch } from "../helpers/companion-api.ts";
import { pinEnv } from "../helpers/pinned-env.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("a silent in-flight turn sends SSE keepalive comments and holds the idle-sleep guard", async (t) => {
  const held: ServerResponse[] = [];
  const modelServer = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "working" } }] })}\n\n`);
    held.push(response);
  });
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const address = modelServer.address();
  if (address === null || typeof address === "string") throw new Error("The fake model did not bind a port.");
  pinEnv(t, {
    CLONE_AI_NATIVE_MODEL: "test-model",
    CLONE_AI_NATIVE_BASE_URL: `http://127.0.0.1:${address.port}`,
  });
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-turn-keepalive-"));
  let holds = 0;
  let releases = 0;
  const server = await startCompanionServer({
    port: 0,
    dataDirectory,
    streamKeepaliveMs: 25,
    idleSleepGuard: {
      acquire: () => {
        holds += 1;
        return () => { releases += 1; };
      },
      dispose: () => undefined,
    },
  });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    for (const response of held) {
      try {
        response.end();
      } catch {
        // Already closed. 已经关闭。
      }
    }
    await server.close();
    modelServer.closeAllConnections?.();
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  const response = await companionFetch(server.url, server.token, "/api/main-agent/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "keep working", turnId: "turn-silent", conversationId: "conversation-silent" }),
    signal: abort.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let ended = false;
  const pump = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      // The abort in cleanup ends a failed read.
      // 清理阶段的中止会结束一次失败的读取。
    } finally {
      ended = true;
    }
  })();
  const keepaliveCount = (): number => text.split(": keepalive").length - 1;
  const deadline = Date.now() + 15_000;
  while (!text.includes("event: delta") && Date.now() < deadline) await sleep(20);
  assert.match(text, /event: delta/, "the model's first delta must open the SSE stream");
  assert.equal(holds, 1, "the in-flight turn must hold the idle-sleep guard");
  while (keepaliveCount() < 2 && Date.now() < deadline) await sleep(20);
  assert.ok(keepaliveCount() >= 2, `expected SSE keepalive comments while the turn is silent, got: ${text.slice(-200)}`);
  assert.equal(ended, false, "the stream must stay open while the turn waits");
  assert.equal(holds, 1, "the guard stays held for the whole turn");

  for (const modelResponse of held) {
    modelResponse.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    modelResponse.write("data: [DONE]\n\n");
    modelResponse.end();
  }
  await pump;
  assert.match(text, /event: done/);
  assert.match(text, /working/);
  assert.equal(releases, 1, "the guard must be released when the turn settles");
});
