/**
 * Evidence-window retrieval and window-level LLM reranking.
 * Expands lexical anchor memories into coherent dialogue windows with explicit per-line date & speaker
 * headers, merges overlapping windows without repeating turns, and reranks whole windows with an LLM.
 * 证据小窗口检索与窗口级 LLM 重排：将词法锚点扩展为带日期与说话人标签的连贯对话窗口并合并去重，
 * 再交由 LLM 按窗口做相关性排序。绝不改写原话，严格由底层过滤 secret 与 knownAt 边界。
 */
import { formatRecallDateTag } from "./semantic-rerank.ts";
import { renderRelativeTimeNotes } from "./relative-time.ts";
import { readSessionWindowsBatch } from "../main-agent/tools/read-source-context.ts";

export interface WindowTurn {
  turnId: string;
  speaker: string;
  at: string;
  dateTag: string;
  text: string;
  isSource: boolean;
}

export interface EvidenceWindow {
  windowKey: string;
  anchorMemoryIds: string[];
  primaryMemoryId: string;
  score: number;
  turns: WindowTurn[];
  textForRerank: string;
}

export interface BuildWindowOptions {
  prev?: number;
  next?: number;
  maxTurnsPerWindow?: number;
  maxWindowChars?: number;
}

/** Removes leading `Speaker:` so rendering `[date] Speaker: text` never duplicates speaker names. 剥离重复说话人前缀。 */
export function stripLeadingSpeaker(text: string, speaker: string): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  const prefix = `${speaker.toLowerCase()}:`;
  return clean.toLowerCase().startsWith(prefix) ? clean.slice(prefix.length).trim() : clean;
}

/**
 * Builds deduplicated, merged evidence windows from ranked anchors and their session slices.
 * Turns keep exact chronological order within a session; a single turn never appears in two rendered windows
 * (when windows are merged their union is taken; when selecting later windows, only non-overlapping windows are picked).
 * 从有序锚点及其会话切片构建合并去重的证据窗口：同一句原话绝不跨窗口重复出现，严格保持时间顺序。
 */
export function buildEvidenceWindows(
  slices: ReadonlyArray<{ memoryId: string; sessionKey: string; turns: ReadonlyArray<{ turnId: string; speaker: string; at: string; text: string; isSource: boolean }> }>,
  anchorOrder: ReadonlyArray<{ id: string; score: number }>,
  options: BuildWindowOptions = {},
): EvidenceWindow[] {
  const prev = options.prev ?? 1;
  const next = options.next ?? 2;
  const maxTurns = options.maxTurnsPerWindow ?? 5;
  const maxChars = options.maxWindowChars ?? 950;

  // Global ordered turn table per session, plus per-anchor source turn ids.
  // 按会话组织的全局有序原话表，以及每个锚点对应的源句 id 列表。
  const sessionTurns = new Map<string, WindowTurn[]>();
  const turnPosInSession = new Map<string, Map<string, number>>(); // sessionKey -> (turnId -> idx)
  const anchorSrcIds = new Map<string, string[]>();

  for (const slice of slices) {
    if (slice.sessionKey.length === 0 || slice.turns.length === 0) continue;
    let table = sessionTurns.get(slice.sessionKey);
    if (table === undefined) { table = []; sessionTurns.set(slice.sessionKey, table); turnPosInSession.set(slice.sessionKey, new Map()); }
    const posMap = turnPosInSession.get(slice.sessionKey)!;
    for (const t of slice.turns) {
      if (!posMap.has(t.turnId)) {
        posMap.set(t.turnId, table.length);
        table.push({
          turnId: t.turnId,
          speaker: t.speaker,
          at: t.at,
          dateTag: formatRecallDateTag(t.at) || String(t.at || "").slice(0, 10),
          text: stripLeadingSpeaker(t.text, t.speaker),
          isSource: t.isSource,
        });
      }
    }
    const srcs = slice.turns.filter((t) => t.isSource).map((t) => t.turnId);
    anchorSrcIds.set(slice.memoryId, srcs);
  }

  // Build per-anchor initial windows in anchor score order
  // 按锚点相关性分数顺序构建每个锚点的初始窗口。
  const rawWins: Array<{ sessionKey: string; sIdx: number; eIdx: number; primaryId: string; memIds: string[]; score: number; order: number }> = [];
  anchorOrder.forEach((a, orderIdx) => {
    const srcs = anchorSrcIds.get(a.id) ?? [];
    let sess = "";
    for (const slice of slices) if (slice.memoryId === a.id && slice.sessionKey.length > 0) { sess = slice.sessionKey; break; }
    if (sess.length === 0 || srcs.length === 0) return;
    const table = sessionTurns.get(sess)!;
    const posMap = turnPosInSession.get(sess)!;
    const indices = srcs.map((id) => posMap.get(id)).filter((x): x is number => x !== undefined);
    if (indices.length === 0) return;
    const firstIdx = Math.min(...indices);
    const lastIdx = Math.max(...indices);
    let sIdx = Math.max(0, firstIdx - prev);
    let eIdx = Math.min(table.length - 1, lastIdx + next);
    if (eIdx - sIdx + 1 > maxTurns) eIdx = sIdx + maxTurns - 1;
    rawWins.push({ sessionKey: sess, sIdx, eIdx, primaryId: a.id, memIds: [a.id], score: a.score, order: orderIdx });
  });

  // Group windows by session and merge overlapping/touching windows (keeping non-overlapping union up to maxTurns)
  // 按会话聚合窗口，合并重叠或首尾相接的区间（不超过单窗口最大句数上限）。
  const bySession = new Map<string, typeof rawWins>();
  for (const w of rawWins) {
    const arr = bySession.get(w.sessionKey) ?? [];
    arr.push(w);
    bySession.set(w.sessionKey, arr);
  }

  const mergedList: Array<{ sessionKey: string; sIdx: number; eIdx: number; primaryId: string; memIds: string[]; score: number; order: number }> = [];
  for (const arr of bySession.values()) {
    arr.sort((x, y) => x.sIdx - y.sIdx);
    const merged: typeof arr = [];
    for (const w of arr) {
      const last = merged[merged.length - 1];
      if (last && w.sIdx <= last.eIdx + 1) {
        const candidateEnd = Math.max(last.eIdx, w.eIdx);
        const table = sessionTurns.get(w.sessionKey)!;
        if (candidateEnd - last.sIdx + 1 <= maxTurns) {
          last.eIdx = candidateEnd;
          last.memIds.push(...w.memIds.filter((id) => !last.memIds.includes(id)));
          last.score = Math.max(last.score, w.score);
          if (w.order < last.order) { last.order = w.order; last.primaryId = w.primaryId; }
          continue;
        }
      }
      merged.push({ ...w, memIds: [...w.memIds] });
    }
    mergedList.push(...merged);
  }

  // Sort final candidate windows by relevance (score first, tie-break anchor order)
  // 最终候选窗口按相关性分数降序排列（同分按锚点原顺序）。
  mergedList.sort((a, b) => b.score - a.score || a.order - b.order);
  const out: EvidenceWindow[] = [];
  const coveredTurnIds = new Set<string>();
  for (const m of mergedList) {
    const table = sessionTurns.get(m.sessionKey)!;
    const turns = table.slice(m.sIdx, m.eIdx + 1);
    // Drop turns already covered by higher-ranked windows so selected windows never repeat utterances
    // 剔除已被更高分窗口覆盖的原话，保证最终窗口之间绝不重复句子。
    const freshTurns = turns.filter((t) => !coveredTurnIds.has(t.turnId));
    if (freshTurns.length === 0) continue;
    const renderLine = (t: WindowTurn): string => {
      const tag = t.dateTag.startsWith("[") ? t.dateTag : `[${t.dateTag}]`;
      return `${tag} ${t.speaker}: ${t.text}${renderRelativeTimeNotes(t.text, t.at, 2)}`;
    };
    const render = (ts: readonly WindowTurn[]): string => ts.map(renderLine).join("\n");
    // Trim non-source padding turns first when over budget so the anchor's own
    // evidence sentence is never dropped merely for sitting late in a window.
    // 超预算时优先裁掉非源句的前后铺垫，绝不只因证据源句排在后半段就把它砍掉。
    let used = freshTurns;
    let text = render(used);
    while (text.length > maxChars && used.length > 1) {
      let dropIdx = -1;
      for (let i = used.length - 1; i >= 0; i -= 1) {
        if (!used[i]!.isSource) { dropIdx = i; break; }
      }
      if (dropIdx === -1) {
        for (let i = 0; i < used.length; i += 1) {
          if (!used[i]!.isSource) { dropIdx = i; break; }
        }
      }
      if (dropIdx === -1) used = used.slice(0, -1);
      else used = [...used.slice(0, dropIdx), ...used.slice(dropIdx + 1)];
      text = render(used);
    }
    const primary = m.primaryId;
    out.push({
      windowKey: `${primary}:${used[0]!.turnId}`,
      anchorMemoryIds: m.memIds,
      primaryMemoryId: primary,
      score: m.score,
      turns: used,
      textForRerank: text,
    });
    for (const t of used) coveredTurnIds.add(t.turnId);
  }
  return out;
}

const WINDOW_RERANK_SYSTEM = "You are an expert memory retrieval reranker. Candidates are coherent DIALOGUE WINDOWS (each line is labelled with its exact date and speaker). Given the user's question, rank and select the windows that best help answer it: include windows with the direct answer AND distinct windows covering different parts of a multi-part or multi-hop question (prefer diverse windows over near-duplicates of the same tiny fact). Speaker attribution is critical: each line belongs ONLY to the speaker named on that line — do not treat James's statement about John as John's own statement. Return ONLY a JSON object: {\"ranked\": [<1-based window numbers>]} ordered most relevant first.";

/** Parses window rerank JSON output; supports explicit empty `ranked: []`. 解析窗口重排 JSON，支持合法空选择。 */
export function parseWindowRerankOutput(raw: string, poolLen: number): { ok: boolean; indices: number[] } {
  const t = String(raw ?? "").trim();
  const m = t.startsWith("{") ? t : (t.match(/\{[\s\S]*\}/)?.[0] ?? "");
  if (m.length === 0) return { ok: false, indices: [] };
  try {
    const obj = JSON.parse(m) as { ranked?: unknown };
    if (!Array.isArray(obj.ranked)) return { ok: false, indices: [] };
    const out: number[] = [];
    for (const v of obj.ranked) {
      if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= poolLen) {
        const z = v - 1;
        if (!out.includes(z)) out.push(z);
      }
    }
    return { ok: true, indices: out };
  } catch {
    return { ok: false, indices: [] };
  }
}

export interface WindowRecallResult {
  windows: WindowCandidateResultItem[];
  applied: boolean;
  poolSize: number;
}

export interface WindowCandidateResultItem {
  window: EvidenceWindow;
  selectedByModel: boolean;
}

export interface RunWindowRecallOptions {
  anchorPoolSize?: number;
  anchorMinRatio?: number;
  prev?: number;
  next?: number;
  maxSendWindows?: number;
  maxWindowsOut?: number;
  maxCharsOut?: number;
  timeoutMs?: number;
  rerank?: boolean;
  complete?: (prompt: { system: string; user: string }) => Promise<string>;
}

/**
 * End-to-end window recall pipeline: lexical anchors -> session windows -> optional LLM window rerank.
 * 端到端窗口召回：词法锚点 -> 会话证据窗口 -> 可选的 LLM 窗口重排与精选。
 */
export async function runWindowRecall(
  dataDirectory: string,
  queryText: string,
  anchorCandidates: ReadonlyArray<{ memory: { id: string; score?: number; sensitivity?: string }; score: number }>,
  options: RunWindowRecallOptions,
): Promise<{ selected: EvidenceWindow[]; applied: boolean; poolWindows: number }> {
  const anchors = anchorCandidates
    .filter((c) => c.memory.sensitivity !== "secret")
    .slice(0, options.anchorPoolSize ?? 28)
    .map((c) => ({ id: c.memory.id, score: c.score }));
  const slices = await readSessionWindowsBatch({ dataDirectory, memoryIds: anchors.map((a) => a.id), radius: 4 });
  const windows = buildEvidenceWindows(slices, anchors, {
    ...(options.prev !== undefined ? { prev: options.prev } : {}),
    ...(options.next !== undefined ? { next: options.next } : {}),
  });
  const sendCount = Math.min(windows.length, options.maxSendWindows ?? 20);
  const sendPool = windows.slice(0, sendCount);
  if (sendPool.length === 0) return { selected: [], applied: false, poolWindows: 0 };
  if (options.rerank === false) {
    return { selected: windows.slice(0, options.maxWindowsOut ?? 8), applied: false, poolWindows: windows.length };
  }
  const lines = sendPool.map((w, i) => `[Window ${i + 1}] (anchor score ${w.score.toFixed(2)})\n${w.textForRerank}`);
  const userPrompt = `Question: ${queryText}\n\nCandidate dialogue windows (1-${sendPool.length}):\n\n${lines.join("\n\n")}`;
  let timer: NodeJS.Timeout | undefined;
  const timeoutMs = options.timeoutMs ?? 12_000;
  try {
    const raw = await Promise.race([
      (options.complete ? options.complete({ system: WINDOW_RERANK_SYSTEM, user: userPrompt }) : Promise.reject(new Error('no complete callback'))),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("window rerank timeout")), timeoutMs); }),
    ]);
    const parsed = parseWindowRerankOutput(raw, sendPool.length);
    if (!parsed.ok) return { selected: windows.slice(0, options.maxWindowsOut ?? 8), applied: false, poolWindows: windows.length };
    const chosen: EvidenceWindow[] = [];
    const maxWin = options.maxWindowsOut ?? 10;
    const maxChars = options.maxCharsOut ?? 3_800;
    let chars = 0;
    for (const idx of parsed.indices) {
      if (chosen.length >= maxWin) break;
      const w = sendPool[idx];
      if (w === undefined) continue;
      const wChars = w.textForRerank.length + 40;
      if (chosen.length >= 3 && chars + wChars > maxChars) continue;
      chosen.push(w);
      chars += wChars;
    }
    // Explicit empty selection by model: if very few windows were chosen and char budget allows, backfill with top-lexical windows
    // 模型选得太少时（显式空选或过保守）按预算用高分词法窗口保底补齐，防止上下文为空。
    // (controlled by env CLONE_AI_WINDOW_BACKFILL default 1 to prevent empty context on over-conservative LLM).
    // （由 `CLONE_AI_WINDOW_BACKFILL` 控制，默认 1，避免模型过保守导致返回空上下文）。
    if (process.env.CLONE_AI_WINDOW_BACKFILL !== "0" && chosen.length < Math.min(3, sendPool.length)) {
      for (const w of windows) {
        if (chosen.length >= Math.min(4, windows.length)) break;
        if (chosen.includes(w)) continue;
        const wChars = w.textForRerank.length + 40;
        if (chars + wChars > maxChars) continue;
        chosen.push(w);
        chars += wChars;
      }
    }
    if (chosen.length === 0 && windows.length > 0) return { selected: windows.slice(0, Math.min(3, windows.length)), applied: true, poolWindows: windows.length };
    return { selected: chosen, applied: true, poolWindows: windows.length };
  } catch {
    return { selected: windows.slice(0, options.maxWindowsOut ?? 8), applied: false, poolWindows: windows.length };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface WindowPrefetchResult {
  text: string;
  windowCount: number;
  memoryIds: string[];
  rerankApplied: boolean;
  elapsedMs: number;
}

/**
 * Builds an opt-in turn-start verbatim evidence-window bundle via LLM window reranking.
 * Separate from `pushRelevantMemories` (whose summary-only default stays untouched).
 * Secret entries are excluded by anchor filtering and `readSessionWindowsBatch`.
 * 构建可选的回合开头原话窗口上下文包（供宿主预注入显式调用），与默认只推摘要的推送完全分离。
 */
export async function buildWindowPrefetchBundle(
  dataDirectory: string,
  query: string,
  options: {
    maxWindows?: number;
    maxChars?: number;
    timeoutMs?: number;
    rerankComplete?: (prompt: { system: string; user: string; model?: string; temperature: number }) => Promise<string>;
  } = {},
): Promise<WindowPrefetchResult | undefined> {
  const q = query.trim();
  if (q.length === 0) return undefined;
  const t0 = Date.now();
  const { GovernedMemorySource } = await import("./md-memory-store.ts");
  const { resolveRerankEndpoint, completeRerankPrompt } = await import("./semantic-rerank.ts");
  const source = new GovernedMemorySource(dataDirectory, 28, undefined, true, 0.08);
  const anchors = await source.recall(q, "prefetch");
  const filtered = anchors.filter((m) => m.memory.sensitivity !== "secret" && m.memory.status === "active");
  if (filtered.length === 0) return undefined;
  const endpoint = await resolveRerankEndpoint(dataDirectory);
  if (endpoint === undefined && options.rerankComplete === undefined) return undefined;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const win = await runWindowRecall(dataDirectory, q, filtered, {
    anchorPoolSize: 28,
    prev: 1,
    next: 2,
    maxSendWindows: 20,
    maxWindowsOut: options.maxWindows ?? 6,
    maxCharsOut: options.maxChars ?? 3_600,
    rerank: true,
    timeoutMs,
    complete: async (prompt) => {
      if (options.rerankComplete !== undefined) {
        return options.rerankComplete({ ...prompt, model: endpoint?.model ?? "kimi-k3.2-flash", temperature: endpoint?.temperature ?? 1 });
      }
      return completeRerankPrompt(
        { ...prompt, model: endpoint!.model, temperature: endpoint!.temperature },
        {
          baseUrl: endpoint!.baseUrl,
          ...(endpoint!.apiKey !== undefined ? { apiKey: endpoint!.apiKey } : {}),
          timeoutMs,
        },
      );
    },
  });
  if (win.selected.length === 0) return undefined;
  const blocks = win.selected.map((w, i) => `Excerpt ${i + 1} (${w.turns.length} turns):\n${w.textForRerank}`);
  return {
    text: blocks.join("\n\n"),
    windowCount: win.selected.length,
    memoryIds: [...new Set(win.selected.flatMap((w) => w.anchorMemoryIds))],
    rerankApplied: win.applied,
    elapsedMs: Date.now() - t0,
  };
}
