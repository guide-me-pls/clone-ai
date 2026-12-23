/**
 * Owner-configured command hooks.
 *
 * A hook is owner code, so it runs in a child process rather than in the
 * daemon's address space. The configuration is an argv array, never a shell
 * command line: the owner names the executable and its arguments, and the
 * model's tool input arrives as JSON on standard input. A `PreToolUse` hook can
 * only tighten the loop's decision or rewrite the input it already received; it
 * cannot allow a call the Kernel refused. `PostToolUse` is telemetry and cannot
 * turn a successful tool into a failure.
 *
 * 所有者配置的命令 Hook。
 *
 * Hook 是所有者代码，因此在子进程中运行，而不是在守护进程的地址空间里。配置是 argv
 * 数组，绝不是 shell 命令行：所有者点名可执行文件与参数，模型的工具输入以 JSON 从标准
 * 输入到达。`PreToolUse` 只能收紧循环的决定或改写它已经收到的输入，不能放行 Kernel
 * 拒绝的调用。`PostToolUse` 是遥测，不能把成功的工具变成失败。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { minimalEnvironment } from "../mcp/agent-exec-server.ts";
import type {
  AgentHooks,
  AgentToolDecision,
  AgentToolRequest,
  AgentToolResult,
} from "./loop.ts";

export const HOOKS_CONFIG_FILE = "hooks.json";
export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
const MAX_HOOK_OUTPUT_CHARS = 64_000;
const MAX_HOOK_REASON_CHARS = 2_000;
const KILL_GRACE_MS = 500;

export type CommandHookEvent = "PreToolUse" | "PostToolUse";

export interface CommandHookEntry {
  event: CommandHookEvent;
  /** Exact tool name, or `*` for every tool. 精确工具名，或 `*` 表示所有工具。 */
  tool?: string;
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface CommandHooksLoad {
  hooks: AgentHooks;
  entries: CommandHookEntry[];
  /**
   * Configuration and runtime problems. A bad entry is skipped; a hook that
   * times out or returns malformed output is recorded here and changes no
   * decision.
   * 配置与运行问题。坏条目会被跳过；超时或输出格式错误的 Hook 记录在这里，不改变决定。
   */
  errors: string[];
}

export interface CommandHooksOptions {
  environment?: NodeJS.ProcessEnv;
  /** Default timeout for entries that do not name one. 未指定超时条目的默认值。 */
  timeoutMs?: number;
}

interface HookPayload {
  event: CommandHookEvent;
  tool: string;
  arguments: Record<string, unknown>;
  round: number;
  conversationId?: string;
  isError?: boolean;
  durationMs?: number;
  result?: {
    content: string;
    images?: AgentToolResult["images"];
    isError?: boolean;
  };
}

type HookRun =
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
  | { kind: "error"; message: string };

/**
 * Read `hooks.json` from the clone home. A missing file means no hooks; a
 * malformed file is reported and also means no hooks, so a typo is visible
 * instead of silently behaving like the default.
 * 从 clone home 读取 `hooks.json`。文件缺失表示没有 Hook；格式错误会被报告，并且同样
 * 表示没有 Hook，因此拼写错误可见，而不是静默表现为默认行为。
 */
export async function loadCommandHooks(
  dataDirectory: string,
  options: CommandHooksOptions = {},
): Promise<CommandHooksLoad> {
  const path = join(dataDirectory, HOOKS_CONFIG_FILE);
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isMissingFile(error)) return emptyLoad();
    return {
      hooks: {},
      entries: [],
      errors: [`${path} could not be read: ${errorMessage(error)}`],
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(source) as unknown;
  } catch (error: unknown) {
    return {
      hooks: {},
      entries: [],
      errors: [`${path} is not valid JSON: ${errorMessage(error)}`],
    };
  }
  const parsed = parseCommandHooks(raw, path, options);
  const errors = [...parsed.errors];
  const hooks = buildHooks(parsed.entries, {
    ...options,
    report: (message) => errors.push(message),
  });
  return { hooks, entries: parsed.entries, errors };
}

/** Parse and validate the owner-written document. 解析并校验所有者撰写的文档。 */
export function parseCommandHooks(
  raw: unknown,
  where = HOOKS_CONFIG_FILE,
  options: CommandHooksOptions = {},
): { entries: CommandHookEntry[]; errors: string[] } {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { entries: [], errors: [`${where} must be an object with a "hooks" array.`] };
  }
  const rawHooks = (raw as { hooks?: unknown }).hooks;
  if (!Array.isArray(rawHooks)) {
    return { entries: [], errors: [`${where}: "hooks" must be an array.`] };
  }

  const entries: CommandHookEntry[] = [];
  for (const [index, value] of rawHooks.entries()) {
    const location = `${where}: hooks[${index}]`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`${location} must be an object.`);
      continue;
    }
    const record = value as Record<string, unknown>;
    if (record.event !== "PreToolUse" && record.event !== "PostToolUse") {
      errors.push(`${location}.event must be "PreToolUse" or "PostToolUse".`);
      continue;
    }
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (command.length === 0 || /[\0\r\n]/.test(command)) {
      errors.push(`${location}.command must be a non-empty executable name without NUL or newlines.`);
      continue;
    }
    const args = parseArgs(record.args, location, errors);
    if (args === undefined) continue;
    const tool = typeof record.tool === "string" ? record.tool.trim() : undefined;
    if (record.tool !== undefined && (typeof record.tool !== "string" || tool!.length === 0)) {
      errors.push(`${location}.tool must be a non-empty string when present.`);
      continue;
    }
    const timeoutMs = parseTimeout(record.timeoutMs, options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS, location, errors);
    if (timeoutMs === undefined) continue;
    entries.push({
      event: record.event,
      ...(tool === undefined ? {} : { tool }),
      command,
      args,
      timeoutMs,
    });
  }
  return { entries, errors };
}

function parseArgs(
  raw: unknown,
  location: string,
  errors: string[],
): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${location}.args must be an array of strings.`);
    return undefined;
  }
  const args: string[] = [];
  for (const [index, value] of raw.entries()) {
    if (typeof value !== "string" || value.includes("\0")) {
      errors.push(`${location}.args[${index}] must be a string without NUL.`);
      return undefined;
    }
    args.push(value);
  }
  return args;
}

function parseTimeout(
  raw: unknown,
  fallback: number,
  location: string,
  errors: string[],
): number | undefined {
  if (raw === undefined) return clampTimeout(fallback);
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    errors.push(`${location}.timeoutMs must be a positive finite number.`);
    return undefined;
  }
  return clampTimeout(raw);
}

function clampTimeout(value: number): number {
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(1, Math.trunc(value)));
}

function buildHooks(
  entries: readonly CommandHookEntry[],
  options: CommandHooksOptions & { report: (message: string) => void },
): AgentHooks {
  const pre = entries.filter((entry) => entry.event === "PreToolUse");
  const post = entries.filter((entry) => entry.event === "PostToolUse");
  const hooks: AgentHooks = {};
  if (pre.length > 0) {
    hooks.preToolUse = async (request) => runPreHooks(pre, request, options);
  }
  if (post.length > 0) {
    hooks.postToolUse = async (request) => {
      const payload: HookPayload = {
        event: "PostToolUse",
        tool: request.tool.name,
        arguments: request.input,
        round: request.round,
        ...(request.conversationId === undefined ? {} : { conversationId: request.conversationId }),
        isError: request.isError,
        durationMs: request.durationMs,
        result: {
          content: request.result.content,
          ...(request.result.images === undefined ? {} : { images: request.result.images }),
          ...(request.result.isError === undefined ? {} : { isError: request.result.isError }),
        },
      };
      for (const entry of post) {
        if (!matches(entry, request.tool.name)) continue;
        const run = await runHook(entry, payload, options.environment);
        if (run.kind === "error") {
          options.report(`${entry.command} (PostToolUse/${request.tool.name}) failed: ${run.message}`);
          continue;
        }
        if (run.code !== 0) {
          const detail = run.stderr.trim() || run.stdout.trim() || `exit code ${run.code ?? "unknown"}`;
          options.report(`${entry.command} (PostToolUse/${request.tool.name}) exited ${run.code ?? "unknown"}: ${truncateReason(detail)}`);
        }
      }
    };
  }
  return hooks;
}

async function runPreHooks(
  entries: readonly CommandHookEntry[],
  request: AgentToolRequest,
  options: CommandHooksOptions & { report: (message: string) => void },
): Promise<AgentToolDecision | undefined> {
  let input = request.input;
  let rewrote = false;
  for (const entry of entries) {
    if (!matches(entry, request.tool.name)) continue;
    const payload: HookPayload = {
      event: "PreToolUse",
      tool: request.tool.name,
      arguments: input,
      round: request.round,
      ...(request.conversationId === undefined ? {} : { conversationId: request.conversationId }),
    };
    const run = await runHook(entry, payload, options.environment);
    if (run.kind === "error") {
      options.report(`${entry.command} (PreToolUse/${request.tool.name}) failed: ${run.message}`);
      continue;
    }
    if (run.code === 2) {
      const reason = run.stderr.trim() || run.stdout.trim() || "The PreToolUse hook refused this call.";
      return { behavior: "deny", reason: truncateReason(reason) };
    }
    if (run.code !== 0) {
      const detail = run.stderr.trim() || run.stdout.trim() || `exit code ${run.code ?? "unknown"}`;
      options.report(`${entry.command} (PreToolUse/${request.tool.name}) exited ${run.code ?? "unknown"}: ${truncateReason(detail)}`);
      continue;
    }
    const parsed = parsePreToolUseOutput(run.stdout);
    if (parsed.kind === "error") {
      options.report(`${entry.command} (PreToolUse/${request.tool.name}) returned invalid output: ${parsed.message}`);
      continue;
    }
    if (parsed.kind === "deny") return { behavior: "deny", reason: truncateReason(parsed.reason) };
    if (parsed.kind === "allow" && parsed.updatedInput !== undefined) {
      input = parsed.updatedInput;
      rewrote = true;
    }
  }
  return rewrote ? { behavior: "allow", updatedInput: input } : undefined;
}

type PreOutput =
  | { kind: "none" }
  | { kind: "allow"; updatedInput?: Record<string, unknown> }
  | { kind: "deny"; reason: string }
  | { kind: "error"; message: string };

function parsePreToolUseOutput(stdout: string): PreOutput {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return { kind: "none" };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed) as unknown;
  } catch (error: unknown) {
    return { kind: "error", message: errorMessage(error) };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { kind: "error", message: "the output must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  const decision = record.decision ?? record.permissionDecision;
  if (decision === "deny" || decision === "block") {
    return {
      kind: "deny",
      reason: typeof record.reason === "string" && record.reason.trim().length > 0
        ? record.reason.trim()
        : "The PreToolUse hook refused this call.",
    };
  }
  if (record.updatedInput !== undefined) {
    if (typeof record.updatedInput !== "object" || record.updatedInput === null || Array.isArray(record.updatedInput)) {
      return { kind: "error", message: "updatedInput must be a JSON object" };
    }
    return { kind: "allow", updatedInput: record.updatedInput as Record<string, unknown> };
  }
  if (decision === "allow" || decision === "approve") return { kind: "allow" };
  return { kind: "error", message: "the output has no recognized decision or updatedInput" };
}

function matches(entry: CommandHookEntry, toolName: string): boolean {
  return entry.tool === undefined || entry.tool === "*" || entry.tool === toolName;
}

function runHook(
  entry: CommandHookEntry,
  payload: HookPayload,
  environment: NodeJS.ProcessEnv | undefined,
): Promise<HookRun> {
  return new Promise<HookRun>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(entry.command, entry.args, {
        env: minimalEnvironment(environment),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(process.platform === "win32" ? {} : { detached: true }),
      });
    } catch (error: unknown) {
      resolve({ kind: "error", message: `could not start ${entry.command}: ${errorMessage(error)}` });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (run: HookRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve(run);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      signalProcess(child, "SIGTERM");
      killTimer = setTimeout(() => signalProcess(child, "SIGKILL"), KILL_GRACE_MS);
    }, entry.timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.stdin?.on("error", () => undefined);
    child.on("error", (error: Error) => {
      finish({ kind: "error", message: `could not run ${entry.command}: ${error.message}` });
    });
    child.on("close", (code, signal) => {
      if (timedOut) {
        finish({ kind: "error", message: `timed out after ${entry.timeoutMs} ms` });
        return;
      }
      finish({ kind: "exit", code, signal, stdout, stderr });
    });
    try {
      child.stdin?.end(`${JSON.stringify(payload)}\n`);
    } catch (error: unknown) {
      finish({ kind: "error", message: `could not write hook input: ${errorMessage(error)}` });
    }
  });
}

function signalProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to the direct child when the process group is gone.
      // 进程组已不存在时退回直接子进程。
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The process already exited; there is nothing left to signal.
    // 进程已经退出；没有可发送信号的対象。
  }
}

function appendCapped(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length <= MAX_HOOK_OUTPUT_CHARS ? next : next.slice(-MAX_HOOK_OUTPUT_CHARS);
}

function truncateReason(value: string): string {
  return value.length <= MAX_HOOK_REASON_CHARS ? value : value.slice(0, MAX_HOOK_REASON_CHARS);
}

function emptyLoad(): CommandHooksLoad {
  return { hooks: {}, entries: [], errors: [] };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
