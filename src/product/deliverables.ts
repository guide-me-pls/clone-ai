/**
 * Deliverables are a product view over evidence the Kernel already recorded.
 *
 * The Journal is the source of truth: an artifact row names the run, step and
 * work order that produced a workspace-relative file. This module does not
 * copy files into a second store. It resolves those locators against the
 * current workspace, rejects paths that escape it, and returns a compact page
 * the desktop workbench can render.
 *
 * 成果是 Kernel 已经记录的证据之上的产品视图。
 *
 * Journal 是事实来源：一条 artifact 证据点名产出它的 Run、步骤与 WorkOrder，以及一个
 * 工作区相对路径。本模块不把文件复制到第二套存储；它把 locator 解析到当前工作区，拒绝
 * 逃逸工作区的路径，并返回桌面工作台可渲染的紧凑分页。
 */
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

import { forbiddenRoots, isForbiddenPath, scopeCovers, type Scope } from "../authority/scope.ts";
import type { JournalEvent } from "../core/contracts.ts";

export type DeliverableKind = "document" | "image" | "video" | "code" | "data" | "archive" | "other";

export interface DeliverableEvidence {
  id: string;
  runId: string;
  stepId: string;
  workOrderId?: string;
  producedBy?: string;
  summary: string;
  locator: string;
  createdAt: string;
}

export interface CollectedDeliverable extends DeliverableEvidence {
  count: number;
  runIds: string[];
  evidenceIds: string[];
}

export interface Deliverable {
  id: string;
  /** Workspace-relative POSIX path, safe to show and copy. 工作区相对 POSIX 路径，可安全显示与复制。 */
  path: string;
  /** Absolute path for the native "reveal in Finder" action. 供原生“在 Finder 中显示”动作使用的绝对路径。 */
  absolutePath: string;
  title: string;
  summary: string;
  kind: DeliverableKind;
  extension: string;
  sizeBytes: number | null;
  modifiedAt: string | null;
  exists: boolean;
  previewable: boolean;
  image: boolean;
  runId: string;
  runIds: string[];
  conversationId?: string;
  stepId: string;
  workOrderId?: string;
  producedBy?: string;
  createdAt: string;
  evidenceIds: string[];
  count: number;
}

/** The list projection omits the absolute path; only the authenticated preview carries it. 列表投影省略绝对路径；只有认证预览携带它。 */
export type PublicDeliverable = Omit<Deliverable, "absolutePath">;

export interface DeliverableQuery {
  query?: string;
  kind?: DeliverableKind | "all";
  limit?: number;
  offset?: number;
}

export interface DeliverablePage {
  generatedAt: string;
  items: PublicDeliverable[];
  total: number;
  counts: Record<DeliverableKind | "all", number>;
}

export interface DeliverablePreview {
  id: string;
  path: string;
  absolutePath: string;
  kind: DeliverableKind;
  mimeType: string;
  text?: string;
  dataUrl?: string;
  truncated: boolean;
  sizeBytes: number;
  modifiedAt: string | null;
}

export interface DeliverableOptions {
  workspaceRoot?: string;
  runTitles?: ReadonlyMap<string, string>;
  conversationByRun?: ReadonlyMap<string, string>;
  /** Only collect evidence produced by these runs; omitted means every run in the journal. 只收集这些 Run 产出的证据；省略表示 Journal 中的全部 Run。 */
  runIds?: ReadonlySet<string>;
  maxPreviewBytes?: number;
}

const TEXT_EXTENSIONS = new Set([
  "md", "markdown", "mdx", "txt", "text", "log", "rtf",
  "json", "jsonl", "ndjson", "csv", "tsv", "yaml", "yml", "toml", "xml",
  "html", "htm", "css", "scss", "less",
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte",
  "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php",
  "sh", "bash", "zsh", "sql", "graphql", "proto", "diff", "patch",
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tif", "tiff", "heic"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "m4v", "avi", "mkv"]);
const DOCUMENT_EXTENSIONS = new Set([
  "pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "pages", "key", "numbers",
  "md", "markdown", "mdx", "txt", "text", "log", "rtf",
]);
const DATA_EXTENSIONS = new Set(["json", "jsonl", "ndjson", "csv", "tsv", "yaml", "yml", "toml", "xml", "sqlite", "db"]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const CODE_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte",
  "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php",
  "sh", "bash", "zsh", "sql", "graphql", "proto", "html", "htm", "css", "scss", "less",
]);

const MIME_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  yaml: "text/yaml",
  yml: "text/yaml",
  toml: "text/toml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  scss: "text/x-scss",
  less: "text/x-less",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  jsx: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  py: "text/x-python",
  rb: "text/x-ruby",
  go: "text/x-go",
  rs: "text/x-rust",
  java: "text/x-java",
  kt: "text/x-kotlin",
  swift: "text/x-swift",
  c: "text/x-c",
  h: "text/x-c",
  cpp: "text/x-c++",
  hpp: "text/x-c++",
  cs: "text/x-csharp",
  php: "text/x-php",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  sql: "text/x-sql",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
  avi: "video/x-msvideo",
  mkv: "video/x-matroska",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/gzip",
};

const DEFAULT_PREVIEW_BYTES = 64 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_PREVIEW_BYTES = 25 * 1024 * 1024;
const PROTECTED_INODE_CACHE_MS = 60_000;
const PROTECTED_INODE_LIMIT = 5_000;
const protectedInodeCache = new Map<string, { expiresAt: number; inodes: Set<string> }>();

/**
 * Resolve a locator against the workspace without ever returning a path that
 * escapes it. This is lexical only; callers that touch the filesystem must
 * still call `realpath` and re-check, because a symlink can point outside.
 *
 * 把 locator 解析到工作区，绝不返回逃逸工作区的路径。这里只做词法检查；真正访问文件系统的
 * 调用方仍必须调用 `realpath` 并复检，因为符号链接可以指向外部。
 */
export function safeWorkspacePath(root: string, locator: string): { absolutePath: string; relativePath: string } | undefined {
  if (locator.length === 0 || locator.includes("\0")) return undefined;
  // The contract is a workspace-relative locator. Absolute paths and URI
  // schemes are not relative; accepting them would let a Journal row name an
  // arbitrary file or turn `https://…` into a surprising `https:/…` path.
  // 契约是工作区相对 locator。绝对路径与 URI scheme 都不是相对路径；接受它们会让
  // Journal 行点名任意文件，或把 `https://…` 变成意外的 `https:/…` 路径。
  if (isAbsolute(locator) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(locator)) return undefined;
  const resolvedRoot = resolve(root);
  // With the machine root as the workspace, containment alone would authorize
  // every readable file. A concrete project folder (or an isolated workspace)
  // is required; the owner's home is not a deliverable root.
  // 以机器根为工作区时，仅靠包含关系会授权所有可读文件。必须给出具体项目目录（或隔离
  // 工作区）；所有者家目录不是成果根。
  if (resolvedRoot === "/" || resolvedRoot === resolve(homedir())) return undefined;
  return pathInsideWorkspace(resolvedRoot, resolve(resolvedRoot, locator));
}

/**
 * Check an already-absolute path against a root. This is the post-`realpath`
 * half of the path gate; it deliberately accepts an absolute path because the
 * caller has already resolved a relative locator.
 *
 * 用根目录检查一个已经是绝对路径的路径。这是路径闸门的 `realpath` 之后那一半；它刻意
 * 接受绝对路径，因为调用方已经解析过相对 locator。
 */
export function pathInsideWorkspace(root: string, absolutePath: string): { absolutePath: string; relativePath: string } | undefined {
  const resolvedRoot = resolve(root);
  const resolved = resolve(absolutePath);
  const relativePath = relative(resolvedRoot, resolved);
  if (relativePath.length === 0 || relativePath.startsWith("..") || isAbsolute(relativePath)) return undefined;
  return { absolutePath: resolved, relativePath: relativePath.split(sep).join("/") };
}

/** Classify a file by extension. 按扩展名分类文件。 */
export function deliverableKind(path: string): DeliverableKind {
  const extension = extensionOf(path);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "document";
  if (ARCHIVE_EXTENSIONS.has(extension)) return "archive";
  if (DATA_EXTENSIONS.has(extension)) return "data";
  if (CODE_EXTENSIONS.has(extension)) return "code";
  return "other";
}

/** True when the file can be shown as text in the workbench. 文件能否在工作台按文本显示。 */
export function isTextDeliverable(path: string): boolean {
  return TEXT_EXTENSIONS.has(extensionOf(path));
}

/** True when the file can be shown as an image. 文件能否按图片显示。 */
export function isImageDeliverable(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(path));
}

/** True when the file can be shown as a video. 文件能否按视频显示。 */
export function isVideoDeliverable(path: string): boolean {
  return VIDEO_EXTENSIONS.has(extensionOf(path));
}

/** MIME type for the preview response. 预览响应的 MIME 类型。 */
export function deliverableMimeType(path: string): string {
  return MIME_TYPES[extensionOf(path)] ?? "application/octet-stream";
}

/**
 * Collect artifact evidence without touching the filesystem. The result is
 * deduplicated by workspace-relative path and keeps the newest evidence row,
 * while aggregating every run and evidence id that touched the same file.
 *
 * 不访问文件系统，收集 artifact 证据。结果按工作区相对路径去重，保留最新证据行，同时聚合
 * 所有触碰过同一文件的 Run 与证据 id。
 */
export function collectDeliverableEvidence(
  events: readonly JournalEvent[],
  options: Pick<DeliverableOptions, "workspaceRoot" | "runTitles" | "conversationByRun" | "runIds"> = {},
): CollectedDeliverable[] {
  const workspaceRoot = options.workspaceRoot;
  if (workspaceRoot === undefined || workspaceRoot.trim().length === 0) return [];
  const stepScopes = collectStepScopes(events, options.runIds);
  const byPath = new Map<string, CollectedDeliverable & { runIdSet: Set<string> }>();
  for (const event of events) {
    if (event.type !== "evidence.recorded") continue;
    const payload = asRecord(event.payload);
    if (payload.kind !== "artifact") continue;
    const runId = typeof payload.runId === "string" && payload.runId.length > 0
      ? payload.runId
      : event.runId ?? "";
    if (runId.length === 0) continue;
    if (options.runIds !== undefined && !options.runIds.has(runId)) continue;
    const locator = typeof payload.locator === "string" ? payload.locator.trim() : "";
    if (locator.length === 0) continue;
    const safe = safeWorkspacePath(workspaceRoot, locator);
    if (safe === undefined) continue;
    const step = stepScopes.get(`${typeof payload.runId === "string" ? payload.runId : event.runId ?? ""}:${typeof payload.stepId === "string" ? payload.stepId : ""}`);
    if (!artifactWithinStepScope(step, safe.absolutePath)) continue;
    const id = typeof payload.id === "string" && payload.id.length > 0 ? payload.id : `${event.runId ?? "run"}:${event.occurredAt}:${safe.relativePath}`;
    const evidence: DeliverableEvidence = {
      id,
      runId,
      stepId: typeof payload.stepId === "string" ? payload.stepId : "",
      ...(typeof payload.workOrderId === "string" && payload.workOrderId.length > 0 ? { workOrderId: payload.workOrderId } : {}),
      ...(typeof payload.producedBy === "string" && payload.producedBy.length > 0 ? { producedBy: payload.producedBy } : {}),
      summary: typeof payload.summary === "string" ? payload.summary : "",
      locator: safe.relativePath,
      createdAt: typeof payload.createdAt === "string" && payload.createdAt.length > 0 ? payload.createdAt : event.occurredAt,
    };
    const previous = byPath.get(safe.relativePath);
    if (previous === undefined) {
      byPath.set(safe.relativePath, { ...evidence, count: 1, runIds: [runId], runIdSet: new Set([runId]), evidenceIds: [id] });
      continue;
    }
    previous.count += 1;
    previous.runIdSet.add(runId);
    previous.runIds = [...previous.runIdSet];
    previous.evidenceIds.push(id);
    if (timeValue(evidence.createdAt, event.occurredAt) >= timeValue(previous.createdAt, event.occurredAt)) {
      byPath.set(safe.relativePath, {
        ...evidence,
        count: previous.count,
        runIds: [...previous.runIdSet],
        runIdSet: previous.runIdSet,
        evidenceIds: previous.evidenceIds,
      });
    }
  }
  return [...byPath.values()]
    .map(({ runIdSet: _runIdSet, ...evidence }) => evidence)
    .sort((left, right) => timeValue(right.createdAt, right.createdAt) - timeValue(left.createdAt, left.createdAt));
}

/**
 * Build a deliverable page from Journal evidence. Each locator is resolved
 * against the workspace twice: lexically, then after `realpath`, so a symlink
 * cannot turn a safe-looking relative path into an out-of-workspace read.
 *
 * 从 Journal 证据构建成果分页。每个 locator 都在工作区上解析两次：先词法，再 `realpath`，
 * 因此符号链接不能把看似安全的相对路径变成工作区外读取。
 */
export async function buildDeliverablePage(
  events: readonly JournalEvent[],
  options: DeliverableOptions & DeliverableQuery = {},
): Promise<DeliverablePage> {
  const evidence = collectDeliverableEvidence(events, options);
  const described: Deliverable[] = [];
  const byAbsolutePath = new Map<string, Deliverable>();
  for (const item of evidence) {
    const deliverable = await describeDeliverable(item, options);
    if (deliverable === undefined) continue;
    const previous = byAbsolutePath.get(deliverable.absolutePath);
    if (previous !== undefined) {
      previous.count += deliverable.count;
      previous.runIds = [...new Set([...previous.runIds, ...deliverable.runIds])];
      previous.evidenceIds = [...new Set([...previous.evidenceIds, ...deliverable.evidenceIds])];
      continue;
    }
    byAbsolutePath.set(deliverable.absolutePath, deliverable);
    described.push(deliverable);
  }
  const query = options.query?.trim().toLocaleLowerCase() ?? "";
  const filtered = query.length === 0
    ? described
    : described.filter((item) => [item.path, item.title, item.summary].some((value) => value.toLocaleLowerCase().includes(query)));
  const counts = countKinds(filtered);
  const kind = options.kind ?? "all";
  const matching = kind === "all" ? filtered : filtered.filter((item) => item.kind === kind);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  return {
    generatedAt: new Date().toISOString(),
    items: matching.slice(offset, offset + limit).map(({ absolutePath: _absolutePath, ...item }) => item),
    total: matching.length,
    counts,
  };
}

/**
 * Read a bounded preview. Text is capped; images are returned as data URLs only
 * under 5 MB and videos only under 25 MB; every other binary is metadata only.
 * The path is re-checked after `realpath` before any bytes are read.
 *
 * 读取有界预览。文本有上限；图片仅在 5 MB 以下、视频仅在 25 MB 以下返回 data URL；
 * 其他二进制只返回元数据。读取任何字节前都会在 `realpath` 后复检路径。
 */
export async function readDeliverablePreview(
  workspaceRoot: string,
  evidence: Pick<DeliverableEvidence, "id" | "locator">,
  maxPreviewBytes = DEFAULT_PREVIEW_BYTES,
): Promise<DeliverablePreview | undefined> {
  const safe = safeWorkspacePath(workspaceRoot, evidence.locator);
  if (safe === undefined) return undefined;
  const realRoot = await concreteWorkspaceRoot(workspaceRoot);
  if (realRoot === undefined) return undefined;
  let real: string;
  try {
    real = await realpath(safe.absolutePath);
  } catch {
    return undefined;
  }
  const realSafe = pathInsideWorkspace(realRoot, real);
  if (realSafe === undefined) return undefined;
  if (isForbiddenPath(realSafe.absolutePath)) return undefined;
  let info;
  try {
    info = await stat(realSafe.absolutePath);
  } catch {
    return undefined;
  }
  if (!info.isFile()) return undefined;
  const protectedSet = await protectedInodes(homedir());
  if (protectedSet.has(`${info.dev}:${info.ino}`)) return undefined;
  const kind = deliverableKind(realSafe.relativePath);
  const mimeType = deliverableMimeType(realSafe.relativePath);
  const modifiedAt = info.mtime.toISOString();
  const inlineLimit = isImageDeliverable(realSafe.relativePath)
    ? MAX_IMAGE_PREVIEW_BYTES
    : isVideoDeliverable(realSafe.relativePath)
      ? MAX_VIDEO_PREVIEW_BYTES
      : undefined;
  if (inlineLimit !== undefined && info.size <= inlineLimit) {
    try {
      const bytes = await readBounded(realSafe.absolutePath, inlineLimit, info);
      if (bytes.length <= inlineLimit) {
        return {
          id: evidence.id,
          path: realSafe.relativePath,
          absolutePath: realSafe.absolutePath,
          kind,
          mimeType,
          dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
          truncated: false,
          sizeBytes: info.size,
          modifiedAt,
        };
      }
    } catch {
      return undefined;
    }
  }
  if (!isTextDeliverable(realSafe.relativePath)) {
    return {
      id: evidence.id,
      path: realSafe.relativePath,
      absolutePath: realSafe.absolutePath,
      kind,
      mimeType,
      truncated: false,
      sizeBytes: info.size,
      modifiedAt,
    };
  }
  const cap = Math.max(1, Math.min(MAX_IMAGE_PREVIEW_BYTES, Math.trunc(maxPreviewBytes)));
  let bytes: Buffer;
  try {
    bytes = await readBounded(realSafe.absolutePath, cap, info);
  } catch {
    return undefined;
  }
  const truncated = bytes.length > cap;
  const slice = bytes.subarray(0, cap);
  if (looksBinary(slice)) {
    return {
      id: evidence.id,
      path: realSafe.relativePath,
      absolutePath: realSafe.absolutePath,
      kind,
      mimeType: "application/octet-stream",
      truncated,
      sizeBytes: info.size,
      modifiedAt,
    };
  }
  return {
    id: evidence.id,
    path: realSafe.relativePath,
    absolutePath: realSafe.absolutePath,
    kind,
    mimeType,
    text: new TextDecoder("utf-8", { fatal: false }).decode(slice),
    truncated,
    sizeBytes: info.size,
    modifiedAt,
  };
}

async function describeDeliverable(evidence: CollectedDeliverable, options: DeliverableOptions): Promise<Deliverable | undefined> {
  const workspaceRoot = options.workspaceRoot;
  if (workspaceRoot === undefined) return undefined;
  const safe = safeWorkspacePath(workspaceRoot, evidence.locator);
  if (safe === undefined) return undefined;
  const realRoot = await concreteWorkspaceRoot(workspaceRoot);
  if (realRoot === undefined) return undefined;
  let info;
  let real: string;
  try {
    real = await realpath(safe.absolutePath);
    const realSafe = pathInsideWorkspace(realRoot, real);
    if (realSafe === undefined) return undefined;
    if (isForbiddenPath(realSafe.absolutePath)) return undefined;
    info = await stat(realSafe.absolutePath);
    if (!info.isFile()) return undefined;
  } catch {
    return {
      id: evidence.id,
      path: safe.relativePath,
      absolutePath: safe.absolutePath,
      title: titleFor(evidence, options),
      summary: redactAbsolutePaths(evidence.summary),
      kind: deliverableKind(safe.relativePath),
      extension: extensionOf(safe.relativePath),
      sizeBytes: null,
      modifiedAt: null,
      exists: false,
      previewable: false,
      image: false,
      runId: evidence.runId,
      runIds: evidence.runIds,
      ...(options.conversationByRun?.get(evidence.runId) === undefined ? {} : { conversationId: options.conversationByRun.get(evidence.runId) }),
      stepId: evidence.stepId,
      ...(evidence.workOrderId === undefined ? {} : { workOrderId: evidence.workOrderId }),
      ...(evidence.producedBy === undefined ? {} : { producedBy: evidence.producedBy }),
      createdAt: evidence.createdAt,
      evidenceIds: evidence.evidenceIds,
      count: evidence.count,
    };
  }
  const kind = deliverableKind(safe.relativePath);
  return {
    id: evidence.id,
    path: safe.relativePath,
    absolutePath: safe.absolutePath,
    title: titleFor(evidence, options),
    summary: redactAbsolutePaths(evidence.summary),
    kind,
    extension: extensionOf(safe.relativePath),
    sizeBytes: info.size,
    modifiedAt: info.mtime.toISOString(),
    exists: true,
    previewable: isTextDeliverable(safe.relativePath) || isImageDeliverable(safe.relativePath) || isVideoDeliverable(safe.relativePath),
    image: isImageDeliverable(safe.relativePath),
    runId: evidence.runId,
    runIds: evidence.runIds,
    ...(options.conversationByRun?.get(evidence.runId) === undefined ? {} : { conversationId: options.conversationByRun.get(evidence.runId) }),
    stepId: evidence.stepId,
    ...(evidence.workOrderId === undefined ? {} : { workOrderId: evidence.workOrderId }),
    ...(evidence.producedBy === undefined ? {} : { producedBy: evidence.producedBy }),
    createdAt: evidence.createdAt,
    evidenceIds: evidence.evidenceIds,
    count: evidence.count,
  };
}

function titleFor(evidence: DeliverableEvidence, options: DeliverableOptions): string {
  const runTitle = options.runTitles?.get(evidence.runId)?.trim();
  if (runTitle !== undefined && runTitle.length > 0) return redactAbsolutePaths(runTitle);
  const base = evidence.locator.split("/").filter(Boolean).at(-1);
  return redactAbsolutePaths(base === undefined || base.length === 0 ? evidence.locator : base);
}

function countKinds(items: readonly Deliverable[]): Record<DeliverableKind | "all", number> {
  const counts: Record<DeliverableKind | "all", number> = {
    all: items.length,
    document: 0,
    image: 0,
    video: 0,
    code: 0,
    data: 0,
    archive: 0,
    other: 0,
  };
  for (const item of items) counts[item.kind] += 1;
  return counts;
}

function extensionOf(path: string): string {
  return extname(path).replace(/^\./, "").toLocaleLowerCase();
}

function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 8_192));
  for (const byte of sample) {
    if (byte === 0) return true;
  }
  return false;
}

function redactAbsolutePaths(value: string): string {
  return value
    .replace(/(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|\/private\/[^\s]+|\/var\/[^\s]+|\/tmp\/[^\s]+|[A-Za-z]:\\[^\s]+)/g, "<path>")
    .replaceAll(homedir(), "~");
}

async function readBounded(path: string, maxBytes: number, expected: { dev: number | bigint; ino: number | bigint }): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    // A regular file with one link is the only thing a deliverable preview may
    // read. A hardlink can point at a protected file, and a FIFO/device can
    // block or stream forever.
    // 成果预览只能读取只有一个链接的普通文件。硬链接可能指向受保护文件，FIFO/设备可能
    // 永久阻塞或无限流式输出。
    if (!info.isFile() || info.nlink !== 1) throw new Error("Deliverable preview requires a regular file.");
    if (info.dev !== expected.dev || info.ino !== expected.ino) {
      throw new Error("Deliverable preview changed between check and read.");
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Inodes under the owner's protected roots. A hardlink can carry a protected
 * file's bytes under a workspace path; checking the inode catches that even
 * after the original link is removed. The walk is bounded and cached because
 * browser profiles can be large.
 *
 * 所有者受保护根下的 inode。硬链接可以把受保护文件的字节带到工作区路径下；检查 inode
 * 能在原链接被删除后仍抓住它。浏览器档案可能很大，因此遍历有上限并缓存。
 */
export async function protectedInodes(home = homedir()): Promise<Set<string>> {
  const cached = protectedInodeCache.get(home);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.inodes;
  const inodes = new Set<string>();
  let visited = 0;
  const walk = async (directory: string): Promise<void> => {
    if (visited >= PROTECTED_INODE_LIMIT) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= PROTECTED_INODE_LIMIT) return;
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (["Cache", "Code Cache", "GPUCache", "node_modules"].includes(entry.name)) continue;
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await lstat(path);
        inodes.add(`${info.dev}:${info.ino}`);
        visited += 1;
      } catch {
        // A file that vanished during the walk is not a protected inode.
        // 遍历期间消失的文件不是受保护 inode。
      }
    }
  };
  for (const root of forbiddenRoots(home)) await walk(root);
  protectedInodeCache.set(home, { expiresAt: Date.now() + PROTECTED_INODE_CACHE_MS, inodes });
  return inodes;
}

async function concreteWorkspaceRoot(root: string): Promise<string | undefined> {
  const realRoot = await realpath(root).catch(() => resolve(root));
  const realHome = await realpath(homedir()).catch(() => resolve(homedir()));
  if (realRoot === "/" || realRoot === realHome) return undefined;
  return realRoot;
}

function timeValue(value: string, fallback: string): number {
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  const fallbackParsed = Date.parse(fallback);
  return Number.isFinite(fallbackParsed) ? fallbackParsed : 0;
}

interface StepScope {
  scopes?: Scope[];
}

/**
 * Artifact evidence is a claim until the producing step's write scope covers
 * it. A fabricated or buggy locator must not turn the workbench into a read
 * capability outside the step's authority.
 *
 * 在产出步骤的写 Scope 覆盖之前，artifact 证据只是声明。伪造或错误的 locator 不能把
 * 工作台变成步骤权限之外的读取能力。
 */
function collectStepScopes(events: readonly JournalEvent[], runIds?: ReadonlySet<string>): Map<string, StepScope> {
  const byRunStep = new Map<string, StepScope>();
  for (const event of events) {
    if (event.type !== "plan.created") continue;
    const payload = asRecord(event.payload);
    const keyRunId = typeof payload.runId === "string" ? payload.runId : event.runId;
    if (keyRunId === undefined) continue;
    const scopeRunId = typeof payload.runId === "string" && payload.runId.length > 0 ? payload.runId : event.runId;
    if (runIds !== undefined && (scopeRunId === undefined || !runIds.has(scopeRunId))) continue;
    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    for (const raw of steps) {
      const step = asRecord(raw);
      const id = typeof step.id === "string" ? step.id : "";
      if (id.length === 0) continue;
      const scopes = Array.isArray(step.scopes)
        ? step.scopes.filter((scope): scope is Scope => {
            const candidate = asRecord(scope);
            return candidate.domain === "files"
              && (candidate.access === "read" || candidate.access === "write" || candidate.access === "exec")
              && typeof candidate.resource === "string";
          }).map((scope) => scope as Scope)
        : undefined;
      byRunStep.set(`${keyRunId}:${id}`, {
        ...(scopes === undefined ? {} : { scopes }),
      });
    }
  }
  return byRunStep;
}

function artifactWithinStepScope(step: StepScope | undefined, artifactPath: string): boolean {
  if (step === undefined) return false;
  const wanted: Scope = { domain: "files", access: "write", resource: artifactPath };
  return (step.scopes ?? []).some((scope) => scope.domain === "files" && scope.access === "write" && scopeCovers(scope, wanted));
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
