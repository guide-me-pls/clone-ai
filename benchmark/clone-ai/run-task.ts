#!/usr/bin/env node
// Run one prompt through Clone AI's own runtime in a workspace; used by the
// UI and persistence runners as `--agent clone-ai`.
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

import { runMainAgentQuery } from "../../src/application/run-main-query.ts";
import { restrictProcessWorkspace } from "../../src/authority/scope.ts";
import { prepareCloneHome, resolveClonePaths } from "../../src/config/clone-home.ts";
import { createRuntimeAssembly } from "../../src/core/runtime-factory.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const flagAll = (name: string): string[] => args.flatMap((value, index) => value === `--${name}` && args[index + 1] !== undefined ? [args[index + 1]!] : []);
const workspace = flag("workspace");
const prompt = flag("prompt");
const model = flag("model");
const effort = flag("effort", "high") ?? "high";
const effortPolicy = flag("effort-policy", "fixed") === "auto" ? "auto" : "fixed";
const escalationEffort = flag("escalation-effort", "high") ?? "high";
const timeoutMs = Number(flag("timeout-ms", "240000"));
const givenHome = flag("home");
const tracePath = flag("trace");
const mcpConfigPath = flag("mcp-config");
const imageToolsEnabled = !args.includes("--no-image-tools");
const mcpWriteTools = args.includes("--mcp-write-tools");
const pixelOnly = args.includes("--pixel-only");
const mcpOnly = args.includes("--mcp-only");
const requestTag = flag("request-tag");
const imagePaths = flagAll("image");
if (workspace === undefined || prompt === undefined || model === undefined) {
  console.error("usage: run-task.ts --workspace DIR --prompt TEXT --model ID [--effort high] [--home DIR] [--timeout-ms N] [--image FILE]... [--no-image-tools] [--trace FILE]");
  process.exit(2);
}
// A benchmark task owns one temporary workspace. Restricting the process keeps
// model-facing reads and writes from resolving into the owner's home (an early
// persistence run wrote ~/MEMORY.md and leaked facts between scenarios).
// 一个基准任务只拥有一个临时工作区。限制进程可避免模型侧的读写落到所有者主目录
// （早期持久记忆运行写过 ~/MEMORY.md，让不同场景互相泄漏事实）。
restrictProcessWorkspace(workspace);
process.env.CLONE_AI_MAIN_RUNTIME = "native";
process.env.CLONE_AI_MAIN_MODEL = model;
process.env.CLONE_AI_NATIVE_MODEL = model;
process.env.CLONE_AI_NATIVE_BASE_URL = process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425";
process.env.CLONE_AI_MAIN_EFFORT = effort;
process.env.CLONE_AI_NATIVE_REASONING_EFFORT = effort;

const home = givenHome ?? await mkdtemp(join(tmpdir(), "clone-ai-task-home-"));
await mkdir(home, { recursive: true });
if (mcpConfigPath !== undefined) await copyFile(mcpConfigPath, join(home, "mcp.json"));
await prepareCloneHome(resolveClonePaths({ dataDirectory: home }));
const built = await createRuntimeAssembly({ dataDirectory: home, workspacePath: workspace });
const mimeFor = (path: string): string => {
  const extension = extname(path).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  if (extension === ".gif") return "image/gif";
  return "image/png";
};
const images = await Promise.all(imagePaths.map(async (path) => ({
  type: "image" as const,
  data: (await readFile(path)).toString("base64"),
  mimeType: mimeFor(path),
})));
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), timeoutMs);
const completedTools: Array<{ tool: string; isError?: boolean; denied?: boolean; durationMs?: number }> = [];
try {
  const result = await runMainAgentQuery(home, prompt, {
    source: "companion",
    workspacePath: workspace,
    auditHome: home,
    signal: controller.signal,
    onToolEvent: (event) => {
      if (event.phase === "completed") {
        completedTools.push({
          tool: event.tool,
          ...(event.isError === undefined ? {} : { isError: event.isError }),
          ...(event.denied === undefined ? {} : { denied: event.denied }),
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        });
      }
    },
    ...(imageToolsEnabled ? {} : { imageTools: false }),
    ...(mcpWriteTools ? { mcpWriteTools: true } : {}),
    ...(pixelOnly ? { pixelOnly: true } : {}),
    ...(mcpOnly ? { mcpOnly: true } : {}),
    ...(requestTag !== undefined ? { requestTag } : {}),
    ...(effortPolicy === "auto" ? { effortPolicy: "auto" as const, escalationEffort } : {}),
    ...(images.length > 0 ? { images } : {}),
  });
  if (result.reply) process.stdout.write(result.reply);
  if (result.error) { console.error(result.error); process.exitCode = 1; }
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  if (tracePath !== undefined) {
    await writeFile(tracePath, `${JSON.stringify({ tools: completedTools }, null, 2)}\n`, "utf8").catch(() => undefined);
  }
  built.close();
  if (givenHome === undefined) await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
}
