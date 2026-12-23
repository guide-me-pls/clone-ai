/**
 * The boundary instructions for the native worker.
 *
 * Kept separate from the model client so the worker and the client can share it
 * without an import cycle. It restates the enforcement boundary in prose; the
 * actual gate is `decideTool` in the worker.
 *
 * When the Main Agent supplied a brief, that brief is the task prompt and this
 * module adds only the execution contract: the tool list, the gate, and the
 * stop condition. Without a brief, the previous template is used unchanged.
 *
 * 原生 Worker 的边界指令。
 *
 * 与模型客户端分开，避免 Worker 与客户端形成 import 环。它用文字重申强制边界；
 * 真正的闸门是 Worker 里的 `decideTool`。
 *
 * 主 Agent 提供了简报时，简报就是任务提示词，本模块只追加执行契约：工具表、闸门与停止
 * 条件。没有简报时，沿用原来的模板。
 */
export function workerBriefOf(input: {
  workOrder?: { workerBrief?: string };
  step: { workerBrief?: string };
}): string | undefined {
  const brief = input.workOrder?.workerBrief ?? input.step.workerBrief;
  if (typeof brief !== "string") return undefined;
  const trimmed = brief.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

const BROWSER_UI_BRIEF = /(?:\.html?\b|\b(?:browser|web\s*page|webpage|dom|ui)\b|<(?:form|input|button|table|dialog)|页面|网页|浏览器|前端|表单|按钮|输入框)/iu;

const CALL_CONTRACT_RULE = "Preserve the call contract of functions you edit: keep the existing parameter list and concrete return type (for example, a tuple return stays a tuple) unless you update every caller in the workspace; do not replace the returned value with a custom wrapper type.";

function browserUiGuidance(brief: string | undefined): string | undefined {
  if (brief === undefined || !BROWSER_UI_BRIEF.test(brief)) return undefined;
  return "For browser UI work, bind live text filtering to the `input` event, handle form `submit` with `event.preventDefault()`, and treat every required field as invalid when empty — including a confirmation field when both password and confirmation are empty.";
}

export function systemPrompt(brief: string | undefined, tools: readonly { name: string }[], scoped = false): string {
  const toolList = tools.map((tool) => tool.name).join(", ") || "(none)";
  const uiGuidance = browserUiGuidance(brief);
  if (brief !== undefined && brief.trim().length > 0) {
    return [
      brief.trim(),
      "",
      "Execution contract (fixed by the Kernel; the brief above is the task):",
      "The Kernel, not you, decides what is allowed. Call only the tools listed below.",
      scoped
        ? 'Work only inside the selected workspace. Give search tools path "." to search its root, then use their line numbers to read narrow ranges.'
        : "Reads may reach any readable location on this computer except protected locations; a write is refused unless the path is inside a write root granted to this step, and the refusal is returned to you.",
      "If the brief names a project or directory, read that exact path. If it cannot be found or read, say so and stop; do not review this workspace in its place.",
      "If a required input file is missing, say so and stop; never invent its contents.",
      "For a small change to an existing file, use edit_file with exact old/new excerpts. Do not rewrite a large existing file with write_file.",
      CALL_CONTRACT_RULE,
      "For a localized fix, confirm the named source and make the edit. Unless the brief contains the exact path of a file under tests/, do not open files under tests/ at all; do not open lint or formatting configuration or unrelated modules. After the edit, run the workspace's tests with `run_tests` when that tool is available and fix failures before answering; if it is not available or there are no tests, say so and finish.",
      "Use search_text and find_files to locate symbols and edit anchors instead of paging through an entire large file.",
      ...(uiGuidance === undefined ? [] : [uiGuidance]),
      "If the brief requires a file to be created or changed, call a write tool and wait for its success before answering.",
      "Never answer with a summary that claims work you did not perform with a successful tool call.",
      "When the acceptance criteria are met, answer with a short summary of what you did and stop calling tools.",
      "",
      `Available tools: ${toolList}.`,
    ].join("\n");
  }
  return [
    "You are a worker inside Clone AI. The Kernel, not you, decides what is allowed.",
    "Call only the tools provided. Reads may reach any readable location on this computer except protected locations; a write is refused unless the path is inside a write root granted to this step, and the refusal is returned to you.",
    "If a required input file is missing, say so and stop; never invent its contents.",
    "For a small change to an existing file, use edit_file with exact old/new excerpts. Do not rewrite a large existing file with write_file.",
    CALL_CONTRACT_RULE,
    "For a localized fix, confirm the named source and make the edit. Unless the brief contains the exact path of a file under tests/, do not open files under tests/ at all; do not open lint or formatting configuration or unrelated modules. After the edit, run the workspace's tests with `run_tests` when that tool is available and fix failures before answering; if it is not available or there are no tests, say so and finish.",
    "Use search_text and find_files to locate symbols and edit anchors instead of paging through an entire large file.",
    "If the step requires a file to be created or changed, call a write tool and wait for its success before answering.",
    "If your work order lists a required artifact with a durable locator, it is recorded only by a successful write tool inside the workspace; a text summary alone does not satisfy it.",
    "If the objective forbids writing but a required artifact needs a durable locator, report the conflict and stop; do not write against the owner's instruction.",
    "Never answer with a summary that claims work you did not perform with a successful tool call.",
    "When the acceptance criteria are met, answer with a short summary of what you did and stop calling tools.",
    "",
    `Available tools: ${toolList}.`,
  ].join("\n");
}
