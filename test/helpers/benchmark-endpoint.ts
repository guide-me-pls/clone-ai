/**
 * An in-process OpenAI-compatible endpoint for the benchmark tests, plus a
 * launcher for `benchmark/main-agent.ts` as a subprocess.
 *
 * The server listens on port 0 (never a fixed port, never the real endpoint)
 * and answers `/v1/chat/completions`. The Main Agent asks with `stream: true`
 * and gets a server-sent stream; a worker asks with `stream: false` and gets
 * the same answer as one JSON body. Each request consumes one outcome from a
 * plan, in arrival order whichever side asked: `pass` streams a visible reply,
 * `fail` an empty reply (a completed call that cannot pass a task), `error`
 * answers 400 the way a gateway rejects a model id (a client error, which the
 * loop does not retry), and a `ScriptedToolCall` returns one tool call the
 * way a provider does, so a turn — or a worker draining a proposed run — can
 * be driven into a tool without a model. Every request body is kept so a test
 * can read what the runtime actually sent.
 *
 * 供基准测试使用的进程内 OpenAI 兼容端点，以及以子进程方式启动
 * `benchmark/main-agent.ts` 的启动器。
 *
 * 服务器监听 0 端口（从不用固定端口，也从不碰真实端点），应答 `/v1/chat/completions`。
 * Main Agent 以 `stream: true` 请求，得到 SSE 流；Worker 以 `stream: false` 请求，得到
 * 同样内容的单个 JSON 体。每个请求按到达顺序从计划中消耗一个结果，不分是哪一方请求：
 * `pass` 返回可见回复，`fail` 返回空回复（一次已完成但无法通过任务的调用），`error`
 * 像网关拒绝模型 id 那样返回 400（客户端错误，循环不会重试），`ScriptedToolCall` 则按
 * Provider 的方式返回一次工具调用，使一个回合——或排空提案 Run 的 Worker——无需模型就能
 * 被驱动到工具上。每个请求体都被保留，测试因此能读到运行时实际发送的内容。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** One tool call the fake model makes: the tool's name and its arguments, as the runtime parses them. 假模型发出的一次工具调用：工具名及其参数，与运行时解析出来的一致。 */
export interface ScriptedToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

export type Outcome = "pass" | "fail" | "error" | ScriptedToolCall;

/**
 * Outcomes split by the side that asks: the Main Agent, and the worker a
 * dispatch or drained proposal starts. A shared FIFO mixes two independent
 * conversations: a worker's follow-up request can take the Main Agent's next
 * scripted tool call (or the reverse), so a cell passes or fails by timing.
 *
 * 按提问方拆开的结果：Main Agent，以及派发或排空提案所启动的 Worker。共享 FIFO
 * 会把两段独立对话混在一起：Worker 的后续请求可能拿走 Main Agent 下一个脚本化
 * 工具调用（反之亦然），于是同一个格会随调度时序通过或失败。
 */
export interface SplitPlan {
  main: readonly Outcome[];
  worker: readonly Outcome[];
}

export type Plan = readonly Outcome[] | SplitPlan;

/** The usage block every streamed answer ends with. 每个流式回答结尾的 usage 块。 */
const USAGE = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };

export interface FakeEndpoint {
  baseUrl: string;
  /** Request bodies in arrival order. 按到达顺序排列的请求体。 */
  requests: Array<Record<string, unknown>>;
  /** Replace the plan the next requests draw from. 替换后续请求所要抽取的计划。 */
  setPlan(plan: Plan): void;
  close(): Promise<void>;
}

export async function startFakeEndpoint(plan: Plan = []): Promise<FakeEndpoint> {
  let shared: Outcome[] = [];
  let main: Outcome[] = [];
  let worker: Outcome[] = [];
  let split = false;
  const setPlan = (next: Plan): void => {
    split = !Array.isArray(next);
    if (split) {
      const routes = next as SplitPlan;
      shared = [];
      main = [...routes.main];
      worker = [...routes.worker];
    } else {
      shared = [...next as readonly Outcome[]];
      main = [];
      worker = [];
    }
  };
  setPlan(plan);
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404);
      response.end();
      return;
    }
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push(body);
      const messages = Array.isArray(body.messages) ? body.messages as Array<Record<string, unknown>> : [];
      // The memory miner is an auxiliary one-message call, not either side of
      // the cell; it must not consume a scripted worker outcome.
      // 记忆挖掘器是单消息的辅助调用，不属于格的两侧；它不能消耗脚本化的 Worker 结果。
      const outcome = split
        ? body.stream === true
          ? main.shift() ?? "pass"
          : messages.length === 1
            ? "pass"
            : worker.shift() ?? "pass"
        : shared.shift() ?? "pass";
      if (outcome === "error") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "model `fake-model` is not served by this gateway", type: "invalid_request_error" } }));
        return;
      }
      if (body.stream === true) {
        // The Main Agent's client: a server-sent stream.
        // Main Agent 的客户端：SSE 流。
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (typeof outcome === "object") {
          // A tool call as a provider streams it: the call in the first
          // chunk, the finish reason in the next, then usage and [DONE]. The
          // runtime joins the fragments by index and parses the arguments
          // string.
          // 一次按 Provider 流式输出方式的工具调用：第一个块带调用，下一块带结束原因，
          // 然后是 usage 与 [DONE]。运行时按 index 拼接片段，并解析参数字符串。
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: outcome.tool, arguments: JSON.stringify(outcome.arguments) } }] }, finish_reason: null }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        } else {
          const content = outcome === "pass" ? "收到" : "";
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        response.write(`data: ${JSON.stringify({ choices: [], usage: USAGE })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      // A worker's client asks for one JSON body; the same outcome in that shape.
      // Worker 的客户端要的是单个 JSON 体；同样的结果换成这种形状。
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [typeof outcome === "object"
          ? {
            message: { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: outcome.tool, arguments: JSON.stringify(outcome.arguments) } }] },
            finish_reason: "tool_calls",
          }
          : { message: { role: "assistant", content: outcome === "pass" ? "收到" : "" }, finish_reason: "stop" }],
        usage: USAGE,
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake endpoint did not bind a port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setPlan,
    close(): Promise<void> {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const runner = join(repositoryRoot, "benchmark", "main-agent.ts");

export interface RunnerResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The record file the runner wrote, when it wrote one. 运行器写出的记录文件（如果写了）。 */
  reportPath: string | undefined;
}

export interface RunnerOptions {
  baseUrl: string;
  out: string;
  args?: string[];
  /** Environment for the child; the benchmark variables are set from `baseUrl` and a fake model. 子进程环境；基准变量由 `baseUrl` 与一个假模型设好。 */
  env?: NodeJS.ProcessEnv;
  /** Whether to pass `--allow-dirty` (default true). 是否传入 `--allow-dirty`（默认 true）。 */
  allowDirty?: boolean;
}

/**
 * Run `benchmark/main-agent.ts` to completion and return its exit code and
 * output. The environment starts from a copy of this process's with every
 * benchmark sampling variable removed, so a test that sets none is really
 * testing "nothing sent".
 * 完整运行 `benchmark/main-agent.ts` 并返回其退出码与输出。环境从本进程的副本开始，并移除所有
 * 基准采样变量，因此不设置任何变量的测试确实在测"什么都没发送"。
 */
export function runMainAgent(options: RunnerOptions): Promise<RunnerResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CLONE_AI_BENCH_TEMPERATURE;
  delete env.CLONE_AI_BENCH_SEED;
  delete env.CLONE_AI_MAIN_EFFORT;
  delete env.CLONE_AI_NATIVE_MODEL;
  env.CLONE_AI_BENCH_MAIN_MODEL = "fake-model";
  env.CLONE_AI_NATIVE_BASE_URL = options.baseUrl;
  Object.assign(env, options.env ?? {});
  const args = ["--experimental-strip-types", runner, "--out", options.out, ...(options.allowDirty === false ? [] : ["--allow-dirty"]), ...(options.args ?? [])];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repositoryRoot, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      const match = stdout.match(/^Report: (.+)$/m);
      resolve({ code: code ?? -1, stdout, stderr, reportPath: match === null ? undefined : match[1]! });
    });
  });
}
