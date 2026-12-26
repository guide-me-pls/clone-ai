import { isAbsolute } from "node:path";

import { canonicalPath } from "../authority/scope.ts";

const NO_WRITE = /\b(?:read[- ]only|review only|report only|dry[- ]run|do not (?:edit|modify|change|write)|don['’]t (?:edit|modify|change|write)|without (?:editing|modifying|changing|writing))\b|只读(?:模式\s*(?:查看|审查|评审|检查|分析)|(?!(?:保护|权限|模式|状态)))|仅(?:做)?(?:审查|评审|检查|分析)|(?:不要|请勿|禁止|无需|不得)\s*(?:改|修改|编辑|写入)|不(?:修改|改动|写入)/iu;
const QUESTION = /^(?:(?:please\s+)?(?:explain|describe|show\s+me\s+how|tell\s+me\s+how|plan|review|audit|inspect|suggest|what|why|how|should|would|is)\b|(?:can|could)\s+you\s+(?:explain|show|tell|review)\b|(?:请\s*|帮我\s*)?(?:解释|说明|讲一下|分析|审查|评审|设计|评估|检查|给出建议|列出|看一下(?:怎么|如何)|如何|怎么|为什么|是否))/iu;
const MULTI_STAGE = /\b(?:before (?:editing|writing)|ask me (?:first|before)|wait for (?:my )?approval|return (?:a |the )?plan first)\b|(?:改(?:代码|动)?前|修改前)(?:先)?(?:问我|等我|确认)|等我(?:确认|批准)|先(?:给出|提交|写出)(?:一份)?(?:方案|计划)(?:再|等)/iu;
const EXTERNAL_ACTION = /\b(?:git\s+(?:push|commit)|(?:deploy|publish|upload|send|merge)\s+(?:to\b|the\b|this\b|it\b|production\b))|(?:提交并推送|提交推送|推送(?:到|至|代码|分支)|部署(?:到|至|环境)|上线(?:到|至)|发布到|发给)/iu;
const EXPLICIT_SOURCE_CHANGE = /\b(?:fix|repair|implement|refactor|update|edit|modify|change|patch)\s+(?:(?:the|this|that|our|existing|current|actual|local)\s+)*(?:source(?:\s+code)?|code|bug|regression|implementation|function|module|backend|frontend|parser)\b|\b(?:find|locate)\s*[,，]\s*(?:edit|fix|modify)\b|(?:修复|修改|更改|更新|交付|改动|重构|编辑|改)\s*(?:(?:实际|这个|当前|现有|本地)\s*)?(?:源代码|源码|代码|实现|函数|模块|后端|前端|缺陷|故障)|(?:修改|修复|改好|修好|改)\s*\p{Script=Han}{0,8}(?:源代码|源码|代码|接口|逻辑|服务|实现)|定位[、，,]\s*(?:修复|修改|编辑)/iu;
const SOURCE_PATH = /(?:^|[\s`"'(（])(?:[\w.@~/-]+\.)?(?:[\w.@~/-]+)\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|vue|svelte|sql|sh)(?=$|[\s`"')）.,，。;；:：])/iu;
const EDIT_VERB = /\b(?:fix|edit|update|modify|refactor|change|patch|implement)\b|修改|编辑|修复|更新|更改|重构|实现/iu;
const SKIP_TESTS = /\b(?:do not run|don['’]t run|skip|without running)\s+(?:the\s+)?tests?\b|(?:不(?:要|用)?|无需|(?<!不要\s*)跳过)\s*(?:运行|执行|跑)?\s*(?:回归)?测试/iu;
const NAMED_CHECK = /(?:^|[\s`"“])Approved check:\s*([A-Za-z0-9][A-Za-z0-9:_-]{0,63})(?=$|[\s`"”'。。，,；;])/giu;
const WORKSPACE_DECLARATION = /(?:^|[\s，。；,;：:])(?:(?:project|workspace) root(?:\s+is)?|working in|work in|(?:项目根目录|项目目录|项目路径|代码目录|根目录)(?:是|为)|工作区(?:是|为|在)|项目在)\s*[:：]?\s*(`[^`\n]+`|"[^"\n]+"|(?:~\/|\/|[A-Za-z]:[\\/])[^\s，。；;]*)|(?:^|[\s，。；,;：:])(?:请\s*)?在\s*(`[^`\n]+`|"[^"\n]+"|(?:~\/|\/|[A-Za-z]:[\\/])[^\s，。；;]*)\s+(?=(?:这个)?项目[中里]|仓库|目录|文件夹)/giu;
const LIMITED_EDIT = /(?:\b(?:limit|restrict|confine)\s+(?:(?:the|your)\s+)?(?:edits|changes|modifications)\s+to|\b(?:only\s+(?:edit|modify|change)|(?:edit|modify|change)\s+only)|(?:只|仅)(?:能|准)?(?:修改|更改|编辑|改))\s*[:：]?\s*([\w.@~:/\\-]+(?:\s*(?:,|，|、|和|\band\b)\s*(?:(?:新建|创建|create\s+|add\s+)\s*)?[\w.@~:/\\-]+\.[\w-]+)*)/giu;
const LIMITED_REFERENCE = /(?:只|仅)(?:修改|更改|编辑|改)(?:这个|该|此)(?:实现|源码|源代码)?文件|\b(?:only\s+(?:edit|modify|change)|(?:edit|modify|change)\s+only)\s+this\s+(?:source\s+)?file\b/iu;
const EDIT_PATH = /^(?:[\w.@~:/\\-]+)\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|vue|svelte|sql|sh)$/iu;
const SOURCE_COMPATIBILITY = /\b(?:preserve|retain|keep|compatibility|follow)\b|保留|保持|兼容|不变|沿用|继续|遵循/u;
const ISOLATED_WORKSPACE = /\b(?:isolated|separate|independent)\s+(?:worktree|workspace|checkout)\b|\bgit\s+worktree\b|(?:独立|单独|隔离)(?:的)?(?:工作区|工作树|工作副本|worktree)/iu;

function requestProse(text: string): string {
  return text.replace(/^\s*(?:```|~~~)[^\n]*\n[\s\S]*?^\s*(?:```|~~~)[^\n]*$/gm, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/gu, " ")
    .replace(/`([^`\n]+)`/g, (_quoted, code: string) => /^\S+$/.test(code) && SOURCE_PATH.test(code) ? ` ${code} ` : " ")
    .trim();
}

function containsNoFileWrite(prose: string): boolean {
  // A prohibition scoped to an in-memory/source object is a behavior
  // constraint, not a ban on editing the project's files. Keep prohibitions
  // on files/code themselves.
  // 仅约束内存/源对象的禁令是行为约束，不是禁止修改项目文件。文件/代码本身的禁令保留。
  const behavior = /\b(?:return|returns)\b[^.!?\n]{0,180}\bwithout writing(?=\s*[.!?)])|(?:不|不要|不得|请勿|禁止)\s*(?:修改|改动|更改|编辑|变更)\s*(?:[^\s。；,，]{1,24}\s+){0,3}(?:源对象|原对象|源数组|原数组|输入对象|输入数组|输入参数|传入对象|传入数组|传入参数|传入的数组|入参|源数据|原始数据)[^。；\n]*/giu;
  return NO_WRITE.test(prose.replace(behavior, " "));
}

/** Select only explicit local implementation requests. 只识别明确要求本地改动源码的请求。 */
export function isSourceEditRequest(text: string): boolean {
  const prose = requestProse(text);
  const paths = limitedSourcePaths(text);
  const hasExplicitTargets = (paths?.length ?? 0) > 0;
  if (prose.length === 0 || containsNoFileWrite(prose) || QUESTION.test(prose) || MULTI_STAGE.test(prose) || EXTERNAL_ACTION.test(prose)) return false;
  return EXPLICIT_SOURCE_CHANGE.test(prose) || (EDIT_VERB.test(prose) && SOURCE_PATH.test(prose)) || hasExplicitTargets;
}

/** The user explicitly limited edits to these files. 用户明确将修改限定为这些文件。 */
export function limitedSourcePaths(text: string): string[] | undefined {
  const paths = new Set<string>();
  const prose = requestProse(text);
  for (const match of prose.matchAll(LIMITED_EDIT)) {
    const selected = match[1]!.split(/\s*(?:,|，|、|\band\b|和)\s*/iu)
      .map((path) => path.replace(/^(?:(?:新建|创建)\s*|(?:create|add)\s+)/iu, "").replace(/\.$/, ""));
    if (selected.some((path) => !EDIT_PATH.test(path))) return undefined;
    for (const path of selected) paths.add(path);
  }
  if (paths.size === 0 && LIMITED_REFERENCE.test(prose)) {
    for (const match of prose.matchAll(/[\w.@~:/\\-]+/gu)) {
      const path = match[0].replace(/\.$/, "");
      if (!EDIT_PATH.test(path)) continue;
      paths.add(path);
      if (paths.size > 1) return undefined;
    }
    if (paths.size === 0) return undefined;
  }
  return [...paths];
}

/** Verify retained behavior or a referenced project contract after editing. 修改后复核既有行为与项目约定。 */
export function requestsSourceCompatibility(text: string): boolean {
  return SOURCE_COMPATIBILITY.test(requestProse(text).toLowerCase());
}

/** The owner explicitly asked for an isolated worktree or workspace. 用户明确要求独立工作树或工作区。 */
export function requestsIsolatedWorkspace(text: string): boolean {
  return ISOLATED_WORKSPACE.test(requestProse(text));
}

/** Explicit absolute project roots in the owner's request. 用户请求明确给出的绝对项目路径。 */
export function declaredSourceWorkspaces(text: string): string[] {
  return [...new Set([...text.matchAll(WORKSPACE_DECLARATION)].flatMap((match) => {
    const declared = (match[1] ?? match[2])!;
    const path = /^[`"]/.test(declared) ? declared.slice(1, -1) : declared.replace(/[.,]$/, "");
    return isAbsolute(path) || path.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(path) ? [canonicalPath(path)] : [];
  }))];
}

/** Return installed checks the owner requested, defaulting to the installed test check. 返回用户请求的已安装检查，默认使用已安装的测试检查。 */
export function sourceRequestChecks(text: string, installed: readonly string[]): string[] | undefined {
  const prose = requestProse(text);
  const requested = [...new Set([...text.matchAll(NAMED_CHECK)].map((match) => match[1]!))];
  if (SKIP_TESTS.test(prose)) return requested.length === 0 ? [] : undefined;
  if (requested.length > 0) return requested.every((name) => installed.includes(name)) ? requested : undefined;
  // A plain source edit still needs the installed test check, so an unverifiable
  // patch is never accepted on prose alone. 普通源码修改仍需已安装的测试检查，避免仅凭文字就接受未经验证的补丁。
  return installed.includes("test") ? ["test"] : [];
}
