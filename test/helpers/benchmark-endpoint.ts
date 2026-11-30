/**
 * An in-process OpenAI-compatible endpoint for the benchmark tests, plus a
 * launcher for `benchmark/main-agent.ts` as a subprocess.
 *
 * The server listens on port 0 (never a fixed port, never the real endpoint)
 * and answers `/v1/chat/completions` with a server-sent stream. Each request
 * consumes one outcome from a plan: `pass` streams a visible reply, `fail`
 * streams an empty reply (a completed call that cannot pass a task), and
 * `error` answers 400 the way a gateway rejects a model id (a client error,
 * which the loop does not retry). Every request body is kept so a test can
 * read what the runtime actually sent.
 *
 * 供基准测试使用的进程内 OpenAI 兼容端点，以及以子进程方式启动
 * `benchmark/main-agent.ts` 的启动器。
 *
 * 服务器监听 0 端口（从不用固定端口，也从不碰真实端点），用 SSE 流应答
 * `/v1/chat/completions`。每个请求从计划中消耗一个结果：`pass` 流式返回可见回复，`fail`
 * 流式返回空回复（一次已完成但无法通过任务的调用），`error` 像网关拒绝模型 id 那样返回
 * 400（客户端错误，循环不会重试）。每个请求体都被保留，测试因此能读到运行时实际发送的
 * 内容。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Outcome = "pass" | "fail" | "error";

export interface FakeEndpoint {
  baseUrl: string;
  /** Request bodies in arrival order. 按到达顺序排列的请求体。 */
  requests: Array<Record<string, unknown>>;
  /** Replace the plan the next requests draw from. 替换后续请求所要抽取的计划。 */
  setPlan(plan: readonly Outcome[]): void;
  close(): Promise<void>;
}

export async function startFakeEndpoint(plan: readonly Outcome[] = []): Promise<FakeEndpoint> {
  let queue = [...plan];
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
      requests.push(JSON.parse(raw) as Record<string, unknown>);
      const outcome = queue.shift() ?? "pass";
      if (outcome === "error") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "model `fake-model` is not served by this gateway", type: "invalid_request_error" } }));
        return;
      }
      const content = outcome === "pass" ? "收到" : "";
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake endpoint did not bind a port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setPlan(next: readonly Outcome[]): void {
      queue = [...next];
    },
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
