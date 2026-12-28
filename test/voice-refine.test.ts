/**
 * Voice refinement: prompt, guards, transcript log, fallback and the
 * companion-server route that the native transcriber calls.
 *
 * 语音校对：提示词、护栏、录音记录、回退，以及原生转写器调用的 companion-server 路由。
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import {
  cleanRefinedText,
  collapseRepeatsForGuard,
  readVoiceTranscriptLog,
  refineVoiceTranscript,
  voiceRefinePrompt,
  voiceTranscriptsFile,
} from "../src/desktop/voice-refine.ts";
import { companionFetch } from "./helpers/companion-api.ts";
import { pinEnv } from "./helpers/pinned-env.ts";

async function tempHome(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-voice-refine-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function stubProvider(
  t: TestContext,
  handler: (body: Record<string, unknown>) => { status?: number; content?: string; delayMs?: number },
): Promise<{ url: string; requests: Array<Record<string, unknown>> }> {
  const requests: Array<Record<string, unknown>> = [];
  const server: Server = createServer(async (request, response) => {
    response.on("error", () => undefined);
    try {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const body = raw.length === 0 ? {} : JSON.parse(raw) as Record<string, unknown>;
      requests.push(body);
      const result = handler(body);
      if (result.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(result.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { content: result.content ?? "" } }],
        usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
      }));
    } catch {
      // The client may have timed out and closed the socket; nothing to answer.
      // 客户端可能已超时并关闭连接；无需再响应。
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

test("voice refine prompt asks for filler removal, homophone fixes and verbatim technical terms", () => {
  const prompt = voiceRefinePrompt({ text: "你好你好，请帮我幸福一下 doc_translate", preview: "你好你好", locale: "zh-CN" });
  assert.match(prompt, /删除口癖/);
  assert.match(prompt, /同音字/);
  assert.match(prompt, /原样保留所有技术术语/);
  assert.match(prompt, /doc_translate/);
  assert.match(prompt, /你好你好，请帮我幸福一下 doc_translate/);
  assert.match(prompt, /语言：zh-CN/);
  assert.match(prompt, /实时预览/);
  const noPreview = voiceRefinePrompt({ text: "同一段文字", preview: "同一段文字" });
  assert.doesNotMatch(noPreview, /实时预览/);
});

test("cleanRefinedText strips wrappers and rejects unusable answers", () => {
  assert.equal(cleanRefinedText("你好你好", "你好"), "你好");
  assert.equal(cleanRefinedText("raw", "校对后：修复一下"), "修复一下");
  assert.equal(cleanRefinedText("raw", "```\n修复一下\n```"), "修复一下");
  assert.equal(cleanRefinedText("raw", "“修复一下”"), "修复一下");
  assert.equal(cleanRefinedText("你好你好你好你好", "你好"), "你好");
  assert.equal(cleanRefinedText("啊，嗯，就是，这个，帮我修复一下", "帮我修复一下"), "帮我修复一下");
  assert.equal(cleanRefinedText("raw", "   "), undefined);
  assert.equal(cleanRefinedText("请帮我修复一下", "抱歉，我无法处理这个请求"), undefined);
  assert.equal(cleanRefinedText("抱歉，今天不能来", "抱歉，今天不能来"), "抱歉，今天不能来");
  assert.equal(cleanRefinedText("短句", "短句".repeat(30)), undefined);
  assert.equal(cleanRefinedText("这是一段足够长的正常句子", "太短"), undefined);
  assert.equal(collapseRepeatsForGuard("你好你好你好"), "你好");
});

test("refineVoiceTranscript returns cleaned text and logs raw, preview and final", async (t) => {
  const dataDirectory = await tempHome(t);
  const prompts: string[] = [];
  const result = await refineVoiceTranscript(
    { text: "你好你好，请帮我幸福一下 doc_translate", preview: "你好你好", locale: "zh-CN" },
    {
      dataDirectory,
      complete: async (prompt) => {
        prompts.push(prompt);
        return { content: "你好，请帮我修复一下 doc_translate", model: "stub/model", usage: { totalTokens: 49 } };
      },
    },
  );
  assert.equal(result.text, "你好，请帮我修复一下 doc_translate");
  assert.equal(result.raw, "你好你好，请帮我幸福一下 doc_translate");
  assert.equal(result.refined, true);
  assert.equal(result.model, "stub/model");
  assert.equal(result.fallbackReason, undefined);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /你好你好，请帮我幸福一下 doc_translate/);

  const records = await readVoiceTranscriptLog(dataDirectory, 10);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.preview, "你好你好");
  assert.equal(records[0]!.raw, "你好你好，请帮我幸福一下 doc_translate");
  assert.equal(records[0]!.text, "你好，请帮我修复一下 doc_translate");
  assert.equal(records[0]!.refined, true);
  assert.equal(records[0]!.usage?.totalTokens, 49);
  const file = await readFile(voiceTranscriptsFile(dataDirectory), "utf8");
  assert.equal(file.trim().split("\n").length, 1);
});

test("refineVoiceTranscript falls back to raw text on errors, refusals and missing endpoints", async (t) => {
  const dataDirectory = await tempHome(t);
  const failed = await refineVoiceTranscript(
    { text: "你好你好，请帮我幸福一下", locale: "zh-CN" },
    { dataDirectory, complete: async () => { throw new Error("boom"); } },
  );
  assert.equal(failed.text, "你好你好，请帮我幸福一下");
  assert.equal(failed.refined, false);
  assert.equal(failed.fallbackReason, "endpoint-error");

  const refused = await refineVoiceTranscript(
    { text: "请帮我修复一下", locale: "zh-CN" },
    { dataDirectory, complete: async () => ({ content: "抱歉，我无法完成。" }) },
  );
  assert.equal(refused.text, "请帮我修复一下");
  assert.equal(refused.fallbackReason, "unusable-answer");

  const short = await refineVoiceTranscript(
    { text: "嗯", locale: "zh-CN" },
    { dataDirectory, complete: async () => ({ content: "should not be called" }) },
  );
  assert.equal(short.fallbackReason, "too-short");

  pinEnv(t, { CLONE_AI_NATIVE_BASE_URL: undefined, CLONE_AI_NATIVE_MODEL: undefined, CLONE_AI_NATIVE_API_KEY: undefined });
  const unconfigured = await refineVoiceTranscript(
    { text: "请帮我修复一下这个问题", locale: "zh-CN" },
    { dataDirectory },
  );
  assert.equal(unconfigured.text, "请帮我修复一下这个问题");
  assert.equal(unconfigured.fallbackReason, "endpoint-unconfigured");

  const records = await readVoiceTranscriptLog(dataDirectory, 10);
  assert.equal(records.length, 4, "every request, including fallbacks, is logged");
  assert.deepEqual(records.map((record) => record.refined), [false, false, false, false]);
  assert.equal(records[0]!.fallbackReason, "endpoint-error");
});

test("refineVoiceTranscript calls the OpenAI-compatible endpoint with low effort", async (t) => {
  const dataDirectory = await tempHome(t);
  const stub = await stubProvider(t, () => ({ content: "请帮我修复一下 doc_translate" }));
  pinEnv(t, {
    CLONE_AI_NATIVE_BASE_URL: stub.url,
    CLONE_AI_NATIVE_MODEL: "stub/voice",
    CLONE_AI_NATIVE_API_KEY: undefined,
  });
  const result = await refineVoiceTranscript({ text: "请帮我幸福一下 doc_translate", locale: "zh-CN" }, { dataDirectory });
  assert.equal(result.text, "请帮我修复一下 doc_translate");
  assert.equal(result.refined, true);
  assert.equal(result.model, "stub/voice");
  assert.equal(result.usage?.totalTokens, 49);
  assert.equal(stub.requests.length, 1);
  assert.equal(stub.requests[0]!.model, "stub/voice");
  assert.equal(stub.requests[0]!.reasoning_effort, "low");
  assert.equal(stub.requests[0]!.stream, false);
});

test("refineVoiceTranscript falls back to raw text when the endpoint times out", async (t) => {
  const dataDirectory = await tempHome(t);
  const slow = await stubProvider(t, () => ({ content: "太迟了", delayMs: 200 }));
  pinEnv(t, {
    CLONE_AI_NATIVE_BASE_URL: slow.url,
    CLONE_AI_NATIVE_MODEL: "stub/slow",
    CLONE_AI_NATIVE_API_KEY: undefined,
  });
  const timedOut = await refineVoiceTranscript(
    { text: "请帮我幸福一下 doc_translate", locale: "zh-CN" },
    { dataDirectory, timeoutMs: 30 },
  );
  assert.equal(timedOut.text, "请帮我幸福一下 doc_translate");
  assert.equal(timedOut.refined, false);
  assert.equal(timedOut.fallbackReason, "timeout");
  // Let the stub's delayed answer finish while this test's async context is
  // still open, so its timer does not fire after the test has closed.
  // 让桩服务的延迟响应在本测试的异步上下文仍打开时完成，避免定时器在测试关闭后才触发。
  await new Promise((resolve) => setTimeout(resolve, 300));
});

test("readVoiceTranscriptLog skips damaged lines and applies the limit", async (t) => {
  const dataDirectory = await tempHome(t);
  await refineVoiceTranscript({ text: "第一段足够长的文字", locale: "zh-CN" }, {
    dataDirectory,
    complete: async () => ({ content: "第一段足够长的文字" }),
  });
  await refineVoiceTranscript({ text: "第二段足够长的文字", locale: "zh-CN" }, {
    dataDirectory,
    complete: async () => ({ content: "第二段足够长的文字" }),
  });
  const file = voiceTranscriptsFile(dataDirectory);
  const { appendFile } = await import("node:fs/promises");
  await appendFile(file, "not-json\n", "utf8");
  const all = await readVoiceTranscriptLog(dataDirectory, 10);
  assert.equal(all.length, 2);
  const newest = await readVoiceTranscriptLog(dataDirectory, 1);
  assert.equal(newest.length, 1);
  assert.equal(newest[0]!.text, "第二段足够长的文字");
});

test("companion server exposes /api/voice/refine and /api/voice/transcripts", async (t) => {
  const dataDirectory = await tempHome(t);
  const workspacePath = await tempHome(t);
  const stub = await stubProvider(t, () => ({ content: "你好，请帮我修复一下 doc_translate" }));
  pinEnv(t, {
    CLONE_AI_NATIVE_BASE_URL: stub.url,
    CLONE_AI_NATIVE_MODEL: "stub/voice",
    CLONE_AI_NATIVE_API_KEY: undefined,
  });
  const server: RunningCompanionServer = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  t.after(() => server.close());

  const refined = await companionFetch(server.url, server.token, "/api/voice/refine", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "你好你好，请帮我幸福一下 doc_translate", preview: "你好你好", locale: "zh-CN" }),
  });
  assert.equal(refined.status, 200);
  const body = await refined.json() as { text: string; raw: string; refined: boolean };
  assert.equal(body.text, "你好，请帮我修复一下 doc_translate");
  assert.equal(body.raw, "你好你好，请帮我幸福一下 doc_translate");
  assert.equal(body.refined, true);

  const listed = await companionFetch(server.url, server.token, "/api/voice/transcripts?limit=5");
  assert.equal(listed.status, 200);
  const records = (await listed.json() as { records: Array<{ raw: string; text: string; preview: string }> }).records;
  assert.equal(records.length, 1);
  assert.equal(records[0]!.raw, "你好你好，请帮我幸福一下 doc_translate");
  assert.equal(records[0]!.text, "你好，请帮我修复一下 doc_translate");
  assert.equal(records[0]!.preview, "你好你好");

  const invalid = await companionFetch(server.url, server.token, "/api/voice/refine", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "   " }),
  });
  assert.equal(invalid.status, 400);
});

test("native transcriber commits the last partial on an empty final and refines through the companion server", async () => {
  const [voiceSwift, mainSwift, serverSource] = await Promise.all([
    readFile(join(process.cwd(), "apps", "desktop", "macos", "voice-input.swift"), "utf8"),
    readFile(join(process.cwd(), "apps", "desktop", "macos", "main.swift"), "utf8"),
    readFile(join(process.cwd(), "src", "companion-server.ts"), "utf8"),
  ]);
  assert.match(voiceSwift, /let finalSegment = segment\.isEmpty \? lastPartial : segment/);
  assert.match(voiceSwift, /commitSegment\(finalSegment\)/);
  assert.match(voiceSwift, /var refine: \(\(String, String, String, @escaping \(String\?\) -> Void\) -> Void\)\?/);
  assert.match(voiceSwift, /private func finishWithRefinement/);
  assert.match(voiceSwift, /finishWithRefinement\(text: .*preview: /);
  assert.match(mainSwift, /voice\.refine = \{/);
  assert.match(mainSwift, /api\/voice\/refine/);
  assert.match(mainSwift, /companion\.token/);
  assert.match(mainSwift, /Bearer \\\(token\)/);
  assert.match(serverSource, /url\.pathname === "\/api\/voice\/refine"/);
  assert.match(serverSource, /url\.pathname === "\/api\/voice\/transcripts"/);
});
