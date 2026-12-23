import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentModel, AgentModelRequest } from "../src/agent/loop.ts";
import { CloneConfigStore, normalizeModelProfiles, validateModelProfiles, type ModelProfile } from "../src/config/clone-config.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { WorkerSettingsStore } from "../src/config/worker-settings.ts";
import { createJournalStore } from "../src/core/sqlite-journal.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import {
  FallbackAgentModel,
  isRouteRetryableError,
  orderedProfiles,
  resolveMainAgentEndpoints,
  resolveWorkerEndpoints,
} from "../src/workers/model-routing.ts";

function sseResponse(content: string): Response {
  return new Response(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}`,
      "data: [DONE]",
      "",
    ].join("\n\n"),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const profiles: ModelProfile[] = [
  { id: "local", baseUrl: "http://local.test/", model: "small-model" },
  { id: "balanced", baseUrl: "http://balanced.test", model: "mid-model", uses: ["main", "worker"] },
  { id: "strong", baseUrl: "http://strong.test", model: "big-model", apiKey: "strong-key", uses: ["main"] },
  { id: "worker-only", baseUrl: "http://worker.test", model: "worker-model", uses: ["worker"] },
  { id: "disabled", baseUrl: "http://off.test", model: "off-model", enabled: false },
];

test("model profile validation rejects malformed routes before they are saved", () => {
  assert.equal(validateModelProfiles(undefined), undefined);
  assert.equal(validateModelProfiles([{ id: "local", baseUrl: "http://127.0.0.1:1", model: "m" }]), undefined);
  assert.match(validateModelProfiles("local") ?? "", /array/);
  assert.match(validateModelProfiles([{ id: "bad id", baseUrl: "http://x", model: "m" }]) ?? "", /id/);
  assert.match(validateModelProfiles([
    { id: "dup", baseUrl: "http://a", model: "m" },
    { id: "dup", baseUrl: "http://b", model: "m" },
  ]) ?? "", /duplicates/);
  assert.match(validateModelProfiles([{ id: "x", baseUrl: "ftp://x", model: "m" }]) ?? "", /baseUrl/);
  assert.match(validateModelProfiles([{ id: "x", baseUrl: "http://x", model: " " }]) ?? "", /model/);
  assert.match(validateModelProfiles([{ id: "x", baseUrl: "http://x", model: "m", uses: ["router"] }]) ?? "", /uses/);
});

test("model profile normalization keeps owner order, trims fields and drops unusable entries", () => {
  const normalized = normalizeModelProfiles([
    { id: " first ", baseUrl: "http://first/ ", model: " m1 ", label: " Local ", apiKey: " k1 ", uses: ["main", "bogus", "main"] },
    { id: "bad id", baseUrl: "http://bad", model: "m" },
    { id: "second", baseUrl: "http://second", model: "m2", enabled: false },
  ]);
  assert.deepEqual(normalized, [
    { id: "first", baseUrl: "http://first", model: "m1", label: "Local", apiKey: "k1", uses: ["main"] },
    { id: "second", baseUrl: "http://second", model: "m2", enabled: false },
  ]);
});

test("owner-ordered main routing puts enabled main profiles first and the legacy endpoint last", () => {
  const resolved = resolveMainAgentEndpoints({
    environment: {},
    persisted: { baseUrl: "http://legacy", model: "legacy-model", apiKey: "legacy-key" },
    profiles,
  });
  assert.deepEqual(resolved.missing, []);
  assert.deepEqual(resolved.endpoints.map((endpoint) => endpoint.profileId), ["local", "balanced", "strong", "default"]);
  assert.equal(resolved.endpoints[0]?.baseUrl, "http://local.test");
  assert.equal(resolved.endpoints[2]?.apiKey, "strong-key");
  assert.equal(resolved.endpoints[3]?.apiKey, "legacy-key");
  assert.equal(resolved.pinned, false);
});

test("an explicit composer model or environment endpoint pins one route", () => {
  const pinnedModel = resolveMainAgentEndpoints({
    environment: {},
    persisted: {},
    profiles,
    explicitModel: "chosen-model",
  });
  assert.equal(pinnedModel.pinned, true);
  assert.equal(pinnedModel.endpoints.length, 1);
  assert.equal(pinnedModel.endpoints[0]?.profileId, "local");
  assert.equal(pinnedModel.endpoints[0]?.model, "chosen-model");

  const pinnedEnv = resolveMainAgentEndpoints({
    environment: { CLONE_AI_NATIVE_BASE_URL: "http://env", CLONE_AI_NATIVE_MODEL: "env-model" },
    persisted: { baseUrl: "http://legacy", model: "legacy-model" },
    profiles,
  });
  assert.equal(pinnedEnv.pinned, true);
  assert.deepEqual(pinnedEnv.endpoints.map((endpoint) => [endpoint.profileId, endpoint.baseUrl, endpoint.model]), [
    ["environment", "http://env", "env-model"],
  ]);

  const missing = resolveMainAgentEndpoints({ environment: {}, persisted: {} });
  assert.deepEqual(missing.missing, ["CLONE_AI_NATIVE_BASE_URL", "CLONE_AI_NATIVE_MODEL"]);
  assert.equal(missing.endpoints.length, 0);
});

test("worker routing starts from the preferred profile, then worker-capable profiles", () => {
  const route = resolveWorkerEndpoints({
    environment: {},
    persisted: { baseUrl: "http://legacy", model: "legacy-model" },
    profiles,
    preferredProfileId: "strong",
  });
  assert.deepEqual(route.map((endpoint) => endpoint.profileId), ["strong", "local", "balanced", "worker-only", "default"]);

  const noPreference = resolveWorkerEndpoints({
    environment: {},
    persisted: { baseUrl: "http://legacy", model: "legacy-model" },
    profiles,
  });
  assert.deepEqual(noPreference.map((endpoint) => endpoint.profileId), ["local", "balanced", "worker-only", "default"]);
  assert.deepEqual(orderedProfiles(profiles, "main").map((profile) => profile.id), ["local", "balanced", "strong"]);
});

test("the fallback model escalates only on retryable failures before output", async () => {
  const request: AgentModelRequest = {
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    signal: new AbortController().signal,
  };
  const attempts: Array<{ profileId: string; outcome: string; retryable?: boolean; status?: number }> = [];
  const calls: string[] = [];
  const candidates: Array<{ profileId: string; model: string; createModel: () => AgentModel }> = [
    {
      profileId: "local",
      model: "small",
      createModel: () => ({ complete: async () => {
        calls.push("local");
        throw Object.assign(new Error("The provider answered 503: busy"), { status: 503 });
      } }),
    },
    {
      profileId: "strong",
      model: "big",
      createModel: () => ({ complete: async () => {
        calls.push("strong");
        return { content: "answered by strong", toolCalls: [] };
      } }),
    },
  ];
  const model = new FallbackAgentModel(candidates, { onAttempt: (attempt) => attempts.push(attempt) });
  const reply = await model.complete(request);
  assert.equal(reply.content, "answered by strong");
  assert.deepEqual(calls, ["local", "strong"]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]?.outcome, "failed");
  assert.equal(attempts[0]?.retryable, true);
  assert.equal(attempts[0]?.status, 503);
  assert.equal(attempts[1]?.outcome, "succeeded");
});

test("an authorization failure, a user abort or a non-retryable error does not switch profiles", async () => {
  for (const error of [
    Object.assign(new Error("The provider answered 401: no"), { status: 401 }),
    Object.assign(new Error("The provider answered 400: bad request"), { status: 400 }),
  ]) {
    let secondCalled = false;
    const model = new FallbackAgentModel([
      { profileId: "local", model: "small", createModel: () => ({ complete: async () => { throw error; } }) },
      { profileId: "strong", model: "big", createModel: () => ({ complete: async () => { secondCalled = true; return { content: "no", toolCalls: [] }; } }) },
    ]);
    await assert.rejects(() => model.complete({
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      signal: new AbortController().signal,
    }));
    assert.equal(secondCalled, false);
  }

  assert.equal(isRouteRetryableError(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } })), true);
  assert.equal(isRouteRetryableError(Object.assign(new Error("no"), { status: 401 })), false);
  assert.equal(isRouteRetryableError(Object.assign(new Error("no"), { name: "AbortError" })), false);

  const controller = new AbortController();
  controller.abort();
  let fallbackCalled = false;
  const aborted = new FallbackAgentModel([
    { profileId: "local", model: "small", createModel: () => ({ complete: async () => { throw new Error("The turn was cancelled."); } }) },
    { profileId: "strong", model: "big", createModel: () => ({ complete: async () => { fallbackCalled = true; return { content: "no", toolCalls: [] }; } }) },
  ]);
  await assert.rejects(() => aborted.complete({ messages: [], tools: [], signal: controller.signal }));
  assert.equal(fallbackCalled, false);
});

test("the native Main Agent escalates to the next saved profile and records the attempt chain", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-route-main-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await new CloneConfigStore(resolveClonePaths({ dataDirectory: directory })).update({
    modelProfiles: [
      { id: "local", baseUrl: "http://local.test", model: "small-model" },
      { id: "strong", baseUrl: "http://strong.test", model: "big-model", apiKey: "strong-key" },
    ],
  });
  const seen: Array<{ url: string; model: string; authorization?: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string };
    const headers = init.headers as Record<string, string> | undefined;
    seen.push({ url, model: body.model, ...(headers?.authorization === undefined ? {} : { authorization: headers.authorization }) });
    if (url.startsWith("http://local.test")) {
      return new Response("busy", { status: 503 });
    }
    return sseResponse("answered by strong");
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "hello",
    source: "cli",
    environment: {},
    fetchImpl,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.reply, "answered by strong");
  assert.deepEqual(seen.map((item) => [item.url, item.model]), [
    ["http://local.test/v1/chat/completions", "small-model"],
    ["http://strong.test/v1/chat/completions", "big-model"],
  ]);
  assert.equal(seen[1]?.authorization, "Bearer strong-key");

  const journal = createJournalStore(directory);
  try {
    const usage = (await journal.list()).find((event) => event.type === "usage.recorded")?.payload as {
      modelId?: string;
      modelProfileId?: string;
      routeAttempts?: Array<{ profileId: string; outcome: string; status?: number }>;
    };
    assert.equal(usage.modelId, "big-model");
    assert.equal(usage.modelProfileId, "strong");
    assert.equal(usage.routeAttempts?.length, 2);
    assert.deepEqual(usage.routeAttempts?.map((attempt) => [attempt.profileId, attempt.outcome]), [
      ["local", "failed"],
      ["strong", "succeeded"],
    ]);
    assert.equal(usage.routeAttempts?.[0]?.status, 503);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("worker settings store per-worker profile and effort overrides and clears them", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-worker-settings-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new WorkerSettingsStore(join(directory, "agents.json"));
  const updated = await store.updateAgent("worker", { modelProfileId: "local", effort: "high" });
  assert.equal(updated.agents[0]?.modelProfileId, "local");
  assert.equal(updated.agents[0]?.effort, "high");
  const reloaded = await new WorkerSettingsStore(join(directory, "agents.json")).get();
  assert.equal(reloaded.agents[0]?.modelProfileId, "local");
  assert.equal(reloaded.agents[0]?.effort, "high");
  const cleared = await store.updateAgent("worker", { modelProfileId: "", effort: null });
  assert.equal(cleared.agents[0]?.modelProfileId, undefined);
  assert.equal(cleared.agents[0]?.effort, undefined);
  await assert.rejects(() => store.updateAgent("worker", { effort: "not a name".repeat(20) }), /effort/);
});

test("a failure after streamed output stops instead of retrying on another profile", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-route-partial-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await new CloneConfigStore(resolveClonePaths({ dataDirectory: directory })).update({
    modelProfiles: [
      { id: "local", baseUrl: "http://local.test", model: "small-model" },
      { id: "strong", baseUrl: "http://strong.test", model: "big-model" },
    ],
  });
  let calls = 0;
  const fetchImpl = (async (url: string) => {
    calls += 1;
    assert.match(url, /local\.test/);
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "partial " } }] })}\n\n`,
          ));
          return;
        }
        controller.error(new Error("socket hang up after partial"));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "hello",
    source: "cli",
    environment: {},
    fetchImpl,
  });
  assert.equal(calls, 1);
  assert.ok(result.error);
  assert.equal(result.reply, "");
});

test("validateModelProfiles limits the list length", () => {
  const many = Array.from({ length: 25 }, (_, index) => ({ id: `p${index}`, baseUrl: "http://x", model: "m" }));
  assert.match(validateModelProfiles(many) ?? "", /at most 24/);
});
