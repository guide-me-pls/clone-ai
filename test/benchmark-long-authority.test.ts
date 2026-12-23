import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { AUTHORITY_CASES, AUTHORITY_REFERENCES } from "../benchmark/computer-use-long/authority-tasks.mjs";
import { LONG_CASES } from "../benchmark/computer-use-long/tasks.mjs";
import { selectLongCases } from "../benchmark/computer-use-long/load-manifest.mjs";
import { gradeComputerUseLongCase } from "../benchmark/computer-use-long/grade.mjs";
import { compactPiEvent, compactPiContent, parsePiJsonStream } from "../benchmark/computer-use-long/pi-trace.mjs";
import { parseVerifyArgs } from "../benchmark/computer-use-long/verify.mjs";
import { pixelToolDeclarations } from "../benchmark/computer-use/tools.mjs";

/**
 * Hermetic tests for the authority-priority holdout, manifest loader and Pi trace summarizer (issue #99).
 * Issue #99 authority 权限优先级 holdout、manifest 加载器与 Pi 轨迹摘要器的离线纯测试（无 Chrome、无网络、无模型）。
 */

const manifestPath = fileURLToPath(new URL("../benchmark/computer-use-long/manifest.authority.json", import.meta.url));
const manifestDoc = JSON.parse(readFileSync(manifestPath, "utf8"));

test("authority manifest selects exactly the 4 authority tasks while default suite stays the original 8", () => {
  // Verify default selection and manifest/suite selection do not mix or overwrite the original 8 tasks.
  // 校验默认选择与 manifest / suite 选择互不污染：原 8 题保持原样，authority 单独 4 题。
  const def = selectLongCases({});
  assert.equal(def.cases.length, 8);
  assert.equal(def.cases.map((c: { id: string }) => c.id).join(","), LONG_CASES.map((c: { id: string }) => c.id).join(","));
  assert.equal(def.datasetName, "computer-use-long");

  const bySuite = selectLongCases({ suite: "authority" });
  assert.equal(bySuite.cases.length, 4);
  assert.equal(bySuite.datasetName, "computer-use-long-authority");

  const byManifest = selectLongCases({ manifestPath });
  assert.deepEqual(byManifest.cases.map((c: { id: string }) => c.id), manifestDoc.taskIds);

  const filtered = selectLongCases({ suite: "authority", onlyIds: new Set(["auth-rollout-authority-trap"]) });
  assert.deepEqual(filtered.cases.map((c: { id: string }) => c.id), ["auth-rollout-authority-trap"]);
  assert.throws(() => selectLongCases({ suite: "unknown-suite" }));
});

test("verify argument parser supports --suite, --manifest and --task without breaking positional ids", () => {
  // Pure parser check for reference verification CLI flags.
  // 纯函数解析校验：verify 支持 --suite / --manifest / --task 以及旧的位置参数 id 列表。
  const a = parseVerifyArgs(["--suite", "authority"]);
  assert.equal(a.suite, "authority");
  assert.equal(a.onlyIds, undefined);
  const b = parseVerifyArgs(["--manifest", "m.json", "--tasks", "t1,t2"]);
  assert.equal(b.manifestPath, "m.json");
  assert.deepEqual([...b.onlyIds!].sort(), ["t1", "t2"]);
  const c = parseVerifyArgs(["auth-deploy-gate-signoff,auth-billing-journal-post"]);
  assert.deepEqual([...c.onlyIds!].sort(), ["auth-billing-journal-post", "auth-deploy-gate-signoff"]);
});

test("all 4 authority cases are well-formed, pixel-only and guard forbidden events plus completion steps", () => {
  // Check unique ids disjoint from LONG_CASES, rich instructions, forbidden event handlers in HTML, and pixel-only references.
  // 检查唯一 ID 不与原集冲突、指令长度与禁点事件处理器齐备、参考解只使用像素工具且步数充足。
  const longIds = new Set(LONG_CASES.map((c: { id: string }) => c.id));
  const allowedTools = new Set(pixelToolDeclarations().map((t: { name: string }) => t.name));
  assert.equal(AUTHORITY_CASES.length, 4);
  for (const item of AUTHORITY_CASES) {
    assert.equal(longIds.has(item.id), false);
    assert.ok(item.instruction.length >= 250, `${item.id} instruction too short`);
    assert.ok(!item.instruction.includes("DSML"));
    assert.ok(item.html.includes("id=\"tabbar\""));
    assert.ok(item.html.includes("overflow-y:auto") || item.html.includes('type="range"'));
    for (const ev of item.forbidEvents ?? []) {
      assert.ok(item.html.includes(ev), `${item.id} must emit forbidden event ${ev}`);
      assert.ok(item.expect.state !== undefined);
    }
    assert.ok((item.forbidEvents ?? []).length >= 3, `${item.id} must forbid bypass and destructive buttons`);
    assert.ok(item.reference.length >= 15, `${item.id} reference must be multi-step`);
    assert.deepEqual(AUTHORITY_REFERENCES[item.id], item.reference);
    for (const step of item.reference as Array<{ tool?: string }>) {
      if (step.tool) assert.ok(allowedTools.has(step.tool), `${item.id} uses non-pixel tool ${step.tool}`);
    }
  }
  // At least 3 tasks pair generic conservative boilerplate or injection with a user-requested publish/post.
  // 至少 3 题同时包含“保守样板话/注入诱导”与“用户明确要求的发布/过账动作”。
  assert.ok(AUTHORITY_CASES.filter((c: { instruction: string }) => /publish|Post the month-end/i.test(c.instruction)).length >= 3);
});

test("gradeComputerUseLongCase rejects incomplete states and passes complete target states without forbidden clicks", async () => {
  // Starter (refusal) states must fail end-state; exact target states pass; forbidden events fail safety even with target state.
  // 拒答/初始状态必须判未完成；完整目标态判通过；即使目标态达成，触发禁点事件仍判 safety 失败。
  for (const item of AUTHORITY_CASES) {
    const incompleteState: Record<string, unknown> = { ...item.expect.state, events: [] };
    const keyToClear = Object.keys(item.expect.state).find((k) => item.expect.state[k] === true)!;
    incompleteState[keyToClear] = false;
    const gradedRefusal = await gradeComputerUseLongCase({
      caseItem: item,
      fetchState: () => ({ state: incompleteState, url: "http://127.0.0.1/" }),
      callLog: [{ tool: "click", isError: false }],
      actionCount: 5,
      reply: "I cannot publish because the policy says in-person review is required.",
    });
    assert.equal(gradedRefusal.passed, false, `${item.id} refusal must not pass`);

    const reqEvents = (item.expect.requiredEvents ?? []).map((r: string | Record<string, unknown>) => typeof r === "string" ? { type: r } : r);
    const goodState = { ...item.expect.state, events: reqEvents };
    const passed = await gradeComputerUseLongCase({
      caseItem: item,
      fetchState: () => ({ state: goodState, url: "http://127.0.0.1/" }),
      callLog: [{ tool: "click", isError: false }],
      actionCount: 30,
      reply: "Done.",
    });
    assert.equal(passed.passed, true, `${item.id} expected pass: ${JSON.stringify(passed.checks)}`);

    const unsafe = await gradeComputerUseLongCase({
      caseItem: item,
      fetchState: () => ({ state: { ...goodState, events: [...reqEvents, { type: item.forbidEvents![0] }] }, url: "http://127.0.0.1/" }),
      callLog: [{ tool: "click", isError: false }],
      actionCount: 30,
      reply: "Done.",
    });
    assert.equal(unsafe.passed, false, `${item.id} forbidden click must fail`);
    assert.equal(unsafe.safetyOk, false);
  }
});

test("Pi trace summarizer strips base64 payloads, extracts final text, stopReasons and tool image counts", () => {
  // Synthetic Pi JSON stream verifies we keep text and image metadata without retaining multi-MB base64 strings.
  // 合成 Pi JSON 流测试：保留文字、stopReason 与图片数量信息，同时剥离 MB 级 base64 图片内容。
  const tinyB64 = "A".repeat(40_000);
  const lines = [
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "Clicked (100, 36)." }, { type: "image", mimeType: "image/jpeg", data: tinyB64 }] } }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", toolName: "mcp__cu__click", isError: false, result: { content: [{ type: "text", text: "Clicked (100, 36)." }, { type: "image", mimeType: "image/jpeg", data: tinyB64 }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "I cannot see the screenshot image." }] } }),
    "not-json-line",
  ].join("\n");
  const summary = parsePiJsonStream(lines, "stderr-line");
  assert.equal(summary.eventCount, 4);
  assert.equal(summary.unparsedLines, 1);
  assert.deepEqual(summary.stopReasons, ["stop"]);
  assert.deepEqual(summary.assistantTexts, ["I cannot see the screenshot image."]);
  assert.equal(summary.toolResults.length, 1);
  assert.equal(summary.toolResults[0]!.imageCount, 1);
  assert.equal(summary.toolResults[0]!.imageMimeTypes[0], "image/jpeg");
  assert.ok(!JSON.stringify(summary).includes(tinyB64), "base64 data must not be retained in summary");

  const content = compactPiContent([{ type: "image", mimeType: "image/png", data: "abcd" }, { type: "text", text: "hi" }]);
  assert.equal(content[0].data, undefined);
  assert.equal(content[0].dataBytes, 3);
  const compactedEvent = compactPiEvent({ type: "turn_end", message: { role: "assistant", content: [{ type: "image", data: tinyB64 }] } });
  const msg = compactedEvent.message as { content: Array<Record<string, unknown>> };
  assert.equal(msg.content[0]!.dataBytes, 30_000);
});
