/**
 * Zero-model unit tests for the stratified LoCoMo QA benchmark instrument itself.
 * 针对分层 LoCoMo 问答评测仪器本身的零模型单元测试（确保测量工具不自嗨）。
 */
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildStratifiedManifest,
  locomoOfficialScore,
  officialF1Score,
  parseSessionDate,
  porterStem,
} from "../benchmark/memory-public/live/qa-benchmark.ts";
import { exactMcNemar } from "../src/eval/significance.ts";

test("porterStem matches NLTK Porter stems on standard inflections", () => {
  const expected: Array<[string, string]> = [
    ["visits", "visit"], ["visiting", "visit"], ["lager", "lager"], ["beers", "beer"],
    ["twice", "twice"], ["saturday", "saturdai"], ["mother", "mother"], ["relational", "relat"],
    ["conditional", "condit"], ["vietnamization", "vietnam"], ["electricity", "electr"],
  ];
  for (const [word, stem] of expected) {
    assert.equal(porterStem(word), stem, word);
  }
});

test("locomoOfficialScore distinguishes partial F1 from semantic judge and abstention", () => {
  // 'Twice' and 'two times' remain lexically different (F1 0), which is WHY we also run a semantic judge.
  // 'Twice' 与 'two times' 字面 F1 为 0，这正是必须同时报告语义裁判分的原因。
  assert.equal(officialF1Score("Twice", "two times"), 0);
  assert.ok(officialF1Score("Toronto", "Toronto, Canada") > 0.5);
  // Category 3 takes the reference text before ';'. cat 3 参考答案只取分号前的主答案。
  assert.equal(locomoOfficialScore("sustainability", "sustainability; she cares about nature", 3), 1);
  // Category 5 official abstention criterion. cat 5 官方拒答判据。
  assert.equal(locomoOfficialScore("Not mentioned in the conversation", "a pup", 5), 1);
  assert.equal(locomoOfficialScore("No information available", "a pup", 5), 1);
  assert.equal(locomoOfficialScore("He adopted a pup", "a pup", 5), 0);
});

function syntheticLocomo(): any[] {
  // Inline synthetic LoCoMo-shaped fixture (no CC BY-NC data in repo, runs on CI).
  // 内联合成的 LoCoMo 结构样例（仓库不含 CC BY-NC 源数据，CI 上可直接运行）。
  const out: any[] = [];
  for (let ci = 0; ci < 10; ci += 1) {
    const conversation: Record<string, unknown> = {};
    for (let s = 1; s <= 12; s += 1) {
      const day = String(s).padStart(2, "0");
      conversation[`session_${s}`] = [
        { dia_id: `D${ci}:${s}:1`, speaker: "Caroline", text: `Session ${s} on day ${day} Caroline discussed hiking.` },
        { dia_id: `D${ci}:${s}:2`, speaker: "Melanie", text: `Session ${s} reply about hiking gear number ${s}.` },
      ];
      conversation[`session_${s}_date_time`] = `1:56 pm on ${day} May, 2023`;
    }
    const qa: any[] = [];
    const quotas: Record<number, number> = { 1: 8, 2: 10, 3: 6, 4: 12, 5: 10 };
    for (const [catStr, count] of Object.entries(quotas)) {
      const cat = Number(catStr);
      for (let qi = 0; qi < count; qi += 1) {
        qa.push({
          question: `Cat ${cat} question ${ci}-${qi}?`,
          answer: cat === 5 ? null : `answer-${ci}-${cat}-${qi}`,
          category: cat,
          evidence: [`D${ci}:1:1`],
        });
      }
    }
    out.push({ sample_id: `conv-${ci}`, conversation, qa });
  }
  return out;
}

function assertStratifiedContract(raw: any[], expectedCount: number): void {
  const manifest = buildStratifiedManifest(raw, 20261223);
  assert.equal(manifest.questions.length, expectedCount);
  const again = buildStratifiedManifest(raw, 20261223);
  assert.deepEqual(manifest.questions.map((q) => q.id), again.questions.map((q) => q.id), "fixed seed reproduces exact ids");
  const ids = new Set(manifest.questions.map((q) => q.id));
  assert.equal(ids.size, expectedCount, "no duplicate question ids");
  const devConvIds = new Set(manifest.questions.filter((q) => q.split === "dev").map((q) => q.ci));
  const holdConvIds = new Set(manifest.questions.filter((q) => q.split === "holdout").map((q) => q.ci));
  assert.deepEqual([...devConvIds].sort(), [6, 7]);
  for (const c of holdConvIds) assert.equal(devConvIds.has(c), false, "holdout conversations never overlap dev");
  const conv6 = manifest.convData["6"];
  const dates = new Set(conv6.turns.map((t: { isoDate: string }) => t.isoDate));
  assert.ok(dates.size >= 10, "conversation spans multiple distinct session dates");
  assert.ok(conv6.turns.every((t: { session: string; isoDate: string }) => t.session.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(t.isoDate)));
}

test("stratified manifest covers cat 4 single-hop heavily and keeps holdout disjoint from dev", async () => {
  // Always run on the inline synthetic fixture (CI-safe); also verify against real
  // LoCoMo when LOCOMO_DATA points to a local file.
  // 始终在内联合成样例上运行（CI 可跑）；若设置了 LOCOMO_DATA 指向本地真实数据则额外校验真实数据。
  // Synthetic fixture meets every per-conv quota cap (220 total); real LoCoMo
  // misses 2 items below quota (218 observed on locomo10).
  // 合成样例满足所有单会话配额上限（共 220 条）；真实 LoCoMo 有两条配额不足（locomo10 实测 218 条）。
  assertStratifiedContract(syntheticLocomo(), 220);
  const dataPath = process.env.LOCOMO_DATA;
  if (dataPath !== undefined && dataPath.trim() !== "") {
    const raw = JSON.parse(await readFile(dataPath, "utf8")) as any[];
    assertStratifiedContract(raw, 218);
  }
});

test("exactMcNemar rejects tiny discordant-pair anecdotes", () => {
  assert.equal(exactMcNemar({ b: 1, c: 6 }).significant, false);
  assert.equal(exactMcNemar({ b: 0, c: 12 }).significant, true);
});

test("parseSessionDate keeps the calendar day invariant regardless of host timezone", async () => {
  assert.equal(parseSessionDate("1:56 pm on 8 May, 2023").slice(0, 10), "2023-05-08");
  assert.equal(parseSessionDate("9:18 pm on 26 August, 2022").slice(0, 10), "2022-08-26");
  assert.equal(parseSessionDate("9:18 pm on 26 August, 2022"), "2022-08-26T12:00:00.000Z");
  const { parseSessionDate: publicBenchParse } = await import("../benchmark/memory-public/run.ts");
  assert.equal(publicBenchParse("1:56 pm on 8 May, 2023"), "2023-05-08T12:00:00.000Z");
});
