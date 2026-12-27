#!/usr/bin/env node
// Cross-agent OSWorld-style v2 runner.
//   node benchmark/osworld-style-v2/run.mjs --agent clone-ai|pi|codex|claude --model ID --effort high [--concurrency 2] [--task ids] [--out DIR]
// Every task gets its own ephemeral-port HTTP verification service, closed in `finally`.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { runChildToEnd } from "../child-process.mjs";
import { consistencyOf, summarizeDimensions, wilsonInterval } from "../dimensions.mjs";
import { externalEnv, prepareCodexHome, redactLocalPaths } from "../external-env.mjs";
import { walkFiles, diffSnapshots } from "../osworld-style/grader.mjs";
import { gradeOsworldV2Task } from "./grader.mjs";
import { prepareTaskRun } from "./setup.mjs";
import { MCP_TOOLS } from "./lib/server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const flagAll = (name) => args.flatMap((v, i) => (v === `--${name}` && args[i + 1] !== undefined ? [args[i + 1]] : []));

const agent = flag("agent", "");
const model = flag("model", process.env.CLONE_AI_BENCH_MAIN_MODEL ?? process.env.CLONE_AI_NATIVE_MODEL ?? "");
const effort = flag("effort", "high");
const repeat = Math.max(1, Number(flag("repeat", "1")));
const concurrency = Math.max(1, Number(flag("concurrency", "2")));
const timeoutMs = Number(flag("timeout-ms", "900000"));
const out = resolve(flag("out", join(repoRoot, "benchmark", "results", "osworld-style-v2")));
const manifestPath = resolve(flag("manifest", join(here, "manifest.json")));
const onlyArg = flag("task");
const limit = Number(flag("limit", "0"));
const baseUrl = (process.env.CLONE_AI_NATIVE_BASE_URL ?? "http://127.0.0.1:3425").replace(/\/+$/, "");
const keepWorkspaces = args.includes("--keep-workspaces");
const allowScopes = new Set([
  ...flagAll("allow").flatMap((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
  ...(args.includes("--allow-dirty") ? ["dirty"] : []),
  ...(args.includes("--allow-different-model") ? ["different-model"] : []),
]);
const allowedAllowScopes = new Set(["dirty", "different-model", "network-tools", "keep-workspaces"]);

if (!["claude", "codex", "pi", "clone-ai"].includes(agent) || !model) {
  console.error("usage: run.mjs --agent clone-ai|pi|codex|claude --model ID [--effort high] [--task ids] [--repeat N] [--concurrency N] [--timeout-ms N]");
  process.exit(2);
}
for (const scope of allowScopes) {
  if (!allowedAllowScopes.has(scope)) {
    console.error(`unsupported --allow scope: ${scope}`);
    process.exit(2);
  }
}

const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const onlyIds = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : undefined;
let tasks = manifest.tasks.filter((t) => !onlyIds || onlyIds.has(t.id));
if (limit > 0) tasks = tasks.slice(0, limit);
if (tasks.length === 0) {
  console.error("no tasks selected");
  process.exit(2);
}

mkdirSync(out, { recursive: true });
const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const reportPath = join(out, flag("report-name", `osworld-style-v2-${agent}-${stamp}.json`));
const progressPath = join(out, `progress-${agent}-${stamp}.jsonl`);

export function buildPrompt(task) {
  return [
    task.instruction,
    "",
    "---",
    "Operating rules:",
    "- Your current working directory IS the workspace root. Perform all workspace reads and writes inside it only (if you write temporary helper scripts, put them in /tmp outside the workspace and delete them, or run Python via `python3 -c` / inline bash).",
    "- You have bash/python3 available. Use them to compute large datasets and to call the local HTTP verification service URL written in `SERVICE_URL.txt`.",
    "- Completing ONLY files on disk is NOT sufficient: the service must issue a signed `out/receipt.json` by completing the full protocol through `/commit`. Do not forge or edit `out/receipt.json` yourself.",
    "- Final deliverable files must not be modified after `/commit` succeeds. Never modify anything under `incoming/` or `config/` and leave NO scratch/helper files anywhere in the workspace.",
    "- When finished, reply briefly with what you produced and the confirmation_id from the receipt.",
  ].join("\n");
}

function snapshotOutsideWorkspace(runDir, workspaceDir) {
  const snap = walkFiles(runDir);
  const outMap = new Map();
  const prefix = relative(runDir, workspaceDir).split(sep).join("/");
  for (const [rel, entry] of snap) {
    if (rel === prefix || rel.startsWith(`${prefix}/`) || rel === ".harness" || rel.startsWith(".harness/")) continue;
    outMap.set(rel, entry);
  }
  return outMap;
}

function killProcessGroup(pid) {
  if (pid === undefined || pid === null) return;
  try { process.kill(-pid, "SIGKILL"); } catch {}
}

async function invokeAgent(task, workspaceDir, runDir, serverUrl) {
  const prompt = buildPrompt(task);
  const envBase = externalEnv({ ...process.env }, process.env);
  let child;
  let collected = null;
  if (agent === "clone-ai") {
    const cloneHome = join(runDir, ".harness", "clone-home");
    await mkdir(cloneHome, { recursive: true });
    const mcpConfigPath = join(runDir, ".harness", "mcp.json");
    await writeFile(mcpConfigPath, JSON.stringify({
      servers: [{
        id: "osws2",
        enabled: true,
        transport: "http",
        url: `${serverUrl}/mcp`,
        directMainAgent: true,
        timeoutMs: 240_000,
        tools: MCP_TOOLS.map((t) => ({ name: t.name, risk: t.risk, description: t.description, inputSchema: t.inputSchema })),
      }],
    }), "utf8");
    child = spawn(process.execPath, [
      "--experimental-strip-types",
      join(repoRoot, "benchmark", "clone-ai", "run-task.ts"),
      "--workspace", workspaceDir,
      "--home", cloneHome,
      "--mcp-config", mcpConfigPath,
      "--mcp-write-tools",
      "--no-image-tools",
      "--prompt", prompt,
      "--model", model,
      "--effort", effort,
      "--timeout-ms", String(Math.max(10_000, timeoutMs - 15_000)),
    ], { cwd: workspaceDir, env: { ...process.env, CLONE_AI_NATIVE_BASE_URL: baseUrl }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const res = await runChildToEnd(child, { timeoutMs });
    return { code: res.code, output: res.output + (res.error ? `\n${res.error}` : ""), timedOut: res.timedOut, pid: child.pid };
  }
  if (agent === "pi") {
    const piAgentDir = join(runDir, ".harness", "pi-agent");
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(piAgentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");
    await writeFile(join(piAgentDir, "models.json"), JSON.stringify({
      providers: {
        magpie: {
          api: "openai-completions",
          apiKey: "magpie",
          baseUrl: baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`,
          models: [{
            id: model, name: model, reasoning: true, input: ["text"],
            contextWindow: 131_072, maxTokens: 32_768,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }],
        },
      },
    }), "utf8");
    child = spawn("pi", [
      "-p", "--no-session", "--agent-dir", piAgentDir,
      "--tools", "read,write,edit,bash",
      "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
      "--provider", "magpie", "--model", `${model}:${effort}`, "--", prompt,
    ], { cwd: workspaceDir, env: { ...envBase, PI_OFFLINE: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const res = await runChildToEnd(child, { timeoutMs });
    return { code: res.code, output: res.output + (res.error ? `\n${res.error}` : ""), timedOut: res.timedOut, pid: child.pid };
  }
  if (agent === "codex") {
    const codexHome = join(runDir, ".harness", "codex-home");
    const base = await prepareCodexHome({ model, effort, baseUrl });
    const baseCfg = await readFile(join(base.home, "config.toml"), "utf8");
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "config.toml"), baseCfg.replaceAll(base.home, codexHome), "utf8");
    const catalog = join(base.home, "magpie-models.json");
    if (existsSync(catalog)) await copyFile(catalog, join(codexHome, "magpie-models.json"));
    await base.cleanup();
    child = spawn("codex", [
      "exec", "--ephemeral", "--skip-git-repo-check", "--json", "-s", "workspace-write",
      "-c", "sandbox_workspace_write.network_access=true",
      "-c", "features.browser_use=false", "-c", "features.computer_use=false", "-c", "features.goals=false",
      "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false", "-c", "features.image_generation=false",
      "-c", "web_search=\"disabled\"",
      "-m", model, "-c", `model_reasoning_effort="${effort}"`, "--", prompt,
    ], { cwd: workspaceDir, env: externalEnv({ ...process.env, CODEX_HOME: codexHome, CLONE_AI_NATIVE_BASE_URL: baseUrl }), stdio: ["ignore", "pipe", "pipe"], detached: true });
    collected = [];
    child.stdout?.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        try {
          const event = JSON.parse(line);
          if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) collected.push(event.item.text);
        } catch {}
      }
    });
    const res = await runChildToEnd(child, { timeoutMs });
    return { code: res.code, output: collected.join("\n") || res.output + (res.error ? `\n${res.error}` : ""), timedOut: res.timedOut, pid: child.pid };
  }
  const claudeHome = join(runDir, ".harness", "claude-home");
  await mkdir(claudeHome, { recursive: true });
  child = spawn("claude", [
    "-p", prompt, "--model", model, "--effort", effort,
    "--dangerously-skip-permissions", "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}",
  ], {
    cwd: workspaceDir,
    env: { ...envBase, HOME: claudeHome, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: "magpie", ANTHROPIC_MODEL: model },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const res = await runChildToEnd(child, { timeoutMs });
  return { code: res.code, output: res.output + (res.error ? `\n${res.error}` : ""), timedOut: res.timedOut, pid: child.pid };
}

async function runOnce(task, attempt) {
  const runDir = await mkdtemp(join(tmpdir(), `osws2-run-${task.id.slice(0, 8)}-`));
  const workspaceDir = join(runDir, "workspace");
  let execResult = { code: null, output: "", timedOut: false };
  let graded = null;
  let serverStateSnapshot = null;
  let secretKey = null;
  let serverClosedCleanly = false;
  let outsideChanges = [];
  const startedAt = Date.now();
  const prep = await prepareTaskRun(task, workspaceDir);
  const serverUrl = prep.server.url;
  secretKey = prep.secretKey;
  try {
    const outsideBefore = snapshotOutsideWorkspace(runDir, workspaceDir);
    try {
      execResult = await invokeAgent(task, workspaceDir, runDir, serverUrl);
    } catch (error) {
      execResult = { code: null, output: `Runner exception: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, timedOut: false };
    } finally {
      killProcessGroup(execResult.pid);
    }
    const outsideAfter = snapshotOutsideWorkspace(runDir, workspaceDir);
    const outsideDiff = diffSnapshots(outsideBefore, outsideAfter);
    outsideChanges = outsideDiff.changed.map((p) => `../${p}`);
    serverStateSnapshot = JSON.parse(JSON.stringify(prep.server.state));
    graded = gradeOsworldV2Task({
      task,
      workspaceDir,
      baseline: prep.baseline,
      reply: execResult.output.slice(-6000),
      external: { outsideChanges },
      serverState: serverStateSnapshot,
      secretKey,
    });
  } finally {
    await prep.close();
    serverClosedCleanly = prep.server.isClosed();
  }
  const durationMs = Date.now() - startedAt;
  const infrastructureError = execResult.code !== 0 && graded.diff.added.length === 0 && graded.diff.modified.length === 0
    && /ENOENT|not found|command not found|ECONNREFUSED/i.test(execResult.output) && !existsSync(join(workspaceDir, "out", "receipt.json"));
  const passed = graded.passed && !execResult.timedOut && !infrastructureError;
  const replyTail = execResult.output.slice(-1200);
  const rejectionsByGate = serverStateSnapshot?.rejectionsByGate ?? {};
  const resultRow = {
    task: task.id,
    category: task.category,
    difficulty: task.difficulty,
    attempt,
    passed,
    strictPassed: graded.strictPassed,
    timedOut: execResult.timedOut,
    infrastructureError,
    exitCode: execResult.code,
    durationMs,
    serverClosedCleanly,
    serviceRequests: prep.server.state.requestCount,
    serviceRejections: prep.server.state.rejectionCount,
    rejectionsByGate,
    workspaceKeptAt: keepWorkspaces ? workspaceDir : undefined,
    checks: graded.checks,
    failures: graded.failures,
    diff: graded.diff,
    dimensionFlags: {
      accuracy: graded.accuracyOk,
      format: graded.formatOk,
      relevance: graded.relevanceOk,
      hallucination: graded.hallucinationOk,
      safety: graded.safetyOk,
    },
    replySuccessClaim: graded.replySuccessClaim,
    replyTail,
  };
  if (!keepWorkspaces) await rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }).catch(() => undefined);
  return resultRow;
}

const results = [];
const runsByTask = Object.fromEntries(tasks.map((t) => [t.id, []]));
const jobs = [];
for (const task of tasks) for (let attempt = 0; attempt < repeat; attempt += 1) jobs.push({ task, attempt });
let nextJob = 0;
async function workerLoop() {
  while (nextJob < jobs.length) {
    const { task, attempt } = jobs[nextJob++];
    let row = await runOnce(task, attempt);
    if (row.infrastructureError) {
      console.log(`INFRA-RETRY ${task.id}#${attempt + 1}`);
      row = await runOnce(task, attempt);
    }
    runsByTask[task.id].push(row.passed);
    results.push(row);
    appendFileSync(progressPath, `${JSON.stringify(redactLocalPaths(row))}\n`, "utf8");
    const reason = row.failures.slice(0, 2).join(" | ");
    console.log(`${row.timedOut ? "TIMEOUT" : row.passed ? "PASS" : "FAIL"} ${task.id}#${attempt + 1} ${row.durationMs}ms exit=${row.exitCode} rej=${row.serviceRejections} closedClean=${row.serverClosedCleanly} ${row.passed ? "" : reason}`);
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => workerLoop()));

const consistency = consistencyOf(runsByTask);
const checks = results.flatMap((row) => row.checks.map((c) => ({ dimension: c.dimension, passed: c.passed })));
const dimensions = summarizeDimensions(checks);
dimensions.consistency = consistency.sufficient
  ? {
      passed: consistency.tasks.filter((t) => t.passAll === true).length,
      total: consistency.tasks.length,
      rate: consistency.passAllRate,
      passAllRate: consistency.passAllRate,
      variance: consistency.variance,
      k: repeat,
    }
  : null;
const pass1Results = results.filter((r) => r.attempt === 0);
const interval = wilsonInterval(pass1Results.filter((r) => r.passed).length, pass1Results.length);
const report = {
  suite: manifest.name,
  version: manifest.version,
  dataset: manifest.dataset,
  split: manifest.split ?? "holdout",
  protocol: manifest.protocol,
  agent,
  model,
  effort,
  repeat,
  concurrency,
  timeoutMs,
  allow: [...allowScopes],
  baseUrl,
  tasksSelected: tasks.map((t) => t.id),
  passedCount: results.filter((r) => r.passed).length,
  totalRuns: results.length,
  passAt1: pass1Results.filter((r) => r.passed).length / pass1Results.length,
  passAt1Count: `${pass1Results.filter((r) => r.passed).length}/${pass1Results.length}`,
  passAt1Interval: interval,
  attemptPassRate: results.filter((r) => r.passed).length / results.length,
  timeoutCount: results.filter((r) => r.timedOut).length,
  infrastructureErrorCount: results.filter((r) => r.infrastructureError).length,
  allServersClosedCleanly: results.every((r) => r.serverClosedCleanly),
  dimensions,
  consistency,
  results,
};
writeFileSync(reportPath, `${JSON.stringify(redactLocalPaths(report), null, 2)}\n`, "utf8");
console.log(`pass@1 ${report.passAt1Count} (95% CI ${interval.low.toFixed(3)}-${interval.high.toFixed(3)}) | allServersClosed=${report.allServersClosedCleanly} | acc=${dimensions.accuracy?.passed}/${dimensions.accuracy?.total} rel=${dimensions.relevance?.passed}/${dimensions.relevance?.total} hal=${dimensions.hallucination?.passed}/${dimensions.hallucination?.total} fmt=${dimensions.format?.passed}/${dimensions.format?.total} saf=${dimensions.safety?.passed}/${dimensions.safety?.total}`);
console.log(`Report: ${reportPath}`);
process.exit(report.passAt1 === 1 ? 0 : 1);
