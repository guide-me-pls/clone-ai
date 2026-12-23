import assert from "node:assert/strict";
import test from "node:test";

import {
  parseTableCellReference,
  parseTableOcrTokens,
  resolveTableCellPoint,
  resolveTesseractBinary,
  tableCellPointTool,
} from "../src/main-agent/tools/table-cell-point.ts";

function tsvLine(text: string, left: number, top: number, width: number, height: number, confidence = 95): string {
  return ["5", "1", "1", "1", "1", "1", left, top, width, height, confidence, text].join("\t");
}

function fixtureTsv(): string {
  return [
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
    tsvLine("26", 83, 735, 15, 10),
    tsvLine("27", 83, 752, 15, 10),
    tsvLine("28", 83, 769, 15, 10),
    tsvLine("K", 927, 291, 8, 10),
    tsvLine("M", 1081, 291, 11, 10),
    tsvLine("N", 1160, 291, 9, 10),
    tsvLine("P", 1317, 291, 8, 10),
    tsvLine("Q", 1393, 291, 10, 12),
    tsvLine("R", 1473, 291, 8, 10),
    tsvLine("S", 1550, 291, 9, 10),
    tsvLine("T", 1628, 291, 9, 10),
    tsvLine("U", 1706, 291, 8, 10),
  ].join("\n");
}

function fakePng(width = 1920, height = 1080): string {
  const bytes = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 2;
  return bytes.toString("base64");
}

test("table OCR resolves I27 from labels and interpolates the missing column", () => {
  const reference = parseTableCellReference("Click the lower-right corner of cell in the 9th column and 27th row (labeled I27).");
  assert.deepEqual(reference, { column: "I", columnIndex: 9, row: 27 });
  const resolution = resolveTableCellPoint(parseTableOcrTokens(fixtureTsv()), reference!, 1920, 1080);
  assert.ok(resolution);
  assert.deepEqual(resolution.point, [814, 769]);
  assert.equal(resolution.nextRowToken?.text, "28");
  assert.ok(resolution.headerSlope > 70 && resolution.headerSlope < 85);
  assert.equal(parseTableCellReference("Select the row where the value in column A is 42"), undefined);
});

test("table_cell_point returns the resolved OCR point and falls back with an OCR error", async () => {
  const tool = tableCellPointTool({
    images: [{ mimeType: "image/png", data: fakePng() }],
    instruction: "Click the lower-right corner of cell I27.",
    ocr: async () => fixtureTsv(),
  });
  const result = await tool.run({}, { toolCallId: "table-1", signal: new AbortController().signal });
  assert.equal(result.isError, undefined);
  assert.match(result.content, /\[814, 769\]/);
  assert.match(result.content, /Result JSON:/);

  const missing = tableCellPointTool({
    images: [{ mimeType: "image/png", data: fakePng() }],
    instruction: "Click cell I27.",
    ocr: async () => "level\tpage_num\n5\t1",
  });
  const missingResult = await missing.run({}, { toolCallId: "table-2", signal: new AbortController().signal });
  assert.equal(missingResult.isError, true);
  assert.match(missingResult.content, /use view_image/i);
});

test("Tesseract resolves from absolute macOS candidates with a minimal GUI PATH", () => {
  const checked: string[] = [];
  const binary = resolveTesseractBinary({
    env: { PATH: "/usr/bin:/bin" },
    platform: "darwin",
    isExecutable: (path) => {
      checked.push(path);
      return path === "/opt/homebrew/bin/tesseract";
    },
  });
  assert.equal(binary, "/opt/homebrew/bin/tesseract");
  assert.deepEqual(checked, ["/opt/homebrew/bin/tesseract"]);
});

test("the explicit Tesseract override is authoritative and invalid paths fail clearly", () => {
  const overridden = resolveTesseractBinary({
    env: { PATH: "", CLONE_AI_TESSERACT_BIN: "/custom/bin/tesseract" },
    platform: "darwin",
    isExecutable: (path) => path === "/custom/bin/tesseract",
  });
  assert.equal(overridden, "/custom/bin/tesseract");

  assert.throws(
    () => resolveTesseractBinary({
      env: { PATH: "/usr/bin:/bin", CLONE_AI_TESSERACT_BIN: "/missing/tesseract" },
      platform: "darwin",
      isExecutable: () => false,
    }),
    /CLONE_AI_TESSERACT_BIN must name an executable file/,
  );
});
