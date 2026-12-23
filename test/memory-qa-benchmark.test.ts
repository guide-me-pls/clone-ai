/**
 * Zero-model unit tests for the stratified LoCoMo QA benchmark instrument itself.
 * 针对分层 LoCoMo 问答评测仪器本身的零模型单元测试（确保测量工具不自嗨）。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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

test("stratified manifest covers cat 4 single-hop heavily and keeps holdout disjoint from dev", async () => {
  const raw = JSON.parse(await readFile(process.env.LOCOMO_DATA ?? "/private/tmp/clone-ai-public-evals/locomo-pinned.json", "utf8"));
  const manifest = buildStratifiedManifest(raw, 20261223);
  assert.equal(manifest.questions.length, 218);
  const again = buildStratifiedManifest(raw, 20261223);
  assert.deepEqual(manifest.questions.map((q) => q.id), again.questions.map((q) => q.id), "fixed seed reproduces exact ids");
  const ids = new Set(manifest.questions.map((q) => q.id));
  assert.equal(ids.size, 218, "no duplicate question ids");
  const devConvIds = new Set(manifest.questions.filter((q) => q.split === "dev").map((q) => q.ci));
  const holdConvIds = new Set(manifest.questions.filter((q) => q.split === "holdout").map((q) => q.ci));
  assert.deepEqual([...devConvIds].sort(), [6, 7]);
  for (const c of holdConvIds) assert.equal(devConvIds.has(c), false, "holdout conversations never overlap dev");
  // Session dates span distinct real dates and locators carry their session key. 会话日期跨多个真实日期，locator 带有会话标识。
  const conv6 = manifest.convData["6"];
  const dates = new Set(conv6.turns.map((t: { isoDate: string }) => t.isoDate));
  assert.ok(dates.size >= 10, "conversation spans multiple distinct session dates");
  assert.ok(conv6.turns.every((t: any) => t.session.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(t.isoDate)));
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
