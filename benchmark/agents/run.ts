#!/usr/bin/env node
/**
 * Compare an external agent CLI with Clone AI on the same coding task, the
 * same model id and the same effort. The task fixture, the hidden checks and
 * the Docker grader are Clone AI's own, so the grade never depends on the
 * agent's report of what it did.
 *
 * This is a measurement tool. It does not put a CLI provider back into the
 * product: the product's own worker path keeps its Kernel-gated visibility.
 *
 * 在同一个编码任务、同一个模型 id 与同一强度上，把外部 agent CLI 与 Clone AI 放在一起
 * 比较。任务夹具、隐藏检查与 Docker 评分器都复用 Clone AI 自己的，因此评分从不依赖 agent
 * 对自己所做事情的陈述。
 *
 * 这是测量工具，不会把 CLI Provider 放回产品：产品自身的 Worker 通路保持 Kernel 放行下的
 * 可见性。
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { capturePatch, InvalidPatchError, loadDataset, writeFiles, type CodingTask, type Patch } from "../coding/dataset.ts";
import { dockerGrader, type Grade, type Grader } from "../coding/grader.ts";
import { snapshotWorkspace } from "../owner/checks.ts";
import { readGitState } from "../run-record.ts";
import { median, percentile } from "../stats.ts";

export type AgentName = "claude" | "codex" | "pi";

export interface AgentInvocation {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface InvocationOptions {
  prompt: string;
  model: string;
  effort: string;
  endpoint: string;
  workspace: string;
}

/**
 * The command line each CLI needs to run headless on this workspace with the
 * same model and effort. The model id and effort are spelled the way each CLI
 * spells them; the model itself is the same string for all three.
 *
 * 每个 CLI 在本工作区、用同一模型与强度以 headless 方式运行所需的命令行。模型 id 与强度按
 * 各 CLI 自己的写法给出；模型本身对三者是同一个字符串。
 */
export function agentInvocation(agent: AgentName, options: InvocationOptions): AgentInvocation {
  switch (agent) {
    case "claude":
      return {
        command: "claude",
        args: ["-p", options.prompt, "--model", options.model, "--effort", options.effort, "--output-format", "text", "--dangerously-skip-permissions"],
        env: { ANTHROPIC_BASE_URL: options.endpoint, ANTHROPIC_AUTH_TOKEN: "magpie" },
      };
    case "codex":
      return {
        command: "codex",
        args: [
          "exec", "--skip-git-repo-check", "-C", options.workspace, "-s", "workspace-write",
          "-m", options.model, "-c", `model_reasoning_effort="${options.effort}"`, options.prompt,
        ],
        env: {},
      };
    case "pi":
      return {
        command: "pi",
        args: ["-p", "--no-session", "--provider", "magpie", "--model", `${options.model}:${options.effort}`, options.prompt],
        env: {},
      };
  }
}

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputTail: string;
}

const OUTPUT_LIMIT = 64 * 1024;

/**
 * Replace the owner's home directory with `~` in captured output, so a record
 * committed to the repository never carries a local path.
 *
 * 捕获的输出里把所有者主目录替换成 `~`，使提交进仓库的记录不会带上本机路径。
 */
export function sanitizeHome(text: string, home: string | undefined = process.env.HOME): string {
  return home === undefined || home.length === 0 ? text : text.replaceAll(home, "~");
}

/**
 * Run one agent command to completion or the time limit. Output is kept as a
 * bounded tail: the record is evidence, not a transcript.
 *
 * 运行一个 agent 命令直到结束或撞上时限。输出只保留有界的尾部：记录是证据，不是完整对话。
 */
export function runCommand(invocation: AgentInvocation, options: { workspace: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.workspace,
      env: { ...(options.env ?? process.env), ...invocation.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const collect = (chunk: Buffer): void => {
      output = sanitizeHome((output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT));
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: null, timedOut: false, durationMs: Date.now() - started, outputTail: `${output}\n${error.message}`.slice(-OUTPUT_LIMIT) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, timedOut, durationMs: Date.now() - started, outputTail: output });
    });
  });
}

export interface AgentTaskResult {
  taskId: string;
  passed: boolean;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  reason?: string;
  patch?: Patch;
  grade?: Grade;
  outputTail?: string;
}

export interface RunTaskOptions {
  agent: AgentName;
  model: string;
  effort: string;
  endpoint: string;
  timeoutMs: number;
  keep?: boolean;
  /** Test seam: replace the CLI invocation and/or the grader. 测试切口：替换 CLI 调用与/或评分器。 */
  invocation?: (options: InvocationOptions) => AgentInvocation;
  /** Test seam. 测试切口。 */
  env?: NodeJS.ProcessEnv;
}

/**
 * Materialise the fixture, run the agent, capture what changed and grade it.
 * A change outside the task's editable files is a failed trial, not a crash:
 * the same rule the in-product benchmark applies.
 *
 * 落盘夹具、运行 agent、捕获变化并评分。改动落在任务可编辑文件之外时记为失败而不是崩溃：
 * 与应用内基准相同的规则。
 */
export async function runAgentTask(grader: Grader, task: CodingTask, options: RunTaskOptions): Promise<AgentTaskResult> {
  const workspace = await mkdtemp(join(tmpdir(), `clone-ai-agents-${task.id}-`));
  try {
    await writeFiles(workspace, task.fixture);
    const before = await snapshotWorkspace(workspace);
    const prompt = task.prompt.replaceAll("{workspace}", workspace);
    const invocation = options.invocation === undefined
      ? agentInvocation(options.agent, { prompt, model: options.model, effort: options.effort, endpoint: options.endpoint, workspace })
      : options.invocation({ prompt, model: options.model, effort: options.effort, endpoint: options.endpoint, workspace });
    const command = await runCommand(invocation, { workspace, timeoutMs: options.timeoutMs, ...(options.env === undefined ? {} : { env: options.env }) });
    const after = await snapshotWorkspace(workspace);
    let patch: Patch;
    try {
      patch = capturePatch(task, before, after);
    } catch (error: unknown) {
      if (!(error instanceof InvalidPatchError)) throw error;
      return {
        taskId: task.id, passed: false, durationMs: command.durationMs, exitCode: command.exitCode, timedOut: command.timedOut,
        reason: error.message, outputTail: command.outputTail,
      };
    }
    if (command.timedOut) {
      return { taskId: task.id, passed: false, durationMs: command.durationMs, exitCode: command.exitCode, timedOut: true, reason: "agent exceeded the trial time limit", patch, outputTail: command.outputTail };
    }
    const grade = await grader.grade(task, patch);
    return {
      taskId: task.id, passed: grade.passed, durationMs: command.durationMs, exitCode: command.exitCode, timedOut: false,
      ...(grade.passed ? {} : { reason: "one or more independent checks failed" }), patch, grade: { passed: grade.passed, checks: grade.checks }, outputTail: command.outputTail,
    };
  } finally {
    if (options.keep !== true) await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}

interface AgentRunRecord {
  kind: "agent-comparison-run";
  format: 1;
  startedAt: string;
  finishedAt: string;
  agent: AgentName;
  model: string;
  effort: string;
  endpoint: string;
  dataset: { name: string; split: string; version: string; tasks: string[] };
  git: { gitCommit: string; dirty: boolean };
  departures: string[];
  results: AgentTaskResult[];
  summary: { tasks: number; passed: number; passRate: number; medianMs: number | null; p90Ms: number | null };
}

export const DEPARTURES = [
  "the agent CLI ran on the host, not in the benchmark container: network access, MCP servers and the system prompt are the CLI's own",
  "each CLI keeps its own system prompt and tool set; that is what is being compared",
];

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const HELP = `Usage: node --experimental-strip-types benchmark/agents/run.ts --agent <name> --model <id> [options]

Runs one external agent CLI headless on the coding fixtures with the same
model and effort, then grades its patch with the same independent checker.

  --agent <claude|codex|pi>  agent CLI to run
  --model <id>               model id served by the endpoint
  --effort <level>           effort level (default high)
  --endpoint <url>           gateway URL (default http://127.0.0.1:3425)
  --dataset <file>           task manifest (default benchmark/coding/manifest.json)
  --only <ids>               comma-separated task ids (default all)
  --timeout-ms <n>           wall clock per trial (default 240000)
  --image <image>            grader image (default node:26-bookworm)
  --out <dir>                result directory (default .clone-ai/benchmark/agents)
  --keep                     keep each trial workspace
  --allow-dirty              run with uncommitted changes (recorded as dirty: true)
  --help                     show this text`;

async function main(): Promise<number> {
  if (process.argv.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  const agent = option("--agent");
  if (agent !== "claude" && agent !== "codex" && agent !== "pi") throw new Error("--agent must be claude, codex or pi");
  const model = (option("--model") ?? process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "").trim();
  if (model === "") throw new Error("--model (or CLONE_AI_BENCH_MAIN_MODEL) is required");
  const effort = (option("--effort") ?? "high").trim();
  const endpoint = (option("--endpoint") ?? process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/$/, "");
  const datasetPath = resolve(option("--dataset") ?? fileURLToPath(new URL("../coding/manifest.json", import.meta.url)));
  const only = option("--only")?.split(",").map((id) => id.trim()).filter((id) => id.length > 0);
  const timeoutMs = Number(option("--timeout-ms") ?? 240_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000) throw new Error("--timeout-ms must be at least 1000");
  const image = option("--image") ?? "node:26-bookworm";
  const out = resolve(option("--out") ?? join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", ".clone-ai", "benchmark", "agents"));
  const keep = process.argv.includes("--keep");
  const git = await readGitState(fileURLToPath(new URL("../..", import.meta.url)));
  if (git.dirty && !process.argv.includes("--allow-dirty")) {
    throw new Error("the working tree has uncommitted changes; commit first or pass --allow-dirty");
  }

  const dataset = await loadDataset(datasetPath);
  const tasks = dataset.tasks.filter((task) => only === undefined || only.includes(task.id));
  if (tasks.length === 0) throw new Error("no task selected");

  const grader = await dockerGrader(image);
  const startedAt = new Date();
  const results: AgentTaskResult[] = [];
  console.log(`${agent} on ${dataset.name} ${dataset.split} (${tasks.length} tasks), model ${model}, effort ${effort}`);
  for (const task of tasks) {
    const result = await runAgentTask(grader, task, { agent, model, effort, endpoint, timeoutMs, keep });
    results.push(result);
    const checks = result.grade === undefined ? `no grade (${result.reason ?? "unknown"})` : `${result.grade.checks.filter((check) => check.passed).length}/${result.grade.checks.length} checks`;
    console.log(`${result.passed ? "PASS" : "FAIL"} ${task.id} ${(result.durationMs / 1000).toFixed(1)}s exit=${result.exitCode ?? "none"}${result.timedOut ? " TIMEOUT" : ""} ${checks}`);
  }
  const finishedAt = new Date();
  const durations = results.map((result) => result.durationMs);
  const passed = results.filter((result) => result.passed).length;
  const record: AgentRunRecord = {
    kind: "agent-comparison-run",
    format: 1,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    agent,
    model,
    effort,
    endpoint,
    dataset: { name: dataset.name, split: dataset.split, version: dataset.version, tasks: tasks.map((task) => task.id) },
    git,
    departures: [...DEPARTURES],
    results,
    summary: {
      tasks: tasks.length,
      passed,
      passRate: tasks.length === 0 ? 0 : passed / tasks.length,
      medianMs: median(durations),
      p90Ms: percentile(durations, 90),
    },
  };
  await mkdir(out, { recursive: true });
  const path = join(out, `agent-${agent}-${finishedAt.toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  console.log(`Summary: ${passed}/${tasks.length} passed, median ${((record.summary.medianMs ?? 0) / 1000).toFixed(1)}s, p90 ${((record.summary.p90Ms ?? 0) / 1000).toFixed(1)}s`);
  console.log(`Report: ${path}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  });
}
