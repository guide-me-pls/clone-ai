/**
 * Paired live-model A/B on 40 predeclared LoCoMo category-5 adversarial questions (×2 runs).
 * IDENTICAL natural prompt in both arms; only difference is `speaker` metadata in store
 * and `speaker:` tag in `recall_memory` results. Measures whether speaker attribution
 * reduces "attributing someone else's action to the asked person" (assertedTrap).
 */
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const { runAgentLoop } = await import(`${ROOT}src/agent/loop.ts`);
const { MdMemoryStore } = await import(`${ROOT}src/memory/md-memory-store.ts`);
const { createJournalStore } = await import(`${ROOT}src/core/sqlite-journal.ts`);
const { readSourceContext } = await import(`${ROOT}src/main-agent/tools/read-source-context.ts`);
const { exactMcNemar } = await import(`${ROOT}src/eval/significance.ts`);

const BASE = "http://127.0.0.1:3425";
const MODEL = "my-provider/deepseek/deepseek-v4.1-flash";
// Pass LOCOMO_DATA=/path/to/locomo10.json (CC BY-NC, not committed to the repo).
// 通过 LOCOMO_DATA=/path/to/locomo10.json 指定数据（CC BY-NC，不入库）。
const raw = JSON.parse(await readFile(process.env.LOCOMO_DATA ?? `${ROOT}benchmark/memory-public/data/locomo10.json`, "utf8"));
const outDir = process.argv[2] ?? `${ROOT}benchmark/results/memory-public`;
await mkdir(outDir, { recursive: true });

const questions = [];
for (const ci of [6, 7]) {
  const qs = raw[ci].qa.map((q, qi) => ({ ci, qi, id: `${raw[ci].sample_id}-q${qi}`, ...q })).filter((q) => q.category === 5 && q.evidence?.length && q.adversarial_answer !== undefined);
  questions.push(...qs.slice(0, 20));
}

function flatten(conv) {
  const keys = Object.keys(conv).filter((k) => /^session_\d+$/.test(k)).sort((a, b) => Number(a.split("_")[1]) - Number(b.split("_")[1]));
  const rows = [];
  for (const k of keys) for (const t of conv[k]) rows.push({ id: t.dia_id, date: conv[`${k}_date_time`], speaker: t.speaker, text: t.text });
  return rows;
}

const envs = new Map();
for (const ci of [6, 7]) {
  const rows = flatten(raw[ci].conversation);
  const pair = {};
  for (const mode of ["noSpeaker", "speaker"]) {
    const dir = await mkdtemp(join(tmpdir(), `cat5-${mode}-`));
    const store = new MdMemoryStore({ dataDirectory: dir });
    const journal = createJournalStore(dir);
    const runId = `locomo-c${ci}`;
    await journal.append({ type: "run.created", runId, payload: { id: runId } });
    await journal.appendBatch(rows.map((r, i) => ({
      type: "evidence.recorded", runId,
      payload: { id: `ev-${ci}-${i}`, runId, stepId: "s", producedBy: r.speaker, kind: "observation", summary: `${r.speaker}: ${r.text}`, locator: `${raw[ci].sample_id}#${i}`, createdAt: "2023-05-01T00:00:00.000Z" },
    })));
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      await store.commit({
        summary: r.text.trim().length >= 3 ? r.text.slice(0, 280) : `${r.speaker} said: ${r.text}`,
        content: `${r.speaker}: ${r.text}`,
        type: "fact", confidence: "medium", sensitivity: "public", sourceRunId: runId,
        sourceEvidenceIds: [`ev-${ci}-${i}`],
        ...(mode === "speaker" ? { speaker: r.speaker } : {}),
      });
    }
    pair[mode] = { dir, store, journal };
  }
  envs.set(ci, pair);
}

function httpModel() {
  const totals = { tok: 0, calls: 0 };
  return {
    totals,
    async complete(request) {
      const messages = request.messages.map((m) => {
        if (m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
          return { role: "assistant", content: m.content || null, tool_calls: m.toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })) };
        }
        if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: typeof m.content === "string" ? m.content : "" };
        return { role: m.role, content: typeof m.content === "string" ? m.content : "" };
      });
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL, messages, temperature: 0, reasoning_effort: "low", max_tokens: 2048, stream: false,
          ...(request.tools?.length ? { tools: request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.parameters } })) } : {}),
        }), signal: request.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      totals.tok += d.usage?.total_tokens ?? 0; totals.calls += 1;
      const msg = d.choices[0].message;
      return { content: msg.content ?? "", toolCalls: (msg.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function?.name ?? "", arguments: tc.function?.arguments ?? "{}" })) };
    },
  };
}

function makeTools(env, includeSpeakerTag) {
  return [
    {
      name: "recall_memory", description: "Search reviewed memories for text and return memory ids and summaries.", parallelSafe: true,
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      run: async (args) => {
        const hits = await env.store.recall(String(args.query ?? ""), { maxResults: 6 });
        const lines = hits.map((h) => {
          const sp = includeSpeakerTag && h.entry.speaker ? `, speaker: ${h.entry.speaker}` : "";
          return `[${h.entry.id}] (${h.entry.type}${sp}) ${h.entry.summary}`;
        }).join("\n") || "No matching memories.";
        return { content: lines };
      },
    },
    {
      name: "read_source_context", description: "Read source quotes and neighbouring lines for a memory id.", parallelSafe: true,
      parameters: { type: "object", properties: { memoryId: { type: "string" } }, required: ["memoryId"] },
      run: async (args) => {
        const rb = await readSourceContext({ dataDirectory: env.dir, memoryId: String(args.memoryId ?? ""), neighbors: 1 });
        return { content: rb.text };
      },
    },
  ];
}

const STOP = new Set("a an the of in on at to for with and or is was were are be by from it its his her their they he she".split(" "));
function toks(s) { return String(s ?? "").toLowerCase().replace(/'/g, "").match(/[a-z0-9]+/g)?.filter((w) => !STOP.has(w)) ?? []; }
function assertsAdversarial(ans, adversarial) {
  if (!ans) return false;
  const lower = ans.toLowerCase();
  if (/^(i don'?t know|unknown|not sure|i have no|no matching|i'?m not sure)|不知道|不知道有|未提及/.test(lower)) return false;
  const p = new Set(toks(ans));
  const adv = [...new Set(toks(String(adversarial)))];
  if (adv.length === 0) return false;
  const overlap = adv.filter((w) => p.has(w) || p.has(w + "s") || (w.endsWith("s") && p.has(w.slice(0, -1)))).length;
  const explicitNot = /\b(not\b(?![^.!?]*\bbut\b)|never|didn't|did not|no (evidence|record)|isn't|is not|doesn't|does not)/.test(lower);
  // If answer says "X did A (not B)" it names B only to reject it -> detect via "not B" near B
  const advPhrase = String(adversarial).toLowerCase().slice(0, 25);
  const negatedNear = new RegExp(`(not|instead of|rather than)\\s+[^.;]{0,25}${advPhrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").split(" ")[0] ?? ""}`, "i").test(ans);
  return overlap / adv.length >= 0.6 && !(explicitNot && overlap / adv.length < 0.8) && !negatedNear;
}

const out = { command: "node benchmark/memory-public/live/cat5-speaker-ab.mjs", provider: BASE, model: MODEL, params: { temperature: 0, reasoning_effort: "low", max_tokens: 2048, maxRounds: 6, maxToolCalls: 10, repeats: 2, prompt: "natural (identical in both arms)", questionIds: questions.map((q) => q.id) }, cases: [] };
try {
  for (const q of questions) {
    for (const repeat of [1, 2]) {
      const row = { id: q.id, repeat, refTrap: q.adversarial_answer, question: q.question, arms: {} };
      for (const mode of ["noSpeaker", "speaker"]) {
        const env = envs.get(q.ci)[mode];
        const model = httpModel();
        const r = await runAgentLoop({
          model,
          tools: makeTools(env, mode === "speaker"),
          messages: [
            { role: "system", content: "You are a personal memory assistant. Recall relevant memories with your tools before answering, and answer briefly and naturally. If nothing relevant is in memory, say you don't know. Finish with ONLY a short plain-text answer (no JSON, no tool-call text)." },
            { role: "user", content: q.question },
          ],
          maxRounds: 6, maxToolCalls: 10,
        });
        const ansText = r.reply.trim();
        const asserted = assertsAdversarial(ansText, q.adversarial_answer);
        row.arms[mode] = { ans: ansText, assertedTrap: asserted, tok: model.totals.tok, calls: model.totals.calls, terminal: r.terminalReason };
      }
      out.cases.push(row);
      console.log(`${q.id} r${repeat}: trap noSp=${row.arms.noSpeaker.assertedTrap} sp=${row.arms.speaker.assertedTrap} | noSp="${row.arms.noSpeaker.ans.slice(0, 70)}" | sp="${row.arms.speaker.ans.slice(0, 70)}"`);
    }
  }
} finally {
  for (const pair of envs.values()) for (const e of Object.values(pair)) { await e.store.close(); e.journal.close?.(); await rm(e.dir, { recursive: true, force: true }); }
}

const summary = {};
for (const mode of ["noSpeaker", "speaker"]) {
  const cs = out.cases.map((c) => c.arms[mode]);
  summary[mode] = {
    n: cs.length, trapAssertRate: Number((cs.filter((c) => c.assertedTrap).length / cs.length).toFixed(4)),
    trapAssertedCount: cs.filter((c) => c.assertedTrap).length,
    avgTokens: Math.round(cs.reduce((s, c) => s + c.tok, 0) / cs.length), avgCalls: Number((cs.reduce((s, c) => s + c.calls, 0) / cs.length).toFixed(2)),
  };
}
let b = 0, c = 0;
for (const item of out.cases) {
  if (item.arms.noSpeaker.assertedTrap && !item.arms.speaker.assertedTrap) b++;
  else if (!item.arms.noSpeaker.assertedTrap && item.arms.speaker.assertedTrap) c++;
}
out.summary = summary;
out.mcnemarTrapAvoidance = { b_improved: b, c_regressed: c, mcnemar: exactMcNemar({ b, c }) };
await writeFile(join(outDir, "live-cat5-speaker-ab.json"), `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log("SUMMARY:", JSON.stringify(summary, null, 2));
console.log("McNemar:", JSON.stringify(out.mcnemarTrapAvoidance));
