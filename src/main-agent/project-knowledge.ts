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
export const PROJECT_KNOWLEDGE_STALE_DAYS = 14;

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

export interface ProjectExperienceEvidence {
  id: string;
  kind: "artifact" | "tool_result" | "receipt" | "test" | "observation";
  summary: string;
  locator?: string;
}

/**
 * One terminal Run that belongs to this project. The collector derives these
 * from Clone AI's own Journal, so the dossier learns from work the Agent
 * actually performed rather than from a hand-authored seed.
 *
 * 属于该项目的一次已结束 Run。收集器从 Clone AI 自己的 Journal 生成这些记录，使画像
 * 从 Agent 实际完成的工作中学习，而不是依赖人工写入的种子。
 */
export interface ProjectExperienceKnowledge {
  runId: string;
  outcome: "completed" | "failed" | "cancelled";
  title?: string;
  objective: string;
  acceptanceCriteria?: string[];
  verification?: {
    passed: boolean;
    summary: string;
  };
  evidence?: ProjectExperienceEvidence[];
  recordedAt: string;
}

export interface ProjectKnowledgeProfile {
  version: 1;
  /**
   * Provenance is part of the trust boundary. A profile without this marker
   * is ignored, so an old hand-authored seed cannot silently become accepted
   * knowledge after this field is introduced.
   * 来源属于信任边界。没有该标记的画像会被忽略，避免旧的人工种子在这个字段引入后
   * 悄悄变成被接受的知识。
   */
  origin: "agent-distilled";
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
  experiences?: ProjectExperienceKnowledge[];
  learnedFromRunIds?: string[];
  updatedAt: string;
}

export interface ProjectKnowledgeDocument {
  version: 1;
  projects: ProjectKnowledgeProfile[];
}

export const PROJECT_KNOWLEDGE_SECTIONS = [
  "requirements",
  "modules",
  "environments",
  "workflows",
  "sources",
  "experiences",
] as const;

export type ProjectKnowledgeSection = typeof PROJECT_KNOWLEDGE_SECTIONS[number];

export interface ProjectKnowledgeIndex {
  origin: ProjectKnowledgeProfile["origin"];
  name: string;
  summary: string;
  frontend?: ProjectFrontendKnowledge;
  backend?: ProjectBackendKnowledge;
  learnedFromRunIds: string[];
  updatedAt: string;
  sections: Array<{ name: ProjectKnowledgeSection; count: number }>;
}

export interface ProjectKnowledgeSectionView {
  projectRoot: string;
  name: string;
  section: ProjectKnowledgeSection;
  offset: number;
  items: unknown[];
  total: number;
  omitted: number;
  nextOffset?: number;
  updatedAt: string;
}

/** Serialized item budget for one section read, below the Main Agent's 8,000-character tool result limit. 单次章节读取的条目预算，低于主 Agent 的 8,000 字符工具结果上限。 */
const PROJECT_KNOWLEDGE_SECTION_ITEM_CHARS = 7_000;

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

function normalizeExperienceEvidence(value: unknown, field: string): ProjectExperienceEvidence[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  if (value.length > 20) throw new Error(`${field} must have at most 20 entries.`);
  return value.map((entry, index) => {
    const item = record(entry, `${field}[${index}]`);
    const id = textValue(item.id, `${field}[${index}].id`, 160);
    const kind = textValue(item.kind, `${field}[${index}].kind`, 40);
    if (!["artifact", "tool_result", "receipt", "test", "observation"].includes(kind)) {
      throw new Error(`${field}[${index}].kind is not a supported evidence kind.`);
    }
    const summary = textValue(item.summary, `${field}[${index}].summary`, 800);
    const locator = optionalText(item.locator, `${field}[${index}].locator`, 800);
    return {
      id,
      kind: kind as ProjectExperienceEvidence["kind"],
      summary,
      ...(locator === undefined ? {} : { locator }),
    };
  });
}

function normalizeExperiences(value: unknown, field: string): ProjectExperienceKnowledge[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  if (value.length > 20) throw new Error(`${field} must have at most 20 entries.`);
  return value.map((entry, index) => {
    const item = record(entry, `${field}[${index}]`);
    const runId = textValue(item.runId, `${field}[${index}].runId`, 160);
    const outcome = textValue(item.outcome, `${field}[${index}].outcome`, 20);
    if (!["completed", "failed", "cancelled"].includes(outcome)) {
      throw new Error(`${field}[${index}].outcome must be completed, failed or cancelled.`);
    }
    const title = optionalText(item.title, `${field}[${index}].title`, 300);
    const objective = textValue(item.objective, `${field}[${index}].objective`, 1_000);
    const acceptanceCriteria = textList(item.acceptanceCriteria, `${field}[${index}].acceptanceCriteria`, 20, 600);
    const recordedAt = textValue(item.recordedAt, `${field}[${index}].recordedAt`, 80);
    if (Number.isNaN(Date.parse(recordedAt))) throw new Error(`${field}[${index}].recordedAt must be an ISO date.`);
    let verification: ProjectExperienceKnowledge["verification"];
    if (item.verification !== undefined) {
      const verificationValue = record(item.verification, `${field}[${index}].verification`);
      if (typeof verificationValue.passed !== "boolean") throw new Error(`${field}[${index}].verification.passed must be a boolean.`);
      verification = {
        passed: verificationValue.passed,
        summary: textValue(verificationValue.summary, `${field}[${index}].verification.summary`, 1_200),
      };
    }
    const evidence = normalizeExperienceEvidence(item.evidence, `${field}[${index}].evidence`);
    return {
      runId,
      outcome: outcome as ProjectExperienceKnowledge["outcome"],
      ...(title === undefined ? {} : { title }),
      objective,
      ...(acceptanceCriteria === undefined ? {} : { acceptanceCriteria }),
      ...(verification === undefined ? {} : { verification }),
      ...(evidence === undefined ? {} : { evidence }),
      recordedAt,
    };
  });
}

/** Validate and normalize one stored profile. 校验并规范化一条持久项目画像。 */
export function normalizeProjectKnowledgeProfile(value: unknown, field = "profile"): ProjectKnowledgeProfile {
  const object = record(value, field);
  if (object.version !== 1) throw new Error(`${field}.version must be 1.`);
  if (object.origin !== "agent-distilled") throw new Error(`${field}.origin must be agent-distilled.`);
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
  const experiences = normalizeExperiences(object.experiences, `${field}.experiences`);
  const learnedFromRunIds = textList(object.learnedFromRunIds, `${field}.learnedFromRunIds`, 20, 160);
  if (learnedFromRunIds !== undefined && experiences !== undefined) {
    const known = new Set(experiences.map((experience) => experience.runId));
    const unsupported = learnedFromRunIds.filter((runId) => !known.has(runId));
    if (unsupported.length > 0) throw new Error(`${field}.learnedFromRunIds contains a Run with no experience record.`);
  }
  return {
    version: 1,
    origin: "agent-distilled",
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
    ...(experiences === undefined ? {} : { experiences }),
    ...(learnedFromRunIds === undefined ? {} : { learnedFromRunIds }),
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
  if (raw !== undefined) {
    try {
      existing = normalizeProjectKnowledgeDocument(raw).projects;
    } catch {
      // A legacy or malformed seed cannot block the Agent from replacing it
      // with newly distilled, provenance-bearing knowledge.
      // 旧版或损坏的种子不能阻止 Agent 用新提炼、带来源的知识替换它。
      existing = [];
    }
  }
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

function viewText(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/**
 * The compact dossier carried by discovery results. It names where the project
 * is and what can be read; the facts themselves are fetched one section at a
 * time so one profile cannot exceed a tool result budget.
 *
 * 发现结果携带的紧凑画像索引。它说明项目在哪里、有哪些内容可读；事实本身按章节读取，
 * 避免一份画像超过工具结果预算。
 */
export function projectKnowledgeIndex(profile: ProjectKnowledgeProfile): ProjectKnowledgeIndex {
  const sectionCount = (name: ProjectKnowledgeSection): number => {
    switch (name) {
      case "requirements": return profile.requirements?.length ?? 0;
      case "modules": return profile.modules?.length ?? 0;
      case "environments": return profile.environments?.length ?? 0;
      case "workflows": return profile.workflows?.length ?? 0;
      case "sources": return profile.sources?.length ?? 0;
      case "experiences": return profile.experiences?.length ?? 0;
    }
  };
  return {
    origin: profile.origin,
    name: profile.name,
    summary: viewText(profile.summary, 400),
    ...(profile.frontend === undefined ? {} : {
      frontend: {
        ...(profile.frontend.name === undefined ? {} : { name: viewText(profile.frontend.name, 120) }),
        ...(profile.frontend.path === undefined ? {} : { path: profile.frontend.path }),
      },
    }),
    ...(profile.backend === undefined ? {} : {
      backend: {
        ...(profile.backend.path === undefined ? {} : { path: profile.backend.path }),
      },
    }),
    learnedFromRunIds: (profile.learnedFromRunIds ?? []).slice(0, 8),
    updatedAt: profile.updatedAt,
    sections: PROJECT_KNOWLEDGE_SECTIONS
      .map((name) => ({ name, count: sectionCount(name) }))
      .filter((section) => section.count > 0),
  };
}

function projectKnowledgeSectionItems(profile: ProjectKnowledgeProfile, section: ProjectKnowledgeSection): unknown[] {
  const boundedText = (value: string, limit: number): string => viewText(value, limit);
  switch (section) {
    case "requirements":
      return (profile.requirements ?? []).map((value) => boundedText(value, 600));
    case "modules":
      return (profile.modules ?? []).map((value) => boundedText(value, 500));
    case "environments":
      return (profile.environments ?? []).map((environment) => ({
        name: boundedText(environment.name, 160),
        url: environment.url,
        ...(environment.purpose === undefined ? {} : { purpose: boundedText(environment.purpose, 300) }),
        ...(environment.note === undefined ? {} : { note: boundedText(environment.note, 400) }),
      }));
    case "workflows":
      return (profile.workflows ?? []).map((value) => boundedText(value, 1_200));
    case "sources":
      return (profile.sources ?? []).map((source) => ({
        path: source.path,
        ...(source.note === undefined ? {} : { note: boundedText(source.note, 300) }),
      }));
    case "experiences":
      return (profile.experiences ?? []).map(({ evidence: _evidence, ...experience }) => ({
        ...experience,
        ...(experience.title === undefined ? {} : { title: boundedText(experience.title, 300) }),
        objective: boundedText(experience.objective, 500),
        ...(experience.acceptanceCriteria === undefined ? {} : {
          acceptanceCriteria: experience.acceptanceCriteria.slice(0, 5).map((value) => boundedText(value, 300)),
          ...(experience.acceptanceCriteria.length > 5 ? { acceptanceCriteriaOmitted: experience.acceptanceCriteria.length - 5 } : {}),
        }),
        ...(experience.verification === undefined ? {} : {
          verification: {
            passed: experience.verification.passed,
            summary: boundedText(experience.verification.summary, 500),
          },
        }),
        evidenceCount: _evidence?.length ?? 0,
      }));
  }
}

/** One bounded dossier section, paged by serialized item size. 按序列化条目大小分页的有界画像章节。 */
export function projectKnowledgeSectionView(
  profile: ProjectKnowledgeProfile,
  section: ProjectKnowledgeSection,
  offset = 0,
): ProjectKnowledgeSectionView {
  const allItems = projectKnowledgeSectionItems(profile, section);
  const requestedOffset = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const start = Math.min(requestedOffset, allItems.length);
  const items: unknown[] = [];
  let used = 0;
  for (const item of allItems.slice(start)) {
    const cost = JSON.stringify(item).length + 1;
    if (items.length > 0 && used + cost > PROJECT_KNOWLEDGE_SECTION_ITEM_CHARS) break;
    items.push(item);
    used += cost;
  }
  const next = start + items.length;
  return {
    projectRoot: profile.projectRoot,
    name: profile.name,
    section,
    offset: start,
    items,
    total: allItems.length,
    omitted: allItems.length - next,
    ...(next < allItems.length ? { nextOffset: next } : {}),
    updatedAt: profile.updatedAt,
  };
}
