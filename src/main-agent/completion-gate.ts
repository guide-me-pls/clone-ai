/**
 * Harness completion gate for the Main Agent.
 *
 * A long investigation can end with a tidy report while the owner asked for a
 * change that was never produced. The loop only continues when the model asks
 * for tools or when a beforeFinish hook asks it to; this module supplies that
 * second signal for action requests. It is deliberately deterministic: the
 * request is classified from its wording, and delivery is judged only from
 * tool calls the harness itself observed, never from the model's prose.
 *
 * 主 Agent 的 harness 完成门。
 *
 * 长时间调查可能以一份漂亮的报告结束，而所有者要求的改动从未发生。循环只在模型请求工具
 * 或 beforeFinish 钩子要求继续时才继续；本模块为动作类请求提供第二种信号。它刻意保持
 * 确定性：请求按措辞分类，是否交付只看 harness 亲自观察到的工具调用，绝不采信模型的自述。
 */

/** How many times a turn may be pushed back toward delivery before the gate gives up. 回合在放行前最多被续推的次数。 */
export const MAIN_AGENT_COMPLETION_GATE_MAX_NUDGES = 2;

// Explicitly read-only work is never pushed toward a change. 明确只读的工作绝不会被推向改动。
const READ_ONLY_REQUEST = /\b(?:read[- ]only|review only|report only|analysis only|do not (?:edit|modify|change|write|fix)|don['’]t (?:edit|modify|change|write|fix)|without (?:editing|modifying|changing|writing|fixing))\b|(?:只读|只看|只做分析|不要(?:修改|改|动|写)|别(?:修改|改|动|写)|不用(?:修改|改)|禁止(?:修改|改动))/i;

// Verbs that ask for a produced outcome on their own. 单独出现就表示要求产出的动词。
const DELIVERABLE_VERB = /\b(?:fix|repair|implement|refactor|modify|edit|patch|rewrite|write|create|build|add|remove|delete|rename|replace|convert|generate|produce|deploy|release|publish|upload|install|configure|migrate|backfill|commit|push|merge|translate)\b|(?:修复|修好|修掉|修一下|修改|改掉|改成|改为|改动|改进|改造|更改|实现|重构|编写|改写|重写|开发|创建|新建|新增|添加|加上|补上|生成|制作|部署|发布|上线|提交|推送|合并|迁移|删除|移除|替换|整理成|转换成|翻译|回填|搞定|去掉|开始修|动手修|改代码|写代码)/i;

// Milder change verbs count only when the request is not framed as looking at something. 温和的变更动词只在请求不是“看一看”时才计入。
const SOFT_CHANGE_VERB = /\b(?:update|change|adjust|tweak|enable|disable)\b|(?:更新|更改|改一下|改下|调整)/i;
const LOOK_OR_EXPLAIN = /\b(?:look|check|inspect|review|explain|investigate|describe|analy[sz]e|tell me|why|what|how)\b|(?:看|查|检查|审查|复核|解释|说明|分析|排查|确认|告诉|了解|为什么|怎么|什么)/i;

// A question about the work is not a request to perform it, unless it is phrased as one. 关于工作的提问不是执行请求，除非它带有请求措辞。
const QUESTION_WORD = /\b(?:how|why|what|which|where|when|who)\b|(?:怎么|如何|为什么|为何|是否|是不是|什么|哪个|哪些|哪里|多久|多少)/i;
const REQUEST_PHRASE = /\b(?:please|help me|can you|could you|would you)\b|(?:帮我|帮忙|请你|请帮|麻烦|给我|替我)/i;

function parseArguments(argumentsText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the request text asks for a concrete change or deliverable.
 * 请求文本是否要求具体改动或交付物。
 */
export function isDeliverableRequest(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (READ_ONLY_REQUEST.test(trimmed)) return false;
  if (QUESTION_WORD.test(trimmed) && !REQUEST_PHRASE.test(trimmed)) return false;
  if (DELIVERABLE_VERB.test(trimmed)) return true;
  return SOFT_CHANGE_VERB.test(trimmed) && !LOOK_OR_EXPLAIN.test(trimmed);
}

/**
 * Whether a completed tool call is a delivery effect the harness can observe.
 * 已完成的工具调用是否属于 harness 可观察到的交付效果。
 */
export function isDeliverableEffect(tool: string, argumentsText: string): boolean {
  const args = parseArguments(argumentsText);
  if (tool === "dispatch_task") {
    if (args !== undefined) return args.responsibility === "write";
    return /"responsibility"\s*:\s*"write"/.test(argumentsText);
  }
  if (tool === "propose_work_plan") {
    if (args === undefined || args.informationOnly === true) return false;
    return Array.isArray(args.steps) && args.steps.length > 0;
  }
  if (tool === "verify_parallel") {
    if (args === undefined) return false;
    const repairs = Array.isArray(args.repairs) ? args.repairs.length > 0 : false;
    const fix = typeof args.fix === "object" && args.fix !== null;
    return repairs || fix;
  }
  return false;
}

export interface CompletionGateState {
  toolCalls: number;
  deliverableEffect: boolean;
  nudges: number;
}

export interface MainAgentCompletionGate {
  /** False when the request is not an action request or the gate is turned off. 请求不是动作类或闸门被关闭时为 false。 */
  readonly enabled: boolean;
  observeToolCompleted(tool: string, argumentsText: string, isError: boolean): void;
  /** The loop's beforeFinish hook: text continues the turn, undefined lets it finish. 循环的 beforeFinish 钩子：返回文本则继续，undefined 则放行。 */
  beforeFinish(): string | undefined;
  state(): CompletionGateState;
}

/**
 * Create one gate per Main Agent turn. The gate only fires when an action
 * request has used tools without any observed delivery effect.
 * 每个主 Agent 回合创建一个门。只有动作类请求用过工具却没有任何可观察交付效果时才触发。
 */
export function createMainAgentCompletionGate(input: {
  text: string;
  enabled?: boolean;
  maxNudges?: number;
}): MainAgentCompletionGate {
  const enabled = input.enabled !== false && isDeliverableRequest(input.text);
  const maxNudges = Math.max(0, input.maxNudges ?? MAIN_AGENT_COMPLETION_GATE_MAX_NUDGES);
  let toolCalls = 0;
  let deliverableEffect = false;
  let nudges = 0;
  return {
    enabled,
    observeToolCompleted(tool, argumentsText, isError) {
      if (!enabled) return;
      toolCalls += 1;
      if (!isError && isDeliverableEffect(tool, argumentsText)) deliverableEffect = true;
    },
    beforeFinish() {
      if (!enabled || deliverableEffect || toolCalls === 0 || nudges >= maxNudges) return undefined;
      nudges += 1;
      const last = nudges >= maxNudges;
      return [
        `Completion check (${nudges}/${maxNudges}): the owner's request asks for a concrete change or deliverable. This turn has made ${toolCalls} tool call(s) but has not produced any change or started any write work (no write dispatch_task, deliverable work plan or repair). A report, a defect list or a suggested next step is not by itself the requested outcome.`,
        last
          ? "This is the last automatic check. If the requested outcome is not delivered, either take the next concrete step now or state the specific blocker or missing input briefly and finish."
          : "If the requested outcome is not yet delivered, continue now with the next concrete step using the tools available in this turn. If the request is already satisfied, or a concrete blocker prevents delivery, state that briefly and finish.",
      ].join(" ");
    },
    state: () => ({ toolCalls, deliverableEffect, nudges }),
  };
}
