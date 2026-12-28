/**
 * Official subscription OAuth credentials: reading the official CLI stores,
 * refreshing expired tokens and writing the rotated token back.
 *
 * 官方订阅 OAuth 凭据：读取官方 CLI 凭据库、刷新过期 token 并把轮换后的 token 写回。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  freshOAuthCredential,
  readOAuthCredential,
  refreshOAuthCredential,
} from "../src/integrations/oauth-credentials.ts";

async function tempHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "clone-oauth-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function writeFixture(home: string, relativePath: string, content: string): Promise<void> {
  const target = join(home, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("readOAuthCredential reads every official CLI credential store", async (t) => {
  const home = await tempHome(t);
  const codexJwt = fakeJwt({
    exp: 2_000_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-jwt" },
  });
  await writeFixture(home, ".codex/auth.json", JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: codexJwt, refresh_token: "codex-refresh" },
  }));
  await writeFixture(home, ".claude/.credentials.json", JSON.stringify({
    claudeAiOauth: { accessToken: "claude-access", refreshToken: "claude-refresh", expiresAt: 1_900_000_000_000 },
  }));
  await writeFixture(home, ".gemini/oauth_creds.json", JSON.stringify({
    access_token: "gemini-access",
    refresh_token: "gemini-refresh",
    expiry_date: 1_900_000_000_000,
  }));
  await writeFixture(home, ".kimi-code/credentials/kimi-code.json", JSON.stringify({
    access_token: "kimi-access",
    refresh_token: "kimi-refresh",
    expires_at: 1_900_000_000,
  }));

  const codex = await readOAuthCredential("codex", { home, env: {} });
  assert.equal(codex?.accessToken, codexJwt);
  assert.equal(codex?.refreshToken, "codex-refresh");
  assert.equal(codex?.accountId, "acct-jwt", "the account id is read from the JWT claim when auth.json omits it");
  assert.equal(codex?.expiresAt, 2_000_000_000_000);
  assert.equal(codex?.source, "~/.codex/auth.json");

  const claude = await readOAuthCredential("claude", { home, env: {} });
  assert.equal(claude?.accessToken, "claude-access");
  assert.equal(claude?.refreshToken, "claude-refresh");
  assert.equal(claude?.expiresAt, 1_900_000_000_000);

  const gemini = await readOAuthCredential("gemini", { home, env: {} });
  assert.equal(gemini?.accessToken, "gemini-access");
  assert.equal(gemini?.refreshToken, "gemini-refresh");
  assert.equal(gemini?.expiresAt, 1_900_000_000_000);

  const kimi = await readOAuthCredential("kimi", { home, env: {} });
  assert.equal(kimi?.accessToken, "kimi-access");
  assert.equal(kimi?.refreshToken, "kimi-refresh");
  assert.equal(kimi?.expiresAt, 1_900_000_000_000);
  assert.equal(kimi?.source, "~/.kimi-code/credentials/kimi-code.json");
});

test("missing credential stores return undefined instead of throwing", async (t) => {
  const home = await tempHome(t);
  for (const provider of ["codex", "claude", "gemini", "kimi"] as const) {
    assert.equal(await readOAuthCredential(provider, { home, env: {} }), undefined);
    assert.equal(await freshOAuthCredential(provider, { home, env: {} }), undefined);
  }
});

test("an expired Codex token refreshes through auth.openai.com and is written back", async (t) => {
  const home = await tempHome(t);
  const expired = fakeJwt({ exp: 1, "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
  const renewed = fakeJwt({ exp: 2_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
  await writeFixture(home, ".codex/auth.json", JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: expired, refresh_token: "codex-refresh-1", account_id: "acct-1" },
  }));
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(input), body });
    return jsonResponse({ access_token: renewed, refresh_token: "codex-refresh-2" });
  }) as typeof fetch;
  const credential = await freshOAuthCredential("codex", { home, env: {}, fetchImpl, now: () => 1_000 });
  assert.equal(credential?.accessToken, renewed);
  assert.equal(credential?.refreshToken, "codex-refresh-2");
  assert.equal(credential?.accountId, "acct-1");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://auth.openai.com/oauth/token");
  assert.equal(requests[0]?.body.client_id, "app_EMoamEEZ73f0CkXaXp7hrann");
  assert.equal(requests[0]?.body.grant_type, "refresh_token");
  assert.equal(requests[0]?.body.refresh_token, "codex-refresh-1");
  const stored = JSON.parse(await readFile(join(home, ".codex", "auth.json"), "utf8")) as {
    tokens: { access_token: string; refresh_token: string; account_id: string };
  };
  assert.equal(stored.tokens.access_token, renewed);
  assert.equal(stored.tokens.refresh_token, "codex-refresh-2");
  assert.equal(stored.tokens.account_id, "acct-1");
});

test("an expired Claude token refreshes through the Claude OAuth endpoint and is written back", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".claude/.credentials.json", JSON.stringify({
    claudeAiOauth: { accessToken: "claude-old", refreshToken: "claude-refresh-1", expiresAt: 1_000 },
  }));
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return jsonResponse({ access_token: "claude-new", refresh_token: "claude-refresh-2", expires_in: 3600 });
  }) as typeof fetch;
  const credential = await freshOAuthCredential("claude", { home, env: {}, fetchImpl, now: () => 1_000 });
  assert.equal(credential?.accessToken, "claude-new");
  assert.equal(credential?.refreshToken, "claude-refresh-2");
  assert.equal(credential?.expiresAt, 1_000 + 3_600_000);
  assert.equal(requests[0]?.url, "https://platform.claude.com/v1/oauth/token");
  assert.equal(requests[0]?.headers.get("anthropic-beta"), "oauth-2025-04-20");
  assert.equal(requests[0]?.body.client_id, "9d1c250a-e61b-44d9-88ed-5944d1962f5e");
  assert.equal(requests[0]?.body.grant_type, "refresh_token");
  const stored = JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8")) as {
    claudeAiOauth: { accessToken: string; refreshToken: string; expiresAt: number };
  };
  assert.equal(stored.claudeAiOauth.accessToken, "claude-new");
  assert.equal(stored.claudeAiOauth.refreshToken, "claude-refresh-2");
  assert.equal(stored.claudeAiOauth.expiresAt, 1_000 + 3_600_000);
});

test("an expired Gemini token refreshes through oauth2.googleapis.com and is written back", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".gemini/oauth_creds.json", JSON.stringify({
    access_token: "gemini-old",
    refresh_token: "gemini-refresh-1",
    expiry_date: 1_000,
  }));
  const requests: Array<{ url: string; form: URLSearchParams }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), form: new URLSearchParams(String(init?.body ?? "")) });
    return jsonResponse({ access_token: "gemini-new", expires_in: 3600 });
  }) as typeof fetch;
  const credential = await freshOAuthCredential("gemini", {
    home,
    env: {
      CLONE_AI_GEMINI_CLIENT_ID: "test-client.apps.googleusercontent.com",
      CLONE_AI_GEMINI_CLIENT_SECRET: "test-secret",
    },
    fetchImpl,
    now: () => 1_000,
  });
  assert.equal(credential?.accessToken, "gemini-new");
  assert.equal(credential?.refreshToken, "gemini-refresh-1");
  assert.equal(credential?.expiresAt, 1_000 + 3_600_000);
  assert.equal(requests[0]?.url, "https://oauth2.googleapis.com/token");
  assert.equal(requests[0]?.form.get("grant_type"), "refresh_token");
  assert.equal(requests[0]?.form.get("refresh_token"), "gemini-refresh-1");
  assert.match(requests[0]?.form.get("client_id") ?? "", /\.apps\.googleusercontent\.com$/);
  assert.ok((requests[0]?.form.get("client_secret") ?? "").length > 0);
  const stored = JSON.parse(await readFile(join(home, ".gemini", "oauth_creds.json"), "utf8")) as {
    access_token: string;
    refresh_token: string;
    expiry_date: number;
  };
  assert.equal(stored.access_token, "gemini-new");
  assert.equal(stored.refresh_token, "gemini-refresh-1");
  assert.equal(stored.expiry_date, 1_000 + 3_600_000);
});

test("an expired Kimi token refreshes through auth.kimi.com and is written back", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".kimi-code/credentials/kimi-code.json", JSON.stringify({
    access_token: "kimi-old",
    refresh_token: "kimi-refresh-1",
    expires_at: 1,
  }));
  const requests: Array<{ url: string; form: URLSearchParams }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), form: new URLSearchParams(String(init?.body ?? "")) });
    return jsonResponse({ access_token: "kimi-new", refresh_token: "kimi-refresh-2", expires_in: 900 });
  }) as typeof fetch;
  const credential = await freshOAuthCredential("kimi", { home, env: {}, fetchImpl, now: () => 1_000 });
  assert.equal(credential?.accessToken, "kimi-new");
  assert.equal(credential?.refreshToken, "kimi-refresh-2");
  assert.equal(credential?.expiresAt, 1_000 + 900_000);
  assert.equal(requests[0]?.url, "https://auth.kimi.com/api/oauth/token");
  assert.equal(requests[0]?.form.get("client_id"), "17e5f671-d194-4dfb-9706-5516cb48c098");
  assert.equal(requests[0]?.form.get("grant_type"), "refresh_token");
  const stored = JSON.parse(await readFile(join(home, ".kimi-code", "credentials", "kimi-code.json"), "utf8")) as {
    access_token: string;
    refresh_token: string;
    expires_at: number;
  };
  assert.equal(stored.access_token, "kimi-new");
  assert.equal(stored.refresh_token, "kimi-refresh-2");
  assert.equal(stored.expires_at, (1_000 + 900_000) / 1000);
});

test("a refused refresh keeps the previous credential instead of throwing", async (t) => {
  const home = await tempHome(t);
  await writeFixture(home, ".claude/.credentials.json", JSON.stringify({
    claudeAiOauth: { accessToken: "claude-old", refreshToken: "claude-refresh-1", expiresAt: 1_000 },
  }));
  const fetchImpl = (async () => jsonResponse({ error: "invalid_grant" }, 400)) as typeof fetch;
  const credential = await freshOAuthCredential("claude", { home, env: {}, fetchImpl, now: () => 1_000 });
  assert.equal(credential?.accessToken, "claude-old");
  const refreshed = await refreshOAuthCredential("claude", credential!, { home, env: {}, fetchImpl, now: () => 1_000 });
  assert.equal(refreshed, undefined);
});
