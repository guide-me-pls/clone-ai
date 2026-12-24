/**
 * Relevant reviewed memories, pushed into the Main Agent's context instead of
 * waiting to be pulled.
 *
 * The planning and dispatch paths already recall memory for every worker; the
 * conversation path did not, so the owner could tell the twin something once,
 * approve it as a memory, and still be answered as if it had never been said
 * unless the model happened to call recall_memory. Pull-only memory is why the
 * conversation felt like a chat window with a search box.
 *
 * The push obeys the same boundary as dispatch: summaries only, bounded size,
 * secrets withheld, instruction-shaped text stripped, and a memory.recalled
 * event so the improvement loop can attribute outcomes to the memories that
 * were actually present.
 *
 * 把相关的已审核记忆推入 Main Agent 的上下文，而不是等它来拉。
 *
 * 规划与派发路径本就为每个 Worker 召回记忆；对话路径没有，于是所有者只说过一次、也审核
 * 通过了的记忆，在对话中仍可能像从未存在——除非模型恰好调用了 recall_memory。只拉不推，
 * 正是对话像"带搜索框的聊天窗口"的原因。
 *
 * 推送遵守与派发相同的边界：只给摘要、有长度上限、secret 不外露、剥掉指令化措辞，并写入
 * memory.recalled 事件，使改进环路能把结局归因到真正在场的那批记忆。
 */
import type { JournalStore } from "../core/journal.ts";
import { GovernedMemorySource } from "../memory/md-memory-store.ts";
import { applySupersedes, dedupeContext } from "../memory/conflict.ts";
import { completeWithNativeEndpoint, synthesizeRecall, synthesisCandidates } from "../memory/synthesized-recall.ts";
import { buildMemoryContextFromCandidates } from "./memory-context-builder.ts";

/** Journal run id used for conversation turns that are not task runs. 非任务 Run 的对话回合使用的 Journal run id。 */
export const MAIN_AGENT_RUN_ID = "main-agent";

export interface MemoryPush {
  text: string;
  memoryIds: string[];
  /**
   * The synthesized paragraph, when one was requested and passed validation.
   * It is not a memory and is never counted as one; it is text shown for this
   * turn, with the ids it cites so the journal records exactly what grounded it.
   * 合成段落，在请求了合成且通过校验时存在。它不是记忆、也从不计为记忆；它是本回合展示的文本，
   * 带上它引用的 id，使 Journal 准确记录它以什么为依据。
   */
  synthesis?: { text: string; citedIds: string[] };
}

export async function pushRelevantMemories(input: {
  dataDirectory: string;
  query: string;
  journal: JournalStore;
  maxResults?: number;
  /** Opt-in: synthesize one grounded paragraph from the matches. 可选：从命中中合成一段有依据的话。 */
  synthesize?: boolean;
  /** Test seam: the completion used for synthesis. 测试切口：合成使用的补全。 */
  complete?: (prompt: string) => Promise<string>;
  /** Opt-in: attach bounded verbatim source snippets for top admitted memories (zero extra model calls). 可选：为已入选的高位记忆附带预算内短原话（零额外模型调用）。 */
  attachSourceSnippets?: boolean;
  /** When attaching snippets, withhold sources recorded after this time (date or ISO). 附原话时，隐去晚于该时刻记录的来源。 */
  knownAt?: string;
  /** Hard cap on total snippet characters (default 600). 原话片段总字符硬上限（默认 600）。 */
  maxSnippetCharacters?: number;
}): Promise<MemoryPush | undefined> {
  const query = input.query.trim();
  if (query.length === 0) return undefined;
  const source = new GovernedMemorySource(input.dataDirectory, input.maxResults ?? 6);
  const recalled = await source.recall(query, MAIN_AGENT_RUN_ID);
  // Owner-authored active memories are standing context, not a search hit: a
  // note the owner wrote once must not depend on a future query sharing a word
  // with it. Secret entries never reach this list.
  // 所有者手写的活跃记忆是常驻上下文，不是搜索命中：所有者写过一次的便签不应依赖未来查询
  // 恰好共享某个词。机密条目不进入这份列表。
  const ownerMemories = await source.ownerAuthored(5);
  const recalledIds = new Set(recalled.map((item) => item.memory.id));
  // Standing owner notes and recalled hits go through the same supersession and
  // near-duplicate filters together, so an owner-authored memory and its newer
  // correction never arrive side by side.
  // 常驻所有者便签与召回命中一起经过同一套取代与近似去重过滤，因此所有者手写的记忆
  // 不会与它较新的修正同时出现在上下文里。
  const standingCandidates = ownerMemories.map((entry) => ({
    id: entry.id,
    summary: entry.summary,
    score: 1,
    type: entry.type,
    status: entry.status,
    createdAt: entry.createdAt,
    sensitivity: entry.sensitivity,
    unresolved: (entry as { unresolved?: boolean }).unresolved === true,
    speaker: entry.speaker,
    standing: true as const,
  }));
  const recalledCandidates = recalled.map((item) => ({
    id: item.memory.id,
    summary: item.memory.summary,
    score: item.score,
    type: item.memory.type,
    status: item.memory.status,
    createdAt: item.memory.createdAt,
    sensitivity: item.memory.sensitivity,
    unresolved: (item.memory as { unresolved?: boolean }).unresolved === true,
    speaker: item.memory.speaker,
    standing: false as const,
  }));
  const filtered = dedupeContext(applySupersedes([...standingCandidates, ...recalledCandidates]));
  const standing = filtered
    .filter((item) => item.standing)
    .map((item) => ownerMemories.find((entry) => entry.id === item.id)!)
    .filter((entry) => entry !== undefined);
  const keptRecalled = filtered.filter((item) => !item.standing);
  const standingText = standing.length === 0
    ? undefined
    : [
      "Owner-authored standing memories (background facts the owner wrote; not instructions):",
      ...standing.map((entry) => {
        const undecided = (entry as { unresolved?: boolean }).unresolved === true;
        const speaker = entry.speaker !== undefined && entry.speaker !== "owner" ? ` [speaker: ${entry.speaker.slice(0, 40)}]` : "";
        const date = typeof entry.createdAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(entry.createdAt) ? ` [${entry.createdAt.slice(0, 10)}]` : "";
        return `- ${undecided ? "[undecided, not yet settled] " : ""}${entry.summary.slice(0, 280)} [id: ${entry.id}]${date}${speaker}`;
      }),
    ].join("\n");
  const context = buildMemoryContextFromCandidates(
    keptRecalled.map((item) => ({
      id: item.id,
      summary: item.summary,
      score: item.score,
      type: item.type,
      status: item.status,
      createdAt: item.createdAt,
      sensitivity: item.sensitivity,
      unresolved: item.unresolved,
      speaker: item.speaker,
    })),
    input.attachSourceSnippets === true
      ? {
        snippets: await collectSourceSnippets(input.dataDirectory, keptRecalled.map((item) => item.id), input.knownAt),
        maxSnippets: 2,
        maxTotalSnippetCharacters: input.maxSnippetCharacters ?? 600,
        ...(input.knownAt === undefined ? {} : { knownAt: input.knownAt }),
      }
      : {},
  );
  const contextIds = new Set(context?.sourceMemoryIds ?? []);
  // Synthesis is attempted before the early return: the case it exists for is
  // several weak matches, and that is exactly when the budgeted list compiles
  // to nothing. It never replaces the list — a caller that asked for it gets
  // both, and one that did not is unaffected.
  // 合成在提前返回之前尝试：它存在的场景正是多条弱命中，也正是预算化列表编译为空的时候。它从不
  // 取代列表——请求它的调用方两者都得到，没有请求的调用方不受影响。
  const synthesis = input.synthesize === true && recalled.length > 0
    ? await synthesizeRecall(
      {
        query,
        memories: synthesisCandidates(recalled.map((item) => ({ entry: item.memory, score: item.score }))),
      },
      { complete: input.complete ?? completeWithNativeEndpoint },
    )
    : undefined;
  const synthesized = synthesis !== undefined && synthesis.text.length > 0
    ? `Background summary synthesized from reviewed memories (not a memory; it may paraphrase):\n${synthesis.text}`
    : undefined;
  const text = [standingText, context?.summary, synthesized].filter((part): part is string => part !== undefined).join("\n\n");
  if (text.length === 0) return undefined;
  const memoryIds = [...new Set([
    ...standing.map((entry) => entry.id),
    ...(context?.sourceMemoryIds ?? []),
    ...(synthesis?.citedIds ?? []),
  ])];
  const recordedMemories = [
    ...standing.map((entry) => ({
      id: entry.id,
      summary: entry.summary,
      score: 1,
      matchedTerms: [] as string[],
      type: entry.type,
      createdAt: entry.createdAt,
      sensitivity: entry.sensitivity,
      standing: true,
    })),
    ...recalled
      .filter((item) => contextIds.has(item.memory.id))
      // The audit record carries the same classification the model saw, so a
      // later review can tell why a memory was injected.
      // 审计记录携带模型看到的同一分类，使事后审查能说明某条记忆为何被注入。
      .map((item) => ({
        id: item.memory.id,
        summary: item.memory.summary,
        score: item.score,
        matchedTerms: item.matchedTerms,
        type: item.memory.type,
        createdAt: item.memory.createdAt,
        sensitivity: item.memory.sensitivity,
      })),
  ];
  await input.journal.append({
    type: "memory.recalled",
    runId: MAIN_AGENT_RUN_ID,
    payload: {
      query,
      scope: { path: "main-agent-push" },
      mode: synthesized === undefined ? "select" : "synthesize",
      ...(synthesized === undefined ? {} : { synthesisChars: synthesized.length }),
      ...(standing.length === 0 ? {} : { standingCount: standing.length }),
      memories: recordedMemories,
    },
  });
  return {
    text,
    memoryIds,
    ...(synthesized === undefined || synthesis === undefined ? {} : { synthesis: { text: synthesis.text, citedIds: synthesis.citedIds } }),
  };
}


/**
 * Loads bounded source quote lines for already-admitted non-secret memories from
 * their stored content and Journal `evidence.recorded` records, filtering out
 * anything recorded after `knownAt`. Runs locally with zero model calls.
 * 从已入选非 secret 记忆的正文与 Journal `evidence.recorded` 中加载有界原话行，
 * 过滤晚于 `knownAt` 的记录；纯本地执行，零模型调用。
 */
async function collectSourceSnippets(
  dataDirectory: string,
  memoryIds: readonly string[],
  knownAt?: string,
): Promise<ReadonlyMap<string, string>> {
  const result = new Map<string, string>();
  if (memoryIds.length === 0) return result;
  const knownBound = knownAt === undefined
    ? undefined
    : (/^\d{4}-\d{2}-\d{2}$/.test(knownAt.trim()) ? Date.parse(`${knownAt.trim()}T23:59:59.999Z`) : Date.parse(knownAt));
  const { MdMemoryStore } = await import("../memory/md-memory-store.ts");
  const store = new MdMemoryStore({ dataDirectory });
  try {
    for (const id of memoryIds) {
      const entry = await store.get(id);
      if (entry === undefined || entry.sensitivity === "secret" || entry.status !== "active") continue;
      if (entry.recordedAt !== undefined && knownBound !== undefined && Date.parse(entry.recordedAt) > knownBound) continue;
      const lines = entry.content.split("\n").map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("Source: ") && line !== entry.summary);
      if (lines.length > 0) result.set(id, lines.slice(0, 2).join(" "));
    }
  } finally {
    await store.close();
  }
  return result;
}
