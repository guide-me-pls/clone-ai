/**
 * Persistent project dossiers attached to `find_project` results.
 *
 * A dossier is background data about a project the owner has already worked
 * with: its frontend and backend locations, core modules, environment URLs,
 * and workflows verified in earlier tasks. It lives in the clone home, never
 * in the project checkout, and every entry can cite the files or observations
 * it came from.
 *
 * 附在 `find_project` 结果上的持久项目画像。
 *
 * 画像是所有者已经接触过的项目背景：前端与后端位置、核心模块、环境 URL 和此前任务中
 * 验证过的工作流。它保存在 clone home 而不是项目检出中，且每项事实都可引用来源文件或观察。
 */
import { isAbsolute, resolve } from "node:path";

import { canonicalPath } from "../authority/scope.ts";
import { readJsonFile, writeJsonAtomic } from "../config/json-file.ts";

export const PROJECT_KNOWLEDGE_FILE = "project-knowledge.json";

export interface ProjectFrontendKnowledge {
  name?: string;
  path?: string;
  stack?: string[];
  routes?: string[];
}

export interface ProjectBackendKnowledge {
  path?: string;
  entrypoints?: string[];
}

export interface ProjectEnvironmentKnowledge {
  name: string;
  url: string;
  purpose?: string;
  note?: string;
}

export interface ProjectKnowledgeSource {
  path: string;
  note?: string;
}

export interface ProjectKnowledgeProfile {
  version: 1;
  projectRoot: string;
  name: string;
  aliases?: string[];
  summary: string;
  frontend?: ProjectFrontendKnowledge;
  backend?: ProjectBackendKnowledge;
  requirements?: string[];
  modules?: string[];
  environments?: ProjectEnvironmentKnowledge[];
  workflows?: string[];
  sources?: ProjectKnowledgeSource[];
  updatedAt: string;
}

export interface ProjectKnowledgeDocument {
  version: 1;
  projects: ProjectKnowledgeProfile[];
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

function textValue(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${field} cannot be empty.`);
  if (trimmed.length > max) throw new Error(`${field} must stay under ${max} characters.`);
  return trimmed;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  return textValue(value, field, max);
}

function textList(value: unknown, field: string, maxItems: number, maxLength: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  if (value.length > maxItems) throw new Error(`${field} must have at most ${maxItems} entries.`);
  return value.map((item, index) => textValue(item, `${field}[${index}]`, maxLength));
}

function environmentUrl(value: unknown, field: string): string {
  const raw = textValue(value, field, 500);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${field} must be an http(s) URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${field} must be an http(s) URL.`);
  if (url.username.length > 0 || url.password.length > 0) throw new Error(`${field} must not contain credentials.`);
  if (url.search.length > 0 || url.hash.length > 0) throw new Error(`${field} must not contain a query or fragment.`);
  return raw.replace(/\/+$/, "");
}

function normalizeFrontend(value: unknown, field: string): ProjectFrontendKnowledge | undefined {
  if (value === undefined) return undefined;
  const object = record(value, field);
  const name = optionalText(object.name, `${field}.name`, 160);
  const path = optionalText(object.path, `${field}.path`, 500);
  const stack = textList(object.stack, `${field}.stack`, 20, 80);
  const routes = textList(object.routes, `${field}.routes`, 80, 160);
  if (name === undefined && path === undefined && stack === undefined && routes === undefined) return undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(path === undefined ? {} : { path }),
    ...(stack === undefined ? {} : { stack }),
    ...(routes === undefined ? {} : { routes }),
  };
}

function normalizeBackend(value: unknown, field: string): ProjectBackendKnowledge | undefined {
  if (value === undefined) return undefined;
  const object = record(value, field);
  const path = optionalText(object.path, `${field}.path`, 500);
  const entrypoints = textList(object.entrypoints, `${field}.entrypoints`, 40, 200);
  if (path === undefined && entrypoints === undefined) return undefined;
  return {
    ...(path === undefined ? {} : { path }),
    ...(entrypoints === undefined ? {} : { entrypoints }),
  };
}

function normalizeEnvironments(value: unknown, field: string): ProjectEnvironmentKnowledge[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  if (value.length > 40) throw new Error(`${field} must have at most 40 entries.`);
  return value.map((entry, index) => {
    const item = record(entry, `${field}[${index}]`);
    const name = textValue(item.name, `${field}[${index}].name`, 80);
    const url = environmentUrl(item.url, `${field}[${index}].url`);
    const purpose = optionalText(item.purpose, `${field}[${index}].purpose`, 300);
    const note = optionalText(item.note, `${field}[${index}].note`, 500);
    return {
      name,
      url,
      ...(purpose === undefined ? {} : { purpose }),
      ...(note === undefined ? {} : { note }),
    };
  });
}

function normalizeSources(value: unknown, field: string): ProjectKnowledgeSource[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  if (value.length > 30) throw new Error(`${field} must have at most 30 entries.`);
  return value.map((entry, index) => {
    const item = record(entry, `${field}[${index}]`);
    const path = textValue(item.path, `${field}[${index}].path`, 500);
    const note = optionalText(item.note, `${field}[${index}].note`, 300);
    return { path, ...(note === undefined ? {} : { note }) };
  });
}

/** Validate and normalize one stored profile. 校验并规范化一条持久项目画像。 */
export function normalizeProjectKnowledgeProfile(value: unknown, field = "profile"): ProjectKnowledgeProfile {
  const object = record(value, field);
  if (object.version !== 1) throw new Error(`${field}.version must be 1.`);
  const projectRoot = textValue(object.projectRoot, `${field}.projectRoot`, 500);
  if (!isAbsolute(projectRoot)) throw new Error(`${field}.projectRoot must be an absolute path.`);
  const canonicalRoot = canonicalPath(resolve(projectRoot));
  const name = textValue(object.name, `${field}.name`, 200);
  const summary = textValue(object.summary, `${field}.summary`, 2_000);
  const updatedAt = textValue(object.updatedAt, `${field}.updatedAt`, 80);
  if (Number.isNaN(Date.parse(updatedAt))) throw new Error(`${field}.updatedAt must be an ISO date.`);
  const aliases = textList(object.aliases, `${field}.aliases`, 20, 100);
  const requirements = textList(object.requirements, `${field}.requirements`, 30, 600);
  const modules = textList(object.modules, `${field}.modules`, 40, 300);
  const workflows = textList(object.workflows, `${field}.workflows`, 20, 800);
  const frontend = normalizeFrontend(object.frontend, `${field}.frontend`);
  const backend = normalizeBackend(object.backend, `${field}.backend`);
  const environments = normalizeEnvironments(object.environments, `${field}.environments`);
  const sources = normalizeSources(object.sources, `${field}.sources`);
  return {
    version: 1,
    projectRoot: canonicalRoot,
    name,
    ...(aliases === undefined ? {} : { aliases }),
    summary,
    ...(frontend === undefined ? {} : { frontend }),
    ...(backend === undefined ? {} : { backend }),
    ...(requirements === undefined ? {} : { requirements }),
    ...(modules === undefined ? {} : { modules }),
    ...(environments === undefined ? {} : { environments }),
    ...(workflows === undefined ? {} : { workflows }),
    ...(sources === undefined ? {} : { sources }),
    updatedAt,
  };
}

/** Validate a whole project-knowledge document. 校验整份项目知识文档。 */
export function normalizeProjectKnowledgeDocument(value: unknown): ProjectKnowledgeDocument {
  const object = record(value, "projectKnowledge");
  if (object.version !== 1) throw new Error("projectKnowledge.version must be 1.");
  if (!Array.isArray(object.projects)) throw new Error("projectKnowledge.projects must be an array.");
  if (object.projects.length > 200) throw new Error("projectKnowledge.projects must have at most 200 entries.");
  const projects = object.projects.map((entry, index) => normalizeProjectKnowledgeProfile(entry, `projects[${index}]`));
  const roots = new Set<string>();
  for (const profile of projects) {
    if (roots.has(profile.projectRoot)) throw new Error(`Duplicate project knowledge for ${profile.projectRoot}.`);
    roots.add(profile.projectRoot);
  }
  return { version: 1, projects };
}

/** Read stored profiles; a missing or malformed file never breaks project discovery. 读取画像；缺失或损坏不影响项目发现。 */
export async function loadProjectKnowledge(dataDirectory: string): Promise<ProjectKnowledgeProfile[]> {
  try {
    const raw = await readJsonFile<unknown>(resolve(dataDirectory, PROJECT_KNOWLEDGE_FILE));
    if (raw === undefined) return [];
    return normalizeProjectKnowledgeDocument(raw).projects;
  } catch {
    return [];
  }
}

/** Save or replace one profile by canonical project root. 按规范项目根保存或替换一条画像。 */
export async function saveProjectKnowledgeProfile(
  dataDirectory: string,
  profile: ProjectKnowledgeProfile,
): Promise<ProjectKnowledgeDocument> {
  const normalized = normalizeProjectKnowledgeProfile(profile);
  const path = resolve(dataDirectory, PROJECT_KNOWLEDGE_FILE);
  let existing: ProjectKnowledgeProfile[] = [];
  const raw = await readJsonFile<unknown>(path);
  if (raw !== undefined) existing = normalizeProjectKnowledgeDocument(raw).projects;
  const projects = [...existing.filter((item) => item.projectRoot !== normalized.projectRoot), normalized]
    .sort((left, right) => left.name.localeCompare(right.name));
  const document = normalizeProjectKnowledgeDocument({ version: 1, projects });
  await writeJsonAtomic(path, document);
  return document;
}

/** Match one profile by canonical project root. 按规范项目根匹配画像。 */
export function projectKnowledgeForRoot(
  profiles: readonly ProjectKnowledgeProfile[],
  projectRoot: string,
): ProjectKnowledgeProfile | undefined {
  const canonicalRoot = canonicalPath(resolve(projectRoot));
  return profiles.find((profile) => profile.projectRoot === canonicalRoot);
}

/** A bounded, JSON-safe view shown in `find_project` output. 在 `find_project` 结果中展示的有界 JSON 视图。 */
export function projectKnowledgeView(profile: ProjectKnowledgeProfile): Omit<ProjectKnowledgeProfile, "version" | "projectRoot"> {
  return {
    name: profile.name,
    ...(profile.aliases === undefined ? {} : { aliases: profile.aliases }),
    summary: profile.summary,
    ...(profile.frontend === undefined ? {} : { frontend: profile.frontend }),
    ...(profile.backend === undefined ? {} : { backend: profile.backend }),
    ...(profile.requirements === undefined ? {} : { requirements: profile.requirements }),
    ...(profile.modules === undefined ? {} : { modules: profile.modules }),
    ...(profile.environments === undefined ? {} : { environments: profile.environments }),
    ...(profile.workflows === undefined ? {} : { workflows: profile.workflows }),
    ...(profile.sources === undefined ? {} : { sources: profile.sources }),
    updatedAt: profile.updatedAt,
  };
}
