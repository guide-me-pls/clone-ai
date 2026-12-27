#!/usr/bin/env node
/**
 * Failure → regression intake — a deterministic maintenance script, not a product CLI.
 *
 * Usage:
 *   node scripts/eval-failure-intake.mjs record <failure-id|trace.json> --signature <text> --source <text> [--regression <ref>] [--created-at <iso>] [--root <dir>] [--file <path>]
 *   node scripts/eval-failure-intake.mjs --check [--root <dir>] [--file <path>] [--json]
 *   node scripts/eval-failure-intake.mjs --list [--root <dir>] [--file <path>] [--json]
 *   node scripts/eval-failure-intake.mjs --help
 *
 * Every failed eval or run that earns a regression asset gets one entry in
 * `benchmark/failure-regressions.json`: the failure id, its signature, where
 * it came from, the regression asset that now pins it, and whether the link is
 * already in place. `--check` verifies every linked entry still resolves to an
 * existing test file, gate cassette or gate case; a broken link exits 1.
 *
 * 失败 → 回归资产登记——确定性的维护脚本，不是产品 CLI。
 *
 * 每个已经补上回归资产的失败评测或运行，都在 `benchmark/failure-regressions.json`
 * 里占一条记录：失败 ID、失败特征、来源、如今固定它的回归资产，以及链接是否已经就位。
 * `--check` 校验每条 linked 记录仍能解析到存在的测试文件、门禁磁带或门禁用例；
 * 断链时退出码为 1。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY_RELATIVE_PATH = "benchmark/failure-regressions.json";
const SCHEMA_VERSION = 1;
const STATUSES = ["linked", "open"];
const ENTRY_FIELDS = ["failureId", "signature", "source", "regression", "status", "createdAt"];
const GATE_SUITES = ["verdict", "policy", "memory", "routing"];
const TEST_FILE_PATTERN = /\.test\.(?:ts|js|mjs)$/;

const HELP = `Usage: node scripts/eval-failure-intake.mjs <command> [options]

Commands:
  record <failure-id|trace.json>   Record or update one failure → regression link
      --signature <text>           Failure signature (required for a new id)
      --source <text>              Provenance, e.g. journal run or eval name (required for a new id)
      --regression <ref>           Existing regression asset; omit for status "open"
      --status linked|open         Explicit status; "linked" requires --regression
      --created-at <iso>           Failure timestamp (default: trace time or now)
  --check                          Verify every linked entry resolves; exit 1 on a broken link
  --list                           Print the recorded failure → regression links
  --json                           Print --check or --list output as JSON
  --root <dir>                     Repository root (default: ${SCRIPT_ROOT})
  --file <path>                    Registry path (default: <root>/${REGISTRY_RELATIVE_PATH})
  --help, -h                       Show this help

Regression references:
  test/<name>.test.ts|js|mjs      existing test file under test/
  benchmark/gate/cassettes/<id>.json   existing gate cassette
  gate:<suite>:<case-id>           gate case in verdict|policy|memory|routing
  gate:<case-id> or <case-id>      gate case id searched across the four suites

Exit codes: 0 success, 1 broken link or invalid registry, 2 usage error.
`;

class IntakeError extends Error {
  /** A usage error exits 2; every other intake error exits 1. 用法错误退出 2，其余登记错误退出 1。 */
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** True for a JSON object that is not an array or null. 判断是否为非数组、非 null 的 JSON 对象。 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the registry JSON shape; returns every problem instead of stopping at the first. 校验登记表 JSON 结构；返回全部问题而不是遇到第一个就停。 */
export function validateRegistry(data) {
  const errors = [];
  if (!isPlainObject(data)) {
    return { ok: false, errors: ["registry must be a JSON object"] };
  }
  for (const key of Object.keys(data)) {
    if (key !== "schemaVersion" && key !== "failures") errors.push(`unknown top-level field "${key}"`);
  }
  if (data.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION} (got ${JSON.stringify(data.schemaVersion)})`);
  }
  if (!Array.isArray(data.failures)) {
    errors.push('"failures" must be an array');
    return { ok: false, errors };
  }
  const seen = new Set();
  data.failures.forEach((entry, index) => {
    const where = `failures[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${where} must be an object`);
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!ENTRY_FIELDS.includes(key)) errors.push(`${where}: unknown field "${key}"`);
    }
    const id = entry.failureId;
    if (typeof id !== "string" || id.trim().length === 0) {
      errors.push(`${where}: failureId must be a non-empty string`);
    } else if (seen.has(id)) {
      errors.push(`${where}: duplicate failureId "${id}"`);
    } else {
      seen.add(id);
    }
    if (typeof entry.signature !== "string" || entry.signature.trim().length === 0) {
      errors.push(`${where}: signature must be a non-empty string`);
    }
    if (typeof entry.source !== "string" || entry.source.trim().length === 0) {
      errors.push(`${where}: source must be a non-empty string`);
    }
    if (!STATUSES.includes(entry.status)) {
      errors.push(`${where}: status must be "linked" or "open" (got ${JSON.stringify(entry.status)})`);
    } else if (entry.status === "linked") {
      if (typeof entry.regression !== "string" || entry.regression.trim().length === 0) {
        errors.push(`${where}: a linked failure needs a non-empty regression reference`);
      }
    } else if (entry.regression !== null) {
      errors.push(`${where}: an open failure must set regression to null`);
    }
    if (typeof entry.createdAt !== "string" || Number.isNaN(Date.parse(entry.createdAt))) {
      errors.push(`${where}: createdAt must be an ISO timestamp`);
    }
  });
  return errors.length === 0 ? { ok: true, errors, registry: data } : { ok: false, errors };
}

/** Read and validate one registry file. 读取并校验一个登记表文件。 */
export function loadRegistry(file) {
  if (!existsSync(file)) return { ok: false, errors: [`registry not found: ${file}`] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, errors: [`registry is not valid JSON: ${file}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  return validateRegistry(parsed);
}

/** Read the case ids of one gate suite once per run. 每次运行读取一次某门禁套件的用例 ID。 */
function readGateCases(root, suite, cache) {
  if (cache.has(suite)) return cache.get(suite);
  const relativeFile = `benchmark/gate/${suite}-cases.json`;
  const absoluteFile = join(root, "benchmark", "gate", `${suite}-cases.json`);
  let result;
  try {
    const parsed = JSON.parse(readFileSync(absoluteFile, "utf8"));
    const cases = Array.isArray(parsed?.cases) ? parsed.cases : [];
    result = { ok: true, ids: new Set(cases.map((item) => item?.id).filter((id) => typeof id === "string")) };
  } catch (error) {
    result = { ok: false, error: `cannot read ${relativeFile}: ${error instanceof Error ? error.message : String(error)}` };
  }
  cache.set(suite, result);
  return result;
}

/** Resolve `gate:<suite>:<id>` or a bare case id to a canonical gate case reference. 把 `gate:<suite>:<id>` 或裸用例 ID 解析为规范门禁用例引用。 */
function resolveGateCase(root, spec, cache) {
  const colon = spec.indexOf(":");
  if (colon >= 0) {
    const suite = spec.slice(0, colon);
    const caseId = spec.slice(colon + 1);
    if (!GATE_SUITES.includes(suite)) {
      return { ok: false, error: `unknown gate suite "${suite}" (expected ${GATE_SUITES.join(", ")})` };
    }
    if (caseId.length === 0) return { ok: false, error: "gate case id is empty" };
    const cases = readGateCases(root, suite, cache);
    if (!cases.ok) return { ok: false, error: cases.error };
    if (!cases.ids.has(caseId)) {
      return { ok: false, error: `gate case ${suite}/${caseId} does not exist in benchmark/gate/${suite}-cases.json` };
    }
    return { ok: true, kind: "gate-case", normalized: `gate:${suite}:${caseId}`, suite, caseId };
  }
  if (spec.length === 0) return { ok: false, error: "gate case id is empty" };
  const matches = [];
  for (const suite of GATE_SUITES) {
    const cases = readGateCases(root, suite, cache);
    if (cases.ok && cases.ids.has(spec)) matches.push(suite);
  }
  if (matches.length === 0) {
    return { ok: false, error: `gate case "${spec}" does not exist in any gate suite (${GATE_SUITES.join(", ")})` };
  }
  if (matches.length > 1) {
    return { ok: false, error: `gate case "${spec}" is ambiguous across suites: ${matches.join(", ")}; use gate:<suite>:<id>` };
  }
  return { ok: true, kind: "gate-case", normalized: `gate:${matches[0]}:${spec}`, suite: matches[0], caseId: spec };
}

/** Resolve a repository-relative test file or gate cassette path. 解析仓库相对的测试文件或门禁磁带路径。 */
function resolvePathRef(root, ref) {
  if (isAbsolute(ref) || ref.startsWith("/")) {
    return { ok: false, error: `regression path must be repository-relative: ${ref}` };
  }
  const normalizedInput = ref.replace(/\\/g, "/").replace(/^\.\//, "");
  const absolute = resolve(root, normalizedInput);
  const relativePath = relative(root, absolute);
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return { ok: false, error: `regression path escapes the repository root: ${ref}` };
  }
  const posixPath = relativePath.split(sep).join("/");
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    return { ok: false, error: `regression asset not found: ${posixPath}` };
  }
  if (!stats.isFile()) return { ok: false, error: `regression asset is not a file: ${posixPath}` };
  if (posixPath.startsWith("test/") && TEST_FILE_PATTERN.test(posixPath)) {
    return { ok: true, kind: "test", normalized: posixPath };
  }
  if (posixPath.startsWith("benchmark/gate/cassettes/") && posixPath.endsWith(".json")) {
    try {
      JSON.parse(readFileSync(absolute, "utf8"));
    } catch (error) {
      return { ok: false, error: `gate cassette is not valid JSON: ${posixPath}: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { ok: true, kind: "cassette", normalized: posixPath };
  }
  return {
    ok: false,
    error: `regression path must be a test file under test/ (${TEST_FILE_PATTERN.source}) or a cassette under benchmark/gate/cassettes/: ${posixPath}`,
  };
}

/** Resolve any accepted regression reference against the repository root. 针对仓库根解析任意受支持的回归引用。 */
export function resolveRegressionRef(root, rawRef, cache = new Map()) {
  const ref = typeof rawRef === "string" ? rawRef.trim() : "";
  if (ref.length === 0) return { ok: false, error: "regression reference is empty" };
  if (ref.startsWith("gate:")) return resolveGateCase(root, ref.slice("gate:".length), cache);
  const looksLikePath = ref.includes("/") || /\.\w+$/.test(ref);
  if (looksLikePath) return resolvePathRef(root, ref);
  return resolveGateCase(root, ref, cache);
}

/** Verify every linked entry of a registry; open entries are reported but never broken. 校验登记表中每条 linked 记录；open 记录只报告、不算断链。 */
export function checkRegistry(root, file) {
  const loaded = loadRegistry(file);
  if (!loaded.ok) return { ok: false, errors: loaded.errors, entries: [], schemaValid: false };
  const cache = new Map();
  const entries = [];
  const errors = [];
  for (const failure of loaded.registry.failures) {
    if (failure.status === "open") {
      entries.push({ failureId: failure.failureId, status: "open", regression: null, ok: true });
      continue;
    }
    const resolved = resolveRegressionRef(root, failure.regression, cache);
    if (resolved.ok) {
      entries.push({
        failureId: failure.failureId,
        status: "linked",
        regression: failure.regression,
        normalized: resolved.normalized,
        kind: resolved.kind,
        ok: true,
      });
    } else {
      entries.push({ failureId: failure.failureId, status: "linked", regression: failure.regression, ok: false, error: resolved.error });
      errors.push(`${failure.failureId} -> ${failure.regression}: ${resolved.error}`);
    }
  }
  return { ok: errors.length === 0, errors, entries, schemaValid: true };
}

/** Load a trace file (or treat the target as a failure id). 读取轨迹文件（或把目标当作失败 ID）。 */
function resolveRecordTarget(root, target) {
  const looksLikeFile = target.includes("/") || target.includes("\\") || /\.json$/i.test(target);
  if (!looksLikeFile) {
    const failureId = target.trim();
    if (failureId.length === 0) return { ok: false, error: "failure id is empty" };
    return { ok: true, failureId };
  }
  const candidates = [resolve(process.cwd(), target), resolve(root, target)];
  const absolute = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (absolute === undefined) return { ok: false, error: `trace file not found: ${target}` };
  let trace;
  try {
    trace = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    return { ok: false, error: `trace file is not valid JSON: ${target}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isPlainObject(trace)) return { ok: false, error: `trace file is not a JSON object: ${target}` };
  const failureId = typeof trace.runId === "string" && trace.runId.length > 0
    ? trace.runId
    : typeof trace.id === "string" && trace.id.length > 0
      ? trace.id
      : undefined;
  if (failureId === undefined) return { ok: false, error: `trace file has no runId or id: ${target}` };
  const signature = typeof trace.failure?.reason === "string" && trace.failure.reason.length > 0
    ? trace.failure.reason
    : typeof trace.failure?.category === "string" && trace.failure.category.length > 0
      ? trace.failure.category
      : typeof trace.title === "string" && trace.title.length > 0
        ? trace.title
        : undefined;
  const capturedAt = typeof trace.capturedAt === "string" && !Number.isNaN(Date.parse(trace.capturedAt))
    ? new Date(trace.capturedAt).toISOString()
    : undefined;
  return { ok: true, failureId, signature, source: `trace file ${target}`, createdAt: capturedAt };
}

/** Upsert one failure entry and write the registry atomically. 追加或更新一条失败记录，并原子写入登记表。 */
export function recordFailure(options) {
  const root = resolve(options.root ?? SCRIPT_ROOT);
  const file = resolve(options.file ?? join(root, REGISTRY_RELATIVE_PATH));
  const now = options.now ?? new Date();
  if (typeof options.failureId !== "string" || options.failureId.trim().length === 0) {
    return { ok: false, errors: ["failureId must be a non-empty string"] };
  }
  let registry;
  if (existsSync(file)) {
    const loaded = loadRegistry(file);
    if (!loaded.ok) return { ok: false, errors: loaded.errors };
    registry = loaded.registry;
  } else {
    registry = { schemaVersion: SCHEMA_VERSION, failures: [] };
  }
  const existingIndex = registry.failures.findIndex((entry) => entry.failureId === options.failureId);
  const existing = existingIndex >= 0 ? registry.failures[existingIndex] : undefined;
  const signature = typeof options.signature === "string" && options.signature.trim().length > 0
    ? options.signature.trim()
    : existing?.signature;
  if (signature === undefined) return { ok: false, errors: ["a new failure needs --signature"] };
  const source = typeof options.source === "string" && options.source.trim().length > 0
    ? options.source.trim()
    : existing?.source;
  if (source === undefined) return { ok: false, errors: ["a new failure needs --source"] };
  const requestedStatus = options.status;
  if (requestedStatus !== undefined && !STATUSES.includes(requestedStatus)) {
    return { ok: false, errors: [`--status must be "linked" or "open" (got ${JSON.stringify(requestedStatus)})`] };
  }
  const regressionInput = typeof options.regression === "string" ? options.regression.trim() : undefined;
  if (requestedStatus === "open" && regressionInput !== undefined && regressionInput.length > 0) {
    return { ok: false, errors: ["status open cannot carry a regression reference"] };
  }
  if (requestedStatus === "linked" && (regressionInput === undefined || regressionInput.length === 0)) {
    return { ok: false, errors: ["status linked needs --regression <ref>"] };
  }
  let status;
  let regression;
  if (regressionInput !== undefined && regressionInput.length > 0) {
    const resolved = resolveRegressionRef(root, regressionInput);
    if (!resolved.ok) return { ok: false, errors: [resolved.error] };
    status = "linked";
    regression = resolved.normalized;
  } else if (requestedStatus === "open") {
    status = "open";
    regression = null;
  } else if (existing !== undefined) {
    status = existing.status;
    regression = existing.regression;
  } else {
    status = "open";
    regression = null;
  }
  let createdAt;
  if (options.createdAt !== undefined) {
    if (typeof options.createdAt !== "string" || Number.isNaN(Date.parse(options.createdAt))) {
      return { ok: false, errors: [`--created-at must be an ISO timestamp (got ${JSON.stringify(options.createdAt)})`] };
    }
    createdAt = new Date(options.createdAt).toISOString();
  } else {
    createdAt = existing?.createdAt ?? now.toISOString();
  }
  const entry = {
    failureId: options.failureId,
    signature,
    source,
    regression,
    status,
    createdAt,
  };
  if (existingIndex >= 0) registry.failures[existingIndex] = entry;
  else registry.failures.push(entry);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  renameSync(temporary, file);
  return { ok: true, entry, created: existing === undefined, file };
}

/** Parse CLI arguments into a command plus options. 把 CLI 参数解析为命令与选项。 */
export function parseArgs(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    return { command: "help" };
  }
  let command;
  let rest;
  if (argv[0] === "record" || argv[0] === "check" || argv[0] === "list") {
    command = argv[0];
    rest = argv.slice(1);
  } else if (!argv[0].startsWith("-")) {
    command = "record";
    rest = argv;
  } else {
    command = undefined;
    rest = argv;
  }
  const valueFlags = new Map([
    ["--signature", "signature"],
    ["--source", "source"],
    ["--regression", "regression"],
    ["--status", "status"],
    ["--created-at", "createdAt"],
    ["--root", "root"],
    ["--file", "file"],
  ]);
  const options = {};
  const positionals = [];
  let check = false;
  let list = false;
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--check") {
      check = true;
      continue;
    }
    if (arg === "--list") {
      list = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    if (valueFlags.has(flag)) {
      const value = equals >= 0 ? arg.slice(equals + 1) : rest[index + 1];
      if (value === undefined) throw new IntakeError(`${flag} needs a value`, 2);
      if (equals < 0) index += 1;
      options[valueFlags.get(flag)] = value;
      continue;
    }
    if (arg.startsWith("-")) throw new IntakeError(`Unknown option: ${arg}`, 2);
    positionals.push(arg);
  }
  if (command === undefined) {
    if (check && list) throw new IntakeError("--check and --list are mutually exclusive", 2);
    if (check) command = "check";
    else if (list) command = "list";
    else throw new IntakeError("No command given. Use record, --check, --list or --help.", 2);
    if (positionals.length > 0) throw new IntakeError(`Unexpected argument for ${command}: ${positionals[0]}`, 2);
  } else if (command === "record") {
    if (check || list) throw new IntakeError("record cannot be combined with --check or --list", 2);
  } else if (positionals.length > 0) {
    throw new IntakeError(`Unexpected argument for ${command}: ${positionals[0]}`, 2);
  }
  if (command === "record") {
    if (positionals.length === 0) throw new IntakeError("record needs a failure id or trace file", 2);
    if (positionals.length > 1) throw new IntakeError(`record takes one failure id or trace file (got ${positionals.length})`, 2);
    options.target = positionals[0];
  }
  return { command, options, json };
}

/** Print the entries of a check result. 打印校验结果的条目。 */
function printCheck(result, file) {
  const linked = result.entries.filter((entry) => entry.status === "linked").length;
  const open = result.entries.filter((entry) => entry.status === "open").length;
  if (!result.schemaValid) {
    console.log("failure-regressions: invalid registry");
    for (const error of result.errors) console.log(`  - ${error}`);
    console.log(`FAIL (${result.errors.length} schema error${result.errors.length === 1 ? "" : "s"})`);
    return;
  }
  console.log(`failure-regressions: ${result.entries.length} entries · ${linked} linked · ${open} open (${file})`);
  for (const entry of result.entries) {
    if (entry.status === "open") {
      console.log(`  open    ${entry.failureId} (no regression yet)`);
    } else if (entry.ok) {
      console.log(`  ok      ${entry.failureId} -> ${entry.regression}`);
    } else {
      console.log(`  BROKEN  ${entry.failureId} -> ${entry.regression}: ${entry.error}`);
    }
  }
  if (result.ok) {
    console.log("PASS");
  } else {
    console.log(`FAIL (${result.errors.length} broken link${result.errors.length === 1 ? "" : "s"})`);
  }
}

/** Print the recorded links. 打印已登记的链接。 */
function printList(loaded, file) {
  console.log(`failure-regressions: ${loaded.registry.failures.length} entries (${file})`);
  for (const failure of loaded.registry.failures) {
    console.log(`${failure.failureId}\t${failure.status}\t${failure.regression ?? "-"}\t${failure.signature}`);
  }
}

/** Run the CLI and return its exit code. 运行 CLI 并返回退出码。 */
export function runCli(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error instanceof IntakeError ? error.exitCode : 2;
  }
  if (parsed.command === "help") {
    console.log(HELP);
    return 0;
  }
  const root = resolve(process.cwd(), parsed.options.root ?? SCRIPT_ROOT);
  const file = parsed.options.file !== undefined
    ? resolve(process.cwd(), parsed.options.file)
    : join(root, REGISTRY_RELATIVE_PATH);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`Not a directory: ${root}`);
    return 2;
  }
  if (parsed.command === "record") {
    const target = resolveRecordTarget(root, parsed.options.target);
    if (!target.ok) {
      console.error(target.error);
      return 1;
    }
    const result = recordFailure({
      root,
      file,
      failureId: target.failureId,
      signature: parsed.options.signature ?? target.signature,
      source: parsed.options.source ?? target.source,
      regression: parsed.options.regression,
      status: parsed.options.status,
      createdAt: parsed.options.createdAt ?? target.createdAt,
    });
    if (!result.ok) {
      for (const error of result.errors) console.error(error);
      return 1;
    }
    const link = result.entry.status === "linked" ? result.entry.regression : "open (no regression yet)";
    console.log(`${result.created ? "Recorded" : "Updated"} ${result.entry.failureId} -> ${link} in ${result.file}`);
    return 0;
  }
  if (parsed.command === "check") {
    const result = checkRegistry(root, file);
    if (parsed.json) {
      console.log(JSON.stringify({ ok: result.ok, registry: file, entries: result.entries, errors: result.errors }, null, 2));
    } else {
      printCheck(result, file);
    }
    return result.ok ? 0 : 1;
  }
  const loaded = loadRegistry(file);
  if (!loaded.ok) {
    for (const error of loaded.errors) console.error(error);
    return 1;
  }
  if (parsed.json) {
    console.log(JSON.stringify({ registry: file, failures: loaded.registry.failures }, null, 2));
  } else {
    printList(loaded, file);
  }
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  process.exitCode = runCli(process.argv.slice(2));
}
