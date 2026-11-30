/**
 * Incident cassettes: a recorded failure, cut into a file the gate can replay.
 *
 * A cassette is what a failed run left behind — the plan step as written, the
 * evidence it produced, the files the evidence pointed at, and the verdict the
 * incident deserves — plus the reference to the incident it came from. The
 * replay runs the gate's own verdict suite over it, offline, so the verdict
 * that was wrong on the day becomes a line in the baseline and a regression
 * fails with `behavior_changed` instead of a memory.
 *
 * Hygiene is part of the shape, not a review step: paths are made relative to
 * the workspace they were read from, home directories become `~`, personal
 * data is redacted, and anything that looks like a key or a token refuses the
 * whole cassette, naming the field. A cassette without an incident reference is
 * refused the same way; a verdict with no incident behind it is a fixture, and
 * the verdict suite already has those.
 *
 * Only a cassette whose content is already public belongs in the repository.
 * One cut from a real run is written next to the journal, outside the tree,
 * and only its digest is worth quoting.
 *
 * 事故磁带：把一次有记录的失败剪成门禁可以回放的文件。
 *
 * 磁带是一次失败的 Run 留下的东西——原样的计划步骤、它产出的证据、证据指向的文件、这次
 * 事故应得的判定——再加上它来源事故的引用。回放用门禁自己的判定套件离线跑一遍，于是当天
 * 判错的结论变成基线里的一行，回归以 `behavior_changed` 失败，而不是只留在记忆里。
 *
 * 内容卫生是形状的一部分，而不是一道审查：路径相对于读取它们的工作区，家目录变成 `~`，
 * 个人数据被脱敏，任何像密钥或令牌的东西都会拒绝整条磁带并点名字段。没有事故引用的磁带
 * 同样被拒绝；背后没有事故的判定只是夹具，判定套件已经有了。
 *
 * 只有内容已经公开的磁带才属于仓库。从真实 Run 剪下的磁带写在 Journal 旁边、仓库之外，
 * 值得引用的只有它的摘要值。
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { posix } from "node:path";

import type { FailedTrace } from "../audit/failed-traces.ts";
import { redactMemoryPii } from "../memory/memory-hygiene.ts";
import type { CaseResult, GateStep, VerdictCase, VerdictSummary } from "./regression-gate.ts";
import { assertWorkspacePath, runCassetteSuite } from "./regression-gate.ts";

export const CASSETTE_SCHEMA_VERSION = 1;
/** A workspace file above this size is not quoted; the cassette names it instead. 超过此大小的工作区文件不被引用；磁带只点名它。 */
export const MAX_CASSETTE_FILE_BYTES = 64 * 1024;
/** One string above this size is refused rather than cut, because cutting prose changes the verdict. 超过此大小的字符串会被拒绝而不是截断，因为截断文字会改变判定。 */
export const MAX_CASSETTE_TEXT_CHARS = 20_000;

export interface CassetteIncident {
  /** The run that failed, as the journal names it. 失败的那次 Run，按 Journal 的叫法。 */
  runId: string;
  /** The exported trace the cassette was cut from. 剪出这条磁带的导出轨迹。 */
  traceId: string;
  /** The day of the incident, YYYY-MM-DD. 事故发生日，YYYY-MM-DD。 */
  date: string;
  /** The journal line that recorded the failure. 记录失败的那行 Journal。 */
  logEntry: string;
}

export interface CassetteEvidence {
  stepId: string;
  kind: "artifact" | "tool_result" | "receipt" | "test" | "observation";
  summary: string;
  locator?: string;
}

export interface Cassette {
  schemaVersion: typeof CASSETTE_SCHEMA_VERSION;
  id: string;
  title: string;
  incident: CassetteIncident;
  plan: { steps: GateStep[] };
  /** Relative path -> exact content, replayed into a throwaway workspace. 相对路径 -> 确切内容，回放到一次性工作区。 */
  workspace?: Record<string, string>;
  evidence: CassetteEvidence[];
  /** The verdict the incident deserves on a correct tree. 在正确的树上，这次事故应得的判定。 */
  expectedVerdict: "pass" | "fail";
  /** Who wrote expectedVerdict; the owner has labeled nothing yet. 谁写的 expectedVerdict；所有者尚未标注任何东西。 */
  labelSource: "agent" | "owner";
  note?: string;
  /** sha256 over the cassette without this field. 磁带（不含本字段）的 sha256。 */
  digest: string;
}

/** A refusal names the field, so the cutter fixes that field and not the whole file. 拒绝时点名字段，剪带的人只需修那个字段而不是整份文件。 */
export class CassetteRefused extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "CassetteRefused";
    this.field = field;
  }
}

const RISKS = new Set(["read_only", "reversible_write", "external_side_effect", "irreversible"]);
const EVIDENCE_KINDS = new Set(["artifact", "tool_result", "receipt", "test", "observation"]);

/**
 * Patterns that name a credential rather than describe one. Each is specific
 * enough that ordinary prose about keys ("the API key is in the keychain")
 * does not match; a value after `token=`/`password:` does.
 * 这些模式点名的是凭据本身，而不是对凭据的描述。每一个都足够具体，以致谈论密钥的普通
 * 文字（“API key 在钥匙串里”）不会命中；`token=`/`password:` 后面带值才会命中。
 */
export const SECRET_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "OpenAI-style key", pattern: /\bsk-[A-Za-z0-9_-]{8,}/ },
  { name: "Anthropic key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/ },
  { name: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "GitHub fine-grained token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { name: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{8,}/ },
  { name: "AWS access key id", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Hugging Face token", pattern: /\bhf_[A-Za-z0-9]{20,}/ },
  { name: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "JSON web token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: "bearer credential", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/ },
  { name: "assigned credential", pattern: /\b(?:api[_-]?key|secret|token|password|passwd|credential)s?\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/i },
];

/** Walks a value and returns the first string that holds a credential-like token. 遍历一个值，返回第一个含凭据样字符串的位置。 */
export function findSecretLike(value: unknown, path = "$"): { field: string; name: string } | undefined {
  if (typeof value === "string") {
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(value)) return { field: path.replace(/^\$\./, ""), name };
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSecretLike(value[index], `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const found = findSecretLike(item, `${path}.${key}`);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * The home directories a cassette may not name: this machine's, and the
 * conventional user roots of macOS, Linux and Windows whoever the user is.
 * 磁带不得点名的家目录：本机的，以及 macOS、Linux、Windows 上无论用户是谁的常规用户根目录。
 */
export function defaultHomes(): string[] {
  return [homedir()];
}

const HOME_PATTERNS: ReadonlyArray<{ pattern: RegExp; replace: string }> = [
  { pattern: /\/Users\/[A-Za-z0-9._-]+(?=\/|\b)/g, replace: "~" },
  { pattern: /\/home\/[A-Za-z0-9._-]+(?=\/|\b)/g, replace: "~" },
  { pattern: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?=\\|\b)/g, replace: "~" },
  { pattern: /[A-Za-z]:\/Users\/[A-Za-z0-9._-]+(?=\/|\b)/g, replace: "~" },
];

/** Replaces every home directory in a string with `~`. 把字符串里的每个家目录替换为 `~`。 */
export function replaceHomeDirectories(text: string, homes: readonly string[] = defaultHomes()): string {
  let next = text;
  for (const home of homes) {
    if (home.length > 1) next = next.replaceAll(home, "~");
  }
  for (const { pattern, replace } of HOME_PATTERNS) {
    next = next.replace(pattern, replace);
  }
  return next;
}

/** Applies every text hygiene rule in order and refuses prose it cannot carry faithfully. 依次应用每条文字卫生规则，并拒绝无法忠实携带的文字。 */
export function redactCassetteText(text: string, field: string, homes: readonly string[] = defaultHomes()): string {
  if (text.length > MAX_CASSETTE_TEXT_CHARS) {
    throw new CassetteRefused(field, `text is ${text.length} characters; a cassette refuses anything above ${MAX_CASSETTE_TEXT_CHARS} rather than cut it.`);
  }
  return redactMemoryPii(replaceHomeDirectories(text, homes)).text;
}

function redactTree(value: unknown, path = "$", homes: readonly string[] = defaultHomes()): unknown {
  if (typeof value === "string") return redactCassetteText(value, path.replace(/^\$\./, ""), homes);
  if (Array.isArray(value)) return value.map((item, index) => redactTree(item, `${path}[${index}]`, homes));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactTree(item, `${path}.${key}`, homes);
    return out;
  }
  return value;
}

function refuseSecrets(value: unknown): void {
  const found = findSecretLike(value);
  if (found !== undefined) {
    throw new CassetteRefused(found.field, `matches the ${found.name} pattern; a cassette never carries a credential.`);
  }
}

/** Stable digest over the cassette's content, independent of key order in the file. 对磁带内容的稳定摘要，与文件里的键顺序无关。 */
export function cassetteDigest(cassette: Omit<Cassette, "digest">): string {
  const canonical = JSON.stringify(cassette);
  return createHash("sha256").update(canonical).digest("hex");
}

function toIsoDate(value: string, field: string): string {
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
    throw new CassetteRefused(field, `"${value}" does not start with a YYYY-MM-DD date.`);
  }
  return date;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CassetteRefused(field, "a cassette without an incident reference is refused; this field is required.");
  }
  return value;
}

/**
 * Validates a parsed cassette: shape, incident reference, label provenance,
 * workspace paths and content hygiene. Returns the same object typed.
 * 校验解析后的磁带：形状、事故引用、标注来源、工作区路径与内容卫生。返回同一对象，只是有了类型。
 */
export function validateCassette(value: unknown): Cassette {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CassetteRefused("$", "a cassette must be a JSON object.");
  }
  const cassette = value as Record<string, unknown>;
  refuseSecrets(cassette);
  // The incident comes first: without it the file is a fixture, whatever else it says.
  // 事故引用排第一：没有它，无论文件还写了什么，它都只是夹具。
  const incident = cassette.incident as Record<string, unknown> | undefined;
  if (incident === null || typeof incident !== "object") {
    throw new CassetteRefused("incident", "a cassette without an incident reference is refused.");
  }
  const validatedIncident: CassetteIncident = {
    runId: requireString(incident.runId, "incident.runId"),
    traceId: requireString(incident.traceId, "incident.traceId"),
    date: toIsoDate(requireString(incident.date, "incident.date"), "incident.date"),
    logEntry: requireString(incident.logEntry, "incident.logEntry"),
  };
  const id = requireString(cassette.id, "id");
  const title = requireString(cassette.title, "title");
  if (!Array.isArray((cassette.plan as { steps?: unknown } | undefined)?.steps)) {
    throw new CassetteRefused("plan.steps", "must be an array of steps.");
  }
  const steps = (cassette.plan as { steps: unknown[] }).steps.map((step, index) => validateStep(step, `plan.steps[${index}]`));
  if (!Array.isArray(cassette.evidence)) throw new CassetteRefused("evidence", "must be an array.");
  const evidence = cassette.evidence.map((item, index) => validateEvidence(item, `evidence[${index}]`, new Set(steps.map((step) => step.id))));
  const workspace: Record<string, string> = {};
  for (const [path, content] of Object.entries((cassette.workspace ?? {}) as Record<string, unknown>)) {
    try {
      assertWorkspacePath(`workspace.${path}`, path);
    } catch (error: unknown) {
      throw new CassetteRefused(`workspace.${path}`, error instanceof Error ? error.message : String(error));
    }
    if (typeof content !== "string") throw new CassetteRefused(`workspace.${path}`, "content must be a string.");
    workspace[path] = content;
  }
  if (cassette.expectedVerdict !== "pass" && cassette.expectedVerdict !== "fail") {
    throw new CassetteRefused("expectedVerdict", 'must be "pass" or "fail".');
  }
  if (cassette.labelSource !== "agent" && cassette.labelSource !== "owner") {
    throw new CassetteRefused("labelSource", 'must be "agent" or "owner"; the owner has labeled nothing yet.');
  }
  if (cassette.schemaVersion !== CASSETTE_SCHEMA_VERSION) {
    throw new CassetteRefused("schemaVersion", `must be ${CASSETTE_SCHEMA_VERSION}.`);
  }
  const rest: Omit<Cassette, "digest"> = {
    schemaVersion: CASSETTE_SCHEMA_VERSION,
    id,
    title,
    incident: validatedIncident,
    plan: { steps },
    ...(Object.keys(workspace).length === 0 ? {} : { workspace }),
    evidence,
    expectedVerdict: cassette.expectedVerdict,
    labelSource: cassette.labelSource,
    ...(typeof cassette.note === "string" && cassette.note.length > 0 ? { note: cassette.note } : {}),
  };
  const digest = cassetteDigest(rest);
  if (typeof cassette.digest === "string" && cassette.digest !== digest) {
    throw new CassetteRefused("digest", "does not match the cassette's content; it was edited after it was cut. Rebuild it instead of editing it.");
  }
  return { ...rest, digest };
}

function validateStep(step: unknown, field: string): GateStep {
  if (step === null || typeof step !== "object") throw new CassetteRefused(field, "must be an object.");
  const record = step as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) throw new CassetteRefused(`${field}.id`, "must be a non-empty string.");
  if (typeof record.title !== "string") throw new CassetteRefused(`${field}.title`, "must be a string.");
  if (typeof record.instructions !== "string") throw new CassetteRefused(`${field}.instructions`, "must be a string.");
  if (typeof record.risk !== "string" || !RISKS.has(record.risk)) {
    throw new CassetteRefused(`${field}.risk`, `"${String(record.risk)}" is not a risk class.`);
  }
  if (!Array.isArray(record.acceptanceCriteria) || record.acceptanceCriteria.some((item) => typeof item !== "string")) {
    throw new CassetteRefused(`${field}.acceptanceCriteria`, "must be an array of strings.");
  }
  return {
    id: record.id,
    title: record.title,
    instructions: record.instructions,
    risk: record.risk as GateStep["risk"],
    acceptanceCriteria: record.acceptanceCriteria as string[],
    ...(record.scopes === undefined ? {} : { scopes: record.scopes as GateStep["scopes"] }),
  };
}

function validateEvidence(item: unknown, field: string, stepIds: ReadonlySet<string>): CassetteEvidence {
  if (item === null || typeof item !== "object") throw new CassetteRefused(field, "must be an object.");
  const record = item as Record<string, unknown>;
  if (typeof record.stepId !== "string" || !stepIds.has(record.stepId)) {
    throw new CassetteRefused(`${field}.stepId`, `"${String(record.stepId)}" names no step in the plan.`);
  }
  if (typeof record.kind !== "string" || !EVIDENCE_KINDS.has(record.kind)) {
    throw new CassetteRefused(`${field}.kind`, `"${String(record.kind)}" is not an evidence kind.`);
  }
  if (typeof record.summary !== "string") throw new CassetteRefused(`${field}.summary`, "must be a string.");
  if (record.locator !== undefined && typeof record.locator !== "string") throw new CassetteRefused(`${field}.locator`, "must be a string when present.");
  return {
    stepId: record.stepId,
    kind: record.kind as CassetteEvidence["kind"],
    summary: record.summary,
    ...(record.locator === undefined ? {} : { locator: record.locator }),
  };
}

/** Maps a cassette onto the verdict case the gate replays. 把磁带映射成门禁回放的判定用例。 */
export function toVerdictCase(cassette: Cassette): VerdictCase {
  return {
    id: cassette.id,
    title: cassette.title,
    plan: cassette.plan,
    ...(cassette.workspace === undefined ? {} : { workspace: cassette.workspace }),
    evidence: cassette.evidence,
    expectedVerdict: cassette.expectedVerdict,
    ...(cassette.note === undefined ? {} : { note: cassette.note }),
  };
}

/** Replays cassettes offline through the gate's verdict suite. 用门禁的判定套件离线回放磁带。 */
export async function replayCassettes(
  cassettes: readonly Cassette[],
  options: { workspaceRoot?: string } = {},
): Promise<{ summary: VerdictSummary; results: CaseResult[] }> {
  return runCassetteSuite(cassettes.map(toVerdictCase), options);
}

/** Replays one cassette and returns its result. 回放一条磁带并返回它的结果。 */
export async function replayCassette(cassette: Cassette, options: { workspaceRoot?: string } = {}): Promise<CaseResult> {
  return (await replayCassettes([cassette], options)).results[0]!;
}

function toPosix(path: string): string {
  return path.split("\\").join("/");
}

/**
 * Cuts a cassette from an exported failed trace.
 *
 * The expected verdict is the caller's judgment unless the trace carries an
 * owner label; when both exist they must agree, because a cassette may not
 * contradict the one person who saw the run. With a workspace root, every
 * evidence locator inside it is read into the workspace map and rewritten
 * relative to that root; a locator outside the root is dropped and reported,
 * never rewritten into a path the gate could open.
 * 从导出的失败轨迹剪出一条磁带。
 *
 * 期望判定是调用方的判断，除非轨迹带有所有者标注；两者都存在时必须一致，因为磁带不得与
 * 唯一看过那次 Run 的人相矛盾。给了工作区根目录时，根内的每条证据 locator 都会被读进
 * 工作区映射并改写为相对该根的路径；根外的 locator 会被丢弃并报告，绝不改写成门禁可能
 * 打开的路径。
 */
export async function buildCassette(input: {
  trace: FailedTrace;
  expectedVerdict?: "pass" | "fail";
  labelSource?: "agent" | "owner";
  /** Overrides the trace's evidence when the export carries no step ids. 导出没有步骤 id 时，用它覆盖轨迹的证据。 */
  evidence?: readonly CassetteEvidence[];
  workspaceRoot?: string;
  homes?: readonly string[];
  id?: string;
  note?: string;
}): Promise<{ cassette: Cassette; notes: string[] }> {
  const { trace } = input;
  const notes: string[] = [];
  const homes = input.homes ?? defaultHomes();
  const runId = requireString(trace.runId, "incident.runId");
  const traceId = requireString(trace.id ?? trace.runId, "incident.traceId");
  const date = toIsoDate(requireString(trace.capturedAt, "incident.date"), "incident.date");
  const logEntry = requireString(trace.failure?.reason ?? trace.tail.at(-1) ?? trace.title, "incident.logEntry");

  const labelledVerdict = trace.ownerLabel?.verdict;
  const ownerPass = labelledVerdict === "pass" ? "pass" : labelledVerdict === "fail" ? "fail" : undefined;
  let expectedVerdict = input.expectedVerdict;
  let labelSource = input.labelSource;
  if (ownerPass !== undefined) {
    if (expectedVerdict === undefined) expectedVerdict = ownerPass;
    if (expectedVerdict !== ownerPass) {
      throw new CassetteRefused("expectedVerdict", `"${expectedVerdict}" contradicts the owner label "${ownerPass}" on this trace.`);
    }
    labelSource ??= "owner";
  } else {
    if (labelSource === "owner") throw new CassetteRefused("labelSource", '"owner" requires an owner label on the trace; this trace carries none.');
    labelSource ??= "agent";
  }
  if (expectedVerdict === undefined) {
    throw new CassetteRefused("expectedVerdict", "the trace carries no owner label, so --expect pass|fail is required.");
  }
  if (ownerPass !== undefined && labelSource === "agent") {
    notes.push("expectedVerdict agrees with the owner label on the trace; the cassette still records labelSource agent as requested.");
  }

  const plan = trace.plan.map((step, index) => validateStep({
    id: step.id,
    title: step.title,
    instructions: step.instructions ?? "",
    risk: step.risk,
    acceptanceCriteria: step.acceptanceCriteria ?? [],
    ...(step.scopes === undefined ? {} : { scopes: step.scopes }),
  }, `plan.steps[${index}]`));
  if (plan.length === 0) throw new CassetteRefused("plan.steps", "the trace has no plan; there is nothing to replay.");

  const stepIds = new Set(plan.map((step) => step.id));
  const sourceEvidence: CassetteEvidence[] = input.evidence !== undefined
    ? [...input.evidence]
    : trace.evidence.map((item, index) => {
      if (plan.length !== 1 && input.evidence === undefined) {
        throw new CassetteRefused(`evidence[${index}].stepId`, "the exported trace carries no step ids for a multi-step plan; pass the evidence explicitly.");
      }
      if (!EVIDENCE_KINDS.has(item.kind)) {
        throw new CassetteRefused(`evidence[${index}].kind`, `"${item.kind}" is not an evidence kind.`);
      }
      return {
        stepId: plan[0]!.id,
        kind: item.kind as CassetteEvidence["kind"],
        summary: item.summary ?? "",
        ...(item.locator === undefined ? {} : { locator: item.locator }),
      };
    });

  const workspace: Record<string, string> = {};
  const evidence: CassetteEvidence[] = [];
  for (const [index, item] of sourceEvidence.entries()) {
    const validated = validateEvidence(item, `evidence[${index}]`, stepIds);
    let locator = validated.locator;
    if (locator !== undefined && input.workspaceRoot !== undefined) {
      const root = resolve(input.workspaceRoot);
      const absolute = isAbsolute(locator) ? resolve(locator) : resolve(root, locator);
      const rel = toPosix(relative(root, absolute));
      if (rel.length === 0 || rel.startsWith("../") || isAbsolute(rel)) {
        notes.push(`omitted locator outside the workspace root: ${locator}`);
        locator = undefined;
      } else {
        const info = await stat(absolute).catch(() => undefined);
        if (info === undefined) {
          notes.push(`locator names no file on disk and is kept as recorded: ${rel}`);
        } else if (info.isDirectory()) {
          notes.push(`omitted directory locator: ${rel}`);
          locator = undefined;
        } else if (info.size > MAX_CASSETTE_FILE_BYTES) {
          throw new CassetteRefused(`workspace.${rel}`, `is ${info.size} bytes; a cassette quotes at most ${MAX_CASSETTE_FILE_BYTES} per file.`);
        } else {
          workspace[rel] = await readFile(absolute, "utf8");
        }
        locator = rel;
      }
    }
    evidence.push({ stepId: validated.stepId, kind: validated.kind, summary: validated.summary, ...(locator === undefined ? {} : { locator }) });
  }

  const note = input.note ?? trace.ownerLabel?.note;
  const raw: Omit<Cassette, "digest"> = {
    schemaVersion: CASSETTE_SCHEMA_VERSION,
    id: input.id ?? (runId.length <= 12 ? runId : runId.slice(0, 8)),
    title: trace.title,
    incident: { runId, traceId, date, logEntry },
    plan: { steps: plan },
    ...(Object.keys(workspace).length === 0 ? {} : { workspace }),
    evidence,
    expectedVerdict,
    labelSource,
    ...(note === undefined ? {} : { note }),
  };
  // Refuse before redacting: a credential that is first masked would be
  // accepted silently, and the point of refusal is that the cutter sees it.
  // 先拒绝再脱敏：先把凭据遮住就会悄悄放行，而拒绝的意义正是让剪带的人看见它。
  refuseSecrets(raw);
  const draft = redactTree(raw, "$", homes) as Omit<Cassette, "digest">;
  // The validated shape is the contract; building it twice would let the two drift.
  // 校验后的形状就是契约；构建两遍会让两者漂移。
  return { cassette: validateCassette(draft), notes };
}
