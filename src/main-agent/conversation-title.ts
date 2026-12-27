/**
 * Model-written conversation titles.
 *
 * The sidebar used to name every thread by its first request (and the main
 * thread by a fixed "主对话" label). A first request is long, often a pasted
 * log, and says little about what the thread ended up doing. This module asks
 * the configured Main Agent endpoint for one very short title after turns
 * complete, stores it beside the turn-choices file, and leaves the first-request
 * title as the fallback whenever the model is missing or the call fails.
 *
 * 模型书写的对话标题。
 *
 * 侧栏过去用第一条请求给每条线索命名（主线索则固定叫「主对话」）。第一条请求往往很长、
 * 经常是粘贴的日志，也未必说明这条线索最终在做什么。本模块在回合完成后向已配置的主 Agent
 * 端点请求一句极短标题，存到与模型选择同级的文件里；模型缺失或调用失败时保留首条请求兜底。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { completeWithNativeEndpoint } from "../memory/synthesized-recall.ts";
import { stripAttachmentManifest } from "./attachments.ts";
import { readPersistedMainAgentEndpoint } from "./native-runtime.ts";
import { readMainAgentTurnRecords, type MainAgentTurnRecord } from "./turn-audit.ts";

export const CONVERSATION_TITLES_FILE = "conversation-titles.json";
const MAX_TITLE_CHARS = 28;
const MAX_ENTRIES = 500;
/** Re-title after this many additional completed turns. 每新增这么多个已完成回合刷新一次标题。 */
export const REGENERATE_EVERY_TURNS = 4;
const RETRY_COOLDOWN_MS = 60_000;

export interface ConversationTitleRecord {
  title: string;
  updatedAt: string;
  /** Completed turns seen when this title was written. 写入该标题时看到的已完成回合数。 */
  upToTurnCount: number;
  model?: string;
}

interface StoredFile {
  version: 1;
  titles: Record<string, ConversationTitleRecord>;
}

export function conversationTitlesFile(dataDirectory: string): string {
  return join(dataDirectory, CONVERSATION_TITLES_FILE);
}

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 200 && !id.includes("\u0000");
}

/** All stored titles, newest-tolerant read. 读取全部已存标题，对损坏文件宽容。 */
export async function readConversationTitles(dataDirectory: string): Promise<Record<string, ConversationTitleRecord>> {
  let source: string;
  try {
    source = await readFile(conversationTitlesFile(dataDirectory), "utf8");
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(source) as Partial<StoredFile>;
    if (parsed.version !== 1 || typeof parsed.titles !== "object" || parsed.titles === null) return {};
    const clean: Record<string, ConversationTitleRecord> = {};
    for (const [id, value] of Object.entries(parsed.titles)) {
      if (value === null || typeof value !== "object" || typeof value.title !== "string" || value.title.trim().length === 0) continue;
      clean[id] = {
        title: value.title.trim(),
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
        upToTurnCount: Number.isFinite(value.upToTurnCount) ? value.upToTurnCount : 0,
        ...(typeof value.model === "string" ? { model: value.model } : {}),
      };
    }
    return clean;
  } catch {
    return {};
  }
}

const writeQueues = new Map<string, Promise<void>>();

/** Atomically merge one title into the store. 原子地合并写入一条标题。 */
export async function writeConversationTitle(
  dataDirectory: string,
  conversationId: string,
  record: ConversationTitleRecord,
): Promise<void> {
  if (!validId(conversationId)) return;
  const path = conversationTitlesFile(dataDirectory);
  const previous = writeQueues.get(path) ?? Promise.resolve();
  const write = previous.then(async () => {
    const titles = await readConversationTitles(dataDirectory);
    titles[conversationId] = record;
    const rows = Object.entries(titles);
    if (rows.length > MAX_ENTRIES) {
      rows.sort((left, right) => right[1].updatedAt.localeCompare(left[1].updatedAt));
      for (const [id] of rows.slice(MAX_ENTRIES)) delete titles[id];
    }
    const stored: StoredFile = { version: 1, titles };
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  }).catch(() => undefined);
  writeQueues.set(path, write);
  await write;
  if (writeQueues.get(path) === write) writeQueues.delete(path);
}

/**
 * Plain text to one title line, or undefined when the answer is unusable.
 * 把纯文本收敛成一行标题；答案不可用时返回 undefined。
 */
export function cleanConversationTitle(raw: string): string | undefined {
  let line = String(raw ?? "").split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  line = line.replace(/^(?:对话)?标题\s*[:：]\s*/i, "").replace(/^title\s*[:：]\s*/i, "");
  line = line.replace(/^(?:[-*•]\s+|\d+[.)、]\s+|#+\s*)/, "");
  line = line.replace(/\s+/g, " ").trim();
  line = line.replace(/[。.!！?？]+$/g, "").trim();
  line = line.replace(/^[“”"'‘’`「」『』*_]+|[“”"'‘’`「」『』*_]+$/g, "").trim();
  line = line.replace(/[。.!！?？]+$/g, "").trim();
  if (line.length < 2 || /^[\p{P}\p{S}\s]+$/u.test(line)) return undefined;
  if (/^(?:抱歉|对不起|无法|sorry|cannot|i can(?:no|')?t|as an ai)/i.test(line)) return undefined;
  const chars = Array.from(line);
  return (chars.length > MAX_TITLE_CHARS ? chars.slice(0, MAX_TITLE_CHARS).join("") : line).trim();
}

function clip(value: string, limit: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function titleEligible(turn: MainAgentTurnRecord): boolean {
  return (turn.status === "completed" || turn.status === "interrupted")
    && (turn.reply ?? "").trim().length > 0
    && turn.text.trim().length > 0;
}

/** Completed or interrupted turns with an answer, newest kept. 有回答的已完成或已中断回合，保留最新若干条。 */
export function titleSourceTurns(turns: readonly MainAgentTurnRecord[], limit = 5): Array<{ text: string; reply: string }> {
  return [...turns]
    .filter(titleEligible)
    .sort((left, right) => Date.parse(left.completedAt ?? left.startedAt) - Date.parse(right.completedAt ?? right.startedAt))
    .slice(-limit)
    .map((turn) => ({ text: stripAttachmentManifest(turn.text), reply: turn.reply ?? "" }));
}

/** Prompt for one short, descriptive title. 生成一句简短描述性标题的提示词。 */
export function conversationTitlePrompt(input: {
  turns: ReadonlyArray<{ text: string; reply: string }>;
  currentTitle?: string;
}): string {
  const exchange = input.turns
    .map((turn, index) => `[${index + 1}] 用户：${clip(turn.text, 360)}\n助手：${clip(turn.reply, 360)}`)
    .join("\n\n");
  return [
    "你是 Clone AI 的会话标题生成器。根据下面的对话，用一句极短标题概括这条对话在做什么（主题 + 目标）。",
    "要求：不超过 18 个汉字或 32 个英文字符；像目录标题一样直接陈述；不要引号、句号或“对话关于”等套话；只输出标题本身。",
    input.currentTitle ? `当前标题（可保留或改写）：${input.currentTitle}` : "",
    "对话（最近若干回合）：",
    exchange,
  ].filter(Boolean).join("\n\n");
}

let titleCompleterOverride: ((prompt: string) => Promise<string>) | undefined;

/** Test seam: replace the network completion for title generation. 测试注入：替换标题生成的网络补全。 */
export function setConversationTitleCompleterForTest(completer: ((prompt: string) => Promise<string>) | undefined): void {
  titleCompleterOverride = completer;
}

export interface GenerateTitleOptions {
  dataDirectory: string;
  conversationId: string;
  turns: readonly MainAgentTurnRecord[];
  currentTitle?: string;
  /** Test seam; production uses the configured Main Agent endpoint. 测试注入；生产使用配置的主 Agent 端点。 */
  complete?: (prompt: string) => Promise<string>;
  now?: Date;
}

/** Ask the model for one title and return the record to store, or undefined. 向模型要一句标题并返回待存记录。 */
export async function generateConversationTitle(options: GenerateTitleOptions): Promise<ConversationTitleRecord | undefined> {
  const source = titleSourceTurns(options.turns);
  if (source.length === 0) return undefined;
  const prompt = conversationTitlePrompt({ turns: source, ...(options.currentTitle === undefined ? {} : { currentTitle: options.currentTitle }) });
  let raw: string;
  let model: string | undefined;
  const complete = options.complete ?? titleCompleterOverride;
  if (complete !== undefined) {
    raw = await complete(prompt);
  } else {
    const fallback = await readPersistedMainAgentEndpoint(options.dataDirectory);
    if (fallback.model === undefined || fallback.baseUrl === undefined) return undefined;
    model = fallback.model;
    // No max_tokens cap: reasoning models such as DeepSeek Flash count their
    // private reasoning tokens against the same ceiling (64 tokens produced an
    // empty content field). The timeout bounds the call instead.
    // 不设 max_tokens 上限：DeepSeek Flash 等推理模型把思考 token 也算进同一额度（64 个 token
    // 时 content 为空）。改用超时约束这一次调用。
    raw = await completeWithNativeEndpoint(prompt, { timeoutMs: 15_000, fallback });
  }
  const title = cleanConversationTitle(raw);
  if (title === undefined) return undefined;
  const completedCount = options.turns.filter(titleEligible).length;
  return {
    title,
    updatedAt: (options.now ?? new Date()).toISOString(),
    upToTurnCount: completedCount,
    ...(model === undefined ? {} : { model }),
  };
}

const inFlight = new Set<string>();
const lastAttemptAt = new Map<string, number>();

/**
 * Fire-and-forget title refresh. Skips when the stored title already covers
 * recent turns, when a request for this conversation is in flight, or during
 * the short failure cooldown. Dashboard polls call this on every build; a
 * successful write shows up on the next poll.
 * 后台刷新标题。已存标题覆盖了近期回合、该对话已有请求在途、或处于失败冷却期时跳过。
 * Dashboard 每次构建都会调用；写入成功后在下一次轮询即可显示。
 */
export function scheduleConversationTitle(input: {
  dataDirectory: string;
  conversationId: string;
  turns: readonly MainAgentTurnRecord[];
  stored?: ConversationTitleRecord;
}): void {
  if (!validId(input.conversationId)) return;
  const completed = input.turns.filter(titleEligible).length;
  if (completed === 0) return;
  if (input.stored !== undefined && completed < input.stored.upToTurnCount + REGENERATE_EVERY_TURNS) return;
  const key = `${input.dataDirectory}\u0000${input.conversationId}`;
  if (inFlight.has(key)) return;
  const attempted = lastAttemptAt.get(key) ?? 0;
  if (Date.now() - attempted < RETRY_COOLDOWN_MS) return;
  inFlight.add(key);
  lastAttemptAt.set(key, Date.now());
  void (async () => {
    try {
      const record = await generateConversationTitle({
        dataDirectory: input.dataDirectory,
        conversationId: input.conversationId,
        turns: input.turns,
        ...(input.stored === undefined ? {} : { currentTitle: input.stored.title }),
      });
      if (record !== undefined) await writeConversationTitle(input.dataDirectory, input.conversationId, record);
    } catch {
      // Best effort: the sidebar keeps the first-request title. 尽力而为；失败时侧栏保留首条请求标题。
    } finally {
      inFlight.delete(key);
    }
  })();
}

/** Read the ledger and schedule a title refresh for one conversation. 读取台账并为一条对话安排标题刷新。 */
export async function refreshConversationTitle(dataDirectory: string, conversationId: string): Promise<void> {
  const turns = (await readMainAgentTurnRecords(dataDirectory))
    .filter((turn) => (turn.conversationId ?? "main-agent-conversation") === conversationId);
  const stored = (await readConversationTitles(dataDirectory))[conversationId];
  scheduleConversationTitle({ dataDirectory, conversationId, turns, ...(stored === undefined ? {} : { stored }) });
}
