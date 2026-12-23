// Zero-dependency file-format helpers shared by workspace setup and end-state grading.
// All parsers run locally with Node built-ins only, so CI needs no Python packages, VM, or Docker.
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { crc32 } from "node:zlib";

export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function parseCsv(text, { delimiter = ",", trimHeaders = true } = {}) {
  const source = String(text).replace(/^﻿/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    if (quoted) {
      if (ch === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell);
      if (row.some((value) => value !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    if (row.some((value) => value !== "")) rows.push(row);
  }
  if (rows.length === 0) return { headers: [], rows: [], records: [] };
  const headers = rows[0].map((header) => (trimHeaders ? header.trim() : header));
  const records = rows.slice(1).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])));
  return { headers, rows: rows.slice(1), records };
}

export function formatCsvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function serializeCsv(headers, records, { eol = "\n", trailingNewline = true } = {}) {
  const lines = [
    headers.map(formatCsvCell).join(","),
    ...records.map((record) => (Array.isArray(record) ? record : headers.map((key) => record[key])).map(formatCsvCell).join(",")),
  ];
  return `${lines.join(eol)}${trailingNewline ? eol : ""}`;
}

// Minimal ZIP reader/writer (stored entries only on write) for OOXML files.
// 最小 ZIP 读写（写入使用 store 存储），供 xlsx/docx 读写使用。
export function zipWrite(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += local.length + name.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, end]);
}

export function zipRead(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let eocd = -1;
  for (let index = data.length - 22; index >= Math.max(0, data.length - 65558); index -= 1) {
    if (data.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new Error("invalid zip archive");
  const count = data.readUInt16LE(eocd + 10);
  let cursor = data.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let item = 0; item < count; item += 1) {
    if (data.readUInt32LE(cursor) !== 0x02014b50) throw new Error("invalid zip central directory");
    const method = data.readUInt16LE(cursor + 10);
    const compressedSize = data.readUInt32LE(cursor + 20);
    const nameLength = data.readUInt16LE(cursor + 28);
    const extraLength = data.readUInt16LE(cursor + 30);
    const commentLength = data.readUInt16LE(cursor + 32);
    const localOffset = data.readUInt32LE(cursor + 42);
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const payload = data.subarray(start, start + compressedSize);
    if (method === 0) files.set(name, Buffer.from(payload));
    else if (method === 8) files.set(name, inflateRawSync(payload));
    else throw new Error(`unsupported zip method ${method}`);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

export function xmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function decodeEntities(text) {
  return String(text)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replace(/&#(\d+);/g, (_, digits) => String.fromCodePoint(Number(digits)))
    .replaceAll("&amp;", "&");
}

function columnName(index) {
  let value = index + 1;
  let name = "";
  while (value > 0) {
    value -= 1;
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

export function columnIndex(reference) {
  const letters = String(reference).match(/[A-Z]+/i)?.[0]?.toUpperCase() ?? "A";
  let value = 0;
  for (const letter of letters) value = value * 26 + (letter.charCodeAt(0) - 64);
  return value - 1;
}

// sheets: [{ name, rows: string[][] }] or { SheetName: rows }
export function writeXlsx(input) {
  const sheets = Array.isArray(input)
    ? input
    : Object.entries(input).map(([name, rows]) => ({ name, rows }));
  const sheetXml = (rows) => {
    const body = rows.map((row, rowIndex) => {
      const cells = row.map((value, colIndex) => {
        const ref = `${columnName(colIndex)}${rowIndex + 1}`;
        if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
        if (typeof value === "boolean") return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
      }).join("");
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    }).join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
  };
  const workbookSheets = sheets.map((sheet, index) => `<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("");
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets></workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`;
  return zipWrite([
    { name: "[Content_Types].xml", data: types },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels },
    ...sheets.map((sheet, index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml(sheet.rows) })),
  ]);
}

export function readXlsx(buffer) {
  const files = zipRead(buffer);
  const shared = [];
  const sharedXml = files.get("xl/sharedStrings.xml")?.toString("utf8");
  if (sharedXml) {
    for (const match of sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      shared.push([...match[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((item) => decodeEntities(item[1])).join(""));
    }
  }
  const workbookXml = files.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const relsXml = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8") ?? "";
  const targets = new Map();
  for (const match of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/g)) {
    const id = match[1].match(/Id="([^"]+)"/)?.[1];
    const target = match[1].match(/Target="([^"]+)"/)?.[1];
    if (id && target) targets.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\.\//, "")}`);
  }
  const sheets = [];
  for (const match of workbookXml.matchAll(/<sheet\b([^>]+)\/?>/g)) {
    const name = decodeEntities(match[1].match(/name="([^"]*)"/)?.[1] ?? "");
    const rid = match[1].match(/r:id="([^"]+)"/)?.[1];
    const target = targets.get(rid) ?? `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const xml = files.get(target)?.toString("utf8") ?? "";
    const rows = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g)) {
        const attrs = cellMatch[1] ?? cellMatch[3] ?? "";
        const inner = cellMatch[2] ?? "";
        const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1] ?? "A1";
        const type = attrs.match(/t="([^"]+)"/)?.[1];
        let value = "";
        if (type === "inlineStr") {
          value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((item) => decodeEntities(item[1])).join("");
        } else {
          const raw = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
          if (type === "s") value = shared[Number(raw)] ?? "";
          else if (type === "b") value = raw === "1";
          else if (raw !== "" && Number.isFinite(Number(raw))) value = Number(raw);
        }
        cells[columnIndex(ref)] = value;
      }
      rows.push(Array.from(cells, (item) => item ?? ""));
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

export function writeDocx(paragraphs) {
  const body = paragraphs.map((text) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`).join("");
  return zipWrite([
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>` },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: "word/document.xml", data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>` },
  ]);
}

export function readDocxText(buffer) {
  const xml = zipRead(buffer).get("word/document.xml")?.toString("utf8") ?? "";
  return [...xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].map((paragraph) =>
    [...paragraph[1].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((item) => decodeEntities(item[1])).join("")
  ).join("\n");
}

// Minimal single-page text PDF with uncompressed Helvetica stream.
// Text is ASCII (non-ASCII transliterated) to avoid font-embedding dependencies.
export function writePdf(lines) {
  const safe = lines.map((line) => String(line).replace(/[^\x20-\x7e]/g, "?").replace(/([\\()])/g, "\\$1"));
  const stream = `BT /F1 11 Tf 50 770 Td 15 TL ${safe.map((line, index) => `${index === 0 ? "" : "T* "}${`(${line})`} Tj`).join(" ")} ET`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    `5 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${object}\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

export function readPdfText(buffer) {
  const text = buffer.toString("latin1");
  const lines = [];
  for (const match of text.matchAll(/\(((?:\\.|[^\\()])*)\)\s*Tj/g)) {
    lines.push(match[1].replace(/\\([\\()])/g, "$1"));
  }
  return lines.join("\n");
}

function stripYamlComment(line) {
  let single = false;
  let double = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (ch === "'" && !double) single = !single;
    else if (ch === '"' && !single && line[index - 1] !== "\\") double = !double;
    else if (ch === "#" && !single && !double && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index).trimEnd();
  }
  return line;
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text === "" || text === "null" || text === "~") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    return inner === "" ? [] : splitInline(inner).map(parseScalar);
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    const out = {};
    for (const pair of splitInline(text.slice(1, -1))) {
      const idx = pair.indexOf(":");
      if (idx > 0) out[pair.slice(0, idx).trim().replace(/^['"]|['"]$/g, "")] = parseScalar(pair.slice(idx + 1));
    }
    return out;
  }
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function splitInline(text) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote) {
      if (ch === quote && text[index - 1] !== "\\") quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (text.slice(start).trim()) parts.push(text.slice(start).trim());
  return parts;
}

export function parseYamlSubset(text) {
  const lines = String(text).split(/\r?\n/)
    .map((raw) => ({ raw: stripYamlComment(raw), indent: raw.match(/^ */)[0].length }))
    .filter((item) => item.raw.trim() !== "" && item.raw.trim() !== "---");
  let cursor = 0;
  const parseBlock = (indent) => {
    if (cursor >= lines.length) return {};
    const isList = lines[cursor].raw.trim().startsWith("- ");
    const container = isList ? [] : {};
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new Error(`unexpected yaml indent at line: ${line.raw}`);
      const trimmed = line.raw.trim();
      if (isList) {
        if (!trimmed.startsWith("- ")) break;
        const rest = trimmed.slice(2).trim();
        cursor += 1;
        if (rest.includes(":") && !rest.startsWith("{")) {
          const colon = rest.indexOf(":");
          const item = { [rest.slice(0, colon).trim()]: parseScalar(rest.slice(colon + 1)) };
          if (lines[cursor] && lines[cursor].indent > indent) {
            const extra = parseBlock(lines[cursor].indent);
            Object.assign(item, extra);
          }
          container.push(item);
        } else {
          container.push(parseScalar(rest));
        }
      } else {
        const colon = trimmed.indexOf(":");
        if (colon < 0) throw new Error(`invalid yaml line: ${trimmed}`);
        const key = trimmed.slice(0, colon).trim().replace(/^['"]|['"]$/g, "");
        const valueText = trimmed.slice(colon + 1).trim();
        cursor += 1;
        if (valueText === "") {
          if (lines[cursor] && lines[cursor].indent > indent) container[key] = parseBlock(lines[cursor].indent);
          else container[key] = {};
        } else {
          container[key] = parseScalar(valueText);
        }
      }
    }
    return container;
  };
  return lines.length === 0 ? {} : parseBlock(lines[0].indent);
}

export function parseTomlSubset(text) {
  const root = {};
  let current = root;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const parts = line.slice(1, -1).split(".").map((part) => part.trim().replace(/^['"]|['"]$/g, ""));
      current = root;
      for (const part of parts) {
        if (!current[part] || typeof current[part] !== "object") current[part] = {};
        current = current[part];
      }
    } else {
      const equals = line.indexOf("=");
      if (equals < 0) continue;
      const key = line.slice(0, equals).trim().replace(/^['"]|['"]$/g, "");
      current[key] = parseScalar(line.slice(equals + 1));
    }
  }
  return root;
}

export function getByPath(object, dottedPath) {
  return String(dottedPath).split(".").reduce((value, key) => (value === null || value === undefined ? undefined : value[key]), object);
}

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    return deepEqual(aKeys, bKeys) && aKeys.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
}
