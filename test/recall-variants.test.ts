/**
 * Tests for pure recall variant expansion, bounded Levenshtein distance and
 * spelling recovery. Zero model or database calls.
 * 召回变体扩展、受限 Levenshtein 距离与拼写纠错的纯函数测试。零模型或数据库调用。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  editDistanceWithin,
  expandInflectionAndSpellingTerms,
  recoverUnknownTermSpellings,
} from "../src/memory/recall-variants.ts";

test("US/UK spelling variants map both ways with weight 0.9 and never mangle world or work", () => {
  const { variantWeights, candidateTerms } = expandInflectionAndSpellingTerms([
    "favorite", "favourite", "colour", "color", "world", "work", "organize",
  ]);
  assert.equal(variantWeights.get("favorite")?.get("favourite"), 0.9);
  assert.equal(variantWeights.get("favourite")?.get("favorite"), 0.9);
  assert.equal(variantWeights.get("colour")?.get("color"), 0.9);
  assert.equal(variantWeights.get("organize")?.get("organise"), 0.9);
  assert.equal(variantWeights.get("world")?.has("wourld"), false);
  assert.equal(variantWeights.get("work")?.has("wourk"), false);
  assert.ok(candidateTerms.includes("favourite") && candidateTerms.includes("color"));
});

test("inflection expansion handles -ing, -ed, doubled consonants, silent e, and -ies without noisy noun -ing", () => {
  const { variantWeights } = expandInflectionAndSpellingTerms([
    "developing", "hobbies", "running", "moved", "making", "stopped", "played", "tournament", "likes",
  ]);
  assert.ok(variantWeights.get("developing")?.has("develop"));
  assert.ok(variantWeights.get("developing")?.has("developed"));
  assert.ok(variantWeights.get("hobbies")?.has("hobby"));
  assert.ok(variantWeights.get("running")?.has("run"));
  assert.ok(variantWeights.get("moved")?.has("move"));
  assert.ok(variantWeights.get("making")?.has("make"));
  assert.ok(variantWeights.get("stopped")?.has("stop"));
  assert.ok(variantWeights.get("played")?.has("play"));
  assert.ok(variantWeights.get("likes")?.has("like"));
  assert.equal(variantWeights.get("running")?.get("run"), 0.85);
  assert.equal(variantWeights.get("running")?.get("running"), 1);
  assert.equal(variantWeights.get("tournament")?.has("tournamenting"), false, "plain nouns do not blindly gain -ing");
});

test("non-Latin and short tokens are preserved verbatim and per-term / global caps hold", () => {
  const many = Array.from({ length: 150 }, (_, index) => `tokenword${index}`);
  const { variantWeights, candidateTerms } = expandInflectionAndSpellingTerms(["周报", "rec", "a", ...many]);
  assert.deepEqual([...variantWeights.get("周报")!.entries()], [["周报", 1]]);
  assert.ok(variantWeights.has("周报"));
  assert.equal(variantWeights.get("rec")?.get("rec"), 1);
  assert.ok(candidateTerms.includes("周报"));
  assert.ok(candidateTerms.length <= 400, `candidateTerms cap respected, got ${candidateTerms.length}`);
  for (const map of variantWeights.values()) assert.ok(map.size <= 24, `per-term variant cap respected, got ${map.size}`);
});

test("editDistanceWithin handles classic cases and boundary limits", () => {
  // "reccommended" (12 chars, double c + double m) is distance 1 from "recommended" (11 chars);
  // "reccomended" (11 chars, double c + single m) is distance 2 (one insertion + one substitution).
  // "reccommended"（12 字符，双 c 双 m）与 "recommended"（11 字符）距离为 1；
  // "reccomended"（11 字符，双 c 单 m）与它的距离是 2（一次插入加一次替换）。
  assert.equal(editDistanceWithin("reccommended", "recommended", 1), true);
  assert.equal(editDistanceWithin("recomended", "recommended", 1), true);
  assert.equal(editDistanceWithin("reccomended", "recommended", 1), false);
  assert.equal(editDistanceWithin("reccomended", "recommended", 2), true);
  assert.equal(editDistanceWithin("kitten", "sitting", 2), false, "kitten -> sitting is classic distance 3");
  assert.equal(editDistanceWithin("kitten", "sitting", 3), true);
  assert.equal(editDistanceWithin("abc", "xyz", 1), false);
  assert.equal(editDistanceWithin("abc", "abc", 0), true);
});

test("recoverUnknownTermSpellings ranks close corrections and skips known or short words", () => {
  const queriedPrefixes: string[] = [];
  const recovered = recoverUnknownTermSpellings({
    unknownTerms: ["reccomended", "rec", "unmatchablezzz"],
    queryCandidates: (prefix) => {
      queriedPrefixes.push(prefix);
      if (prefix === "rec") return ["recommended", "recommend", "recording"];
      return [];
    },
  });
  assert.deepEqual(recovered.get("reccomended"), ["recommended"]);
  assert.equal(recovered.has("unmatchablezzz"), false);
  assert.deepEqual(queriedPrefixes, ["rec", "unm"]);
});

test("inflection plan never emits malformed forms like placeed, usuallys or laptopping", () => {
  const plan = expandInflectionAndSpellingTerms(["placed", "usually", "laptop", "charger"]);
  const placedVars = [...(plan.variantWeights.get("placed")?.keys() ?? [])];
  assert.ok(!placedVars.includes("placeed"), "must not emit placeed");
  assert.ok(placedVars.includes("place") && placedVars.includes("placing"), "placed expands to place and placing");
  const usuallyVars = [...(plan.variantWeights.get("usually")?.keys() ?? [])];
  assert.deepEqual(usuallyVars, ["usually"]);
  const laptopVars = [...(plan.variantWeights.get("laptop")?.keys() ?? [])];
  assert.ok(!laptopVars.includes("lapping") && !laptopVars.includes("laptoping"));
});
