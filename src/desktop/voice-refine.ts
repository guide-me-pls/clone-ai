/**
 * Model cleanup for the final voice transcript.
 *
 * Local Whisper gets the words down but keeps fillers ("你好你好", "嗯"), and
 * homophone errors ("幸福一下" for "修复一下") survive normalization. After the
 * native transcriber produces a final transcript it posts the text to
 * `POST /api/voice/refine`; this module asks the configured Main Agent endpoint
 * for one short cleanup pass and logs every request to
 * `<dataDirectory>/voice/transcripts.jsonl`. Any failure, timeout, refusal-like
 * answer or length outlier falls back to the raw transcript, so dictation never
 * depends on the model being reachable.
 *
 * 语音终稿的模型校对。
 *
 * 本地 Whisper 能把字听出来，但会留下口癖（"你好你好"、"嗯"），同音字错误
 *（"幸福一下" 实为 "修复一下"）也不会被规范化修掉。原生转写器产出终稿后把文本 POST 到
 * `POST /api/voice/refine`；本模块向已配置的主 Agent 端点请求一次短校对，并把每次请求
 * 追加到 `<dataDirectory>/voice/transcripts.jsonl`。任何失败、超时、疑似拒答或长度异常
 * 都回退到原始转写，听写不依赖模型是否可达。
 */
import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import { readNativeMainAgentEndpoint, readPersistedMainAgentEndpoint } from "../main-agent/native-runtime.ts";
import { redactSecretsInText } from "../core/secret-redaction.ts";

export const VOICE_DIRECTORY = "voice";
export const VOICE_TRANSCRIPTS_FILE = "transcripts.jsonl";
export const VOICE_REFINE_TIMEOUT_MS = 6_000;
export const VOICE_REFINE_EFFORT = "low";
export const MAX_VOICE_REFINE_INPUT_CHARS = 4_000;
const MAX_TRANSCRIPT_LOG_BYTES = 4_000_000;

export interface VoiceRefineInput {
  text: string;
  preview?: string;
  locale?: string;
}

export interface VoiceRefineUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface VoiceRefineResult {
  text: string;
  raw: string;
  refined: boolean;
  model?: string;
  elapsedMs: number;
  fallbackReason?: string;
  usage?: VoiceRefineUsage;
}

export interface VoiceTranscriptRecord {
  at: string;
  locale: string;
  preview: string;
  raw: string;
  text: string;
  refined: boolean;
  model?: string;
  elapsedMs: number;
  fallbackReason?: string;
  usage?: VoiceRefineUsage;
}

export interface VoiceRefineOptions {
  dataDirectory: string;
  /** Test seam: replace the network completion with a fake one. 测试注入：用假实现替换网络补全。 */
  complete?: (prompt: string) => Promise<{ content: string; model?: string; usage?: VoiceRefineUsage }>;
  timeoutMs?: number;
  log?: boolean;
  now?: () => Date;
  environment?: NodeJS.ProcessEnv;
}

const GLOSSARY = "doc_translate、knowledge_base、Clone AI、GitHub、MCP、DeepSeek、PDF、API、Codex、Claude Code、workbuddy";

export function voiceTranscriptsFile(dataDirectory: string): string {
  return join(dataDirectory, VOICE_DIRECTORY, VOICE_TRANSCRIPTS_FILE);
}

/**
 * Prompt for one cleanup pass: remove fillers and repetitions, fix obvious
 * homophone errors, keep technical terms and meaning unchanged.
 * 一次校对的提示词：删除口癖与重复，修正明显的同音字错误，技术术语与原意保持不变。
 */
export function voiceRefinePrompt(input: VoiceRefineInput): string {
  const raw = String(input.text ?? "").trim();
  const preview = String(input.preview ?? "").trim();
  const locale = String(input.locale ?? "").trim();
  return [
    "你是 Clone AI 的语音转写校对器。下面是一段由本地语音识别得到的文字，可能有口癖、重复和同音字错误。",
    "只做三件事：",
    "1. 删除口癖、语气词和无意义的重复（如「嗯」「啊」「呃」「那个那个」「就是就是」；「你好你好」这类连续重复只保留一次）。",
    "2. 修正明显的同音字或近音字识别错误（例如「请你幸福一下」应为「请你修复一下」），但不要改变用户原意，不要润色、扩写或改写句子结构。",
    `3. 原样保留所有技术术语、代码标识符、产品名、路径、数字和专有名词（如 ${GLOSSARY}）。`,
    "不要回答问题、不要解释、不要添加原文没有的内容。只输出校对后的文本；如果无需修改，原样输出。",
    locale ? `语言：${locale}` : "",
    preview && preview !== raw ? `实时预览（仅供参考，不要输出预览里的额外内容）：${preview}` : "",
    "待校对文本：",
    raw,
  ].filter(Boolean).join("\n");
}

/**
 * Collapse immediate repeated CJK runs and Latin words. Used only as a guard
 * yardstick, never as the emitted transcript: legitimate reduplication such as
 * "研究研究" must be left to the model.
 * 折叠紧邻重复的中文片段与英文单词。只作为护栏的尺度，绝不作为输出文本：
 * "研究研究" 这类合法叠词必须交给模型判断。
 */
export function collapseRepeatsForGuard(text: string): string {
  return String(text ?? "")
    .replace(/([\u3400-\u9fff]{1,4})\1+/g, "$1")
    .replace(/\b([A-Za-z][A-Za-z0-9_.-]*)(?:\s+\1\b)+/gi, "$1")
    .trim();
}

/**
 * Length yardstick for the guard: drop whitespace, punctuation and filler
 * interjections first, so deleting fillers never looks like deleting content.
 * 护栏的长度尺度：先去掉空白、标点与语气词，删除口癖就不会被误判为删除正文。
 */
function guardLengthFor(text: string): number {
  const stripped = String(text ?? "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .replace(/[嗯啊呃哦额]+/gu, "");
  return collapseRepeatsForGuard(stripped).length;
}

const LABEL_PREFIX = /^(?:校对后(?:的文本)?|校对结果|结果|输出|refined|corrected|cleaned)\s*[:：]\s*/i;
const REFUSAL = /^(?:抱歉|对不起|我无法|我不能|作为(?:一个)?(?:AI|人工智能)|无法完成|sorry|cannot|i can(?:no|')?t|as an ai)/i;

/**
 * Turn one model answer into the transcript to insert, or undefined when the
 * answer is unusable and the caller should keep the raw text.
 * 把一次模型回答收敛成要插入的转写文本；答案不可用时返回 undefined，调用方保留原文。
 */
export function cleanRefinedText(raw: string, content: string): string | undefined {
  const source = String(raw ?? "").trim();
  let text = String(content ?? "").trim();
  if (text.length === 0) return undefined;
  const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  if (fenced) text = fenced[1]!.trim();
  text = text.replace(LABEL_PREFIX, "").trim();
  text = text.replace(/^[“”"'‘’「」『』]+|[“”"'‘’「」『』]+$/g, "").trim();
  text = text.replace(/[ \t]+\n/g, "\n").trim();
  if (text.length === 0) return undefined;
  if (REFUSAL.test(text) && !source.includes(text.slice(0, 4))) return undefined;
  if (text.length > source.length * 3 + 40) return undefined;
  const guardLength = guardLengthFor(source);
  const cleanedLength = text.replace(/[\s\p{P}\p{S}]+/gu, "").length;
  if (guardLength >= 6 && cleanedLength < guardLength * 0.5) return undefined;
  return text;
}

interface RawCompletion {
  content: string;
  model?: string;
  usage?: VoiceRefineUsage;
}

async function completeWithEndpoint(
  prompt: string,
  endpoint: { baseUrl: string; model: string; apiKey?: string },
  timeoutMs: number,
): Promise<RawCompletion> {
  // A manual controller lets the timer be cleared as soon as the answer
  // arrives; AbortSignal.timeout keeps its timer alive for the full window.
  // 手动控制器让定时器在答案到达后立即清除；AbortSignal.timeout 会让定时器存活满整个窗口。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
  try {
    const response = await fetch(`${endpoint.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(endpoint.apiKey === undefined ? {} : { authorization: `Bearer ${endpoint.apiKey}` }),
      },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [{ role: "user", content: redactSecretsInText(prompt) }],
        stream: false,
        reasoning_effort: VOICE_REFINE_EFFORT,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`the endpoint answered ${response.status}: ${detail.slice(0, 200)}`);
    }
    const body = await response.json() as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const usage = body.usage === undefined ? undefined : {
      ...(typeof body.usage.prompt_tokens === "number" ? { promptTokens: body.usage.prompt_tokens } : {}),
      ...(typeof body.usage.completion_tokens === "number" ? { completionTokens: body.usage.completion_tokens } : {}),
      ...(typeof body.usage.total_tokens === "number" ? { totalTokens: body.usage.total_tokens } : {}),
    };
    return {
      content: body.choices?.[0]?.message?.content ?? "",
      model: endpoint.model,
      ...(usage === undefined ? {} : { usage }),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function appendTranscriptRecord(dataDirectory: string, record: VoiceTranscriptRecord): Promise<void> {
  const path = voiceTranscriptsFile(dataDirectory);
  try {
    await mkdir(join(dataDirectory, VOICE_DIRECTORY), { recursive: true });
    const size = await stat(path).then((info) => info.size).catch(() => 0);
    if (size > MAX_TRANSCRIPT_LOG_BYTES) await rename(path, `${path}.1`).catch(() => undefined);
    await appendFile(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging is a diagnostic aid; it must never fail a dictation.
    // 日志只是诊断辅助，绝不能让听写失败。
  }
}

/**
 * Refine one final voice transcript. Never throws: every failure returns the
 * raw text with a `fallbackReason` and still appends a log record.
 * 校对一段语音终稿。绝不抛错：任何失败都返回原始文本并带上 `fallbackReason`，同时仍写日志。
 */
export async function refineVoiceTranscript(
  input: VoiceRefineInput,
  options: VoiceRefineOptions,
): Promise<VoiceRefineResult> {
  const startedAt = Date.now();
  const raw = String(input.text ?? "").replace(/\s+/g, " ").trim();
  const preview = String(input.preview ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_VOICE_REFINE_INPUT_CHARS);
  const locale = String(input.locale ?? "zh-CN").slice(0, 32);
  const record = async (result: VoiceRefineResult): Promise<VoiceRefineResult> => {
    if (options.log !== false) {
      await appendTranscriptRecord(options.dataDirectory, {
        at: (options.now?.() ?? new Date()).toISOString(),
        locale,
        preview,
        raw,
        text: result.text,
        refined: result.refined,
        ...(result.model === undefined ? {} : { model: result.model }),
        elapsedMs: result.elapsedMs,
        ...(result.fallbackReason === undefined ? {} : { fallbackReason: result.fallbackReason }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      });
    }
    return result;
  };
  const fallback = (fallbackReason: string, model?: string): Promise<VoiceRefineResult> => record({
    text: raw,
    raw,
    refined: false,
    elapsedMs: Date.now() - startedAt,
    fallbackReason,
    ...(model === undefined ? {} : { model }),
  });
  if (raw.length === 0) return record({ text: "", raw: "", refined: false, elapsedMs: 0, fallbackReason: "empty" });
  if (raw.length > MAX_VOICE_REFINE_INPUT_CHARS) return fallback("too-long");
  if (raw.length < 3) return fallback("too-short");

  const prompt = voiceRefinePrompt({ text: raw, preview, locale });
  const timeoutMs = options.timeoutMs ?? VOICE_REFINE_TIMEOUT_MS;
  let completion: RawCompletion;
  try {
    if (options.complete !== undefined) {
      completion = await options.complete(prompt);
    } else {
      const persisted = await readPersistedMainAgentEndpoint(options.dataDirectory);
      const { endpoint } = readNativeMainAgentEndpoint(options.environment ?? process.env, persisted);
      if (endpoint === undefined) return fallback("endpoint-unconfigured");
      completion = await completeWithEndpoint(prompt, endpoint, timeoutMs);
    }
  } catch (error) {
    const name = (error as { name?: unknown } | undefined)?.name;
    const reason = name === "TimeoutError" || name === "AbortError" ? "timeout" : "endpoint-error";
    return fallback(reason);
  }
  const cleaned = cleanRefinedText(raw, completion.content);
  if (cleaned === undefined) return fallback("unusable-answer", completion.model);
  return record({
    text: cleaned,
    raw,
    refined: cleaned !== raw,
    elapsedMs: Date.now() - startedAt,
    ...(completion.model === undefined ? {} : { model: completion.model }),
    ...(completion.usage === undefined ? {} : { usage: completion.usage }),
  });
}

/**
 * Read the newest transcript records (oldest first in the returned slice).
 * 读取最新的录音记录（返回的切片按时间从旧到新排列）。
 */
export async function readVoiceTranscriptLog(dataDirectory: string, limit = 20): Promise<VoiceTranscriptRecord[]> {
  let source: string;
  try {
    source = await readFile(voiceTranscriptsFile(dataDirectory), "utf8");
  } catch {
    return [];
  }
  const records: VoiceTranscriptRecord[] = [];
  for (const line of source.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as Partial<VoiceTranscriptRecord>;
      if (typeof parsed.raw !== "string" || typeof parsed.text !== "string") continue;
      records.push({
        at: typeof parsed.at === "string" ? parsed.at : "",
        locale: typeof parsed.locale === "string" ? parsed.locale : "zh-CN",
        preview: typeof parsed.preview === "string" ? parsed.preview : "",
        raw: parsed.raw,
        text: parsed.text,
        refined: parsed.refined === true,
        ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
        elapsedMs: typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : 0,
        ...(typeof parsed.fallbackReason === "string" ? { fallbackReason: parsed.fallbackReason } : {}),
        ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
      });
    } catch {
      // Skip one damaged line instead of losing the whole log.
      // 跳过一条损坏的行，而不是丢掉整份日志。
    }
  }
  const bounded = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 20;
  return records.slice(-bounded);
}
