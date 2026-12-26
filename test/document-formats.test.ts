/**
 * Structure-aware extraction for the shared document pipeline.
 *
 * 共享文档管线的结构化提取回归测试。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import {
  DOCX_MIME_TYPE,
  EML_MIME_TYPE,
  EPUB_MIME_TYPE,
  ODP_MIME_TYPE,
  ODS_MIME_TYPE,
  ODT_MIME_TYPE,
  PPTX_MIME_TYPE,
  RTF_MIME_TYPE,
  XLSX_MIME_TYPE,
  XLS_MIME_TYPE,
} from "../src/main-agent/attachments.ts";
import { extractBinaryDocuments } from "../src/main-agent/document-extract.ts";
import { decodeTextBytes } from "../src/main-agent/document-formats.ts";
import { readFileTool, type ReadFileToolOptions } from "../src/main-agent/tools/read-file.ts";

function zip(entries: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const filename = Buffer.from(name);
    const data = Buffer.from(text);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    localParts.push(local, filename, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centralParts.length / 2, 8);
  end.writeUInt16LE(centralParts.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, end]);
}

function binary(name: string, mimeType: string, data: Buffer) {
  return { type: "binary-document" as const, name, mimeType, data: data.toString("base64") };
}

async function extract(name: string, mimeType: string, data: Buffer) {
  const result = await extractBinaryDocuments([binary(name, mimeType, data)], { remainingCharacters: 5_000 });
  assert.equal(result.ok, true, result.ok ? undefined : result.error);
  return result.ok ? result.documents[0]!.text : "";
}

async function temporaryDirectory(t: TestContext, prefix = "clone-ai-formats-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

function toolFor(dataDirectory: string, options: Partial<ReadFileToolOptions> = {}) {
  return readFileTool({ dataDirectory, spotlight: async () => [], ...options });
}

test("DOCX keeps headings, tables and comments", async () => {
  const document = zip({
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly report</w:t></w:r></w:p>
      <w:p><w:r><w:t>Intro </w:t></w:r><w:r><w:t>Tom &amp; Jerry</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Sales</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    </w:body></w:document>`,
    "word/comments.xml": `<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="0" w:author="Ana"><w:p><w:r><w:t>Check numbers</w:t></w:r></w:p></w:comment></w:comments>`,
  });
  const text = await extract("report.docx", DOCX_MIME_TYPE, document);
  assert.match(text, /^# Quarterly report/m);
  assert.match(text, /Intro Tom & Jerry/);
  assert.match(text, /\| Region \| Sales \|/);
  assert.match(text, /\| North \| 42 \|/);
  assert.match(text, /\[Comments\]/);
  assert.match(text, /Ana: Check numbers/);
});

test("XLSX formats date styles and preserves uncached formulas", async () => {
  const workbook = zip({
    "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/styles.xml": `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Total</t></is></c></row>
      <row r="2"><c r="A2" s="1"><v>45292</v></c><c r="B2"><f>SUM(B1:B2)</f><v></v></c></row>
    </sheetData></worksheet>`,
  });
  const text = await extract("dates.xlsx", XLSX_MIME_TYPE, workbook);
  assert.match(text, /Sheet: Dates \(2 rows\)/);
  assert.match(text, /Date\tTotal/);
  assert.match(text, /2024-01-01\t\[formula: =SUM\(B1:B2\)\]/);
  assert.match(text, /formatted date cells were converted/);
});

test("PPTX keeps slide order, tables and speaker notes", async () => {
  const presentation = zip({
    "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
    "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
      <p:sp><p:txBody><a:p><a:r><a:t>Q4 plan</a:t></a:r></a:p></p:txBody></p:sp>
      <p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Value</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Margin</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>18%</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>
    </p:spTree></p:cSld></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
    "ppt/notesSlides/notesSlide1.xml": `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Remember to mention margin</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
  });
  const text = await extract("deck.pptx", PPTX_MIME_TYPE, presentation);
  assert.match(text, /Slide 1\nQ4 plan/);
  assert.match(text, /\| Metric \| Value \|/);
  assert.match(text, /\| Margin \| 18% \|/);
  assert.match(text, /Notes:\nRemember to mention margin/);
});

test("OpenDocument text, spreadsheet and presentation containers are structured", async () => {
  const textDocument = zip({
    "content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:text>
      <text:h text:outline-level="1">Project brief</text:h><text:p>Hello <text:span>world</text:span></text:p>
      <table:table><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell></table:table-row></table:table>
    </office:text></office:body></office:document-content>`,
  });
  const text = await extract("brief.odt", ODT_MIME_TYPE, textDocument);
  assert.match(text, /^# Project brief/m);
  assert.match(text, /Hello world/);
  assert.match(text, /\| A \| B \|/);

  const spreadsheet = zip({
    "content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet>
      <table:table table:name="Budget"><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Cost</text:p></table:table-cell></table:table-row>
      <table:table-row><table:table-cell><text:p>Travel</text:p></table:table-cell><table:table-cell office:value="120"><text:p>120</text:p></table:table-cell></table:table-row></table:table>
    </office:spreadsheet></office:body></office:document-content>`,
  });
  const sheet = await extract("budget.ods", ODS_MIME_TYPE, spreadsheet);
  assert.match(sheet, /Sheet: Budget \(2 rows\)/);
  assert.match(sheet, /Item\tCost/);
  assert.match(sheet, /Travel\t120/);

  const presentation = zip({
    "content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body><office:presentation>
      <draw:page draw:name="Slide 1"><draw:frame><draw:text-box><text:p>Roadmap</text:p></draw:text-box></draw:frame>
      <presentation:notes><draw:frame presentation:class="notes"><draw:text-box><text:p>Remember margin</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>
    </office:presentation></office:body></office:document-content>`,
  });
  const slides = await extract("roadmap.odp", ODP_MIME_TYPE, presentation);
  assert.match(slides, /Slide 1\nRoadmap/);
  assert.match(slides, /Notes:\nRemember margin/);
});

test("EPUB follows the package spine and converts chapter HTML to text", async () => {
  const book = zip({
    "mimetype": EPUB_MIME_TYPE,
    "META-INF/container.xml": `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    "OEBPS/content.opf": `<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Field Notes</dc:title><dc:creator>Ada</dc:creator></metadata><manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    "OEBPS/chapter1.xhtml": `<html><body><h1>Arrival</h1><p>The camp was quiet.</p></body></html>`,
  });
  const text = await extract("notes.epub", EPUB_MIME_TYPE, book);
  assert.match(text, /^Title: Field Notes/m);
  assert.match(text, /Author: Ada/);
  assert.match(text, /\[Chapter 1\]/);
  assert.match(text, /# Arrival/);
  assert.match(text, /The camp was quiet\./);
});

test("RTF control words and Unicode escapes become readable text", async () => {
  const rtf = Buffer.from("{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}}\\b Hello\\b0\\par Second \\u8212? line}", "latin1");
  const text = await extract("note.rtf", RTF_MIME_TYPE, rtf);
  assert.match(text, /Hello/);
  assert.match(text, /Second — line/);
});

test("EML decodes encoded headers, multipart bodies and attachment metadata", async () => {
  const eml = Buffer.from([
    "From: Ana <ana@example.com>",
    "To: Team <team@example.com>",
    "Subject: =?UTF-8?B?5ZGo5oql?=",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="mix"',
    "",
    "--mix",
    'Content-Type: multipart/alternative; boundary="alt"',
    "",
    "--alt",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Budget =E6=89=B9=E5=87=86",
    "--alt",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>HTML fallback</p>",
    "--alt--",
    "--mix",
    "Content-Type: application/pdf; name=report.pdf",
    'Content-Disposition: attachment; filename="report.pdf"',
    "",
    "PDFBYTES",
    "--mix--",
  ].join("\r\n"), "utf8");
  const text = await extract("message.eml", EML_MIME_TYPE, eml);
  assert.match(text, /Subject: 周报/);
  assert.match(text, /Budget 批准/);
  assert.match(text, /\[Attachments\]/);
  assert.match(text, /report\.pdf/);
});

test("image OCR uses the shared runner and falls back when the native helper is missing", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const result = await extractBinaryDocuments([binary("scan.png", "image/png", png)], {
    remainingCharacters: 1_000,
    runDocumentTool: async (mode) => {
      assert.equal(mode, "ocr-image");
      return "Scanned invoice 42";
    },
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.match(result.documents[0]!.text, /Scanned invoice 42/);

  const unavailable = Object.assign(new Error("missing helper"), { code: "document-helper-unavailable" });
  const fallback = await extractBinaryDocuments([binary("scan.png", "image/png", png)], {
    remainingCharacters: 1_000,
    runDocumentTool: async () => { throw unavailable; },
    runImageOcr: async () => "Tesseract fallback text",
  });
  assert.equal(fallback.ok, true);
  if (fallback.ok) assert.match(fallback.documents[0]!.text, /Tesseract fallback text/);
});

test("legacy XLS conversion is injected and routed through the workbook reader", async () => {
  const xlsx = zip({
    "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Legacy" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Old value</t></is></c></row></sheetData></worksheet>`,
  });
  const ole = Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.from("Workbook", "utf16le"),
  ]);
  const result = await extractBinaryDocuments([binary("legacy.xls", XLS_MIME_TYPE, ole)], {
    remainingCharacters: 1_000,
    runLibreOffice: async (_bytes, input, output) => {
      assert.equal(input, "xls");
      assert.equal(output, "xlsx");
      return xlsx;
    },
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.match(result.documents[0]!.text, /Old value/);
});

test("read_file extracts OpenDocument and OCRs images through the same pipeline", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const ods = zip({
    "content.xml": `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet><table:table table:name="Plan"><table:table-row><table:table-cell><text:p>Task</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>Ship parser</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
  });
  await writeFile(join(workspace, "plan.ods"), ods);
  const odsResult = await toolFor(dataDirectory, { workspacePath: workspace }).execute("test", { path: join(workspace, "plan.ods") });
  const odsText = odsResult.content.map((part) => part.text ?? "").join("\n");
  assert.match(odsText, /Sheet: Plan \(2 rows\)/);
  assert.match(odsText, /Ship parser/);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(workspace, "scan.png"), png);
  const imageResult = await toolFor(dataDirectory, {
    workspacePath: workspace,
    runDocumentTool: async (mode) => {
      assert.equal(mode, "ocr-image");
      return "Invoice from image";
    },
  }).execute("test", { path: join(workspace, "scan.png") });
  const imageText = imageResult.content.map((part) => part.text ?? "").join("\n");
  assert.match(imageText, /Invoice from image/);
});

test("text decoding honors UTF-16 BOM and GB18030 fallback", () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("你好 UTF16", "utf16le")]);
  assert.equal(decodeTextBytes(utf16).text, "你好 UTF16");
  const gb18030 = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // 你好 in GB18030. 你好 的 GB18030 编码。
  assert.equal(decodeTextBytes(gb18030).text, "你好");
});
