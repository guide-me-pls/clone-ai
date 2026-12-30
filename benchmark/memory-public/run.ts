#!/usr/bin/env node
/**
 * Public LoCoMo retrieval + source-readback benchmark against the real governed
 * store and `read_source_context` tool. LoCoMo is CC BY-NC 4.0: this script
 * verifies a pinned SHA-256 of the upstream file (or downloads it with
 * `--download` into a user cache outside the repo) and never redistributes the
 * dialogue text inside this MIT repository.
 * 公开 LoCoMo 检索与原话回读基准：直接检验真实受治理存储与 `read_source_context` 工具。
 * LoCoMo 采用 CC BY-NC 4.0 许可：脚本校验上游固定 SHA-256（或用 `--download` 下载到仓库外缓存），
 * 绝不把对话正文放进本 MIT 仓库再分发。
 *
 * Usage / 用法:
 *   node --experimental-strip-types benchmark/memory-public/run.ts --data /path/locomo10.json
 *   node --experimental-strip-types benchmark/memory-public/run.ts --download
 *   node --experimental-strip-types benchmark/memory-public/run.ts --data FILE --out result.json
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MdMemoryStore,
  SEMANTIC_CONTEXT_CE_OFFSET,
  SEMANTIC_CONTEXT_TOP,
  SEMANTIC_CONTEXT_WINDOW_RADIUS,
  SEMANTIC_DENSE_TOP,
  SEMANTIC_FACT_CE_OFFSET,
  SEMANTIC_FACT_DENSE_WEIGHT,
  SEMANTIC_FACT_TOP,
  SEMANTIC_LEXICAL_TOP,
  SEMANTIC_SPEAKER_MISMATCH_PENALTY,
} from "../../src/memory/md-memory-store.ts";
import { getDefaultSemanticReranker } from "../../src/memory/local-semantic-reranker.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import { readSourceContext } from "../../src/main-agent/tools/read-source-context.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

export interface PublicSourceSpec {
  dataset: string;
  upstreamUrl: string;
  sha256: string;
  license: string;
  devConversations: number[];
  fixedPublicQuestionIndices: Record<string, number[]>;
}

interface FlatTurn {
  id: string;
  index: number;
  session: string;
  date: string;
  speaker: string;
  text: string;
  occurredAt: string;
}

const MONTH_INDEX: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};

/**
 * Parses a session date header to noon UTC on its calendar day. Using
 * `Date.parse("8 May, 2023")` + `toISOString()` shifted the day back by one in
 * UTC+8 (local midnight -> previous day 16:00Z); explicit UTC construction keeps
 * the calendar day invariant in every timezone.
 * 把会话日期头解析为该日历日的 UTC 正午。`Date.parse("8 May, 2023")` 再转
 * `toISOString()` 在东八区会把日期退成前一天（本地零点 = 前一天 16:00Z）；
 * 显式按 UTC 年月日构造保证任何时区下日历日期不变。
 */
export function parseSessionDate(value: string): string {
  const match = String(value).match(/(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})/);
  if (match !== null) {
    const day = Number(match[1]);
    const month = MONTH_INDEX[match[2]!.toLowerCase()];
    const year = Number(match[3]);
    if (month !== undefined && Number.isFinite(day) && day >= 1 && day <= 31 && Number.isFinite(year)) {
      return new Date(Date.UTC(year, month, day, 12, 0, 0)).toISOString();
    }
  }
  const direct = Date.parse(value);
  if (Number.isFinite(direct)) return new Date(direct).toISOString();
  return "2023-05-07T12:00:00.000Z";
}

/** Flattens one LoCoMo conversation into chronological turns. 把一段 LoCoMo 会话展开为按时间排列的发言。 */
export function flattenConversation(conversation: Record<string, unknown>): FlatTurn[] {
  const keys = Object.keys(conversation)
    .filter((key) => /^session_\d+$/.test(key))
    .sort((left, right) => Number(left.split("_")[1]) - Number(right.split("_")[1]));
  const turns: FlatTurn[] = [];
  for (const key of keys) {
    const rows = conversation[key] as Array<{ dia_id: string; speaker: string; text: string }>;
    const occurredAt = parseSessionDate(String(conversation[`${key}_date_time`] ?? ""));
    for (const row of rows) {
      turns.push({
        id: row.dia_id,
        index: turns.length,
        session: key,
        date: String(conversation[`${key}_date_time`] ?? ""),
        speaker: row.speaker,
        text: row.text,
        occurredAt,
      });
    }
  }
  return turns;
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Loads and hash-verifies the pinned upstream LoCoMo file (or downloads it into cacheDir). 读取并校验固定哈希的上游文件（或下载到缓存目录）。 */
export async function loadVerifiedLocomo(spec: PublicSourceSpec, options: { dataPath?: string; cacheDir?: string; download?: boolean }): Promise<{ raw: any[]; path: string }> {
  const cacheDir = options.cacheDir ?? join(process.env.HOME ?? tmpdir(), ".cache", "clone-ai", "benchmarks");
  const candidates = [
    ...(options.dataPath !== undefined ? [options.dataPath] : []),
    join(cacheDir, "locomo10.json"),
  ];
  for (const path of candidates) {
    try {
      const buf = await readFile(path);
      const digest = sha256(buf);
      if (digest !== spec.sha256) {
        throw new Error(`LoCoMo SHA-256 mismatch at ${path}: expected ${spec.sha256}, got ${digest}. Refusing to score a drifted dataset.`);
      }
      return { raw: JSON.parse(buf.toString("utf8")), path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
  if (options.download !== true) {
    throw new Error(`LoCoMo not found locally. Pass --data FILE or --download to fetch ${spec.upstreamUrl} into ${cacheDir} (CC BY-NC 4.0, not redistributed in this repo).`);
  }
  const response = await fetch(spec.upstreamUrl);
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256(bytes);
  if (digest !== spec.sha256) throw new Error(`Downloaded LoCoMo SHA-256 mismatch: expected ${spec.sha256}, got ${digest}.`);
  await mkdir(cacheDir, { recursive: true });
  const target = join(cacheDir, "locomo10.json");
  await writeFile(target, bytes);
  return { raw: JSON.parse(bytes.toString("utf8")), path: target };
}

interface GeneratedFactFile {
  facts?: Array<{ ci?: unknown; dia?: unknown; key?: unknown; fact?: unknown }>;
}

interface QueryProbeFile {
  rows?: Array<{ id?: unknown; queries?: unknown }>;
}

/** Loads an external fact-key fixture (derived from raw turns, never shipped in this repo). 读取仓库外的派生事实键夹具。 */
export async function loadSemanticFactKeys(path: string): Promise<{ byDia: Map<string, string[]>; count: number; sha256: string }> {
  const buffer = await readFile(path);
  const parsed = JSON.parse(buffer.toString("utf8")) as GeneratedFactFile;
  if (!Array.isArray(parsed.facts)) throw new Error(`Fact-key fixture at ${path} must contain a facts array.`);
  const byDia = new Map<string, string[]>();
  const seen = new Set<string>();
  let count = 0;
  for (const item of parsed.facts) {
    const ci = Number(item.ci);
    const dia = typeof item.dia === "string" ? item.dia.trim() : "";
    const keyText = typeof item.key === "string" ? item.key : typeof item.fact === "string" ? item.fact : "";
    const text = keyText.replace(/\s+/gu, " ").trim();
    if (!Number.isInteger(ci) || dia.length === 0 || text.length < 3) continue;
    const mapKey = `${ci}\u0000${dia}`;
    const unique = `${mapKey}\u0000${text}`;
    if (seen.has(unique)) continue;
    seen.add(unique);
    let keys = byDia.get(mapKey);
    if (keys === undefined) {
      keys = [];
      byDia.set(mapKey, keys);
    }
    keys.push(text);
    count += 1;
  }
  return { byDia, count, sha256: sha256(buffer) };
}

export async function loadSemanticQueryProbes(path: string): Promise<{ byId: Map<string, string[]>; count: number; sha256: string }> {
  const buffer = await readFile(path);
  const parsed = JSON.parse(buffer.toString("utf8")) as QueryProbeFile;
  if (!Array.isArray(parsed.rows)) throw new Error("Query-probe fixture at " + path + " must contain a rows array.");
  const byId = new Map<string, string[]>();
  let count = 0;
  for (const row of parsed.rows) {
    if (typeof row.id !== "string" || !Array.isArray(row.queries)) continue;
    const queries = [...new Set(row.queries.filter((item): item is string => typeof item === "string").map((item) => item.replace(/\s+/gu, " ").trim()).filter((item) => item.length > 2))].slice(0, 4);
    if (queries.length === 0) continue;
    byId.set(row.id, queries);
    count += queries.length;
  }
  return { byId, count, sha256: sha256(buffer) };
}

interface SplitAccumulator {
  questions: number;
  complete6: number;
  complete10: number;
  complete16: number;
  sum6: number;
  sum10: number;
  sum16: number;
  readbackComplete16: number;
  readbackSum16: number;
  cat5Count: number;
  cat5TrapAt4: number;
  cat5TrapAt10: number;
}

function newAccumulator(): SplitAccumulator {
  return { questions: 0, complete6: 0, complete10: 0, complete16: 0, sum6: 0, sum10: 0, sum16: 0, readbackComplete16: 0, readbackSum16: 0, cat5Count: 0, cat5TrapAt4: 0, cat5TrapAt10: 0 };
}

function finalize(acc: SplitAccumulator) {
  const ratio = (value: number, base = acc.questions) => Number((value / Math.max(1, base)).toFixed(4));
  return {
    questions: acc.questions,
    recallAllAt6: ratio(acc.complete6),
    recallAllAt10: ratio(acc.complete10),
    recallAllAt16: ratio(acc.complete16),
    recallAt6: ratio(acc.sum6),
    recallAt10: ratio(acc.sum10),
    recallAt16: ratio(acc.sum16),
    readbackEvidenceAllAt16: ratio(acc.readbackComplete16),
    readbackEvidenceRecallAt16: ratio(acc.readbackSum16),
    adversarialCat5: { questions: acc.cat5Count, trapInTop4Rate: ratio(acc.cat5TrapAt4, acc.cat5Count), trapInTop10Rate: ratio(acc.cat5TrapAt10, acc.cat5Count) },
  };
}

export async function runMemoryPublicEval(options: { dataPath?: string; cacheDir?: string; download?: boolean; factKeysPath?: string; queryProbesPath?: string; conversations?: number[] } = {}) {
  const spec: PublicSourceSpec = JSON.parse(await readFile(join(here, "source.json"), "utf8"));
  const { raw, path: dataPath } = await loadVerifiedLocomo(spec, options);
  const factFixture = options.factKeysPath === undefined ? undefined : await loadSemanticFactKeys(options.factKeysPath);
  const probeFixture = options.queryProbesPath === undefined ? undefined : await loadSemanticQueryProbes(options.queryProbesPath);
  const splits = { all: newAccumulator(), dev: newAccumulator(), holdout: newAccumulator() };
  const feyaSix = newAccumulator();
  const feyaPerCase: any[] = [];
  const latencies: number[] = [];
  const semanticReranker = await getDefaultSemanticReranker();

  const conversationIndices = options.conversations ?? raw.map((_, index) => index);
  for (const ci of conversationIndices) {
    if (!Number.isInteger(ci) || ci < 0 || ci >= raw.length) throw new Error(`Conversation index out of range: ${ci}`);
    const sample = raw[ci];
    const turns = flattenConversation(sample.conversation);
    const dir = await mkdtemp(join(tmpdir(), "clone-ai-locomo-eval-"));
    const store = new MdMemoryStore({
      dataDirectory: dir,
      ...(semanticReranker === null ? {} : { semanticReranker }),
    });
    const journal = createJournalStore(dir);
    const evidenceIdByDia = new Map<string, string>();
    const diaByEvidenceId = new Map<string, string>();
    const runId = `locomo-${sample.sample_id}`;
    try {
      await journal.append({ type: "run.created", runId, payload: { id: runId } });
      const evRows = turns.map((turn, index) => ({
        id: `ev-${sample.sample_id}-${index}`,
        runId,
        stepId: "locomo-haystack",
        producedBy: "benchmark",
        kind: "observation" as const,
        summary: turn.text.slice(0, 600),
        locator: `${sample.sample_id}#${index}`,
        createdAt: turn.occurredAt,
      }));
      if (journal.appendBatch !== undefined) {
        await journal.appendBatch(evRows.map((payload) => ({ type: "evidence.recorded" as const, runId, payload })));
      }
      for (let index = 0; index < turns.length; index += 1) {
        const turn = turns[index]!;
        const summary = turn.text.trim().length >= 3 ? turn.text.slice(0, 280) : `${turn.speaker} said: ${turn.text}`.slice(0, 280);
        const factKeys = factFixture?.byDia.get(`${ci}\u0000${turn.id}`);
        const entry = await store.commit({
          summary,
          content: `${turn.date} ${turn.speaker}: ${turn.text}`,
          type: "fact",
          confidence: "medium",
          sensitivity: "public",
          sourceRunId: runId,
          speaker: turn.speaker,
          sourceEvidenceIds: [`ev-${sample.sample_id}-${index}`],
          occurredAt: turn.occurredAt,
          ...(factKeys === undefined ? {} : { semanticFactKeys: factKeys }),
        });
        evidenceIdByDia.set(turn.id, `ev-${sample.sample_id}-${index}`);
        diaByEvidenceId.set(`ev-${sample.sample_id}-${index}`, turn.id);
      }

      for (let qi = 0; qi < sample.qa.length; qi += 1) {
        const qa = sample.qa[qi];
        const question = String(qa.question);
        const probeQueries = probeFixture?.byId.get(sample.sample_id + "-q" + qi) ?? [];
        const t0 = performance.now();
        const recallOptions = probeQueries.length === 0 ? { maxResults: 6 } : { maxResults: 6, additionalQueries: probeQueries };
        const r6 = await store.recall(question, recallOptions);
        latencies.push(performance.now() - t0);
        const r10 = await store.recall(question, { ...recallOptions, maxResults: 10 });
        const r16 = await store.recall(question, { ...recallOptions, maxResults: 16 });
        const idSet = (rows: typeof r6) => rows.map((item) => item.entry.sourceEvidenceIds[0]).filter((x): x is string => typeof x === "string").map((eid) => diaByEvidenceId.get(eid) ?? "");

        if (qa.category === 5) {
          const trap = new Set<string>((qa.evidence ?? []) as string[]);
          const ids4 = idSet(r6.slice(0, 4));
          const ids10 = idSet(r10);
          for (const acc of [splits.all, ci === 6 || ci === 7 ? splits.dev : splits.holdout]) {
            acc.cat5Count += 1;
            if (ids4.some((d) => trap.has(d))) acc.cat5TrapAt4 += 1;
            if (ids10.some((d) => trap.has(d))) acc.cat5TrapAt10 += 1;
          }
          continue;
        }
        if (![1, 2, 4].includes(Number(qa.category)) || !Array.isArray(qa.evidence) || qa.evidence.length === 0) continue;

        // Readback path: model calls read_source_context on top recalled memories with neighbors: 1
        const targets = [...new Set(r6.slice(0, 4).map((item) => item.entry.id))];
        const readbackDia = new Set<string>(idSet(r16));
        for (const memId of targets) {
          const rb = await readSourceContext({ dataDirectory: dir, memoryId: memId, neighbors: 1 });
          for (const eid of rb.evidenceIds) {
            const d = diaByEvidenceId.get(eid);
            if (d !== undefined && readbackDia.size < 24) readbackDia.add(d);
          }
        }

        const gold = qa.evidence as string[];
        const has = (sel: Iterable<string>, g: string) => new Set(sel).has(g);
        const k6 = idSet(r6), k10 = idSet(r10), k16 = idSet(r16), rb = [...readbackDia];
        const h6 = gold.filter((g) => has(k6, g)).length;
        const h10 = gold.filter((g) => has(k10, g)).length;
        const h16 = gold.filter((g) => has(k16, g)).length;
        const hrb = gold.filter((g) => has(rb, g)).length;
        const isFeyaSix = (spec.fixedPublicQuestionIndices[String(ci)] ?? []).includes(qi);
        const targetsAcc = [splits.all, ci === 6 || ci === 7 ? splits.dev : splits.holdout, ...(isFeyaSix ? [feyaSix] : [])];
        for (const acc of targetsAcc) {
          acc.questions += 1;
          if (h6 === gold.length) acc.complete6 += 1;
          if (h10 === gold.length) acc.complete10 += 1;
          if (h16 === gold.length) acc.complete16 += 1;
          if (hrb === gold.length) acc.readbackComplete16 += 1;
          acc.sum6 += h6 / gold.length;
          acc.sum10 += h10 / gold.length;
          acc.sum16 += h16 / gold.length;
          acc.readbackSum16 += hrb / gold.length;
        }
        if (isFeyaSix) {
          feyaPerCase.push({ id: `${sample.sample_id}-q${qi}`, question, gold, k6Hits: h6, k16Hits: h16, readbackHits: hrb });
        }
      }
    } finally {
      await store.close();
      (journal as { close?: () => void }).close?.();
      await rm(dir, { recursive: true, force: true });
    }
  }

  latencies.sort((a, b) => a - b);
  return {
    benchmark: "locomo-public-retrieval-and-readback",
    version: 1,
    dataset: { name: spec.dataset, sha256: spec.sha256, sourceUrl: spec.upstreamUrl, license: spec.license, localFile: dataPath },
    provider: "no provider",
    params: {
      granularity: "turn", maxResults: [6, 10, 16], minRatio: 0.2, readbackNeighbors: 1, readbackMaxItems: 24, seed: 0,
      retrieval: semanticReranker === null ? "lexical" : semanticReranker.modelId,
      retrievalParams: {
        denseTop: SEMANTIC_DENSE_TOP,
        lexicalTop: SEMANTIC_LEXICAL_TOP,
        contextTop: SEMANTIC_CONTEXT_TOP,
        contextWindowRadius: SEMANTIC_CONTEXT_WINDOW_RADIUS,
        contextCeOffset: SEMANTIC_CONTEXT_CE_OFFSET,
        factTop: SEMANTIC_FACT_TOP,
        factCeOffset: SEMANTIC_FACT_CE_OFFSET,
        factDenseWeight: SEMANTIC_FACT_DENSE_WEIGHT,
        speakerMismatchPenalty: SEMANTIC_SPEAKER_MISMATCH_PENALTY,
      },
      conversations: conversationIndices,
      semanticFactKeys: factFixture === undefined
        ? null
        : { file: options.factKeysPath, sha256: factFixture.sha256, count: factFixture.count },
      semanticQueryProbes: probeFixture === undefined
        ? null
        : { file: options.queryProbesPath, sha256: probeFixture.sha256, count: probeFixture.count },
    },
    metrics: {
      all: finalize(splits.all),
      dev: finalize(splits.dev),
      holdout: finalize(splits.holdout),
      feyaSix: finalize(feyaSix),
      feyaPerCase,
      recallLatencyMs: { count: latencies.length, mean: Number((latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)).toFixed(2)), p50: Number((latencies[Math.floor(latencies.length * 0.5)] ?? 0).toFixed(2)), p95: Number((latencies[Math.floor(latencies.length * 0.95)] ?? 0).toFixed(2)) },
    },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Usage: node --experimental-strip-types benchmark/memory-public/run.ts [--data FILE] [--download] [--fact-keys FILE] [--query-probes FILE] [--conversations 6,7] [--out FILE]");
    return;
  }
  const value = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const conversationsRaw = value("--conversations");
  const report = await runMemoryPublicEval({
    ...(value("--data") !== undefined ? { dataPath: value("--data") } : {}),
    ...(value("--cache-dir") !== undefined ? { cacheDir: value("--cache-dir") } : {}),
    ...(value("--fact-keys") !== undefined ? { factKeysPath: value("--fact-keys") } : {}),
    ...(value("--query-probes") !== undefined ? { queryProbesPath: value("--query-probes") } : {}),
    ...(conversationsRaw !== undefined
      ? { conversations: conversationsRaw.split(",").map((item) => Number(item.trim())).filter((item) => Number.isInteger(item)) }
      : {}),
    download: args.includes("--download"),
  });
  const out = value("--out");
  if (out !== undefined) {
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report.metrics, null, 2));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error); process.exit(1); });
}
