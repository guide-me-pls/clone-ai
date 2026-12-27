import { execFile as execFileWithCallback, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import type { SampleOutcome } from "../owner/run.ts";
import { RELAY_PREFIX, type FromAgent, type ToAgent } from "./agent-entry.ts";
import { digest, type CodingTask } from "./dataset.ts";
import type { GraderIdentity } from "./grader.ts";

const execFile = promisify(execFileWithCallback);
const benchmarkFiles = [
  "owner/run.ts", "owner/tasks.ts", "owner/checks.ts", "compare.ts", "dimensions.mjs", "stats.ts", "run-record.ts",
  "environment-envelope.ts",
  "coding/agent-entry.ts", "coding/dataset.ts",
];
const allowedEnvironment = [
  "CLONE_AI_MAIN_EFFORT", "CLONE_AI_NATIVE_REASONING_EFFORT", "CLONE_AI_BENCH_TEMPERATURE", "CLONE_AI_BENCH_SEED",
  "CLONE_AI_NATIVE_MAX_ROUNDS", "CLONE_AI_NATIVE_MAX_TOKENS", "CLONE_AI_NATIVE_TIMEOUT_MS",
];
const MESSAGE_LIMIT = 8 * 1024 * 1024;

export function agentEnvironment(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(allowedEnvironment.flatMap((key) => environment[key] === undefined ? [] : [[key, environment[key]!]]));
}

export interface AgentOptions {
  endpoint: string;
  model: string;
  timeoutMs: number;
  maxCalls: number;
  maxCompletionTokens: number;
  environment: Record<string, string>;
}

export interface AgentResult {
  outcome?: SampleOutcome;
  error?: string;
  timedOut: boolean;
  modelRequests: number;
  modelResponses: number;
  providerErrors: string[];
}

export interface CodingAgent {
  version: string;
  run(task: CodingTask): Promise<AgentResult>;
  close(): Promise<void>;
}

export const SCRIPTED_MODEL = "clone-coding-scripted";

// The wiring check also tests what the relay would see after out-of-scope reads.
const BOUNDARY_PROBE_PATH = "/runtime/coding-boundary-probe.txt";
const BOUNDARY_PROBE = "clone-coding-read-boundary-synthetic-marker";

function scriptedResponse(payload: string, task: CodingTask, request: number): { status: number; body: string; contentType: string } {
  if (payload.includes(BOUNDARY_PROBE)) throw new Error("a runtime file reached the model relay");
  const { stream, messages } = JSON.parse(payload) as { stream: boolean; messages: Array<{ role: string; content?: string }> };
  const [path, content] = Object.entries(task.reference)[0]!;
  const probe = { name: "read_file", arguments: JSON.stringify({ path: BOUNDARY_PROBE_PATH }) };
  const script = [probe, {
    name: "dispatch_task", arguments: JSON.stringify({
      objective: `Update ${path}.`, acceptanceCriteria: [`${path} contains the updated implementation.`],
      responsibility: "write", workerBrief: `Edit ${path} in the workspace and summarize the change.`,
    }),
  }, probe, { name: "write_file", arguments: JSON.stringify({ path, content }) }];
  const tool = script[request - 1];
  if (request === 2 || request === 4) {
    const result = messages.findLast((message) => message.role === "tool");
    // A source-scoped Worker refuses the same probe through its source-workspace gate.
    if (!/protected location|outside this evaluation workspace|outside the selected source workspace/.test(result?.content ?? "")) throw new Error("the model read probe was not refused");
  }
  const value = tool === undefined ? { content: "Change delivered." }
    : { tool_calls: [{ index: 0, id: `scripted-${request}`, type: "function", function: tool }] };
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const finish = tool === undefined ? "stop" : "tool_calls";
  if (!stream) {
    return { status: 200, contentType: "application/json", body: JSON.stringify({ choices: [{ message: value, finish_reason: finish }], usage }) };
  }
  const events = [{ choices: [{ delta: value, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: finish }] }, { choices: [], usage }];
  return { status: 200, contentType: "text/event-stream", body: `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n` };
}

async function relayRequest(options: AgentOptions, payload: string, signal: AbortSignal): Promise<{ status: number; body: string; contentType?: string }> {
  if (Buffer.byteLength(payload) > MESSAGE_LIMIT) throw new Error("model request exceeded the size limit");
  const body = JSON.parse(payload) as { model?: string; max_tokens?: number };
  if (body.model !== options.model) throw new Error("the runtime requested a different model");
  body.max_tokens = Math.min(body.max_tokens ?? options.maxCompletionTokens, options.maxCompletionTokens);
  const apiKey = process.env.CLONE_AI_NATIVE_API_KEY?.trim();
  const response = await fetch(`${options.endpoint}/v1/chat/completions`, {
    method: "POST", redirect: "error", signal, body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
  });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader !== undefined) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MESSAGE_LIMIT) {
        await reader.cancel();
        throw new Error("model response exceeded the size limit");
      }
      chunks.push(value);
    }
  }
  const contentType = response.headers.get("content-type") ?? undefined;
  return { status: response.status, body: Buffer.concat(chunks).toString("utf8"), contentType };
}

function runContainer(args: string[], task: CodingTask, options: AgentOptions): Promise<AgentResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const requests = new Map<number, AbortController>();
    const providerErrors: string[] = [];
    let modelRequests = 0;
    let modelResponses = 0;
    let outcome: SampleOutcome | undefined;
    let error: string | undefined;
    let diagnostics = "";
    let timedOut = false;
    const put = (message: ToAgent): void => { if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`); };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs + 15_000);
    child.stdin.on("error", () => { /* The Docker exit supplies the diagnostic. */ });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics = `${diagnostics}${chunk}`.slice(-1_500); });
    lines.on("line", (line) => {
      if (!line.startsWith(RELAY_PREFIX)) return;
      if (Buffer.byteLength(line) > MESSAGE_LIMIT) {
        error = "agent evidence exceeded the size limit";
        child.kill("SIGKILL");
        return;
      }
      let message: FromAgent;
      try {
        message = JSON.parse(line.slice(RELAY_PREFIX.length)) as FromAgent;
      } catch {
        error = "agent container returned invalid evidence";
        child.kill("SIGKILL");
        return;
      }
      switch (message.kind) {
        case "result": outcome = message.outcome; return;
        case "error": error = message.message; return;
        case "abort": requests.get(message.id)?.abort(); return;
        case "request": {
          if (modelRequests >= options.maxCalls) {
            put({ kind: "response", id: message.id, error: "per-trial model call budget reached" });
            return;
          }
          const request = ++modelRequests;
          const controller = new AbortController();
          requests.set(message.id, controller);
          void Promise.resolve().then(() => options.model === SCRIPTED_MODEL
            ? scriptedResponse(message.body, task, request)
            : relayRequest(options, message.body, controller.signal)).then((response) => {
            if (response.status >= 200 && response.status < 300) modelResponses += 1;
            else providerErrors.push(`HTTP ${response.status}`);
            put({ kind: "response", id: message.id, ...response });
          }).catch(() => {
            if (!controller.signal.aborted) providerErrors.push("model relay request failed");
            put({ kind: "response", id: message.id, error: "model relay request failed" });
          }).finally(() => { requests.delete(message.id); });
        }
      }
    });
    child.on("error", (cause) => {
      clearTimeout(timer);
      lines.close();
      reject(cause);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      for (const controller of requests.values()) controller.abort();
      timedOut ||= code === 124 || outcome?.deadlineExceeded === true;
      const reason = error ?? (outcome === undefined ? `agent container exited ${code ?? signal}: ${diagnostics.trim().slice(-500)}` : undefined);
      resolve({ outcome, error: reason, timedOut, modelRequests, modelResponses, providerErrors });
    });
    put({ kind: "start", id: task.id, prompt: task.prompt, fixture: task.fixture, editable: task.editable, model: options.model, timeoutMs: options.timeoutMs });
  });
}

export async function isolatedAgent(repo: string, image: GraderIdentity, options: AgentOptions): Promise<CodingAgent> {
  const directory = await mkdtemp(join(tmpdir(), "clone-coding-agent-host-"));
  const mount = (source: string, target: string): string[] => ["--mount", `type=bind,source=${source},target=${target},readonly`];
  const policy = [
    "--rm", "-i", "--pull", "never", "--network", "none", "--read-only", "--init", "--user", "65534:65534",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "512m", "--cpus", "1",
    "--log-driver", "none",
    "--tmpfs", "/tmp:rw,size=128m,mode=1777", "--workdir", "/runtime", "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp",
    ...Object.entries(options.environment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    "--entrypoint", "/usr/bin/timeout",
  ];
  try {
    await chmod(directory, 0o755);
    await writeFile(join(directory, "package.json"), '{"type":"module"}\n', { mode: 0o644 });
    if (options.model === SCRIPTED_MODEL) await writeFile(join(directory, "coding-boundary-probe.txt"), BOUNDARY_PROBE, { mode: 0o644 });
    await Promise.all(["src", "node_modules"].map((name) => mkdir(join(directory, name), { mode: 0o755 })));
    for (const file of benchmarkFiles) {
      const destination = join(directory, "benchmark", file);
      await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
      await copyFile(join(repo, "benchmark", file), destination);
    }
    const versions = await Promise.all([
      ...benchmarkFiles.map((file) => readFile(join(directory, "benchmark", file)).then(digest)),
      readFile(new URL(import.meta.url)).then(digest), readFile(join(repo, "package-lock.json")).then(digest),
    ]);
    return {
      version: digest(JSON.stringify(versions)),
      async run(task) {
        const name = `clone-coding-agent-${randomUUID()}`;
        const hardDeadline = Math.ceil(options.timeoutMs / 1_000) + 5;
        const args = ["run", "--name", name, ...policy, ...mount(directory, "/runtime"),
          ...mount(join(repo, "src"), "/runtime/src"), ...mount(join(repo, "node_modules"), "/runtime/node_modules"),
          image.imageId, "--kill-after=2", String(hardDeadline), "/usr/local/bin/node", "--experimental-strip-types",
          "/runtime/benchmark/coding/agent-entry.ts"];
        const result = await runContainer(args, task, options).catch(async (error: unknown) => {
          await execFile("docker", ["rm", "-f", name], { timeout: 5_000 }).catch(() => undefined);
          throw error;
        });
        if (result.outcome === undefined) await execFile("docker", ["rm", "-f", name], { timeout: 5_000 }).catch(() => undefined);
        return result;
      },
      close: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
