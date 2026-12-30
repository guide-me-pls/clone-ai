/**
 * Wires the native worker to a provider from configuration, or declines.
 *
 * Configuration is explicit: without CLONE_AI_NATIVE_MODEL the factory returns
 * undefined, and no provider is guessed. The native worker is the only
 * executor; capability boundaries are enforced per call.
 *
 * 依据配置接入原生 Worker 的 Provider，或明确拒绝。
 *
 * 配置是显式的：没有 CLONE_AI_NATIVE_MODEL 时工厂返回 undefined，不猜任何 Provider。
 * 原生 Worker 是唯一执行者；能力边界在每次调用时执行。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { containsPath, realTarget } from "../authority/path-contains.ts";
import { isForbiddenPath } from "../authority/scope.ts";
import { normalizeModelProfiles, type ModelProfile } from "../config/clone-config.ts";
import { writeTrackedFile } from "../core/file-history.ts";
import { MAX_DOCUMENT_CHARACTERS } from "../main-agent/attachments.ts";
import { binaryDocumentMime, detectBinaryDocumentMime, extractBinaryDocuments } from "../main-agent/document-extract.ts";
import { runTool as runAgentTool } from "../mcp/agent-tools-server.ts";
import { FallbackAgentModel, resolveWorkerEndpoints } from "./model-routing.ts";
import { NativeAgentWorker, type NativeToolSpec } from "./native-agent-worker.ts";
import { OpenAiCompatibleClient } from "./openai-compatible-client.ts";
import { createSubscriptionModel } from "./subscription-model.ts";
import { ambientWorkerEffortResolver } from "../autonomy/worker-effort.ts";
import { enabledServers, loadMcpConfigSync, McpClient, mcpToolSpecs, MCP_CONFIG_FILE } from "./mcp-client.ts";
import { viewImageTool } from "./view-image-tool.ts";

// Kill the whole detached process group so test grandchildren cannot outlive a timeout.
// 杀死整个独立进程组，防止测试孙进程在超时后继续存活。
function killTestProcessTree(child: ChildProcess): void {
  try {
    if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* Process already exited; 进程已退出。 */ }
  }
}

/**
 * Watch the owner of a detached test process group so the group dies even when
 * the owner disappears without running its timeout or abort cleanup (SIGKILL,
 * crash, a killed runner). POSIX has no parent-death signal, so a tiny detached
 * watchdog polls both pids and exits on its own once either one is gone.
 * 看护独立测试进程组的拥有者：即使拥有者未经超时或 abort 清理就消失（SIGKILL、崩溃、
 * 运行器被杀），进程组也会被杀死。POSIX 没有父进程死亡信号，因此用一个极小的独立
 * 看门狗进程轮询两个 pid，任意一方消失后便自行退出。
 */
function spawnTestGroupWatchdog(child: ChildProcess): ChildProcess | undefined {
  if (process.platform === "win32" || child.pid === undefined) return undefined;
  const groupId = child.pid;
  const script = [
    `const ownerPid = ${process.pid};`,
    `const groupId = ${groupId};`,
    "const alive = (pid, wholeGroup) => { try { process.kill(wholeGroup ? -pid : pid, 0); return true; } catch { return false; } };",
    "setInterval(() => {",
    "  if (!alive(ownerPid, false)) {",
    "    try { process.kill(-groupId, 'SIGKILL'); } catch {}",
    "    process.exit(0);",
    "  }",
    "  if (!alive(groupId, true)) process.exit(0);",
    "}, 250);",
  ].join("\n");
  try {
    const watchdog = spawn(process.execPath, ["-e", script], {
      env: { PATH: process.env.PATH ?? "" },
      detached: true,
      stdio: "ignore",
    });
    watchdog.on("error", () => { /* Best effort; 尽力而为。 */ });
    // Detached and unref'd so the owner's event loop can exit normally.
    // 独立且 unref，让拥有者的事件循环可以正常退出。
    watchdog.unref();
    return watchdog;
  } catch {
    return undefined;
  }
}

// Stop the watchdog on a normal finish so no helper process is left behind.
// 正常结束时停止看门狗，避免留下辅助进程。
function stopTestGroupWatchdog(watchdog: ChildProcess | undefined): void {
  if (watchdog?.pid === undefined) return;
  try { process.kill(watchdog.pid, "SIGKILL"); } catch { /* Watchdog already exited; 看门狗已退出。 */ }
}

/**
 * Minimal environment for a test subprocess: no ambient credentials, a marker so
 * the tests can tell they run under this runner, and a dead proxy unless the
 * owner explicitly allows network access.
 * 测试子进程的最小环境变量：不带环境里的凭据、带上标记，并且除非所有者显式允许网络访问，
 * 否则使用一个不可用的代理。
 */
function testSubprocessEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ...extra,
    PYTHONDONTWRITEBYTECODE: "1",
    CLONE_AI_TEST_SUBPROCESS: "1",
    ...(process.env.CLONE_AI_TEST_ALLOW_NETWORK === "1" ? {} : {
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      http_proxy: "http://127.0.0.1:9",
      https_proxy: "http://127.0.0.1:9",
      NO_PROXY: process.env.NO_PROXY ? `127.0.0.1,localhost,${process.env.NO_PROXY}` : "127.0.0.1,localhost",
      no_proxy: process.env.no_proxy ? `127.0.0.1,localhost,${process.env.no_proxy}` : "127.0.0.1,localhost",
    }),
  };
}

export interface NativeWorkerEnvironment {
  /** Model id as the endpoint names it. 端点使用的模型 id。 */
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  /**
   * Model rounds one step may spend calling tools, when the owner sets it.
   * A repair needs enough rounds to read the failing code and then write a
   * patch; the client's built-in default is deliberately small.
   * 设置了该值时，一个步骤可花费的模型轮次。修复需要足够的轮次先读失败代码再写补丁；
   * 客户端内置默认值刻意很小。
   */
  maxRounds?: number;
  /** Cap one completion's tokens, when the owner sets it. 设置了该值时，限制单次补全的 token。 */
  maxTokens?: number;
  /** Reasoning effort the worker asks the model for, when the owner sets it. 设置了该值时，Worker 请求的推理强度。 */
  reasoningEffort?: string;
  workspace: string;
}

export function readNativeWorkerEnvironment(environment: NodeJS.ProcessEnv = process.env, workspace = process.cwd()): NativeWorkerEnvironment {
  const rounds = environment.CLONE_AI_NATIVE_MAX_ROUNDS?.trim();
  const maxRounds = rounds === undefined || rounds.length === 0 ? undefined : Number(rounds);
  const reasoning = environment.CLONE_AI_NATIVE_REASONING_EFFORT?.trim().toLowerCase();
  const tokens = environment.CLONE_AI_NATIVE_MAX_TOKENS?.trim();
  const maxTokens = tokens === undefined || tokens.length === 0 ? undefined : Number(tokens);
  return {
    workspace,
    ...(environment.CLONE_AI_NATIVE_MODEL?.trim() ? { model: environment.CLONE_AI_NATIVE_MODEL.trim() } : {}),
    ...(environment.CLONE_AI_NATIVE_BASE_URL?.trim() ? { baseUrl: environment.CLONE_AI_NATIVE_BASE_URL.trim() } : {}),
    ...(environment.CLONE_AI_NATIVE_API_KEY?.trim() ? { apiKey: environment.CLONE_AI_NATIVE_API_KEY.trim() } : {}),
    // A malformed value is ignored rather than turned into NaN, which would
    // make the loop run zero rounds and look like a model that said nothing.
    // 非法值直接忽略而不是变成 NaN：那会让循环跑零轮，看起来像模型什么都没说。
    ...(maxRounds !== undefined && Number.isInteger(maxRounds) && maxRounds > 0 ? { maxRounds } : {}),
    ...(maxTokens !== undefined && Number.isInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
    ...(reasoning !== undefined && reasoning.length > 0 ? { reasoningEffort: reasoning } : {}),
  };
}

/**
 * Filesystem tools with their scope risk, resolved against the step's
 * workspace. All path checks happen in NativeAgentWorker; these functions
 * assume the path was already allowed. Reads may reach anywhere on the
 * computer; writes are gated to the write roots granted to the step.
 * 以步骤工作区为基准解析、带 Scope 风险等级的文件工具。路径检查全部在 NativeAgentWorker
 * 中完成；这些函数假定路径已被允许。读取可以到达本机任何位置；写入被限制在步骤获得的
 * 写入根内。
 */
export type WriteFileMode = "overwrite" | "refuse-existing";

/**
 * Reject syntactically invalid Python source before it reaches disk.
 * A single broken `write_file` left in tests/ (e.g. `import A if False else B`)
 * breaks every full-suite pytest run even after the real code is fixed.
 * 在写入磁盘前拒绝语法错误的 Python 代码。只要一个写坏的 `write_file` 留在 tests/ 里
 * （例如 `import A if False else B`），即使业务代码修对了，全量 pytest 也会收集失败。
 */
async function pythonSyntaxIssue(filePath: string, content: string): Promise<string | undefined> {
  if (!filePath.endsWith(".py")) return undefined;
  const venvPython = process.platform === "win32"
    ? join(process.cwd(), ".venv", "Scripts", "python.exe")
    : "python3";
  return await new Promise((resolvePromise) => {
    const child = spawn(venvPython, ["-c", "import ast,sys; ast.parse(sys.stdin.read())"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", () => resolvePromise(undefined));
    child.on("close", (code) => {
      if (code === 0) return resolvePromise(undefined);
      const summary = stderr.split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 300);
      resolvePromise(`Error: Python syntax error in ${filePath}: ${summary}. Nothing was written; fix the code syntax and call again.`);
    });
    child.stdin.end(content, "utf8");
  });
}

/**
 * Whether `write_file` may replace an existing file.
 *
 * The repair lane wants `refuse-existing`: a whole-file rewrite turned a
 * one-line fix into an 8 KB fragment, and a repair only ever needs an excerpt
 * change. Ordinary tasks want `overwrite`, because regenerating a report or
 * rewriting a config is normal work and a create-only tool cannot do it.
 * The mode is a per-worker setting, not a global one, so the safety net does
 * not become a capability regression.
 * `write_file` 是否可以替换已有文件。
 *
 * 修复通道需要 `refuse-existing`：整文件重写曾把一行修复变成 8 KB 片段，而修复只需要片段级修改。
 * 普通任务需要 `overwrite`：重新生成报告或改写配置是正常操作，只允许新建的工具做不到。
 * 模式是每个 Worker 的设置而非全局设置，因此安全网不会变成能力倒退。
 */
/**
 * Run `node --test` inside the workspace with no shell, a minimal environment
 * and a hard timeout. Only the runner's own arguments are passed; the caller
 * has already checked that every path stays inside the workspace.
 * 在工作区内运行 `node --test`：不经 shell、最小环境变量、硬超时。只传递运行器自己的参数；
 * 调用方已核对每个路径都在工作区内。
 */
function runNodeTests(
  workspace: string,
  targets: readonly string[],
  requested: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  limit: number,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--test", ...targets], {
      cwd: workspace,
      env: testSubprocessEnv({ NODE_ENV: "test" }),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const watchdog = spawnTestGroupWatchdog(child);
    let output = "";
    const collect = (chunk: Buffer): void => { output = (output + chunk.toString("utf8")).slice(-limit); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => killTestProcessTree(child), timeoutMs);
    const onAbort = (): void => { killTestProcessTree(child); };
    signal?.addEventListener("abort", onAbort, { once: true });
    let settled = false;
    const finish = (exitCode: number, note?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopTestGroupWatchdog(watchdog);
      signal?.removeEventListener("abort", onAbort);
      const label = requested.length > 0 ? requested.join(" ") : "(discovered)";
      resolvePromise({ exitCode, output: `node --test ${label}\nexit ${exitCode}${note === undefined ? "" : ` (${note})`}\n${output}` });
    };
    child.on("error", (error) => finish(1, error.message));
    child.on("close", (code) => finish(code ?? 1));
  });
}

/**
 * Whether the workspace's tests should run under pytest.
 *
 * The runner was Node-only because the coding benchmark's fixtures were Node
 * projects. A real Python repository is just as common: `doc_translate` and
 * `knowledge_base` are FastAPI services whose own pytest suite runs with the
 * system `python3 -m pytest`. A `.py` path, or a directory target or default
 * discovery in a workspace with a Python project marker and no `package.json`,
 * selects pytest; explicit non-Python files keep the Node runner unchanged.
 *
 * 工作区的测试是否应该用 pytest 运行。
 *
 * 该运行器此前只支持 Node，因为 coding benchmark 的夹具是 Node 项目。真实的 Python 仓库
 * 同样常见：`doc_translate` 与 `knowledge_base` 是 FastAPI 服务，其自带的 pytest 套件用
 * 系统 `python3 -m pytest` 即可运行。`.py` 路径，或带 Python 项目标记且没有 `package.json`
 * 的工作区中的目录目标与默认发现选择 pytest；显式非 Python 文件仍保持 Node 运行器不变。
 */
function isPythonTestWorkspace(root: string, targets: readonly string[]): boolean {
  if (targets.some((target) => target.endsWith(".py"))) return true;
  const directories = targets.filter((target) => {
    try {
      return statSync(target).isDirectory();
    } catch {
      return false;
    }
  });
  if (targets.length > 0 && (directories.length === 0 || directories.length !== targets.length)) return false;
  if (existsSync(join(root, "package.json"))) return false;
  return existsSync(join(root, "pyproject.toml"))
    || existsSync(join(root, "pytest.ini"))
    || existsSync(join(root, "setup.cfg"))
    || existsSync(join(root, "tests"));
}

/**
 * Resolve one test target to the path the OS will actually open.
 *
 * The runner must not accept a workspace-looking path whose symlink points
 * outside, or a dangling symlink that could become an escape later. Existing
 * targets use realpath; a not-yet-created target resolves through its nearest
 * existing ancestor, while any symlink already present along the path must be
 * resolvable.
 * 把一个测试目标解析成操作系统实际会打开的路径。
 *
 * 运行器不能接受“名字在工作区内、符号链接指向外部”的路径，也不能接受未来可能逃逸的悬空链接。
 * 已存在的目标走 realpath；尚不存在的目标按最近已存在的祖先解析，同时路径上已有的符号链接必须可解析。
 */
function resolveTestTarget(root: string, filePart: string): string | undefined {
  const absolute = resolve(root, filePart);
  const resolved = realTarget(absolute);
  if (!containsPath(root, resolved)) return undefined;
  let current = absolute;
  while (current !== root) {
    try {
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (entry !== undefined) {
        if (entry.isSymbolicLink()) realpathSync(current);
        break;
      }
    } catch {
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return resolved;
}

function isProtectedTestTarget(root: string, target: string): boolean {
  if (isForbiddenPath(target)) return true;
  const segments = relative(root, target).split(/[\\/]+/).filter(Boolean);
  return segments.includes(".git") || segments.includes(".rsi");
}

function runPytest(
  workspace: string,
  targets: readonly string[],
  requested: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  limit: number,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolvePromise) => {
    // Prefer the project's virtualenv interpreter when it exists, because a global
    // `python3` usually lacks the project's test dependencies.
    // 当项目虚拟环境解释器存在时优先使用它，因为全局 `python3` 通常缺少项目的测试依赖。
    const venvPython = process.platform === "win32"
      ? join(workspace, ".venv", "Scripts", "python.exe")
      : join(workspace, ".venv", "bin", "python");
    const pythonBin = existsSync(venvPython) ? venvPython : "python3";
    // `-p no:warnings` keeps the 8,000-character tail on the failure summary:
    // a long warnings block used to push `short test summary info` out of view.
    // `-p no:warnings` 让 8,000 字符的尾部保留失败摘要：冗长的警告摘要曾把
    // `short test summary info` 挤出可见范围。
    const child = spawn(pythonBin, ["-m", "pytest", "-q", "--tb=short", "-p", "no:cacheprovider", "-p", "no:warnings", ...targets], {
      cwd: workspace,
      env: testSubprocessEnv({
        // The repositories' test fixtures select their config through ENV; the
        // grader uses "local" and the same default keeps a worker closer to it.
        // 这些仓库的测试夹具通过 ENV 选择配置；判分器使用 "local"，同样的默认值让 worker 更接近它。
        ENV: process.env.ENV ?? "local",
      }),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const watchdog = spawnTestGroupWatchdog(child);
    let output = "";
    const collect = (chunk: Buffer): void => { output = (output + chunk.toString("utf8")).slice(-limit); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => killTestProcessTree(child), timeoutMs);
    const onAbort = (): void => { killTestProcessTree(child); };
    signal?.addEventListener("abort", onAbort, { once: true });
    let settled = false;
    const finish = (exitCode: number, note?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopTestGroupWatchdog(watchdog);
      signal?.removeEventListener("abort", onAbort);
      const label = requested.length > 0 ? requested.join(" ") : "(discovered)";
      resolvePromise({ exitCode, output: `python3 -m pytest ${label}\nexit ${exitCode}${note === undefined ? "" : ` (${note})`}\n${output}` });
    };
    child.on("error", (error) => finish(1, error.message));
    child.on("close", (code) => finish(code ?? 1));
  });
}

export function fileTools(options: { writeFileMode?: WriteFileMode } = {}): NativeToolSpec[] {
  const writeFileMode = options.writeFileMode ?? "overwrite";
  // Resolve, not join. The gate (`decideTool`) already resolves a path against
  // the workspace and the granted read roots; `join` kept the workspace prefix
  // on an absolute path, so a plan that named `/ws/README.md` was checked as
  // allowed and then read `/ws/ws/README.md`. A relative path is unchanged; an
  // absolute path inside the workspace (or a granted root) now reaches the file
  // the gate approved.
  // 用 resolve 而不是 join。闸门（`decideTool`）本来就按工作区与已授权的读取根解析路径；
  // `join` 会把工作区前缀加到绝对路径上，于是计划里的 `/ws/README.md` 被判定为允许，实际
  // 读的却是 `/ws/ws/README.md`。相对路径不变；工作区内（或授权根内）的绝对路径现在能读到
  // 闸门批准的那个文件。
  const resolveInWorkspace = (workspace: string, path: string): string => resolve(workspace, path);
  return [
    viewImageTool(),
    {
      name: "search_text",
      description:
        "Search files under a directory and return matching lines as `path:line: text`. "
        + "Use this to locate symbols and edit anchors instead of reading an entire large file.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal text, or a regular expression when regex is true." },
          path: { type: "string", description: "Directory or file to search. Defaults to the workspace." },
          glob: { type: "string", description: "Only search files whose base name or relative path matches this glob." },
          regex: { type: "boolean", description: "Treat query as a regular expression. Defaults to false." },
          caseSensitive: { type: "boolean", description: "Match case-sensitively. Defaults to false." },
          maxResults: { type: "number", description: "Maximum matching lines to return. Defaults to 50." },
          context: { type: "integer", minimum: 0, maximum: 8, description: "Lines before and after each match. Defaults to zero." },
        },
        required: ["query"],
      },
      risk: "read",
      pathOf: (input) => String(input.path ?? "."),
      run: async (call, { workspace }) => {
        const result = await runAgentTool("search_text", call.input, { cwd: workspace });
        return { output: result.text, ...(result.isError === true ? { isError: true } : {}) };
      },
    },
    {
      name: "find_files",
      description:
        "Find files under a directory by glob and return their relative paths. "
        + "Use this before opening files when the path is not known.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob to match; ** crosses directories." },
          path: { type: "string", description: "Directory to search. Defaults to the workspace." },
          maxResults: { type: "number", description: "Maximum paths to return. Defaults to 200." },
        },
        required: ["pattern"],
      },
      risk: "read",
      pathOf: (input) => String(input.path ?? "."),
      run: async (call, { workspace }) => {
        const result = await runAgentTool("find_files", call.input, { cwd: workspace });
        return { output: result.text, ...(result.isError === true ? { isError: true } : {}) };
      },
    },
    {
      name: "read_file",
      description:
        "Read a UTF-8 text file or document anywhere on this computer. A long file is returned in windows: "
        + "the reply names the total line count and the range it returned, so read the rest with offset. "
        + "Use ranges to read several disjoint sections of one file in one call.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "number", description: "First line to return, 1-based. Defaults to 1." },
          limit: { type: "number", description: "Number of lines to return. Defaults to 400." },
          ranges: {
            type: "array", minItems: 1, maxItems: 8,
            description: "Inclusive line ranges. Use instead of offset and limit.",
            items: { type: "object", properties: { start: { type: "integer", minimum: 1 }, end: { type: "integer", minimum: 1 } }, required: ["start", "end"] },
          },
        },
        required: ["path"],
      },
      risk: "read",
      pathOf: (input) => String(input.path ?? ""),
      run: async (call, { workspace, maxTextChars }) => {
        const { readFile, stat } = await import("node:fs/promises");
        const target = resolveInWorkspace(workspace, String(call.input.path));
        // A device or FIFO can block forever or never end; machine-wide reads
        // make those reachable, and "text file" is the contract. Directories
        // fail naturally on readFile.
        // 设备或 FIFO 可能永远阻塞或永不结束；整机读取让它们可达，而契约是"文本文件"。
        // 目录本来就会在 readFile 上失败。
        const info = await stat(target).catch(() => undefined);
        if (info !== undefined && !info.isFile()) {
          return { output: `Error: ${String(call.input.path)} is not a regular file.`, isError: true };
        }
        const extensionMime = binaryDocumentMime(target);
        if (extensionMime !== undefined && info !== undefined && info.size > 10 * 1024 * 1024) {
          return { output: `Error: ${String(call.input.path)} exceeds the 10 MB document size limit.`, isError: true };
        }
        let bytes: Buffer;
        try {
          bytes = await readFile(target);
        } catch (error: unknown) {
          return { output: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
        }
        const mimeType = extensionMime ?? detectBinaryDocumentMime(target, bytes);
        let text: string;
        if (mimeType !== undefined) {
          if (bytes.length > 10 * 1024 * 1024) {
            return { output: `Error: ${String(call.input.path)} exceeds the 10 MB document size limit.`, isError: true };
          }
          const result = await extractBinaryDocuments([{ type: "binary-document", name: basename(target), mimeType, data: bytes.toString("base64") }], {
            remainingCharacters: MAX_DOCUMENT_CHARACTERS,
          });
          if (!result.ok) return { output: `Error: ${result.error}`, isError: true };
          const document = result.documents[0];
          if (document === undefined) return { output: `Error: no extractable text was found in ${String(call.input.path)}.`, isError: true };
          text = document.text;
        } else {
          const head = bytes.subarray(0, 8192);
          const headText = head.toString("utf8");
          const controls = (headText.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g) ?? []).length;
          if (head.includes(0) || (headText.length > 0 && controls / headText.length > 0.02)) {
            return { output: `Error: ${String(call.input.path)} is a binary file; read_file reads UTF-8 text and documents (.pdf, .docx, .doc, .xlsx, .xlsm, .pptx, .xls, .ppt, .odt, .ods, .odp, .epub, .rtf, .eml).`, isError: true };
          }
          text = bytes.toString("utf8");
          if (text.startsWith("Error:")) return { output: text, isError: true };
        }
        // A windowed read with an explicit total is what keeps a model from
        // mistaking a truncated view for the whole file. The loop caps every
        // tool result at 8,000 characters; before this, a 20 KB file arrived as
        // a silent prefix and a later write_file replaced the rest with it.
        // 带明确总数的窗口读取，是让模型不把截断视图当成完整文件的关键。循环把每个工具结果截到
        // 8,000 字符；此前一个 20 KB 文件会无声地只给出前缀，随后的 write_file 用这段前缀替掉了其余部分。
        const lines = text.split("\n");
        if (call.input.ranges !== undefined) {
          if (call.input.offset !== undefined || call.input.limit !== undefined) {
            return { output: "Error: use either ranges or offset and limit.", isError: true };
          }
          return readLineRanges(lines, call.input.ranges, maxTextChars ?? 7_600);
        }
        const offset = Math.max(1, Math.trunc(Number(call.input.offset ?? 1)) || 1);
        const limit = Math.max(1, Math.trunc(Number(call.input.limit ?? 400)) || 400);
        if (maxTextChars !== undefined && offset > lines.length) {
          return { output: `Error: requested line ${offset} is past the end of the file (${lines.length} lines).`, isError: true };
        }
        const window = lines.slice(offset - 1, offset - 1 + limit);
        if (maxTextChars !== undefined) {
          const budget = maxTextChars - 160;
          let characters = 0;
          const end = window.findIndex((line) => {
            characters += line.length + 1;
            return characters > budget;
          });
          if (end === 0) return { output: `Error: line ${offset} is too long for a complete read. Use text search to find a shorter nearby edit anchor.`, isError: true };
          if (end > 0) window.length = end;
        }
        const last = Math.min(lines.length, offset - 1 + window.length);
        const header = `(${lines.length} lines total; showing ${offset}-${last}${last < lines.length ? `; continue with offset=${last + 1}` : ""})`;
        return { output: `${header}\n${window.join("\n")}` };
      },
    },
    {
      name: "list_directory",
      description: "List entries of a directory anywhere on this computer.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      risk: "read",
      pathOf: (input) => String(input.path ?? "."),
      run: async (call, { workspace }) => {
        // A missing directory is an answer ("this folder is empty"), not a failure
        // that aborts the model's whole turn.
        // 目录不存在是一个答案（"这个文件夹是空的"），而不是让模型整轮中断的失败。
        const entries = await (await import("node:fs/promises")).readdir(resolveInWorkspace(workspace, String(call.input.path ?? ".")), { withFileTypes: true })
          .catch(() => []);
        return { output: entries.length === 0 ? "(empty)" : entries.map((entry) => `${entry.isDirectory() ? "dir " : "file"} ${entry.name}`).join("\n") };
      },
    },
    {
      name: "write_file",
      description: "Write a UTF-8 text file inside a write root granted to this step, creating directories as needed.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
      risk: "write",
      pathOf: (input) => String(input.path ?? ""),
      run: async (call, context) => {
        const { workspace, maxTextChars } = context;
        const { access, readFile } = await import("node:fs/promises");
        const target = resolveInWorkspace(workspace, String(call.input.path));
        // Replacing an existing file wholesale is how a one-line fix becomes a
        // fragment: an 8 KB app.js and a 36 KB audit.js both came from this in
        // 2026-11-06. A change to an existing file must name the excerpt.
        // 整文件替换已有文件，正是一行修复变成片段的路径：2026-11-06 出现过 8 KB 的 app.js 与
        // 36 KB 的 audit.js。修改已有文件必须指明被替换的片段。
        const exists = await access(target).then(() => true, () => false);
        if (exists && writeFileMode === "refuse-existing") {
          return { output: `Error: ${String(call.input.path)} already exists; use edit_file with an exact old_text excerpt to change it.`, isError: true };
        }
        // Even outside the repair lane, refuse to replace a file whose content
        // the model cannot have seen whole: a windowed read is not the file.
        // 即使在修复通道之外，也拒绝替换一个模型不可能完整看过的文件：窗口读取不等于文件本身。
        const incoming = String(call.input.content ?? "");
        const incomingSyntaxIssue = await pythonSyntaxIssue(target, incoming);
        if (incomingSyntaxIssue !== undefined) return { output: incomingSyntaxIssue, isError: true };
        let previous = "";
        if (exists) {
          previous = await readFile(target, "utf8");
          if (previous === incoming) {
            return { output: `No change to ${String(call.input.path)}.`, changed: false };
          }
          const looksLikeFragment = previous.length > incoming.length * 1.5 && previous.length - incoming.length > 2_000;
          if (looksLikeFragment) {
            return {
              output: `Error: ${String(call.input.path)} currently has ${previous.length} characters and the new content has ${incoming.length}; `
                + "that would discard most of the file. Use edit_file with an exact old_text excerpt instead.",
              isError: true,
            };
          }
        }
        await writeTrackedFile(context, target, exists ? previous : undefined, incoming);
        return { output: `Wrote ${String(call.input.path)}.`, changed: true, ...(maxTextChars === undefined ? {} : { changeExcerpt: sourceEditExcerpt(previous, incoming) }) };
      },
    },
    {
      name: "edit_file",
      description: "Replace one exact occurrence of old_text with new_text in a UTF-8 file inside a write root granted to this step. Prefer this over write_file for a small change to an existing file.",
      parameters: { type: "object", properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] },
      risk: "write",
      pathOf: (input) => String(input.path ?? ""),
      run: async (call, context) => {
        const { workspace, maxTextChars } = context;
        const { readFile } = await import("node:fs/promises");
        const target = resolveInWorkspace(workspace, String(call.input.path));
        const oldText = String(call.input.old_text ?? "");
        const newText = String(call.input.new_text ?? "");
        if (oldText.length === 0) return { output: "Error: old_text must not be empty.", isError: true };
        let source: string;
        try {
          source = await readFile(target, "utf8");
        } catch (error: unknown) {
          return { output: `Error: ${(error as Error).message}`, isError: true };
        }
        const first = source.indexOf(oldText);
        if (first < 0) {
          const candidates = maxTextChars === undefined ? "" : nearbyEditLines(source, oldText);
          return { output: `Error: old_text is not present in the file; read it and retry with an exact excerpt.${candidates}`, isError: true };
        }
        if (source.indexOf(oldText, first + 1) >= 0) {
          const candidates = maxTextChars === undefined ? "" : nearbyEditLines(source, oldText);
          return { output: `Error: old_text occurs more than once; include more surrounding text.${candidates}`, isError: true };
        }
        const next = source.slice(0, first) + newText + source.slice(first + oldText.length);
        if (next === source) return { output: `No change to ${String(call.input.path)}.`, changed: false };
        // A one-line fix must not replace the file with a fragment. The guard is
        // deliberately blunt: an edit that removes most of the file is a
        // rewrite mistake, not an edit.
        // 只改一行的修复不得把文件替换成片段。这个保护刻意粗暴：删掉文件大部分内容的"编辑"是
        // 重写失误，不是编辑。
        if (next.length * 10 < source.length) {
          return {
            output: `Error: the edit would shrink the file from ${source.length} to ${next.length} characters; that looks like a fragment, not an edit.`,
            isError: true,
          };
        }
        const nextSyntaxIssue = await pythonSyntaxIssue(target, next);
        if (nextSyntaxIssue !== undefined) return { output: nextSyntaxIssue, isError: true };
        await writeTrackedFile(context, target, source, next);
        return {
          output: `Edited ${String(call.input.path)} (${oldText.length} -> ${newText.length} characters).`,
          changed: true,
          ...(maxTextChars === undefined ? {} : { changeExcerpt: sourceEditExcerpt(oldText, newText) }),
        };
      },
    },
    {
      name: "run_tests",
      description:
        "Run the workspace's tests and return the exit code and the tail of the output: Node's built-in runner (node --test) "
        + "for a Node workspace, or pytest (python3 -m pytest) when the paths end in .py or the workspace is a Python project. "
        + "Use this after editing to verify the change. Paths are optional workspace-relative test files or directories; "
        + "without them the runner discovers the workspace's tests.",
      parameters: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" }, description: "Workspace-relative test files or directories." },
          timeoutMs: { type: "number", description: "Timeout in milliseconds, 1000-60000. Default 30000." },
        },
      },
      risk: "write",
      // Without a path the source-workspace filter drops the tool: a Worker in
      // an isolated worktree was never offered run_tests, so neither the
      // automatic test run nor pytest could reach a real project.
      // 没有 path 时 source-workspace 过滤会把它丢掉：隔离 worktree 里的 Worker 从未被提供
      // run_tests，自动测试运行与 pytest 都无法触达真实项目。
      pathOf: (input) => {
        const paths = input.paths;
        if (!Array.isArray(paths) || typeof paths[0] !== "string") return ".";
        // A pytest node id (`tests/test_x.py::test_y`) is gated by its file
        // part; the raw `path::node` string is not a path and the scope gate
        // resolved it to the parent directory, refusing an authorised test.
        // pytest 节点 ID（`tests/test_x.py::test_y`）按文件部分过门禁；整串 `path::node`
        // 不是路径，Scope 门禁曾把它解析到父目录，从而拒绝已授权的测试。
        const separator = paths[0].indexOf("::");
        const file = separator === -1 ? paths[0] : paths[0].slice(0, separator);
        return file.length > 0 ? file : ".";
      },
      pathsOf: (input) => {
        if (input.paths === undefined) return [];
        if (!Array.isArray(input.paths)) return undefined;
        const files: string[] = [];
        for (const item of input.paths) {
          if (typeof item !== "string") return undefined;
          const separator = item.indexOf("::");
          const file = separator === -1 ? item : item.slice(0, separator);
          if (file.length === 0) return undefined;
          files.push(file);
        }
        return files;
      },
      evidenceKind: "observation",
      run: async (call, { workspace, signal, maxTextChars }) => {
        const root = realTarget(resolve(workspace));
        const rawPaths = call.input.paths;
        if (rawPaths !== undefined && !Array.isArray(rawPaths)) {
          return { output: "Error: paths must be an array of workspace-relative strings.", isError: true };
        }
        const values = rawPaths === undefined ? [] : rawPaths;
        if (values.some((item) => typeof item !== "string" || item.trim().length === 0)) {
          return { output: "Error: every run_tests path must be a non-empty string.", isError: true };
        }
        const requested = values as string[];
        const targets: string[] = [];
        const pytestTargets: string[] = [];
        for (const item of requested) {
          // Split a pytest node id into its file and selector at the first
          // `::`; containment is checked on the file, and pytest receives the
          // absolute file plus the selector unchanged.
          // 在第一个 `::` 处把 pytest 节点 ID 拆成文件与选择器；包含检查针对文件，pytest 收到
          // 绝对文件路径加上原样的选择器。
          const separator = item.indexOf("::");
          const filePart = separator === -1 ? item : item.slice(0, separator);
          const nodePart = separator === -1 ? "" : item.slice(separator + 2);
          if (filePart.length === 0) {
            return { output: `Error: ${item} has no file part before the pytest node selector.`, isError: true };
          }
          const resolved = resolveTestTarget(root, filePart);
          if (resolved === undefined) {
            return { output: `Error: ${item} is outside the workspace or resolves through an escaping symlink.`, isError: true };
          }
          if (isProtectedTestTarget(root, resolved)) {
            return { output: `Error: ${item} names a protected location and cannot be run as a test target.`, isError: true };
          }
          targets.push(resolved);
          pytestTargets.push(nodePart.length > 0 ? `${resolved}::${nodePart}` : resolved);
        }
        const timeoutMs = Math.min(60_000, Math.max(1_000, Number(call.input.timeoutMs ?? 30_000)));
        const limit = Math.min(maxTextChars ?? 8_000, 8_000);
        const result = isPythonTestWorkspace(root, targets)
          ? await runPytest(root, pytestTargets, requested, timeoutMs, signal, limit)
          : await runNodeTests(root, targets, requested, timeoutMs, signal, limit);
        return { output: result.output, isError: result.exitCode !== 0 };
      },
    },
  ];
}

function readLineRanges(lines: readonly string[], input: unknown, maxChars: number): { output: string; isError?: boolean } {
  if (!Array.isArray(input) || input.length < 1 || input.length > 8) {
    return { output: "Error: ranges must contain 1 to 8 entries.", isError: true };
  }
  const selected: Array<{ start: number; end: number }> = [];
  for (const item of input) {
    const { start, end } = (item ?? {}) as { start?: unknown; end?: unknown };
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 1 || start > end || start > lines.length) {
      return { output: `Error: each range needs 1-based start and end lines. The file has ${lines.length} lines.`, isError: true };
    }
    selected.push({ start, end: Math.min(end, lines.length) });
  }
  const ranges: typeof selected = [];
  selected.sort((a, b) => a.start - b.start);
  for (const range of selected) {
    const previous = ranges.at(-1);
    if (previous !== undefined && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else ranges.push(range);
  }
  const output = [`(${lines.length} lines total)`];
  let remaining = maxChars - output[0]!.length - 100;
  for (const { start, end } of ranges) {
    const window: string[] = [];
    remaining -= `(lines ${start}-${end})\n`.length;
    let next = start;
    while (next <= end) {
      const line = lines[next - 1]!;
      if (line.length + 1 > remaining) break;
      remaining -= line.length + 1;
      window.push(line);
      next += 1;
    }
    if (window.length > 0) output.push(`(lines ${start}-${next - 1})`, ...window);
    if (next <= end) {
      output.push(`(output limit reached; first unread line ${next})`);
      break;
    }
  }
  return { output: output.join("\n") };
}

function sourceEditExcerpt(before: string, after: string): string {
  const limit = 1_000;
  const excerpt = (text: string): string => text.length <= limit ? text : `${text.slice(0, limit / 2)}\n…\n${text.slice(-limit / 2)}`;
  return `Before:\n${excerpt(before)}\nAfter:\n${excerpt(after)}`;
}

function nearbyEditLines(source: string, excerpt: string): string {
  const lines = source.split("\n");
  for (const anchor of excerpt.split("\n").map((line) => line.trim()).filter((line) => line.length >= 8).slice(0, 8)) {
    const locations: number[] = [];
    for (let index = 0; index < lines.length && locations.length < 5; index += 1) {
      if (lines[index]?.includes(anchor)) locations.push(index + 1);
    }
    if (locations.length > 0) return ` Found nearby anchor text at line(s) ${locations.join(", ")}.`;
  }
  return "";
}

/**
 * Built-in tools plus the MCP tools the owner enabled.
 *
 * MCP is opt-in twice: a server must be `enabled` in `mcp.json`, and each tool
 * it exposes must be declared there with a risk. A server whose config is
 * malformed is reported and skipped; it never fails a worker that only needs
 * its built-in tools.
 * 内建工具，加上所有者已开启的 MCP 工具。
 *
 * MCP 需要两级开启：服务器必须在 `mcp.json` 中 `enabled`，且它暴露的每个工具都必须在其中声明
 * 风险。配置损坏的服务器会被报告并跳过；它绝不会让只需要内建工具的 Worker 失败。
 */
export function workerTools(options: {
  dataDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  /**
   * Whole-file write mode. The repair lane passes `refuse-existing` so a fix
   * goes through `edit_file`; without threading it here the lane's protection
   * was a comment, not a guard.
   * 整文件写入模式。修复通道传 `refuse-existing`，使修复只能走 `edit_file`；
   * 如果不把它传到这里，通道的保护就只是一句注释，而不是闸门。
   */
  writeFileMode?: WriteFileMode;
} = {}): NativeToolSpec[] {
  const builtIn = fileTools(options.writeFileMode === undefined ? {} : { writeFileMode: options.writeFileMode });
  if (options.dataDirectory === undefined) return builtIn;
  const loaded = loadMcpConfigSync(join(options.dataDirectory, MCP_CONFIG_FILE));
  for (const error of loaded.errors) options.log?.(`[mcp] ${error}`);
  const servers = enabledServers(loaded);
  if (servers.length === 0) return builtIn;
  const client = new McpClient({ servers, ...(options.environment === undefined ? {} : { environment: options.environment }) });
  const mcp = servers.flatMap((server) => mcpToolSpecs(server, client));
  if (mcp.length === 0) return builtIn;
  // The client owns the child processes. Hanging its close on the specs means the
  // worker releases them when the step ends, without telling the model that a
  // "close the servers" tool exists — that would only be an invitation to
  // shut its own tools off mid-step.
  // 客户端持有子进程。把它的关闭挂在 spec 上，Worker 就在步骤结束时释放它们，而无需告诉模型存在
  // 一个"关闭服务器"的工具——那只会诱使它在步骤中途关掉自己的工具。
  const close = (): Promise<void> => client.close();
  return [...builtIn, ...mcp.map((spec) => ({ ...spec, close }))];
}

/** A native worker when configured, otherwise undefined. 已配置时返回原生 Worker，否则 undefined。 */
export function createConfiguredNativeWorker(
  environment: NodeJS.ProcessEnv = process.env,
  workspace = process.cwd(),
  options: {
    id?: string;
    label?: string;
    workCapabilities?: readonly string[];
    /** Clone home; its mcp.json supplies the enabled MCP servers. Clone home；其 mcp.json 提供已开启的 MCP 服务器。 */
    dataDirectory?: string;
    /** Owner-selected model profile for this worker; omitted uses worker-capable profiles in order. 此 Worker 选中的模型 Profile；缺省按顺序使用可承担 worker 的 Profile。 */
    modelProfileId?: string;
    /** Per-worker effort override; the environment still wins for one-off runs. 按 Worker 覆盖推理强度；一次性运行时环境变量仍优先。 */
    effort?: string;
    /** Persisted endpoint override from the provider registry, when any. Provider Registry 传入的持久端点覆盖。 */
    fallback?: { model?: string; baseUrl?: string; apiKey?: string };
    /** Pre-resolved tool list; when given, MCP is not loaded here. 已解析的工具表；给出时不再在此加载 MCP。 */
    tools?: readonly NativeToolSpec[];
    /** Optional dynamic effort resolver per model call (adaptive escalation). 每次模型调用的动态强度解析器（自适应升级）。 */
    effortResolver?: () => string | undefined;
  } = {},
): NativeAgentWorker | undefined {
  const config = readNativeWorkerEnvironment(environment, workspace);
  return createWorker(config, environment, options);
}

/**
 * Endpoint persisted in `config.json`, for a process that launchd started with
 * an empty environment. Without this the worker cannot start at all after the
 * runtime became a login job.
 * 持久化在 `config.json` 里的端点，供 launchd 以空环境启动的进程使用。缺少它时，运行时改为
 * 登录任务后 Worker 根本无法启动。
 */
function persistedRoute(dataDirectory: string | undefined): {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  profiles?: ModelProfile[];
} {
  if (dataDirectory === undefined) return {};
  try {
    const raw = JSON.parse(readFileSync(join(dataDirectory, "config.json"), "utf8")) as Record<string, unknown>;
    const profiles = normalizeModelProfiles(raw.modelProfiles);
    return {
      ...(typeof raw.mainAgentModel === "string" && raw.mainAgentModel.length > 0 ? { model: raw.mainAgentModel } : {}),
      ...(typeof raw.mainAgentBaseUrl === "string" && raw.mainAgentBaseUrl.length > 0 ? { baseUrl: raw.mainAgentBaseUrl } : {}),
      ...(typeof raw.mainAgentApiKey === "string" && raw.mainAgentApiKey.length > 0 ? { apiKey: raw.mainAgentApiKey } : {}),
      ...(profiles === undefined ? {} : { profiles }),
    };
  } catch {
    return {};
  }
}

function createWorker(
  config: NativeWorkerEnvironment,
  environment: NodeJS.ProcessEnv,
  options: {
    id?: string;
    label?: string;
    workCapabilities?: readonly string[];
    dataDirectory?: string;
    /** Owner-selected model profile for this worker. 此 Worker 选中的模型 Profile。 */
    modelProfileId?: string;
    /** Per-worker effort override. 按 Worker 覆盖推理强度。 */
    effort?: string;
    /** Persisted endpoint from config.json, used when the environment is empty. 来自 config.json 的持久端点，环境为空时使用。 */
    fallback?: { model?: string; baseUrl?: string; apiKey?: string };
    tools?: readonly NativeToolSpec[];
    effortResolver?: () => string | undefined;
  },
): NativeAgentWorker | undefined {
  const persisted = persistedRoute(options.dataDirectory);
  const legacy = {
    ...(persisted.model === undefined ? {} : { model: persisted.model }),
    ...(persisted.baseUrl === undefined ? {} : { baseUrl: persisted.baseUrl }),
    ...(persisted.apiKey === undefined ? {} : { apiKey: persisted.apiKey }),
    ...(options.fallback?.model === undefined ? {} : { model: options.fallback.model }),
    ...(options.fallback?.baseUrl === undefined ? {} : { baseUrl: options.fallback.baseUrl }),
    ...(options.fallback?.apiKey === undefined ? {} : { apiKey: options.fallback.apiKey }),
  };
  const endpoints = resolveWorkerEndpoints({
    environment,
    persisted: legacy,
    ...(persisted.profiles === undefined ? {} : { profiles: persisted.profiles }),
    ...(options.modelProfileId === undefined ? {} : { preferredProfileId: options.modelProfileId }),
  });
  if (endpoints.length === 0) return undefined;
  const effort = config.reasoningEffort ?? options.effort;
  const candidates = endpoints.map((endpoint) => ({
    profileId: endpoint.profileId,
    model: endpoint.model,
    createModel: () => {
      const timeoutMs = endpoint.timeoutMs ?? Number(environment.CLONE_AI_NATIVE_TIMEOUT_MS ?? 120_000);
      if (endpoint.oauth !== undefined) {
        const resolvedEffort = (options.effortResolver ?? ambientWorkerEffortResolver)() ?? effort;
        return createSubscriptionModel(endpoint.oauth, {
          model: endpoint.model,
          baseUrl: endpoint.baseUrl,
          ...(resolvedEffort === undefined ? {} : { effort: resolvedEffort }),
          ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
          timeoutMs,
          env: environment,
        });
      }
      return new OpenAiCompatibleClient({
        baseUrl: endpoint.baseUrl,
        model: endpoint.model,
        ...(endpoint.apiKey === undefined ? {} : { apiKey: endpoint.apiKey }),
        effortResolver: options.effortResolver ?? ambientWorkerEffortResolver,
        ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        timeoutMs,
      });
    },
  }));
  return new NativeAgentWorker({
    id: options.id ?? "native",
    label: options.label ?? "Native worker (OpenAI-compatible)",
    providerId: "native",
    ...(options.workCapabilities === undefined ? {} : { workCapabilities: options.workCapabilities }),
    tools: options.tools ?? fileTools({ writeFileMode: environment.CLONE_AI_NATIVE_WRITE_FILE === "refuse-existing" ? "refuse-existing" : "overwrite" }),
    ...(config.maxRounds === undefined ? {} : { maxRounds: config.maxRounds }),
    ...(options.dataDirectory === undefined ? {} : { dataDirectory: options.dataDirectory }),
    createClient: () => new FallbackAgentModel(candidates),
  });
}
