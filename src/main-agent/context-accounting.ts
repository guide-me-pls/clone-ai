/**
 * Per-turn context accounting: what is actually in the prompt, by owner-facing
 * section.
 *
 * The audit could show a compaction count and a total history size, but not how
 * much of the model's window was the personal state plane, reviewed memory,
 * project instructions, tool schemas or the current request. This module turns
 * the assembled pieces into a small, honest ledger. It uses the same bootstrap
 * ratio and image cost as the loop before the first provider response, and
 * labels the estimate as bootstrap rather than presenting it as a tokenizer
 * measurement.
 *
 * 按回合的上下文账本：提示词里到底有什么，按所有者可读的区块拆开。
 *
 * 审计此前能显示压缩次数与历史总大小，却看不出模型窗口里有多少是个人状态面、已审核记忆、
 * 项目指令、工具 Schema 或当前请求。本模块把已组装的部分变成一份小而诚实的账本。第一次
 * Provider 响应之前它使用与循环相同的引导比例和图片成本，并标注为引导估算，而不是冒充
 * tokenizer 测量。
 */
import type { AgentMessage, AgentToolSpec } from "../agent/loop.ts";
import { BOOTSTRAP_CHARS_PER_TOKEN, IMAGE_TOKENS, countCharacters } from "../agent/token-estimate.ts";

export type ContextPartId =
  | "charter"
  | "instructions"
  | "briefing"
  | "memory"
  | "skills"
  | "system-other"
  | "history"
  | "tools"
  | "mcp-tools"
  | "user";

export interface ContextPartAccounting {
  id: ContextPartId;
  characters: number;
  estimatedTokens: number;
}

export interface ContextAccounting {
  estimatedTokens: number;
  source: "bootstrap" | "calibrated";
  parts: ContextPartAccounting[];
}

export interface ContextAccountingInput {
  systemPrompt: string;
  charter: string;
  instructions?: string;
  briefing?: string;
  memory?: string;
  skillsListing?: string;
  history: readonly AgentMessage[];
  userMessage: AgentMessage;
  tools: readonly AgentToolSpec[];
  source?: "bootstrap" | "calibrated";
}

interface RawPart {
  id: ContextPartId;
  characters: number;
  images: number;
}

/**
 * Account for one turn's assembled context. The parts always describe the same
 * messages and tool table the loop receives; the total uses one rounding pass,
 * so the sum of rows can differ from the total by at most one token per row.
 * 对一个回合已组装的上下文记账。各区块描述的就是循环收到的消息与工具表；总和只做一次
 * 取整，因此各行之和与总和最多相差每行一个 token。
 */
export function accountContext(input: ContextAccountingInput): ContextAccounting {
  const ratio = BOOTSTRAP_CHARS_PER_TOKEN;
  const system = countCharacters([{ role: "system", content: input.systemPrompt }]);
  const knownSystem: RawPart[] = [
    { id: "charter", characters: input.charter.length, images: 0 },
    { id: "instructions", characters: input.instructions?.length ?? 0, images: 0 },
    { id: "briefing", characters: input.briefing?.length ?? 0, images: 0 },
    { id: "memory", characters: input.memory?.length ?? 0, images: 0 },
    { id: "skills", characters: input.skillsListing?.length ?? 0, images: 0 },
  ];
  const knownCharacters = knownSystem.reduce((total, part) => total + part.characters, 0);
  const history = countCharacters(input.history);
  const user = countCharacters([input.userMessage]);
  // MCP servers are exposed as `mcp__server__tool`; keeping their schemas in
  // their own part lets the context popover show what MCP costs apart from the
  // built-in tool table, like Claude Code desktop does.
  // MCP 服务器以 `mcp__server__tool` 暴露；把它们的 Schema 单独记账，上下文弹层才能像
  // Claude Code desktop 一样把 MCP 成本和内置工具表分开显示。
  const mcpTools = input.tools.filter((tool) => tool.name.startsWith("mcp__"));
  const builtinTools = input.tools.filter((tool) => !tool.name.startsWith("mcp__"));
  const tools = countCharacters([], builtinTools);
  const mcpToolCharacters = countCharacters([], mcpTools);
  const raw: RawPart[] = [
    ...knownSystem,
    { id: "system-other", characters: Math.max(0, system.characters - knownCharacters), images: 0 },
    { id: "history", characters: history.characters, images: history.images },
    { id: "tools", characters: tools.characters, images: 0 },
    { id: "mcp-tools", characters: mcpToolCharacters.characters, images: 0 },
    { id: "user", characters: user.characters, images: user.images },
  ];
  const parts: ContextPartAccounting[] = raw
    .filter((part) => part.characters > 0 || part.images > 0)
    .map((part) => ({
      id: part.id,
      characters: part.characters,
      estimatedTokens: Math.ceil(part.characters / ratio) + part.images * IMAGE_TOKENS,
    }));
  const totalCharacters = raw.reduce((total, part) => total + part.characters, 0);
  const totalImages = raw.reduce((total, part) => total + part.images, 0);
  return {
    estimatedTokens: Math.ceil(totalCharacters / ratio) + totalImages * IMAGE_TOKENS,
    source: input.source ?? "bootstrap",
    parts,
  };
}
