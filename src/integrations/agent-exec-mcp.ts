/**
 * The `agent-exec` MCP integration: an owner-allowlisted command runner for
 * the worker's test loop.
 *
 * The server lives in `src/mcp/agent-exec-server.ts`. This module owns the
 * parts the MCP client and the installer trust: the server entry, the per-tool
 * risk declarations, the command detection heuristics and an optional Seatbelt
 * profile the owner may choose.
 *
 * `agent-exec` MCP 集成：面向 Worker 测试回路的、所有者白名单式命令执行器。
 *
 * 服务器本体在 `src/mcp/agent-exec-server.ts`。本模块负责 MCP 客户端与安装器信任的部分：
 * 服务器条目、逐工具风险声明、命令检测启发式，以及所有者可选的 Seatbelt profile。
 */
import { access, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSeatbeltProfile, sbString } from "../authority/seatbelt.ts";
import type { ApprovedCheck } from "../core/contracts.ts";
import { loadAgentExecConfig, runTool, toolDefinitions, type AgentExecCommand } from "../mcp/agent-exec-server.ts";
import { loadMcpConfig, MCP_CONFIG_FILE, type McpServerConfig, type McpToolDeclaration } from "../workers/mcp-client.ts";
import type { NativeToolRisk } from "../workers/native-agent-worker.ts";

export const AGENT_EXEC_SERVER_ID = "agent-exec";
export const AGENT_EXEC_SERVER_FILE = "agent-exec-server.ts";
export const AGENT_EXEC_CONFIG_FILE = "agent-exec.json";
export const AGENT_EXEC_SANDBOX_FILE = "agent-exec.sandbox";
export const AGENT_EXEC_SERVER_SUBDIRECTORY = "mcp-servers";

/** Project scripts the installer will offer without asking. 安装器会直接提供的项目脚本。 */
export const SAFE_PACKAGE_SCRIPTS = ["test", "typecheck", "lint", "check", "gate", "build"] as const;

export function agentExecServerPath(cloneHome: string): string {
  return join(cloneHome, AGENT_EXEC_SERVER_SUBDIRECTORY, AGENT_EXEC_SERVER_FILE);
}

export function agentExecConfigPath(cloneHome: string): string {
  return join(cloneHome, AGENT_EXEC_CONFIG_FILE);
}

export function agentExecSandboxPath(cloneHome: string): string {
  return join(cloneHome, AGENT_EXEC_SANDBOX_FILE);
}

/** The source file in this checkout, so the installer can copy it. 本检出中的源文件，供安装器复制。 */
export function agentExecServerSource(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "mcp", AGENT_EXEC_SERVER_FILE);
}

/**
 * The risk for each tool. `run_command` is `write`: it is offered only to a
 * reversible-write step, and the server's allowlist plus the sandbox are its
 * boundary. No read-only step gets it.
 * 每个工具的风险。`run_command` 是 `write`：只提供给可逆写入步骤，边界是服务器白名单与沙箱。
 * 只读步骤拿不到它。
 */
const TOOL_RISK: Record<string, NativeToolRisk> = {
  list_commands: "read",
  run_command: "write",
  start_command: "write",
  poll_command: "read",
  stop_command: "write",
};

export function agentExecToolDeclarations(): McpToolDeclaration[] {
  return toolDefinitions().map((tool) => {
    const risk = TOOL_RISK[tool.name];
    if (risk === undefined) throw new Error(`No risk is declared for agent-exec tool ${tool.name}.`);
    return { name: tool.name, risk, description: tool.description };
  });
}

export function agentExecServer(options: {
  workspace: string;
  serverPath: string;
  configPath: string;
  nodePath?: string;
}): McpServerConfig {
  return {
    id: AGENT_EXEC_SERVER_ID,
    enabled: true,
    transport: "stdio",
    command: options.nodePath ?? process.execPath,
    args: ["--experimental-strip-types", options.serverPath, "--config", options.configPath],
    cwd: options.workspace,
    // The client's request timeout must outlast the server's 240 s default and
    // its 600 s per-command maximum, or a long test would be cut at the client
    // while the server keeps running. 客户端请求超时必须长于服务器 240 秒默认值与 600 秒
    // 单命令上限，否则长测试会在客户端被切断，而服务器仍在运行。
    timeoutMs: 660_000,
    tools: agentExecToolDeclarations(),
  };
}

type WorkspaceCommandCatalog =
  | { kind: "explicit"; config: NonNullable<ReturnType<typeof loadAgentExecConfig>["config"]> }
  | { kind: "detected"; commands: AgentExecCommand[] }
  | { kind: "other-workspace" }
  | { kind: "none" };

export async function resolveWorkspaceCommands(dataDirectory: string, workspace: string): Promise<WorkspaceCommandCatalog> {
  const canonical = realPath(workspace) ?? resolve(workspace);
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  const projectPath = join(dataDirectory, "workspaces", key, AGENT_EXEC_CONFIG_FILE);
  if (existsSync(projectPath)) {
    const { config } = loadAgentExecConfig(projectPath);
    if (config !== undefined && realPath(config.workspace) === canonical) return { kind: "explicit", config };
  }

  const { config } = loadAgentExecConfig(agentExecConfigPath(dataDirectory));
  if (config !== undefined && realPath(config.workspace) === canonical) return { kind: "explicit", config };

  if (statSync(canonical, { throwIfNoEntry: false })?.isDirectory()
    && canonical !== parse(canonical).root
    && canonical !== (realPath(homedir()) ?? resolve(homedir()))
    && [".git", "package.json", "pyproject.toml", "pytest.ini"].some((marker) => existsSync(join(canonical, marker)))) {
    const detected = await detectAgentExecCommands(canonical).catch(() => []);
    const commands = detected.filter((command) => SAFE_PACKAGE_SCRIPTS.some((name) => name === command.name));
    if (commands.length > 0) return { kind: "detected", commands };
  }
  return config === undefined ? { kind: "none" } : { kind: "other-workspace" };
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

export async function runApprovedCheck(dataDirectory: string, workspace: string, name: string, options: { output?: boolean; signal?: AbortSignal } = {}): Promise<ApprovedCheck> {
  const catalog = await loadMcpConfig(join(dataDirectory, MCP_CONFIG_FILE));
  const enabled = catalog.servers.find((server) => server.id === AGENT_EXEC_SERVER_ID && server.enabled);
  if (!enabled?.tools?.some((tool) => tool.name === "run_command" && tool.risk === "write")) {
    return { unavailable: "agent-exec must be installed and enabled for this workspace" };
  }
  const catalogForWorkspace = await resolveWorkspaceCommands(dataDirectory, workspace);
  if (catalogForWorkspace.kind === "other-workspace") return { unavailable: "the command catalog belongs to another workspace" };
  if (catalogForWorkspace.kind === "none") return { unavailable: "the command catalog is not configured for this workspace" };
  if (catalogForWorkspace.kind === "detected") {
    const command = catalogForWorkspace.commands.find((candidate) => candidate.name === name);
    if (command === undefined) return { unavailable: "the command name is absent from the owner catalog" };
    const { code, timedOut, output } = await runDetectedCommand(command, workspace, options.signal);
    return {
      passed: code === 0 && !timedOut,
      detail: timedOut ? "timed out" : code === null ? "terminated before a normal exit" : `exited ${code}`,
      ...(options.output ? { output: output.slice(-5_000) } : {}),
    };
  }
  const { config } = catalogForWorkspace;
  if (!config.commands.some((command) => command.name === name)) return { unavailable: "the command name is absent from the owner catalog" };
  const result = await runTool("run_command", { name }, { config, errors: [] }, undefined, options.signal);
  const execution = result.execution;
  if (execution === undefined || execution.status === "failed") return { unavailable: "the allowlisted command could not start" };
  const output = options.output ? { output: result.text.slice(-5_000) } : {};
  if (execution.status === "timed_out") return { passed: false, detail: "timed out", ...output };
  return { passed: execution.exitCode === 0, detail: execution.exitCode === null ? "terminated before a normal exit" : `exited ${execution.exitCode}`, ...output };
}

function runDetectedCommand(command: AgentExecCommand, workspace: string, signal?: AbortSignal): Promise<{ code: number | null; timedOut: boolean; output: string }> {
  return new Promise((resolveResult) => {
    if (signal?.aborted) {
      resolveResult({ code: null, timedOut: false, output: "" });
      return;
    }
    const [executable, ...args] = command.argv;
    if (executable === undefined) {
      resolveResult({ code: 127, timedOut: false, output: "" });
      return;
    }
    const proxy = "http://127.0.0.1:9";
    const noProxy = "127.0.0.1,localhost";
    const child = spawn(executable, args, {
      cwd: workspace,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ENV: "local",
        CI: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        CLONE_AI_TEST_SUBPROCESS: "1",
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        http_proxy: proxy,
        https_proxy: proxy,
        NO_PROXY: noProxy,
        no_proxy: noProxy,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let output = "";
    let timedOut = false;
    let finished = false;
    const collect = (text: string): void => { output = (output + text).slice(-12_000); };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);

    const kill = (): void => {
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // Fall back to killing the direct child. 进程组终止失败时尝试终止直接子进程。
        }
      }
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, command.timeoutMs ?? 240_000);
    const finish = (code: number | null): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      resolveResult({ code, timedOut, output });
    };
    child.once("close", finish);
    child.once("error", (error) => {
      collect(error.message);
      finish(127);
    });
    signal?.addEventListener("abort", kill, { once: true });
    if (signal?.aborted) kill();
  });
}

/**
 * The Seatbelt profile for one workspace. Writes go to the workspace, temp and
 * the package caches; network is off; protected locations are denied by the
 * kernel builder. The final rule denies writes to the workspace's `.git`, so a
 * test cannot commit, reset or rewrite the checkout it is being run against.
 * 一个工作区的 Seatbelt profile。写入落在工作区、临时目录与包缓存；网络关闭；受保护位置由
 * 内核构造器拒绝。最后一条规则拒绝写入工作区的 `.git`，因此测试不能提交、重置或改写正在被
 * 检查的检出。
 */
export function agentExecSandboxProfile(workspace: string, home = homedir()): string {
  // Seatbelt matches the path the kernel sees. On macOS the temp workspace is
  // under /var/folders, whose real path is /private/var/folders; a rule written
  // with the unresolved spelling can be bypassed by the builder's temp allow.
  // Seatbelt 匹配内核看到的路径。macOS 的临时工作区在 /var/folders 下，真实路径是
  // /private/var/folders；用未解析写法写下的规则会被构造器的临时目录允许绕过。
  const root = realpathSync(resolve(workspace));
  if (root === resolve(home) || root === "/") {
    throw new Error("Refusing a workspace that is the home directory or the filesystem root.");
  }
  const profile = buildSeatbeltProfile({
    grants: { readRoots: [root], writeRoots: [root], network: false, dropped: [] },
    home,
    extraWriteRoots: [join(home, ".npm"), join(home, ".cache")],
  });
  return `${profile}(deny file-write* (subpath ${sbString(join(root, ".git"))}))\n`;
}

/**
 * The commands the installer offers for a project. `package.json` scripts are
 * restricted to the safe names above; other ecosystems get one `test` command.
 * A project with none gets an empty list and the owner edits `agent-exec.json`.
 * 安装器为项目提供的命令。`package.json` 脚本只取上面的安全名称；其他生态各给一条
 * `test` 命令。都没有时返回空表，所有者自行编辑 `agent-exec.json`。
 */
export async function detectAgentExecCommands(workspace: string): Promise<AgentExecCommand[]> {
  const commands: AgentExecCommand[] = [];
  const manifest = await readJson(join(workspace, "package.json"));
  const scripts = manifest !== undefined && typeof manifest === "object" && !Array.isArray(manifest)
    ? (manifest as { scripts?: unknown }).scripts
    : undefined;
  if (typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)) {
    for (const name of SAFE_PACKAGE_SCRIPTS) {
      if (typeof (scripts as Record<string, unknown>)[name] === "string") {
        commands.push({ name, argv: ["npm", "run", name], description: `Run the package.json script "${name}".` });
      }
    }
  }
  if (commands.some((command) => command.name === "test")) return commands;
  const venvPosix = join(workspace, ".venv", "bin", "python");
  const venvWin = join(workspace, ".venv", "Scripts", "python.exe");
  const venvPath = process.platform === "win32" ? venvWin : venvPosix;
  const venvPython = existsSync(venvPath) ? venvPath : undefined;
  const pyCmd = venvPython ?? "python3";
  if (venvPython !== undefined
    || await exists(join(workspace, "pyproject.toml"))
    || await exists(join(workspace, "pytest.ini"))
    || await exists(join(workspace, "setup.cfg"))
    || await exists(join(workspace, "requirements.txt"))
    || await exists(join(workspace, "tests"))) {
    commands.push({ name: "test", argv: [pyCmd, "-m", "pytest"], description: "Run the Python test suite." });
  }
  if (commands.length > 0) return commands;
  if (await exists(join(workspace, "go.mod"))) {
    commands.push({ name: "test", argv: ["go", "test", "./..."], description: "Run the Go test suite." });
  } else if (await exists(join(workspace, "Cargo.toml"))) {
    commands.push({ name: "test", argv: ["cargo", "test"], description: "Run the Rust test suite." });
  } else if (await exists(join(workspace, "pom.xml"))) {
    commands.push({ name: "test", argv: ["mvn", "test"], description: "Run the Maven test suite." });
  } else if (await exists(join(workspace, "gradlew"))) {
    commands.push({ name: "test", argv: ["./gradlew", "test"], description: "Run the Gradle wrapper test suite." });
  } else if (await exists(join(workspace, "build.gradle")) || await exists(join(workspace, "build.gradle.kts"))) {
    commands.push({ name: "test", argv: ["gradle", "test"], description: "Run the Gradle test suite." });
  }
  return commands;
}

/** Keep the owner's commands; append detected ones whose names are new. 保留所有者命令；追加名字尚不存在的检测命令。 */
export function mergeAgentExecCommands(existing: readonly AgentExecCommand[], detected: readonly AgentExecCommand[]): AgentExecCommand[] {
  const byName = new Map(existing.map((command) => [command.name, command]));
  for (const command of detected) {
    if (!byName.has(command.name)) byName.set(command.name, command);
  }
  return [...byName.values()];
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return undefined;
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}
