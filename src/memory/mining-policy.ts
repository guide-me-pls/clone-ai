/**
 * Which conversations are worth a mining call.
 *
 * Conversation mining was opt-in because it costs one model call per turn. The
 * price was the thing a personal agent most needs: learning from what the owner
 * says without being asked. A cheap local filter lets the default be "on for
 * turns that could contain a durable statement", which is the trade the owner
 * actually wants: no cost for "thanks" and "what time is it", a real call for
 * "I prefer X" and "from now on Y".
 *
 * The filter is deliberately generous. A missed statement is a memory never
 * learned; an extra call is a few cents. The tests below pin the cases that
 * matter in both directions.
 *
 * 哪些对话值得一次提炼调用。
 *
 * 对话提炼此前默认关闭，因为每轮要花一次模型调用。代价恰恰是个人 Agent 最需要的能力：在没被要求
 * 时也从所有者的话里学习。一个廉价的本地过滤器让默认变成"可能含有持久陈述的回合才开启"——这正是
 * 所有者真正想要的取舍：对"谢谢""现在几点"零成本，对"我偏好 X""以后 Y"付一次真实调用。
 *
 * 过滤器刻意宽松：漏掉一条陈述就是一条永远学不到的记忆；多一次调用只是几分钱。
 */
export type MiningMode = "off" | "filtered" | "all";

/**
 * Signals that an owner's turn states something durable. Chinese and English
 * are both matched because the owner writes in either.
 * 表示所有者这一轮陈述了持久内容的信号。中英文都匹配，因为所有者两种都会写。
 */
const DURABLE_SIGNALS: readonly RegExp[] = [
  /我(打算|计划|准备|决定)/,
  /(改成|改为|以后|今后|从今|默认|每次|每逢|每周|每月|每年|每天|别再|以后不|之后|总是|一律)/,
  /(偏好|喜欢|讨厌|不喜欢|希望|要求|习惯|称呼我|叫我|我叫|需要|想要)/,
  /我(住|叫|养|负责)/,
  /(记住|记得|别忘|注意|务必|一定)/,
  /\b(i (prefer|like|hate|always|usually|never|live in|work at|use|plan to|intend to)|remember|from now on|every (week|month|year|day|friday)|my (name|address|team|manager))\b/i,
  /let's stick to|i will from now|my plan is/i,
  /还没决定|尚未决定|还没定|没想好|还在考虑|正在考虑|犹豫|待定|要不要/,
  /\b(i'm considering|i am considering|not sure yet|haven't decided|undecided)\b/i,
];

/** Pure questions and request-for-search prefixes never state a standing fact on their own. 纯提问及查询请求前缀本身不代表持久陈述。 */
const QUESTION_START = /^(?:为什么|怎么|什么|请问|帮我查|帮我找)/;
/** One-off task commands ("帮我修一下这个报错", "写个脚本") are about this turn, not a standing rule. 一次性任务指令针对当前这一轮，不是常设规则。 */
const ONE_OFF_COMMAND = /^(?:请)?(?:帮我|帮忙)?(?:修一下|修复一下|改一下这个|写个|写一个|做个|做一个|跑一下|运行一下)/;

export function miningModeFromEnvironment(environment: NodeJS.ProcessEnv = process.env): MiningMode {
  const raw = environment.CLONE_AI_MEMORY_MINING?.trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") return "off";
  if (raw === "1" || raw === "all") return "all";
  // Unset or anything unrecognised: the default. Mining is on for turns that
  // look like they state something, which is what a personal agent needs.
  // 未设置或无法识别时取默认：只为看起来在陈述某些内容的回合开启提炼，这正是个人 Agent 所需要的。
  return "filtered";
}

/** Whether this turn should be mined under the given mode. 在给定模式下这一轮是否应被提炼。 */
export function shouldMine(text: string, mode: MiningMode = miningModeFromEnvironment()): boolean {
  const trimmed = text.trim();
  if (mode === "off" || trimmed.length === 0) return false;
  // A one-word reply cannot carry a durable statement, and neither can a pure
  // question about the system.
  // 一词的回答不可能承载持久陈述，关于系统本身的纯提问也不可能。
  if (trimmed.length < 4) return false;
  if (mode === "all") return true;
  if (trimmed.endsWith("？") || trimmed.endsWith("?") || QUESTION_START.test(trimmed)) return false;
  if (ONE_OFF_COMMAND.test(trimmed) && !/我(打算|计划|准备|决定)|以后|今后|每天|每周|默认/.test(trimmed)) return false;
  return DURABLE_SIGNALS.some((signal) => signal.test(trimmed));
}
