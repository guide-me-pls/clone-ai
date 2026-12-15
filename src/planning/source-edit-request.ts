import { isAbsolute } from "node:path";

import { canonicalPath } from "../authority/scope.ts";

const NO_WRITE = /\b(?:read[- ]only|review only|report only|dry[- ]run|do not (?:edit|modify|change|write)|don['’]t (?:edit|modify|change|write)|without (?:editing|modifying|changing|writing))\b|只读|仅(?:做)?(?:审查|评审|检查|分析)|(?:不要|请勿|禁止|无需|不得)\s*(?:改|修改|编辑|写入)|不(?:修改|改动|写入)/iu;
const QUESTION = /^(?:(?:please\s+)?(?:explain|describe|show\s+me\s+how|tell\s+me\s+how|plan|review|audit|inspect|suggest|what|why|how|should|would|is)\b|(?:can|could)\s+you\s+(?:explain|show|tell|review)\b|(?:请\s*|帮我\s*)?(?:解释|说明|讲一下|分析|审查|评审|设计|评估|检查|给出建议|列出|看一下(?:怎么|如何)|如何|怎么|为什么|是否))/iu;
const MULTI_STAGE = /\b(?:before (?:editing|writing)|ask me (?:first|before)|wait for (?:my )?approval|return (?:a |the )?plan first)\b|(?:改(?:代码|动)?前|修改前)(?:先)?(?:问我|等我|确认)|等我(?:确认|批准)|先(?:给出|提交|写出)(?:一份)?(?:方案|计划)(?:再|等)/iu;
const EXTERNAL_ACTION = /\b(?:git\s+(?:push|commit)|(?:deploy|publish|upload|send|merge)\s+(?:to\b|the\b|this\b|it\b|production\b))|(?:提交并推送|提交推送|推送(?:到|至|代码|分支)|部署(?:到|至|环境)|上线(?:到|至)|发布到|发给)/iu;
const EXPLICIT_SOURCE_CHANGE = /\b(?:fix|repair|implement|refactor|update|edit|modify|change|patch)\s+(?:(?:the|this|that|our|existing|current|actual|local)\s+)*(?:source(?:\s+code)?|code|bug|regression|implementation|function|module|backend|frontend|parser)\b|\b(?:find|locate)\s*[,，]\s*(?:edit|fix|modify)\b|(?:修复|修改|更改|更新|交付|改动|重构|编辑|改)\s*(?:(?:实际|这个|当前|现有|本地)\s*)?(?:源代码|源码|代码|实现|函数|模块|后端|前端|缺陷|故障)|定位[、，,]\s*(?:修复|修改|编辑)/iu;
const SOURCE_PATH = /(?:^|[\s`"'(（])(?:[\w.@~/-]+\.)?(?:[\w.@~/-]+)\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|vue|svelte|sql|sh)(?=$|[\s`"')）.,，。;；:：])/iu;
const EDIT_VERB = /\b(?:fix|edit|update|modify|refactor|change|patch|implement)\b|修改|编辑|修复|更新|更改|重构|实现/iu;
const TEST_REQUEST = /\b(?:verify|validate|run\s+(?:the\s+)?tests?|tests?\s+(?:must\s+)?pass)\b|验证|验收|(?:运行|执行|跑)\s*(?:回归)?测试/iu;
const SKIP_TESTS = /\b(?:do not run|don['’]t run|skip|without running)\s+(?:the\s+)?tests?\b|(?:不(?:要|用)?|无需|跳过)\s*(?:运行|执行|跑)?\s*(?:回归)?测试/iu;
const NAMED_CHECK = /(?:^|[\s`"“])Approved check:\s*([A-Za-z0-9][A-Za-z0-9:_-]{0,63})(?=$|[\s`"”'。。，,；;])/giu;
const WORKSPACE_DECLARATION = /(?:^|[\s，。；])(?:(?:project|workspace) root(?:\s+is)?|working in|work in|根目录(?:是|为)|工作区(?:是|为|在)|项目在)\s*[:：]?\s*(`[^`\n]+`|"[^"\n]+"|(?:~\/|\/|[A-Za-z]:[\\/])[^\s，。；;]+)/giu;

function requestProse(text: string): string {
  return text.replace(/^\s*(?:```|~~~)[^\n]*\n[\s\S]*?^\s*(?:```|~~~)[^\n]*$/gm, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/gu, " ")
    .replace(/`([^`\n]+)`/g, (_quoted, code: string) => /^\S+$/.test(code) && SOURCE_PATH.test(code) ? ` ${code} ` : " ")
    .trim();
}

/** Select only explicit local implementation requests. 只识别明确要求本地改动源码的请求。 */
export function isSourceEditRequest(text: string): boolean {
  const prose = requestProse(text);
  if (prose.length === 0 || NO_WRITE.test(prose) || QUESTION.test(prose) || MULTI_STAGE.test(prose) || EXTERNAL_ACTION.test(prose)) return false;
  return EXPLICIT_SOURCE_CHANGE.test(prose) || (EDIT_VERB.test(prose) && SOURCE_PATH.test(prose));
}

/** Explicit absolute project roots in the owner's request. 用户请求明确给出的绝对项目路径。 */
export function declaredSourceWorkspaces(text: string): string[] {
  return [...new Set([...text.matchAll(WORKSPACE_DECLARATION)].flatMap((match) => {
    const declared = match[1]!;
    const path = /^[`"]/.test(declared) ? declared.slice(1, -1) : declared.replace(/[.,]$/, "");
    return isAbsolute(path) || path.startsWith("~/") ? [canonicalPath(path)] : [];
  }))];
}

/** Return installed checks the owner requested, with one default test check. 返回用户请求的已安装测试，支持一个默认测试。 */
export function sourceRequestChecks(text: string, installed: readonly string[]): string[] | undefined {
  const prose = requestProse(text);
  const requested = [...new Set([...text.matchAll(NAMED_CHECK)].map((match) => match[1]!))];
  if (SKIP_TESTS.test(prose)) return requested.length === 0 ? [] : undefined;
  if (requested.length > 0) return requested.every((name) => installed.includes(name)) ? requested : undefined;
  return TEST_REQUEST.test(prose) && installed.includes("test") ? ["test"] : [];
}
