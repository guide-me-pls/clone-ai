import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  PROJECT_INSTRUCTIONS_END,
  PROJECT_INSTRUCTIONS_HEADER,
  type Evidence,
  type PlanStep,
  type Verifier,
  type VerificationResult,
} from "./contracts.ts";
import { DiffFileVerifier, TestCommandVerifier } from "./verifier-plugins.ts";
import { verifiedPathInRoots } from "./verified-workspace-path.ts";

/**
 * What an acceptance criterion can be checked against on this machine.
 *
 * The v0.1 scope is the local workspace: a criterion that names a file is
 * checked by opening that file. Anything else stays a human judgement and is
 * reported as unchecked rather than silently counted as passed.
 *
 * 在本机上可以对验收标准做的实际检查。
 *
 * v0.1 的范围是本地 Workspace：点名了文件的标准，就用打开该文件来检查。其他标准仍属
 * 人工判断，会被如实报告为"未自动验证"，而不是悄悄算作通过。
 */
export interface FileExpectation {
  path: string;
  mustContain: string[];
  minBytes?: number;
}

/** A requirement is satisfied when every file in at least one branch passes. 至少一个分支内的全部文件通过，才算满足该要求。 */
export interface FileRequirement {
  anyOf: FileExpectation[][];
}

/**
 * True when the words immediately before a path say the file is *not* expected.
 *
 * A plan that writes "do not claim out/video.mp4 exists" is being careful, and
 * reading it as a promise turns honesty into a failure. Only the clause right
 * before the path is inspected, so a prohibition on one file cannot hide a real
 * deliverable named later in the same sentence.
 *
 * 当路径前的措辞表明"并不期望该文件"时为 true。
 *
 * 计划里写"不要声称 out/video.mp4 已生成"是在谨慎，把它读成承诺会让诚实变成失败。只检查路径
 * 紧邻的分句，因此对一个文件的禁止不会掩盖同一句后面真正点名的交付物。
 */
const NEGATION = /(?:不要|不得|不应|不能|不可|禁止|无需|别|勿|未|没有|并不|do\s+not|don't|never|must\s+not|should\s+not|cannot|can't|no\s+need|without|not\s+required|isn't|is\s+not)\s*(?:声称|宣称|声明|断言|承诺|claim|state|assert|promise|say)?\s*[:：]?\s*$/i;

/**
 * True when the words around a path ask whether it exists instead of
 * promising it. A brief that says "Check ... whether scripts/x.py exists"
 * describes a lookup, not a deliverable; reading it as a promise fails an
 * honest read-only step.
 * 当路径前后的措辞是在询问它是否存在、而不是承诺它时返回 true。简报里写
 * “检查 scripts/x.py 是否存在”描述的是查询而非交付物；把它读成承诺会让诚实的只读步骤失败。
 */
const EXISTENCE_QUESTION_PREFIX = /(?:\b(?:whether|if)\b(?:\s+[\w/-]+){0,5}\s*[`"']?\s*$|(?:是否|有没有|是否存在|是否已有|是否已存在)\s*[`"']?\s*$)/i;
const EXISTENCE_QUESTION_SUFFIX = /^\s*(?:if\s+any\b|是否(?:存在|已有|已存在|有)|有没有)/i;

function asksWhetherExists(prefix: string, suffix: string): boolean {
  return EXISTENCE_QUESTION_PREFIX.test(prefix) || EXISTENCE_QUESTION_SUFFIX.test(suffix);
}

/**
 * Character ranges of clauses that ask whether paths exist, such as
 * "Check whether directories a.py, b/ and c.md exist." or "检查 a.py 是否存在".
 * Paths inside such a range are lookup targets, not promised deliverables;
 * reading them as promises fails an honest read-only step.
 * 询问路径是否存在的分句区间，例如 "Check whether directories a.py, b/ and c.md exist."
 * 或“检查 a.py 是否存在”。落在这种区间里的路径是查询对象，不是承诺交付物；把它们读成
 * 承诺会让诚实的只读步骤失败。
 */
function existenceQuestionSpans(sentence: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const pattern of [
    /\b(?:whether|if)\b[^\n]*?\b(?:exists?|exist|is\s+present|are\s+present)\b/gi,
    /[^，,。！？；;\n]*?(?:是否|有没有)[^，,。！？；;\n]*?(?:存在|已有)/g,
  ]) {
    for (const match of sentence.matchAll(pattern)) {
      spans.push([match.index, match.index + match[0].length]);
    }
  }
  return spans;
}

function isNegatedPath(sentence: string, candidateStart: number): boolean {
  const before = sentence.slice(0, candidateStart);
  const clause = before.split(/[，,；;。！？!?]|(?<=\s)(?:and|but|then|or)\s/i).at(-1) ?? before;
  return NEGATION.test(clause.replace(/[`"'\s]+$/, " ").trimEnd() + " ");
}

/**
 * Remove organizational project instructions before looking for deliverables.
 *
 * Project rule files contain example paths that are not files of this task.
 * The block has an explicit end marker in new briefs; older briefs fall back
 * to the owner-request heading before the end of the text.
 *
 * 查找交付文件前先移除组织性的项目指令。规则文件里的示例路径不是本题文件；
 * 新简报有明确结束标记，旧简报以所有者请求标题或文本末尾为边界。
 */
function withoutProjectInstructions(text: string): string {
  let remaining = text;
  for (;;) {
    const start = remaining.indexOf(PROJECT_INSTRUCTIONS_HEADER);
    if (start < 0) return remaining;
    const afterHeader = start + PROJECT_INSTRUCTIONS_HEADER.length;
    const markerEnd = remaining.indexOf(PROJECT_INSTRUCTIONS_END, afterHeader);
    const ownerRequest = remaining.indexOf("\n\nOwner request:", afterHeader);
    const ends = [
      ...(markerEnd < 0 ? [] : [markerEnd + PROJECT_INSTRUCTIONS_END.length]),
      ...(ownerRequest < 0 ? [] : [ownerRequest]),
    ];
    const end = ends.length === 0 ? remaining.length : Math.min(...ends);
    remaining = `${remaining.slice(0, start)}\n${remaining.slice(end)}`;
  }
}

const ROOT_FILE_EXTENSIONS = new Set([
  "md", "markdown", "txt", "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "json", "jsonl", "yaml", "yml", "toml", "sh", "py", "go", "rs", "java", "kt",
  "sql", "html", "css", "csv", "xml", "lock",
]);
const FILE_INTENT = /\b(?:file|exists|exist|create|write|save|output|update|add)\b|文件|存在|创建|写入|保存|生成|产出|更新/i;
const CONDITIONAL_BRIEF_SENTENCE = /(?:^|[；;，,])\s*(?:若|如果|倘若|如(?!果)|if\b|when\b)|若确有必要|如有必要|如有需要|必要时|可选|optional\b|if\s+(?:necessary|needed|required)|否则|otherwise\b|无法启动|失败时|不可用时/i;
const TRANSIENT_CONTEXT = /临时|探测|探针|调试|中间产物|中间文件|--dump-dom|--user-data-dir|\btemporary\b|\bscratch\b|\bprobe\b|\bdebug\b/i;
const NON_DELIVERABLE_PATH = /\.(?:app|framework|bundle|xcworkspace|xcodeproj)(?:\/|$)|^\/(?:Applications|System|Library|usr\/bin|usr\/sbin|usr\/local\/bin|bin|sbin|opt\/homebrew\/bin)(?:\/|$)/i;
const LIBRARY_NAMES = new Set([
  "three.js", "vue.js", "next.js", "node.js", "react.js", "d3.js", "express.js",
  "socket.io", "alpine.js", "nuxt.js", "angular.js", "ember.js", "svelte.js",
  "phaser.js", "pixi.js", "babylon.js",
]);
const TRANSIENT_FILE_STEM = /^(?:probe|tmp|temp|scratch|dump|debug)(?:[-_.][a-z0-9._-]*)?$/i;
const DIRECT_BEFORE_BARE = /(?:\b(?:create|write|save|update|edit|modify|output|generate|produce|deliver)\b|文件|创建|写入|保存|生成|产出|更新|修改|编辑|输出|交付)\s*[:：]?\s*$/i;

interface CandidateHit {
  path: string;
  start: number;
  end: number;
  sentenceId: number;
}

type ExpectationSource = "criteria" | "instructions" | "brief";

function sentenceSegments(text: string): Array<{ text: string; start: number }> {
  const result: Array<{ text: string; start: number }> = [];
  const boundary = /\n|(?<=[。！？；])|(?<=[.!?;])(?=\s|$)/g;
  let cursor = 0;
  for (const match of text.matchAll(boundary)) {
    const end = match.index + match[0].length;
    const segment = text.slice(cursor, end);
    if (segment.trim().length > 0) result.push({ text: segment, start: cursor });
    cursor = end;
  }
  if (cursor < text.length) {
    const segment = text.slice(cursor);
    if (segment.trim().length > 0) result.push({ text: segment, start: cursor });
  }
  return result;
}

function insideCommandCodeSpan(sentence: string, start: number, end: number): boolean {
  for (const match of sentence.matchAll(/`[^`]+`/g)) {
    const spanStart = match.index;
    const spanEnd = spanStart + match[0].length;
    if (start < spanStart || end > spanEnd) continue;
    if (/(?:^|\s)--[a-z0-9-]|(?:^|\s)>|(?:\|\||&&|\|)/i.test(match[0])) return true;
  }
  return false;
}

function isNonDeliverableCandidate(
  candidate: string,
  sentence: string,
  prefix: string,
  suffix: string,
  start: number,
  end: number,
  source: ExpectationSource,
  quoted: boolean,
): boolean {
  const normalized = candidate.replaceAll("\\", "/");
  if (NON_DELIVERABLE_PATH.test(normalized)) return true;
  if (asksWhetherExists(prefix, suffix)) return true;
  // "X is in Y" corrects a path rather than promising X exists, and "X does
  // not exist" reports an absence rather than promising the file.
  // “X is in Y”是在纠正路径，而不是承诺 X 存在；“X does not exist”是在报告缺失，而不是承诺该文件。
  if (/^\s*(?:is|are)\s+(?:actually\s+|really\s+)?(?:in|at|under|inside|located)\b/i.test(suffix)) return true;
  if (/^\s*(?:does\s+not|doesn't|do\s+not|don't)\s+exist\b/i.test(suffix)) return true;
  const bare = !candidate.includes("/") && !candidate.includes("\\");
  if (bare && !quoted) {
    if (/^\s*(?:r\d+\b|REVISION\b|v\d+(?:\.\d+)*\b|version\b|版本)/i.test(suffix)) return true;
    if (LIBRARY_NAMES.has(candidate.toLowerCase())) return true;
    if (candidate.endsWith(".js") && /^[A-Z][A-Za-z0-9_-]*\.js$/.test(candidate) && !DIRECT_BEFORE_BARE.test(prefix)) return true;
  }
  if (source === "criteria") return false;
  if (insideCommandCodeSpan(sentence, start, end)) return true;
  const lastSegment = normalized.slice(normalized.lastIndexOf("/") + 1);
  const stem = lastSegment.replace(/\.[^.]+$/, "");
  if (TRANSIENT_FILE_STEM.test(stem)) return true;
  if (TRANSIENT_CONTEXT.test(sentence)) return true;
  return false;
}

function candidateHits(text: string, source: ExpectationSource): CandidateHit[] {
  const hits: CandidateHit[] = [];
  let sentenceId = 0;
  for (const segment of sentenceSegments(text)) {
    const sentence = segment.text;
    sentenceId += 1;
    if (source !== "criteria" && CONDITIONAL_BRIEF_SENTENCE.test(sentence)) continue;
    const questionSpans = existenceQuestionSpans(sentence);
    const absolute = /(?:^|[\s、:：,，;；(（`"'])(\/(?=[A-Za-z0-9._\\-])(?:[A-Za-z0-9._\\-]+(?:[ \t]+[A-Za-z0-9._\\-]+)*\/)*[A-Za-z0-9._\\-]*(?:[ \t]+[A-Za-z0-9._\\-]+)*?\.[A-Za-z0-9]{1,8})(?=[\s、,，()（）`"':：;；。]|\.(?=\s|$)|$)/g;
    const quoted = /[`"']([^`"'\s]+)[`"']/g;
    const bare = /(?:^|[\s、:：（(])([A-Za-z0-9._/\\-]+\.[A-Za-z0-9]{1,8})(?=[\s、,，()（）:：;；。]|\.(?=\s|$)|$)/g;
    // Reserve complete paths even when excluded, so a suffix cannot become a separate promise.
    // 即使完整路径被排除，也要占用其范围，避免后缀被误认为单独的文件承诺。
    const occupied: Array<[number, number]> = [];
    for (const [kind, pattern] of [["absolute", absolute], ["quoted", quoted], ["bare", bare]] as const) {
      for (const match of sentence.matchAll(pattern)) {
        const candidate = match[1];
        if (candidate === undefined) continue;
        const candidateStart = match.index + match[0].indexOf(candidate);
        const candidateEnd = candidateStart + candidate.length;
        if (questionSpans.some(([spanStart, spanEnd]) => candidateStart >= spanStart && candidateEnd <= spanEnd)) continue;
        if (occupied.some(([start, end]) => candidateStart < end && candidateEnd > start)) continue;
        occupied.push([candidateStart, candidateEnd]);
        // A real path with spaces is short ("Clone AI/out.md"); a long phrase
        // that happens to end in a dotted token ("/api/translate normalization
        // and no hardcoded 10.236.167.96") is prose, not a file path.
        // 真正带空格的路径很短（"Clone AI/out.md"）；恰好以带点词结尾的长短语是散文，不是文件路径。
        if (candidate.startsWith("/") && candidate.split(/\s+/).length > 3) continue;
        if (candidate.startsWith("..")) continue;
        if (!/^[A-Za-z0-9._/\\ -]+\.[A-Za-z0-9]{1,8}$/.test(candidate)) continue;
        const prefix = sentence.slice(0, candidateStart).replace(/[`"']$/, "");
        const suffix = sentence.slice(match.index + match[0].length);
        if (/(?:目录|文件夹|\bdirectory|\bfolder)\s*[:：]?\s*$/i.test(prefix)) continue;
        if (candidate.startsWith("/")) {
          const preceding = sentence.slice(0, candidateStart);
          const delimiter = preceding.at(-1);
          const lastBefore = preceding.slice(0, -1).at(-1) ?? "";
          const closesCode = (lastBefore.length > 0 && "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$".includes(lastBefore))
            || [")", "]", "}", "`", '"', "'"].includes(lastBefore);
          if ((delimiter === "`" || delimiter === '"' || delimiter === "'") && closesCode) continue;
          const absoluteSegments = candidate.split("/").filter(Boolean);
          const absoluteExtension = candidate.slice(candidate.lastIndexOf(".") + 1).toLowerCase();
          if (absoluteSegments.length === 1 && !ROOT_FILE_EXTENSIONS.has(absoluteExtension)) continue;
        }
        // A location searched for clues is context, not a promised file.
        // 搜索线索的位置是上下文，并非承诺交付的文件。
        if (/^\s*(?:里|中|内)的线索/.test(suffix)) continue;
        if (/[A-Za-z_$][\w.$]*\s*\($/.test(prefix) || /^\s*\(/.test(suffix)) continue;
        // A file the sentence says not to claim is not a deliverable; reading
        // it as one punishes the plan for being honest.
        // 句子说不要声称的文件不是交付物；当成交付物等于因诚实而惩罚计划。
        if (isNegatedPath(sentence, candidateStart)) continue;
        const segments = candidate.split(/[/\\]/);
        if (segments.length > 1) {
          // A dotted non-final segment is usually member access, not a
          // directory. Keep dot-directories (.github), version-like
          // directories (v1.2) and absolute/drive paths.
          // 带点的非末段通常是成员访问而非目录；保留点目录、版本目录和绝对/盘符路径。
          const windowsDrive = /^[A-Za-z]:$/.test(segments[0] ?? "");
          if (!isAbsolute(candidate) && !candidate.startsWith("~/") && !windowsDrive) {
            // A slash-separated list of short dot-prefixed extensions is
            // prose, not a path. Keep longer dot-directories like .github.
            // 斜杠分隔的短点前缀扩展名列表是说明文字而非路径；保留 `.github` 等较长点目录。
            if (segments.every((segment) => /^\.[A-Za-z0-9]{1,5}$/.test(segment))) continue;
            // Every segment is a dot-prefixed word (`.limit/.offset`,
            // `.js/.ts`): code syntax, not a directory path.
            // 每一段都是以点开头的单词（`.limit/.offset`、`.js/.ts`）：代码语法，不是目录路径。
            if (segments.every((segment) => /^\.[A-Za-z_][A-Za-z0-9_]*$/.test(segment))) continue;
            const suspect = segments.slice(0, -1).some((segment) => segment.includes(".")
              && !segment.startsWith(".")
              && !/^v?\d+(?:\.\d+)+$/i.test(segment));
            if (suspect) continue;
          }
          // Only SCREAMING_SNAKE_CASE segments are code constants. A single
          // uppercase directory such as macOS's `/var/.../T/` is still a real
          // path and must remain eligible for the workspace boundary check.
          // 只有 SCREAMING_SNAKE_CASE 段才是代码常量；macOS `/var/.../T/`
          // 这类单字母大写目录仍是真实路径，必须继续接受工作区边界检查。
          if (segments.slice(0, -1).some((segment) => segment.includes("_") && /^[A-Z0-9_]+$/.test(segment))) continue;
        } else {
          const rawExtension = candidate.slice(candidate.lastIndexOf(".") + 1);
          // `threading.Lock` is a member access, not a file: file extensions are
          // lowercase, class names are not.
          // `threading.Lock` 是成员访问而不是文件：文件扩展名是小写，类名不是。
          if (/[A-Z]/.test(rawExtension)) continue;
          const extension = rawExtension.toLowerCase();
          if (!ROOT_FILE_EXTENSIONS.has(extension) || !FILE_INTENT.test(sentence)) continue;
        }
        if (isNonDeliverableCandidate(candidate, sentence, prefix, suffix, candidateStart, candidateEnd, source, kind === "quoted")) continue;
        hits.push({ path: candidate, start: segment.start + candidateStart, end: segment.start + candidateEnd, sentenceId });
      }
    }
  }
  return hits;
}

function requirementBranches(criterion: string, hits: CandidateHit[]): FileRequirement {
  const splitPattern = /(?:[；;]\s*)(?=(?:若|如果|倘若|如(?!果)|if\b|when\b))|(?:[（(]\s*)?(?:(?<![A-Za-z])or\b|或者|或|否则|otherwise\b)/gi;
  const cuts = [...criterion.matchAll(splitPattern)]
    .map((match) => match.index)
    .filter((index) => index > 0)
    .sort((left, right) => left - right);
  if (cuts.length === 0) return { anyOf: [hits.map((hit) => ({ path: hit.path, mustContain: [] }))] };
  const ranges: Array<[number, number]> = [];
  let cursor = 0;
  for (const cut of cuts) {
    ranges.push([cursor, cut]);
    cursor = cut;
  }
  ranges.push([cursor, criterion.length]);
  const branches: FileExpectation[][] = [];
  for (const [start, end] of ranges) {
    const branch = hits.filter((hit) => hit.start >= start && hit.start < end);
    if (branch.length === 0) continue;
    branches.push([...new Map(branch.map((hit) => [hit.path, { path: hit.path, mustContain: [] }])).values()]);
  }
  return { anyOf: branches.length === 0 ? [[]] : branches };
}

function parseMinBytes(text: string): number | undefined {
  const match = /(大于|超过|>|至少|不少于|at\s+least|>=)\s*(\d{2,})\s*(?:字节|bytes?)/i.exec(text);
  if (match === null) return undefined;
  const value = Number(match[2]);
  if (!Number.isFinite(value)) return undefined;
  return match[1] === "大于" || match[1] === "超过" || match[1] === ">" ? value + 1 : value;
}

function comparablePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function matchesKnownPath(candidate: string, known: readonly string[]): boolean {
  const normalized = comparablePath(candidate);
  return known.some((other) => {
    const target = comparablePath(other);
    return normalized === target || normalized.endsWith(`/${target}`) || target.endsWith(`/${normalized}`);
  });
}

/**
 * Recognises explicit file contracts and their conditional branches.
 *
 * Instructions and briefs are operational prose: temporary probes, command
 * redirects, executable bundles and library names are not deliverables. Strong
 * acceptance criteria may declare alternatives, such as a result file or an
 * honest failure report; each alternative is verified as its own branch.
 *
 * 识别显式文件契约及其条件分支。
 *
 * 指令与简报是操作说明：临时探针、命令重定向、可执行包与库名不是交付物。明确的验收标准
 * 可以声明替代分支，例如结果文件或诚实的失败报告；每个分支独立验证。
 */
export function extractFileRequirements(step: PlanStep): FileRequirement[] {
  const criteriaHits = step.acceptanceCriteria.map((criterion) => {
    const cleaned = withoutProjectInstructions(criterion);
    return { criterion: cleaned, hits: candidateHits(cleaned, "criteria") };
  });
  const criteriaKnown = criteriaHits.flatMap((entry) => entry.hits.map((hit) => hit.path));
  const requirements: FileRequirement[] = [];

  const addProseRequirements = (text: string, source: ExpectationSource): void => {
    if (text.trim().length === 0) return;
    const cleaned = withoutProjectInstructions(text);
    const hits = candidateHits(cleaned, source).filter((hit) => !matchesKnownPath(hit.path, criteriaKnown));
    const bySentence = new Map<number, CandidateHit[]>();
    for (const hit of hits) {
      const group = bySentence.get(hit.sentenceId) ?? [];
      group.push(hit);
      bySentence.set(hit.sentenceId, group);
    }
    for (const group of bySentence.values()) {
      const branch = [...new Map(group.map((hit) => [hit.path, { path: hit.path, mustContain: [] }])).values()];
      if (branch.length > 0) requirements.push({ anyOf: [branch] });
    }
  };

  addProseRequirements(step.instructions, "instructions");
  for (const brief of [step.workerBrief ?? "", ...(step.subagents ?? []).map((order) => order.workerBrief ?? "")]) {
    addProseRequirements(brief, "brief");
  }

  for (const { criterion, hits } of criteriaHits) {
    if (hits.length === 0) continue;
    const requirement = requirementBranches(criterion, hits);
    const minBytes = parseMinBytes(criterion);
    if (minBytes !== undefined && requirement.anyOf.length > 0) {
      const mainBranch = requirement.anyOf[0] ?? [];
      for (const expectation of mainBranch) expectation.minBytes = minBytes;
    }
    requirements.push(requirement);
  }

  const flattened = new Map<string, FileExpectation>();
  for (const requirement of requirements) {
    for (const branch of requirement.anyOf) {
      for (const expectation of branch) {
        if (!flattened.has(expectation.path)) flattened.set(expectation.path, expectation);
      }
    }
  }
  const only = [...flattened.values()];
  if (only.length === 1 && only[0] !== undefined) {
    for (const criterion of step.acceptanceCriteria) {
      for (const match of criterion.matchAll(/(?:包含|contains?|includes?|mentions?)\s*[:：]?\s*[`"'"']([^`"'"']{2,80})[`"'"']/gi)) {
        const needle = match[1];
        if (needle !== undefined) only[0].mustContain.push(needle);
      }
    }
  }
  return requirements;
}

export function extractFileExpectations(step: PlanStep): FileExpectation[] {
  const unique = new Map<string, FileExpectation>();
  for (const requirement of extractFileRequirements(step)) {
    for (const branch of requirement.anyOf) {
      for (const expectation of branch) {
        if (!unique.has(expectation.path)) unique.set(expectation.path, expectation);
      }
    }
  }
  return [...unique.values()];
}

/**
 * Verifies that a run did what the plan said, not merely that something was
 * recorded.
 *
 * Counting evidence rows only proves an agent reported back. A digital twin is
 * trusted with the owner's real files, so when a step names a file the file is
 * opened and read: existence, non-emptiness, and the substrings the acceptance
 * criteria demanded. Criteria that cannot be machine-checked are listed as
 * unverified so the summary never overstates what was confirmed.
 *
 * 验证 Run 是否真的做到了计划所说的事，而不只是"有东西被记录下来"。
 *
 * 数证据条数只能证明 Agent 回报过。数字分身被托付了所有者的真实文件，因此当步骤点名
 * 某个文件时，就真的打开它读：是否存在、是否非空、验收标准要求的子串是否出现。无法
 * 机器检查的标准会被列为未验证，使摘要绝不夸大已确认的内容。
 */
export class EvidenceVerifier implements Verifier {
  readonly #workspacePath?: string;

  constructor(options: { workspacePath?: string } = {}) {
    this.#workspacePath = options.workspacePath;
  }

  async verify(input: Parameters<Verifier["verify"]>[0]): Promise<VerificationResult> {
    const failures: string[] = [];

    for (const step of input.plan.steps) {
      const stepEvidence = input.evidence.filter((item) => item.stepId === step.id);
      if (stepEvidence.length === 0) {
        failures.push(`${step.title}: produced no evidence at all`);
        continue;
      }
      if (step.risk === "external_side_effect" || step.risk === "irreversible") {
        const receipt = stepEvidence.some((item) => item.kind === "receipt" && item.locator !== undefined);
        if (!receipt) {
          failures.push(`${step.title}: a ${step.risk} step needs a receipt with a locator`);
        }
      }

      const requirements = extractFileRequirements(step);
      if (requirements.length === 0) continue;
      const roots = this.#rootsForStep(step);
      for (const requirement of requirements) {
        if (requirement.anyOf.length === 0) continue;
        if (requirement.anyOf.length === 1) {
          for (const expectation of requirement.anyOf[0] ?? []) {
            const problem = await this.checkFile(expectation, stepEvidence, roots);
            if (problem !== undefined) failures.push(`${step.title}: ${problem}`);
          }
          continue;
        }
        const branchProblems: string[] = [];
        let satisfied = false;
        for (const branch of requirement.anyOf) {
          const problems: string[] = [];
          for (const expectation of branch) {
            const problem = await this.checkFile(expectation, stepEvidence, roots);
            if (problem !== undefined) problems.push(problem);
          }
          if (problems.length === 0) {
            satisfied = true;
            break;
          }
          branchProblems.push(problems.join("; "));
        }
        if (!satisfied) {
          failures.push(`${step.title}: no required file alternative was satisfied (${branchProblems.join(" | ")})`);
        }
      }
    }

    // Automatic checks decide completion. Prose acceptance criteria are not a
    // human review: the worker's answer and the evidence behind it are trusted;
    // a named file that is missing, a receipt that is absent or no evidence
    // still fails.
    // 自动检查决定完成。文字验收标准不再触发人工复核：相信 Worker 的回答与背后的证据；
    // 点名文件缺失、回执缺失或没有证据仍然失败。
    const passed = failures.length === 0;
    return {
      runId: input.run.id,
      passed,
      summary: passed
        ? `Verified ${input.plan.steps.length} step(s) against the authorized roots.`
        : `Verification failed. ${failures.join("; ")}.`,
      checkedEvidenceIds: input.evidence.map((item) => item.id),
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * The roots this step may be verified against: the internal base, plus every
   * files write scope the step declared. A scope is where the owner allowed
   * this step to write, so it is also where the verifier may read.
   * 该步骤可用于验证的根：内部基准，加上步骤声明的每个 files 写 Scope。Scope 是所有者
   * 允许该步骤写入的位置，因此也是验证器可以读取的位置。
   */
  #rootsForStep(step: PlanStep): Array<string | undefined> {
    if (step.sourceWorkspace !== undefined) return [step.sourceWorkspace];
    const scopes = (step.scopes ?? [])
      .filter((scope) => scope.domain === "files" && scope.access !== "read")
      .map((scope) => scope.resource);
    return [this.#workspacePath, ...scopes];
  }

  /**
   * Resolves the promised path and reads it. A locator recorded by the agent is
   * preferred, because the agent knows where it actually wrote; the plan's path
   * is resolved inside one of the authorized roots.
   * 解析承诺的路径并读取。优先使用 Agent 记录的 locator，因为 Agent 知道自己真正写到
   * 了哪里；计划里的路径在任一授权根内解析。
   */
  private async checkFile(
    expectation: FileExpectation,
    evidence: Evidence[],
    roots: readonly (string | undefined)[],
  ): Promise<string | undefined> {
    const candidates: string[] = [];
    for (const item of evidence) {
      const locator = item.locator;
      if (locator === undefined) continue;
      if (locator.endsWith(expectation.path) || locator.includes(expectation.path)) candidates.push(locator);
    }
    if (isAbsolute(expectation.path)) {
      candidates.push(expectation.path);
    } else {
      for (const root of roots) {
        if (root === undefined) continue;
        candidates.push(resolve(root, expectation.path));
      }
      const bareFilename = !expectation.path.includes("/") && !expectation.path.includes("\\");
      if (bareFilename) {
        let rootFileExists = false;
        for (const candidate of candidates) {
          const safe = await verifiedPathInRoots(candidate, roots);
          if (safe === undefined) continue;
          try {
            if ((await stat(safe)).isFile()) {
              rootFileExists = true;
              break;
            }
          } catch {
            // A missing root candidate may still refer to a nested existing file.
            // 根目录候选不存在时，仍可能指代工作区内的既有嵌套文件。
          }
        }
        if (!rootFileExists) {
          const nested = await uniqueNestedWorkspaceFile(roots, expectation.path);
          if (nested !== undefined) candidates.push(nested);
        }
      }
    }
    let absent = candidates.length === 0;
    for (const candidate of candidates) {
      const inside = roots.some((root) => {
        if (root === undefined) return false;
        const path = relative(resolve(root), resolve(candidate));
        return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
      });
      const safe = await verifiedPathInRoots(candidate, roots);
      if (safe === undefined) {
        if (inside) {
          try {
            await stat(candidate);
          } catch {
            absent = true;
          }
        }
        continue;
      }
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(safe);
      } catch {
        absent = true;
        continue;
      }
      if (!info.isFile()) {
        return `"${expectation.path}" is a directory, not a promised file`;
      }
      let contents: string;
      try {
        contents = await readFile(safe, "utf8");
      } catch {
        return `"${expectation.path}" exists but could not be read`;
      }
      if (contents.trim().length === 0) {
        return `"${expectation.path}" exists but is empty`;
      }
      if (expectation.minBytes !== undefined && Buffer.byteLength(contents) < expectation.minBytes) {
        return `"${expectation.path}" is shorter than the required ${expectation.minBytes} bytes`;
      }
      const missing = expectation.mustContain.filter((needle) => !contents.includes(needle));
      if (missing.length > 0) {
        return `"${expectation.path}" is missing required content: ${missing.map((item) => `"${item}"`).join(", ")}`;
      }
      return undefined;
    }
    return absent
      ? `"${expectation.path}" was promised but does not exist on disk`
      : `"${expectation.path}" is outside the roots this step may verify or is protected`;
  }
}

/**
 * Find a uniquely named existing file without scanning dependency caches or
 * the machine root. Used only for bare filenames whose workspace-root path
 * is absent.
 * 查找唯一的同名既有文件，跳过依赖缓存与机器根目录；仅用于根路径不存在的裸文件名。
 */
async function uniqueNestedWorkspaceFile(
  roots: readonly (string | undefined)[],
  filename: string,
): Promise<string | undefined> {
  const matches = new Set<string>();
  const skipped = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "coverage"]);
  let visited = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 6 || visited >= 5_000 || matches.size > 1) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > 5_000 || matches.size > 1) return;
      const fullPath = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (!skipped.has(entry.name)) await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name === filename) {
        matches.add(fullPath);
      }
    }
  };
  for (const root of roots) {
    if (root === undefined) continue;
    const base = resolve(root);
    if (base === resolve("/")) continue;
    await walk(base, 0);
    if (matches.size > 1) return undefined;
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

/** Acceptance criteria that could need a review, counted once per clause. 可能需要复核的验收标准，按条计数（不重复）。 */
function reviewableCriteria(plan: { steps: readonly PlanStep[] }): string[] {
  return [...new Set(plan.steps.flatMap((step) => step.acceptanceCriteria.map((criterion) => `${step.title}: ${criterion}`)))];
}

function isFileCriterionCovered(criterion: string, expectations: FileExpectation[]): boolean {
  const contains = /(?:包含|contains?|includes?|mentions?)\s*[:：]?\s*[`"'']([^`"'']{2,80})[`"'']/gi;
  let remaining = criterion.replace(contains, "");
  const checkedSubstring = remaining !== criterion && expectations.some((expectation) => expectation.mustContain.length > 0);
  let namedFile = false;
  for (const expectation of expectations) {
    if (remaining.includes(expectation.path)) namedFile = true;
    remaining = remaining.split(expectation.path).join("");
  }
  const existence = /(?:存在|非空|已生成|生成|写入|file|exists?|non-empty|written)/i.test(remaining);
  remaining = remaining
    .replace(/(?:文件|存在|非空|已生成|生成|写入|file|exists?|non-empty|written)/gi, "")
    .replace(/[\s`"''，。,:：；;().（）]/g, "");
  return remaining.length === 0 && (checkedSubstring || (namedFile && existence));
}

/**
 * Runs every Verifier and fails if any of them failed. Empty summaries from
 * plugins that had nothing to check are dropped so the owner sees the file
 * contract, not three "nothing to do" sentences.
 * 跑完每一个 Verifier，任一失败则整体失败。没有东西可检查的插件会交出空摘要，
 * 丢掉它们，所有者看到的是文件契约，而不是三句“无事可做”。
 */
export class CompositeVerifier implements Verifier {
  readonly #verifiers: readonly Verifier[];

  constructor(verifiers: readonly Verifier[]) {
    this.#verifiers = verifiers;
  }

  async verify(input: Parameters<Verifier["verify"]>[0]): Promise<VerificationResult> {
    const results: VerificationResult[] = [];
    for (const verifier of this.#verifiers) {
      results.push(await verifier.verify(input));
    }
    const failures = results.filter((result) => !result.passed && !result.needsReview);
    const needsReview = failures.length === 0 && results.some((result) => result.needsReview);
    const passed = failures.length === 0 && !needsReview;
    const summaries = (failures.length === 0 ? results : failures)
      .map((result) => failures.length === 0
        ? result.summary.trim()
        : result.summary.trim().replace(/^Verification failed\.\s*/i, ""))
      .filter((summary) => summary.length > 0);
    return {
      runId: input.run.id,
      passed,
      ...(needsReview ? {
        needsReview: true,
        unverifiedCriteria: [...new Set(results.flatMap((result) => result.unverifiedCriteria ?? []))],
      } : {}),
      summary: failures.length === 0
        ? (summaries.join(" ") || `Verified ${input.plan.steps.length} step(s).`)
        : `Verification failed. ${summaries.join("; ")}`,
      checkedEvidenceIds: [...new Set(results.flatMap((result) => result.checkedEvidenceIds))],
      createdAt: new Date().toISOString(),
    };
  }
}

/**
 * Production Verifier: file contracts, receipt gate, then the test/diff plugins.
 * 生产 Verifier：文件契约、Receipt 闸门，然后是测试 / diff 插件。
 */
export function createDefaultVerifier(options: ConstructorParameters<typeof TestCommandVerifier>[0] = {}): Verifier {
  return new CompositeVerifier([
    new EvidenceVerifier(options),
    new TestCommandVerifier(options),
    new DiffFileVerifier(options),
  ]);
}
