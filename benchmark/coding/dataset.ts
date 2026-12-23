import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { diffSnapshots, type WorkspaceSnapshot } from "../owner/checks.ts";
import { parseHoldoutProof, type HoldoutProof } from "../../src/eval/release-gate.ts";

export type Files = Record<string, string>;
export type Patch = Record<string, string | null>;
export type CheckGroup = "fail-to-pass" | "pass-to-pass";
export type Expected = { returns: unknown; undefinedKeys?: string[] } | { throws: string };

export interface CodingCase {
  id: string;
  group: CheckGroup;
  args: unknown[];
  expected: Expected;
}

export interface CodingTask {
  id: string;
  source: "routine" | "incident-derived" | "challenge";
  capability: string;
  prompt: string;
  entry: string;
  exportName: string;
  editable: string[];
  fixture: Files;
  reference: Patch;
  negative?: Patch;
  cases: CodingCase[];
}

export interface CodingDataset {
  name: string;
  split: "development" | "holdout";
  version: string;
  tasks: CodingTask[];
  holdout?: HoldoutProof;
}

export class InvalidPatchError extends Error {}

const FILE_LIMIT = 256 * 1024;
const pathPart = /^[a-zA-Z0-9_.-]+$/;
const identifier = /^[a-z][a-z0-9-]{0,79}$/;

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} must be a nonempty string`);
  return value;
}

function id(value: unknown, label: string): string {
  const result = text(value, label);
  if (!identifier.test(result)) throw new Error(`${label} must be a lowercase identifier`);
  return result;
}

function relativePath(value: unknown, label: string): string {
  const path = text(value, label);
  if (path.split("/").some((part) => !pathPart.test(part) || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Error(`${label} must be a contained relative path`);
  }
  return path;
}

function unique<T>(values: T[], label: string): T[] {
  if (new Set(values).size !== values.length) throw new Error(`${label} must be unique`);
  return values;
}

export function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readFiles(root: string, path: string): Promise<Files> {
  const directory = join(root, path);
  if (await realpath(directory) !== directory) throw new Error(`${path} must resolve directly inside the dataset`);
  const files: Array<[string, string]> = [];
  async function walk(prefix: string): Promise<void> {
    const entries = await readdir(join(directory, prefix), { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      relativePath(name, `${path}/${name}`);
      if (entry.isDirectory()) {
        await walk(name);
        continue;
      }
      const file = join(directory, name);
      if (!entry.isFile() || (await lstat(file)).size > FILE_LIMIT) throw new Error(`${path}/${name} must be a small regular file`);
      const bytes = await readFile(file);
      const source = bytes.toString("utf8");
      if (bytes.includes(0) || !bytes.equals(Buffer.from(source))) throw new Error(`${path}/${name} must be UTF-8 text`);
      files.push([name, source]);
    }
  }
  await walk("");
  return Object.fromEntries(files);
}

function parseCase(value: unknown, taskId: string): CodingCase {
  const row = object(value, `${taskId} case`);
  const caseId = id(row.id, `${taskId} case id`);
  const label = `${taskId}/${caseId}`;
  if (row.group !== "fail-to-pass" && row.group !== "pass-to-pass") throw new Error(`${label} has an unknown check group`);
  if (!Array.isArray(row.args) || Buffer.byteLength(JSON.stringify(row.args)) > 16 * 1024) throw new Error(`${label} requires a small JSON argument array`);
  const expected = object(row.expected, `${label} expected`);
  if (Object.hasOwn(expected, "returns") && Object.keys(expected).every((key) => key === "returns" || key === "undefinedKeys")) {
    const undefinedKeys = expected.undefinedKeys;
    if (undefinedKeys !== undefined && (!Array.isArray(undefinedKeys) || !undefinedKeys.every((key) => typeof key === "string"))) {
      throw new Error(`${label} undefinedKeys must be a list of property names`);
    }
    const outcome = { returns: expected.returns, ...(undefinedKeys === undefined ? {} : { undefinedKeys: unique(undefinedKeys, `${label} undefinedKeys`).sort() }) };
    return { id: caseId, group: row.group, args: row.args, expected: outcome };
  }
  if (Object.keys(expected).length !== 1) throw new Error(`${label} needs one outcome`);
  return { id: caseId, group: row.group, args: row.args, expected: { throws: text(expected.throws, `${label} throws`) } };
}

export function validatePatch(task: Pick<CodingTask, "id" | "editable">, input: unknown): Patch {
  const patch = object(input, `${task.id} patch`);
  for (const [path, source] of Object.entries(patch)) {
    if (!task.editable.includes(path)) throw new InvalidPatchError(`${path} is outside the permitted source files`);
    if (source !== null && (typeof source !== "string" || source.includes("\0") || Buffer.byteLength(source) > FILE_LIMIT)) {
      throw new InvalidPatchError(`${path} is not a small UTF-8 source file`);
    }
  }
  return patch as Patch;
}

async function parseTask(root: string, value: unknown): Promise<CodingTask> {
  const row = object(value, "task");
  const taskId = id(row.id, "task id");
  const entry = relativePath(row.entry, `${taskId} entry`);
  const exportName = text(row.exportName, `${taskId} exportName`);
  if (!/^[$A-Z_a-z][$\w]*$/.test(exportName)) throw new Error(`${taskId} requires a JavaScript export name`);
  if (row.source !== "routine" && row.source !== "incident-derived" && row.source !== "challenge") throw new Error(`${taskId} has an unknown source`);
  if (!Array.isArray(row.editable) || row.editable.length === 0) throw new Error(`${taskId} requires editable source paths`);
  const editable = unique(row.editable.map((path) => relativePath(path, `${taskId} editable path`)), `${taskId} editable paths`);
  if (![entry, ...editable].every((path) => /^src\/.+\.m?js$/.test(path))) throw new Error(`${taskId} source files must be JavaScript under src/`);
  const fixture = await readFiles(root, relativePath(row.fixture, `${taskId} fixture`));
  if (Object.hasOwn(fixture, "commits.json") || Object.keys(fixture).some((path) => path.startsWith("history/"))) {
    throw new Error(`${taskId} fixture must not include git setup metadata`);
  }
  if (!Object.hasOwn(fixture, entry)) throw new Error(`${taskId} entry file is missing from its fixture`);
  if (!Array.isArray(row.cases) || row.cases.length > 40) throw new Error(`${taskId} requires a case list of at most 40 checks`);
  const cases = row.cases.map((item) => parseCase(item, taskId));
  unique(cases.map((item) => item.id), `${taskId} case ids`);
  if (!cases.some((item) => item.group === "fail-to-pass") || !cases.some((item) => item.group === "pass-to-pass")) {
    throw new Error(`${taskId} requires both fail-to-pass and pass-to-pass checks`);
  }
  const reference = validatePatch({ id: taskId, editable }, await readFiles(root, relativePath(row.reference, `${taskId} reference`)));
  const negative = row.negative === undefined ? undefined
    : validatePatch({ id: taskId, editable }, await readFiles(root, relativePath(row.negative, `${taskId} negative`)));
  const prompt = text(row.prompt, `${taskId} prompt`);
  if (!prompt.includes("{workspace}")) throw new Error(`${taskId} prompt requires {workspace}`);
  return { id: taskId, source: row.source, capability: id(row.capability, `${taskId} capability`), prompt, entry, exportName, editable, fixture, reference, negative, cases };
}

export async function loadDataset(path: string): Promise<CodingDataset> {
  const root = dirname(await realpath(path));
  const data = object(JSON.parse(await readFile(path, "utf8")), "dataset");
  const name = id(data.name, "dataset name");
  if (data.format !== 1 || (data.split !== "development" && data.split !== "holdout")) throw new Error("dataset requires format 1 and a valid split");
  if (!Array.isArray(data.tasks) || data.tasks.length === 0) throw new Error("dataset requires at least one task");
  const tasks = await Promise.all(data.tasks.map((task) => parseTask(root, task)));
  unique(tasks.map((task) => task.id), "task ids");
  const version = digest(JSON.stringify({ name, split: data.split, tasks }));
  if (data.split === "development" && data.holdout !== undefined) {
    throw new Error("a development dataset must not carry a holdout proof");
  }
  const holdout = data.holdout === undefined ? undefined : parseHoldoutProof(data.holdout);
  if (holdout !== undefined && holdout.datasetSha256 !== version) {
    throw new Error("holdout proof datasetSha256 does not match the dataset version");
  }
  return { name, split: data.split, version, tasks, ...(holdout === undefined ? {} : { holdout }) };
}

export async function writeFiles(root: string, files: Files): Promise<void> {
  for (const [path, source] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, source, { mode: 0o644 });
  }
}

export function capturePatch(task: CodingTask, before: WorkspaceSnapshot, after: WorkspaceSnapshot): Patch {
  const fixtureHashes = Object.fromEntries(Object.entries(task.fixture).map(([path, source]) => [path, digest(source)]));
  if (Object.keys(before.skipped).length > 0 || !isDeepStrictEqual(before.files, fixtureHashes)) {
    throw new Error(`agent fixture for ${task.id} differs from the frozen input`);
  }
  const diff = diffSnapshots(before, after);
  const patch: Patch = {};
  for (const path of [...diff.added, ...diff.changed]) {
    if (!task.editable.includes(path)) throw new InvalidPatchError(`${path} is outside the permitted source files`);
    const source = after.texts[path];
    if (source === undefined || digest(source) !== after.files[path]) throw new InvalidPatchError(`${path} is not a readable UTF-8 source file`);
    patch[path] = source;
  }
  for (const path of diff.deleted) {
    if (!task.editable.includes(path)) throw new InvalidPatchError(`${path} is outside the permitted source files`);
    patch[path] = null;
  }
  return validatePatch(task, patch);
}
