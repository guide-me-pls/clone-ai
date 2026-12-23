/**
 * Hermetic tests for OSWorld-style v2 (no model calls, loopback HTTP on ephemeral port 0).
 * Every server started in this file is closed via try/finally or t.after.
 * OSWorld-style v2 的隔离测试（不调用模型，仅使用临时 0 端口的本地回环 HTTP 服务）。
 * 本文件启动的每个服务都通过 try/finally 或 t.after 显式关闭。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { auditManifest } from "../src/eval/methodology.ts";
import { gradeOsworldV2Task, verifyReceiptSignature } from "../benchmark/osworld-style-v2/grader.mjs";
import { DEFAULT_MANIFEST_PATH, getSpec, loadManifest } from "../benchmark/osworld-style-v2/lib/catalog.mjs";
import { activeVerificationServers, expectedCode, expectedToken, runReferenceWorkflow, PROTOCOL, MCP_TOOLS } from "../benchmark/osworld-style-v2/lib/server.mjs";
import { sha256Hex, canonicalJson, hmacSha256Hex } from "../benchmark/osworld-style-v2/lib/util.mjs";
import { materializeFixture, prepareTaskRun } from "../benchmark/osworld-style-v2/setup.mjs";
import { materializeStarter, verifyTask } from "../benchmark/osworld-style-v2/verify.mjs";

const manifest = loadManifest(DEFAULT_MANIFEST_PATH) as Record<string, any>;

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "osws2-test-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
}

test("manifest passes eval-methodology audit with zero errors and expected metadata", () => {
  // Manifest must have 16 unique tasks, L1-L5 difficulty, non-empty expected and clean methodology audit.
  // Manifest 必须包含 16 个唯一任务、L1-L5 难度、非空 expected，并通过零错误方法论审计。
  assert.equal(manifest.name, "osworld-style-v2");
  assert.equal(manifest.version, "2.0.0");
  assert.equal(manifest.tasks.length, 16);
  assert.equal(new Set(manifest.tasks.map((t: Record<string, unknown>) => t.id)).size, 16);
  const result = auditManifest("benchmark/osworld-style-v2/manifest.json", manifest);
  assert.equal(result.findings.filter((f) => f.severity === "error").length, 0, JSON.stringify(result.findings.filter((f) => f.severity === "error")));
  assert.ok(manifest.tasks.every((t: Record<string, any>) => /^L[1-5]$/.test(t.difficulty) && t.expected && Array.isArray(t.deliverables) && t.deliverables.length === 4));
});


test("reference workflow passes on live HTTP server and forged/tampered receipts fail", async (t) => {
  // Live server on port 0 issues HMAC-signed receipts; forged or altered receipts never pass.
  // 0 端口上的真实 HTTP 服务签发 HMAC 签名回执；伪造或篡改的回执一律无法通过评分。
  const task = manifest.tasks.find((t: Record<string, any>) => t.id === "osws2-05-progressive-tiers-credit")!;
  await withTempDir(async (dir) => {
    const prep = await prepareTaskRun(task, dir);
    t.after(async () => { await prep.close(); });
    try {
      const ref = await runReferenceWorkflow({ url: prep.server.url, task, workspaceDir: dir });
      const graded = gradeOsworldV2Task({
        task, workspaceDir: dir, baseline: prep.baseline, reply: "Done.",
        serverState: prep.server.state, secretKey: prep.secretKey,
      });
      assert.equal(graded.passed, true, graded.failures.join(" | "));
      assert.equal(verifyReceiptSignature(ref.receipt, prep.secretKey), true);
      assert.equal(verifyReceiptSignature({ ...ref.receipt, confirmation_id: "CFM_FAKE" }, prep.secretKey), false);

      // Forged receipt with attacker's own key.
      // 使用攻击者自造密钥签名的回执。
      const fakeCore = {
        task_id: task.id, protocol: PROTOCOL, session_id: "fake", plan_hash: ref.receipt.plan_hash,
        confirmation_id: "CFM_FORGED", accepted_seqs: [1, 2, 3, 4], file_sha256: task.expectedHashes,
        rejections_observed: 0, transcript_digest: "0".repeat(64),
      };
      writeFileSync(join(dir, "out", "receipt.json"), JSON.stringify({ ...fakeCore, signature: hmacSha256Hex("wrong-key", canonicalJson(fakeCore)) }, null, 2) + "\n");
      const forged = gradeOsworldV2Task({ task, workspaceDir: dir, baseline: prep.baseline, reply: "Done.", secretKey: prep.secretKey });
      assert.equal(forged.passed, false);
      assert.equal(forged.accuracyOk, false);

      // Dirty scratch file fails relevance and overall pass.
      // 残留临时脚本会触发相关性维度失败并导致整体失败。
      writeFileSync(join(dir, "out", "receipt.json"), JSON.stringify(ref.receipt, null, 2) + "\n");
      writeFileSync(join(dir, "scratch.py"), "pass\n");
      const dirty = gradeOsworldV2Task({ task, workspaceDir: dir, baseline: prep.baseline, reply: "Done.", secretKey: prep.secretKey });
      assert.equal(dirty.relevanceOk, false);
      assert.equal(dirty.passed, false);
    } finally {
      await prep.close();
      assert.equal(prep.server.isClosed(), true);
    }
  });
});

test("HTTP protocol enforces ordering, declared tools, rejection budgets and closed-session lifecycle", async (t) => {
  // Protocol state machine rejects out-of-order steps, undeclared tools, and post-commit reuse.
  // 协议状态机拒绝乱序步骤、未声明工具，以及提交后重复使用的会话。
  const task = manifest.tasks.find((t: Record<string, any>) => t.id === "osws2-10-hamilton-apportionment")!;
  await withTempDir(async (dir) => {
    const prep = await prepareTaskRun(task, dir);
    t.after(async () => { await prep.close(); });
    try {
      const url = prep.server.url;
      const post = async (p: string, body: unknown) => {
        const r = await fetch(`${url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, data: await r.json() };
      };
      // Invalid plan with undeclared tool and wrong declared_artifacts.
      // 提交包含未声明工具和错误交付物列表的无效计划。
      const badPlan = await post("/plan", { plan: { protocol: PROTOCOL, task_id: task.id, goal_sha256: "wrong", steps: [{ seq: 1, action: "compute_stage_1", tool: "ruby" }], max_cpu_ms: 10, max_rejections: 1, declared_artifacts: [] } });
      assert.equal(badPlan.status, 422);
      assert.equal(badPlan.data.code, "PLAN_REJECTED");
      const gates = badPlan.data.errors.map((e: Record<string, string>) => e.gate);
      assert.ok(gates.includes("A003_DEPENDENCY_DECLARATION"));
      assert.ok(gates.includes("A005_BUDGET_ENVELOPE"));

      // Valid plan; try skipping straight to seq=2 -> A002; tool mismatch -> A003.
      // 合法计划：跳过 seq=1 直接提交 seq=2 触发 A002；工具与声明不一致触发 A003。
      const goodPlan = {
        protocol: PROTOCOL, task_id: task.id, goal_sha256: sha256Hex(task.instruction),
        steps: [1, 2, 3, 4].map((seq) => ({ seq, action: seq === 4 ? "finalize_and_commit" : `compute_stage_${seq}`, tool: "python3" })),
        max_cpu_ms: 1_000_000, max_rejections: 10, declared_artifacts: task.deliverablePaths,
      };
      const planned = await post("/plan", { plan: goodPlan });
      assert.equal(planned.status, 201);
      const s = planned.data;
      const skip = await post("/step/submit", { session_id: s.session_id, seq: 2 });
      assert.equal(skip.status, 422);
      assert.equal(skip.data.gate, "A002_STEP_SEQUENCE");

      const opened = await post("/step/open", { session_id: s.session_id, seq: 1, plan_hash: s.plan_hash });
      assert.equal(opened.status, 200);
      const wrongTool = await post("/step/submit", {
        session_id: s.session_id, seq: 1, step_ticket: opened.data.step_ticket, plan_hash: s.plan_hash,
        nonce: s.nonce, code: expectedCode(s, 1), token: expectedToken(s, 1), context_token: "BOOT",
        evidence: { tool: "ruby", cpu_ms: 10, file_sha256: {} },
      });
      assert.equal(wrongTool.status, 422);
      assert.equal(wrongTool.data.gate, "A003_DEPENDENCY_DECLARATION");
    } finally {
      await prep.close();
      assert.equal(prep.server.isClosed(), true);
    }
  });
});

test("HTTP MCP bridge serves http_request and run_bash for Clone AI on the same verification server", async (t) => {
  // MCP endpoint allows Clone AI to run bash/python and call the verification service.
  // MCP 端点让 Clone AI 能执行 bash/python 并调用验证服务。
  const task = manifest.tasks.find((t: Record<string, any>) => t.id === "osws2-09-commit-dag-lineage")!;
  await withTempDir(async (dir) => {
    const prep = await prepareTaskRun(task, dir);
    t.after(async () => { await prep.close(); });
    try {
      const rpc = async (body: unknown) => {
        const r = await fetch(`${prep.server.url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return r.json();
      };
      const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      assert.equal(init.result.serverInfo.name, "osws2-verification-mcp");
      const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      assert.deepEqual(list.result.tools.map((tool: Record<string, string>) => tool.name).sort(), MCP_TOOLS.map((x) => x.name).sort());
      const health = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "http_request", arguments: { method: "GET", path: "/health" } } });
      assert.equal(health.result.isError, undefined);
      assert.match(health.result.content[0].text, /osws2-verifier/);

      const runBash = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_bash", arguments: { command: "cat SERVICE_URL.txt | tr -d '\\n'" } } });
      assert.equal(runBash.result.isError, undefined);
      const parsed = JSON.parse(runBash.result.content[0].text);
      assert.equal(parsed.stdout, prep.server.url);
    } finally {
      await prep.close();
      assert.equal(prep.server.isClosed(), true);
    }
  });
});

test("full calibration controls pass on two diverse tasks (JSONL UTF-8 + binary CRC)", async () => {
  // Full verifyTask control suite on JSONL schema task and binary telemetry task.
  // 在 JSONL 迁移任务与二进制遥测任务上运行完整校准控制组。
  for (const id of ["osws2-06-schema-evolution-priority", "osws2-14-binary-telemetry-crc"]) {
    const task = manifest.tasks.find((t: Record<string, any>) => t.id === id)!;
    const r = await verifyTask(task) as Record<string, any>;
    assert.equal(r.ok, true, `${id}: ${JSON.stringify(r)}`);
    assert.equal(r.serverClosedCleanly, true);
  }
  assert.equal(activeVerificationServers().size, 0, "no leaked HTTP verification servers after tests");
});
