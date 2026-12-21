#!/usr/bin/env node
// Run one prompt through Clone AI's own runtime in a workspace; used by the
// UI and persistence runners as `--agent clone-ai`.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runMainAgentQuery } from "../../src/application/run-main-query.ts";
import { prepareCloneHome, resolveClonePaths } from "../../src/config/clone-home.ts";
import { createRuntimeAssembly } from "../../src/core/runtime-factory.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const workspace = flag("workspace");
const prompt = flag("prompt");
const model = flag("model");
const effort = flag("effort", "high") ?? "high";
const timeoutMs = Number(flag("timeout-ms", "240000"));
const givenHome = flag("home");
if (workspace === undefined || prompt === undefined || model === undefined) {
  console.error("usage: run-task.ts --workspace DIR --prompt TEXT --model ID [--effort high] [--home DIR] [--timeout-ms N]");
  process.exit(2);
}
process.env.CLONE_AI_MAIN_RUNTIME = "native";
process.env.CLONE_AI_MAIN_MODEL = model;
process.env.CLONE_AI_NATIVE_MODEL = model;
process.env.CLONE_AI_NATIVE_BASE_URL = process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425";
process.env.CLONE_AI_MAIN_EFFORT = effort;
process.env.CLONE_AI_NATIVE_REASONING_EFFORT = effort;

const home = givenHome ?? await mkdtemp(join(tmpdir(), "clone-ai-task-home-"));
await mkdir(home, { recursive: true });
await prepareCloneHome(resolveClonePaths({ dataDirectory: home }));
const built = await createRuntimeAssembly({ dataDirectory: home, workspacePath: workspace });
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), timeoutMs);
try {
  const result = await runMainAgentQuery(home, prompt, { source: "companion", workspacePath: workspace, signal: controller.signal });
  if (result.reply) process.stdout.write(result.reply);
  if (result.error) { console.error(result.error); process.exitCode = 1; }
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  built.close();
  if (givenHome === undefined) await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
}
