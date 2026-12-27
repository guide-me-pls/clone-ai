import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";

import type { ApprovedCheck, Evidence, PlanStep, Run, Task, Verifier, VerificationResult } from "./contracts.ts";
import { verifiedWorkspacePath } from "./verified-workspace-path.ts";

/**
 * A Verifier that only speaks when the step asked for something it can check.
 * Steps that mention neither tests nor diffs return an empty pass so a
 * CompositeVerifier can keep the Kernel's file/receipt checks in charge.
 * 只在步骤点名了它能检查的东西时才发言的 Verifier。既不提测试也不提 diff 的步骤
 * 返回空通过，好让 CompositeVerifier 继续把关 Kernel 的文件 / Receipt 检查。
 */
export function silentPass(runId: string): VerificationResult {
  return {
    runId,
    passed: true,
    summary: "",
    checkedEvidenceIds: [],
    createdAt: new Date().toISOString(),
  };
}

export type VerifyNamedCheck = (name: string, context: { run: Run; step: PlanStep; task?: Task }, options?: { output?: boolean; signal?: AbortSignal }) => Promise<ApprovedCheck>;

export function approvedCheckName(criterion: string): string | undefined {
  return /^\s*Approved check:\s*([A-Za-z0-9][A-Za-z0-9:_-]{0,63})\s*$/i.exec(criterion)?.[1];
}

/**
 * Runs a named test command only if trusted code independently approved the
 * exact arguments. Model-authored plan text alone cannot authorize execution.
 * 只有可信代码独立批准了完全一致的参数，才会运行具名测试命令；模型计划本身不能授权执行。
 */
export class TestCommandVerifier implements Verifier {
  readonly #workspacePath?: string;
  readonly #timeoutMs: number;
  readonly #runner: typeof runProcess;
  readonly #approvedCommands: readonly (readonly string[])[];
  readonly #checkNamed?: VerifyNamedCheck;

  constructor(options: { workspacePath?: string; timeoutMs?: number; runner?: typeof runProcess; approvedCommands?: readonly (readonly string[])[]; checkNamed?: VerifyNamedCheck } = {}) {
    this.#workspacePath = options.workspacePath;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#runner = options.runner ?? runProcess;
    this.#approvedCommands = options.approvedCommands ?? [];
    this.#checkNamed = options.checkNamed;
  }

  async verify(input: Parameters<Verifier["verify"]>[0]): Promise<VerificationResult> {
    const failures: string[] = [];
    const unverified: string[] = [];
    const checked: string[] = [];
    const summaries: string[] = [];
    let sawTest = false;
    for (const step of input.plan.steps) {
      const named = step.acceptanceCriteria.filter((criterion) => /^\s*Approved check\b/i.test(criterion));
      if (named.length > 0) {
        sawTest = true;
        const names = new Set<string>();
        for (const criterion of new Set(named)) {
          const name = approvedCheckName(criterion);
          if (name === undefined || this.#checkNamed === undefined || step.risk !== "reversible_write") {
            unverified.push(`${step.title}: named checks require a command name, a write-capable step and an enabled catalog`);
            continue;
          }
          if (names.has(name)) continue;
          names.add(name);
          const result = await this.#checkNamed(name, { run: input.run, step, task: input.task });
          const label = `${step.title}: ${name}`;
          if ("unavailable" in result) unverified.push(`${label}: ${result.unavailable}`);
          else if (!result.passed) failures.push(`${label} ${result.detail}`);
          else summaries.push(`${label} ${result.detail}.`);
        }
        if (step.sourceWorkspace !== undefined) continue;
      }
      const command = extractTestCommand(step);
      if (command !== undefined) {
        sawTest = true;
        if (this.#workspacePath === undefined) {
          failures.push(`${step.title}: named a test command but no workspace is configured`);
          continue;
        }
        const approved = this.#approvedCommands.some((candidate) => candidate.length === command.length && candidate.every((part, index) => part === command[index]));
        if (!approved) {
          unverified.push(`${step.title}: test command is not independently authorized for execution`);
          continue;
        }
        const result = await this.#runner(command, this.#workspacePath, this.#timeoutMs);
        if (result.code !== 0) {
          failures.push(`${step.title}: \`${command.join(" ")}\` exited ${result.code}`);
        }
        continue;
      }
      if (named.length > 0 || !mentionsTests(step)) continue;
      sawTest = true;
      const testEvidence = input.evidence.filter((item) => item.stepId === step.id && item.kind === "test");
      const withLocator = testEvidence.find((item) => item.locator !== undefined);
      if (withLocator?.locator === undefined) {
        failures.push(`${step.title}: a test step needs test evidence with a locator`);
        continue;
      }
      checked.push(withLocator.id);
      const problem = await this.readTestOutput(withLocator);
      if (problem !== undefined) failures.push(`${step.title}: ${problem}`);
      else unverified.push(`${step.title}: test output was supplied by a worker and needs review`);
    }
    if (!sawTest) return silentPass(input.run.id);
    const needsReview = failures.length === 0 && unverified.length > 0;
    const passed = failures.length === 0 && !needsReview;
    return {
      runId: input.run.id,
      passed,
      ...(needsReview ? { needsReview: true, unverifiedCriteria: unverified } : {}),
      summary: passed ? (summaries.join(" ") || "Test contract checked.") : needsReview ? "Test evidence needs the owner's review." : `Test verification failed. ${failures.join("; ")}.`,
      checkedEvidenceIds: checked,
      createdAt: new Date().toISOString(),
    };
  }

  private async readTestOutput(evidence: Evidence): Promise<string | undefined> {
    const locator = evidence.locator;
    if (locator === undefined) return "test evidence has no locator";
    const path = await verifiedWorkspacePath(locator, this.#workspacePath);
    if (path === undefined) return `"${locator}" could not be resolved`;
    let contents: string;
    try {
      const info = await stat(path);
      if (!info.isFile()) return `"${locator}" is not a file`;
      contents = await readFile(path, "utf8");
    } catch {
      return `"${locator}" does not exist on disk`;
    }
    if (contents.trim().length === 0) return `"${locator}" is empty`;
    if (/\b(fail(ed|ing|ures?)|error)\b/i.test(contents) && !/\b0 failed\b/i.test(contents)) {
      return `"${locator}" reports failing tests`;
    }
    return undefined;
  }
}

/**
 * Reads a unified diff the plan promised, instead of trusting a worker's
 * "looks good" sentence.
 * 去读计划承诺过的 unified diff，而不是相信 Worker 一句“看起来没问题”。
 */
export class DiffFileVerifier implements Verifier {
  readonly #workspacePath?: string;

  constructor(options: { workspacePath?: string } = {}) {
    this.#workspacePath = options.workspacePath;
  }

  async verify(input: Parameters<Verifier["verify"]>[0]): Promise<VerificationResult> {
    const failures: string[] = [];
    const checked: string[] = [];
    let relevant = false;
    for (const step of input.plan.steps) {
      if (!mentionsDiff(step)) continue;
      relevant = true;
      const candidates = input.evidence.filter((item) => item.stepId === step.id && item.locator !== undefined);
      const diffEvidence = candidates.find((item) => looksLikeDiffLocator(item.locator ?? ""));
      if (diffEvidence?.locator === undefined) {
        failures.push(`${step.title}: a diff review needs a .diff / .patch locator`);
        continue;
      }
      checked.push(diffEvidence.id);
      const path = await verifiedWorkspacePath(diffEvidence.locator, this.#workspacePath);
      if (path === undefined) {
        failures.push(`${step.title}: "${diffEvidence.locator}" could not be resolved`);
        continue;
      }
      let contents: string;
      try {
        contents = await readFile(path, "utf8");
      } catch {
        failures.push(`${step.title}: "${diffEvidence.locator}" does not exist on disk`);
        continue;
      }
      if (contents.trim().length === 0) {
        failures.push(`${step.title}: "${diffEvidence.locator}" is empty`);
        continue;
      }
      if (!/^(diff --git |--- |\+\+\+ )/m.test(contents)) {
        failures.push(`${step.title}: "${diffEvidence.locator}" is not a unified diff`);
      }
    }
    if (!relevant) return silentPass(input.run.id);
    const passed = failures.length === 0;
    return {
      runId: input.run.id,
      passed,
      summary: passed ? "Diff contract checked." : `Diff verification failed. ${failures.join("; ")}.`,
      checkedEvidenceIds: checked,
      createdAt: new Date().toISOString(),
    };
  }
}

export function extractTestCommand(step: PlanStep): string[] | undefined {
  const text = [step.instructions, ...step.acceptanceCriteria].join("\n");
  const explicit = text.match(/test command:\s*`([^`]+)`/i) ?? text.match(/test command:\s*([^\n]+)/i);
  if (explicit?.[1] !== undefined) {
    const args = splitArgs(explicit[1]);
    return args.length === 0 ? undefined : args;
  }
  // A bare command name only counts in a statement that asks for it. A
  // capability question ("是否能运行 .venv/bin/python -m pytest"), a
  // conditional clause ("若存在 shell/exec 工具，给出 … pytest 的实际运行结果")
  // or a descriptive note ("The project normally uses pytest") names the
  // runner without requesting a run. Sentences are split on newlines and
  // end punctuation but not on ".", because a path such as `.venv/bin/python`
  // or `tests/test_x.py` contains dots.
  // 裸命令名只在明确要求执行的陈述里才算数。能力询问（"是否能运行 .venv/bin/python -m pytest"）、
  // 条件式条款（"若存在 shell/exec 工具，给出 … pytest 的实际运行结果"）或描述性说明
  // （"The project normally uses pytest"）只是提到运行器，并没有要求运行。句子按换行与
  // 句末标点切分，但不按 "." 切分，因为 `.venv/bin/python`、`tests/test_x.py` 这类路径本身含点。
  for (const sentence of text.split(/\n|(?<=[。！？；!?;])/)) {
    if (TEST_DISCLAIMER.test(sentence) || TEST_CAPABILITY_QUESTION.test(sentence)
      || TEST_CONDITIONAL_MENTION.test(sentence) || TEST_DESCRIPTIVE_MENTION.test(sentence)) continue;
    if (!TEST_RUN_REQUEST.test(sentence)) continue;
    if (/\bnpm test\b/.test(sentence)) return ["npm", "test"];
    if (/\bpytest\b/.test(sentence)) return ["pytest"];
    if (/\bcargo test\b/.test(sentence)) return ["cargo", "test"];
    if (/\bgo test\b/.test(sentence)) return ["go", "test"];
  }
  return undefined;
}

/**
 * True when a step expects a *test run*, not merely test files or a disclaimer.
 *
 * Plans legitimately name `tests/` as a deliverable and legitimately say "the
 * tests were not run". Neither is a request for test evidence, and demanding one
 * from a worker without a shell turns an honest, complete delivery into a
 * failure. A step is a test step when an acceptance criterion asks for a run
 * ("run the tests", "tests pass", "node --test …"), or when the instructions
 * contain a run request, a shell command in a command context, or an acceptance
 * criterion that says a named test file passes. Naming a test directory while
 * writing files, or saying a test was not executed, is not a test step.
 *
 * 当步骤期望"运行测试"、而不只是测试文件或免责声明时为 true。
 *
 * 计划把 `tests/` 列为交付物、以及写明"测试未运行"都是合理的；两者都不是要求测试证据，向没有
 * shell 的 Worker 索要证据会把一次诚实完整的交付判成失败。只有验收标准要求运行（"跑测试"、
 * "测试通过"、"node --test …"），或指令含运行请求、命令语境下的 shell 命令，或验收标准声称
 * 某个具名测试文件通过时，才算测试步骤。边写文件边点名测试目录，或声明测试未执行，都不算。
 */
const TEST_RUN_REQUEST = /(?:运行|跑|执行|执行并记录|跑通|通过)\s*(?:全部|所有|单元|回归|新的?)?\s*测试|\btests?\s+(?:must\s+)?pass(?:es)?\b|\brun\s+(?:the\s+|all\s+|unit\s+|regression\s+)?tests?\b|\bnode\s+--test\b|\bnpm\s+(?:run\s+)?test\b|\byarn\s+test\b|\bpnpm\s+test\b|\bbun\s+test\b|\bpytest\b|\bcargo\s+test\b|\bgo\s+test\b/i;
const TEST_DISCLAIMER = /(?:未|没有|尚未|不|无法|不能|不得|请勿|不要|无需|never|not|no|without|didn't|did\s+not|haven't|have\s+not|cannot|can't|unable)\s*(?:由[^，。；\n]{0,12})?(?:运行|执行|跑)/;
// A question about whether a runner exists is not a request to run it.
// 询问运行器是否存在，不等于要求运行它。
const TEST_CAPABILITY_QUESTION = /(?:是否|能否|能不能|可否|有没有|可不可以|是否可以|是否可|是否能够)[^\n]{0,30}(?:运行|执行|跑|使用|可用|安装|存在|支持)|\bwhether\b[^\n]{0,60}\b(?:pytest|npm\s+test|cargo\s+test|go\s+test|run|execute|available|installed)\b|\b(?:can|could|may)\s+(?:we|i|you|it)\s+(?:run|execute|use)\b|\b(?:is|are)\s+(?:pytest|npm|node)\b[^\n]{0,40}\b(?:available|installed|present)\b|\bdo\s+(?:we|you|i)\s+have\b[^\n]{0,40}\b(?:pytest|npm|test|runner)\b|\?\s*$/i;
// A runner named only under a condition ("若存在 shell/exec 工具", "if pytest is
// installed") is not a command the step asks for.
// 只在条件下才提到的运行器（"若存在 shell/exec 工具"、"if pytest is installed"）不是步骤要求的命令。
const TEST_CONDITIONAL_MENTION = /(?:若|如果|如|假如|倘若|要是)\s*(?:存在|有|可|能|可以|能够|无法|不能|不可|可运行)|\bif\b[^\n]{0,40}\b(?:exists?|available|present|installed|possible|runnable)\b/i;
// A note about which runner a project normally uses is not a run request.
// 说明项目通常使用哪个运行器，不是运行请求。
const TEST_DESCRIPTIVE_MENTION = /(?:通常|一般|默认|正常|平时|本来)\s*(?:使用|用|是|采用)\s*(?:pytest|npm\s+test|cargo\s+test|go\s+test)|\b(?:normally|usually|typically|defaults?\s+to)\s+(?:uses?|runs?|is)\b[^\n]{0,20}\b(?:pytest|npm\s+test|cargo\s+test|go\s+test)/i;
// A conditional or escapable test sentence asks for a run only when one is
// possible, and accepts an explanation otherwise; it is not a mandatory step.
// 带条件或带退路的测试句子只在可运行时要求运行、否则接受说明；它不是强制测试步骤。
const TEST_OPTIONAL_REQUEST = /(?:若|如果|如|假如|倘若|要是)\s*(?:可|能|可以|能够|允许|无法|不能|不可)?\s*(?:运行|执行|跑)|(?:if|when|where)\s+(?:the\s+)?tests?\s+(?:can|could|are|is)\s+(?:be\s+)?(?:run|runnable|available|possible)|\b(?:if|when)\s+(?:runnable|possible|available)\b|\bor\s+(?:explain|state|report|describe)\b[^\n]{0,60}\b(?:in\s+(?:the|your)\s+(?:reply|answer|response|summary)|(?:the\s+)?(?:failure|reason|why))|或在(?:答复|回复|回答|总结|报告)中(?:说明|报告|解释)/i;

export function mentionsTests(step: PlanStep): boolean {
  const instructions = step.instructions ?? "";
  const criteria = step.acceptanceCriteria.join("\n");
  const hasTestWord = /(?:\btests?\b|测试|单元测试)/i.test(`${instructions}\n${criteria}`);
  if (!hasTestWord) return false;
  // A real run request anywhere settles it, including in an acceptance
  // criterion such as "npm test passes".
  // 任何地方出现真正的运行请求即可判定，包括"npm test 通过"这类验收标准。
  for (const sentence of criteria.split(/\n|(?<=[。！？；.!?;])/)) {
    if (TEST_DISCLAIMER.test(sentence) || TEST_OPTIONAL_REQUEST.test(sentence)) continue;
    if (TEST_RUN_REQUEST.test(sentence)) return true;
  }
  // A shell command only counts in a command context; a bare mention of
  // `node --test` inside prose about writing files does not run anything.
  // shell 命令只在命令语境中才算；写文件的散文里提到 `node --test` 并不会运行它。
  const instructionSentences = instructions.split(/\n|(?<=[。！？；.!?;])/);
  for (const sentence of instructionSentences) {
    if (TEST_DISCLAIMER.test(sentence) || TEST_OPTIONAL_REQUEST.test(sentence)) continue;
    if (TEST_RUN_REQUEST.test(sentence) && !/(?:由所有者|由你|owner|yourself)\s*(?:执行|运行|验证|run|execute|verify)/i.test(sentence)) return true;
  }
  return false;
}

export function mentionsDiff(step: PlanStep): boolean {
  const text = [step.instructions, ...step.acceptanceCriteria].join("\n");
  // A source edit's acceptance criteria often say "git diff shows only these
  // files" or "no regressions in the diff". Those describe checking a change,
  // not delivering a diff file. Demand a locator only when the step names a
  // diff artifact or explicitly asks to create/provide one.
  // 源码编辑的验收标准常写“git diff 只显示这些文件”或“差异无回归”，这是在核对改动，
  // 不是在交付 diff 文件。只有点名 diff 产物或明确要求创建/提供 diff 时才索要定位符。
  if (/(?:\.(?:diff|patch)\b|\bunified diff\b|\bdiff\s+file\b|(?:diff|补丁|差异)\s*文件)/i.test(text)) return true;
  return /(?:create|write|produce|generate|save|output|provide|deliver|提交|创建|写入|生成|输出|保存|提供|交付)[^\n]{0,48}\b(?:diff|patch)\b/i.test(text);
}

function looksLikeDiffLocator(locator: string): boolean {
  return /\.(diff|patch)$/i.test(locator) || /diff/i.test(locator);
}

function splitArgs(command: string): string[] {
  return command.trim().split(/\s+/).filter((part) => part.length > 0);
}

export async function runProcess(
  command: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; output: string }> {
  const [bin, ...args] = command;
  if (bin === undefined) return { code: 1, output: "empty command" };
  return await new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", USERPROFILE: process.env.USERPROFILE ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, output: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, output });
    });
  });
}
