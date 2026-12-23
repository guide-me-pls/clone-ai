import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { decodePng } from "../src/main-agent/image-crop.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import {
  detectVerticalHandles,
  selectVerticalHandle,
  shouldAutoResolveVerticalHandle,
  verticalHandlePointTool,
} from "../src/main-agent/tools/vertical-handle-point.ts";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let value = 0xffffffff;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

/** Build an RGB PNG whose pixels can be painted for geometry tests. 构建可按像素绘制的 RGB PNG 供几何测试使用。 */
function paintPng(
  width: number,
  height: number,
  paint: (put: (x: number, y: number, w: number, h: number, rgb: [number, number, number]) => void) => void,
): string {
  const rgba = Buffer.alloc(width * height * 4, 255);
  const put = (startX: number, startY: number, w: number, h: number, rgb: [number, number, number]): void => {
    for (let y = startY; y < startY + h; y += 1) {
      for (let x = startX; x < startX + w; x += 1) {
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const offset = (y * width + x) * 4;
        rgba[offset] = rgb[0];
        rgba[offset + 1] = rgb[1];
        rgba[offset + 2] = rgb[2];
      }
    }
  };
  paint(put);
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const source = (y * width + x) * 4;
      const target = y * (stride + 1) + 1 + x * 3;
      raw[target] = rgba[source]!;
      raw[target + 1] = rgba[source + 1]!;
      raw[target + 2] = rgba[source + 2]!;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

function sseResponse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("vertical handle preflight only matches explicit edge-handle instructions", () => {
  assert.equal(shouldAutoResolveVerticalHandle("Collapse the Properties panel by clicking on the right arrow"), "right");
  assert.equal(shouldAutoResolveVerticalHandle("Collapse the tool menu on the right"), "right");
  assert.equal(shouldAutoResolveVerticalHandle("收起右侧工具菜单"), "right");
  assert.equal(shouldAutoResolveVerticalHandle("collapse or fold up the Character panel"), undefined);
  assert.equal(shouldAutoResolveVerticalHandle("Drag the left border of the Properties panel to expand its width"), undefined);
  assert.equal(shouldAutoResolveVerticalHandle("Click the gear icon"), undefined);
});

test("vertical handle geometry pairs gray segments across a bright arrow gap", () => {
  const data = paintPng(240, 240, (put) => {
    // Right handle: 7x33 gray, 7px bright arrow gap, 7x33 gray, on a light margin. 右侧手柄：7x33 灰段夹 7px 亮箭头间隙，位于亮底边上。
    put(170, 80, 7, 33, [156, 156, 156]);
    put(170, 113, 7, 7, [250, 250, 250]);
    put(170, 120, 7, 33, [156, 156, 156]);
    // Left handle. 左侧手柄。
    put(30, 60, 7, 33, [156, 156, 156]);
    put(30, 93, 7, 7, [250, 250, 250]);
    put(30, 100, 7, 33, [156, 156, 156]);
  });
  const handles = detectVerticalHandles(decodePng(data));
  assert.equal(handles.length, 2);
  assert.deepEqual(selectVerticalHandle(handles, "right", 240)?.point, [173, 116]);
  assert.deepEqual(selectVerticalHandle(handles, "left", 240)?.point, [33, 96]);
  const rightOnly = handles.filter((handle) => handle.point[0] > 120);
  assert.equal(selectVerticalHandle(rightOnly, "left", 240), undefined);
});

test("vertical_handle_point returns the matched handle and falls back when ambiguous", async () => {
  const data = paintPng(240, 240, (put) => {
    for (const x of [170, 186]) {
      put(x, 80, 7, 33, [156, 156, 156]);
      put(x, 113, 7, 7, [250, 250, 250]);
      put(x, 120, 7, 33, [156, 156, 156]);
    }
  });
  const tool = verticalHandlePointTool({
    images: [{ mimeType: "image/png", data }],
    instruction: "Collapse the Properties panel by clicking on the right arrow",
  });
  const ambiguous = await tool.run({}, { toolCallId: "h-1", signal: new AbortController().signal });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content, /use view_image/i);
});

test("real brutal edge handles resolve inside their unchanged boxes and preflight the native turn", async () => {
  const root = join(process.cwd(), "benchmark", "grounding");
  const manifest = JSON.parse(await readFile(join(root, "manifest.brutal.json"), "utf8")) as {
    cases: Array<{ id: string; image: string; instruction: string; bbox: [number, number, number, number] }>;
  };
  const targets = manifest.cases.filter((item) => shouldAutoResolveVerticalHandle(item.instruction) !== undefined);
  assert.ok(targets.length >= 2);
  for (const item of targets) {
    const data = (await readFile(join(root, item.image))).toString("base64");
    const tool = verticalHandlePointTool({
      images: [{ mimeType: "image/png", data }],
      instruction: `The attached image is a screenshot. Find: ${item.instruction}. You may call view_image.`,
    });
    const result = await tool.run({ side: shouldAutoResolveVerticalHandle(item.instruction)! }, {
      toolCallId: item.id,
      signal: new AbortController().signal,
    });
    assert.equal(result.isError, undefined, item.id);
    const match = /Result JSON: (\{[^\n]+\})/.exec(result.content);
    const point = (JSON.parse(match![1]!) as { point: [number, number] }).point;
    const [x1, y1, x2, y2] = item.bbox;
    assert.ok(point[0] >= x1 && point[0] <= x2 && point[1] >= y1 && point[1] <= y2, `${item.id} point ${point} outside ${item.bbox}`);
  }

  const item = targets[0]!;
  const data = (await readFile(join(root, item.image))).toString("base64");
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-vertical-handle-"));
  try {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "v-1", type: "function", function: { name: "view_image", arguments: JSON.stringify({ x: 10, y: 10, width: 100, height: 100 }) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
      }
      return sseResponse([
        { choices: [{ delta: { content: "[1859, 181]" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]);
    }) as unknown as typeof fetch;
    const result = await runNativeMainAgentTurn({
      dataDirectory: directory,
      text: `The attached image is a screenshot. Find: ${item.instruction}. You may call view_image to inspect an enlarged crop. Reply with ONLY a JSON array [x, y] of the click point in image pixels.`,
      source: "cli",
      endpoint: { baseUrl: "http://gateway", model: "test-model" },
      fetchImpl,
      images: [{ type: "image", data, mimeType: "image/png" }],
    });
    assert.equal(result.error, undefined);
    const match = /\[\s*(\d+)\s*,\s*(\d+)\s*\]/.exec(result.reply);
    assert.ok(match);
    const px = Number(match[1]);
    const py = Number(match[2]);
    const [x1, y1, x2, y2] = item.bbox;
    assert.ok(px >= x1 && px <= x2 && py >= y1 && py <= y2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
