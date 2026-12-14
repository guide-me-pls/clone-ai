import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { restrictProcessWorkspace } from "../../src/authority/scope.ts";
import { runOwnerSample, type SampleOutcome } from "../owner/run.ts";
import { writeFiles, type Files } from "./dataset.ts";

export const RELAY_ORIGIN = "http://coding-model.invalid";
export const RELAY_PREFIX = "[clone-coding] ";

interface Start {
  kind: "start";
  id: string;
  prompt: string;
  fixture: Files;
  editable: string[];
  model: string;
  timeoutMs: number;
}

interface Reply {
  kind: "response";
  id: number;
  status?: number;
  body?: string;
  contentType?: string;
  error?: string;
}

export type ToAgent = Start | Reply;
export type FromAgent =
  | { kind: "request"; id: number; body: string }
  | { kind: "abort"; id: number }
  | { kind: "result"; outcome: SampleOutcome }
  | { kind: "error"; message: string };

function send(message: FromAgent): void {
  process.stdout.write(`${RELAY_PREFIX}${JSON.stringify(message)}\n`);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map<number, (reply: Reply) => void>();
  let nextId = 0;
  const start = new Promise<Start>((resolve, reject) => {
    lines.on("close", () => {
      reject(new Error("the evaluator closed the model relay"));
      for (const [id, receive] of pending) receive({ kind: "response", id, error: "model relay closed" });
    });
    lines.on("line", (line) => {
      const message = JSON.parse(line) as ToAgent;
      if (message.kind === "start") resolve(message);
      else pending.get(message.id)?.(message);
    });
  });
  globalThis.fetch = async (input, options) => {
    const path = String(input);
    if (path !== `${RELAY_ORIGIN}/v1/chat/completions` || options?.method !== "POST" || typeof options.body !== "string") {
      throw new Error("this benchmark only relays provider chat completions");
    }
    const signal = options.signal;
    signal?.throwIfAborted();
    const requestId = ++nextId;
    return new Promise<Response>((resolve, reject) => {
      const abort = (): void => {
        pending.delete(requestId);
        send({ kind: "abort", id: requestId });
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      pending.set(requestId, (reply) => {
        signal?.removeEventListener("abort", abort);
        pending.delete(requestId);
        if (reply.error !== undefined) reject(new Error(reply.error));
        else resolve(new Response(reply.body, { status: reply.status, headers: { "content-type": reply.contentType ?? "text/plain" } }));
      });
      send({ kind: "request", id: requestId, body: options.body as string });
    });
  };
  try {
    const job = await start;
    const outcome = await runOwnerSample({
      id: job.id, fixture: job.id, title: job.id, prompt: job.prompt, area: "B", smoke: false, git: true,
      check: { kind: "repo-change", only: job.editable },
    }, {
      model: job.model, baseUrl: RELAY_ORIGIN, timeoutMs: job.timeoutMs, questionGraceMs: 1_000,
      async prepareFixture(workspacePath) {
        await writeFiles(workspacePath, job.fixture);
        await writeFile(join(workspacePath, "commits.json"), '[{"message":"Benchmark starting point"}]\n');
        restrictProcessWorkspace(workspacePath);
      },
    });
    send({ kind: "result", outcome });
  } finally {
    lines.close();
    process.stdin.unref();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    send({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  });
}
