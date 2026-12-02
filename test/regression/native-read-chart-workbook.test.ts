/** Reproduce workbook reads with a chart sheet. 重现包含图表工作表的工作簿读取问题。 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import { fileTools } from "../../src/workers/native-worker-factory.ts";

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

function workbook(withChart: boolean): Buffer {
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const entries: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/>${withChart ? '<sheet name="Chart 1" sheetId="2" r:id="rId2"/>' : ""}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>${withChart ? `<Relationship Id="rId2" Type="${rel}/chartsheet" Target="chartsheets/sheet1.xml"/>` : ""}<Relationship Id="${withChart ? "rId3" : "rId2"}" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Region</t></si><si><t>Annual expense</t></si><si><t>North</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><f>96*7368*12</f><v>59268317</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>South</t></is></c><c r="B3"><v>5200000</v></c></row></sheetData></worksheet>`,
  };
  if (withChart) {
    entries["xl/chartsheets/sheet1.xml"] = `<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheetPr/><sheetViews/><drawing r:id="rId1"/></chartsheet>`;
    entries["xl/chartsheets/_rels/sheet1.xml.rels"] = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`;
    entries["xl/drawings/drawing1.xml"] = `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"/>`;
    entries["xl/drawings/_rels/drawing1.xml.rels"] = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/chart" Target="../charts/chart1.xml"/></Relationships>`;
    entries["xl/charts/chart1.xml"] = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:numCache><c:pt idx="0"><c:v>222</c:v></c:pt><c:pt idx="1"><c:v>333</c:v></c:pt></c:numCache></c:chart></c:chartSpace>`;
  }
  return zip(entries);
}

test("a chart sheet is named and skipped and every worksheet is read", async () => {
  const directory = mkdtempSync(join(tmpdir(), "native-chart-workbook-"));
  try {
    const path = join(directory, "chart-book.xlsx");
    writeFileSync(path, workbook(true));
    const read = fileTools().find((tool) => tool.name === "read_file")!;
    const result = await read.run({ name: "read_file", input: { path } }, { workspace: directory });
    assert.ok(result.isError !== true, "a chart sheet must not prevent workbook extraction");
    assert.match(result.output, /^\(\d+ lines total; showing 1-\d+/, "output should use the text window header");
    assert.match(result.output, /Sheet: Data \(3 rows\)/, "output should name the worksheet and its row count");
    assert.match(result.output, /Region\tAnnual expense/, "output should contain the header row");
    assert.match(result.output, /North\t59268317/, "output should contain the stored formula value");
    assert.match(result.output, /South\t5200000/, "output should contain the final row");
    assert.match(result.output, /Sheet: Chart 1 \(chart sheet, no cells\)/, "output should name the skipped chart sheet");
    assert.ok(result.output.indexOf("Sheet: Chart 1 (chart sheet, no cells)") > result.output.indexOf("South\t5200000"), "sheets should retain workbook order");
    assert.ok(!result.output.includes("unreadable worksheet relationship"), "the chart sheet must not be treated as a broken worksheet");
    assert.ok(!result.output.includes("222"), "chart cache values should not be read");
    assert.ok(!result.output.includes("333"), "chart cache values should not be read");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a worksheet-only workbook retains its exact output", async () => {
  const directory = mkdtempSync(join(tmpdir(), "native-workbook-control-"));
  try {
    const path = join(directory, "data.xlsx");
    writeFileSync(path, workbook(false));
    const read = fileTools().find((tool) => tool.name === "read_file")!;
    const result = await read.run({ name: "read_file", input: { path } }, { workspace: directory });
    assert.ok(result.isError !== true, "worksheet-only workbook extraction should succeed");
    assert.equal(result.output.slice(result.output.indexOf("\n") + 1), "Workbook values as stored; a date may appear as its serial number; formulas are not evaluated.\nSheet: Data (3 rows)\nRegion\tAnnual expense\nNorth\t59268317\nSouth\t5200000", "worksheet-only output should remain unchanged");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
