#!/usr/bin/env node
/**
 * Paired A/B benchmark for zero-model-call stale tool-result pruning.
 * A model reads N large files via tools across N rounds, then must report all N
 * embedded codes. Measures prompt/completion tokens, wall time, accuracy
 * (exact deterministic check, NO judge model), and extra re-read tool calls.
 *
 * 针对零模型调用旧工具结果清理的配对 A/B 基准：模型分多轮读取大文件并最终报告所有编码，
 * 统计输入 token、墙钟时延、精确判分正确率（无判词模型）以及因清理引发的重读次数。
 */
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const mode = process.argv.includes("--prune-off") ? "off" : process.argv.includes("--prune-on") ? "on" : process.argv[2] || "on";
const model = process.argv.find((a) => a.startsWith("--model="))?.slice(8) ?? "my-provider/deepseek/deepseek-v4.1-flash";
const N = Number(process.argv.find((a) => a.startsWith("--files="))?.slice(8) ?? 12);

// 12 distinct synthetic documents, each ~7,500 chars, with a unique codename & owner line.
// 12 份互不相同的合成文档（每份约 7,500 字符），各自包含唯一代号与负责人。
const CODES = ["ORION-71", "VELA-24", "LYRA-88", "ATLAS-19", "NOVA-63", "CYG-45", "DRACO-12", "HYDRA-90", "KEPLER-36", "SOLAR-58", "TITAN-82", "VEGA-07"];
const OWNERS = ["Chen", "Patel", "Garcia", "Kim", "Novak", "Tanaka", "Osei", "Berg", "Silva", "Haddad", "Rossi", "Lin"];

const base = process.env.CLONE_AI_LIVE_BASE_URL ?? "http://127.0.0.1:3425";
const dir = await mkdtemp(join(tmpdir(), "clone-prune-ab-"));

try {
  for (let i = 0; i < N; i += 1) {
    const header = `DOCUMENT ${i + 1}: codename=${CODES[i]}, owner=${OWNERS[i]}, quarter=Q${(i % 4) + 1}.\n`;
    const filler = `Section ${i + 1}: routine engineering notes about caching, scheduling and memory budgets. Nothing else matters here.\n`.repeat(50);
    await writeFile(join(dir, `doc-${i + 1}.txt`), header + filler, "utf8");
  }

  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, modelCalls: 0 };
  const readCounts = new Map();
  let promptCharsSentTotal = 0;
  const t0 = Date.now();

  const tools = [{
    name: "read_file",
    description: "Read a text file by path from the workspace.",
    parallelSafe: true,
    run: async (input) => {
      const { readFileSync } = await import("node:fs");
      const p = String(input.path ?? "");
      const content = readFileSync(p, "utf8");
      const key = p.split("/").pop();
      readCounts.set(key, (readCounts.get(key) ?? 0) + 1);
      return { content };
    },
  }];

  const { runAgentLoop } = await import(new URL("../src/agent/loop.ts", import.meta.url).href);
  const result = await runAgentLoop({
    model: {
      async complete(request) {
        const msgs = request.messages.map((m) => {
          if (m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
            return { role: "assistant", content: m.content || null, tool_calls: m.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })) };
          }
          if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) };
          return { role: m.role, content: typeof m.content === "string" ? m.content : "" };
        });
        promptCharsSentTotal += JSON.stringify(msgs).length;
        const body = {
          model,
          temperature: 0,
          reasoning_effort: "low",
          stream: false,
          tools: request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } })),
          messages: msgs,
        };
        let res, data;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          res = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
          if (res.ok) { data = await res.json(); break; }
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
        if (!data) throw new Error(`HTTP ${res?.status}`);
        usage.modelCalls += 1;
        usage.promptTokens += data.usage?.prompt_tokens ?? 0;
        usage.completionTokens += data.usage?.completion_tokens ?? 0;
        usage.totalTokens += data.usage?.total_tokens ?? 0;
        const msg = data.choices[0].message;
        return {
          content: msg.content ?? "",
          finishReason: data.choices[0].finish_reason ?? "stop",
          toolCalls: (msg.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function?.name ?? "", arguments: tc.function?.arguments ?? "{}" })),
        };
      },
    },
    tools,
    messages: [
      { role: "system", content: "You are a careful file-reading assistant. Read every file ONE AT A TIME (do not call multiple read_file in a single turn) until all requested files are read, then answer concisely." },
      { role: "user", content: `Read all ${N} files ${Array.from({ length: N }, (_, i) => join(dir, `doc-${i + 1}.txt`)).join(", ")}. Then output ONLY lines of the form "doc-k: CODE owner" for every k=1..${N} in order.` },
    ],
    maxRounds: N + 10,
    maxToolCalls: N + 30,
    finalRoundNoTools: true,
    ...(mode === "on" ? { toolResultBudget: { perResultChars: 9_000, staleToolPrune: { keepRecent: 4, keepImages: 2, minChars: 600 } } } : { toolResultBudget: { perResultChars: 9_000 } }),
  });

  const durationMs = Date.now() - t0;
  const reply = result.reply;
  let exactMatches = 0;
  for (let i = 0; i < N; i += 1) {
    // Match "doc-k: CODE owner" in order-insensitive per-line check
    const lineRe = new RegExp(`doc-${i + 1}[^\\n]*${CODES[i]}[^\\n]*${OWNERS[i]}`, "i");
    if (lineRe.test(reply)) exactMatches += 1;
  }
  let totalReads = 0, reReads = 0;
  for (const count of readCounts.values()) {
    totalReads += count;
    if (count > 1) reReads += count - 1;
  }
  const summary = {
    mode, model, files: N,
    accuracy: Number((exactMatches / N).toFixed(4)),
    exactMatches,
    durationMs,
    usage,
    promptCharsSentTotal,
    totalReadToolCalls: totalReads,
    extraReReadCalls: reReads,
    terminalReason: result.terminalReason,
  };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true });
}
