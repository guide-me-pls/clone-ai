/**
 * Locate a named project from the owner's context without a fixed working
 * directory.
 *
 * Resolution is deliberately bounded and read-only: explicit paths first,
 * then the active real workspace, learned owner folders, a small set of common
 * workspace containers, and finally Spotlight when available. A normalized
 * exact project name wins over prefix or related names such as `_web`, and
 * conflicting matches are returned as candidates instead of guessed.
 *
 * 不依赖固定工作目录，从所有者上下文定位点名项目。
 *
 * 解析刻意有界且只读：显式路径优先，其次是当前真实工作区、已学会的所有者文件夹、
 * 少量常见工作容器，最后在可用时用 Spotlight。归一化后的精确项目名优先于 `_web` 之类的
 * 前缀或关联名；多个冲突匹配只作为候选返回，不自行猜测。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { canonicalPath, isForbiddenPath } from "../authority/scope.ts";
import { knownOwnerFolders } from "./known-folders.ts";
import {
  PROJECT_KNOWLEDGE_STALE_DAYS,
  projectKnowledgeForRoot,
  projectKnowledgeIndex,
  type ProjectKnowledgeProfile,
} from "./project-knowledge.ts";
import { isNoiseDirectoryName } from "./workspace-noise.ts";

const MAX_SCAN_DIRECTORIES = 4_000;
const MAX_SCAN_DEPTH = 3;
const SCAN_DEADLINE_MS = 2_000;
const SPOTLIGHT_TIMEOUT_MS = 3_000;
const MAX_CANDIDATES = 12;
const COMMON_WORKSPACE_ROOTS = ["work", "study", "Projects", "projects", "src", "code"];
const ABSOLUTE_PATH_PATTERN = /(?:^|[^\p{L}\p{N}_~])((?:~\/|\/)[\p{L}\p{N}\p{M}_./~+@%\-]+)/gu;
const QUOTED_PATH_PATTERN = /[`"“]([^`"”]+)[`"”]/g;
const NAME_TOKEN_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}_.-]{1,60}/gu;

export type ProjectMatchSource = "explicit" | "workspace" | "learned" | "common-root" | "spotlight";

export interface DiscoveredProject {
  projectRoot: string;
  name: string;
  isGit: boolean;
  source: ProjectMatchSource;
  score: number;
}

export interface DiscoverProjectsOptions {
  dataDirectory: string;
  /** The owner's request or task context. 所有者请求或任务上下文。 */
  query?: string;
  /** A project name or explicit path. 项目名或显式路径。 */
  project?: string;
  /** The turn's real workspace, when it has one. 本回合真实工作区，存在时使用。 */
  workspacePath?: string;
  /** Home-directory seam for tests. 测试用的 home 切口。 */
  home?: string;
  limit?: number;
  /** Exact-name directory search seam; undefined disables Spotlight for the call. 目录精确名搜索切口；undefined 表示不查 Spotlight。 */
  spotlight?: (name: string) => Promise<string[] | undefined>;
  /** Allow bounded common workspace roots when learned roots do not answer. 学习目录无结果时允许扫描常见工作根。 */
  commonRoots?: boolean;
}

export type ProjectResolution =
  | { kind: "resolved"; project: DiscoveredProject }
  | { kind: "ambiguous"; matches: DiscoveredProject[] }
  | { kind: "missing" };

interface CandidateRoot {
  path: string;
  source: "workspace" | "learned" | "common-root";
}

/** Normalize a project name across `-`, `_`, `.`, spaces and case. 跨连接符、空格和大小写归一化项目名。 */
export function normalizeProjectName(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function trimmedPath(value: string): string {
  return value
    .replace(/^[（(\[【"'`]+/, "")
    .replace(/[，。；：、！？!?;,.…)\]）】"'`]+$/, "")
    .trim();
}

function isPathLike(value: string): boolean {
  return isAbsolute(value) || value.startsWith("~/") || value.startsWith("./") || value.startsWith("../");
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function isGitMarker(path: string): boolean {
  return existsSync(join(path, ".git"));
}

function findEnclosingGitRoot(directory: string, home: string): string | undefined {
  let current = canonicalPath(directory, home);
  const homeRoot = canonicalPath(home, home);
  for (;;) {
    if (isGitMarker(current)) return current;
    const parent = dirname(current);
    if (parent === current || current === homeRoot || isForbiddenPath(parent, home)) return undefined;
    current = parent;
  }
}

function scoreName(name: string, targets: readonly string[], query: string): number {
  const normalized = normalizeProjectName(name);
  if (normalized.length < 2) return 0;
  let best = 0;
  for (const target of targets) {
    const wanted = normalizeProjectName(target);
    if (wanted.length < 2) continue;
    if (normalized === wanted) best = Math.max(best, 100);
    else if (normalized.startsWith(wanted)) best = Math.max(best, 78 - Math.min(24, normalized.length - wanted.length));
    else if (wanted.startsWith(normalized)) best = Math.max(best, 66 - Math.min(24, wanted.length - normalized.length));
    else if (normalized.includes(wanted)) best = Math.max(best, 56 - Math.min(24, normalized.length - wanted.length));
  }
  if (best > 0) return best;
  const normalizedQuery = normalizeProjectName(query);
  if (targets.length === 0 && normalized.length >= 3 && normalizedQuery.includes(normalized)) return 92;
  return 0;
}

function sourceRank(source: ProjectMatchSource): number {
  switch (source) {
    case "explicit": return 5;
    case "workspace": return 4;
    case "learned": return 3;
    case "common-root": return 2;
    case "spotlight": return 1;
  }
}

function dedupe(matches: readonly DiscoveredProject[]): DiscoveredProject[] {
  const byPath = new Map<string, DiscoveredProject>();
  for (const match of matches) {
    const previous = byPath.get(match.projectRoot);
    if (previous === undefined || match.score > previous.score
      || (match.score === previous.score && sourceRank(match.source) > sourceRank(previous.source))) {
      byPath.set(match.projectRoot, match);
    }
  }
  return [...byPath.values()].sort((left, right) => (
    right.score - left.score
    || sourceRank(right.source) - sourceRank(left.source)
    || left.projectRoot.length - right.projectRoot.length
    || left.projectRoot.localeCompare(right.projectRoot)
  ));
}

function extractProjectNames(query: string, project: string | undefined): string[] {
  const names = new Set<string>();
  if (project !== undefined && project.trim().length > 0 && !isPathLike(project.trim())) names.add(project.trim());
  for (const match of query.matchAll(QUOTED_PATH_PATTERN)) {
    const value = trimmedPath(match[1] ?? "");
    if (value.length > 0 && !isPathLike(value)) names.add(value);
  }
  for (const match of query.matchAll(NAME_TOKEN_PATTERN)) {
    const value = match[0].replace(/[.]+$/, "");
    if (/[-_]/.test(value) && !isPathLike(value)) names.add(value);
  }
  // Preserve longer names first so "doc_translate" is not reduced to "doc". 先保留更长的名称，避免把 doc_translate 缩成 doc。
  return [...names].filter((name) => normalizeProjectName(name).length >= 2);
}

function extractExplicitPaths(query: string, project: string | undefined, home: string): string[] {
  const found = new Set<string>();
  const add = (rawValue: string): void => {
    const raw = trimmedPath(rawValue);
    if (raw.length < 2) return;
    const expanded = raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
    if (!isAbsolute(expanded)) return;
    const canonical = canonicalPath(expanded, home);
    if (isForbiddenPath(canonical, home)) return;
    found.add(canonical);
  };
  if (project !== undefined && isPathLike(project.trim())) add(project.trim());
  for (const match of query.matchAll(QUOTED_PATH_PATTERN)) {
    if (isPathLike(match[1] ?? "")) add(match[1]!);
  }
  for (const match of query.matchAll(ABSOLUTE_PATH_PATTERN)) add(match[1]!);
  return [...found];
}

async function resolveExplicitPath(path: string, query: string, home: string): Promise<DiscoveredProject | undefined> {
  let target = path;
  try {
    const info = await stat(target);
    if (!info.isDirectory()) target = dirname(target);
    if (!(await directoryExists(target))) return undefined;
  } catch {
    return undefined;
  }
  const projectRoot = findEnclosingGitRoot(target, home) ?? canonicalPath(target, home);
  const isGit = isGitMarker(projectRoot);
  const name = basename(projectRoot);
  const targets = extractProjectNames(query, undefined);
  return {
    projectRoot,
    name,
    isGit,
    source: "explicit",
    score: Math.max(1000, 100 + scoreName(name, targets, query)),
  };
}

async function scanRoot(root: CandidateRoot, targets: readonly string[], query: string, home: string, matches: DiscoveredProject[]): Promise<void> {
  const started = Date.now();
  const queue: Array<{ directory: string; depth: number }> = [{ directory: root.path, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_SCAN_DIRECTORIES && Date.now() - started < SCAN_DEADLINE_MS) {
    const next = queue.shift();
    if (next === undefined) break;
    visited += 1;
    if (isForbiddenPath(next.directory, home)) continue;
    const name = basename(next.directory);
    const isGit = isGitMarker(next.directory);
    const score = scoreName(name, targets, query);
    if (score > 0 && (next.depth > 0 || isGit || root.source === "workspace")) {
      matches.push({
        projectRoot: canonicalPath(next.directory, home),
        name,
        isGit,
        source: root.source,
        score,
      });
      if (isGit) continue;
    }
    if (isGit) continue;
    if (next.depth >= MAX_SCAN_DEPTH) continue;
    let entries;
    try {
      entries = await readdir(next.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (isNoiseDirectoryName(entry.name)) continue;
      const child = join(next.directory, entry.name);
      if (isForbiddenPath(child, home)) continue;
      queue.push({ directory: child, depth: next.depth + 1 });
    }
  }
}

async function spotlightDirectoryMatches(name: string, home: string): Promise<string[] | undefined> {
  if (process.platform !== "darwin") return undefined;
  const raw = await new Promise<string[] | undefined>((resolvePromise) => {
    let child;
    try {
      child = spawn("mdfind", ["-name", name], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolvePromise(undefined);
      return;
    }
    let output = "";
    let settled = false;
    const finish = (value: string[] | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolvePromise(value);
    };
    const timer = setTimeout(() => finish(undefined), SPOTLIGHT_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < 1_000_000) output += chunk.toString("utf8");
    });
    child.on("error", () => finish(undefined));
    child.on("close", () => finish(output.split("\n").map((line) => line.trim()).filter(Boolean)));
  });
  if (raw === undefined) return undefined;
  const canonicalHome = canonicalPath(home, home);
  const result: string[] = [];
  for (const candidate of raw) {
    if (!isAbsolute(candidate)) continue;
    const canonical = canonicalPath(candidate, home);
    if (isForbiddenPath(canonical, home) || !(await directoryExists(canonical))) continue;
    const root = findEnclosingGitRoot(canonical, home);
    const resolved = root ?? canonical;
    if (canonical === canonicalHome || !(await directoryExists(resolved))) continue;
    if (!result.includes(resolved)) result.push(resolved);
    if (result.length >= MAX_CANDIDATES) break;
  }
  return result;
}

/**
 * Find bounded project candidates from context. This never writes and never
 * follows symlinks while scanning.
 * 从上下文查找有界的项目候选。不写入，扫描时也不跟随符号链接。
 */
export async function discoverProjects(options: DiscoverProjectsOptions): Promise<DiscoveredProject[]> {
  const home = options.home ?? homedir();
  const query = [options.project, options.query].filter((part): part is string => typeof part === "string" && part.trim().length > 0).join(" ");
  const targets = extractProjectNames(query, options.project);
  const matches: DiscoveredProject[] = [];

  for (const path of extractExplicitPaths(query, options.project, home)) {
    const resolved = await resolveExplicitPath(path, query, home);
    if (resolved !== undefined) matches.push(resolved);
  }

  const roots: CandidateRoot[] = [];
  const addRoot = (path: string, source: CandidateRoot["source"]): void => {
    const canonical = canonicalPath(path, home);
    if (canonical === "/" || canonical === canonicalPath(home, home) || isForbiddenPath(canonical, home)) return;
    if (roots.some((root) => root.path === canonical)) return;
    roots.push({ path: canonical, source });
  };
  if (options.workspacePath !== undefined) {
    const expanded = options.workspacePath.startsWith("~/")
      ? join(home, options.workspacePath.slice(2))
      : options.workspacePath;
    if (isAbsolute(expanded) && await directoryExists(expanded)) addRoot(expanded, "workspace");
  }
  const learned = await knownOwnerFolders(options.dataDirectory, {
    ...(options.home === undefined ? {} : { home }),
    ...(options.query === undefined ? {} : { query: options.query }),
    limit: 8,
  }).catch(() => []);
  for (const folder of learned) addRoot(folder.path, "learned");

  for (const root of roots) await scanRoot(root, targets, query, home, matches);

  const strongest = dedupe(matches);
  const needsFallback = strongest.length === 0 || strongest[0]!.score < 80;
  if (needsFallback && options.commonRoots !== false) {
    for (const name of COMMON_WORKSPACE_ROOTS) {
      const candidate = join(home, name);
      if (await directoryExists(candidate)) addRoot(candidate, "common-root");
      const root = roots.find((item) => item.path === canonicalPath(candidate, home) && item.source === "common-root");
      if (root !== undefined) await scanRoot(root, targets, query, home, matches);
    }
  }

  const hasStrongMatch = dedupe(matches).some((match) => match.score >= 80);
  if (!hasStrongMatch) {
    const searchNames = new Set<string>();
    if (options.project !== undefined && !isPathLike(options.project.trim())) searchNames.add(options.project.trim());
    for (const target of targets) searchNames.add(target);
    for (const name of [...searchNames].slice(0, 3)) {
      const found = options.spotlight === undefined
        ? await spotlightDirectoryMatches(name, home)
        : await options.spotlight(name);
      for (const path of found ?? []) {
        const canonical = canonicalPath(path, home);
        if (isForbiddenPath(canonical, home) || !(await directoryExists(canonical))) continue;
        const root = findEnclosingGitRoot(canonical, home) ?? canonical;
        const isGit = isGitMarker(root);
        const score = scoreName(basename(root), targets, query);
        if (score <= 0) continue;
        matches.push({ projectRoot: root, name: basename(root), isGit, source: "spotlight", score: Math.max(80, score) });
      }
    }
  }

  return dedupe(matches).slice(0, Math.max(1, Math.min(MAX_CANDIDATES, options.limit ?? MAX_CANDIDATES)));
}

/**
 * Resolve one unambiguous project. Weak or tied candidates are not guessed.
 * 解析唯一无歧义的项目。弱匹配或并列候选不进行猜测。
 */
export async function resolveDiscoveredProject(options: DiscoverProjectsOptions): Promise<ProjectResolution> {
  const matches = await discoverProjects(options);
  if (matches.length === 0) return { kind: "missing" };
  const top = matches[0]!;
  const second = matches[1];
  if (top.score >= 90 && (second === undefined || top.score - second.score >= 20)) {
    return { kind: "resolved", project: top };
  }
  if (top.score >= 100 && (second === undefined || second.score < top.score)) {
    return { kind: "resolved", project: top };
  }
  return { kind: "ambiguous", matches };
}

/** Render a compact list for the Main Agent tool result. 为 Main Agent 工具结果渲染简洁列表。 */
export function describeProjectMatches(
  matches: readonly DiscoveredProject[],
  knowledge: readonly ProjectKnowledgeProfile[] = [],
): string {
  if (matches.length === 0) {
    return "No project matched. Use search_history or ask the owner which directory or repository to use.";
  }
  const indexedRoot = [...matches]
    .sort((left, right) => right.score - left.score)
    .find((match) => projectKnowledgeForRoot(knowledge, match.projectRoot) !== undefined)?.projectRoot;
  return JSON.stringify({
    matches: matches.map((match) => {
      const profile = projectKnowledgeForRoot(knowledge, match.projectRoot);
      const stale = profile !== undefined
        && Date.now() - Date.parse(profile.updatedAt) > PROJECT_KNOWLEDGE_STALE_DAYS * 24 * 60 * 60 * 1_000;
      return {
        projectRoot: match.projectRoot,
        name: match.name,
        isGit: match.isGit,
        source: match.source,
        score: match.score,
        knowledgeStatus: profile === undefined ? "missing" : stale ? "stale" : "current",
        ...(profile === undefined || match.projectRoot !== indexedRoot ? {} : { projectKnowledge: projectKnowledgeIndex(profile) }),
      };
    }),
    note: matches.length === 1
      ? "One matching project was found. projectKnowledge is a compact index, not a permission. If knowledgeStatus is missing or stale, call refresh_project_knowledge; otherwise read only the needed section with read_project_knowledge and verify live code and environment details."
      : "Multiple or weak matches were found. Choose only if the owner's context clearly identifies one; otherwise ask or search history. Only the highest-scoring match with a dossier carries its compact projectKnowledge index; read any selected project's sections with read_project_knowledge. If knowledgeStatus is missing or stale, call refresh_project_knowledge for the selected project.",
  }, null, 2);
}
