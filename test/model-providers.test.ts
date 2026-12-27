import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import {
  CloneConfigStore,
  MAX_MODELS_PER_PROFILE,
  normalizeModelProfiles,
  validateModelProfiles,
} from "../src/config/clone-config.ts";
import { resolveClonePaths } from "../src/config/clone-home.ts";
import { resolveMainAgentEndpoints } from "../src/workers/model-routing.ts";
import { companionFetch } from "./helpers/companion-api.ts";

interface MockRequest {
  method: string;
  url: string;
  authorization?: string;
}

interface MockServer {
  url: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

async function startMock(
  handler: (request: MockRequest, response: ServerResponse) => void,
): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const authorization = typeof request.headers.authorization === "string"
      ? request.headers.authorization
      : undefined;
    const record: MockRequest = {
      method: request.method ?? "GET",
      url: request.url ?? "/",
      ...(authorization === undefined ? {} : { authorization }),
    };
    requests.push(record);
    try {
      handler(record, response);
    } catch (error: unknown) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : "mock failure" }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Mock server did not bind a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    }),
  };
}

function sendMockJson(response: ServerResponse, payload: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

async function companion(t: TestContext): Promise<{ url: string; token: string; dataDirectory: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-provider-home-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-provider-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory };
}

function postJson(
  url: string,
  token: string,
  path: string,
  body: unknown,
): Promise<Response> {
  return companionFetch(url, token, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("model profiles validate and normalize available model ids", () => {
  assert.equal(validateModelProfiles([
    { id: "p1", baseUrl: "http://p1", model: "m1", models: [" m1 ", "m2", "m1"] },
  ]), undefined);
  assert.match(validateModelProfiles([
    { id: "p1", baseUrl: "http://p1", model: "m1", models: "m1" },
  ]) ?? "", /models/);
  assert.match(validateModelProfiles([
    { id: "p1", baseUrl: "http://p1", model: "m1", models: ["m1", ""] },
  ]) ?? "", /models/);
  const tooMany = Array.from({ length: MAX_MODELS_PER_PROFILE + 1 }, (_, index) => `m${index}`);
  assert.match(validateModelProfiles([
    { id: "p1", baseUrl: "http://p1", model: "m1", models: tooMany },
  ]) ?? "", /models/);

  const normalized = normalizeModelProfiles([
    {
      id: "p1",
      baseUrl: "http://p1/",
      model: "m1",
      models: [" m1 ", "", "m2", "m1", 42],
    },
  ]);
  assert.deepEqual(normalized, [
    { id: "p1", baseUrl: "http://p1", model: "m1", models: ["m1", "m2"] },
  ]);
});

test("concurrent config updates serialize without losing fields", async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-config-race-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const store = new CloneConfigStore(resolveClonePaths({ dataDirectory }));
  await Promise.all([
    store.update({ contextWindow: 300000 }),
    store.update({ mainAgentModel: "provider/model" }),
    store.update({ mainAgentBaseUrl: "http://127.0.0.1:9" }),
  ]);
  const saved = await store.get();
  assert.equal(saved.contextWindow, 300000);
  assert.equal(saved.mainAgentModel, "provider/model");
  assert.equal(saved.mainAgentBaseUrl, "http://127.0.0.1:9");
});

test("model provider presets are exposed without credentials", async (t) => {
  const { url, token } = await companion(t);
  const response = await companionFetch(url, token, "/api/model-providers");
  assert.equal(response.status, 200);
  const body = await response.json() as {
    providers: Array<{
      id: string;
      name: string;
      baseUrl: string;
      description: string;
      keyLabel: string;
      needsBaseUrl: boolean;
    }>;
    profiles: unknown[];
  };
  assert.deepEqual(body.providers.map((provider) => provider.id), [
    "openai",
    "anthropic",
    "gemini",
    "deepseek",
    "kimi",
    "glm",
    "qwen",
    "siliconflow",
    "openrouter",
    "minimax",
    "custom",
  ]);
  const byId = new Map(body.providers.map((provider) => [provider.id, provider]));
  assert.equal(byId.get("openai")?.baseUrl, "https://api.openai.com");
  assert.equal(byId.get("anthropic")?.baseUrl, "https://api.anthropic.com");
  assert.equal(byId.get("gemini")?.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(byId.get("deepseek")?.baseUrl, "https://api.deepseek.com");
  assert.equal(byId.get("kimi")?.baseUrl, "https://api.moonshot.cn");
  assert.equal(byId.get("glm")?.baseUrl, "https://open.bigmodel.cn/api/coding/paas/v4");
  assert.equal(byId.get("qwen")?.baseUrl, "https://dashscope.aliyuncs.com/compatible-mode");
  assert.equal(byId.get("siliconflow")?.baseUrl, "https://api.siliconflow.cn");
  assert.equal(byId.get("openrouter")?.baseUrl, "https://openrouter.ai/api");
  assert.equal(byId.get("minimax")?.baseUrl, "https://api.minimax.chat");
  assert.equal(byId.get("custom")?.baseUrl, "");
  assert.equal(byId.get("custom")?.needsBaseUrl, true);
  for (const provider of body.providers) {
    assert.ok(provider.description.length > 0);
    assert.ok(provider.name.length > 0);
    assert.ok(provider.keyLabel.length > 0);
  }
  assert.deepEqual(body.profiles, []);
});

test("provider discovery calls a custom OpenAI-compatible catalog with a bearer key", async (t) => {
  const { url, token } = await companion(t);
  const secret = "sk-provider-discovery-secret";
  const mock = await startMock((request, response) => {
    if (request.url === "/v1/models") {
      sendMockJson(response, {
        data: [
          { id: "model-a", name: "Model A" },
          { id: "model-b" },
          { id: "model-a", name: "Duplicate" },
        ],
      });
      return;
    }
    sendMockJson(response, { error: "not found" }, 404);
  });
  t.after(() => mock.close());

  const response = await postJson(url, token, "/api/model-providers/discover", {
    providerId: "custom",
    baseUrl: `${mock.url}/`,
    apiKey: secret,
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.doesNotMatch(text, /sk-provider-discovery-secret/);
  const body = JSON.parse(text) as {
    provider: { id: string; name: string; baseUrl: string };
    models: Array<{ id: string; label?: string }>;
  };
  assert.deepEqual(body.provider, { id: "custom", name: "自定义接口", baseUrl: mock.url });
  assert.deepEqual(body.models, [
    { id: "model-a", label: "Model A" },
    { id: "model-b" },
  ]);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0]?.method, "GET");
  assert.equal(mock.requests[0]?.url, "/v1/models");
  assert.equal(mock.requests[0]?.authorization, `Bearer ${secret}`);

  const invalid = await postJson(url, token, "/api/model-providers/discover", {
    providerId: "custom",
    baseUrl: "ftp://invalid.example",
  });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json() as { error: string }).error, /http/);

  const emptyMock = await startMock((_request, mockResponse) => {
    sendMockJson(mockResponse, { data: [] });
  });
  t.after(() => emptyMock.close());
  const empty = await postJson(url, token, "/api/model-providers/discover", {
    providerId: "custom",
    baseUrl: emptyMock.url,
    apiKey: secret,
  });
  assert.equal(empty.status, 502);
  const emptyText = await empty.text();
  assert.match(emptyText, /error/);
  assert.doesNotMatch(emptyText, /sk-provider-discovery-secret/);
});

test("connecting and selecting a provider persists profiles without exposing keys", async (t) => {
  const { url, token } = await companion(t);
  const customKey = "sk-custom-connect-secret";
  const customBase = "http://127.0.0.1:9";
  const connected = await postJson(url, token, "/api/model-providers/connect", {
    providerId: "custom",
    label: "我的接口",
    baseUrl: `${customBase}/`,
    apiKey: customKey,
    model: "model-b",
    models: ["model-a", "model-b", "model-a"],
  });
  assert.equal(connected.status, 200);
  const connectedText = await connected.text();
  assert.doesNotMatch(connectedText, /sk-custom-connect-secret/);
  const connectedBody = JSON.parse(connectedText) as {
    config: {
      mainAgentModel?: string;
      mainAgentBaseUrl?: string;
      hasMainAgentApiKey?: boolean;
      modelProfiles?: Array<Record<string, unknown>>;
    };
    profile: Record<string, unknown>;
  };
  assert.equal(connectedBody.profile.id, "custom");
  assert.equal(connectedBody.profile.label, "我的接口");
  assert.equal(connectedBody.profile.baseUrl, customBase);
  assert.equal(connectedBody.profile.model, "model-b");
  assert.deepEqual(connectedBody.profile.models, ["model-a", "model-b"]);
  assert.deepEqual(connectedBody.profile.uses, ["main", "worker"]);
  assert.equal(connectedBody.profile.enabled, true);
  assert.equal(connectedBody.profile.hasApiKey, true);
  assert.equal("apiKey" in connectedBody.profile, false);
  assert.equal(connectedBody.config.mainAgentModel, "model-b");
  assert.equal(connectedBody.config.mainAgentBaseUrl, customBase);
  assert.equal(connectedBody.config.hasMainAgentApiKey, true);
  assert.equal(connectedBody.config.modelProfiles?.[0]?.id, "custom");
  assert.equal("apiKey" in (connectedBody.config.modelProfiles?.[0] ?? {}), false);

  const second = await postJson(url, token, "/api/model-providers/connect", {
    providerId: "deepseek",
    baseUrl: "https://api.deepseek.com",
    apiKey: "sk-other-secret",
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json() as {
    config: { modelProfiles?: Array<{ id: string }> };
    profile: { label: string };
  };
  assert.equal(secondBody.profile.label, "DeepSeek");
  assert.deepEqual(secondBody.config.modelProfiles?.map((profile) => profile.id), ["deepseek", "custom"]);

  const options = await companionFetch(url, token, "/api/options");
  assert.equal(options.status, 200);
  const optionsBody = await options.json() as {
    models: Array<{ id: string; provider: string; reference: string; label: string }>;
  };
  assert.deepEqual(optionsBody.models.map((model) => model.reference), [
    "profile::deepseek::deepseek-chat",
    "profile::deepseek::deepseek-reasoner",
    "profile::custom::model-a",
    "profile::custom::model-b",
  ]);
  assert.deepEqual(optionsBody.models[0], {
    id: "deepseek-chat",
    provider: "DeepSeek",
    reference: "profile::deepseek::deepseek-chat",
    label: "deepseek-chat",
  });

  const selected = await postJson(url, token, "/api/model-providers/select", {
    profileId: "custom",
    model: "model-a",
  });
  assert.equal(selected.status, 200);
  const selectedText = await selected.text();
  assert.doesNotMatch(selectedText, /sk-custom-connect-secret|sk-deepseek-connect-secret/);
  const selectedBody = JSON.parse(selectedText) as {
    config: {
      mainAgentModel?: string;
      mainAgentBaseUrl?: string;
      modelProfiles?: Array<{ id: string; model: string }>;
    };
    profile: { id: string; model: string };
  };
  assert.equal(selectedBody.profile.id, "custom");
  assert.equal(selectedBody.profile.model, "model-a");
  assert.equal(selectedBody.config.mainAgentModel, "model-a");
  assert.equal(selectedBody.config.mainAgentBaseUrl, customBase);
  assert.deepEqual(selectedBody.config.modelProfiles?.map((profile) => [profile.id, profile.model]), [
    ["custom", "model-a"],
    ["deepseek", "deepseek-chat"],
  ]);

  const persisted = await companionFetch(url, token, "/api/model-providers");
  assert.equal(persisted.status, 200);
  const persistedText = await persisted.text();
  assert.doesNotMatch(persistedText, /sk-custom-connect-secret|sk-deepseek-connect-secret/);
  const persistedBody = JSON.parse(persistedText) as {
    profiles: Array<{ id: string; model: string; hasApiKey?: boolean }>;
  };
  assert.deepEqual(persistedBody.profiles.map((profile) => [profile.id, profile.model, profile.hasApiKey]), [
    ["custom", "model-a", true],
    ["deepseek", "deepseek-chat", true],
  ]);

  const invalidModel = await postJson(url, token, "/api/model-providers/select", {
    profileId: "custom",
    model: "not-in-list",
  });
  assert.equal(invalidModel.status, 400);
  const unknown = await postJson(url, token, "/api/model-providers/select", {
    profileId: "missing",
    model: "model-a",
  });
  assert.equal(unknown.status, 404);

  const omitted = await postJson(url, token, "/api/model-providers/select", { profileId: "custom" });
  assert.equal(omitted.status, 200);
  assert.equal(((await omitted.json()) as { profile: { model: string } }).profile.model, "model-a");
});

test("importing Magpie uses its public catalog and keeps the apply selector consistent", async (t) => {
  const { url, token } = await companion(t);
  const mock = await startMock((request, response) => {
    if (request.url === "/") {
      sendMockJson(response, { name: "magpie", version: "0.1.0", models: 2, apis: ["/v1/chat/completions"] });
      return;
    }
    if (request.url === "/v1/models") {
      sendMockJson(response, {
        data: [
          { id: "magpie-model-a", display_name: "Magpie A" },
          { id: "magpie-model-b", name: "Magpie B" },
        ],
      });
      return;
    }
    sendMockJson(response, { error: "not found" }, 404);
  });
  t.after(() => mock.close());
  const savedEndpoint = process.env.MAGPIE_GATEWAY_URL;
  process.env.MAGPIE_GATEWAY_URL = mock.url;
  t.after(() => {
    if (savedEndpoint === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = savedEndpoint;
  });

  await postJson(url, token, "/api/model-providers/connect", {
    providerId: "openai",
    baseUrl: "https://api.openai.com",
    apiKey: "sk-openai-connect-secret",
    model: "gpt-test",
  });
  const imported = await postJson(url, token, "/api/model-providers/import-magpie", {});
  assert.equal(imported.status, 200);
  const importedText = await imported.text();
  assert.doesNotMatch(importedText, /sk-openai-connect-secret|apiKey/);
  const importedBody = JSON.parse(importedText) as {
    config: {
      mainAgentModel?: string;
      mainAgentBaseUrl?: string;
      hasMainAgentApiKey?: boolean;
      modelProfiles?: Array<{
        id: string;
        label?: string;
        baseUrl: string;
        model: string;
        models?: string[];
        uses?: string[];
        enabled?: boolean;
      }>;
    };
    profile: {
      id: string;
      label: string;
      baseUrl: string;
      model: string;
      models: string[];
      uses: string[];
      enabled: boolean;
    };
    imported: number;
    models: Array<{ id: string; label?: string }>;
  };
  assert.equal(importedBody.imported, 2);
  assert.deepEqual(importedBody.models, [
    { id: "magpie-model-a", label: "Magpie A" },
    { id: "magpie-model-b", label: "Magpie B" },
  ]);
  assert.equal(importedBody.profile.id, "magpie");
  assert.equal(importedBody.profile.label, "Magpie");
  assert.equal(importedBody.profile.baseUrl, mock.url);
  assert.equal(importedBody.profile.model, "magpie-model-a");
  assert.deepEqual(importedBody.profile.models, ["magpie-model-a", "magpie-model-b"]);
  assert.deepEqual(importedBody.profile.uses, ["main", "worker"]);
  assert.equal(importedBody.profile.enabled, true);
  assert.equal(importedBody.config.mainAgentModel, "magpie-model-a");
  assert.equal(importedBody.config.mainAgentBaseUrl, mock.url);
  assert.equal(importedBody.config.hasMainAgentApiKey, undefined);
  assert.deepEqual(importedBody.config.modelProfiles?.map((profile) => profile.id), ["magpie", "openai"]);

  const options = await companionFetch(url, token, "/api/options");
  const optionsBody = await options.json() as { models: Array<{ reference: string; provider: string }> };
  assert.ok(optionsBody.models.some((model) =>
    model.reference === "profile::magpie::magpie-model-b" && model.provider === "Magpie"));

  const applied = await postJson(url, token, "/api/gateways/magpie/apply", { model: "magpie-model-b" });
  assert.equal(applied.status, 200);
  const appliedBody = await applied.json() as {
    config: {
      mainAgentModel?: string;
      mainAgentBaseUrl?: string;
      modelProfiles?: Array<{ id: string; model: string; models?: string[] }>;
    };
  };
  assert.equal(appliedBody.config.mainAgentModel, "magpie-model-b");
  assert.equal(appliedBody.config.mainAgentBaseUrl, mock.url);
  assert.deepEqual(appliedBody.config.modelProfiles?.map((profile) => profile.id), ["magpie", "openai"]);
  assert.equal(appliedBody.config.modelProfiles?.[0]?.model, "magpie-model-b");
  assert.deepEqual(appliedBody.config.modelProfiles?.[0]?.models, ["magpie-model-a", "magpie-model-b"]);

  const customKey = "magpie-custom-secret";
  const customImport = await postJson(url, token, "/api/model-providers/import-magpie", {
    baseUrl: `${mock.url}/`,
    apiKey: customKey,
  });
  assert.equal(customImport.status, 200);
  const customText = await customImport.text();
  assert.doesNotMatch(customText, /magpie-custom-secret/);
  const customBody = JSON.parse(customText) as {
    config: { hasMainAgentApiKey?: boolean };
    profile: { id: string; hasApiKey?: boolean; baseUrl: string };
    imported: number;
  };
  assert.equal(customBody.imported, 2);
  assert.equal(customBody.profile.id, "magpie");
  assert.equal(customBody.profile.baseUrl, mock.url);
  assert.equal(customBody.profile.hasApiKey, true);
  assert.equal(customBody.config.hasMainAgentApiKey, true);
  const authorizedRequest = mock.requests.find((request) => request.authorization === `Bearer ${customKey}`);
  assert.ok(authorizedRequest);
  assert.equal(authorizedRequest.url, "/v1/models");
});

test("importing Magpie reports a readable error when the gateway is unavailable", async (t) => {
  const { url, token } = await companion(t);
  const savedEndpoint = process.env.MAGPIE_GATEWAY_URL;
  process.env.MAGPIE_GATEWAY_URL = "http://127.0.0.1:1";
  t.after(() => {
    if (savedEndpoint === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = savedEndpoint;
  });
  const response = await postJson(url, token, "/api/model-providers/import-magpie", {});
  assert.equal(response.status, 409);
  assert.match((await response.json() as { error: string }).error, /Magpie/);
});

test("a composite composer reference pins the matching enabled profile endpoint", () => {
  const profiles = [
    {
      id: "deepseek",
      label: "DeepSeek",
      baseUrl: "http://deepseek.test/",
      model: "deepseek-chat",
      models: ["deepseek-chat", "deepseek-reasoner"],
      apiKey: "deepseek-secret",
      uses: ["main", "worker"] as Array<"main" | "worker">,
    },
    {
      id: "disabled",
      baseUrl: "http://disabled.test",
      model: "off-model",
      models: ["off-model"],
      enabled: false,
    },
  ];
  const resolved = resolveMainAgentEndpoints({
    environment: { CLONE_AI_NATIVE_BASE_URL: "http://env.test", CLONE_AI_NATIVE_MODEL: "env-model" },
    persisted: { baseUrl: "http://legacy.test", model: "legacy-model", apiKey: "legacy-key" },
    profiles,
    explicitModel: "profile::deepseek::deepseek-reasoner",
  });
  assert.equal(resolved.pinned, true);
  assert.deepEqual(resolved.missing, []);
  assert.deepEqual(resolved.endpoints.map((endpoint) => ({
    profileId: endpoint.profileId,
    baseUrl: endpoint.baseUrl,
    model: endpoint.model,
    apiKey: endpoint.apiKey,
  })), [{
    profileId: "deepseek",
    baseUrl: "http://deepseek.test",
    model: "deepseek-reasoner",
    apiKey: "deepseek-secret",
  }]);

  const legacy = resolveMainAgentEndpoints({
    environment: {},
    persisted: {},
    profiles,
    explicitModel: "legacy-model-choice",
  });
  assert.equal(legacy.pinned, true);
  assert.equal(legacy.endpoints[0]?.profileId, "deepseek");
  assert.equal(legacy.endpoints[0]?.model, "legacy-model-choice");

  const disabled = resolveMainAgentEndpoints({
    environment: {},
    persisted: {},
    profiles,
    explicitModel: "profile::disabled::off-model",
  });
  assert.equal(disabled.endpoints[0]?.profileId, "deepseek");
  assert.equal(disabled.endpoints[0]?.model, "profile::disabled::off-model");
});
