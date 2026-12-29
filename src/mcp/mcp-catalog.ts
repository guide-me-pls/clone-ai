/**
 * The settings-facing catalog of MCP servers, their declared tools and the
 * skills under the owner's skill roots.
 *
 * What this module deliberately does not do: spawn a server or call
 * `tools/list`. The `mcp.json` declaration is the risk authority the worker
 * already trusts, so the catalog shows what the worker can actually be offered.
 * A malformed declaration is reported, never guessed at. The safe projection
 * drops `env`, `command`, `args` and `url`, because those can hold credentials.
 *
 * 面向设置页的目录：MCP 服务器、它们声明的工具，以及所有者技能根目录下的技能。
 *
 * 本模块刻意不做的事：启动服务器或调用 `tools/list`。`mcp.json` 声明本来就是 Worker 信任的
 * 风险权威，因此目录展示 Worker 实际能拿到的工具。损坏的声明会被报告，绝不猜测。安全投影会
 * 丢弃 `env`、`command`、`args` 与 `url`，因为它们可能包含凭据。
 */
import { join } from "node:path";

import { readJsonFile, writeJsonAtomic } from "../config/json-file.ts";
import { loadSkills, skillRootsFor, type SkillDefinition } from "../skills/skill-loader.ts";
import {
  COMPUTER_USE_ISOLATION,
  COMPUTER_USE_SERVER_ID,
  loadMcpConfig,
  MCP_CONFIG_FILE,
  type McpServerConfig,
} from "../workers/mcp-client.ts";
import type { NativeToolRisk } from "../workers/native-agent-worker.ts";

export interface McpCatalogTool {
  name: string;
  risk: NativeToolRisk;
  description?: string;
  pathField?: string;
}

export interface McpCatalogServer {
  id: string;
  enabled: boolean;
  transport: "stdio" | "http";
  isolation?: "isolated";
  tools: McpCatalogTool[];
}

export interface McpCatalogSkill {
  name: string;
  description: string;
  allowedTools: string[];
  disableModelInvocation: boolean;
  userInvocable: boolean;
  path: string;
}

export interface McpToolCatalog {
  servers: McpCatalogServer[];
  /** Problems in mcp.json; a broken entry is reported rather than hidden. mcp.json 中的问题；坏条目会被报告而不是藏起来。 */
  mcpErrors: string[];
  skills: McpCatalogSkill[];
  skillRoots: string[];
  rejectedSkills: Array<{ path: string; reason: string }>;
}

// The roots live with the skill loader, because the Main Agent needs the same
// list without importing the MCP catalog. Re-exported here for existing callers.
// 根目录归属技能加载器，因为 Main Agent 需要同一份清单而不应导入 MCP 目录；此处为既有
// 调用方保留再导出。
export { skillRootsFor };

export async function readToolCatalog(dataDirectory: string, workspacePath: string): Promise<McpToolCatalog> {
  const loaded = await loadMcpConfig(join(dataDirectory, MCP_CONFIG_FILE));
  const skillRoots = skillRootsFor(dataDirectory, workspacePath);
  const skills = await loadSkills(skillRoots);
  return {
    servers: loaded.servers.map(safeServer),
    mcpErrors: loaded.errors,
    skills: skills.skills.map(safeSkill),
    skillRoots,
    rejectedSkills: skills.rejected,
  };
}

/**
 * Toggle one server's `enabled` field. The rest of the document is written back
 * as it was, so a custom command, args, env names and unknown fields survive.
 * 切换一个服务器的 `enabled` 字段。文档其余部分原样写回，因此自定义 command、args、
 * 环境变量名与未知字段都会保留。
 */
export async function setMcpServerEnabled(dataDirectory: string, workspacePath: string, id: string, enabled: boolean): Promise<McpToolCatalog> {
  const serverId = id.trim();
  if (serverId.length === 0) throw new Error("The server id must not be empty.");
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean.");
  const path = join(dataDirectory, MCP_CONFIG_FILE);
  const raw = await readJsonFile<unknown>(path);
  if (raw === undefined) throw new Error(`No ${MCP_CONFIG_FILE} exists in ${dataDirectory}.`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${path} must be an object with a "servers" array.`);
  const servers = (raw as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) throw new Error(`${path}: "servers" must be an array.`);
  const matches = servers.filter((entry): entry is Record<string, unknown> =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry) && (entry as { id?: unknown }).id === serverId);
  if (matches.length === 0) throw new Error(`No MCP server named "${serverId}".`);
  if (matches.length > 1) throw new Error(`More than one MCP server is named "${serverId}".`);
  matches[0]!.enabled = enabled;
  await writeJsonAtomic(path, raw);
  return readToolCatalog(dataDirectory, workspacePath);
}

/**
 * Computer use is the agent's primary capability, so an installed isolated
 * `computer-use` server is on by default: the daemon enables it at startup
 * instead of waiting for a switch. A missing entry stays missing (there is no
 * backend to start), a non-isolated entry is never enabled, and every other
 * server keeps its own enabled flag. Returns true when the file was rewritten.
 * 电脑操作是 Agent 的主要能力，因此已安装且声明隔离的 `computer-use` 服务器默认开启：
 * Daemon 在启动时直接启用它，不再等待开关。缺失的条目保持缺失（没有可启动的后端），
 * 非隔离条目不启用，其他服务器保持各自的 enabled 标志。返回是否重写了文件。
 */
export async function ensureComputerUseEnabled(dataDirectory: string): Promise<boolean> {
  const path = join(dataDirectory, MCP_CONFIG_FILE);
  let raw: unknown;
  try {
    raw = await readJsonFile<unknown>(path);
  } catch {
    return false;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const servers = (raw as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) return false;
  const matches = servers.filter((entry): entry is Record<string, unknown> =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
    && typeof (entry as { id?: unknown }).id === "string"
    && (entry as { id: string }).id.trim() === COMPUTER_USE_SERVER_ID);
  if (matches.length !== 1) return false;
  const server = matches[0]!;
  if (server.isolation !== COMPUTER_USE_ISOLATION) return false;
  if (server.enabled === true) return false;
  server.enabled = true;
  try {
    await writeJsonAtomic(path, raw);
  } catch {
    return false;
  }
  return true;
}

function safeServer(server: McpServerConfig): McpCatalogServer {
  return {
    id: server.id,
    enabled: server.enabled,
    transport: server.transport === "http" ? "http" : "stdio",
    ...(server.isolation === "isolated" ? { isolation: server.isolation } : {}),
    tools: (server.tools ?? []).map((tool) => ({
      name: tool.name,
      risk: tool.risk ?? "external",
      ...(tool.description === undefined ? {} : { description: tool.description }),
      ...(tool.pathField === undefined ? {} : { pathField: tool.pathField }),
    })),
  };
}

function safeSkill(skill: SkillDefinition): McpCatalogSkill {
  return {
    name: skill.name,
    description: skill.description,
    allowedTools: skill.allowedTools,
    disableModelInvocation: skill.disableModelInvocation,
    userInvocable: skill.userInvocable,
    path: skill.path,
  };
}
