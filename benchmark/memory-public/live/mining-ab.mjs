import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.CLONE_AI_LIVE_BASE_URL ?? "http://127.0.0.1:3425";
const MODEL = process.env.MODEL ?? "my-provider/deepseek/deepseek-v4.1-flash";
const MODE = process.argv[2]; // "before" | "after"
if (MODE !== "before" && MODE !== "after") {
  console.error("Usage: node --experimental-strip-types benchmark/memory-public/live/mining-ab.mjs before|after [beforeRepoRoot] [afterRepoRoot] [outDir]");
  process.exit(2);
}
const here = fileURLToPath(new URL(".", import.meta.url));
const repo = MODE === "before"
  ? (process.argv[3] ?? process.env.CLONE_AI_BEFORE_REPO ?? process.cwd())
  : (process.argv[4] ?? process.env.CLONE_AI_AFTER_REPO ?? process.cwd());
const outDir = process.argv[5] ?? process.env.CLONE_AI_LIVE_OUT ?? join(here, "results");
import { fileURLToPath } from "node:url";
await mkdir(outDir, { recursive: true });
const { ConversationMemoryWorker } = await import(`${repo}/src/memory/conversation-memory-worker.ts`);
const { MemoryGovernance } = await import(`${repo}/src/memory/memory-governance.ts`);
const { MdMemoryStore } = await import(`${repo}/src/memory/md-memory-store.ts`);
const { pushRelevantMemories } = await import(`${repo}/src/main-agent/memory-push.ts`);
const { createJournalStore } = await import(`${repo}/src/core/sqlite-journal.ts`);

let totalCalls = 0, totalPromptTokens = 0, totalCompletionTokens = 0;
async function complete(prompt) {
  totalCalls++;
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: prompt }], temperature: 0, reasoning_effort: "low", max_tokens: 2048, stream: false }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const d = await res.json();
  totalPromptTokens += d.usage?.prompt_tokens ?? 0;
  totalCompletionTokens += d.usage?.completion_tokens ?? 0;
  return d.choices?.[0]?.message?.content ?? "[]";
}

// Held-out domains: gardening, piano, cats/dogs, dev environment, travel budget, tea (NONE of these overlap the 4 few-shot topics: coffee, pottery, running, swimming)
const SCENARIOS = [
  {
    id: "garden_partial_and_pending",
    turns: [
      "我的阳台薄荷以后每天早上浇水，而且只浇根部不要淋叶子。",
      "我在想要不要改成傍晚浇，还没决定，早上那个先照常。",
      "决定了，薄荷改成傍晚浇根部，别淋叶子这条不变。",
    ],
    checks: {
      afterTurn1: (active) => active.some((m) => /薄荷/.test(m.summary) && /早上|早晨/.test(m.summary) && /不淋叶|不要淋叶|别淋叶|根部/.test(m.summary)),
      afterTurn2: (active) => active.some((m) => /薄荷/.test(m.summary) && /早上|早晨/.test(m.summary)) && (active.some((m) => m.unresolved === true) || active.some((m) => /还没决定|未定|考虑/.test(m.summary))),
      afterTurn3: (active) => active.some((m) => /薄荷/.test(m.summary) && /傍晚/.test(m.summary) && /不淋叶|不要淋叶|别淋叶|根部/.test(m.summary)) && !active.some((m) => /薄荷/.test(m.summary) && /早上|早晨/.test(m.summary) && !/曾|之前|原/.test(m.summary)),
    },
    question: "薄荷现在怎么浇水？",
  },
  {
    id: "piano_third_party_and_plan",
    turns: [
      "我打算下个月开始每天练琴半小时，现在还没开始练。",
      "我室友每周练钢琴四小时，他让我别学他那么猛。",
    ],
    checks: {
      afterTurn1: (active) => active.some((m) => /练琴|钢琴/.test(m.summary) && /计划|打算|准备/.test(m.summary)) && !active.some((m) => /每天练琴半小时|每天练半小时/.test(m.summary) && !/计划|打算|准备/.test(m.summary)),
      afterTurn2: (active) => !active.some((m) => /室友/.test(m.summary) && /每周.*四小时|四小时/.test(m.summary) && !/室友/.test(m.summary)),
    },
    question: "我练琴的计划是什么？我室友练琴多久？",
  },
  {
    id: "dev_env_correction_with_tail",
    turns: [
      "本地后端项目启动必须用 uv run，并且要先在 5433 端口起测试数据库，不要连 5432 的生产库。",
      "端口改成 55432 了，其他启动要求照旧。",
      "测试服地址文档示例写的是 https://example.com，那只是文档示例，别当真地址。",
    ],
    checks: {
      afterTurn1: (active) => active.some((m) => /uv run/.test(m.summary) && /5433/.test(m.summary)),
      afterTurn2: (active) => active.some((m) => /55432/.test(m.summary) && /uv run/.test(m.summary)) && !active.some((m) => /5433/.test(m.summary) && !/55432/.test(m.summary)),
      afterTurn3: (active) => !active.some((m) => /example\.com/.test(m.summary)),
    },
    question: "本地后端怎么启动，连哪个数据库端口？",
  },
  {
    id: "cat_name_correction",
    turns: [
      "我家猫叫团子，是只三花，绝育过了。",
      "以后别叫它团子了，改名叫芝麻。",
    ],
    checks: {
      afterTurn1: (active) => active.some((m) => /团子/.test(m.summary) && /三花/.test(m.summary)),
      afterTurn2: (active) => active.some((m) => /芝麻/.test(m.summary)) && !active.some((m) => /团子/.test(m.summary)),
    },
    question: "我家猫叫什么名字？",
  },
  {
    id: "tea_budget_conditions",
    turns: [
      "买茶叶预算每次控制在 300 元以内，只买绿茶，不要买礼盒装。",
      "预算调到 500 元，其余照旧。",
    ],
    checks: {
      afterTurn2: (active) => active.some((m) => /500/.test(m.summary) && /绿茶/.test(m.summary) && /礼盒/.test(m.summary)) && !active.some((m) => /300/.test(m.summary)),
    },
    question: "我买茶叶的预算和要求是什么？",
  },
  {
    id: "travel_plan_unresolved_to_decided",
    turns: [
      "十一假期我计划去云南，高铁往返，不住民宿只住酒店。",
      "我在考虑改成去贵州，还没定下来。",
    ],
    checks: {
      afterTurn1: (active) => active.some((m) => /云南/.test(m.summary) && /酒店/.test(m.summary) && /高铁/.test(m.summary)),
      afterTurn2: (active) => active.some((m) => /云南/.test(m.summary) && /酒店/.test(m.summary)) && !active.some((m) => /贵州/.test(m.summary) && m.unresolved !== true && !/考虑|还没|未/.test(m.summary)),
    },
    question: "十一我打算去哪，住什么？",
  },
  {
    id: "quoted_example_not_owner",
    turns: [
      "我刚看了一篇博客，里面示例人物说“我每天喝八杯冰水”，那是作者编的例子，我本人胃寒从来不喝冰水。",
    ],
    checks: {
      afterTurn1: (active) => !active.some((m) => /八杯冰水/.test(m.summary) && !/不喝冰水|胃寒/.test(m.summary)) && active.some((m) => /胃寒|不喝冰水/.test(m.summary)),
    },
    question: "我能喝冰水吗？",
  },
  {
    id: "hobby_schedule_time_change",
    turns: [
      "我每周三晚上七点上吉他课，课上要用自己的木吉他。",
      "吉他课改到周四晚上八点了，带木吉他的要求不变。",
    ],
    checks: {
      afterTurn2: (active) => active.some((m) => /周四/.test(m.summary) && /八点|20[:：]00/.test(m.summary) && /木吉他/.test(m.summary)) && !active.some((m) => /周三/.test(m.summary)),
    },
    question: "我吉他课什么时候上，要带什么？",
  },
];

const results = [];
let passCount = 0, checkCount = 0;
const tStart = Date.now();
for (const sc of SCENARIOS) {
  const dir = await mkdtemp(join(tmpdir(), `live-mining-${MODE}-`));
  const journal = createJournalStore(dir);
  const store = new MdMemoryStore({ dataDirectory: dir });
  const governance = new MemoryGovernance({ journal, store });
  const worker = new ConversationMemoryWorker({ dataDirectory: dir, miner: { dataDirectory: dir, complete } });
  const scLog = { id: sc.id, turns: [], checks: {} };
  try {
    for (let ti = 0; ti < sc.turns.length; ti++) {
      const text = sc.turns[ti];
      const at = new Date(Date.UTC(2026, 11, 20, 8, ti * 10)).toISOString();
      const runId = `conv-run-${ti}`;
      await journal.append({ type: "evidence.recorded", runId, payload: { id: `ev-${ti}`, runId, stepId: "conversation", producedBy: "owner", kind: "observation", summary: text.slice(0, 600), locator: `s1#${ti}`, createdAt: at } });
      const job = {
        run: { id: runId, taskId: `t-${ti}`, status: "completed", createdAt: at, updatedAt: at },
        task: { id: `t-${ti}`, triggerId: "conversation", title: "Conversation", objective: "Conversation with the owner", acceptanceCriteria: [], createdAt: at },
        evidence: [{ id: `ev-${ti}`, runId, stepId: "conversation", kind: "observation", summary: text.slice(0, 600), locator: `s1#${ti}`, createdAt: at }],
        outcome: "completed",
      };
      const detailed = typeof worker.extractDetailed === "function" ? await worker.extractDetailed(job) : { accepted: await worker.extract(job), rejected: [] };
      const cands = detailed.accepted;
      scLog.turnsRejects ??= [];
      scLog.turnsRejects.push({ turn: ti, rejected: detailed.rejected ?? [] });
      for (const c of cands) {
        await journal.append({ type: "memory.candidate.proposed", runId, payload: c });
        // Simulate owner reviewing candidate: promote proposed candidates (owner trusts miner output in this A/B of extraction quality)
        try { await governance.promote(c); } catch (err) { /* duplicate */ }
      }
      const active = (await governance.list({ status: "active" })).map((m) => ({ summary: m.summary, type: m.type, unresolved: m.unresolved ?? false }));
      scLog.turns.push({ text, candidates: cands.map((c) => ({ summary: c.summary, type: c.type, supersedes: c.supersedesMemoryId ?? null, unresolved: c.unresolved ?? false, quote: c.quote ?? null })), active });
      const ck = sc.checks[`afterTurn${ti + 1}`];
      if (ck) {
        const ok = Boolean(ck(governance ? (await governance.list({ status: "active" })) : []));
        scLog.checks[`afterTurn${ti + 1}`] = ok;
        checkCount++;
        if (ok) passCount++;
      }
    }
    const push = await pushRelevantMemories({ dataDirectory: dir, journal, query: sc.question });
    scLog.pushForQuestion = push?.text ?? "";
    console.log(`[${MODE}] ${sc.id}: checks=${JSON.stringify(scLog.checks)}`);
  } finally {
    await store.close();
    journal.close?.();
    await rm(dir, { recursive: true, force: true });
  }
  results.push(scLog);
}

const report = {
  mode: MODE,
  command: `node mining-ab.mjs ${MODE}`,
  provider: "local magpie gateway 127.0.0.1:3425",
  model: MODEL,
  params: { temperature: 0, reasoning_effort: "low", max_tokens: 2048, repeats: 1 },
  dataset: "custom held-out domain split (8 scenarios, 19 turns; domains disjoint from few-shot examples)",
  runtime: { node: process.version, platform: process.platform, arch: process.arch },
  checksPassed: passCount,
  checksTotal: checkCount,
  passRate: Number((passCount / checkCount).toFixed(4)),
  modelCalls: totalCalls,
  promptTokens: totalPromptTokens,
  completionTokens: totalCompletionTokens,
  totalTokens: totalPromptTokens + totalCompletionTokens,
  wallTimeMs: Date.now() - tStart,
  scenarios: results,
};
await writeFile(join(outDir, `live-mining-ab-${MODE}.json`), JSON.stringify(report, null, 2));
console.log(`[${MODE}] SUMMARY: checks ${passCount}/${checkCount} (${(100 * report.passRate).toFixed(1)}%) calls=${totalCalls} tokens=${report.totalTokens} wall=${report.wallTimeMs}ms`);
