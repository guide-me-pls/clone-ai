#!/usr/bin/env node
// Convert a deterministic slice of the upstream LoCoMo JSON into this suite's
// manifest format. The upstream dataset is not vendored; run this against a
// local download and keep the generated slice outside the repository or under
// an ignored results directory.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : fallback; };
const dataPath = flag("data");
const outPath = flag("out");
const count = Math.max(1, Number(flag("count", "20")));
const maxSessions = Math.max(2, Math.min(5, Number(flag("max-sessions", "4"))));
let seed = Number(flag("seed", "20261221")) >>> 0;
if (!dataPath || !outPath) {
  console.error("usage: node benchmark/persistence/import-locomo.mjs --data locomo10.json --out slice.json [--count 20] [--seed N] [--max-sessions 4]");
  process.exit(2);
}

function random() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let value = seed;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}

const stopwords = new Set(["the", "a", "an", "and", "or", "of", "in", "on", "at", "to", "is", "was", "were", "are", "be", "been", "for", "with", "from", "by", "this", "that", "it", "as", "his", "her", "their", "they", "he", "she", "i", "my", "me", "you", "your", "we", "our", "not", "no", "yes", "unknown", "mentioned"]);
const categoryNames = { 1: "multi-session", 2: "temporal", 3: "multi-session", 4: "recall", 5: "abstention" };

function evidenceSessions(evidence) {
  const sessions = new Set();
  for (const item of evidence ?? []) {
    const match = /^D(\d+):/.exec(String(item));
    if (match) sessions.add(Number(match[1]));
  }
  return [...sessions].sort((left, right) => left - right);
}

function answerTokens(answer) {
  const words = String(answer).toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return [...new Set(words.filter((word) => word.length >= 2 && !stopwords.has(word)))];
}

function sessionText(conversation, index) {
  const date = conversation[`session_${index}_date_time`] ?? "unknown time";
  const turns = conversation[`session_${index}`];
  if (!Array.isArray(turns) || turns.length === 0) return undefined;
  const lines = turns.slice(0, 40).map((turn) => {
    const speaker = turn.speaker ?? "Speaker";
    const text = String(turn.text ?? "").replace(/\s+/g, " ").trim();
    return text.length > 0 ? `${speaker}: ${text}` : undefined;
  }).filter(Boolean);
  if (lines.length === 0) return undefined;
  return `[Session ${index} — ${date}]\n${lines.join("\n")}`;
}

const raw = JSON.parse(await readFile(resolve(dataPath), "utf8"));
const samples = Array.isArray(raw) ? raw : [raw];
const candidates = [];
for (const sample of samples) {
  const conversation = sample.conversation ?? {};
  for (const [questionIndex, qa] of (sample.qa ?? []).entries()) {
    const abstention = qa.category === 5;
    const answer = String(abstention ? qa.adversarial_answer ?? "" : qa.answer ?? "").trim();
    const tokens = answerTokens(answer);
    if (!abstention && (!answer || answer.length > 60 || tokens.length === 0 || tokens.length > 5)) continue;
    if (!abstention && /^(yes|no|not mentioned|unknown)$/i.test(answer)) continue;
    const evidence = evidenceSessions(qa.evidence);
    if (evidence.length === 0 || evidence.length > maxSessions) continue;
    const transcript = evidence.map((index) => sessionText(conversation, index));
    if (transcript.some((value) => value === undefined)) continue;
    const available = Object.keys(conversation)
      .map((key) => /^session_(\d+)$/.exec(key))
      .filter(Boolean)
      .map((match) => Number(match[1]))
      .filter((index) => !evidence.includes(index) && conversation[`session_${index}`]?.length > 0);
    const distractors = [];
    while (distractors.length < Math.min(maxSessions - evidence.length, available.length) && available.length > 0) {
      const chosen = available.splice(Math.floor(random() * available.length), 1)[0];
      const text = sessionText(conversation, chosen);
      if (text !== undefined) distractors.push({ index: chosen, text });
    }
    const chosenSessions = [
      ...evidence.map((index) => ({ index, text: sessionText(conversation, index) })),
      ...distractors,
    ].sort((left, right) => left.index - right.index);
    candidates.push({
      id: `locomo-${sample.sample_id}-${questionIndex}`,
      category: categoryNames[qa.category] ?? "recall",
      sourceId: `${sample.sample_id}:${questionIndex}`,
      sourceCategory: qa.category,
      sessions: chosenSessions.map((item) => item.text),
      question: String(qa.question),
      referenceAnswer: answer,
      ...(abstention
        ? {
            mustInclude: [],
            mustIncludeAny: [["don't know", "do not know", "not mention", "no information", "unknown", "不知道", "没有提到", "没提到", "无法确定", "未提及"]],
            mustExclude: tokens,
          }
        : { mustInclude: tokens, mustExclude: [] }),
      evidence,
    });
  }
}

const byCategory = new Map();
for (const candidate of candidates) {
  const bucket = byCategory.get(candidate.category) ?? [];
  bucket.push(candidate);
  byCategory.set(candidate.category, bucket);
}
const order = ["recall", "temporal", "multi-session", "abstention"];
for (const bucket of byCategory.values()) {
  for (let index = bucket.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [bucket[index], bucket[swap]] = [bucket[swap], bucket[index]];
  }
}
const buckets = [...byCategory.entries()].sort((left, right) => order.indexOf(left[0]) - order.indexOf(right[0])).map(([, bucket]) => bucket);
const selected = [];
while (selected.length < count) {
  let added = false;
  for (const bucket of buckets) {
    if (bucket.length === 0 || selected.length >= count) continue;
    selected.push(bucket.shift());
    added = true;
  }
  if (!added) break;
}

const scenarios = selected.slice(0, count).map(({ evidence, sourceCategory, ...scenario }) => scenario);
const manifest = {
  format: 2,
  name: "locomo-upstream-slice",
  version: `2026-12-21.locomo.${scenarios.length}`,
  shape: "LoCoMo-style multi-session recall (converted upstream slice; keyword answers)",
  split: "development",
  source: "snap-research/locomo data/locomo10.json (CC BY-NC 4.0); not redistributed",
  license: "CC-BY-NC-4.0",
  scenarios,
};
await mkdir(dirname(resolve(outPath)), { recursive: true });
await writeFile(resolve(outPath), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Wrote ${scenarios.length} scenarios to ${outPath}`);
