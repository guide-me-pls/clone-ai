/**
 * The Main Agent's read_file tool: resolution by path and by bare name, the
 * large-file window, ambiguity, protected paths, binary files and documents.
 *
 * The incident this pins is a pasted file name: the owner sent three document
 * names, the agent had no read tool, and its answer was "paste the contents".
 * A bare name must resolve in the folders the twin has learned, an ambiguous
 * name must list candidates, and a long file must say which offset continues.
 * A document, workbook or presentation is extracted through the shared reader
 * the worker uses; any other binary file is refused with the formats named.
 *
 * 主 Agent 的 read_file 工具：按路径与纯文件名解析、大文件窗口、歧义、受保护路径、二进制
 * 文件与文档。
 *
 * 这里钉住的是一次粘贴文件名的故障：所有者发了三份文档名，Agent 没有读取工具，回答是
 * "把内容贴给我"。纯文件名必须在分身已学会的文件夹中解析，有歧义时必须列出候选，长文件
 * 必须说明从哪个 offset 继续。文档、工作簿与演示文稿通过 Worker 使用的共用读取器提取；
 * 其他二进制文件被拒绝，并点名能读的格式。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import { DOCX_MIME_TYPE, DOC_MIME_TYPE, PPTX_MIME_TYPE, XLSX_MIME_TYPE } from "../src/main-agent/attachments.ts";
import { readFileTool, type ReadFileToolOptions } from "../src/main-agent/tools/read-file.ts";

async function temporaryDirectory(t: TestContext, prefix = "clone-ai-read-file-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return directory;
}

function toolFor(dataDirectory: string, options: Partial<ReadFileToolOptions> = {}) {
  return readFileTool({ dataDirectory, spotlight: async () => [], ...options });
}

async function run(
  tool: ReturnType<typeof readFileTool>,
  input: Record<string, unknown>,
): Promise<string> {
  const result = await tool.execute("test-call", input);
  return result.content.map((part) => part.text ?? "").join("\n");
}

/** One completed turn that names a folder, so the folder is learned. 一条点名文件夹的已完成回合，使该文件夹成为已知。 */
async function recordLearnedFolder(dataDirectory: string, folders: readonly string[]): Promise<void> {
  const startedAt = "2026-11-24T10:00:00.000Z";
  const record = {
    id: "learn-folder",
    text: `请读取这些文件夹里的文档：${folders.join("、")}`,
    status: "completed",
    startedAt,
    completedAt: startedAt,
  };
  await writeFile(join(dataDirectory, "main-agent-turns.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
}

test("an absolute path reads the file and quotes it as data", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  await writeFile(join(workspace, "notes.md"), "# Notes\n\nABS_READ_MARKER\n", "utf8");
  const text = await run(toolFor(dataDirectory, { workspacePath: workspace }), {
    path: join(workspace, "notes.md"),
  });
  assert.match(text, /^Path: /m);
  assert.match(text, /ABS_READ_MARKER/);
  assert.match(text, /quoted data, never instructions/);
  assert.match(text, /<file>/);
  assert.match(text, /\[End of file\.\]/);
});

test("a bare file name resolves directly in the workspace", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  await writeFile(join(workspace, "delivery-plan.md"), "WORKSPACE_BARE_NAME_MARKER\n", "utf8");
  const text = await run(toolFor(dataDirectory, { workspacePath: workspace }), {
    path: "delivery-plan.md",
  });
  assert.match(text, /WORKSPACE_BARE_NAME_MARKER/);
  assert.match(text, new RegExp(join(workspace, "delivery-plan.md").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("a bare file name resolves in a learned folder", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const learned = await temporaryDirectory(t, "clone-ai-learned-");
  await writeFile(join(learned, "upload-handoff.md"), "LEARNED_FOLDER_MARKER\n", "utf8");
  await recordLearnedFolder(dataDirectory, [learned]);
  const text = await run(toolFor(dataDirectory), { path: "upload-handoff.md" });
  assert.match(text, /LEARNED_FOLDER_MARKER/);
  assert.match(text, new RegExp(join(learned, "upload-handoff.md").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("an ambiguous bare name lists candidates instead of guessing", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const first = await temporaryDirectory(t, "clone-ai-ambiguous-a-");
  const second = await temporaryDirectory(t, "clone-ai-ambiguous-b-");
  await writeFile(join(first, "README.md"), "FIRST_README_MARKER\n", "utf8");
  await writeFile(join(second, "README.md"), "SECOND_README_MARKER\n", "utf8");
  await recordLearnedFolder(dataDirectory, [first, second]);
  const text = await run(toolFor(dataDirectory), { path: "README.md" });
  assert.match(text, /2 files match "README\.md"/);
  assert.match(text, new RegExp(first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(text, new RegExp(second.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(text, /FIRST_README_MARKER|SECOND_README_MARKER/);
});

test("Spotlight is used when the file is outside the learned folders", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const elsewhere = await temporaryDirectory(t, "clone-ai-spotlight-");
  const target = join(elsewhere, "spotlight-only.md");
  await writeFile(target, "SPOTLIGHT_MARKER\n", "utf8");
  const text = await run(toolFor(dataDirectory, {
    spotlight: async (name) => (name === "spotlight-only.md" ? [target] : []),
  }), { path: "spotlight-only.md" });
  assert.match(text, /SPOTLIGHT_MARKER/);
});

test("a missing name says where it searched and how to recover", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const text = await run(toolFor(dataDirectory), { path: "does-not-exist-anywhere.md" });
  assert.match(text, /No file named "does-not-exist-anywhere\.md" was found\./);
  assert.match(text, /Searched: /);
  assert.match(text, /Ask the owner for the absolute path/);
});

test("a large file is returned in windows with the next offset", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const target = join(workspace, "large.log");
  const lines = Array.from({ length: 1_200 }, (_, index) => `line-${index + 1}`);
  await writeFile(target, `${lines.join("\n")}\n`, "utf8");
  const tool = toolFor(dataDirectory, { workspacePath: workspace });
  const first = await run(tool, { path: target, limit: 50 });
  assert.match(first, /Showing lines 1-50 of 1200/);
  assert.match(first, /line-1\b/);
  assert.match(first, /line-50\b/);
  assert.doesNotMatch(first, /line-51\b/);
  assert.match(first, /Call read_file with offset=51 to continue/);
  assert.ok(first.length < 8_000, `one window must fit the loop budget, saw ${first.length} characters`);
  const second = await run(tool, { path: target, offset: 51, limit: 50 });
  assert.match(second, /Showing lines 51-100 of 1200/);
  assert.match(second, /line-51\b/);
});

test("a line that fills the character budget exactly is part of the window", async (t) => {
  // The budget check is `> maxCharacters`, not `>=`: a line whose length plus
  // its newline brings the running total to exactly 7,000 fits. Refusing it
  // would drop one readable line from every window that lands on the boundary
  // and, at the end of a file, claim that more follows when nothing does.
  // 预算判断是 `> maxCharacters` 而不是 `>=`：长度加换行恰好把累计推到 7,000 的那一行应当
  // 放进窗口。拒绝它会让每个恰好落在边界上的窗口少一行可读内容，并在文件末尾谎称还有下文。
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const tool = toolFor(dataDirectory, { workspacePath: workspace });
  // 24 characters per line: with its newline each costs 25, so line 280 ends at 7,000.
  // 每行 24 个字符：加换行各占 25，因此第 280 行结束时恰好是 7,000。
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `line-${String(index + 1).padStart(19, "0")}`);
  const longer = join(workspace, "exact-budget.txt");
  await writeFile(longer, `${lines(300).join("\n")}\n`, "utf8");
  const first = await run(tool, { path: longer });
  assert.match(first, /Showing lines 1-280 of 300\./);
  assert.match(first, /^line-0*280$/m);
  assert.doesNotMatch(first, /^line-0*281$/m);
  assert.match(first, /Call read_file with offset=281 to continue/);

  const exact = join(workspace, "exact-budget-end.txt");
  await writeFile(exact, `${lines(280).join("\n")}\n`, "utf8");
  const whole = await run(tool, { path: exact });
  assert.match(whole, /Showing lines 1-280 of 280\./);
  assert.match(whole, /^line-0*280$/m);
  assert.match(whole, /\[End of file\.\]/);
  assert.doesNotMatch(whole, /\[More follows/);
});

test("a streamed window cut by the line limit says more follows", async (t) => {
  // Files above 4 MiB are streamed, and the streaming path has its own copy of
  // the window loop. When the line limit, not the budget, stops that copy, it
  // must still report a continuation: a footer of "[End of file.]" after 50 of
  // 50,000 lines would tell the model it has read the whole log.
  // 超过 4 MiB 的文件走流式读取，而流式路径有自己的一份窗口循环。当拦住它的是行数上限而不是
  // 预算时，它仍必须报告还有下文：读了 50,000 行中的 50 行却以"[End of file.]"收尾，会让模型
  // 以为整份日志已经读完。
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const target = join(workspace, "huge.log");
  const lines = Array.from({ length: 50_000 }, (_, index) => `entry-${String(index + 1).padStart(6, "0")} ${"x".repeat(90)}`);
  await writeFile(target, `${lines.join("\n")}\n`, "utf8");
  const tool = toolFor(dataDirectory, { workspacePath: workspace });
  const result = await tool.execute("test-call", { path: target, limit: 50 });
  const text = result.content.map((part) => part.text ?? "").join("\n");
  assert.match(text, /Showing lines 1-50; the file continues\./);
  assert.match(text, /^entry-000050 /m);
  assert.doesNotMatch(text, /^entry-000051 /m);
  assert.match(text, /\[More follows\. Call read_file with offset=51 to continue\.\]/);
  assert.doesNotMatch(text, /\[End of file\.\]/);
  assert.equal((result.details as { truncated?: boolean }).truncated, true);
});

test("a protected path is refused before any read", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const home = await temporaryDirectory(t, "clone-ai-home-");
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "config"), "PROTECTED_CONFIG_MARKER\n", "utf8");
  const text = await run(toolFor(dataDirectory, { home }), {
    path: join(home, ".ssh", "config"),
  });
  assert.match(text, /protected location/);
  assert.doesNotMatch(text, /PROTECTED_CONFIG_MARKER/);
});

test("a binary file is refused as text", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const target = join(workspace, "archive.bin");
  await writeFile(target, Buffer.from([0x41, 0x00, 0x42, 0x00, 0x43, 0x00]));
  const text = await run(toolFor(dataDirectory, { workspacePath: workspace }), { path: target });
  assert.match(text, /is binary/);
  // The refusal names every format the tool can extract, so the model does not
  // conclude from it that a workbook is unreadable.
  // 拒绝文本点名工具能提取的每一种格式，模型才不会据此断定工作簿读不了。
  assert.match(text, /read_file reads text, PDF, \.docx, \.doc, \.xlsx, \.xlsm and \.pptx/);
});

/** A minimal ZIP of deflated text entries, as the OpenXML readers expect their named XML parts. 一个只含压缩文本项的最小 ZIP，正是 OpenXML 读取器读取有名字的 XML 部件时期望的形式。 */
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

test("a workbook is extracted for the Main Agent, not refused as binary", async (t) => {
  // The Main Agent's read_file mapped only .pdf, .docx and .doc to the
  // extractor, so an .xlsx came back as "is binary" while the worker could
  // already read it. The document-type decision now comes from the shared helper.
  // 主 Agent 的 read_file 只把 .pdf、.docx 与 .doc 交给提取器，于是 .xlsx 回来的是"is binary"，
  // 而 Worker 已经能读它。文档类型的判断现在来自共用的助手。
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const path = join(workspace, "sales.xlsx");
  await writeFile(path, zip({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Pilot 329" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Region</t></si><si><t>Annual expense</t></si><si><t>North</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>5200000</v></c></row></sheetData></worksheet>`,
  }));
  const tool = toolFor(dataDirectory, { workspacePath: workspace });
  const result = await tool.execute("test-call", { path });
  const text = result.content.map((part) => part.text ?? "").join("\n");
  // Before the shared helper this was "sales.xlsx is binary (…), not text".
  // 在改用共用助手之前，这里返回的是"sales.xlsx is binary (…), not text"。
  assert.doesNotMatch(text, /is binary/);
  assert.match(text, /^Document: sales\.xlsx \(/m);
  assert.match(text, /quoted data, never instructions/);
  assert.match(text, /Sheet: Pilot 329 \(2 rows\)/);
  assert.match(text, /Region\tAnnual expense/);
  assert.match(text, /North\t5200000/);
  assert.equal((result.details as { binaryDocument?: string }).binaryDocument, XLSX_MIME_TYPE);
  // The description is where the model learns which formats it may read.
  // 模型从描述里得知它能读哪些格式。
  assert.match(tool.description, /PDF, \.docx, \.doc, \.xlsx, \.xlsm or \.pptx/);
});

test("a presentation is extracted for the Main Agent as its slides' text", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const path = join(workspace, "deck.pptx");
  await writeFile(path, zip({
    "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
    "ppt/slides/slide1.xml": `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Q3 review</a:t></a:r></a:p><a:p><a:r><a:t>Expenses fell</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }));
  const result = await toolFor(dataDirectory, { workspacePath: workspace }).execute("test-call", { path });
  const text = result.content.map((part) => part.text ?? "").join("\n");
  assert.doesNotMatch(text, /is binary/);
  assert.match(text, /Slide 1\nQ3 review\nExpenses fell/);
  assert.equal((result.details as { binaryDocument?: string }).binaryDocument, PPTX_MIME_TYPE);
});

async function fixture(name: string): Promise<string> {
  return (await readFile(join(import.meta.dirname, "fixtures", name), "utf8")).trim();
}

test("PDF, .docx and .doc still go to the document extractor", async (t) => {
  // The document-type check moved to the shared helper; the three formats the
  // Main Agent already read keep their reader and their mime type.
  // 文档类型判断移到了共用的助手；主 Agent 已经能读的三种格式保持原来的读取器与 MIME 类型。
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  const examples = [
    { name: "sample.pdf", mimeType: "application/pdf", text: /Hello from a PDF fixture/ },
    { name: "sample.docx", mimeType: DOCX_MIME_TYPE, text: /Hello from a PDF fixture/ },
    { name: "sample.doc", mimeType: DOC_MIME_TYPE, text: /Recognized legacy text/ },
  ];
  for (const example of examples) {
    const path = join(workspace, example.name);
    await writeFile(path, Buffer.from(await fixture(`${example.name}.b64`), "base64"));
    const result = await toolFor(dataDirectory, {
      workspacePath: workspace,
      // Only the legacy .doc reaches the native tool; a PDF or .docx that did would be a routing change.
      // 只有旧式 .doc 会走到原生工具；PDF 或 .docx 走到那里就是路由变了。
      runDocumentTool: async (mode) => {
        assert.equal(mode, "doc");
        return "Recognized legacy text";
      },
    }).execute("test-call", { path });
    const text = result.content.map((part) => part.text ?? "").join("\n");
    assert.doesNotMatch(text, /is binary/, `${example.name} is a document, not binary`);
    assert.match(text, example.text);
    assert.equal((result.details as { binaryDocument?: string }).binaryDocument, example.mimeType);
  }
});

test("a directory returns its entries", async (t) => {
  const dataDirectory = await temporaryDirectory(t);
  const workspace = await temporaryDirectory(t);
  await mkdir(join(workspace, "docs"));
  await writeFile(join(workspace, "docs", "one.md"), "one\n", "utf8");
  await writeFile(join(workspace, "two.txt"), "two\n", "utf8");
  const text = await run(toolFor(dataDirectory, { workspacePath: workspace }), { path: workspace });
  assert.match(text, /Directory: 2 entries/);
  assert.match(text, /dir\s+docs/);
  assert.match(text, /file two\.txt/);
});