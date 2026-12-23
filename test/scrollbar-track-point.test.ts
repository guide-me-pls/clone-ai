import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { decodePng } from "../src/main-agent/image-crop.ts";
import {
  detectScrollbarThumbs,
  parseTrackTriggerDirection,
  scrollbarTrackPointTool,
  trackPoint,
} from "../src/main-agent/tools/scrollbar-track-point.ts";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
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

function syntheticMenuPng(): string {
  const width = 400;
  const height = 300;
  const rgba = Buffer.alloc(width * height * 4, 0);
  const put = (x: number, y: number, w: number, h: number, rgb: [number, number, number]): void => {
    for (let yy = y; yy < y + h; yy += 1) {
      for (let xx = x; xx < x + w; xx += 1) {
        const offset = (yy * width + xx) * 4;
        rgba[offset] = rgb[0];
        rgba[offset + 1] = rgb[1];
        rgba[offset + 2] = rgb[2];
        rgba[offset + 3] = 255;
      }
    }
  };
  // Dark wallpaper background.
  // 深色桌面壁纸背景。
  put(0, 0, width, height, [60, 50, 45]);
  // Light dropdown menu panel x=40..200, y=20..270.
  // 亮色下拉菜单面板 x=40..200, y=20..270。
  put(40, 20, 160, 250, [255, 255, 255]);
  // Blue scrollbar thumb on the right menu edge: x=193..196, y=30..190.
  // 菜单右边缘的蓝色滚动条滑块：x=193..196, y=30..190。
  put(193, 30, 4, 160, [11, 87, 208]);
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const s = (y * width + x) * 4;
      const t = y * (stride + 1) + 1 + x * 3;
      raw[t] = rgba[s]!;
      raw[t + 1] = rgba[s + 1]!;
      raw[t + 2] = rgba[s + 2]!;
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

test("scrollbar track preflight only triggers on explicit auto-scroll trigger language", () => {
  assert.equal(parseTrackTriggerDirection("The scroll trigger area at the bottom edge of the tab dropdown menu"), "bottom");
  assert.equal(parseTrackTriggerDirection("The auto-scroll region at the top of the open tabs list"), "top");
  assert.equal(parseTrackTriggerDirection("自动滚动触发区域在菜单底部"), "bottom");
  assert.equal(parseTrackTriggerDirection("Scroll up the screen in terminal."), undefined);
  assert.equal(parseTrackTriggerDirection("Click Settings at the bottom of the menu."), undefined);
});

test("scrollbar thumb detection measures the empty track below the thumb on a synthetic menu", async () => {
  const data = syntheticMenuPng();
  const thumbs = detectScrollbarThumbs(decodePng(data));
  assert.equal(thumbs.length, 1);
  assert.equal(thumbs[0]!.cx, 195);
  const point = trackPoint(thumbs[0]!, "bottom");
  assert.ok(point[0] === 195);
  assert.ok(point[1] > 190 && point[1] < 265, `point y ${point[1]} should lie between thumb and menu bottom`);

  const tool = scrollbarTrackPointTool({
    images: [{ mimeType: "image/png", data }],
    instruction: "The scroll trigger area at the bottom edge of the dropdown menu",
  });
  const result = await tool.run({}, { toolCallId: "st-1", signal: new AbortController().signal });
  assert.equal(result.isError, undefined);
  assert.match(result.content, /Result JSON:/);
});

test("real menu scroll-trigger screenshot resolves inside its unchanged annotation box", async () => {
  const root = join(process.cwd(), "benchmark", "grounding");
  const manifest = JSON.parse(await readFile(join(root, "manifest.brutal.json"), "utf8")) as {
    cases: Array<{ instruction: string; image: string; bbox: [number, number, number, number] }>;
  };
  const item = manifest.cases.find((entry) => parseTrackTriggerDirection(entry.instruction) !== undefined)!;
  assert.ok(item);
  const data = (await readFile(join(root, item.image))).toString("base64");
  const tool = scrollbarTrackPointTool({ images: [{ mimeType: "image/png", data }], instruction: item.instruction });
  const result = await tool.run({}, { toolCallId: item.instruction, signal: new AbortController().signal });
  assert.equal(result.isError, undefined);
  const match = /Result JSON: (\{[^\n]+\})/.exec(result.content);
  const point = (JSON.parse(match![1]!) as { point: [number, number] }).point;
  const [x1, y1, x2, y2] = item.bbox;
  assert.ok(point[0] >= x1 && point[0] <= x2 && point[1] >= y1 && point[1] <= y2, `point ${point} outside ${item.bbox}`);
});
