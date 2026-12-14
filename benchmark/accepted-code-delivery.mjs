#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runMainAgentQuery } from "../src/application/run-main-query.ts";
import { defaultWorkerProfiles } from "../src/config/worker-settings.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";
import { agentExecSandboxProfile, agentExecServer } from "../src/integrations/agent-exec-mcp.ts";
import { createConfiguredAgentRegistry } from "../src/workers/configured-worker-registry.ts";

assert.equal(process.platform, "darwin", "This scenario exercises the macOS command sandbox.");
const started = performance.now();
const root = await mkdtemp(join(tmpdir(), "clone-accepted-delivery-"));
const workspace = await mkdtemp(join(root, "fixture-"));
const draft = join(workspace, "draft.mjs");
const acceptance = join(workspace, "accept.mjs");
const config = join(root, "agent-exec.json");
const profile = join(root, "agent-exec.sandbox");
const model = "clone-scripted-acceptance";
const origin = "http://accepted-delivery.invalid";
const profiles = defaultWorkerProfiles();
const executor = profiles.find((profile) => profile.enabled);
assert.ok(executor, "the runtime must have an enabled executor");
const originalFetch = globalThis.fetch;
const keys = ["CLONE_AI_MAIN_RUNTIME", "CLONE_AI_MAIN_MODEL", "CLONE_AI_NATIVE_MODEL", "CLONE_AI_NATIVE_BASE_URL", "CLONE_AI_MEMORY_MINING"];
const originalEnvironment = new Map(keys.map((key) => [key, process.env[key]]));
Object.assign(process.env, {
  CLONE_AI_MAIN_RUNTIME: "native", CLONE_AI_MAIN_MODEL: model,
  CLONE_AI_NATIVE_MODEL: model, CLONE_AI_NATIVE_BASE_URL: origin,
  CLONE_AI_MEMORY_MINING: "off",
});
let requests = 0;
let assembly;

function modelReply({ stream }, name, args, text) {
  const tool = name === undefined ? undefined : { index: 0, id: `scripted-${requests}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
  const message = tool === undefined ? { content: text } : { tool_calls: [tool] };
  const finish = tool === undefined ? "stop" : "tool_calls";
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (!stream) return Response.json({ choices: [{ message, finish_reason: finish }], usage });
  const events = [{ choices: [{ delta: message }] }, { choices: [{ delta: {}, finish_reason: finish }], usage }];
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

try {
  await writeFile(draft, "export const ready = false;\n");
  const independentCheck = "import { ready } from './draft.mjs';\nprocess.exitCode = ready ? 0 : 7;\n";
  await writeFile(acceptance, independentCheck);
  await writeFile(profile, agentExecSandboxProfile(workspace));
  await writeFile(config, JSON.stringify({ workspace, sandboxProfile: profile, commands: [{ name: "test", argv: [process.execPath, "accept.mjs"] }] }));
  const serverPath = fileURLToPath(new URL("../src/mcp/agent-exec-server.ts", import.meta.url));
  await writeFile(join(root, "mcp.json"), JSON.stringify({ servers: [agentExecServer({ workspace, serverPath, configPath: config })] }));

  let faultyDelivery = true;
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), `${origin}/v1/chat/completions`, "all model calls use the in-process stub");
    const request = JSON.parse(options.body);
    assert.equal(request.model, model);
    requests++;
    const tools = request.tools.map((tool) => tool.function.name);
    const last = request.messages.at(-1);
    if (tools.includes("propose_work_plan")) {
      if (last.role === "tool") return modelReply(request, undefined, undefined, "The acceptance run is queued.");
      assert.match(request.messages.find((message) => message.role === "system")?.content ?? "", /Kernel acceptance can execute these named sandbox checks: test/);
      return modelReply(request, "propose_work_plan", {
        summary: "Deliver the draft readiness flag",
        deliverableStepId: "deliver",
        steps: [{
          id: "deliver", title: "Deliver the readiness flag", instructions: "Deliver the requested source.",
          workerBrief: `Write the requested readiness state to ${draft}.`, risk: "reversible_write",
          agentId: executor.id, requiredCapabilities: ["filesystem_write"],
          scopes: [{ domain: "files", resource: draft, access: "write" }],
          acceptanceCriteria: ["Approved check: test"],
        }],
      });
    }
    if (last.role === "tool") return modelReply(request, undefined, undefined, "The requested source was written.");
    return modelReply(request, "write_file", { path: draft, content: `export const ready = ${!faultyDelivery};\n` });
  };

  assembly = await createRuntimeAssembly({ dataDirectory: root, workspacePath: workspace });
  const registry = await createConfiguredAgentRegistry(profiles, { dataDirectory: root, workspacePath: workspace });
  const outcomes = [];
  for (const shouldPass of [false, true]) {
    faultyDelivery = !shouldPass;
    const turn = await runMainAgentQuery(root, `Set the readiness flag to true in ${draft} and verify the result.`, { workspacePath: workspace, auditHome: join(root, "audit"), signal: AbortSignal.timeout(15_000) });
    assert.equal(turn.error, undefined, turn.error);
    assert.equal(turn.newRuns.length, 1, turn.reply);
    assert.ok(turn.newRuns[0].planId, "the Main Agent's plan must be accepted");
    await assembly.runtime.refresh();
    const result = await assembly.runtime.execute(turn.newRuns[0].id, registry);
    assert.equal(result.status, shouldPass ? "completed" : "failed", JSON.stringify(result));
    assert.match(result.verification.summary, shouldPass ? /test exited 0/ : /test exited 7/);
    assert.equal(await readFile(acceptance, "utf8"), independentCheck);
    assert.equal(await readFile(draft, "utf8"), `export const ready = ${shouldPass};\n`);
    outcomes.push(result.status);
  }
  console.log(JSON.stringify({ fixture: "accepted-code-delivery", outcomes, requests, elapsedMs: Math.round(performance.now() - started) }));
} finally {
  assembly?.close();
  globalThis.fetch = originalFetch;
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
}
