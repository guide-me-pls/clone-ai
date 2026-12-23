import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentToolSpec } from "../src/agent/loop.ts";
import {
  imagePointGuardHooks,
  imagePointReplyRequested,
  readDeterministicImagePoint,
  runNativeMainAgentTurn,
  shouldAutoResolveTableLabel,
} from "../src/main-agent/native-runtime.ts";
import {
  parseTableOcrTokens,
  type TableOcrToken,
} from "../src/main-agent/tools/table-cell-point.ts";
import {
  parseTableLabelRequest,
  resolveTableLabelPoint,
  tableLabelPointTool,
} from "../src/main-agent/tools/table-label-point.ts";

function tsvLine(text: string, left: number, top: number, width: number, height: number, confidence = 95): string {
  return ["5", "1", "1", "1", "1", "1", left, top, width, height, confidence, text].join("\t");
}

function fixtureTsv(): string {
  return [
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
    tsvLine("A", 147, 251, 10, 10),
    tsvLine("B", 223, 251, 8, 10),
    tsvLine("C", 300, 251, 8, 10),
    tsvLine("D", 376, 251, 9, 10),
    tsvLine("E", 454, 251, 7, 10),
    tsvLine("F", 532, 251, 7, 10),
    tsvLine("G", 608, 251, 8, 10),
    tsvLine("Feb", 267, 268, 26, 12),
    tsvLine("Mar", 344, 268, 28, 12),
    tsvLine("‘Apr", 420, 268, 27, 15),
    tsvLine("May", 498, 268, 30, 15),
    tsvLine("Jun", 573, 268, 24, 15),
    tsvLine("40", 82, 423, 16, 10),
    tsvLine("40", 176, 439, 14, 9),
    tsvLine("41", 82, 440, 15, 10),
    tsvLine("41", 176, 456, 14, 9),
    tsvLine("42", 82, 457, 16, 10),
    tsvLine("42", 176, 473, 14, 9),
    tsvLine("43", 82, 474, 16, 10),
    tsvLine("43", 176, 490, 14, 9),
    tsvLine("44", 82, 491, 16, 10),
    tsvLine("44", 176, 507, 14, 9),
    tsvLine("15", 83, 563, 15, 10),
    tsvLine("16", 83, 584, 15, 10),
    tsvLine("17", 83, 605, 15, 10),
  ].join("\n");
}

function tokens(): TableOcrToken[] {
  return parseTableOcrTokens(fixtureTsv());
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

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("table label parser distinguishes rows, columns, value rows and named headers", () => {
  assert.deepEqual(parseTableLabelRequest("Select the entire row 16."), { kind: "row", row: 16 });
  assert.deepEqual(parseTableLabelRequest("Select the entire column B."), { kind: "column", column: "B" });
  assert.deepEqual(
    parseTableLabelRequest("Select the row where the value in column A is 42."),
    { kind: "value-row", column: "A", value: "42" },
  );
  assert.deepEqual(parseTableLabelRequest("Apr Column"), { kind: "named-column", label: "Apr" });
  assert.deepEqual(
    parseTableLabelRequest(
      "Find: Apr Column. For an entire spreadsheet row/column, or a named column header, call table_label_point.",
    ),
    { kind: "named-column", label: "Apr" },
  );
  assert.deepEqual(parseTableLabelRequest("选择第 16 行"), { kind: "row", row: 16 });
  assert.deepEqual(parseTableLabelRequest("A 列值为 42 的整行"), { kind: "value-row", column: "A", value: "42" });
  assert.equal(shouldAutoResolveTableLabel("Find: Apr Column. Reply with a JSON array [x, y]."), true);
  assert.equal(shouldAutoResolveTableLabel("Select the entire row 16."), true);
  assert.equal(
    shouldAutoResolveTableLabel("Click on the lower right corner of cell in the 9th column and 27th row (this cell is labeled as I27)"),
    false,
  );
  assert.equal(
    shouldAutoResolveTableLabel("row 2, column 3 of “Symbol Shapes” section"),
    false,
  );
  for (const rejected of [
    "Choose the bottom color of the blue column in the background color set.",
    "Click the second column of the 31st row.",
    "Click on the product of row 12",
    "Click to select row 12",
    "Insert column after",
    "middle option among the chart variants for Column type charts",
    "Insert Column Break for this file by clicking the corresponding element",
    "Choose the picture in the middle of row 2.",
    "Choose the blue color from row 1 the third",
    "In the dropdown panel choose the shape in the middle of the 5th row.",
  ]) {
    assert.equal(
      shouldAutoResolveTableLabel(`The attached image is a screenshot. Find: ${rejected}. You may call view_image. Reply with ONLY a JSON array [x, y].`),
      false,
      rejected,
    );
  }
});

test("automatic label preflight audit stays on genuine spreadsheet labels across upstream OSWorld-G", async (t) => {
  const root = join(process.cwd(), "benchmark", "grounding");
  const brutal = JSON.parse(await readFile(join(root, "manifest.brutal.json"), "utf8")) as {
    cases: Array<{ id: string; image: string; instruction: string; bbox: [number, number, number, number] }>;
  };
  const targets = brutal.cases.filter((item) => shouldAutoResolveTableLabel(`Find: ${item.instruction}.`));
  assert.equal(targets.length, 3);
  assert.deepEqual(targets.map((item) => item.instruction).sort(), [
    "Apr Column",
    "Select the entire row 16",
    "Select the row where the value in column A is 42",
  ]);
  for (const item of targets) {
    const data = (await readFile(join(root, item.image))).toString("base64");
    const tool = tableLabelPointTool({
      images: [{ mimeType: "image/png", data }],
      instruction: item.instruction,
      // CI runners do not install Tesseract; unit tests inject deterministic TSV.
      // CI 运行器不安装 Tesseract；单元测试注入确定性的 TSV。
      ocr: async () => fixtureTsv(),
    });
    const result = await tool.run({}, { toolCallId: item.id, signal: new AbortController().signal });
    assert.equal(result.isError, undefined, item.id);
    const match = /Result JSON: (\{[^\n]+\})/.exec(result.content);
    const point = (JSON.parse(match![1]!) as { point: [number, number] }).point;
    const [x1, y1, x2, y2] = item.bbox;
    assert.ok(point[0] >= x1 && point[0] <= x2 && point[1] >= y1 && point[1] <= y2, `${item.id} point ${point}`);
  }
  t.diagnostic(`Audited ${targets.length} brutal preflight targets`);
});

test("table label resolution returns the row handle, value-row handle and named column header", () => {
  const directRow = resolveTableLabelPoint(tokens(), { kind: "row", row: 16 }, 1920, 1080);
  assert.ok(directRow);
  assert.deepEqual(directRow.point, [91, 589]);

  const valueRow = resolveTableLabelPoint(
    tokens(),
    { kind: "value-row", column: "A", value: "42" },
    1920,
    1080,
  );
  assert.ok(valueRow);
  assert.deepEqual(valueRow.point, [90, 478]);
  assert.ok(valueRow.point[0] >= 69.9 && valueRow.point[0] <= 110.5);
  assert.ok(valueRow.point[1] >= 469.4 && valueRow.point[1] <= 486.2);

  const named = resolveTableLabelPoint(tokens(), { kind: "named-column", label: "Apr" }, 1920, 1080);
  assert.ok(named);
  assert.deepEqual(named.point, [458, 256]);
  assert.equal(named.headerToken?.text, "E");
  assert.ok(named.point[0] >= 418.7 && named.point[0] <= 495.4);
  assert.ok(named.point[1] >= 245.4 && named.point[1] <= 265.4);
});

test("table_label_point returns a deterministic point and falls back when OCR has no labels", async () => {
  const tool = tableLabelPointTool({
    images: [{ mimeType: "image/png", data: fakePng() }],
    instruction: "Select the row where the value in column A is 42.",
    ocr: async () => fixtureTsv(),
  });
  const result = await tool.run({}, { toolCallId: "label-1", signal: new AbortController().signal });
  assert.equal(result.isError, undefined);
  assert.match(result.content, /\[90, 478\]/);
  assert.match(result.content, /Result JSON:/);

  const paraphrased = tableLabelPointTool({
    images: [{ mimeType: "image/png", data: fakePng() }],
    instruction: "Find: Apr Column. Reply with a click point.",
    ocr: async () => fixtureTsv(),
  });
  const paraphrasedResult = await paraphrased.run(
    { instruction: "Click the column header for Apr." },
    { toolCallId: "label-3", signal: new AbortController().signal },
  );
  assert.equal(paraphrasedResult.isError, undefined);
  assert.match(paraphrasedResult.content, /\[458, 256\]/);

  const missing = tableLabelPointTool({
    images: [{ mimeType: "image/png", data: fakePng() }],
    instruction: "Apr Column",
    ocr: async () => "level\tpage_num\n5\t1",
  });
  const missingResult = await missing.run({}, { toolCallId: "label-2", signal: new AbortController().signal });
  assert.equal(missingResult.isError, true);
  assert.match(missingResult.content, /use view_image/i);
});

test("a successful deterministic OCR point is final for the rest of the image turn", async () => {
  assert.deepEqual(
    readDeterministicImagePoint('Spreadsheet label point: [458, 256]\nResult JSON: {"point":[458,256],"request":"Apr"}'),
    [458, 256],
  );
  assert.equal(readDeterministicImagePoint("no structured result"), undefined);

  const tool = (name: string): AgentToolSpec => ({
    name,
    description: name,
    run: async () => ({ content: "" }),
  });
  const request = (name: string) => {
    const spec = tool(name);
    return {
      round: 1,
      tool: spec,
      call: { id: "call-1", name, arguments: "{}" },
      input: {},
    };
  };
  const guard = imagePointGuardHooks();
  const hooks = guard.hooks;
  await hooks.postToolUse?.({
    ...request("table_label_point"),
    result: { content: 'Result JSON: {"point":[458,256]}' },
    isError: false,
    durationMs: 1,
  });
  assert.deepEqual(await hooks.preToolUse?.(request("view_image")), {
    behavior: "deny",
    reason: "Deterministic OCR from table_label_point already returned the final point [458, 256]. Do not inspect or revise it; answer with that point verbatim.",
  });
  assert.deepEqual(await hooks.preToolUse?.(request("table_cell_point")), {
    behavior: "deny",
    reason: "Deterministic OCR from table_label_point already returned the final point [458, 256]. Do not inspect or revise it; answer with that point verbatim.",
  });
  assert.deepEqual(guard.finalPoint(), [458, 256]);
  assert.equal(await hooks.preToolUse?.(request("read_file")), undefined);

  const failedHooks = imagePointGuardHooks().hooks;
  await failedHooks.postToolUse?.({
    ...request("table_label_point"),
    result: { content: 'Result JSON: {"point":[458,256]}' },
    isError: true,
    durationMs: 1,
  });
  assert.equal(await failedHooks.preToolUse?.(request("view_image")), undefined);
  assert.equal(imagePointReplyRequested("Reply with ONLY a JSON array [x, y] of the click point in image pixels."), true);
  assert.equal(imagePointReplyRequested("How does this dialog look?"), false);
});

test("native image turn denies a later view_image and renders the deterministic OCR point", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-table-label-guard-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const bodies: Array<{
    messages: Array<{ role: string; content?: unknown }>;
    tools?: Array<{ function: { name: string } }>;
  }> = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as (typeof bodies)[number]);
    calls += 1;
    if (calls === 1) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "label-1", type: "function", function: { name: "table_label_point", arguments: JSON.stringify({ instruction: "Apr Column" }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    if (calls === 2) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "image-1", type: "function", function: { name: "view_image", arguments: JSON.stringify({ attachment: 1, x: 300, y: 180, width: 240, height: 160 }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "[1, 2]" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Find: Apr Column. Reply with ONLY a JSON array [x, y] in original image pixels.",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
    images: [{ type: "image", data: fakePng(), mimeType: "image/png" }],
    tableOcr: async () => fixtureTsv(),
  });

  assert.equal(result.error, undefined);
  assert.equal(result.reply, "[458, 256]");
  assert.match(JSON.stringify(bodies[2]?.messages), /already returned the final point \[458, 256\]/);
});
