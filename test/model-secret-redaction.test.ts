/**
 * Credentials never leave Clone AI for a model provider.
 * 凭据绝不能随请求离开 Clone AI 发给模型 Provider。
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { runAgentLoop, type AgentModel, type AgentModelRequest } from "../src/agent/loop.ts";
import { redactSecretsInText } from "../src/core/secret-redaction.ts";
import { completeWithNativeEndpoint } from "../src/memory/synthesized-recall.ts";

function fakeSecrets() {
  return {
    openai: "sk-proj-" + "a1b2c3d4e5f6g7h8",
    anthropic: "sk-ant-api03-" + "Z9y8X7w6V5u4T3s2R1q0",
    github: "ghp_" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8",
    pat: "github_pat_" + "a1b2c3d4e5f6g7h8i9j0",
    gitlab: "glpat-" + "a1b2c3d4e5f6g7h8",
    slack: "xoxb-" + "1234567890-abcdefghijklmnop",
    google: "AIza" + "A".repeat(35),
    aws: "AKIA" + "ABCDEFGHIJKLMNOP",
    jwt: "eyJ" + "a".repeat(12) + "." + "b".repeat(12) + "." + "c".repeat(12),
    bearer: "Bearer " + "abcdefghijklmnopqrstuvwx",
    privateKey: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    database: "postgres://user:" + "{{SECRET_d1ojf76m}}" + "@db.local/app",
    cookie: "Cookie: session=abc123def456",
    urlToken: "https://x.test/cb?access_token=" + "abcdef123456&state=ok",
  };
}

test("redactSecretsInText strips common credentials and keeps JSON structure", () => {
  const secrets = fakeSecrets();
  const raw = [
    `OPENAI_API_KEY=${secrets.openai}`,
    `anthropic=${secrets.anthropic}`,
    `GITHUB_TOKEN=${secrets.github}`,
    `github_pat=${secrets.pat}`,
    `gitlab ${secrets.gitlab}`,
    `slack ${secrets.slack}`,
    `google ${secrets.google}`,
    `aws ${secrets.aws}`,
    `jwt ${secrets.jwt}`,
    `Authorization: ${secrets.bearer}`,
    secrets.privateKey,
    secrets.database,
    secrets.cookie,
    secrets.urlToken,
    `password=swordfish`,
    `api_key=letmein`,
  ].join("\n");
  const redacted = redactSecretsInText(raw);
  for (const [name, secret] of Object.entries(secrets)) {
    assert.equal(redacted.includes(secret), false, `${name} must be removed`);
  }
  assert.equal(redacted.includes("letmein"), false, "unquoted lowercase API key assignments are removed");
  assert.equal(redacted.includes("swordfish"), false, "passwords are removed");
  assert.match(redacted, /\[REDACTED/);

  const json = redactSecretsInText(JSON.stringify({
    api_key: secrets.openai,
    authorization: secrets.bearer,
    nested: { token: "opaque-token-123", keep: "visible" },
    note: "keep",
  }));
  assert.deepEqual(JSON.parse(json), {
    api_key: "[REDACTED]",
    authorization: "[REDACTED]",
    nested: { token: "[REDACTED]", keep: "visible" },
    note: "keep",
  });
});

test("redactSecretsInText keeps ordinary code references readable", () => {
  const code = [
    "const token = getToken();",
    "const apiKey = process.env.OPENAI_API_KEY;",
    "const secret = config.secret;",
    "Authorization: Bearer <token>",
  ].join("\n");
  assert.equal(redactSecretsInText(code), code);
});

test("the shared agent loop never sends credentials in user messages or tool results", async () => {
  const secret = "sk-proj-" + "a1b2c3d4e5f6g7h8";
  const requests: AgentModelRequest[] = [];
  const model: AgentModel = {
    async complete(request) {
      requests.push(request);
      if (requests.length === 1) {
        return {
          content: "",
          toolCalls: [{ id: "call-read", name: "read_config", arguments: "{}" }],
          usage: { totalTokens: 2, modelCalls: 1 },
        };
      }
      return { content: "done", toolCalls: [], usage: { totalTokens: 2, modelCalls: 1 } };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: [{
      name: "read_config",
      description: "read config",
      run: async () => ({ content: `tool output: OPENAI_API_KEY=${secret}` }),
    }],
    messages: [{ role: "user", content: `please inspect ${secret}` }],
  });
  assert.equal(result.terminalReason, "completed");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const serialized = JSON.stringify(request.messages);
    assert.equal(serialized.includes(secret), false, "no model request may contain the credential");
    assert.match(serialized, /REDACTED/);
  }
  const second = JSON.stringify(requests[1]!.messages);
  assert.match(second, /call-read/, "tool call pairing stays intact");
  assert.match(second, /read_config/, "tool name stays intact");
});

test("the shared completion helper redacts title, memory and judge prompts", async (t: TestContext) => {
  const originalFetch = globalThis.fetch;
  const savedEnv = {
    base: process.env.CLONE_AI_NATIVE_BASE_URL,
    model: process.env.CLONE_AI_NATIVE_MODEL,
    key: process.env.CLONE_AI_NATIVE_API_KEY,
  };
  delete process.env.CLONE_AI_NATIVE_BASE_URL;
  delete process.env.CLONE_AI_NATIVE_MODEL;
  delete process.env.CLONE_AI_NATIVE_API_KEY;
  let captured = "";
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    captured = String(init?.body ?? "");
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [name, value] of [
      ["CLONE_AI_NATIVE_BASE_URL", savedEnv.base],
      ["CLONE_AI_NATIVE_MODEL", savedEnv.model],
      ["CLONE_AI_NATIVE_API_KEY", savedEnv.key],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const secret = "sk-ant-api03-" + "Z9y8X7w6V5u4T3s2R1q0";
  const reply = await completeWithNativeEndpoint(`summarize OPENAI_API_KEY=${secret} and ${fakeSecrets().database}`, {
    fallback: { model: "test-model", baseUrl: "http://127.0.0.1:9" },
  });
  assert.equal(reply, "ok");
  assert.ok(captured.length > 0, "the completion must call the configured endpoint");
  assert.equal(captured.includes(secret), false);
  assert.equal(captured.includes("{{SECRET_d1ojf76m}}"), false);
  assert.match(captured, /REDACTED/);
});
