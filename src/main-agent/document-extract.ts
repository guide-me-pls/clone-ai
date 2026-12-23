/**
 * Text extraction for PDF and .docx attachments.
 *
 * A PDF or Word file is a container, not text: the model cannot read the bytes,
 * and writing them into the workspace would create a second, ungoverned copy of
 * the owner's document. This module turns the file into plain text inside the
 * request, bounded by the same character budget as a text attachment. PDF text
 * comes from `unpdf` (a serverless PDF.js build); `.docx` is a ZIP of OOXML, so
 * a small reader over `node:zlib` is enough. No dependency is loaded until a
 * PDF actually arrives, and nothing is written to disk.
 *
 * PDF 与 .docx 附件的文本提取。
 *
 * PDF 或 Word 文件是容器而不是文本：模型读不了字节，把字节写进工作区又会制造所有者文档的
 * 第二份、不受治理的副本。本模块在请求内把文件变成纯文本，并与文本文档共用同一字符预算。
 * PDF 文本来自 `unpdf`（PDF.js 的 serverless 构建）；`.docx` 是 OOXML 的 ZIP，因此用
 * `node:zlib` 的小型读取器即可。只有 PDF 真正到达时才加载依赖，且不向磁盘写入任何内容。
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, extname, join, posix } from "node:path";
import { inflateRawSync } from "node:zlib";

import {
  DOCX_MIME_TYPE,
  DOC_MIME_TYPE,
  XLSX_MIME_TYPE,
  XLSM_MIME_TYPE,
  PPTX_MIME_TYPE,
  MAX_DOCUMENT_CHARACTERS,
  MAX_TOTAL_DOCUMENT_CHARACTERS,
  type BinaryDocumentAttachment,
  type DocumentAttachment,
} from "./attachments.ts";

/** Bound the CPU a single PDF can spend on page fan-out. 限制单个 PDF 在页级展开上的 CPU。 */
const MAX_PDF_PAGES = 300;
/** Bound one declared image so a malformed PDF cannot allocate gigabytes. 限制单张声明图片，避免畸形 PDF 分配巨量内存。 */
const MAX_IMAGE_BYTES = 16_777_216;
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;

export function binaryDocumentMime(name: string): string | undefined {
  switch (extname(name).toLowerCase()) {
    case ".pdf": return "application/pdf";
    case ".docx": return DOCX_MIME_TYPE;
    case ".doc": return DOC_MIME_TYPE;
    case ".xlsx": return XLSX_MIME_TYPE;
    case ".xlsm": return XLSM_MIME_TYPE;
    case ".pptx": return PPTX_MIME_TYPE;
    default: return undefined;
  }
}

export interface AttachmentReport {
  name: string;
  mimeType: string;
  /** Characters handed to the model after extraction and truncation. 提取与截断后交给模型的字符数。 */
  characters: number;
  truncated: boolean;
}

export type DocumentToolMode = "ocr-pdf" | "doc";
export type DocumentToolRunner = (mode: DocumentToolMode, bytes: Buffer) => Promise<string>;

export const DOCUMENT_HELPER_UNAVAILABLE_CODE = "document-helper-unavailable" as const;
export type BinaryExtractionFailureCode = typeof DOCUMENT_HELPER_UNAVAILABLE_CODE;

export type BinaryExtractionResult =
  | { ok: true; documents: DocumentAttachment[]; reports: AttachmentReport[] }
  | { ok: false; error: string; code?: BinaryExtractionFailureCode };

class DocumentHelperUnavailableError extends Error {
  readonly code = DOCUMENT_HELPER_UNAVAILABLE_CODE;
}

function helperUnavailableMessage(mode: DocumentToolMode): string {
  return mode === "ocr-pdf"
    ? "OCR needs the desktop app's document tool; open Clone AI and retry."
    : "Legacy .doc needs the desktop app's document tool; open Clone AI and retry.";
}

function isDocumentHelperUnavailable(error: unknown): boolean {
  if (error instanceof DocumentHelperUnavailableError) return true;
  if (typeof error !== "object" || error === null) return false;
  return (error as { code?: unknown }).code === DOCUMENT_HELPER_UNAVAILABLE_CODE;
}

type PdfModule = typeof import("unpdf");
let pdfModule: Promise<PdfModule> | undefined;

function loadPdfModule(): Promise<PdfModule> {
  pdfModule ??= import("unpdf");
  return pdfModule;
}

/**
 * The Swift helper ships next to the bundled Node, or is named by the shell
 * that started this process. A daemon started outside the app has neither; the
 * caller then gets a clear "needs the desktop app" error instead of a crash.
 * Swift 助手与打包的 Node 相邻，或由启动本进程的外壳指定。App 之外启动的守护进程
 * 两者都没有；调用方会得到明确的“需要桌面 App”错误，而不是崩溃。
 */
function resolveDocumentTool(): string | undefined {
  const configured = process.env.CLONE_AI_DOCUMENT_TOOL?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  const sibling = join(dirname(process.execPath), "CloneAIDocumentTool");
  try {
    accessSync(sibling, constants.X_OK);
    return sibling;
  } catch {
    return undefined;
  }
}

async function defaultRunDocumentTool(mode: DocumentToolMode, bytes: Buffer): Promise<string> {
  const tool = resolveDocumentTool();
  if (tool === undefined) {
    throw new DocumentHelperUnavailableError(helperUnavailableMessage(mode));
  }
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(tool, [mode], { stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) reject(error);
      else resolve(Buffer.concat(output).toString("utf8"));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("the document tool timed out"));
    }, 120_000);
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > 4_000_000) {
        child.kill("SIGKILL");
        finish(new Error("the document tool produced too much text"));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errors.length < 64) errors.push(chunk);
    });
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(code === "ENOENT" ? new DocumentHelperUnavailableError(helperUnavailableMessage(mode)) : error);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const detail = Buffer.concat(errors).toString("utf8").trim();
        finish(new Error(detail.length > 0 ? detail : `the document tool exited with ${code}`));
        return;
      }
      finish();
    });
    // A tool that exits early closes its stdin; EPIPE is its error, not ours.
    // 提前退出的助手会关闭 stdin；EPIPE 是它的错误，不是我们的。
    child.stdin.on("error", () => undefined);
    child.stdin.end(bytes);
  });
}

/**
 * Extracts every binary attachment, then applies the remaining document budget.
 * A longer document keeps its first `cap` characters and gains an explicit
 * marker; the caller learns the truncation through the report, so the interface
 * can tell the owner instead of silently shortening the file.
 * 提取所有二进制附件，再套用剩余的文档预算。超长文档保留前 `cap` 个字符并加上显式标记；
 * 调用方通过 report 得知截断，界面因此可以告诉所有者，而不是静默缩短文件。
 */
export async function extractBinaryDocuments(
  binaries: ReadonlyArray<BinaryDocumentAttachment>,
  options: { remainingCharacters?: number; runDocumentTool?: DocumentToolRunner } = {},
): Promise<BinaryExtractionResult> {
  const runDocumentTool = options.runDocumentTool ?? defaultRunDocumentTool;
  let remaining = Math.max(0, options.remainingCharacters ?? MAX_TOTAL_DOCUMENT_CHARACTERS);
  const documents: DocumentAttachment[] = [];
  const reports: AttachmentReport[] = [];
  for (const binary of binaries) {
    if (remaining <= 0) {
      return { ok: false, error: `The attachments together exceed ${MAX_TOTAL_DOCUMENT_CHARACTERS} characters.` };
    }
    const cap = Math.min(MAX_DOCUMENT_CHARACTERS, remaining);
    let extracted: { text: string; truncated: boolean };
    try {
      const bytes = Buffer.from(binary.data, "base64");
      if (binary.mimeType === DOC_MIME_TYPE) {
        extracted = { text: await runDocumentTool("doc", bytes), truncated: false };
      } else if (binary.mimeType === DOCX_MIME_TYPE) {
        extracted = extractDocxText(bytes);
      } else if (binary.mimeType === XLSX_MIME_TYPE || binary.mimeType === XLSM_MIME_TYPE) {
        extracted = { text: extractWorkbookText(bytes), truncated: false };
      } else if (binary.mimeType === PPTX_MIME_TYPE) {
        extracted = { text: extractPresentationText(bytes), truncated: false };
      } else {
        const pdf = await extractPdfText(bytes, cap + 1);
        extracted = normalizeExtractedText(pdf.text).length === 0
          ? { text: await runDocumentTool("ocr-pdf", bytes), truncated: false }
          : pdf;
      }
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return isDocumentHelperUnavailable(error)
        ? { ok: false, error: `${binary.name}: ${reason}`, code: DOCUMENT_HELPER_UNAVAILABLE_CODE }
        : { ok: false, error: `${binary.name}: ${reason}` };
    }
    const normalized = binary.mimeType === XLSX_MIME_TYPE || binary.mimeType === XLSM_MIME_TYPE || binary.mimeType === PPTX_MIME_TYPE
      ? extracted.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      : normalizeExtractedText(extracted.text);
    if (normalized.length === 0) {
      const hint = binary.mimeType === "application/pdf" ? " (OCR recognized nothing)" : "";
      return { ok: false, error: `${binary.name}: no extractable text was found${hint}.` };
    }
    const truncated = extracted.truncated || normalized.length > cap;
    const marker = `\n\n[… document truncated after ${cap} characters …]`;
    const text = truncated ? `${normalized.slice(0, cap)}${marker}` : normalized;
    remaining -= text.length;
    documents.push({
      type: "document",
      name: binary.name,
      mimeType: binary.mimeType,
      text,
      ...(truncated ? { truncated: true } : {}),
    });
    reports.push({
      name: binary.name,
      mimeType: binary.mimeType,
      characters: truncated ? cap : text.length,
      truncated,
    });
  }
  return { ok: true, documents, reports };
}

async function extractPdfText(bytes: Buffer, limit: number): Promise<{ text: string; truncated: boolean }> {
  const { getDocumentProxy } = await loadPdfModule();
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { maxImageSize: MAX_IMAGE_BYTES });
  try {
    const pageCount = Math.min(pdf.numPages, MAX_PDF_PAGES);
    const parts: string[] = [];
    let length = 0;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const pageText = content.items
          .map((item) => ("str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : ""))
          .join("")
          .replace(/[ \t]{2,}/g, " ")
          .replace(/[ \t]+\n/g, "\n")
          .trim();
        if (pageText.length > 0) {
          parts.push(pageText);
          length += pageText.length + 2;
        }
      } finally {
        await page.cleanup();
      }
      if (length > limit) break;
    }
    const text = parts.join("\n\n");
    return { text, truncated: text.length > limit || pdf.numPages > pageCount };
  } finally {
    await pdf.cleanup();
  }
}

function extractDocxText(bytes: Buffer): { text: string; truncated: boolean } {
  const documentXml = readZipEntry(bytes, "word/document.xml");
  if (documentXml === undefined) {
    throw new Error("the .docx has no readable document body");
  }
  return { text: docxXmlToText(documentXml.toString("utf8")), truncated: false };
}

function xmlAttribute(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(["'])([\\s\\S]*?)\\1`).exec(tag);
  return match === null ? undefined : decodeXmlEntities(match[2] ?? "");
}

function requiredZipText(bytes: Buffer, name: string): string {
  const entry = readZipEntry(bytes, name);
  if (entry === undefined) throw new Error(`no readable ${name} in document`);
  return entry.toString("utf8");
}

function relationships(xml: string, base: string, allowed: RegExp): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of xml.matchAll(/<Relationship\b[^>]*\/?\s*>/g)) {
    const tag = match[0];
    const id = xmlAttribute(tag, "Id");
    const target = xmlAttribute(tag, "Target");
    if (id === undefined || target === undefined || xmlAttribute(tag, "TargetMode")?.toLowerCase() === "external") continue;
    const path = target.startsWith("/") ? posix.normalize(target).slice(1) : posix.normalize(posix.join(base, target));
    if (allowed.test(path)) result.set(id, path);
  }
  return result;
}

function xmlTexts(xml: string, tag: string): string {
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "g");
  return Array.from(xml.matchAll(pattern), (match) => decodeXmlEntities((match[1] ?? "").replace(/<[^>]*>/g, ""))).join("");
}

function extractWorkbookText(bytes: Buffer): string {
  const workbook = requiredZipText(bytes, "xl/workbook.xml");
  const relsXml = requiredZipText(bytes, "xl/_rels/workbook.xml.rels");
  const rels = relationships(relsXml, "xl", /^xl\/worksheets\/[^/]+\.xml$/);
  const otherSheets = relationships(relsXml, "xl", /^xl\/(chartsheets|dialogsheets|macrosheets)\/[^/]+\.xml$/);
  const sharedXml = readZipEntry(bytes, "xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const shared = Array.from(sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si\s*>/g), (match) => xmlTexts(match[1] ?? "", "t"));
  const sheets: string[] = [];
  for (const sheet of workbook.matchAll(/<sheet\b[^>]*\/?\s*>/g)) {
    const name = xmlAttribute(sheet[0], "name");
    const id = xmlAttribute(sheet[0], "r:id");
    const path = id === undefined ? undefined : rels.get(id);
    if (name === undefined) throw new Error("the workbook has an unreadable worksheet relationship");
    if (path === undefined) {
      const otherPath = id === undefined ? undefined : otherSheets.get(id);
      if (otherPath === undefined) throw new Error("the workbook has an unreadable worksheet relationship");
      const kind = otherPath.startsWith("xl/chartsheets/") ? "chart" : otherPath.startsWith("xl/dialogsheets/") ? "dialog" : "macro";
      sheets.push(`Sheet: ${name} (${kind} sheet, no cells)`);
      continue;
    }
    const xml = requiredZipText(bytes, path);
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row\s*>)/g)) {
      const cells: string[] = [];
      for (const cell of (row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c\s*>)/g)) {
        const address = xmlAttribute(cell[1] ?? "", "r");
        const letters = /^([A-Za-z]+)\d+$/.exec(address ?? "")?.[1];
        if (letters === undefined) continue;
        let column = 0;
        for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
        if (column < 1 || column > 16384) throw new Error("invalid worksheet column");
        const body = cell[2] ?? "";
        const type = xmlAttribute(cell[1] ?? "", "t");
        const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v\s*>/.exec(body);
        const value = valueMatch === null ? "" : decodeXmlEntities(valueMatch[1] ?? "");
        const formula = /<f(?:\s|>|\/)/.test(body);
        let text = value;
        if (formula && valueMatch === null) text = "";
        else if (type === "s" && value !== "") {
          const index = Number(value);
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(index) || shared[index] === undefined) {
            throw new Error("the workbook has an unreadable shared string");
          }
          text = shared[index] ?? "";
        }
        else if (type === "inlineStr" && !formula) text = xmlTexts(/<is\b[^>]*>([\s\S]*?)<\/is\s*>/.exec(body)?.[1] ?? "", "t");
        else if (type === "b") text = value === "1" ? "TRUE" : value === "0" ? "FALSE" : value;
        cells[column - 1] = text;
      }
      rows.push(Array.from({ length: cells.length }, (_, index) => cells[index] ?? "").join("\t"));
    }
    sheets.push([`Sheet: ${name} (${rows.length} rows)`, ...rows].join("\n"));
  }
  if (!/<sheets\b/.test(workbook)) throw new Error("the workbook has no readable sheet list");
  return ["Workbook values as stored; a date may appear as its serial number; formulas are not evaluated.", sheets.join("\n\n")].filter(Boolean).join("\n");
}

function extractPresentationText(bytes: Buffer): string {
  const presentation = requiredZipText(bytes, "ppt/presentation.xml");
  const rels = relationships(requiredZipText(bytes, "ppt/_rels/presentation.xml.rels"), "ppt", /^ppt\/slides\/[^/]+\.xml$/);
  const list = /<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst\s*>/.exec(presentation);
  if (list === null) throw new Error("the presentation has no readable slide list");
  const slides: string[] = [];
  for (const slide of (list[1] ?? "").matchAll(/<p:sldId\b[^>]*\/?\s*>/g)) {
    const id = xmlAttribute(slide[0], "r:id");
    const path = id === undefined ? undefined : rels.get(id);
    if (path === undefined) throw new Error("the presentation has an unreadable slide relationship");
    const xml = requiredZipText(bytes, path);
    const paragraphs = Array.from(xml.matchAll(/<a:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/a:p\s*>)/g), (match) => xmlTexts(match[1] ?? "", "a:t"));
    slides.push([`Slide ${slides.length + 1}`, ...paragraphs].join("\n"));
  }
  return slides.join("\n\n");
}

function readZipEntry(bytes: Buffer, entryName: string): Buffer | undefined {
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) return undefined;
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  if (centralOffset === 0xffffffff || entryCount === 0xffff) return undefined; // ZIP64 is not needed for Word files.
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) return undefined;
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength > bytes.length) return undefined;
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (name === entryName) {
      if ((flags & 0x0001) !== 0) return undefined; // Encrypted.
      if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) return undefined;
      const localNameLength = bytes.readUInt16LE(localOffset + 26);
      const localExtraLength = bytes.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.length) return undefined;
      const data = bytes.subarray(dataStart, dataEnd);
      const uncompressedSize = bytes.readUInt32LE(offset + 24);
      if (uncompressedSize > MAX_ZIP_ENTRY_BYTES || (method === 0 && data.length > MAX_ZIP_ENTRY_BYTES)) {
        throw new Error("ZIP entry exceeds the extraction size limit");
      }
      try {
        if (method === 0) return Buffer.from(data);
        if (method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
      } catch (error: unknown) {
        if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw error;
        return undefined;
      }
      return undefined;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return undefined;
}

function findEndOfCentralDirectory(bytes: Buffer): number {
  if (bytes.length < 22) return -1;
  const minimum = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

function docxXmlToText(xml: string): string {
  const body = xml
    .replace(/<w:instrText[\s\S]*?<\/w:instrText>/g, "")
    .replace(/<w:delText[\s\S]*?<\/w:delText>/g, "");
  const withBreaks = body
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<w:cr\b[^>]*\/>/g, "\n")
    .replace(/<w:noBreakHyphen\b[^>]*\/>/g, "-")
    .replace(/<\/w:tc>/g, "\t")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<\/w:p>/g, "\n");
  const text = withBreaks.replace(/<[^>]+>/g, "");
  return decodeXmlEntities(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    const codePoint = entity.startsWith("#x")
      ? Number.parseInt(entity.slice(2), 16)
      : entity.startsWith("#") ? Number.parseInt(entity.slice(1), 10) : Number.NaN;
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
    try {
      return String.fromCodePoint(codePoint);
    } catch {
      return match;
    }
  });
}

function normalizeExtractedText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
