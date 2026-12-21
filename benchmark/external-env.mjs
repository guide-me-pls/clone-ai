// External CLIs must not inherit the parent agent's session/sandbox markers.
// A nested CODEX_THREAD_ID or CODEX_SANDBOX_* variable can make a fresh CLI
// believe it is a subagent of the benchmark run and change its tool loop.
// 外部 CLI 不能继承父 Agent 的会话/沙箱标记；嵌套的 CODEX_THREAD_ID 或
// CODEX_SANDBOX_* 会让新 CLI 以为自己属于基准运行之外的子 Agent，并改变工具循环。
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function externalEnv(extra = {}, source = process.env) {
  const env = { ...source, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CODEX_") && key !== "CODEX_HOME") delete env[key];
  }
  return env;
}

/**
 * Remove local home and temp paths from saved result tails before they are
 * committed. Agent replies can mention unrelated files found by Spotlight;
 * those names are not part of an evaluation record.
 * 在提交前从保存的结果尾部移除本地 home 与临时路径。Agent 回复可能提到 Spotlight 找到的
 * 无关文件，那些名称不属于评测记录。
 */
export function redactLocalPaths(value) {
  if (typeof value === "string") {
    return value
      .replace(/\/(?:Users|home)\/[\w.-]+\/[^\s"'`)\]}>;,.]+/g, "<local-path>")
      .replace(/[A-Za-z]:\\Users\\[^\s"'`)\]}>;,]+/g, "<local-path>")
      .replace(/(?:\/private)?\/(?:var\/folders|tmp)\/[^\s"'`)\]}>;,]+/g, "<local-path>");
  }
  if (Array.isArray(value)) return value.map(redactLocalPaths);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactLocalPaths(entry)]));
  }
  return value;
}

/**
 * Build a minimal CODEX_HOME with only the Magpie provider and model catalog.
 * User MCP servers, plugins, skills, memories and hooks stay out of a clean
 * benchmark measurement. 生成只含 Magpie provider 与模型目录的最小 CODEX_HOME，
 * 不把用户 MCP、插件、技能、记忆与 hooks 带进干净基准测量。
 */
export async function prepareCodexHome(options) {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-codex-home-"));
  const baseUrl = (options.baseUrl ?? process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  const sourceCatalog = options.catalog ?? process.env.CODEX_MODEL_CATALOG ?? join(homedir(), ".codex", "magpie-models.json");
  let catalogPath;
  if (existsSync(sourceCatalog)) {
    catalogPath = join(home, "magpie-models.json");
    await copyFile(sourceCatalog, catalogPath);
  }
  const lines = [
    'model_provider = "magpie"',
    `model = ${JSON.stringify(options.model)}`,
    `model_reasoning_effort = ${JSON.stringify(options.effort ?? "high")}`,
    'approval_policy = "never"',
    ...(catalogPath === undefined ? [] : [`model_catalog_json = ${JSON.stringify(catalogPath)}`]),
    "",
    "[model_providers.magpie]",
    'name = "magpie"',
    `base_url = ${JSON.stringify(endpoint)}`,
    'wire_api = "responses"',
    'experimental_bearer_token = "magpie"',
    "",
    "[model_providers.magpie.http_headers]",
    'x-openai-actor-authorization = "magpie"',
    "",
  ];
  await writeFile(join(home, "config.toml"), lines.join("\n"), { mode: 0o600 });
  await mkdir(home, { recursive: true });
  return {
    home,
    cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
  };
}
