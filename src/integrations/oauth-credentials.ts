/**
 * Official subscription OAuth credentials: read the official CLI credential
 * store, refresh an expired access token, and write the rotated token back to
 * the same file.
 *
 * 官方订阅 OAuth 凭据：读取官方 CLI 凭据库，刷新过期的 access token，并把轮换后的
 * token 写回同一文件。
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type ModelOAuthProvider = "codex" | "claude" | "gemini" | "kimi";

export interface OAuthCredential {
  provider: ModelOAuthProvider;
  accessToken: string;
  refreshToken?: string;
  /** ChatGPT account id carried by Codex OAuth tokens. Codex OAuth token 携带的 ChatGPT 账号 id。 */
  accountId?: string;
  /** Expiry in milliseconds since epoch, when the store or JWT exposes it. 过期时间（毫秒），当凭据库或 JWT 提供时。 */
  expiresAt?: number;
  source: string;
}

export interface OAuthCredentialOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const KIMI_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const REFRESH_MARGIN_MS = 60_000;

function homeDirectory(options: OAuthCredentialOptions): string {
  return options.home ?? options.env?.HOME ?? process.env.HOME ?? homedir();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function readJsonRecord(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return asRecord(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

async function writeJsonAtomic(path: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temp, path);
  try {
    await chmod(path, 0o600);
  } catch {
    // Windows cannot always chmod 0600; the file still lives in the owner's home. Windows 不一定能 chmod 0600；文件仍在所有者主目录中。
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const normalized = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return asRecord(JSON.parse(Buffer.from(padded, "base64").toString("utf8")));
  } catch {
    return undefined;
  }
}

function jwtExpiryMs(token: string): number | undefined {
  const payload = decodeJwtPayload(token);
  return typeof payload?.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : undefined;
}

function codexAccountIdFromToken(token: string): string {
  const payload = decodeJwtPayload(token);
  const auth = asRecord(payload?.["https://api.openai.com/auth"]);
  return asString(auth?.chatgpt_account_id);
}

function codexAuthPath(options: OAuthCredentialOptions): string {
  const home = homeDirectory(options);
  return join(asString(options.env?.CODEX_HOME) || join(home, ".codex"), "auth.json");
}

function claudeCredentialsPath(options: OAuthCredentialOptions): string {
  return join(homeDirectory(options), ".claude", ".credentials.json");
}

function geminiCredentialsPath(options: OAuthCredentialOptions): string {
  return join(homeDirectory(options), ".gemini", "oauth_creds.json");
}

function kimiCredentialCandidates(options: OAuthCredentialOptions): Array<{ path: string; source: string }> {
  const home = homeDirectory(options);
  const kimiHome = asString(options.env?.KIMI_CODE_HOME) || join(home, ".kimi-code");
  return [
    { path: join(kimiHome, "credentials", "kimi-code.json"), source: "~/.kimi-code/credentials/kimi-code.json" },
    { path: join(home, ".kimi", "credentials", "kimi-code.json"), source: "~/.kimi/credentials/kimi-code.json" },
  ];
}

async function readCodexCredential(options: OAuthCredentialOptions): Promise<OAuthCredential | undefined> {
  const auth = await readJsonRecord(codexAuthPath(options));
  const tokens = asRecord(auth?.tokens);
  const accessToken = asString(tokens?.access_token);
  if (accessToken.length === 0) return undefined;
  const refreshToken = asString(tokens?.refresh_token);
  const accountId = asString(tokens?.account_id) || codexAccountIdFromToken(accessToken);
  const expiresAt = jwtExpiryMs(accessToken);
  return {
    provider: "codex",
    accessToken,
    ...(refreshToken.length > 0 ? { refreshToken } : {}),
    ...(accountId.length > 0 ? { accountId } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: "~/.codex/auth.json",
  };
}

async function readClaudeCredential(options: OAuthCredentialOptions): Promise<OAuthCredential | undefined> {
  const credentials = await readJsonRecord(claudeCredentialsPath(options));
  const keychain = credentials === undefined ? await readClaudeKeychain() : undefined;
  const oauth = asRecord(credentials?.claudeAiOauth) ?? asRecord(keychain?.claudeAiOauth);
  const accessToken = asString(oauth?.accessToken);
  if (accessToken.length === 0) return undefined;
  const refreshToken = asString(oauth?.refreshToken);
  const expiresAt = typeof oauth?.expiresAt === "number" && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : undefined;
  return {
    provider: "claude",
    accessToken,
    ...(refreshToken.length > 0 ? { refreshToken } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: credentials === undefined ? "Claude Code Keychain" : "~/.claude/.credentials.json",
  };
}

/**
 * macOS Claude Code keeps its OAuth credential in the login keychain under
 * "Claude Code-credentials"; read it when the file store is absent.
 *
 * macOS 上的 Claude Code 把 OAuth 凭据放在登录钥匙串的 "Claude Code-credentials" 下；
 * 文件凭据库不存在时读取它。
 */
async function readClaudeKeychain(): Promise<Record<string, unknown> | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { execFile } = await import("node:child_process");
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: 3_000 }, (error, out) => {
        if (error) reject(error);
        else resolve(out);
      });
    });
    return asRecord(JSON.parse(stdout.trim()));
  } catch {
    return undefined;
  }
}

async function readGeminiCredential(options: OAuthCredentialOptions): Promise<OAuthCredential | undefined> {
  const credentials = await readJsonRecord(geminiCredentialsPath(options));
  const accessToken = asString(credentials?.access_token);
  if (accessToken.length === 0) return undefined;
  const refreshToken = asString(credentials?.refresh_token);
  const expiresAt = typeof credentials?.expiry_date === "number" && Number.isFinite(credentials.expiry_date)
    ? credentials.expiry_date
    : undefined;
  return {
    provider: "gemini",
    accessToken,
    ...(refreshToken.length > 0 ? { refreshToken } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: "~/.gemini/oauth_creds.json",
  };
}

async function readKimiCredential(options: OAuthCredentialOptions): Promise<OAuthCredential | undefined> {
  for (const candidate of kimiCredentialCandidates(options)) {
    const credentials = await readJsonRecord(candidate.path);
    const accessToken = asString(credentials?.access_token);
    if (accessToken.length === 0) continue;
    const refreshToken = asString(credentials?.refresh_token);
    const expiresAt = typeof credentials?.expires_at === "number" && Number.isFinite(credentials.expires_at)
      ? credentials.expires_at * 1000
      : undefined;
    return {
      provider: "kimi",
      accessToken,
      ...(refreshToken.length > 0 ? { refreshToken } : {}),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      source: candidate.source,
    };
  }
  return undefined;
}

/** Read the official CLI credential for one provider, without refreshing. 读取某提供方的官方 CLI 凭据，不刷新。 */
export async function readOAuthCredential(
  provider: ModelOAuthProvider,
  options: OAuthCredentialOptions = {},
): Promise<OAuthCredential | undefined> {
  switch (provider) {
    case "codex":
      return readCodexCredential(options);
    case "claude":
      return readClaudeCredential(options);
    case "gemini":
      return readGeminiCredential(options);
    case "kimi":
      return readKimiCredential(options);
  }
}

async function refreshCodexCredential(
  credential: OAuthCredential,
  options: OAuthCredentialOptions,
): Promise<OAuthCredential | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl("https://auth.openai.com/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: CODEX_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: credential.refreshToken,
      scope: "openid profile email",
    }),
  });
  if (!response.ok) return undefined;
  const body = asRecord(await response.json().catch(() => undefined));
  const accessToken = asString(body?.access_token);
  if (accessToken.length === 0) return undefined;
  const refreshToken = asString(body?.refresh_token) || credential.refreshToken;
  const accountId = credential.accountId || codexAccountIdFromToken(accessToken);
  const expiresAt = jwtExpiryMs(accessToken);
  const refreshed: OAuthCredential = {
    provider: "codex",
    accessToken,
    ...(refreshToken === undefined || refreshToken.length === 0 ? {} : { refreshToken }),
    ...(accountId.length === 0 ? {} : { accountId }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: credential.source,
  };
  const path = codexAuthPath(options);
  const existing = (await readJsonRecord(path)) ?? {};
  const tokens = asRecord(existing.tokens) ?? {};
  const idToken = asString(body?.id_token);
  await writeJsonAtomic(path, {
    ...existing,
    ...(asString(existing.auth_mode).length === 0 ? { auth_mode: "chatgpt" } : {}),
    tokens: {
      ...tokens,
      access_token: accessToken,
      ...(refreshToken === undefined || refreshToken.length === 0 ? {} : { refresh_token: refreshToken }),
      ...(idToken.length === 0 ? {} : { id_token: idToken }),
      ...(accountId.length === 0 ? {} : { account_id: accountId }),
    },
    last_refresh: new Date((options.now ?? Date.now)()).toISOString(),
  });
  return refreshed;
}

async function refreshClaudeCredential(
  credential: OAuthCredential,
  options: OAuthCredentialOptions,
): Promise<OAuthCredential | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl("https://platform.claude.com/v1/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-beta": "oauth-2025-04-20" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: credential.refreshToken,
      client_id: CLAUDE_CLIENT_ID,
    }),
  });
  if (!response.ok) return undefined;
  const body = asRecord(await response.json().catch(() => undefined));
  const accessToken = asString(body?.access_token);
  if (accessToken.length === 0) return undefined;
  const refreshToken = asString(body?.refresh_token) || credential.refreshToken;
  const expiresIn = typeof body?.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
  const expiresAt = expiresIn === undefined ? undefined : (options.now ?? Date.now)() + expiresIn * 1000;
  const refreshed: OAuthCredential = {
    provider: "claude",
    accessToken,
    ...(refreshToken === undefined || refreshToken.length === 0 ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: credential.source,
  };
  const path = claudeCredentialsPath(options);
  const existing = (await readJsonRecord(path)) ?? {};
  const oauth = asRecord(existing.claudeAiOauth) ?? {};
  await writeJsonAtomic(path, {
    ...existing,
    claudeAiOauth: {
      ...oauth,
      accessToken,
      ...(refreshToken === undefined || refreshToken.length === 0 ? {} : { refreshToken }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    },
  });
  return refreshed;
}

async function refreshGeminiCredential(
  credential: OAuthCredential,
  options: OAuthCredentialOptions,
): Promise<OAuthCredential | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const clientId = options.env?.CLONE_AI_GEMINI_CLIENT_ID ?? process.env.CLONE_AI_GEMINI_CLIENT_ID ?? "";
  const clientSecret = options.env?.CLONE_AI_GEMINI_CLIENT_SECRET ?? process.env.CLONE_AI_GEMINI_CLIENT_SECRET ?? "";
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: credential.refreshToken ?? "",
    grant_type: "refresh_token",
  });
  const response = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!response.ok) return undefined;
  const body = asRecord(await response.json().catch(() => undefined));
  const accessToken = asString(body?.access_token);
  if (accessToken.length === 0) return undefined;
  const expiresIn = typeof body?.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
  const expiresAt = expiresIn === undefined ? undefined : (options.now ?? Date.now)() + expiresIn * 1000;
  const refreshed: OAuthCredential = {
    provider: "gemini",
    accessToken,
    ...(credential.refreshToken === undefined ? {} : { refreshToken: credential.refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: credential.source,
  };
  const path = geminiCredentialsPath(options);
  const existing = (await readJsonRecord(path)) ?? {};
  await writeJsonAtomic(path, {
    ...existing,
    access_token: accessToken,
    ...(expiresAt === undefined ? {} : { expiry_date: expiresAt }),
  });
  return refreshed;
}

async function refreshKimiCredential(
  credential: OAuthCredential,
  options: OAuthCredentialOptions,
): Promise<OAuthCredential | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const form = new URLSearchParams({
    client_id: KIMI_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: credential.refreshToken ?? "",
  });
  const response = await fetchImpl("https://auth.kimi.com/api/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!response.ok) return undefined;
  const body = asRecord(await response.json().catch(() => undefined));
  const accessToken = asString(body?.access_token);
  if (accessToken.length === 0) return undefined;
  const refreshToken = asString(body?.refresh_token) || credential.refreshToken;
  const expiresIn = typeof body?.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
  const expiresAt = expiresIn === undefined ? undefined : (options.now ?? Date.now)() + expiresIn * 1000;
  const refreshed: OAuthCredential = {
    provider: "kimi",
    accessToken,
    ...(refreshToken === undefined || refreshToken.length === 0 ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    source: credential.source,
  };
  const path = kimiCredentialCandidates(options).find((candidate) => candidate.source === credential.source)?.path
    ?? kimiCredentialCandidates(options)[0]!.path;
  const existing = (await readJsonRecord(path)) ?? {};
  await writeJsonAtomic(path, {
    ...existing,
    access_token: accessToken,
    ...(refreshToken === undefined || refreshToken.length === 0 ? {} : { refresh_token: refreshToken }),
    ...(expiresAt === undefined ? {} : { expires_at: expiresAt / 1000 }),
  });
  return refreshed;
}

/**
 * Refresh one credential with the provider's OAuth token endpoint and persist
 * the rotated token back to the official CLI store. Returns undefined when the
 * refresh is refused (the caller keeps the previous token and reports the 401).
 *
 * 用提供方的 OAuth token 端点刷新凭据，并把轮换后的 token 写回官方 CLI 凭据库。
 * 刷新被拒绝时返回 undefined（调用方保留旧 token 并报告 401）。
 */
export async function refreshOAuthCredential(
  provider: ModelOAuthProvider,
  credential: OAuthCredential,
  options: OAuthCredentialOptions = {},
): Promise<OAuthCredential | undefined> {
  if (credential.refreshToken === undefined || credential.refreshToken.length === 0) return undefined;
  try {
    switch (provider) {
      case "codex":
        return await refreshCodexCredential(credential, options);
      case "claude":
        return await refreshClaudeCredential(credential, options);
      case "gemini":
        return await refreshGeminiCredential(credential, options);
      case "kimi":
        return await refreshKimiCredential(credential, options);
    }
  } catch {
    return undefined;
  }
}

/**
 * Read a credential and refresh it when it is within one minute of expiry.
 * When the refresh fails the previous credential is returned so the caller can
 * still attempt the request and surface the provider's 401.
 *
 * 读取凭据，并在距过期不足一分钟时刷新。刷新失败时返回旧凭据，让调用方仍可尝试请求并
 * 暴露提供方的 401。
 */
export async function freshOAuthCredential(
  provider: ModelOAuthProvider,
  options: OAuthCredentialOptions = {},
): Promise<OAuthCredential | undefined> {
  const credential = await readOAuthCredential(provider, options);
  if (credential === undefined) return undefined;
  const now = (options.now ?? Date.now)();
  if (credential.expiresAt === undefined || credential.expiresAt > now + REFRESH_MARGIN_MS) return credential;
  const refreshed = await refreshOAuthCredential(provider, credential, options);
  return refreshed ?? credential;
}

/** Force a refresh after a provider rejected the current token with 401. 在提供方以 401 拒绝当前 token 后强制刷新。 */
export async function forceRefreshOAuthCredential(
  provider: ModelOAuthProvider,
  options: OAuthCredentialOptions = {},
): Promise<OAuthCredential | undefined> {
  const credential = await readOAuthCredential(provider, options);
  if (credential === undefined) return undefined;
  return (await refreshOAuthCredential(provider, credential, options)) ?? credential;
}
