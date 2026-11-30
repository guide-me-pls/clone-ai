/**
 * A test-suite lint that keeps the suite honest.
 *
 * The rules are read from the TypeScript AST, never from a regex over the
 * source text, so a string or a comment that merely looks like a violation is
 * invisible to them. Four things are refused:
 *
 *   1. `assert-cannot-fail` — an assertion that cannot fail: `assert.ok` on a
 *      literal, on `x !== undefined || x === undefined`, on `x.length >= 0`,
 *      an equality with two identical operands, or an equality of two literals.
 *   2. `test-without-assertion` — a `test()` body that holds no assertion,
 *      neither directly nor through a helper the file imports by relative path.
 *   3. `fixed-port` — a non-zero numeric literal used as a listening port:
 *      `listen(4318)`, an object literal `port: 4318`, or a positional
 *      argument for a same-file function's `port` parameter that listens on it.
 *   4. `env-without-restore` — `process.env` changed inside a test — assigned,
 *      deleted or `Object.assign`ed — without a restore in a `t.after` hook,
 *      in the test or in a helper it imports by relative path.
 *
 * An allow-list entry suppresses exactly one finding at its `file:line` and
 * must carry a reason; an entry whose `file:line` no longer matches fails the
 * lint, so the list cannot rot.
 *
 * 让测试集保持诚实的 lint。规则从 TypeScript AST 读取，而不是对源码文本做正则，因此仅仅
 * 看起来像违规的字符串或注释对它不可见。拒绝四类情况：
 *
 *   1. `assert-cannot-fail`——不可能失败的断言：对字面量、对 `x !== undefined || x === undefined`、
 *      对 `x.length >= 0` 的 `assert.ok`，两个操作数相同的相等断言，或两个字面量的相等断言。
 *   2. `test-without-assertion`——`test()` 体里没有任何断言，既没有直接断言，也没有经由该文件以相对
 *      路径导入的辅助函数的断言。
 *   3. `fixed-port`——非零数字字面量被当作监听端口：`listen(4318)`、对象字面量 `port: 4318`，或传给
 *      同文件函数 `port` 形参（且该函数监听它）的位置参数。
 *   4. `env-without-restore`——测试里改动了 `process.env`（赋值、删除或 `Object.assign`），却没有
 *      在 `t.after` 钩子里恢复——无论钩子注册在测试体内，还是注册在它以相对路径导入的辅助函数里。
 *
 * 白名单条目只压制其 `file:line` 处的一条发现，且必须带理由；`file:line` 不再匹配任何发现的条目
 * 会让 lint 失败，因此白名单不会腐化。
 */
import { readdir, readFile } from "node:fs/promises";
import { posix, relative } from "node:path";
import ts from "typescript";

export type TestLintRule =
  | "assert-cannot-fail"
  | "test-without-assertion"
  | "fixed-port"
  | "env-without-restore";

export interface TestLintFinding {
  file: string;
  line: number;
  rule: TestLintRule;
  reason: string;
}

/** One allow-list line: where it applies, which rule, and why. A rule outside the four names is reported, not ignored. 一条白名单：位置、规则与理由。四个规则名之外的规则会被报告，而不是被忽略。 */
export interface TestLintAllowEntry {
  file: string;
  line: number;
  rule: string;
  reason: string;
}

export interface TestLintSource {
  file: string;
  text: string;
}

export interface TestLintResult {
  /** Findings that no allow-list entry suppressed. 没有被白名单压制的发现。 */
  findings: TestLintFinding[];
  /** Allow-list entries whose file:line no longer matches a finding. 不再匹配任何发现的白名单条目。 */
  staleAllowEntries: Array<{ entry: TestLintAllowEntry; reason: string }>;
  /** Allow-list entries that are malformed, for example without a reason. 格式错误的白名单条目，例如缺少理由。 */
  invalidAllowEntries: Array<{ entry: TestLintAllowEntry; reason: string }>;
  fileCount: number;
}

export interface TestLintOptions {
  /** Base that relative paths are printed against; files outside it keep their absolute path. 相对路径的基准；之外的文件保留绝对路径。 */
  root?: string;
  allowList?: TestLintAllowEntry[];
}

const RULES: Record<TestLintRule, string> = {
  "assert-cannot-fail": "an assertion that cannot fail",
  "test-without-assertion": "a test body with no assertion",
  "fixed-port": "a fixed listening port",
  "env-without-restore": "process.env changed without a restore in t.after",
};

/** Every function `node:assert` exports that performs a check. `node:assert` 导出的每一个执行检查的函数。 */
const ASSERT_MEMBERS = new Set([
  "ok", "equal", "equals", "notEqual", "notDeepEqual", "strictEqual", "notStrictEqual",
  "deepEqual", "deepStrictEqual", "notDeepStrictEqual", "match", "doesNotMatch", "throws",
  "throwsAsync", "doesNotThrow", "rejects", "doesNotReject", "fail", "ifError",
  "partialDeepStrictEqual", "partialMatch",
]);

/** Assertions that compare their two operands for sameness. 比较两个操作数是否相同的断言。 */
const EQUALITY_MEMBERS = new Set(["equal", "equals", "strictEqual", "deepEqual", "deepStrictEqual", "partialDeepStrictEqual"]);

/** Hooks whose callback runs after the test. 回调在测试结束后运行的钩子。 */
const AFTER_HOOKS = new Set(["after", "afterEach", "onTestFinished"]);

/** Assignment operators that replace or default a value. 替换或补默认值的赋值运算符。 */
const ENV_ASSIGN = new Set<ts.SyntaxKind>([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);

const COMPLEMENT: Partial<Record<ts.SyntaxKind, ts.SyntaxKind>> = {
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: ts.SyntaxKind.EqualsEqualsEqualsToken,
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: ts.SyntaxKind.ExclamationEqualsEqualsToken,
  [ts.SyntaxKind.ExclamationEqualsToken]: ts.SyntaxKind.EqualsEqualsToken,
  [ts.SyntaxKind.EqualsEqualsToken]: ts.SyntaxKind.ExclamationEqualsToken,
  [ts.SyntaxKind.LessThanToken]: ts.SyntaxKind.GreaterThanEqualsToken,
  [ts.SyntaxKind.GreaterThanEqualsToken]: ts.SyntaxKind.LessThanToken,
  [ts.SyntaxKind.GreaterThanToken]: ts.SyntaxKind.LessThanEqualsToken,
  [ts.SyntaxKind.LessThanEqualsToken]: ts.SyntaxKind.GreaterThanToken,
};

interface ImportedFunction {
  /** Key of the file in the linted set. 文件在本次 lint 集合中的键。 */
  file: string;
  /** The exported name. 导出的名字。 */
  name: string;
}

interface FileContext {
  file: string;
  source: ts.SourceFile;
  /** Identifiers bound to an assert namespace: the default import, `strict as assert`, or `* as assert`. 绑定到 assert 命名空间的标识符。 */
  assertNamespaces: Set<string>;
  /** Identifiers bound to a named assert import such as `deepStrictEqual`. 绑定到具名 assert 导入的标识符。 */
  assertNamed: Set<string>;
  /** Identifiers that call a test: `test`, or an alias of it. 调用测试的标识符：`test` 或其别名。 */
  testNames: Set<string>;
  /** Top-level functions of the file, by name, for the call graph. 文件内的顶层函数，按名字索引，用于调用图。 */
  functions: Map<string, ts.Node>;
  /** Functions imported by relative path, by local name. 以相对路径导入的函数，按本地名字索引。 */
  importedFunctions: Map<string, ImportedFunction>;
  /** `const X = 4318` at the top level, by name. 顶层的 `const X = 4318`，按名字索引。 */
  numericConstants: Map<string, string>;
}

/** Every file of one lint run, so a helper imported by relative path can be followed. 一次 lint 的全部文件，以便跟随以相对路径导入的辅助函数。 */
interface LintSet {
  sources: Map<string, ts.SourceFile>;
  contexts: Map<string, FileContext>;
}

interface EnvChange {
  name: string;
  node: ts.Node;
}

/** Lint in-memory sources; the unit tests feed snippets here. 对内存中的源码做 lint；单元测试把代码片段喂到这里。 */
export function lintTestSources(sources: TestLintSource[], options: TestLintOptions = {}): TestLintResult {
  const set: LintSet = { sources: new Map(), contexts: new Map() };
  for (const item of sources) {
    set.sources.set(fileKey(item.file), ts.createSourceFile(item.file, item.text, ts.ScriptTarget.Latest, true, item.file.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS));
  }
  const findings: TestLintFinding[] = [];
  for (const item of sources) {
    findings.push(...lintSource(item.file, set, options));
  }
  return applyAllowList(findings, options.allowList ?? [], sources.length);
}

/** Lint directory trees recursively; only `.ts` and `.js` files are read. 递归 lint 目录树；只读取 `.ts` 与 `.js` 文件。 */
export async function lintTestTree(roots: string[], options: TestLintOptions = {}): Promise<TestLintResult> {
  const root = options.root ?? process.cwd();
  const sources: TestLintSource[] = [];
  for (const directory of roots) {
    for (const path of await sourceFiles(directory)) {
      sources.push({ file: path, text: await readFile(path, "utf8") });
    }
  }
  return lintTestSources(sources, options);
}

/** Read the allow-list; a missing file is an error, because a silently empty list hides nothing. 读取白名单；文件缺失即报错，因为悄悄当成空列表会掩盖一切。 */
export async function readTestLintAllowList(path: string): Promise<{ entries: TestLintAllowEntry[]; error?: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return { entries: [], error: `cannot read the allow-list ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const entries: unknown = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { entries?: unknown }).entries)
      ? (parsed as { entries: unknown[] }).entries
      : parsed;
    if (!Array.isArray(entries)) return { entries: [], error: `the allow-list ${path} must hold an array, or an object with an "entries" array` };
    return { entries: entries.map(normalizeAllowEntry) };
  } catch (error) {
    return { entries: [], error: `the allow-list ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function normalizeAllowEntry(entry: unknown): TestLintAllowEntry {
  const record = typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : {};
  return {
    file: typeof record.file === "string" ? record.file : "",
    line: typeof record.line === "number" ? record.line : Number.NaN,
    rule: typeof record.rule === "string" ? record.rule : "",
    reason: typeof record.reason === "string" ? record.reason : "",
  };
}

/** Match findings against the allow-list: one entry suppresses exactly one finding. 用白名单匹配发现：一条条目只压制一条发现。 */
function applyAllowList(findings: TestLintFinding[], allowList: TestLintAllowEntry[], fileCount: number): TestLintResult {
  const remaining = [...findings];
  const staleAllowEntries: TestLintResult["staleAllowEntries"] = [];
  const invalidAllowEntries: TestLintResult["invalidAllowEntries"] = [];
  for (const entry of allowList) {
    const problem = entry.reason.trim() === "" ? "has no reason"
      : entry.file === "" || Number.isNaN(entry.line) ? "has no file or line"
      : !(entry.rule in RULES) ? `names an unknown rule "${entry.rule}"`
      : undefined;
    if (problem !== undefined) {
      invalidAllowEntries.push({ entry, reason: `${describe(entry)} ${problem}` });
      continue;
    }
    const index = remaining.findIndex((finding) => finding.file === entry.file && finding.line === entry.line && finding.rule === entry.rule);
    if (index < 0) {
      staleAllowEntries.push({ entry, reason: `${describe(entry)} no longer matches a finding; remove the entry or fix the line` });
      continue;
    }
    remaining.splice(index, 1);
  }
  return { findings: remaining, staleAllowEntries, invalidAllowEntries, fileCount };
}

function describe(entry: TestLintAllowEntry): string {
  return `${entry.file === "" ? "?" : entry.file}:${Number.isNaN(entry.line) ? "?" : entry.line} (${entry.rule === "" ? "?" : entry.rule})`;
}

/** Print `file:line  rule  reason` lines plus a summary. 打印 `file:line  rule  reason` 与摘要。 */
export function formatTestLintReport(result: TestLintResult): string {
  const lines: string[] = [];
  for (const finding of [...result.findings].sort(byPosition)) {
    lines.push(`${finding.file}:${finding.line}  ${finding.rule}  ${finding.reason}`);
  }
  for (const item of result.staleAllowEntries) lines.push(`allow-list  ${item.reason}`);
  for (const item of result.invalidAllowEntries) lines.push(`allow-list  ${item.reason}`);
  if (lines.length === 0) return `test lint: ${result.fileCount} file${result.fileCount === 1 ? "" : "s"} clean`;
  const stale = result.staleAllowEntries.length + result.invalidAllowEntries.length;
  return `${lines.join("\n")}\ntest lint: ${result.findings.length} finding${result.findings.length === 1 ? "" : "s"}, ${stale} allow-list problem${stale === 1 ? "" : "s"} in ${result.fileCount} file${result.fileCount === 1 ? "" : "s"}`;
}

function byPosition(a: TestLintFinding, b: TestLintFinding): number {
  return a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1;
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|js)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  }));
  return nested.flat().sort();
}

/** The key a file is known by in the set: normalized, so `./a/../b.ts` and `b.ts` meet. 文件在集合中的键：经过规范化，使 `./a/../b.ts` 与 `b.ts` 相同。 */
function fileKey(file: string): string {
  return posix.normalize(file);
}

function lintSource(file: string, set: LintSet, options: TestLintOptions): TestLintFinding[] {
  const context = contextOf(file, set);
  const findings: TestLintFinding[] = [];
  for (const node of walk(context.source)) {
    if (ts.isPropertyAssignment(node)) {
      findings.push(...fixedPortProperty(node, context));
      continue;
    }
    if (!ts.isCallExpression(node)) continue;
    findings.push(...assertCannotFail(node, context));
    findings.push(...fixedPort(node, context, set));
    if (isTestCall(node, context)) findings.push(...testWithoutAssertion(node, context, set), ...envWithoutRestore(node, context, set));
  }
  return findings.map((finding) => ({ ...finding, file: displayPath(file, options) }));
}

/** A file outside the root (a scratch tree) keeps its absolute path so the line is still findable. 根目录之外的文件（例如临时目录）保留绝对路径，这样仍然能定位到那一行。 */
function displayPath(file: string, options: TestLintOptions): string {
  if (options.root === undefined) return file;
  const rel = relative(options.root, file);
  return rel.startsWith("..") ? file : rel;
}

function contextOf(file: string, set: LintSet): FileContext {
  const key = fileKey(file);
  const cached = set.contexts.get(key);
  if (cached !== undefined) return cached;
  const source = set.sources.get(key);
  if (source === undefined) throw new Error(`test lint: ${file} is not part of the linted set`);
  const context = buildContext(file, source, set);
  set.contexts.set(key, context);
  return context;
}

function buildContext(file: string, source: ts.SourceFile, set: LintSet): FileContext {
  const context: FileContext = {
    file, source, assertNamespaces: new Set(), assertNamed: new Set(), testNames: new Set(),
    functions: new Map(), importedFunctions: new Map(), numericConstants: new Map(),
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      recordImport(context, statement.moduleSpecifier.text, statement.importClause);
      if (statement.moduleSpecifier.text.startsWith(".")) recordRelativeImport(context, file, statement.moduleSpecifier.text, statement.importClause);
      continue;
    }
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      context.functions.set(statement.name.text, statement);
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        const initializer = declaration.initializer;
        if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) context.functions.set(declaration.name.text, initializer);
        if (ts.isNumericLiteral(initializer)) context.numericConstants.set(declaration.name.text, initializer.text);
      }
    }
  }
  return context;
}

function recordImport(context: FileContext, from: string, clause: ts.ImportClause | undefined): void {
  if (clause === undefined) return;
  if (from === "node:assert" || from === "node:assert/strict") {
    if (clause.name !== undefined) context.assertNamespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings === undefined) return;
    if (ts.isNamespaceImport(bindings)) context.assertNamespaces.add(bindings.name.text);
    else for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      // `import { strict as assert }` binds the whole strict namespace under one name.
      // `import { strict as assert }` 把整个 strict 命名空间绑定到一个名字下。
      if (element.name !== undefined && imported === "strict") context.assertNamespaces.add(element.name.text);
      if (element.name !== undefined && ASSERT_MEMBERS.has(imported)) context.assertNamed.add(element.name.text);
    }
    return;
  }
  if (from === "node:test") {
    if (clause.name !== undefined) context.testNames.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = element.propertyName?.text ?? element.name.text;
        if (element.name !== undefined && (imported === "test" || imported === "it")) context.testNames.add(element.name.text);
      }
    }
  }
}

function recordRelativeImport(context: FileContext, file: string, specifier: string, clause: ts.ImportClause | undefined): void {
  const bindings = clause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) return;
  const target = fileKey(posix.join(posix.dirname(fileKey(file)), specifier));
  for (const element of bindings.elements) {
    if (element.name !== undefined) context.importedFunctions.set(element.name.text, { file: target, name: element.propertyName?.text ?? element.name.text });
  }
}

/** The function a call expression names: in this file, or imported by relative path from a file in the set. 调用表达式所指的函数：在本文件中，或以相对路径从集合内文件导入。 */
function calledFunction(call: ts.CallExpression, context: FileContext, set: LintSet): ts.Node | undefined {
  const callee = call.expression;
  if (!ts.isIdentifier(callee)) return undefined;
  const local = context.functions.get(callee.text);
  if (local !== undefined) return local;
  // A helper file is followed only when it is part of the linted set; nothing is read from disk here.
  // 只有辅助文件属于本次 lint 集合时才会被跟随；这里不从磁盘读取任何内容。
  const imported = context.importedFunctions.get(callee.text);
  if (imported === undefined || !set.sources.has(imported.file)) return undefined;
  return contextOf(imported.file, set).functions.get(imported.name);
}

/** The assert member a call invokes, for example `ok`, or undefined when the call is not an assertion. 调用所执行的 assert 成员，例如 `ok`；不是断言时返回 undefined。 */
function assertMember(call: ts.CallExpression, context: FileContext): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return context.assertNamed.has(callee.text) ? callee.text : undefined;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && context.assertNamespaces.has(callee.expression.text)) {
    return ASSERT_MEMBERS.has(callee.name.text) ? callee.name.text : undefined;
  }
  return undefined;
}

/** Rule 1. 规则 1。 */
function assertCannotFail(call: ts.CallExpression, context: FileContext): TestLintFinding[] {
  const member = assertMember(call, context);
  if (member === undefined) return [];
  const [first, second] = call.arguments;
  const report = (reason: string): TestLintFinding[] => [{ file: context.file, line: lineOf(call, context), rule: "assert-cannot-fail", reason }];
  if (member === "ok" && first !== undefined) {
    if (isLiteral(first)) return report(`assert.ok(${first.getText(context.source)}) is a literal, so it can never fail`);
    if (isComplementaryDisjunction(first)) return report(`assert.ok(${first.getText(context.source)}) is always true: the two sides cover every case`);
    if (isNonNegativeLength(first)) return report(`assert.ok(${first.getText(context.source)}) is always true: a length is never negative`);
    return [];
  }
  if (EQUALITY_MEMBERS.has(member) && first !== undefined && second !== undefined) {
    if (first.getText(context.source) === second.getText(context.source)) {
      return report(`assert.${member} compares ${first.getText(context.source)} with itself`);
    }
    if (isLiteral(first) && isLiteral(second)) {
      return report(`assert.${member} compares two literals (${first.getText(context.source)}, ${second.getText(context.source)}), so the result is fixed before the test runs`);
    }
  }
  return [];
}

function isLiteral(node: ts.Node): boolean {
  const isBoolean = node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword;
  return isBoolean || ts.isNumericLiteral(node) || ts.isStringLiteralLike(node)
    || ts.isBigIntLiteral(node) || node.kind === ts.SyntaxKind.NullKeyword
    || (ts.isPrefixUnaryExpression(node) && isLiteral(node.operand));
}

/** `x !== undefined || x === undefined`, or any comparison whose two sides are complementary over the same operands. 两个比较的互补析取。 */
function isComplementaryDisjunction(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.BarBarToken) return false;
  const { left, right } = node;
  if (!ts.isBinaryExpression(left) || !ts.isBinaryExpression(right)) return false;
  if (COMPLEMENT[left.operatorToken.kind] !== right.operatorToken.kind) return false;
  return sameOperands(left, right);
}

function sameOperands(a: ts.BinaryExpression, b: ts.BinaryExpression): boolean {
  return (a.left.getText() === b.left.getText() && a.right.getText() === b.right.getText())
    || (a.left.getText() === b.right.getText() && a.right.getText() === b.left.getText());
}

/** `x.length >= 0`, `0 <= x.length`, `x.size > -1`: true for every value a length can take. 对长度可能取到的每个值都为真。 */
function isNonNegativeLength(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  const { left, right } = node;
  const isLength = (candidate: ts.Node): boolean => ts.isPropertyAccessExpression(candidate) && (candidate.name.text === "length" || candidate.name.text === "size");
  const isZero = (candidate: ts.Node): boolean => ts.isNumericLiteral(candidate) && candidate.text === "0";
  const isMinusOne = (candidate: ts.Node): boolean => ts.isPrefixUnaryExpression(candidate)
    && candidate.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(candidate.operand) && candidate.operand.text === "1";
  if (node.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken) return isLength(left) && isZero(right);
  if (node.operatorToken.kind === ts.SyntaxKind.LessThanEqualsToken) return isZero(left) && isLength(right);
  if (node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken) return isLength(left) && isMinusOne(right);
  if (node.operatorToken.kind === ts.SyntaxKind.LessThanToken) return isMinusOne(left) && isLength(right);
  return false;
}

/** Rule 3, call forms: `listen(N)` and a positional argument for a `port` parameter. 规则 3 的调用形式：`listen(N)` 与传给 `port` 形参的位置参数。 */
function fixedPort(call: ts.CallExpression, context: FileContext, set: LintSet): TestLintFinding[] {
  const callee = call.expression;
  const findings: TestLintFinding[] = [];
  call.arguments.forEach((argument, index) => {
    const literal = portLiteral(argument, context);
    if (literal === undefined) return;
    if (index === 0 && ts.isPropertyAccessExpression(callee) && callee.name.text === "listen") {
      findings.push(fixedPortFinding(context, call, `listen(${literal}) binds a fixed port; listen(0) and read the assigned port instead`));
      return;
    }
    if (!ts.isIdentifier(callee)) return;
    const calleeNode = calledFunction(call, context, set);
    const parameter = isFunctionNode(calleeNode) ? calleeNode.parameters[index] : undefined;
    if (parameter !== undefined && ts.isIdentifier(parameter.name) && parameter.name.text === "port" && bindsPort(calleeNode, "port")) {
      findings.push(fixedPortFinding(context, call, `${callee.text}(${literal}) passes a fixed port to a function that listens on it; pass 0 and read the assigned port instead`));
    }
  });
  return findings;
}

function isFunctionNode(node: ts.Node | undefined): node is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression {
  return node !== undefined && (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/**
 * Does the function listen on its `port` parameter, directly or through a `port:` option?
 * A function that only dials the port (an SMTP target expected to refuse) is not a listener.
 * 函数是否直接或通过 `port:` 选项监听其 `port` 形参？只是拨号到该端口的函数（预期拒绝连接的 SMTP 目标）不是监听者。
 */
function bindsPort(calleeNode: ts.Node | undefined, parameter: string): boolean {
  if (calleeNode === undefined) return false;
  for (const node of walk(calleeNode)) {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "listen") continue;
    const first = node.arguments[0];
    if (first !== undefined && ts.isIdentifier(first) && first.text === parameter) return true;
    if (first !== undefined && ts.isObjectLiteralExpression(first)
      && first.properties.some((property) => ts.isPropertyAssignment(property) && propertyNameText(property.name) === "port" && ts.isIdentifier(property.initializer) && property.initializer.text === parameter)) {
      return true;
    }
  }
  return false;
}

/** Rule 3, the fixture form: an object literal `port: 4318`. 规则 3 的夹具形式：对象字面量 `port: 4318`。 */
function fixedPortProperty(property: ts.PropertyAssignment, context: FileContext): TestLintFinding[] {
  if (propertyNameText(property.name) !== "port") return [];
  const literal = portLiteral(property.initializer, context);
  if (literal === undefined) return [];
  return [fixedPortFinding(context, property, `port: ${literal} is a fixed port in a fixture; use 0 and read the port the service reports`)];
}

function fixedPortFinding(context: FileContext, node: ts.Node, reason: string): TestLintFinding {
  return { file: context.file, line: lineOf(node, context), rule: "fixed-port", reason };
}

/** `port`, `"port"` and `'port'` all read as the one property name. `port`、`"port"` 与 `'port'` 都读作同一个属性名。 */
function propertyNameText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

/** The text of a non-zero numeric literal, following a same-file `const`, or undefined. 非零数字字面量的文本（可跟随同文件 `const`），否则为 undefined。 */
function portLiteral(node: ts.Node, context: FileContext): string | undefined {
  if (ts.isNumericLiteral(node)) return node.text === "0" ? undefined : node.text;
  if (ts.isIdentifier(node)) return context.numericConstants.get(node.text);
  return undefined;
}

/** Is this call a `test(...)` or `it(...)` with a body? 这个调用是否是带函数体的 `test(...)` 或 `it(...)`？ */
function isTestCall(call: ts.CallExpression, context: FileContext): boolean {
  const callee = call.expression;
  const direct = ts.isIdentifier(callee) && context.testNames.has(callee.text);
  const modified = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && context.testNames.has(callee.expression.text)
    && ["skip", "only", "todo"].includes(callee.name.text);
  return (direct || modified) && testBody(call) !== undefined;
}

/** The function argument of a test call: the last function among its arguments. 测试调用的函数参数：参数中最后一个函数。 */
function testBody(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = call.arguments.length - 1; index >= 0; index -= 1) {
    const argument = call.arguments[index];
    if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) return argument;
  }
  return undefined;
}

/** Rule 2. 规则 2。 */
function testWithoutAssertion(call: ts.CallExpression, context: FileContext, set: LintSet): TestLintFinding[] {
  const body = testBody(call);
  if (body === undefined) return [];
  const asserted = [...walk(body)].some((node) => ts.isCallExpression(node) && assertMember(node, context) !== undefined)
    || [...reachableFunctions(body, context, set)].some((fn) => {
      const owner = contextOfFunction(fn, context, set);
      return [...walk(fn)].some((node) => ts.isCallExpression(node) && assertMember(node, owner) !== undefined);
    });
  if (asserted) return [];
  const title = call.arguments[0];
  const name = title !== undefined && ts.isStringLiteralLike(title) ? ` "${title.text}"` : "";
  return [{ file: context.file, line: lineOf(call, context), rule: "test-without-assertion", reason: `test()${name} holds no assertion; it passes whatever the code does` }];
}

/** Rule 4. 规则 4。 */
function envWithoutRestore(call: ts.CallExpression, context: FileContext, set: LintSet): TestLintFinding[] {
  const body = testBody(call);
  if (body === undefined) return [];
  const changes: EnvChange[] = [];
  const restores: EnvChange[] = [];
  const visited = new Set<ts.Node>([body]);
  collectEnvChanges(body, context, set, false, changes, restores, visited);
  const findings: TestLintFinding[] = [];
  for (const change of changes) {
    if (restores.some((restore) => restore.name === "*" || change.name === "*" || restore.name === change.name)) continue;
    findings.push({
      file: context.file, line: lineOf(change.node, context), rule: "env-without-restore",
      reason: `process.env${change.name === "*" ? "[...]" : `.${change.name}`} is changed inside a test with no restore in t.after; pinEnv(t, {...}) snapshots and restores`,
    });
  }
  return findings;
}

/**
 * Walk a test body: changes outside an after-hook are leaks unless restored; changes inside an
 * after-hook are restores. A function the body calls, here or through a relative import, is
 * walked the same way, so `pinEnv` both changes and restores in the helper's own hook.
 * 遍历测试体：after 钩子之外的改动若未被恢复即为泄漏；after 钩子之内的改动是恢复。测试体调用的函数——
 * 无论在本文件还是通过相对导入——按同样方式遍历，因此 `pinEnv` 的改动与恢复都落在它自己的钩子里。
 */
function collectEnvChanges(node: ts.Node, context: FileContext, set: LintSet, inAfterHook: boolean, changes: EnvChange[], restores: EnvChange[], visited: Set<ts.Node>): void {
  const change = envChange(node);
  if (change !== undefined) (inAfterHook ? restores : changes).push(change);
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee) && AFTER_HOOKS.has(callee.name.text)) {
      for (const argument of node.arguments) {
        if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument)) collectEnvChanges(argument, context, set, true, changes, restores, visited);
      }
      return;
    }
    if (ts.isIdentifier(callee)) {
      const fn = calledFunction(node, context, set);
      if (fn !== undefined && !visited.has(fn)) {
        visited.add(fn);
        collectEnvChanges(fn, contextOfFunction(fn, context, set), set, false, changes, restores, visited);
      }
    }
  }
  ts.forEachChild(node, (child) => {
    collectEnvChanges(child, context, set, inAfterHook, changes, restores, visited);
  });
}

/** An assignment to, a delete of, or an `Object.assign` onto `process.env`. 对 `process.env` 的赋值、删除或 `Object.assign`。 */
function envChange(node: ts.Node): EnvChange | undefined {
  if (ts.isBinaryExpression(node) && ENV_ASSIGN.has(node.operatorToken.kind)) return envTarget(node.left, node);
  if (ts.isDeleteExpression(node)) return envTarget(node.expression, node);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "assign"
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Object" && node.arguments[0] !== undefined && isProcessEnv(node.arguments[0])) {
    return { name: "*", node };
  }
  return undefined;
}

function envTarget(target: ts.Node, node: ts.Node): EnvChange | undefined {
  if (ts.isPropertyAccessExpression(target) && isProcessEnv(target.expression)) return { name: target.name.text, node };
  if (ts.isElementAccessExpression(target) && isProcessEnv(target.expression)) {
    const index = target.argumentExpression;
    return { name: index !== undefined && ts.isStringLiteralLike(index) ? index.text : "*", node };
  }
  return undefined;
}

function isProcessEnv(node: ts.Node): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression) && node.expression.text === "process";
}

/** The file context a reached function node belongs to: the walked file, or the file it was imported from. 所到达的函数节点所属的文件上下文：正在遍历的文件，或它被导入的文件。 */
function contextOfFunction(fn: ts.Node, context: FileContext, set: LintSet): FileContext {
  const source = fn.getSourceFile();
  if (source === context.source) return context;
  for (const [key, candidate] of set.sources) {
    if (candidate === source) return contextOf(key, set);
  }
  return context;
}

/** Functions a body calls, by identifier, following the call graph within the set. 测试体通过标识符调用的函数，沿集合内的调用图追踪。 */
function reachableFunctions(body: ts.Node, context: FileContext, set: LintSet): Set<ts.Node> {
  const reached = new Set<ts.Node>();
  const queue = [body];
  const visited = new Set<ts.Node>([body]);
  while (queue.length > 0) {
    const node = queue.pop() as ts.Node;
    for (const child of walk(node)) {
      if (!ts.isCallExpression(child) || !ts.isIdentifier(child.expression)) continue;
      const fn = calledFunction(child, context, set);
      if (fn === undefined || visited.has(fn)) continue;
      visited.add(fn);
      reached.add(fn);
      queue.push(fn);
    }
  }
  return reached;
}

function* walk(node: ts.Node): Generator<ts.Node> {
  yield node;
  // The children are collected first: a generator cannot be driven from inside forEachChild's callback.
  // 先收集子节点：生成器无法在 forEachChild 的回调内部被驱动。
  const children: ts.Node[] = [];
  ts.forEachChild(node, (child) => {
    children.push(child);
    return false;
  });
  for (const child of children) yield* walk(child);
}

function lineOf(node: ts.Node, context: FileContext): number {
  return context.source.getLineAndCharacterOfPosition(node.getStart(context.source)).line + 1;
}
