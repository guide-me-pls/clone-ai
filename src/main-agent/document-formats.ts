/**
 * Built-in, read-only document readers used by every agent file path.
 *
 * The readers turn common containers (OOXML, OpenDocument, EPUB, RTF, email)
 * into bounded, structure-aware text without executing macros, evaluating
 * formulas, writing the source document to disk, or calling a network service.
 * They deliberately keep the existing workbook and slide wording where a test
 * or downstream reader already depends on it.
 *
 * 所有 Agent 文件路径共用的内置只读文档读取器。
 *
 * 这些读取器把常见容器（OOXML、OpenDocument、EPUB、RTF、邮件）转成有界、保留结构的
 * 文本，不执行宏、不求值公式、不把源文档写入磁盘，也不调用网络服务。对已有测试或下游
 * 读取器依赖的工作簿与幻灯片措辞保持兼容。
 */
import { posix } from "node:path";
import { inflateRawSync } from "node:zlib";

import {
  DOCM_MIME_TYPE,
  DOCX_MIME_TYPE,
  DOC_MIME_TYPE,
  EPUB_MIME_TYPE,
  ODP_MIME_TYPE,
  ODS_MIME_TYPE,
  ODT_MIME_TYPE,
  PPTM_MIME_TYPE,
  PPTX_MIME_TYPE,
  PPT_MIME_TYPE,
  XLSM_MIME_TYPE,
  XLSX_MIME_TYPE,
  XLS_MIME_TYPE,
} from "./attachments.ts";

const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 100_000;
const MAX_XML_NODES = 2_000_000;

export interface ZipEntryInfo {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

export function findEndOfCentralDirectory(bytes: Buffer): number {
  if (bytes.length < 22) return -1;
  const minimum = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

/**
 * Reads the central directory without extracting anything to disk.
 * 只读取中央目录，不向磁盘解压任何条目。
 */
export function listZipEntries(bytes: Buffer): ZipEntryInfo[] | undefined {
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) return undefined;
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  if (centralOffset === 0xffffffff || entryCount === 0xffff || entryCount > MAX_ZIP_ENTRIES) return undefined;
  const entries: ZipEntryInfo[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) return undefined;
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength > bytes.length) return undefined;
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntryBytes(bytes: Buffer, entry: ZipEntryInfo): Buffer | undefined {
  if ((entry.flags & 0x0001) !== 0) return undefined;
  const localOffset = entry.localOffset;
  if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) return undefined;
  const localNameLength = bytes.readUInt16LE(localOffset + 26);
  const localExtraLength = bytes.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLength + localExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) return undefined;
  const data = bytes.subarray(dataStart, dataEnd);
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES || (entry.method === 0 && data.length > MAX_ZIP_ENTRY_BYTES)) {
    throw new Error("ZIP entry exceeds the extraction size limit");
  }
  try {
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
  } catch (error: unknown) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw error;
    return undefined;
  }
  return undefined;
}

export function readZipEntry(bytes: Buffer, entryName: string): Buffer | undefined {
  const entries = listZipEntries(bytes);
  if (entries === undefined) return undefined;
  const entry = entries.find((candidate) => candidate.name === entryName);
  return entry === undefined ? undefined : readZipEntryBytes(bytes, entry);
}

export function readZipText(bytes: Buffer, entryName: string): string | undefined {
  return readZipEntry(bytes, entryName)?.toString("utf8");
}

function requiredZipText(bytes: Buffer, name: string): string {
  const entry = readZipEntry(bytes, name);
  if (entry === undefined) throw new Error(`no readable ${name} in document`);
  return entry.toString("utf8");
}

interface XmlElement {
  name: string;
  local: string;
  attrs: Record<string, string>;
  children: Array<XmlElement | string>;
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/g, (match, entity: string) => {
    const named: Record<string, string> = {
      amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
      hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’",
      ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™",
    };
    if (named[entity] !== undefined) return named[entity]!;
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

function findTagEnd(xml: string, start: number): number {
  let quote = "";
  for (let index = start; index < xml.length; index += 1) {
    const character = xml[index]!;
    if (quote.length > 0) {
      if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ">") return index;
  }
  return xml.length;
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1] ?? "";
    if (name.length === 0) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeXmlEntities(value);
  }
  return attrs;
}

function parseXml(xml: string): XmlElement {
  const root: XmlElement = { name: "#root", local: "#root", attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let nodes = 0;
  let index = 0;
  const pushText = (text: string, decoded: boolean): void => {
    if (text.length === 0) return;
    const current = stack[stack.length - 1]!;
    current.children.push(decoded ? decodeXmlEntities(text) : text);
  };
  while (index < xml.length) {
    const lt = xml.indexOf("<", index);
    if (lt < 0) {
      pushText(xml.slice(index), true);
      break;
    }
    if (lt > index) pushText(xml.slice(index, lt), true);
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      index = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      pushText(xml.slice(lt + 9, end < 0 ? xml.length : end), false);
      index = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      index = end < 0 ? xml.length : end + 2;
      continue;
    }
    const gt = findTagEnd(xml, lt + 1);
    const raw = xml.slice(lt + 1, gt).trim();
    index = gt + 1;
    if (raw.length === 0) continue;
    if (raw.startsWith("!")) {
      if (raw.startsWith("!DOCTYPE") && raw.includes("[")) {
        const subsetEnd = xml.indexOf("]>", index);
        if (subsetEnd >= 0) index = subsetEnd + 2;
      }
      continue;
    }
    if (raw.startsWith("/")) {
      const closing = localName(raw.slice(1).trim().split(/\s+/)[0] ?? "");
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth]!.local === closing) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1).trim() : raw;
    const match = /^([^\s/>]+)([\s\S]*)$/.exec(body);
    if (match === null) continue;
    nodes += 1;
    if (nodes > MAX_XML_NODES) throw new Error("XML document is too large to parse");
    const name = match[1] ?? "";
    const element: XmlElement = {
      name,
      local: localName(name),
      attrs: parseAttributes(match[2] ?? ""),
      children: [],
    };
    stack[stack.length - 1]!.children.push(element);
    if (!selfClosing) stack.push(element);
  }
  return root.children.find((child): child is XmlElement => typeof child !== "string") ?? root;
}

function isElement(value: XmlElement | string): value is XmlElement {
  return typeof value !== "string";
}

function childElements(node: XmlElement, local?: string): XmlElement[] {
  return node.children.filter(isElement).filter((child) => local === undefined || child.local === local);
}

function firstElement(node: XmlElement, local: string): XmlElement | undefined {
  return childElements(node, local)[0];
}

function findFirst(node: XmlElement, local: string): XmlElement | undefined {
  for (const child of childElements(node)) {
    if (child.local === local) return child;
    const nested = findFirst(child, local);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function findElements(node: XmlElement, local: string): XmlElement[] {
  const result: XmlElement[] = [];
  const visit = (current: XmlElement): void => {
    for (const child of childElements(current)) {
      if (child.local === local) result.push(child);
      visit(child);
    }
  };
  visit(node);
  return result;
}

function attr(node: XmlElement | undefined, name: string): string | undefined {
  if (node === undefined) return undefined;
  if (node.attrs[name] !== undefined) return node.attrs[name];
  const target = localName(name);
  for (const [key, value] of Object.entries(node.attrs)) {
    if (localName(key) === target) return value;
  }
  return undefined;
}

function relationshipId(node: XmlElement): string | undefined {
  for (const [key, value] of Object.entries(node.attrs)) {
    if (key === "r:id" || key.endsWith(":id")) return value;
  }
  return undefined;
}

function textContent(node: XmlElement | string): string {
  if (typeof node === "string") return node;
  return node.children.map((child) => textContent(child)).join("");
}

export function normalizeDocumentText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function markdownTable(rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return "";
  const clean = rows.map((row) => Array.from({ length: width }, (_, index) =>
    (row[index] ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()));
  const header = clean[0] ?? [];
  const separator = Array.from({ length: width }, () => "---");
  return [
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...clean.slice(1).map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function docxHeadingLevel(paragraph: XmlElement): number | undefined {
  const properties = firstElement(paragraph, "pPr");
  if (properties === undefined) return undefined;
  const style = attr(firstElement(properties, "pStyle"), "val");
  if (style !== undefined) {
    const heading = /^heading\s*(\d+)$/i.exec(style);
    if (heading !== null) return Math.min(6, Math.max(1, Number(heading[1])));
    if (/^title$/i.test(style)) return 1;
    if (/^subtitle$/i.test(style)) return 2;
  }
  const outline = attr(firstElement(properties, "outlineLvl"), "val");
  if (outline !== undefined && /^\d+$/.test(outline)) return Math.min(6, Number(outline) + 1);
  return undefined;
}

function collectDocxInline(node: XmlElement): string {
  let result = "";
  for (const child of node.children) {
    if (typeof child === "string") {
      result += child;
      continue;
    }
    switch (child.local) {
      case "t":
        result += textContent(child);
        break;
      case "tab":
        result += "\t";
        break;
      case "br":
      case "cr":
        result += "\n";
        break;
      case "noBreakHyphen":
        result += "-";
        break;
      case "delText":
      case "instrText":
      case "fldChar":
      case "del":
        break;
      case "drawing":
      case "pict": {
        const docPr = findFirst(child, "docPr");
        const description = attr(docPr, "descr") ?? attr(docPr, "title");
        if (description !== undefined && description.trim().length > 0) {
          result += `\n[Image: ${description.trim()}]\n`;
        }
        const textBox = findFirst(child, "txbxContent");
        if (textBox !== undefined) {
          const blocks: string[] = [];
          renderDocxContainer(textBox, blocks);
          if (blocks.length > 0) result += `\n${blocks.join("\n")}\n`;
        }
        break;
      }
      case "txbxContent": {
        const blocks: string[] = [];
        renderDocxContainer(child, blocks);
        if (blocks.length > 0) result += `\n${blocks.join("\n")}\n`;
        break;
      }
      default:
        result += collectDocxInline(child);
    }
  }
  return result;
}

function renderDocxParagraph(paragraph: XmlElement): string {
  const properties = firstElement(paragraph, "pPr");
  const list = properties === undefined ? undefined : firstElement(properties, "numPr");
  const levelValue = list === undefined ? undefined : attr(firstElement(list, "ilvl"), "val");
  const level = levelValue !== undefined && /^\d+$/.test(levelValue) ? Math.min(8, Number(levelValue)) : 0;
  const heading = docxHeadingLevel(paragraph);
  const inline = collectDocxInline(paragraph).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (inline.length === 0) return "";
  const lines = inline.split("\n");
  if (heading !== undefined) {
    lines[0] = `${"#".repeat(heading)} ${lines[0]!.trim()}`;
    return lines.join("\n");
  }
  if (list !== undefined) {
    const indent = "  ".repeat(level);
    lines[0] = `${indent}- ${lines[0]!.trim()}`;
    return lines.map((line, index) => index === 0 ? line : `${indent}  ${line}`).join("\n");
  }
  return lines.join("\n");
}

function renderDocxTable(table: XmlElement): string {
  const rows: string[][] = [];
  for (const row of childElements(table, "tr")) {
    const cells: string[] = [];
    for (const cell of childElements(row, "tc")) {
      const blocks: string[] = [];
      renderDocxContainer(cell, blocks);
      cells.push(blocks.join(" ").replace(/\s+/g, " ").trim());
    }
    if (cells.length > 0) rows.push(cells);
  }
  return markdownTable(rows);
}

function renderDocxContainer(node: XmlElement, blocks: string[]): void {
  for (const child of childElements(node)) {
    if (child.local === "p") {
      const paragraph = renderDocxParagraph(child);
      if (paragraph.length > 0) blocks.push(paragraph);
      continue;
    }
    if (child.local === "tbl") {
      const table = renderDocxTable(child);
      if (table.length > 0) blocks.push(table);
      continue;
    }
    if (child.local === "sdt" || child.local === "sdtContent" || child.local === "customXml"
      || child.local === "txbxContent" || firstElement(child, "p") !== undefined
      || firstElement(child, "tbl") !== undefined) {
      renderDocxContainer(child, blocks);
    }
  }
}

function docxNoteLines(bytes: Buffer, entryName: string, elementName: string, label: string): string[] {
  const xml = readZipText(bytes, entryName);
  if (xml === undefined) return [];
  try {
    const root = parseXml(xml);
    const lines: string[] = [];
    for (const note of findElements(root, elementName)) {
      const id = attr(note, "id") ?? attr(note, "Id") ?? "";
      if (id === "-1" || (elementName !== "comment" && id === "0")) continue;
      const blocks: string[] = [];
      renderDocxContainer(note, blocks);
      const text = blocks.join(" ").replace(/\s+/g, " ").trim();
      if (text.length === 0) continue;
      const author = attr(note, "author");
      lines.push(`- ${author === undefined || author.length === 0 ? "" : `${author}: `}${text}`);
    }
    return lines.length === 0 ? [] : [`[${label}]`, ...lines];
  } catch {
    return [];
  }
}

export function extractDocxText(bytes: Buffer): string {
  const documentXml = readZipEntry(bytes, "word/document.xml");
  if (documentXml === undefined) throw new Error("the .docx has no readable document body");
  const root = parseXml(documentXml.toString("utf8"));
  const body = findFirst(root, "body") ?? root;
  const blocks: string[] = [];
  renderDocxContainer(body, blocks);
  const extras = [
    ...docxNoteLines(bytes, "word/comments.xml", "comment", "Comments"),
    ...docxNoteLines(bytes, "word/footnotes.xml", "footnote", "Footnotes"),
    ...docxNoteLines(bytes, "word/endnotes.xml", "endnote", "Endnotes"),
  ];
  return normalizeDocumentText([...blocks, ...extras].join("\n"));
}

function tagAttribute(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(["'])([\\s\\S]*?)\\1`).exec(tag);
  return match === null ? undefined : decodeXmlEntities(match[2] ?? "");
}

function parseRelationships(xml: string, baseDir: string): Map<string, { target: string; type: string }> {
  const result = new Map<string, { target: string; type: string }>();
  for (const match of xml.matchAll(/<Relationship\b[^>]*\/?\s*>/g)) {
    const tag = match[0];
    const id = tagAttribute(tag, "Id");
    const target = tagAttribute(tag, "Target");
    const type = tagAttribute(tag, "Type") ?? "";
    if (id === undefined || target === undefined || tagAttribute(tag, "TargetMode")?.toLowerCase() === "external") continue;
    const resolved = target.startsWith("/") ? posix.normalize(target).slice(1) : posix.normalize(posix.join(baseDir, target));
    result.set(id, { target: resolved, type });
  }
  return result;
}

function xmlTexts(xml: string, tag: string): string {
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "g");
  return Array.from(xml.matchAll(pattern), (match) => decodeXmlEntities((match[1] ?? "").replace(/<[^>]*>/g, ""))).join("");
}

function isDateFormatCode(code: string): boolean {
  const stripped = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[_*]./g, "")
    .replace(/;/g, " ");
  return /[ymdhs]/i.test(stripped) && !/^[#0?,.%E+\-\s]+$/i.test(stripped);
}

function parseDateStyleIndexes(stylesXml: string): boolean[] {
  if (stylesXml.length === 0) return [];
  const customFormats = new Map<number, string>();
  for (const match of stylesXml.matchAll(/<numFmt\b[^>]*\/?\s*>/g)) {
    const id = Number(tagAttribute(match[0], "numFmtId"));
    const code = tagAttribute(match[0], "formatCode");
    if (Number.isInteger(id) && code !== undefined) customFormats.set(id, code);
  }
  const builtin = new Set<number>([
    14, 15, 16, 17, 18, 19, 20, 21, 22,
    27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
    45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
  ]);
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs\s*>/.exec(stylesXml);
  if (cellXfs === null) return [];
  const indexes: boolean[] = [];
  for (const match of (cellXfs[1] ?? "").matchAll(/<xf\b[^>]*\/?\s*>/g)) {
    const id = Number(tagAttribute(match[0], "numFmtId") ?? "0");
    const custom = customFormats.get(id);
    indexes.push(builtin.has(id) || (custom !== undefined && isDateFormatCode(custom)));
  }
  return indexes;
}

function formatExcelDate(serial: number, date1904: boolean): string | undefined {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return undefined;
  if (!date1904 && serial === 60) return "1900-02-29";
  const base = date1904
    ? Date.UTC(1904, 0, 1)
    : serial < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
  const wholeDays = Math.floor(serial);
  const fraction = serial - wholeDays;
  const totalSeconds = Math.round(fraction * 86_400);
  const date = new Date(base + wholeDays * 86_400_000 + totalSeconds * 1_000);
  if (!Number.isFinite(date.getTime())) return undefined;
  const year = date.getUTCFullYear();
  if (year < 1 || year > 9999) return undefined;
  const pad = (value: number): string => String(value).padStart(2, "0");
  const datePart = `${String(year).padStart(4, "0")}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  if (totalSeconds === 0) return datePart;
  return `${datePart} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function extractWorkbookText(bytes: Buffer): string {
  const workbook = requiredZipText(bytes, "xl/workbook.xml");
  const relsXml = requiredZipText(bytes, "xl/_rels/workbook.xml.rels");
  const relationships_ = parseRelationships(relsXml, "xl");
  const sharedXml = readZipText(bytes, "xl/sharedStrings.xml") ?? "";
  const shared = Array.from(sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si\s*>/g), (match) => xmlTexts(match[1] ?? "", "t"));
  const date1904 = /<workbookPr\b[^>]*date1904\s*=\s*["'](?:1|true)["']/i.test(workbook);
  const dateStyles = parseDateStyleIndexes(readZipText(bytes, "xl/styles.xml") ?? "");
  const sheets: string[] = [];
  let datesConverted = 0;
  for (const sheet of workbook.matchAll(/<sheet\b[^>]*\/?\s*>/g)) {
    const name = tagAttribute(sheet[0], "name");
    const id = tagAttribute(sheet[0], "r:id") ?? tagAttribute(sheet[0], "id");
    if (name === undefined) throw new Error("the workbook has an unreadable worksheet relationship");
    const relation = id === undefined ? undefined : relationships_.get(id);
    if (relation === undefined) throw new Error("the workbook has an unreadable worksheet relationship");
    if (!/^xl\/worksheets\/[^/]+\.xml$/.test(relation.target)) {
      const kind = relation.target.startsWith("xl/chartsheets/") ? "chart"
        : relation.target.startsWith("xl/dialogsheets/") ? "dialog" : "macro";
      sheets.push(`Sheet: ${name} (${kind} sheet, no cells)`);
      continue;
    }
    const xml = requiredZipText(bytes, relation.target);
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row\s*>)/g)) {
      const cells: string[] = [];
      let nextColumn = 1;
      for (const cell of (row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c\s*>)/g)) {
        const address = tagAttribute(cell[1] ?? "", "r");
        const letters = /^([A-Za-z]+)\d+$/.exec(address ?? "")?.[1];
        let column = nextColumn;
        if (letters !== undefined) {
          column = 0;
          for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
        }
        if (column < 1 || column > 16384) throw new Error("invalid worksheet column");
        nextColumn = column + 1;
        const body = cell[2] ?? "";
        const type = tagAttribute(cell[1] ?? "", "t");
        const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v\s*>/.exec(body);
        const value = valueMatch === null ? "" : decodeXmlEntities(valueMatch[1] ?? "");
        const formulaMatch = /<f\b[^>]*>([\s\S]*?)<\/f\s*>/.exec(body);
        const formula = formulaMatch === null ? undefined : decodeXmlEntities(formulaMatch[1] ?? "");
        let text = value;
        if (formula !== undefined && (valueMatch === null || value === "")) {
          text = `[formula: =${formula}]`;
        } else if (type === "s" && value !== "") {
          const index = Number(value);
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(index) || shared[index] === undefined) {
            throw new Error("the workbook has an unreadable shared string");
          }
          text = shared[index] ?? "";
        } else if (type === "inlineStr") {
          text = xmlTexts(/<is\b[^>]*>([\s\S]*?)<\/is\s*>/.exec(body)?.[1] ?? "", "t");
        } else if (type === "b") {
          text = value === "1" ? "TRUE" : value === "0" ? "FALSE" : value;
        } else if ((type === undefined || type === "n") && value !== "") {
          const styleIndex = Number(tagAttribute(cell[1] ?? "", "s") ?? "-1");
          const numeric = Number(value);
          if (Number.isInteger(styleIndex) && dateStyles[styleIndex] === true) {
            const formatted = formatExcelDate(numeric, date1904);
            if (formatted !== undefined) {
              text = formatted;
              datesConverted += 1;
            }
          }
        }
        cells[column - 1] = text;
      }
      rows.push(Array.from({ length: cells.length }, (_, index) => cells[index] ?? "").join("\t"));
    }
    sheets.push([`Sheet: ${name} (${rows.length} rows)`, ...rows].join("\n"));
  }
  if (!/<sheets\b/.test(workbook)) throw new Error("the workbook has no readable sheet list");
  const header = datesConverted > 0
    ? "Workbook values as stored; formatted date cells were converted to ISO dates; formulas are not evaluated."
    : "Workbook values as stored; a date may appear as its serial number; formulas are not evaluated.";
  return [header, sheets.join("\n\n")].filter(Boolean).join("\n");
}

function renderPresentationParagraph(paragraph: XmlElement): string {
  let text = "";
  const visit = (node: XmlElement): void => {
    for (const child of node.children) {
      if (typeof child === "string") continue;
      if (child.local === "t") text += textContent(child);
      else if (child.local === "br") text += "\n";
      else if (child.local === "tab") text += "\t";
      else visit(child);
    }
  };
  visit(paragraph);
  const properties = firstElement(paragraph, "pPr");
  const bullet = properties === undefined ? false
    : findFirst(properties, "buChar") !== undefined || findFirst(properties, "buAutoNum") !== undefined;
  const lines = text.replace(/[ \t]+\n/g, "\n").trim().split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  if (bullet) lines[0] = `- ${lines[0]!}`;
  return lines.join("\n");
}

function renderPresentationTable(table: XmlElement): string {
  const rows: string[][] = [];
  for (const row of findElements(table, "tr")) {
    const cells: string[] = [];
    for (const cell of childElements(row, "tc")) {
      const paragraphs = findElements(cell, "p").map(renderPresentationParagraph).filter(Boolean);
      cells.push(paragraphs.join(" ").replace(/\s+/g, " ").trim());
    }
    if (cells.length > 0) rows.push(cells);
  }
  return markdownTable(rows);
}

function renderPresentationShape(shape: XmlElement, lines: string[]): void {
  const body = findFirst(shape, "txBody");
  if (body !== undefined) {
    for (const paragraph of childElements(body, "p")) {
      const text = renderPresentationParagraph(paragraph);
      if (text.length > 0) lines.push(text);
    }
  }
  for (const table of findElements(shape, "tbl")) {
    const rendered = renderPresentationTable(table);
    if (rendered.length > 0) lines.push(rendered);
  }
}

function renderPresentationTree(node: XmlElement, lines: string[]): void {
  for (const child of childElements(node)) {
    if (child.local === "sp") {
      renderPresentationShape(child, lines);
    } else if (child.local === "graphicFrame") {
      for (const table of findElements(child, "tbl")) {
        const rendered = renderPresentationTable(table);
        if (rendered.length > 0) lines.push(rendered);
      }
    } else if (child.local === "pic") {
      const properties = findFirst(child, "cNvPr");
      const description = attr(properties, "descr") ?? attr(properties, "title");
      if (description !== undefined && description.trim().length > 0) lines.push(`[Image: ${description.trim()}]`);
    } else if (child.local === "grpSp") {
      renderPresentationTree(child, lines);
    } else if (child.local === "alternateContent") {
      const choice = firstElement(child, "Choice") ?? firstElement(child, "Fallback");
      if (choice !== undefined) renderPresentationTree(choice, lines);
    }
  }
}

function extractSlideNotes(bytes: Buffer, slidePath: string): string[] {
  const relsPath = `${posix.dirname(slidePath)}/_rels/${posix.basename(slidePath)}.rels`;
  const relsXml = readZipText(bytes, relsPath);
  if (relsXml === undefined) return [];
  const relationships_ = parseRelationships(relsXml, posix.dirname(slidePath));
  const notesRelation = Array.from(relationships_.values()).find((relation) => relation.type.endsWith("/notesSlide"));
  if (notesRelation === undefined) return [];
  const notesXml = readZipText(bytes, notesRelation.target);
  if (notesXml === undefined) return [];
  try {
    const root = parseXml(notesXml);
    const lines: string[] = [];
    for (const shape of findElements(root, "sp")) {
      const placeholder = findFirst(shape, "ph");
      const type = attr(placeholder, "type");
      if (type === "sldNum" || type === "dt" || type === "ftr" || type === "hdr") continue;
      renderPresentationShape(shape, lines);
    }
    return lines;
  } catch {
    return [];
  }
}

export function extractPresentationText(bytes: Buffer): string {
  const presentation = requiredZipText(bytes, "ppt/presentation.xml");
  const relationships_ = parseRelationships(requiredZipText(bytes, "ppt/_rels/presentation.xml.rels"), "ppt");
  const root = parseXml(presentation);
  const list = findFirst(root, "sldIdLst");
  if (list === undefined) throw new Error("the presentation has no readable slide list");
  const slides: string[] = [];
  for (const slide of childElements(list, "sldId")) {
    const id = relationshipId(slide);
    const relation = id === undefined ? undefined : relationships_.get(id);
    if (relation === undefined) throw new Error("the presentation has an unreadable slide relationship");
    const slideRoot = parseXml(requiredZipText(bytes, relation.target));
    const tree = findFirst(slideRoot, "spTree") ?? slideRoot;
    const lines: string[] = [];
    renderPresentationTree(tree, lines);
    const notes = extractSlideNotes(bytes, relation.target);
    if (notes.length > 0) lines.push("Notes:", ...notes);
    slides.push([`Slide ${slides.length + 1}`, ...lines].join("\n"));
  }
  return normalizeDocumentText(slides.join("\n\n"));
}

function collectOdfInline(node: XmlElement): string {
  let result = "";
  for (const child of node.children) {
    if (typeof child === "string") {
      result += child;
      continue;
    }
    switch (child.local) {
      case "tab":
        result += "\t";
        break;
      case "line-break":
        result += "\n";
        break;
      case "s": {
        const count = Number(attr(child, "c") ?? "1");
        result += " ".repeat(Number.isFinite(count) ? Math.min(100, Math.max(1, Math.trunc(count))) : 1);
        break;
      }
      case "annotation":
      case "note":
        break;
      default:
        result += collectOdfInline(child);
    }
  }
  return result;
}

function renderOdfList(list: XmlElement, blocks: string[], depth: number): void {
  for (const item of childElements(list, "list-item")) {
    for (const child of childElements(item)) {
      if (child.local === "p" || child.local === "h") {
        const text = collectOdfInline(child).replace(/\s+/g, " ").trim();
        if (text.length > 0) blocks.push(`${"  ".repeat(depth)}- ${text}`);
      } else if (child.local === "list") {
        renderOdfList(child, blocks, depth + 1);
      }
    }
  }
}

function odfTableRows(table: XmlElement, maxRows = 5_000): string[][] {
  const rows: string[][] = [];
  for (const row of childElements(table, "table-row")) {
    const repeatRows = Math.min(1_000, Math.max(1, Number(attr(row, "number-rows-repeated") ?? "1") || 1));
    const cells: string[] = [];
    for (const cell of childElements(row)) {
      if (cell.local !== "table-cell" && cell.local !== "covered-table-cell") continue;
      const repeat = Math.min(1_000, Math.max(1, Number(attr(cell, "number-columns-repeated") ?? "1") || 1));
      const paragraphs = findElements(cell, "p").map((paragraph) => collectOdfInline(paragraph).replace(/\s+/g, " ").trim());
      let value = paragraphs.filter(Boolean).join(" ");
      if (value.length === 0) value = attr(cell, "value") ?? attr(cell, "string-value") ?? "";
      if (value.length === 0 && repeat > 1) continue;
      for (let index = 0; index < repeat; index += 1) cells.push(value);
    }
    for (let index = 0; index < repeatRows && rows.length < maxRows; index += 1) rows.push([...cells]);
  }
  return rows;
}

function renderOdfTextContainer(node: XmlElement, blocks: string[]): void {
  for (const child of childElements(node)) {
    switch (child.local) {
      case "h": {
        const level = Math.min(6, Math.max(1, Number(attr(child, "outline-level") ?? "1") || 1));
        const text = collectOdfInline(child).replace(/\s+/g, " ").trim();
        if (text.length > 0) blocks.push(`${"#".repeat(level)} ${text}`);
        break;
      }
      case "p": {
        const text = collectOdfInline(child).replace(/[ \t]+\n/g, "\n").trim();
        if (text.length > 0) blocks.push(text);
        break;
      }
      case "list":
        renderOdfList(child, blocks, 0);
        break;
      case "table": {
        const rendered = markdownTable(odfTableRows(child));
        if (rendered.length > 0) blocks.push(rendered);
        break;
      }
      case "section":
      case "index-body":
      case "chapter":
        renderOdfTextContainer(child, blocks);
        break;
      default:
        if (childElements(child).length > 0 && child.local !== "span") renderOdfTextContainer(child, blocks);
    }
  }
}

function renderOdfSpreadsheet(root: XmlElement): string {
  const sheets: string[] = [];
  for (const table of findElements(root, "table")) {
    const name = attr(table, "name") ?? `Sheet ${sheets.length + 1}`;
    const rows = odfTableRows(table).map((row) => row.join("\t"));
    sheets.push([`Sheet: ${name} (${rows.length} rows)`, ...rows].join("\n"));
  }
  return ["OpenDocument spreadsheet values; formulas are not evaluated.", sheets.join("\n\n")].join("\n");
}

function renderOdfPresentation(root: XmlElement): string {
  const pages = findElements(root, "page");
  const slides: string[] = [];
  for (const page of pages) {
    const lines: string[] = [];
    const visit = (node: XmlElement): void => {
      for (const child of childElements(node)) {
        if (child.local === "frame" || child.local === "custom-shape" || child.local === "rect"
          || child.local === "polygon" || child.local === "group") {
          const tables = childElements(child, "table");
          if (tables.length > 0) {
            for (const table of tables) {
              const rendered = markdownTable(odfTableRows(table));
              if (rendered.length > 0) lines.push(rendered);
            }
          } else {
            const paragraphs = findElements(child, "p").map((paragraph) => collectOdfInline(paragraph).replace(/\s+/g, " ").trim()).filter(Boolean);
            if (paragraphs.length > 0) lines.push(...paragraphs);
          }
          if (child.local === "group") visit(child);
        } else if (child.local === "table") {
          const rendered = markdownTable(odfTableRows(child));
          if (rendered.length > 0) lines.push(rendered);
        } else if (childElements(child).length > 0 && child.local !== "notes") {
          visit(child);
        }
      }
    };
    visit(page);
    const notes: string[] = [];
    for (const notesNode of childElements(page, "notes")) {
      for (const frame of findElements(notesNode, "frame")) {
        if (attr(frame, "class") !== "notes") continue;
        const paragraphs = findElements(frame, "p").map((paragraph) => collectOdfInline(paragraph).replace(/\s+/g, " ").trim()).filter(Boolean);
        notes.push(...paragraphs);
      }
    }
    if (notes.length > 0) lines.push("Notes:", ...notes);
    slides.push([`Slide ${slides.length + 1}`, ...lines].join("\n"));
  }
  return normalizeDocumentText(slides.join("\n\n"));
}

export function extractOdfText(bytes: Buffer, mimeType: string): string {
  const contentXml = readZipEntry(bytes, "content.xml");
  if (contentXml === undefined) throw new Error("the OpenDocument file has no readable content.xml");
  const root = parseXml(contentXml.toString("utf8"));
  const spreadsheet = findFirst(root, "spreadsheet");
  const presentation = findFirst(root, "presentation");
  const kind = mimeType === ODS_MIME_TYPE ? "spreadsheet"
    : mimeType === ODP_MIME_TYPE ? "presentation"
    : mimeType === ODT_MIME_TYPE ? "text"
    : spreadsheet !== undefined ? "spreadsheet"
    : presentation !== undefined ? "presentation" : "text";
  if (kind === "text") {
    const container = findFirst(root, "text") ?? root;
    const blocks: string[] = [];
    renderOdfTextContainer(container, blocks);
    return normalizeDocumentText(blocks.join("\n"));
  }
  if (kind === "spreadsheet") {
    return normalizeDocumentText(renderOdfSpreadsheet(spreadsheet ?? root));
  }
  if (presentation !== undefined || mimeType === ODP_MIME_TYPE) {
    return renderOdfPresentation(presentation ?? root);
  }
  throw new Error("the OpenDocument type is not supported");
}

export function htmlToText(html: string): string {
  const withoutHidden = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const structured = withoutHidden
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li\s*>/gi, "\n")
    .replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `\n\n${"#".repeat(Number(level))} `)
    .replace(/<\/h[1-6]\s*>/gi, "\n\n")
    .replace(/<tr\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, "\t")
    .replace(/<\/tr\s*>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|blockquote|pre|table|ul|ol)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  return normalizeDocumentText(decodeXmlEntities(structured)
    .replace(/[ \f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\t+\n/g, "\n"));
}

export function extractEpubText(bytes: Buffer): string {
  const containerXml = readZipEntry(bytes, "META-INF/container.xml");
  if (containerXml === undefined) throw new Error("the EPUB has no readable container.xml");
  const container = parseXml(containerXml.toString("utf8"));
  const rootFile = findFirst(container, "rootfile");
  const opfPath = attr(rootFile, "full-path");
  if (opfPath === undefined || opfPath.length === 0) throw new Error("the EPUB has no package document");
  const opfXml = readZipEntry(bytes, opfPath);
  if (opfXml === undefined) throw new Error("the EPUB package document is missing");
  const opf = parseXml(opfXml.toString("utf8"));
  const metadata = findFirst(opf, "metadata");
  const title = metadata === undefined ? "" : textContent(findFirst(metadata, "title") ?? { name: "", local: "", attrs: {}, children: [] }).trim();
  const creator = metadata === undefined ? "" : textContent(findFirst(metadata, "creator") ?? { name: "", local: "", attrs: {}, children: [] }).trim();
  const manifest = findFirst(opf, "manifest");
  const spine = findFirst(opf, "spine");
  if (manifest === undefined || spine === undefined) throw new Error("the EPUB has no readable spine");
  const baseDir = posix.dirname(opfPath);
  const items = new Map<string, { href: string; mediaType: string }>();
  for (const item of childElements(manifest, "item")) {
    const id = attr(item, "id");
    const href = attr(item, "href");
    if (id === undefined || href === undefined) continue;
    let decodedHref = href;
    try {
      decodedHref = decodeURIComponent(href);
    } catch {
      decodedHref = href;
    }
    const resolved = href.startsWith("/") ? posix.normalize(href).slice(1) : posix.normalize(posix.join(baseDir, decodedHref));
    items.set(id, { href: resolved, mediaType: attr(item, "media-type") ?? "" });
  }
  const header = [
    title.length > 0 ? `Title: ${title}` : "",
    creator.length > 0 ? `Author: ${creator}` : "",
  ].filter(Boolean);
  const chapters: string[] = [];
  for (const reference of childElements(spine, "itemref")) {
    const idref = attr(reference, "idref");
    const item = idref === undefined ? undefined : items.get(idref);
    if (item === undefined) continue;
    const entry = readZipEntry(bytes, item.href);
    if (entry === undefined) continue;
    const raw = decodeTextBytes(entry).text;
    const text = item.mediaType.includes("html") || /\.x?html?$/i.test(item.href)
      ? htmlToText(raw)
      : normalizeDocumentText(raw);
    if (text.length > 0) chapters.push(`[Chapter ${chapters.length + 1}]\n${text}`);
  }
  if (chapters.length === 0) throw new Error("the EPUB has no readable chapters");
  return normalizeDocumentText([...header, ...chapters].join("\n\n"));
}

function rtfCodepage(value: number): string {
  if (value === 936) return "gb18030";
  if (value === 950) return "big5";
  if (value === 65001) return "utf-8";
  if (value === 932) return "shift_jis";
  if (value === 949) return "euc-kr";
  return "windows-1252";
}

export function extractRtfText(bytes: Buffer): string {
  const source = bytes.toString("latin1");
  interface RtfState {
    skip: boolean;
    uc: number;
    codepage: string;
  }
  const stack: RtfState[] = [{ skip: false, uc: 1, codepage: "windows-1252" }];
  let output = "";
  let hexBytes: number[] = [];
  let skipCharacters = 0;
  let index = 0;
  const state = (): RtfState => stack[stack.length - 1]!;
  const flushHex = (): void => {
    if (hexBytes.length === 0) return;
    try {
      output += new TextDecoder(state().codepage).decode(new Uint8Array(hexBytes));
    } catch {
      output += Buffer.from(hexBytes).toString("latin1");
    }
    hexBytes = [];
  };
  const append = (text: string): void => {
    if (state().skip) return;
    flushHex();
    if (skipCharacters > 0) {
      if (text.length <= skipCharacters) {
        skipCharacters -= text.length;
        return;
      }
      text = text.slice(skipCharacters);
      skipCharacters = 0;
    }
    output += text;
  };
  const skipDestinations = new Set([
    "fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "footer",
    "footnote", "listtable", "listoverridetable", "rsidtbl", "generator", "xmlnstbl",
    "themedata", "colorschememapping", "latentstyles", "datastore", "fldinst", "filetbl",
    "revtbl", "pgdsctbl",
  ]);
  while (index < source.length) {
    const character = source[index]!;
    if (character === "{") {
      flushHex();
      stack.push({ ...state() });
      index += 1;
      continue;
    }
    if (character === "}") {
      flushHex();
      if (stack.length > 1) stack.pop();
      index += 1;
      continue;
    }
    if (character === "\\") {
      const next = source[index + 1] ?? "";
      if (next === "'") {
        const hex = source.slice(index + 2, index + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (!state().skip && skipCharacters === 0) hexBytes.push(Number.parseInt(hex, 16));
          else if (skipCharacters > 0) skipCharacters -= 1;
          index += 4;
          continue;
        }
      }
      if (next === "*") {
        state().skip = true;
        index += 2;
        continue;
      }
      if (next === "\\" || next === "{" || next === "}") {
        append(next);
        index += 2;
        continue;
      }
      if (next === "~") {
        append(" ");
        index += 2;
        continue;
      }
      if (next === "-" || next === "_") {
        index += 2;
        continue;
      }
      if (next === "\n" || next === "\r") {
        index += 2;
        continue;
      }
      const wordMatch = /^([a-zA-Z]+)(-?\d+)? ?/.exec(source.slice(index + 1));
      if (wordMatch !== null) {
        const word = wordMatch[1] ?? "";
        const numeric = wordMatch[2] === undefined ? undefined : Number(wordMatch[2]);
        index += 1 + wordMatch[0].length;
        if (skipDestinations.has(word)) {
          state().skip = true;
          continue;
        }
        if (word === "ansicpg" && numeric !== undefined) {
          state().codepage = rtfCodepage(numeric);
          continue;
        }
        if (word === "uc" && numeric !== undefined) {
          state().uc = Math.max(0, numeric);
          continue;
        }
        if (word === "u" && numeric !== undefined) {
          const codePoint = numeric < 0 ? numeric + 65_536 : numeric;
          if (codePoint >= 0 && codePoint <= 0xffff) append(String.fromCharCode(codePoint));
          skipCharacters = state().uc;
          continue;
        }
        if (word === "par" || word === "line") {
          append("\n");
          continue;
        }
        if (word === "page") {
          append("\n\n");
          continue;
        }
        if (word === "tab") {
          append("\t");
          continue;
        }
        if (word === "emdash") append("—");
        else if (word === "endash") append("–");
        else if (word === "bullet") append("•");
        else if (word === "lquote") append("‘");
        else if (word === "rquote") append("’");
        else if (word === "ldblquote") append("“");
        else if (word === "rdblquote") append("”");
        continue;
      }
      index += 2;
      continue;
    }
    if (character === "\r" || character === "\n") {
      index += 1;
      continue;
    }
    append(character);
    index += 1;
  }
  flushHex();
  return normalizeDocumentText(output.replace(/[ \t]{2,}/g, " "));
}

function decodeTransferBody(body: Buffer, encoding: string): Buffer {
  const normalized = encoding.trim().toLowerCase();
  if (normalized === "base64") {
    const compact = body.toString("latin1").replace(/\s+/g, "");
    return Buffer.from(compact, "base64");
  }
  if (normalized === "quoted-printable") {
    const source = body.toString("latin1").replace(/=\r?\n/g, "");
    const bytes: number[] = [];
    for (let index = 0; index < source.length; index += 1) {
      const character = source[index]!;
      if (character === "=" && /^[0-9a-fA-F]{2}$/.test(source.slice(index + 1, index + 3))) {
        bytes.push(Number.parseInt(source.slice(index + 1, index + 3), 16));
        index += 2;
      } else {
        bytes.push(source.charCodeAt(index) & 0xff);
      }
    }
    return Buffer.from(bytes);
  }
  return body;
}

function parseHeaderBlock(source: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let current = "";
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^[ \t]/.test(line) && current.length > 0) {
      headers[current] = `${headers[current] ?? ""} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    current = line.slice(0, colon).trim().toLowerCase();
    headers[current] = line.slice(colon + 1).trim();
  }
  return headers;
}

function parseHeaderParameters(value: string): { main: string; parameters: Record<string, string> } {
  const parts = value.split(";");
  const main = (parts.shift() ?? "").trim().toLowerCase();
  const parameters: Record<string, string> = {};
  for (const part of parts) {
    const equals = part.indexOf("=");
    if (equals <= 0) continue;
    const key = part.slice(0, equals).trim().toLowerCase();
    let parameter = part.slice(equals + 1).trim();
    if (parameter.startsWith('"') && parameter.endsWith('"')) parameter = parameter.slice(1, -1);
    parameters[key] = parameter;
  }
  return { main, parameters };
}

function decodeEncodedWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_match, charset: string, mode: string, payload: string) => {
    try {
      const bytes = mode.toLowerCase() === "b"
        ? Buffer.from(payload, "base64")
        : Buffer.from(payload.replace(/_/g, " ").replace(/=([0-9a-fA-F]{2})/g, (_m, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16))), "latin1");
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return payload;
    }
  });
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const marker = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let start = body.indexOf(marker);
  if (start < 0) return parts;
  while (start >= 0) {
    const next = body.indexOf(marker, start + marker.length);
    if (next < 0) break;
    let partStart = start + marker.length;
    if (body.subarray(partStart, partStart + 2).toString("latin1") === "--") break;
    if (body.subarray(partStart, partStart + 2).toString("latin1") === "\r\n") partStart += 2;
    else if (body[partStart] === 0x0a) partStart += 1;
    let partEnd = next;
    while (partEnd > partStart && (body[partEnd - 1] === 0x0a || body[partEnd - 1] === 0x0d)) partEnd -= 1;
    parts.push(body.subarray(partStart, partEnd));
    start = next;
  }
  return parts;
}

interface EmailExtraction {
  plain: string[];
  html: string[];
  attachments: string[];
}

function extractEmailPart(bytes: Buffer, into: EmailExtraction): void {
  const crlf = bytes.indexOf(Buffer.from("\r\n\r\n"));
  const lf = bytes.indexOf(Buffer.from("\n\n"));
  const separator = crlf >= 0 && (lf < 0 || crlf <= lf) ? { index: crlf, length: 4 } : lf >= 0 ? { index: lf, length: 2 } : undefined;
  const headerText = separator === undefined ? bytes.toString("utf8") : bytes.subarray(0, separator.index).toString("utf8");
  const body = separator === undefined ? Buffer.alloc(0) : bytes.subarray(separator.index + separator.length);
  const headers = parseHeaderBlock(headerText);
  const contentType = parseHeaderParameters(headers["content-type"] ?? "text/plain");
  const disposition = parseHeaderParameters(headers["content-disposition"] ?? "");
  const filename = disposition.parameters.filename ?? contentType.parameters.name;
  if (contentType.main.startsWith("multipart/") && contentType.parameters.boundary !== undefined) {
    for (const part of splitMultipart(body, contentType.parameters.boundary)) extractEmailPart(part, into);
    return;
  }
  if (disposition.main === "attachment" || filename !== undefined) {
    const label = filename ?? "attachment";
    into.attachments.push(`- ${label} (${contentType.main || "application/octet-stream"}, ${body.length} bytes)`);
    return;
  }
  const decoded = decodeTransferBody(body, headers["content-transfer-encoding"] ?? "");
  const charset = contentType.parameters.charset ?? "utf-8";
  let text: string;
  try {
    text = new TextDecoder(charset).decode(decoded);
  } catch {
    text = decodeTextBytes(decoded).text;
  }
  if (contentType.main === "text/html") into.html.push(text);
  else if (contentType.main === "text/plain" || contentType.main.length === 0) into.plain.push(text);
}

export function extractEmailText(bytes: Buffer): string {
  const crlf = bytes.indexOf(Buffer.from("\r\n\r\n"));
  const lf = bytes.indexOf(Buffer.from("\n\n"));
  const separator = crlf >= 0 && (lf < 0 || crlf <= lf) ? { index: crlf, length: 4 } : lf >= 0 ? { index: lf, length: 2 } : undefined;
  const headerText = separator === undefined ? bytes.toString("utf8") : bytes.subarray(0, separator.index).toString("utf8");
  const headers = parseHeaderBlock(headerText);
  const extraction: EmailExtraction = { plain: [], html: [], attachments: [] };
  extractEmailPart(bytes, extraction);
  const body = extraction.plain.length > 0
    ? extraction.plain.join("\n\n")
    : extraction.html.map(htmlToText).join("\n\n");
  const lines = [
    headers.subject === undefined ? "" : `Subject: ${decodeEncodedWords(headers.subject)}`,
    headers.from === undefined ? "" : `From: ${decodeEncodedWords(headers.from)}`,
    headers.to === undefined ? "" : `To: ${decodeEncodedWords(headers.to)}`,
    headers.cc === undefined ? "" : `Cc: ${decodeEncodedWords(headers.cc)}`,
    headers.date === undefined ? "" : `Date: ${decodeEncodedWords(headers.date)}`,
    body.trim().length > 0 ? normalizeDocumentText(body) : "",
    extraction.attachments.length > 0 ? `[Attachments]\n${extraction.attachments.join("\n")}` : "",
  ].filter(Boolean);
  if (lines.length === 0) throw new Error("the email has no readable headers or body");
  return lines.join("\n");
}

export function decodeTextBytes(bytes: Buffer): { text: string; encoding: string } {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: bytes.subarray(3).toString("utf8"), encoding: "utf-8" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), encoding: "utf-16le" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), encoding: "utf-16be" };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    for (const encoding of ["gb18030", "big5", "shift_jis"]) {
      try {
        const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        const controls = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g) ?? []).length;
        if (controls / Math.max(1, text.length) <= 0.01) return { text, encoding };
      } catch {
        // Try the next common local encoding. 继续尝试下一个常见本机编码。
      }
    }
    return { text: bytes.toString("utf8"), encoding: "utf-8" };
  }
}

export function detectZipPackage(bytes: Buffer): string | undefined {
  const entries = listZipEntries(bytes);
  if (entries === undefined) return undefined;
  const names = new Set(entries.map((entry) => entry.name));
  if (names.has("word/document.xml")) {
    const contentTypes = readZipText(bytes, "[Content_Types].xml") ?? "";
    return /macroEnabled/i.test(contentTypes) ? DOCM_MIME_TYPE : DOCX_MIME_TYPE;
  }
  if (names.has("xl/workbook.xml")) {
    const contentTypes = readZipText(bytes, "[Content_Types].xml") ?? "";
    return /macroEnabled/i.test(contentTypes) ? XLSM_MIME_TYPE : XLSX_MIME_TYPE;
  }
  if (names.has("ppt/presentation.xml")) {
    const contentTypes = readZipText(bytes, "[Content_Types].xml") ?? "";
    return /macroEnabled/i.test(contentTypes) ? PPTM_MIME_TYPE : PPTX_MIME_TYPE;
  }
  const mimetype = readZipText(bytes, "mimetype")?.trim();
  if (mimetype === ODT_MIME_TYPE || mimetype === ODS_MIME_TYPE || mimetype === ODP_MIME_TYPE || mimetype === EPUB_MIME_TYPE) {
    return mimetype;
  }
  if (names.has("META-INF/container.xml")) return EPUB_MIME_TYPE;
  return undefined;
}

export function detectOleDocumentMime(bytes: Buffer): string | undefined {
  const magic = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  if (bytes.length < magic.length || !bytes.subarray(0, magic.length).equals(magic)) return undefined;
  if (bytes.includes(Buffer.from("WordDocument", "utf16le"))) return DOC_MIME_TYPE;
  if (bytes.includes(Buffer.from("Workbook", "utf16le")) || bytes.includes(Buffer.from("Book", "utf16le"))) return XLS_MIME_TYPE;
  if (bytes.includes(Buffer.from("PowerPoint Document", "utf16le"))) return PPT_MIME_TYPE;
  return undefined;
}

export function imageMimeFromBytes(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  if (bytes.length >= 4 && (bytes.subarray(0, 4).toString("ascii") === "II*\u0000" || bytes.subarray(0, 4).toString("ascii") === "MM\u0000*")) return "image/tiff";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (/^(?:heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return "image/heic";
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return undefined;
}

export function imageMimeFromName(name: string): string | undefined {
  const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (extension === undefined) return undefined;
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "gif") return "image/gif";
  if (extension === "webp") return "image/webp";
  if (extension === "bmp") return "image/bmp";
  if (extension === "tif" || extension === "tiff") return "image/tiff";
  if (extension === "heic" || extension === "heif") return "image/heic";
  if (extension === "avif") return "image/avif";
  return undefined;
}
