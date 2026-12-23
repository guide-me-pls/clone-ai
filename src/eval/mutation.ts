/**
 * Mutation score: how many single-token mistakes in src/ the test suite catches.
 *
 * Everything here is pure: candidate generation from a parsed TypeScript file,
 * seeded sampling, test selection over an import graph, failure classification,
 * the Wilson interval and report rendering. The CLI in scripts/mutation.mjs
 * owns the side effects — scratch copies, subprocesses and the history file —
 * so every rule below can be unit-tested without running a single test.
 *
 * 变异分：src/ 里的单 token 错误有多少会被测试套件捕获。
 *
 * 这里的一切都是纯函数：从解析后的 TypeScript 文件生成候选、带种子的抽样、基于导入图
 * 的测试选择、失败分类、Wilson 区间与报告渲染。副作用——临时副本、子进程与历史文件——
 * 由 scripts/mutation.mjs 的 CLI 负责，因此下面的每条规则都能在不跑任何测试的情况下被
 * 单元测试覆盖。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { posix } from "node:path";

import ts from "typescript";

/**
 * One generated mutant: a single token swap at a known position of one file.
 * `start` and `end` are 0-based offsets into the file text; `line` and `column`
 * are 1-based so the report can name `file:line`.
 *
 * 一个生成的变异体：在某个文件的已知位置做一次单 token 替换。`start` 与 `end` 是文件
 * 文本中从 0 开始的偏移；`line` 与 `column` 从 1 开始，便于报告写出 `file:line`。
 */
export interface Mutant {
  id: string;
  file: string;
  line: number;
  column: number;
  start: number;
  end: number;
  from: string;
  to: string;
  /** Swap label such as `=== -> !==`; the per-operator table groups by it. 替换标签，如 `=== -> !==`；按算符的表格用它分组。 */
  operator: string;
  /** The trimmed source line before the swap, so a survivor can be read without opening the file. 替换前裁剪过的源码行，让存活者不必打开文件就能读。 */
  code: string;
}

export type Random = () => number;

/**
 * The same 32-bit generator the first audit run used (the Mulberry32 design,
 * increment 0x6d2b79f5), so a seed keeps meaning across reports. It is not
 * crypto and does not need to be: it only has to be reproducible and uniform
 * enough for a sample.
 *
 * 与首次审计运行相同的 32 位生成器（Mulberry32 设计，增量 0x6d2b79f5），让同一种子
 * 在各份报告里保持一致。它不是密码学随机，也不需要是：只要可复现、足够均匀即可。
 */
export function createRng(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Uniform sample without replacement: a partial Fisher–Yates over the pool
 * indices. The pool is never reordered, so the same seed and the same pool
 * give the same sample in the same order.
 *
 * 无放回的均匀抽样：对池的下标做部分 Fisher–Yates。池本身不被重排，因此同一种子与
 * 同一个池给出顺序相同的同一样本。
 */
export function sampleCandidates<T>(pool: readonly T[], size: number, random: Random): T[] {
  const count = Math.max(0, Math.min(size, pool.length));
  const indices = pool.map((_, index) => index);
  for (let i = 0; i < count; i += 1) {
    const j = i + Math.floor(random() * (indices.length - i));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  return indices.slice(0, count).map((index) => pool[index]);
}

interface OperatorSwap {
  from: string;
  to: string;
  kind: ts.SyntaxKind;
}

/**
 * The eight comparison and logic swaps. Each is a whole token: `=>` is its own
 * token kind, `<<` and `>>` are shifts, and `<`/`>` in a type position are
 * type-argument punctuation, never a BinaryExpression — so none of them is a
 * candidate by construction rather than by a look-around regex.
 *
 * 八个比较与逻辑替换。每个都是完整的 token：`=>` 是独立的 token 类型，`<<` 与 `>>`
 * 是移位，类型位置的 `<`/`>` 是类型实参的标点而不是 BinaryExpression——因此它们
 * 天然不是候选，而不用靠环视正则去排除。
 */
const OPERATOR_SWAPS: readonly OperatorSwap[] = [
  { from: "===", to: "!==", kind: ts.SyntaxKind.EqualsEqualsEqualsToken },
  { from: "!==", to: "===", kind: ts.SyntaxKind.ExclamationEqualsEqualsToken },
  { from: "&&", to: "||", kind: ts.SyntaxKind.AmpersandAmpersandToken },
  { from: "||", to: "&&", kind: ts.SyntaxKind.BarBarToken },
  { from: "<", to: "<=", kind: ts.SyntaxKind.LessThanToken },
  { from: "<=", to: "<", kind: ts.SyntaxKind.LessThanEqualsToken },
  { from: ">", to: ">=", kind: ts.SyntaxKind.GreaterThanToken },
  { from: ">=", to: ">", kind: ts.SyntaxKind.GreaterThanEqualsToken },
];

const SWAP_BY_KIND = new Map<ts.SyntaxKind, OperatorSwap>(OPERATOR_SWAPS.map((swap) => [swap.kind, swap]));

function operatorLabel(from: string, to: string): string {
  return `${from} -> ${to}`;
}

/**
 * A `true`/`false` keyword is a value worth flipping unless it is a type
 * literal (`{ ok: true }` as a type), or the name of a member (`obj.true`,
 * `{ true: 1 }`). Mutating a name renames a property instead of flipping a
 * decision, which would be a false survivor.
 *
 * `true`/`false` 关键字只有在不是类型字面量（类型位置的 `{ ok: true }`）也不是成员名
 * （`obj.true`、`{ true: 1 }`）时才是值得翻转的值。改变量名只是重命名属性而不是翻转
 * 决策，那会制造一个假的存活者。
 */
function isFlippableBoolean(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isTypeNode(current)) return false;
  }
  const parent = node.parent;
  if (!parent) return true;
  const named = parent as unknown as { name?: ts.Node; propertyName?: ts.Node };
  return named.name !== node && named.propertyName !== node;
}

/**
 * Every candidate in one TypeScript file, in source order. The text is parsed
 * with the TypeScript scanner, so strings, template text, comments and regex
 * literals contain no candidates because they contain no tokens; a `${...}`
 * hole inside a template is an expression and does contain them.
 *
 * 一个 TypeScript 文件里的全部候选，按源码顺序。文本用 TypeScript 扫描器解析，
 * 因此字符串、模板文本、注释与正则字面量里没有候选——它们没有 token；模板里的
 * `${...}` 是表达式，里面有候选。
 */
export function candidatesInSource(file: string, text: string): Mutant[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lines = text.split("\n");
  const mutants: Mutant[] = [];
  const lineStarts = source.getLineStarts();
  const push = (start: number, end: number, from: string, to: string): void => {
    const line = source.getLineAndCharacterOfPosition(start).line + 1;
    mutants.push({
      id: `${file}:${line}:${start - (lineStarts[line - 1] ?? 0) + 1}:${from}->${to}`,
      file,
      line,
      column: start - (lineStarts[line - 1] ?? 0) + 1,
      start,
      end,
      from,
      to,
      operator: operatorLabel(from, to),
      code: (lines[line - 1] ?? "").trim(),
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)) {
      const swap = SWAP_BY_KIND.get(node.operatorToken.kind);
      if (swap) push(node.operatorToken.getStart(source), node.operatorToken.getEnd(), swap.from, swap.to);
    } else if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      if (isFlippableBoolean(node)) {
        const from = ts.tokenToString(node.kind) as string;
        push(node.getStart(source), node.getEnd(), from, from === "true" ? "false" : "true");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // The walk is parent-first, so an outer operator precedes its operands; sort
  // by offset so the pool is in strict source order and a sample is stable.
  // 遍历是父节点优先，外层算符会排在操作数前面；按偏移排序，让候选池严格按源码顺序，样本才稳定。
  mutants.sort((a, b) => a.start - b.start);
  return mutants;
}

/**
 * The candidate pool: every .ts file under `<root>/src` (never a .d.ts), in
 * path order, optionally narrowed to a directory or file prefix.
 *
 * 候选池：`<root>/src` 下的每个 .ts 文件（不含 .d.ts），按路径顺序，可选地限定到
 * 某个目录或文件前缀。
 */
export function collectCandidates(root: string, directory?: string): Mutant[] {
  const prefix = directory ? directory.split(sep).join(posix.sep).replace(/\/+$/, "") : null;
  const files: string[] = [];
  const walk = (directoryPath: string): void => {
    for (const name of readdirSync(directoryPath).sort()) {
      const path = join(directoryPath, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) files.push(path);
    }
  };
  walk(join(root, "src"));
  const mutants: Mutant[] = [];
  for (const path of files) {
    const file = relative(root, path).split(sep).join(posix.sep);
    if (prefix && !file.startsWith(prefix)) continue;
    const text = readFileSync(path, "utf8");
    for (const mutant of candidatesInSource(file, text)) mutants.push(mutant);
  }
  return mutants;
}

/**
 * Apply one generated mutant to the file text; the slice is verified so a
 * stale offset fails loudly instead of corrupting the scratch copy.
 *
 * 把一个生成的变异体应用到文件文本；会校验切片内容，过期的偏移会直接报错，而不是
 * 悄悄损坏临时副本。
 */
export function applyMutant(text: string, mutant: Pick<Mutant, "start" | "end" | "from" | "to">): string {
  if (text.slice(mutant.start, mutant.end) !== mutant.from) {
    throw new Error(`mutant offset mismatch: expected ${JSON.stringify(mutant.from)} at ${mutant.start}`);
  }
  return text.slice(0, mutant.start) + mutant.to + text.slice(mutant.end);
}

export interface DesignedMutant {
  id: string;
  file: string;
  line: number;
  original: string;
  mutated: string;
  outcome: string;
  killingTests: string[];
}

export interface DesignedApplication {
  ok: boolean;
  text?: string;
  line?: number;
  how: "line" | "relocated-exact" | "relocated-trimmed";
  reason?: string;
}

/**
 * Apply a hand-designed mutant (the known-answer set) whose line was recorded
 * against an older revision: try the declared line, then the only exact line,
 * then the only line equal after trimming. A relocation is reported so the
 * validation can say when the source moved.
 *
 * 应用一个按旧版本记录行号的手工设计变异体（已知答案集）：先试声明行，再试唯一
 * 的精确行，最后试唯一裁剪后相等的行。重定位会被报告，验证时就能说出源码何时移动过。
 */
export function applyDesignedMutant(text: string, mutant: Pick<DesignedMutant, "line" | "original" | "mutated">): DesignedApplication {
  if (mutant.original === mutant.mutated) return { ok: false, how: "line", reason: "no-op mutant" };
  const lines = text.split("\n");
  const replace = (index: number, replacement: string, how: DesignedApplication["how"]): DesignedApplication => {
    const copy = lines.slice();
    copy[index] = replacement;
    return { ok: true, text: copy.join("\n"), line: index + 1, how };
  };
  if (lines[mutant.line - 1] === mutant.original) return replace(mutant.line - 1, mutant.mutated, "line");
  const exact = lines.flatMap((line, index) => (line === mutant.original ? [index] : []));
  if (exact.length === 1) return replace(exact[0], mutant.mutated, "relocated-exact");
  const trimmed = lines.flatMap((line, index) => (line.trim() === mutant.original.trim() ? [index] : []));
  if (trimmed.length === 1) {
    const indent = lines[trimmed[0]].match(/^\s*/)?.[0] ?? "";
    return replace(trimmed[0], indent + mutant.mutated.trimStart(), "relocated-trimmed");
  }
  return { ok: false, how: "line", reason: `line mismatch (exact hits: ${exact.length}, trimmed hits: ${trimmed.length})` };
}

/**
 * Wilson score interval for a proportion — the interval the 2026-11-30
 * trade-off quotes, so the number there can be recomputed.
 *
 * 比例的 Wilson 得分区间——2026-11-30 取舍条目引用的就是它，那里的数字可以据此重算。
 */
export function wilsonInterval(killed: number, valid: number, z = 1.959964): { lower: number; upper: number } | null {
  if (valid <= 0) return null;
  const p = killed / valid;
  const z2 = z * z;
  const center = (p + z2 / (2 * valid)) / (1 + z2 / valid);
  const half = (z * Math.sqrt((p * (1 - p)) / valid + z2 / (4 * valid * valid))) / (1 + z2 / valid);
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
}

/**
 * A failing test is infrastructure, not a kill, when the failure is the
 * machine's: a port already taken (two scratch copies share the one fixed
 * port in the suite), a test timeout, a process that could not be spawned or
 * was killed, a disk or file-descriptor error. Everything else — an assertion
 * that does not hold, a TypeError the mutant caused — is a kill. The list is
 * deliberately narrow: "exceeded" alone used to be in it and would hide a
 * stack overflow the mutant caused.
 *
 * 当失败来自机器而不是代码时，它算基础设施故障而不是击杀：端口被占用（两个临时副本
 * 争用套件里唯一的固定端口）、测试超时、进程无法派生或被杀死、磁盘或文件描述符错误。
 * 其余一切——不成立的断言、变异体引发的 TypeError——都算击杀。这个列表刻意收窄：
 * 以前单独一个 "exceeded" 也在里面，那会把变异体造成的栈溢出藏起来。
 */
export const INFRASTRUCTURE_PATTERN = /EADDRINUSE|listen EADDR|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE|ENOSPC|EMFILE|ENFILE|test timed out|Promise resolution is still pending|timed out after|operation timed out|Timeout \d+|spawn \S+ (?:ENOENT|ETIMEDOUT|EACCES)|killed by signal|exit code null/i;

export function isInfrastructureFailure(errorText: string): boolean {
  return INFRASTRUCTURE_PATTERN.test(errorText);
}

export interface TestFailure {
  /** `test/x.test.ts:12:1`, relative to the run directory. 相对运行目录的 `test/x.test.ts:12:1`。 */
  at: string;
  file: string;
  title: string;
  errorText: string;
  infra: boolean;
}

export interface ParsedTestOutput {
  summary: { tests: number | null; pass: number | null; fail: number | null; durationMs: number | null };
  failing: TestFailure[];
}

function relativeTestPath(at: string, runDirectory?: string): string {
  let path = at;
  if (runDirectory && path.startsWith(runDirectory)) path = path.slice(runDirectory.length).replace(/^\/+/, "");
  if (path.startsWith("file://")) path = path.replace(/^file:\/\/[^/]+/, "");
  // An absolute path is reduced to its `test/...` tail; a relative one is already right.
  // 绝对路径裁成 `test/...` 尾巴；相对路径本来就是对的。
  if (path.startsWith("/")) path = path.slice(path.indexOf("/test/") + 1);
  return path;
}

/**
 * Parse the spec reporter's output: the `ℹ` summary counters and every entry
 * after `✖ failing tests:`. Each entry is `test at <file:line:col>`, its title
 * line and the indented error block that follows.
 *
 * 解析 spec 报告器的输出：`ℹ` 汇总计数，以及 `✖ failing tests:` 之后的每个条目。
 * 每个条目是 `test at <file:line:col>`、它的标题行和随后的缩进错误块。
 */
export function parseTestOutput(output: string, runDirectory?: string): ParsedTestOutput {
  const count = (pattern: RegExp): number | null => {
    const match = output.match(pattern);
    return match ? Number(match[1]) : null;
  };
  const summary = {
    tests: count(/ℹ tests (\d+)/),
    pass: count(/ℹ pass (\d+)/),
    fail: count(/ℹ fail (\d+)/),
    durationMs: count(/ℹ duration_ms ([\d.]+)/),
  };
  const failing: TestFailure[] = [];
  const index = output.indexOf("failing tests:");
  if (index < 0) return { summary, failing };
  let current: TestFailure | null = null;
  for (const line of output.slice(index).split("\n").slice(1)) {
    if (/^test at \S+:\d+:\d+/.test(line)) {
      const at = relativeTestPath(line.replace(/^test at /, ""), runDirectory);
      current = { at, file: at.replace(/:\d+:\d+$/, ""), title: "", errorText: "", infra: false };
      failing.push(current);
    } else if (current && /^✖ /.test(line)) {
      if (!current.title) current.title = line.replace(/^✖ /, "").replace(/ \([\d.]+ms\)$/, "");
    } else if (current && /^[ \t]/.test(line)) {
      if (current.errorText.length < 4000) current.errorText += `${line.trim()}\n`;
    }
  }
  for (const failure of failing) failure.infra = isInfrastructureFailure(failure.errorText);
  return { summary, failing };
}

export interface KillVerdict {
  killed: boolean;
  killingTests: string[];
  /** Each kill with its title and the first error lines, so a false kill can be read in the JSON report. 每次击杀的标题与头几行错误，假击杀可以在 JSON 报告里直接读出来。 */
  killDetails: { file: string; title: string; errorHead: string }[];
  infraFailures: number;
  /** The run reported failures that the parser could not name — a reporter change, not a survivor. 运行报告了失败但解析器叫不出名字——这是报告器变了，不是存活。 */
  unparsedFailures: boolean;
}

/**
 * Decide a mutant from one test run: only failures that are new against the
 * control run and not infrastructure count as kills.
 *
 * 用一次测试运行判定变异体：只有相对对照运行是新出现的、且不是基础设施故障的失败才算击杀。
 */
export function judgeTestRun(run: ParsedTestOutput, controlKeys: ReadonlySet<string>): KillVerdict {
  const fresh = run.failing.filter((failure) => !controlKeys.has(`${failure.at} :: ${failure.title}`));
  const kills = fresh.filter((failure) => !failure.infra);
  const reported = run.summary.fail ?? 0;
  const unparsed = reported > 0 && run.failing.length === 0;
  return {
    killed: kills.length > 0,
    killingTests: [...new Set(kills.map((failure) => failure.file))],
    killDetails: kills.map((failure) => ({
      file: failure.file,
      title: failure.title,
      errorHead: failure.errorText.split("\n").filter(Boolean).slice(0, 3).join(" | ").slice(0, 400),
    })),
    infraFailures: fresh.filter((failure) => failure.infra).length,
    unparsedFailures: unparsed,
  };
}

/**
 * Import graph over a map of repo-relative path -> source text. Specifiers
 * are read with regular expressions — static `from "..."`, bare `import "..."`,
 * dynamic `import("...")` and `require("...")` — because the graph must also
 * cover .mjs scripts that the TypeScript parser is not needed for. A test file
 * additionally depends on every module path it names in a string literal: the
 * source-text tests (ui-structure, desktop-only-surface) kill mutants in files
 * they read as text and never import, so an import-only graph would drop them.
 *
 * 基于"仓库相对路径 -> 源码文本"映射的导入图。说明符用正则读取——静态 `from "..."`、
 * 裸 `import "..."`、动态 `import("...")` 与 `require("...")`——因为导入图还必须覆盖
 * .mjs 脚本，而不必为此动用 TypeScript 解析器。测试文件还额外依赖它在字符串字面量里
 * 点名的每个模块路径：源码文本类测试（ui-structure、desktop-only-surface）会击杀它们
 * 只读文本、从不导入的文件里的变异体，只看导入的图会把它们漏掉。
 */
const SPECIFIER_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*(["'])([^"'\n]+)\1/g,
  /\bimport\s*(["'])([^"'\n]+)\1/g,
  /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g,
  /\brequire\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g,
];
const PATH_LITERAL_PATTERN = /(["'`])((?:\.{1,2}\/|src\/|scripts\/|benchmark\/|test\/)[^"'`\s]*\.(?:ts|mts|mjs|js))\1/g;

export type SourceMap = Map<string, string>;
export type ImportGraph = Map<string, Set<string>>;

/**
 * Every script the import graph may need, repo-relative: .ts, .mts, .mjs and
 * .js outside node_modules, .git and .claude. The import graph needs the
 * scripts and the tests as well as src/, because a test reaches a module
 * through `scripts/*.mjs` and `test/helpers/*` too.
 *
 * 导入图可能需要的全部脚本，仓库相对路径：node_modules、.git、.claude 之外的
 * .ts、.mts、.mjs 与 .js。导入图需要脚本和测试而不只是 src/，因为测试也会经由
 * `scripts/*.mjs` 与 `test/helpers/*` 到达模块。
 */
export function collectSourceMap(root: string): SourceMap {
  const sources: SourceMap = new Map();
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      if (name === "node_modules" || name === ".git" || name === ".claude" || name === ".clone-ai" || name === ".codex") continue;
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(?:ts|mts|mjs|js)$/.test(name) && !name.endsWith(".d.ts")) {
        sources.set(relative(root, path).split(sep).join(posix.sep), readFileSync(path, "utf8"));
      }
    }
  };
  walk(root);
  return sources;
}

export function extractSpecifiers(source: string, includePathLiterals = false): string[] {
  const specifiers = new Set<string>();
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[2]);
  }
  if (includePathLiterals) for (const match of source.matchAll(PATH_LITERAL_PATTERN)) specifiers.add(match[2]);
  return [...specifiers];
}

function resolveSpecifier(fromFile: string, specifier: string, sources: SourceMap): string | null {
  let base: string;
  if (specifier.startsWith(".")) base = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  else if (/^(?:src|scripts|benchmark|test)\//.test(specifier)) base = posix.normalize(specifier);
  else return null;
  const options = [base, `${base}.ts`, base.replace(/\.js$/, ".ts"), `${base}/index.ts`];
  return options.find((option) => sources.has(option)) ?? null;
}

export function buildImportGraph(sources: SourceMap): ImportGraph {
  const graph: ImportGraph = new Map();
  for (const [file, source] of sources) {
    for (const specifier of extractSpecifiers(source, isUnitTestFile(file))) {
      const target = resolveSpecifier(file, specifier, sources);
      if (!target || target === file) continue;
      if (!graph.has(target)) graph.set(target, new Set());
      graph.get(target)?.add(file);
    }
  }
  return graph;
}

/**
 * Matches the files `npm test` runs: `test/*.test.ts`,
 * `test/regression/*.test.ts` and `test/regression/*.test.js`.
 *
 * 匹配 `npm test` 实际运行的文件：`test/*.test.ts`、`test/regression/*.test.ts` 与
 * `test/regression/*.test.js`。
 */
export function isUnitTestFile(file: string): boolean {
  return /^test\/(?:[^/]+\/)?[^/]+\.test\.(?:ts|js)$/.test(file);
}

/**
 * Test selection: every unit-test file that reaches the mutated module through
 * the import graph (transitively, including dynamic imports and string-literal
 * path references from tests). The result is sorted so it is reproducible.
 *
 * 测试选择：所有通过导入图能到达被变异模块的单元测试文件（传递闭包，含动态导入与
 * 测试里的字符串路径引用）。结果排序，保证可复现。
 */
export function selectTests(target: string, graph: ImportGraph): string[] {
  const seen = new Set<string>([target]);
  const queue = [target];
  const selected = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const importer of graph.get(current) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      if (isUnitTestFile(importer)) selected.add(importer);
      queue.push(importer);
    }
  }
  return [...selected].sort();
}

export type MutantOutcome = "invalid" | "killed" | "survived" | "hang";

/** What one step (typecheck, gate) reports about itself: `status` is null when the runner killed it or it could not be spawned. 一个步骤（typecheck、gate）对自身的描述：被运行器杀掉或无法派生时 `status` 为 null。 */
export interface StepResult {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  error: string | null;
}

export type StepVerdict = "pass" | "fail" | "inconclusive";

/**
 * A step that did not run to completion — the runner's timeout killed it, it
 * died on a signal, or it could not be spawned — is inconclusive: neither a
 * failure that counts against the mutant nor a pass. Only a real exit status
 * decides. Before this rule a gate the runner killed reported `status: null`,
 * which `!== 0` read as a gate kill and inflated the score, and a typecheck
 * the runner killed was silently excluded as invalid.
 *
 * 没有跑完的步骤——运行器超时把它杀掉、它死于信号、或无法派生——是"不确定"：既不算
 * 变异体的失败，也不算通过。只有真实的退出状态才能下结论。在这条规则之前，被运行器
 * 杀掉的 gate 上报 `status: null`，`!== 0` 把它读成 gate 击杀、抬高了分数；被运行器
 * 杀掉的 typecheck 则被当作 invalid 悄悄排除。
 */
export function stepVerdict(step: StepResult): StepVerdict {
  if (step.timedOut || step.error !== null || step.signal !== null || step.status === null) return "inconclusive";
  return step.status === 0 ? "pass" : "fail";
}

/**
 * The mutant's outcome from its steps. The gate runs only after typecheck
 * passed (`gate` is null otherwise), and the tests run only after the gate;
 * a step that did not run counts as neither killed nor inconclusive. A test
 * kill stays a kill even when the gate was inconclusive — the tests did
 * finish and did fail.
 *
 * 由各步骤得出变异体的结果。gate 只在 typecheck 通过后运行（否则 `gate` 为 null），
 * 测试只在 gate 之后运行；没运行的步骤既不算击杀也不算不确定。即使 gate 不确定，测试
 * 击杀仍然是击杀——测试确实跑完了，也确实失败了。
 */
export function judgeSteps(
  typecheck: StepVerdict,
  gate: StepVerdict | null,
  tests: { killed: boolean; inconclusive: boolean },
): { outcome: MutantOutcome; killers: string[] } {
  if (typecheck === "inconclusive") return { outcome: "hang", killers: [] };
  if (typecheck === "fail") return { outcome: "invalid", killers: [] };
  const killers = [tests.killed ? "tests" : null, gate === "fail" ? "gate" : null].filter((killer): killer is string => killer !== null);
  const inconclusive = gate === "inconclusive" || tests.inconclusive;
  return { outcome: killers.length > 0 ? "killed" : inconclusive ? "hang" : "survived", killers };
}

export interface MutantRecord extends Mutant {
  outcome: MutantOutcome;
  /** `tests`, `gate` or both. `tests`、`gate` 或两者。 */
  killers: string[];
  killingTests: string[];
  killDetails: { file: string; title: string; errorHead: string }[];
  gateExit: number | null;
  infraFailures: number;
  /** Kills the first run reported and the rerun did not reproduce — a flaky test, dropped. 第一次运行报出、重跑没有复现的击杀——不稳定的测试，已丢弃。 */
  flakyFailures: number;
  /** Set when selection found no test for the module and the full suite ran instead. 当选择为该模块找不到测试、改跑全套时设置。 */
  selectionFallback: boolean;
  /** Number of test files the mutant ran. 该变异体实际运行的测试文件数。 */
  testsRun: number;
  seconds: number;
}

export interface GroupScore {
  name: string;
  valid: number;
  killed: number;
}

export interface Score {
  /** Candidates in the pool the sample was drawn from — the number the dry run prints, not the sample size. 抽样所用的候选池大小——即 dry run 打印的那个数，而不是样本量。 */
  poolSize: number;
  invalid: number;
  valid: number;
  killed: number;
  survivors: number;
  hangs: number;
  infraOnly: number;
  /** Valid mutants for which the rerun dropped at least one unstable kill. 至少一次不稳定击杀被重跑丢弃的有效变异体数。 */
  flaky: number;
  score: number | null;
  interval: { lower: number; upper: number } | null;
}

/**
 * The score counts only valid mutants (typecheck passed); a hang or an
 * infrastructure-only run is valid but not killed, and is counted separately
 * so the reader can see how much of the survivor count is noise. The pool
 * size is passed in: the sample is drawn from the pool, so the sample cannot
 * know how large the pool was, and printing `records.length` as the pool made
 * every run say `sample 6 of 6`.
 *
 * 得分只统计有效变异体（typecheck 通过）；挂起或只有基础设施故障的运行算有效但未击杀，
 * 并单独计数，读者因此能看出存活者里有多少是噪声。候选池大小由调用方传入：样本是从池里
 * 抽出来的，样本自己无从知道池有多大，而把 `records.length` 当作池会让每次运行都打印
 * `sample 6 of 6`。
 */
export function scoreRecords(records: readonly MutantRecord[], poolSize: number): Score {
  const validRecords = records.filter((record) => record.outcome !== "invalid");
  const killed = validRecords.filter((record) => record.outcome === "killed").length;
  return {
    poolSize,
    invalid: records.length - validRecords.length,
    valid: validRecords.length,
    killed,
    survivors: validRecords.filter((record) => record.outcome === "survived").length,
    hangs: validRecords.filter((record) => record.outcome === "hang").length,
    infraOnly: validRecords.filter((record) => record.outcome !== "killed" && record.infraFailures > 0).length,
    flaky: validRecords.filter((record) => record.flakyFailures > 0).length,
    score: validRecords.length > 0 ? killed / validRecords.length : null,
    interval: wilsonInterval(killed, validRecords.length),
  };
}

/**
 * Group by the first two path segments (`src/main-agent`, `src/core`); a file
 * directly under src/ (`src/companion-server.ts`) groups as `src/`.
 *
 * 按路径前两段分组（`src/main-agent`、`src/core`）；直接位于 src/ 下的文件
 * （`src/companion-server.ts`）归入 `src/`。
 */
export function directoryOf(file: string): string {
  const segments = file.split("/");
  return segments.length <= 2 ? `${segments[0]}/` : segments.slice(0, 2).join("/");
}

export function scoreByDirectory(records: readonly MutantRecord[]): GroupScore[] {
  return groupScore(records.filter((record) => record.outcome !== "invalid"), (record) => directoryOf(record.file));
}

export function scoreByOperator(records: readonly MutantRecord[]): GroupScore[] {
  return groupScore(records.filter((record) => record.outcome !== "invalid"), (record) => record.operator);
}

function groupScore(records: readonly MutantRecord[], nameOf: (record: MutantRecord) => string): GroupScore[] {
  const groups = new Map<string, GroupScore>();
  for (const record of records) {
    const name = nameOf(record);
    const group = groups.get(name) ?? { name, valid: 0, killed: 0 };
    group.valid += 1;
    if (record.outcome === "killed") group.killed += 1;
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function killingTestCounts(records: readonly MutantRecord[]): GroupScore[] {
  const counts = new Map<string, number>();
  for (const record of records) {
    if (record.outcome !== "killed") continue;
    for (const file of record.killingTests) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, killed]) => ({ name, valid: killed, killed }))
    .sort((a, b) => b.killed - a.killed || a.name.localeCompare(b.name));
}

export function percent(part: number, total: number): string {
  return total > 0 ? `${((100 * part) / total).toFixed(1)}%` : "n/a";
}

export function formatSeconds(seconds: number): string {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60);
  return minutes > 0 ? `${minutes}m${String(whole % 60).padStart(2, "0")}s` : `${whole}s`;
}

/** Result of replaying the known-answer set with import-based selection. 用导入选择重放已知答案集的结果。 */
export interface SelectionValidation {
  commit: string;
  total: number;
  killed: number;
  misses: { id: string; file: string; reason: string }[];
}

export interface MutationReport {
  commit: string;
  dirty: boolean;
  generatedAt: string;
  seed: number;
  sampleSize: number;
  directory: string | null;
  selection: "imports" | "full";
  jobs: number;
  nodeVersion: string;
  score: Score;
  byDirectory: GroupScore[];
  byOperator: GroupScore[];
  killingTests: GroupScore[];
  validation: SelectionValidation | null;
  mutants: MutantRecord[];
  durationSeconds: number;
}

const SURVIVORS_SHOWN = 60;

/**
 * The text report: header, score line, per-directory and per-operator tables,
 * the tests that kill the most, then every survivor with its code line. The
 * JSON report carries the full mutant list; the text keeps the reading short.
 *
 * 文本报告：头部、得分行、按目录与按算符的表格、击杀最多的测试文件，然后是每个
 * 存活者及其代码行。完整变异体列表在 JSON 报告里；文本保持简短可读。
 */
export function renderReport(report: MutationReport): string {
  const { score } = report;
  const lines: string[] = [];
  lines.push(`mutation score — commit ${report.commit} (${report.dirty ? "DIRTY tree: HEAD was exported, working-tree changes were not measured" : "clean tree"})`);
  lines.push(`seed ${report.seed} · sample ${report.sampleSize} of ${score.poolSize} candidates in src/${report.directory ? ` restricted to ${report.directory}` : ""} · test selection: ${report.selection} · jobs ${report.jobs} · ${formatSeconds(report.durationSeconds)} (node ${report.nodeVersion})`);
  lines.push(`invalid (typecheck failed, excluded): ${score.invalid} · valid: ${score.valid} · killed: ${score.killed} · survived: ${score.survivors} · hang or unparsed: ${score.hangs} · survivors with infra-only failures: ${score.infraOnly} · mutants with unstable kills dropped: ${score.flaky}`);
  const interval = score.interval ? `${(score.interval.lower * 100).toFixed(1)}% to ${(score.interval.upper * 100).toFixed(1)}%` : "n/a";
  lines.push(`score ${score.score === null ? "n/a" : `${(score.score * 100).toFixed(1)}%`} · Wilson 95% interval ${interval}`);
  if (report.validation) {
    lines.push(`test selection validation: ${report.validation.killed} of ${report.validation.total} known-answer kills reproduced with selected tests at commit ${report.validation.commit}${report.validation.misses.length > 0 ? ` — misses: ${report.validation.misses.map((miss) => miss.id).join(", ")}` : ""}`);
  } else {
    lines.push("test selection validation: not run in this invocation (npm run mutation -- --validate --sample 0)");
  }
  lines.push("");
  lines.push("by directory (killed / valid)");
  for (const group of report.byDirectory) lines.push(`  ${group.name.padEnd(28)} ${String(group.killed).padStart(4)} / ${String(group.valid).padEnd(4)} ${percent(group.killed, group.valid)}`);
  lines.push("");
  lines.push("by operator (killed / valid)");
  for (const group of report.byOperator) lines.push(`  ${group.name.padEnd(28)} ${String(group.killed).padStart(4)} / ${String(group.valid).padEnd(4)} ${percent(group.killed, group.valid)}`);
  lines.push("");
  lines.push("top killing test files");
  for (const group of report.killingTests.slice(0, 15)) lines.push(`  ${group.name.padEnd(60)} ${group.killed}`);
  if (report.killingTests.length === 0) lines.push("  (none)");
  const survivors = report.mutants.filter((mutant) => mutant.outcome === "survived");
  lines.push("");
  lines.push(`survivors (${survivors.length})`);
  survivors.slice(0, SURVIVORS_SHOWN).forEach((mutant) => lines.push(`  ${mutant.file}:${mutant.line}  ${mutant.operator}  ${mutant.code.slice(0, 120)}`));
  if (survivors.length > SURVIVORS_SHOWN) lines.push(`  … ${survivors.length - SURVIVORS_SHOWN} more in the JSON report`);
  if (survivors.length === 0) lines.push("  (none)");
  return `${lines.join("\n")}\n`;
}

/**
 * One JSON line for docs/engineering/mutation-scores.jsonl: enough to plot the
 * score over time and to see how each point was measured.
 *
 * 写入 docs/engineering/mutation-scores.jsonl 的一行 JSON：足以画出得分随时间的曲线，
 * 并看清每个点是怎么测出来的。
 */
export function historyLine(report: MutationReport): string {
  const { score } = report;
  return JSON.stringify({
    date: report.generatedAt,
    commit: report.commit,
    seed: report.seed,
    sample: report.sampleSize,
    valid: score.valid,
    killed: score.killed,
    score: score.score === null ? null : Number(score.score.toFixed(4)),
    lower: score.interval ? Number(score.interval.lower.toFixed(4)) : null,
    upper: score.interval ? Number(score.interval.upper.toFixed(4)) : null,
    selection: report.selection,
    selectionValidated: report.validation ? `${report.validation.killed}/${report.validation.total}` : null,
    jobs: report.jobs,
    durationSeconds: Math.round(report.durationSeconds),
  });
}
