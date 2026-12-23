/**
 * Curated task starters for the desktop workbench.
 *
 * A starter is a suggestion, not permission: it only fills the composer, and
 * the owner still sends the request. The catalog is intentionally small and
 * covers the product's real wedges — research, document delivery, code repair,
 * daily planning, memory review and scheduled briefings — instead of a generic
 * prompt gallery.
 *
 * 桌面工作台的精选任务起点。
 *
 * 起点是建议而不是授权：它只填充输入框，仍由所有者发送请求。清单刻意保持小而覆盖产品
 * 真实切入点——调研、文档交付、代码修复、每日规划、记忆复核与定时简报——而不是泛化的
 * 提示词画廊。
 */

export type ProductLocale = "zh-CN" | "en";

export type StarterCategory = "research" | "document" | "code" | "planning" | "memory" | "automation";

export type StarterRequirement = "model" | "network" | "schedule" | "mobile";

export interface StarterAvailability {
  model: boolean;
  network: boolean;
  schedule: boolean;
  mobile: boolean;
}

export interface StarterScenario {
  id: string;
  category: StarterCategory;
  title: string;
  description: string;
  prompt: string;
  requires: StarterRequirement[];
  available: boolean;
  blockedBy: string[];
  safety: string;
}

interface LocalizedText {
  "zh-CN": string;
  en: string;
}

interface StarterDefinition {
  id: string;
  category: StarterCategory;
  title: LocalizedText;
  description: LocalizedText;
  prompt: LocalizedText;
  requires: StarterRequirement[];
  safety: LocalizedText;
}

const STARTERS: readonly StarterDefinition[] = [
  {
    id: "deep-research",
    category: "research",
    title: {
      "zh-CN": "深度调研一个决策",
      en: "Research a decision in depth",
    },
    description: {
      "zh-CN": "先拆检索路径，再交叉验证来源，最后给出结论、证据与不确定性。",
      en: "Map the search path, cross-check sources, then return a conclusion, evidence and uncertainty.",
    },
    prompt: {
      "zh-CN": "研究这个决策：<写清楚要比较什么>。至少比较 3 个方案，交叉验证来源，输出结论、关键证据、风险与不确定性。先给我研究计划，不要直接执行外部动作。",
      en: "Research this decision: <state what to compare>. Compare at least three options, cross-check sources, and return a conclusion, key evidence, risks and uncertainty. Give me the research plan first; do not take external actions yet.",
    },
    requires: ["model", "network"],
    safety: {
      "zh-CN": "只读调研；发送、发布或购买前必须停下来确认。",
      en: "Read-only research; stop for confirmation before sending, publishing or buying.",
    },
  },
  {
    id: "document-delivery",
    category: "document",
    title: {
      "zh-CN": "把材料整理成可审阅文档",
      en: "Turn source material into a reviewable document",
    },
    description: {
      "zh-CN": "读取你点名的文件，产出带摘要、引用、风险与待确认问题的 Markdown 报告。",
      en: "Read the files you name and produce a Markdown report with a summary, citations, risks and open questions.",
    },
    prompt: {
      "zh-CN": "读取我在 prompt 中指定的材料，整理成一份可审阅的 Markdown 报告，包含摘要、关键事实、引用、风险与待确认问题。先确认输入路径和输出路径。",
      en: "Read the material I specify and produce a reviewable Markdown report with a summary, key facts, citations, risks and open questions. First list the files you need and the output path.",
    },
    requires: ["model"],
    safety: {
      "zh-CN": "只写你在 prompt 中指定的路径；不会覆盖未确认的已有文件。",
      en: "Writes only to the path specified in your prompt; never overwrites an unconfirmed file.",
    },
  },
  {
    id: "code-repair",
    category: "code",
    title: {
      "zh-CN": "定位并修复一个仓库问题",
      en: "Locate and repair a repository issue",
    },
    description: {
      "zh-CN": "先复现，再定位根因，做最小修改并运行相关测试；最后给出变更与证据。",
      en: "Reproduce first, find the root cause, make the smallest change, run the relevant tests, and return the diff with evidence.",
    },
    prompt: {
      "zh-CN": "在我指定的目录 <路径> 中复现这个问题：<描述现象>。先读项目规则并定位根因，做最小修改，运行相关测试；最后给出变更文件、测试命令与结果。不要改与问题无关的代码。",
      en: "In the directory <path> I specify, reproduce this issue: <describe the symptom>. Read the project rules, find the root cause, make the smallest change, run the relevant tests, and return the changed files, test commands and results. Do not change unrelated code.",
    },
    requires: ["model"],
    safety: {
      "zh-CN": "修改受写 Scope 与审批约束；提交或推送前必须单独确认。",
      en: "Edits are bounded by write scopes and approvals; commit or push requires a separate confirmation.",
    },
  },
  {
    id: "daily-focus",
    category: "planning",
    title: {
      "zh-CN": "整理今天真正要推进的事",
      en: "Decide what actually moves today",
    },
    description: {
      "zh-CN": "结合承诺、日程与最近对话，只保留最值得推进的三件事。",
      en: "Combine commitments, calendar and recent conversations; keep only the three things worth moving.",
    },
    prompt: {
      "zh-CN": "结合我的承诺、日程和最近对话，列出今天最值得推进的 3 件事。每件给出理由、下一步和预计耗时；不要自动执行外部动作。",
      en: "Using my commitments, calendar and recent conversations, list the three things most worth moving today. For each, give the reason, next step and estimated effort; do not take external actions automatically.",
    },
    requires: ["model"],
    safety: {
      "zh-CN": "只做规划与建议；不会自动发消息或改日程。",
      en: "Planning and suggestions only; it will not send messages or change the calendar automatically.",
    },
  },
  {
    id: "memory-review",
    category: "memory",
    title: {
      "zh-CN": "检查并更正过期记忆",
      en: "Review and correct stale memory",
    },
    description: {
      "zh-CN": "找出冲突、过期或需要你确认的记忆，先给候选更正，不直接写入。",
      en: "Find conflicting, stale or confirmation-worthy memories; propose corrections without writing them.",
    },
    prompt: {
      "zh-CN": "检查记忆库中与 <主题> 相关的条目，指出冲突、过期或需要我确认的内容。先给候选更正和依据，不要直接写入；我确认后再更新。",
      en: "Review memory entries related to <topic> and identify conflicts, stale facts or items that need my confirmation. Propose corrections with evidence first; do not write until I confirm.",
    },
    requires: ["model"],
    safety: {
      "zh-CN": "记忆写入需要你的显式确认；候选不会自动成为事实。",
      en: "Memory writes require your explicit confirmation; a candidate never becomes a fact automatically.",
    },
  },
  {
    id: "weekday-brief",
    category: "automation",
    title: {
      "zh-CN": "每个工作日早上的简报",
      en: "A weekday morning briefing",
    },
    description: {
      "zh-CN": "到点汇总承诺、日程与未完成工作，生成可审阅简报；发送前先问你。",
      en: "At the scheduled time, summarize commitments, calendar and open work into a reviewable brief; ask before sending.",
    },
    prompt: {
      "zh-CN": "每个工作日 09:00 汇总我的承诺、日程与未完成工作，生成一份可审阅的简报。外部发送前先问我；如果结果不确定，不要自动重试。",
      en: "Every weekday at 09:00, summarize my commitments, calendar and open work into a reviewable brief. Ask before sending externally; do not retry automatically when the outcome is unknown.",
    },
    requires: ["model", "schedule"],
    safety: {
      "zh-CN": "定时只触发本地准备；外部发送与未知结果都需要你确认。",
      en: "The schedule triggers local preparation only; external sends and unknown outcomes require your confirmation.",
    },
  },
];

const REQUIREMENT_LABELS: Record<StarterRequirement, LocalizedText> = {
  model: { "zh-CN": "模型", en: "model" },
  network: { "zh-CN": "网络工具", en: "network tool" },
  schedule: { "zh-CN": "定时器", en: "scheduler" },
  mobile: { "zh-CN": "手机通道", en: "mobile channel" },
};

/** Localized starter catalog, with unavailable requirements named instead of hidden. 本地化起点清单；不可用的前置条件会点名而不是隐藏。 */
export function listStarterScenarios(locale: ProductLocale, availability: StarterAvailability): StarterScenario[] {
  return STARTERS.map((starter) => {
    const blockedBy = starter.requires
      .filter((requirement) => !availability[requirement])
      .map((requirement) => REQUIREMENT_LABELS[requirement][locale]);
    return {
      id: starter.id,
      category: starter.category,
      title: starter.title[locale],
      description: starter.description[locale],
      prompt: starter.prompt[locale],
      requires: [...starter.requires],
      available: blockedBy.length === 0,
      blockedBy,
      safety: starter.safety[locale],
    };
  });
}

/** The catalog ids, useful for tests and documentation. 清单 id，供测试与文档使用。 */
export function starterScenarioIds(): string[] {
  return STARTERS.map((starter) => starter.id);
}
