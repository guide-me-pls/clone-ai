/**
 * What a finished Run actually did, rebuilt from the Journal.
 *
 * Task mining used to receive evidence lines only. A directory listing and a
 * verified repair look the same in that shape, so the miner could not tell a
 * task that worked from one that merely touched files — and the surviving
 * candidates were static inventories. The Journal already records the
 * difference: the step's final answer, the verification verdict and summary,
 * the failure reason and category, and the owner's label when one exists.
 *
 * These lines are context, never citations. A candidate still has to cite an
 * Evidence id that exists in the run, so a lesson that claims a failure still
 * has to point at an evidence line that records one.
 *
 * 从 Journal 重建一个已结束 Run 真正做了什么。
 *
 * 任务提炼此前只收到证据行。目录列表与通过验证的修复在那种形状下没有区别，因此提炼器分不清
 * “真正做成”与“只是碰了文件”——存活的候选也正是静态清单。Journal 里已经记着二者的差别：
 * 步骤的最终答复、验证结论与摘要、失败原因与分类，以及存在时的所有者判定。
 *
 * 这些行是上下文，永远不是引用。候选仍必须引用该 Run 中真实存在的 Evidence id，因此声称
 * 失败的教训仍必须指向一条记录失败的证据行。
 */
import type { JournalEvent } from "../core/contracts.ts";

/** Bounded so one verbose answer cannot crowd out the evidence lines. 有上限，避免一条啰嗦的答复挤掉证据行。 */
export const MAX_ANSWER_CHARS = 600;
export const MAX_VERIFICATION_CHARS = 400;
export const MAX_FAILURE_CHARS = 400;
export const MAX_LABEL_CHARS = 200;

/**
 * Trigger sources that mark a Run as a probe rather than the owner's work.
 *
 * The allowlist was the first shape: only `desktop-client`, `main-agent`,
 * `whatsapp` and `schedule` counted. A Run accepted inside the runtime carries
 * no `source` at all, so that shape silently stopped mining the runtime's own
 * work. What must be refused is a source that says the Run is not the owner's:
 * the repair lane, and a benchmark or evaluation harness. An unlabelled trigger
 * is not evidence of a probe, so it is mined.
 *
 * 表明一个 Run 是探针而非所有者工作的触发来源。
 *
 * 第一版是白名单：只有 `desktop-client`、`main-agent`、`whatsapp` 与 `schedule` 算数。
 * 在 Runtime 内部被接受的 Run 完全不带 `source`，于是那种形状静默地停止提炼 Runtime
 * 自己的工作。真正必须拒绝的是表明该 Run 不属于所有者的来源：修复通道，以及 benchmark
 * 或评测 harness。未标注的触发不是探针的证据，因此照常提炼。
 */
export const PROBE_TRIGGER_SOURCES: readonly string[] = ["repair-lane", "benchmark", "eval", "evaluation", "selfcheck", "nightly-rsi"];

export interface TaskOutcomeContext {
  /** The step's own final answer, when one was recorded. 步骤自己的最终答复（若有记录）。 */
  finalAnswer?: string;
  /** Verification verdict and summary. 验证结论与摘要。 */
  verification?: { passed: boolean; summary: string };
  /** Recorded failure reason and normalized category. 已记录的失败原因与归一化分类。 */
  failure?: { reason?: string; category?: string };
  /** The owner's verdict on the finished run, when one exists. 所有者对已结束 Run 的判定（若有）。 */
  ownerLabel?: { verdict: "pass" | "fail"; note?: string };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function clipped(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit - 1)}…`;
}

/**
 * Whether a Run's trigger marks it as the owner's or the Main Agent's work.
 *
 * A Run is real work unless its trigger says it is a probe. A trigger event
 * carries no run id: the Run reaches its trigger through the Task's
 * `triggerId`, so both markers are needed. `events` is therefore the run's
 * events together with the markers that link it to its trigger.
 *
 * 一个 Run 的触发是否表明它是所有者或主 Agent 的工作。
 *
 * 除非触发表明它是探针，否则一个 Run 就是真实工作。触发事件不带 Run id：Run 是通过 Task 的
 * `triggerId` 找到它的触发的，因此两个标记都需要。所以 `events` 是该 Run 的事件，加上把它
 * 连到触发的那两个标记。
 */
export function isRealTaskTrigger(events: readonly JournalEvent[]): boolean {
  const task = events.find((event) => event.type === "task.created");
  const linkedTriggerId = asRecord(task?.payload)?.triggerId;
  const trigger = events.find((event) => event.type === "trigger.received"
    && (linkedTriggerId === undefined || asRecord(event.payload)?.id === linkedTriggerId));
  // No trigger at all cannot be shown to be a probe, and the runtime's own
  // accepted runs carry no source: both are the owner's work.
  // 完全没有触发无法被证明是探针，而 Runtime 自己接受的 Run 也不带来源：两者都是所有者的工作。
  if (trigger === undefined) return true;
  const payload = asRecord(asRecord(trigger.payload)?.payload);
  const source = payload?.source;
  return !(typeof source === "string" && PROBE_TRIGGER_SOURCES.includes(source));
}

/**
 * The events that describe one run: its own events, plus the Task marker and
 * the Trigger that Task names. A trigger event carries no run id, so the
 * trigger source is only reachable through the Task's `triggerId`.
 *
 * 描述一个 Run 的事件：它自己的事件，加上 Task 标记与该 Task 指向的 Trigger。触发事件不带
 * Run id，因此触发来源只能通过 Task 的 `triggerId` 找到。
 */
export function runLinkEvents(
  runEvents: readonly JournalEvent[],
  allEvents: readonly JournalEvent[],
): JournalEvent[] {
  const taskId = runEvents.find((event) => event.type === "run.created")?.taskId;
  const task = allEvents.find((event) => event.type === "task.created" && event.taskId === taskId);
  const triggerId = asRecord(task?.payload)?.triggerId;
  const trigger = allEvents.find((event) => event.type === "trigger.received" && asRecord(event.payload)?.id === triggerId);
  return [...runEvents, ...(task === undefined ? [] : [task]), ...(trigger === undefined ? [] : [trigger])];
}

/** The trigger source recorded for a Run, when one exists. Run 记录的触发来源（若有）。 */
export function triggerSource(events: readonly JournalEvent[]): string | undefined {
  const task = events.find((event) => event.type === "task.created");
  const linkedTriggerId = asRecord(task?.payload)?.triggerId;
  const trigger = events.find((event) => event.type === "trigger.received"
    && (linkedTriggerId === undefined || asRecord(event.payload)?.id === linkedTriggerId));
  const source = asRecord(asRecord(trigger?.payload)?.payload)?.source;
  return typeof source === "string" ? source : undefined;
}

/**
 * The outcome lines a miner may read as context, newest record winning.
 *
 * A Run can be verified more than once (the owner reviews an unverified
 * result), so the last verification and the last failure are the ones that
 * describe how the Run ended.
 *
 * 提炼器可作为上下文读取的结局行，以最后一条记录为准。
 *
 * 一个 Run 可能被验证多次（所有者复核未验证的结果），因此最后一次验证与最后一次失败才描述
 * Run 的结局。
 */
export function taskOutcomeFromEvents(events: readonly JournalEvent[]): TaskOutcomeContext {
  const outcome: TaskOutcomeContext = {};
  for (const event of events) {
    const payload = asRecord(event.payload);
    if (payload === undefined) continue;
    if (event.type === "execution.completed") {
      const summary = clipped(payload.summary, MAX_ANSWER_CHARS);
      if (summary !== undefined) outcome.finalAnswer = summary;
      continue;
    }
    if (event.type === "verification.completed") {
      const summary = clipped(payload.summary, MAX_VERIFICATION_CHARS);
      if (summary !== undefined) outcome.verification = { passed: payload.passed === true, summary };
      continue;
    }
    if (event.type === "execution.failed") {
      const report = asRecord(payload.report);
      const reason = clipped(payload.message, MAX_FAILURE_CHARS);
      const category = typeof report?.category === "string" ? report.category : undefined;
      if (reason !== undefined || category !== undefined) outcome.failure = { ...(reason === undefined ? {} : { reason }), ...(category === undefined ? {} : { category }) };
      continue;
    }
    if (event.type === "run.status_changed" && payload.status === "failed") {
      const reason = clipped(payload.reason, MAX_FAILURE_CHARS);
      // A status reason without an execution report is still why the run stopped.
      // 没有执行报告时的状态原因仍然是 Run 为何停下。
      if (reason !== undefined && outcome.failure?.reason === undefined) outcome.failure = { ...outcome.failure, reason };
      continue;
    }
    if (event.type === "audit.labeled" && (payload.verdict === "pass" || payload.verdict === "fail")) {
      const note = clipped(payload.note, MAX_LABEL_CHARS);
      outcome.ownerLabel = { verdict: payload.verdict, ...(note === undefined ? {} : { note }) };
    }
  }
  return outcome;
}

/**
 * The outcome lines as prompt text. Empty when the Run recorded none, so a
 * prompt without outcome context stays exactly the shape it had before.
 *
 * 结局行的 Prompt 文本。Run 没有记录任何结局时为空，因此没有结局上下文的 Prompt 与之前的
 * 形状完全一致。
 */
export function outcomePromptLines(outcome: TaskOutcomeContext): string[] {
  const lines: string[] = [];
  if (outcome.finalAnswer !== undefined) lines.push(`- Final answer: ${outcome.finalAnswer}`);
  if (outcome.verification !== undefined) {
    lines.push(`- Verification: ${outcome.verification.passed ? "passed" : "did not pass"} — ${outcome.verification.summary}`);
  }
  if (outcome.failure !== undefined) {
    const parts = [
      ...(outcome.failure.category === undefined ? [] : [`category ${outcome.failure.category}`]),
      ...(outcome.failure.reason === undefined ? [] : [outcome.failure.reason]),
    ];
    if (parts.length > 0) lines.push(`- Recorded failure: ${parts.join(" — ")}`);
  }
  if (outcome.ownerLabel !== undefined) {
    lines.push(`- Owner verdict: ${outcome.ownerLabel.verdict}${outcome.ownerLabel.note === undefined ? "" : ` — ${outcome.ownerLabel.note}`}`);
  }
  return lines;
}
