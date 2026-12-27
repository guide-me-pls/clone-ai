/**
 * Local account detection and import for the Models & accounts page.
 * 模型与账号页面的本机账号检测与导入。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../src/companion-server.ts";
import {
  detectModelAccounts,
  importModelAccount,
  normalizeOpenAiBaseUrl,
  parseTomlSubset,
  publicDetection,
} from "../src/integrations/model-accounts.ts";
import { apiResourceUrl, chatCompletionsUrl, modelsUrl } from "../src/workers/api-endpoint.ts";
import { companionFetch } from "./helpers/companion-api.ts";

async function writeFixture(home: string, relativePath: string, content: string): Promise<void> {
  const target = join(home, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function tempHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "clone-account-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("apiResourceUrl keeps versioned base URLs from doubling their version segment", () => {
  assert.equal(chatCompletionsUrl("https://api.openai.com"), "https://api.openai.com/v1/chat/completions");
  assert.equal(chatCompletionsUrl("http://127.0.0.1:3425/"), "http://127.0.0.1:3425/v1/chat/completions");
  assert.equal(chatCompletionsUrl("https://open.bigmodel.cn/api/coding/paas/v4"), "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions");
  assert.equal(chatCompletionsUrl("https://generativelanguage.googleapis.com/v1beta/openai"), "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  assert.equal(chatCompletionsUrl("https://api.anthropic.com/v1"), "https://api.anthropic.com/v1/chat/completions");
  assert.equal(chatCompletionsUrl("https://api.kimi.com/coding/v1"), "https://api.kimi.com/coding/v1/chat/completions");
  assert.equal(modelsUrl("https://open.bigmodel.cn/api/coding/paas/v4"), "https://open.bigmodel.cn/api/coding/paas/v4/models");
  assert.equal(modelsUrl("https://api.deepseek.com"), "https://api.deepseek.com/v1/models");
  assert.equal(apiResourceUrl("https://api.example.com/v2/", "/models"), "https://api.example.com/v2/models");
});

test("parseTomlSubset reads tables, quoted keys and comments", () => {
  const parsed = parseTomlSubset(`
model_provider = "magpie" # trailing comment
model = "my-provider/deepseek/deepseek-v4.1-flash"

[model_providers.magpie]
name = "magpie"
base_url = "http://127.0.0.1:3425/v1"
experimental_bearer_token = "fixture-bearer-abc123"

[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = "sk-test"

[[permission.rules]]
decision = "allow"
`);
  assert.equal(parsed.model_provider, "magpie");
  assert.equal(parsed.model, "my-provider/deepseek/deepseek-v4.1-flash");
  const providers = parsed.model_providers as Record<string, Record<string, unknown>>;
  assert.equal(providers.magpie?.base_url, "http://127.0.0.1:3425/v1");
  assert.equal(providers.magpie?.experimental_bearer_token, "fixture-bearer-abc123");
  const kimi = parsed.providers as Record<string, Record<string, unknown>>;
  assert.equal(kimi["managed:kimi-code"]?.type, "kimi");
  assert.equal(kimi["managed:kimi-code"]?.base_url, "https://api.kimi.com/coding/v1");
});

test("normalizeOpenAiBaseUrl strips a bare /v1 and rejects non-http roots", () => {
  assert.equal(normalizeOpenAiBaseUrl("http://127.0.0.1:3425/v1"), "http://127.0.0.1:3425");
  assert.equal(normalizeOpenAiBaseUrl("https://api.kimi.com/coding/v1/"), "https://api.kimi.com/coding");
  assert.equal(normalizeOpenAiBaseUrl("https://open.bigmodel.cn/api/coding/paas/v4"), "https://open.bigmodel.cn/api/coding/paas/v4");
  assert.equal(normalizeOpenAiBaseUrl("not-a-url"), "");
});

test("Codex detection reads the configured provider and never exposes its token", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".codex/config.toml", `
model_provider = "magpie"
model = "my-provider/deepseek/deepseek-v4.1-flash"

[model_providers.magpie]
name = "magpie"
base_url = "http://127.0.0.1:3425/v1"
experimental_bearer_token = "secret-bearer"
`);
  const platforms = await detectModelAccounts({ home, env: {} });
  const codex = platforms.find((entry) => entry.id === "codex");
  assert.equal(codex?.detection.detected, true);
  assert.equal(codex?.detection.importable, true);
  assert.equal(codex?.detection.account, "magpie");
  assert.equal(codex?.detection.baseUrl, "http://127.0.0.1:3425");
  assert.equal(codex?.detection.model, "my-provider/deepseek/deepseek-v4.1-flash");
  assert.equal(codex?.detection.source, "~/.codex/config.toml");
  assert.equal(JSON.stringify(platforms).includes("secret-bearer"), false, "detection must not echo the token");

  const imported = await importModelAccount("codex", {
    home,
    env: {},
    discover: async () => ({ ok: true, models: [{ id: "my-provider/deepseek/deepseek-v4.1-flash" }] }),
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.profile?.id, "codex");
  assert.equal(imported.profile?.baseUrl, "http://127.0.0.1:3425");
  assert.equal(imported.profile?.apiKey, "secret-bearer");
  assert.equal(imported.profile?.model, "my-provider/deepseek/deepseek-v4.1-flash");
  assert.equal(JSON.stringify(imported.detection).includes("secret-bearer"), false);
});

test("Codex OAuth-only login is reported without pretending it can be imported", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".codex/auth.json", JSON.stringify({
    tokens: { access_token: "oauth-access", refresh_token: "oauth-refresh", account_id: "acct" },
  }));
  const platforms = await detectModelAccounts({ home, env: {} });
  const codex = platforms.find((entry) => entry.id === "codex");
  assert.equal(codex?.detection.detected, true);
  assert.equal(codex?.detection.importable, false);
  assert.equal(codex?.detection.account, "ChatGPT 账号");
  assert.match(codex?.detection.reason ?? "", /Magpie|API Key/);
  const imported = await importModelAccount("codex", { home, env: {} });
  assert.equal(imported.ok, false);
  assert.equal(imported.status, 409);
  assert.match(imported.error ?? "", /Responses|Magpie/);
});

test("Claude detection maps a local gateway and cleans Claude Code model suffixes", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".claude/settings.json", JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
      ANTHROPIC_AUTH_TOKEN: "magpie",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "360/anthropic/claude-fable-5-1:high[1m]",
    },
  }));
  const platforms = await detectModelAccounts({ home, env: {} });
  const claude = platforms.find((entry) => entry.id === "claude");
  assert.equal(claude?.detection.detected, true);
  assert.equal(claude?.detection.importable, true);
  assert.equal(claude?.detection.baseUrl, "http://127.0.0.1:3425");
  assert.equal(claude?.detection.model, "360/anthropic/claude-fable-5-1");
  assert.equal(claude?.detection.account, "Claude Code（自定义端点）");
});

test("Claude and GLM detection map a BigModel Anthropic endpoint to the OpenAI-compatible endpoint", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".claude/settings.json", JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
      ANTHROPIC_AUTH_TOKEN: "glm-key",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.2[1m]",
    },
  }));
  const platforms = await detectModelAccounts({ home, env: {} });
  const claude = platforms.find((entry) => entry.id === "claude");
  const glm = platforms.find((entry) => entry.id === "glm");
  assert.equal(claude?.detection.baseUrl, "https://open.bigmodel.cn/api/coding/paas/v4");
  assert.equal(claude?.detection.model, "glm-5.2");
  assert.equal(glm?.detection.detected, true);
  assert.equal(glm?.detection.importable, true);
  assert.equal(glm?.detection.baseUrl, "https://open.bigmodel.cn/api/coding/paas/v4");
  assert.equal(glm?.detection.model, "glm-5.2");
  assert.equal(glm?.detection.source, "~/.claude/settings.json");
});

test("Gemini detection prefers an API key and reports OAuth-only login honestly", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".gemini/settings.json", JSON.stringify({ apiKey: "gemini-key" }));
  let platforms = await detectModelAccounts({ home, env: {} });
  let gemini = platforms.find((entry) => entry.id === "gemini");
  assert.equal(gemini?.detection.detected, true);
  assert.equal(gemini?.detection.importable, true);
  assert.equal(gemini?.detection.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");

  await rm(join(home, ".gemini"), { recursive: true, force: true });
  await writeFixture(home, ".gemini/oauth_creds.json", JSON.stringify({ access_token: "oauth-access-token" }));
  platforms = await detectModelAccounts({ home, env: {} });
  gemini = platforms.find((entry) => entry.id === "gemini");
  assert.equal(gemini?.detection.detected, true);
  assert.equal(gemini?.detection.importable, false);
  assert.equal(gemini?.detection.account, "Google 账号");
  assert.match(gemini?.detection.reason ?? "", /Magpie|API Key/);
});

test("Kimi detection reads the Kimi Code config providers and default model", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".kimi-code/config.toml", `
default_model = "kimi-code/k3"

[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = "kimi-key"

[models."kimi-code/k3"]
provider = "managed:kimi-code"
model = "k3"
`);
  const platforms = await detectModelAccounts({ home, env: {} });
  const kimi = platforms.find((entry) => entry.id === "kimi");
  assert.equal(kimi?.detection.detected, true);
  assert.equal(kimi?.detection.importable, true);
  assert.equal(kimi?.detection.baseUrl, "https://api.kimi.com/coding");
  assert.equal(kimi?.detection.model, "k3");
  assert.equal(kimi?.detection.account, "Kimi Code");
  assert.equal(kimi?.detection.source, "~/.kimi-code/config.toml");
});

test("missing accounts report guidance instead of failing import silently", async (t) => {
  const home = await tempHome(t);
  const platforms = await detectModelAccounts({ home, env: {} });
  assert.equal(platforms.length, 5);
  for (const platform of platforms) {
    assert.equal(platform.detection.detected, false);
    assert.equal(platform.detection.importable, false);
    assert.ok(platform.loginCommand.length > 0);
    assert.ok(platform.api.steps.length >= 3);
    assert.ok(platform.api.keyUrl.startsWith("https://"));
  }
  const imported = await importModelAccount("kimi", { home, env: {} });
  assert.equal(imported.ok, false);
  assert.equal(imported.status, 409);
  assert.match(imported.error ?? "", /未检测到 Kimi 账号/);
  const unknown = await importModelAccount("nope", { home, env: {} });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, 400);
});

test("Gemini API-key import discovers models through the OpenAI-compatible endpoint", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".gemini/settings.json", JSON.stringify({ apiKey: "gemini-key" }));
  const seen: Array<{ baseUrl: string; apiKey?: string }> = [];
  const imported = await importModelAccount("gemini", {
    home,
    env: {},
    discover: async (baseUrl, apiKey) => {
      seen.push({ baseUrl, ...(apiKey === undefined ? {} : { apiKey }) });
      return { ok: true, models: [{ id: "gemini-4-neon" }, { id: "gemini-4-hydrogen" }] };
    },
  });
  assert.equal(imported.ok, true);
  assert.deepEqual(seen, [{ baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "gemini-key" }]);
  assert.equal(imported.profile?.model, "gemini-4-neon");
  assert.deepEqual(imported.profile?.models, ["gemini-4-neon", "gemini-4-hydrogen"]);
});

test("publicDetection strips the credential before responses leave the server", () => {
  const stripped = publicDetection({
    platform: "codex",
    detected: true,
    importable: true,
    baseUrl: "http://127.0.0.1:3425",
    apiKey: "secret",
  });
  assert.equal("apiKey" in stripped, false);
  assert.equal(JSON.stringify(stripped).includes("secret"), false);
});

test("model-accounts endpoints list platforms, import an account and persist the profile", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".codex/config.toml", `
model_provider = "magpie"
model = "my-provider/deepseek/deepseek-v4.1-flash"

[model_providers.magpie]
name = "magpie"
base_url = "http://127.0.0.1:3425/v1"
experimental_bearer_token = "secret-bearer"
`);
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-account-data-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-account-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath, homeDirectory: home });

  const listed = await companionFetch(server.url, server.token, "/api/model-accounts");
  assert.equal(listed.status, 200);
  const listBody = await listed.json() as {
    platforms: Array<{ id: string; detection: { detected: boolean; importable: boolean; baseUrl?: string } }>;
    providers: Array<{ id: string }>;
    profiles: unknown[];
  };
  assert.deepEqual(listBody.platforms.map((entry) => entry.id), ["codex", "claude", "gemini", "kimi", "glm"]);
  assert.equal(listBody.platforms[0]?.detection.detected, true);
  assert.equal(listBody.platforms[0]?.detection.baseUrl, "http://127.0.0.1:3425");
  assert.equal(JSON.stringify(listBody).includes("secret-bearer"), false, "the list endpoint must not echo credentials");
  assert.ok(listBody.providers.some((entry) => entry.id === "glm"));
  assert.ok(listBody.providers.some((entry) => entry.id === "anthropic"));
  assert.ok(listBody.providers.some((entry) => entry.id === "gemini"));

  const imported = await companionFetch(server.url, server.token, "/api/model-accounts/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ platform: "codex" }),
  });
  assert.equal(imported.status, 200);
  const importBody = await imported.json() as {
    config: { mainAgentModel?: string; modelProfiles?: Array<{ id: string; baseUrl: string; model: string; apiKey?: string }> };
    profile: { id: string; label: string; baseUrl: string; model: string; apiKey?: string };
  };
  assert.equal(importBody.profile.id, "codex");
  assert.equal(importBody.profile.baseUrl, "http://127.0.0.1:3425");
  assert.equal(importBody.profile.model, "my-provider/deepseek/deepseek-v4.1-flash");
  assert.equal(importBody.profile.apiKey, undefined, "the response must not echo the stored key");
  assert.equal(importBody.config.mainAgentModel, "my-provider/deepseek/deepseek-v4.1-flash");
  assert.equal(importBody.config.modelProfiles?.[0]?.id, "codex");

  const missing = await companionFetch(server.url, server.token, "/api/model-accounts/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ platform: "glm" }),
  });
  assert.equal(missing.status, 409);
  const missingBody = await missing.json() as { error: string };
  assert.match(missingBody.error, /未检测到 GLM 账号/);
});
