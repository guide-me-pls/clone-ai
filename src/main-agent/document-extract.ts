/**
 * Shared, bounded document extraction for composer attachments, mention
 * snapshots, Main Agent reads and Worker reads.
 *
 * Format selection uses the canonical MIME type plus container signatures,
 * never a single filename suffix alone. Built-in readers handle OOXML,
 * OpenDocument, EPUB, RTF, email and PDF text layers; optional local adapters
 * add Poppler layout, Tesseract image OCR and LibreOffice legacy conversion.
 * Every path obeys the same character budget and never writes the owner's
 * document to the workspace.
 *
 * 输入框附件、文件提及快照、主 Agent 读取与 Worker 读取共用的有界文档提取。
 *
 * 格式选择同时使用规范 MIME 类型与容器签名，不只看文件名后缀。内置读取器处理 OOXML、
 * OpenDocument、EPUB、RTF、邮件与 PDF 文本层；可选本机适配器补充 Poppler 版面、Tesseract
 * 图片 OCR 与 LibreOffice 旧格式转换。所有路径共用字符预算，且绝不把所有者文档写入工作区。
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, extname, join } from "node:path";

import {
  DOCM_MIME_TYPE,
  DOCX_MIME_TYPE,
  DOC_MIME_TYPE,
  EML_MIME_TYPE,
  EPUB_MIME_TYPE,
  MAX_DOCUMENT_CHARACTERS,
  MAX_TOTAL_DOCUMENT_CHARACTERS,
  ODP_MIME_TYPE,
  ODS_MIME_TYPE,
  ODT_MIME_TYPE,
  PPTM_MIME_TYPE,
  PPTX_MIME_TYPE,
  PPT_MIME_TYPE,
  RTF_MIME_TYPE,
  XLSM_MIME_TYPE,
  XLSX_MIME_TYPE,
  XLS_MIME_TYPE,
  binaryDocumentMimeForName,
  type BinaryDocumentAttachment,
  type DocumentAttachment,
} from "./attachments.ts";
import {
  detectOleDocumentMime,
  detectZipPackage,
  extractDocxText,
  extractEmailText,
  extractEpubText,
  extractOdfText,
  extractPresentationText,
  extractRtfText,
  extractWorkbookText,
  imageMimeFromBytes,
  normalizeDocumentText,
} from "./document-formats.ts";
import {
  convertWithLibreOffice,
  extractPdfLayoutWithPoppler,
  ocrImageWithTesseract,
} from "./document-tools.ts";

/** Bound the CPU a single PDF can spend on page fan-out. 限制单个 PDF 在页级展开上的 CPU。 */
const MAX_PDF_PAGES = 300;
/** Bound one declared image so a malformed PDF cannot allocate gigabytes. 限制单张声明图片，避免畸形 PDF 分配巨量内存。 */
const MAX_IMAGE_BYTES = 16_777_216;

export function binaryDocumentMime(name: string): string | undefined {
  return binaryDocumentMimeForName(name);
}

/**
 * Detect a supported binary document from its signature when the extension is
 * absent or misleading. Extension mapping still wins for well-known names so
 * a legacy .doc is routed to the native reader even if its OLE directory is
 * unusual.
 * 扩展名缺失或误导时按签名识别支持的二进制文档；已知扩展名仍优先，使 OLE 目录不寻常的旧式 .doc 也走原生读取器。
 */
export function detectBinaryDocumentMime(name: string, bytes: Buffer): string | undefined {
  const byName = binaryDocumentMime(name);
  if (byName !== undefined) return byName;
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii").toLowerCase() === "{\\rtf") return RTF_MIME_TYPE;
  const zip = detectZipPackage(bytes);
  if (zip !== undefined) return zip;
  const ole = detectOleDocumentMime(bytes);
  if (ole !== undefined) return ole;
  const head = bytes.subarray(0, 8_192).toString("utf8");
  if (!head.includes("\u0000") && /^(?:from|date|subject|mime-version|content-type):/im.test(head)) return EML_MIME_TYPE;
  return undefined;
}

export interface AttachmentReport {
  name: string;
  mimeType: string;
  /** Characters handed to the model after extraction and truncation. 提取与截断后交给模型的字符数。 */
  characters: number;
  truncated: boolean;
}

export type DocumentToolMode = "ocr-pdf" | "ocr-image" | "doc";
export type DocumentToolRunner = (mode: DocumentToolMode, bytes: Buffer) => Promise<string>;
export type ImageOcrRunner = (bytes: Buffer) => Promise<string | undefined>;
export type LibreOfficeConverter = (bytes: Buffer, inputExtension: string, outputExtension: string) => Promise<Buffer | undefined>;

export const DOCUMENT_HELPER_UNAVAILABLE_CODE = "document-helper-unavailable" as const;
export type BinaryExtractionFailureCode = typeof DOCUMENT_HELPER_UNAVAILABLE_CODE;

export type BinaryExtractionResult =
  | { ok: true; documents: DocumentAttachment[]; reports: AttachmentReport[] }
  | { ok: false; error: string; code?: BinaryExtractionFailureCode };

export interface DocumentExtractionOptions {
  remainingCharacters?: number;
  runDocumentTool?: DocumentToolRunner;
  runImageOcr?: ImageOcrRunner;
  runLibreOffice?: LibreOfficeConverter;
}

class DocumentHelperUnavailableError extends Error {
  readonly code = DOCUMENT_HELPER_UNAVAILABLE_CODE;
}

function helperUnavailableMessage(mode: DocumentToolMode): string {
  if (mode === "ocr-pdf") return "OCR needs the desktop app's document tool; open Clone AI and retry.";
  if (mode === "doc") return "Legacy .doc needs the desktop app's document tool; open Clone AI and retry.";
  return "Image OCR needs the desktop app's document tool or Tesseract; open Clone AI and retry.";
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
  if (tool === undefined) throw new DocumentHelperUnavailableError(helperUnavailableMessage(mode));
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
    child.stdin.on("error", () => undefined);
    child.stdin.end(bytes);
  });
}

interface ExtractedText {
  text: string;
  truncated: boolean;
}

async function extractImageText(
  bytes: Buffer,
  options: DocumentExtractionOptions,
): Promise<ExtractedText> {
  const runDocumentTool = options.runDocumentTool ?? defaultRunDocumentTool;
  try {
    return { text: await runDocumentTool("ocr-image", bytes), truncated: false };
  } catch (error) {
    if (!isDocumentHelperUnavailable(error)) throw error;
    const fallback = options.runImageOcr ?? ocrImageWithTesseract;
    const text = await fallback(bytes);
    if (text !== undefined && text.trim().length > 0) return { text, truncated: false };
    throw error;
  }
}

async function extractLegacyOffice(
  bytes: Buffer,
  inputExtension: string,
  outputExtension: string,
  options: DocumentExtractionOptions,
): Promise<Buffer> {
  const converter = options.runLibreOffice ?? convertWithLibreOffice;
  const converted = await converter(bytes, inputExtension, outputExtension);
  if (converted === undefined) {
    throw new Error(`Legacy .${inputExtension} needs LibreOffice (soffice) or another local converter.`);
  }
  return converted;
}

async function extractOneDocument(
  binary: BinaryDocumentAttachment,
  bytes: Buffer,
  cap: number,
  options: DocumentExtractionOptions,
): Promise<ExtractedText> {
  const runDocumentTool = options.runDocumentTool ?? defaultRunDocumentTool;
  const mimeType = binary.mimeType;
  if (mimeType.startsWith("image/")) return await extractImageText(bytes, options);
  switch (mimeType) {
    case "application/pdf": {
      const layout = await extractPdfLayoutWithPoppler(bytes);
      if (layout !== undefined && layout.text.trim().length > 0) {
        return { text: layout.text, truncated: (layout.pages ?? 0) > MAX_PDF_PAGES };
      }
      const pdf = await extractPdfText(bytes, cap + 1);
      if (normalizeDocumentText(pdf.text).length > 0) return pdf;
      return { text: await runDocumentTool("ocr-pdf", bytes), truncated: false };
    }
    case DOC_MIME_TYPE:
      return { text: await runDocumentTool("doc", bytes), truncated: false };
    case DOCX_MIME_TYPE:
    case DOCM_MIME_TYPE:
      return { text: extractDocxText(bytes), truncated: false };
    case XLSX_MIME_TYPE:
    case XLSM_MIME_TYPE:
      return { text: extractWorkbookText(bytes), truncated: false };
    case PPTX_MIME_TYPE:
    case PPTM_MIME_TYPE:
      return { text: extractPresentationText(bytes), truncated: false };
    case XLS_MIME_TYPE: {
      const converted = await extractLegacyOffice(bytes, "xls", "xlsx", options);
      return { text: extractWorkbookText(converted), truncated: false };
    }
    case PPT_MIME_TYPE: {
      const converted = await extractLegacyOffice(bytes, "ppt", "pptx", options);
      return { text: extractPresentationText(converted), truncated: false };
    }
    case ODT_MIME_TYPE:
    case ODS_MIME_TYPE:
    case ODP_MIME_TYPE:
      return { text: extractOdfText(bytes, mimeType), truncated: false };
    case EPUB_MIME_TYPE:
      return { text: extractEpubText(bytes), truncated: false };
    case RTF_MIME_TYPE:
      return { text: extractRtfText(bytes), truncated: false };
    case EML_MIME_TYPE:
      return { text: extractEmailText(bytes), truncated: false };
    default: {
      const detected = detectBinaryDocumentMime(binary.name, bytes) ?? imageMimeFromBytes(bytes);
      if (detected !== undefined && detected !== mimeType) {
        return await extractOneDocument({ ...binary, mimeType: detected }, bytes, cap, options);
      }
      throw new Error(`unsupported document type (${mimeType || extname(binary.name) || "unknown"})`);
    }
  }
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
  options: DocumentExtractionOptions = {},
): Promise<BinaryExtractionResult> {
  let remaining = Math.max(0, options.remainingCharacters ?? MAX_TOTAL_DOCUMENT_CHARACTERS);
  const documents: DocumentAttachment[] = [];
  const reports: AttachmentReport[] = [];
  for (const binary of binaries) {
    if (remaining <= 0) {
      return { ok: false, error: `The attachments together exceed ${MAX_TOTAL_DOCUMENT_CHARACTERS} characters.` };
    }
    const cap = Math.min(MAX_DOCUMENT_CHARACTERS, remaining);
    let extracted: ExtractedText;
    try {
      const bytes = Buffer.from(binary.data, "base64");
      extracted = await extractOneDocument(binary, bytes, cap, options);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return isDocumentHelperUnavailable(error)
        ? { ok: false, error: `${binary.name}: ${reason}`, code: DOCUMENT_HELPER_UNAVAILABLE_CODE }
        : { ok: false, error: `${binary.name}: ${reason}` };
    }
    const normalized = normalizeDocumentText(extracted.text);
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

interface PdfTextItem {
  str?: string;
  width?: number;
  hasEOL?: boolean;
  transform?: number[];
}

function pageTextFromItems(items: ReadonlyArray<PdfTextItem>): string {
  const positioned = items
    .filter((item) => typeof item.str === "string" && item.str.length > 0)
    .map((item) => ({
      text: item.str ?? "",
      x: item.transform?.[4] ?? 0,
      y: item.transform?.[5] ?? 0,
      width: item.width ?? 0,
      eol: item.hasEOL === true,
    }));
  if (positioned.length === 0) return "";
  positioned.sort((left, right) => right.y - left.y || left.x - right.x);
  const rows: Array<typeof positioned> = [];
  for (const item of positioned) {
    const last = rows[rows.length - 1];
    if (last !== undefined && Math.abs((last[0]?.y ?? 0) - item.y) <= 2.5) last.push(item);
    else rows.push([item]);
  }
  return rows
    .map((row) => {
      row.sort((left, right) => left.x - right.x);
      let line = "";
      for (const item of row) {
        if (line.length > 0) {
          const previous = row[row.indexOf(item) - 1];
          const gap = previous === undefined ? 0 : item.x - (previous.x + previous.width);
          const previousText = previous?.text ?? "";
          const currentText = item.text;
          const cjkBoundary = /[\u3400-\u9fff]$/.test(previousText) && /^[\u3400-\u9fff]/.test(currentText);
          if (gap > 1.2 && !cjkBoundary) line += " ";
        }
        line += item.text;
        if (item.eol) line += "\n";
      }
      return line.replace(/[ \t]+/g, " ").trim();
    })
    .filter((line) => line.length > 0)
    .join("\n");
}

async function extractPdfText(bytes: Buffer, limit: number): Promise<ExtractedText> {
  const { getDocumentProxy } = await loadPdfModule();
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { maxImageSize: MAX_IMAGE_BYTES });
  try {
    const pageCount = Math.min(pdf.numPages, MAX_PDF_PAGES);
    const parts: string[] = [];
    let length = 0;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      let pageText = "";
      try {
        const content = await page.getTextContent();
        pageText = pageTextFromItems(content.items as PdfTextItem[]);
      } finally {
        await page.cleanup();
      }
      if (pageText.length > 0) {
        const block = `[Page ${pageNumber}]\n${pageText}`;
        parts.push(block);
        length += block.length + 2;
        if (length > limit) break;
      }
    }
    const text = parts.join("\n\n");
    return { text, truncated: text.length > limit || pdf.numPages > pageCount };
  } finally {
    await pdf.cleanup();
  }
}
