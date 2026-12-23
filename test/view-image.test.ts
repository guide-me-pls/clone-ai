import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { cropAndEnlargePng, imageDimensions, pngDimensions, resolveCropRect } from "../src/main-agent/image-crop.ts";
import { runNativeMainAgentTurn } from "../src/main-agent/native-runtime.ts";
import {
  imageAttachmentGuidance,
  mapDisplayPointToOriginal,
  viewImageTool,
} from "../src/main-agent/tools/view-image.ts";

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

/** Build a small synthetic PNG for crop and wiring tests. 构建设小尺寸合成 PNG，供裁剪与接线测试使用。 */
function makePng(
  width: number,
  height: number,
  channels: 3 | 4,
  pixel: (x: number, y: number) => readonly number[],
): string {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x += 1) {
      const values = pixel(x, y);
      for (let channel = 0; channel < channels; channel += 1) {
        raw[y * (stride + 1) + 1 + x * channels + channel] = values[channel]!;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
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

test("PNG dimensions read PNG and JPEG headers", () => {
  const png = makePng(640, 480, 3, () => [255, 255, 255]);
  assert.deepEqual(pngDimensions(png), { width: 640, height: 480 });
  assert.deepEqual(imageDimensions(png, "image/png"), { width: 640, height: 480 });
  assert.equal(imageDimensions("not-base64!", "image/png"), undefined);

  // Minimal SOF0 header: FF D8, APP0 skipped, SOF0 carries height and width.
  // 最小 SOF0 头：FF D8，跳过 APP0，SOF0 携带高度与宽度。
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString("base64");
  assert.deepEqual(imageDimensions(jpeg, "image/jpeg"), { width: 640, height: 480 });
});

test("resolveCropRect clamps, expands tiny regions and limits extreme aspect ratios", () => {
  assert.deepEqual(
    resolveCropRect(1920, 1080, { x: 1855, y: 160, width: 80, height: 360 }),
    { x: 1740, y: 160, width: 180, height: 360 },
  );
  assert.deepEqual(
    resolveCropRect(1920, 1080, { x: 400, y: 300, width: 60, height: 80 }),
    { x: 398, y: 300, width: 64, height: 80 },
  );
  assert.throws(
    () => resolveCropRect(640, 480, { x: 1000, y: 900, width: 50, height: 50 }),
    /does not intersect/,
  );
  assert.throws(
    () => resolveCropRect(640, 480, { x: 10, y: 10, width: 0, height: 10 }),
    /must be positive/,
  );
});

test("cropAndEnlargePng returns a larger RGB or RGBA PNG with exact mapping inputs", () => {
  const rgb = makePng(640, 480, 3, (x, y) => (x >= 300 && x < 340 && y >= 200 && y < 240 ? [255, 0, 0] : [255, 255, 255]));
  const cropped = cropAndEnlargePng(rgb, { x: 260, y: 160, width: 120, height: 120 });
  assert.deepEqual(cropped.crop, { x: 260, y: 160, width: 120, height: 120 });
  assert.deepEqual(cropped.output, { width: 1024, height: 1024 });
  assert.deepEqual(pngDimensions(cropped.data), { width: 1024, height: 1024 });
  const decodedOutput = Buffer.from(cropped.data, "base64");
  assert.equal(decodedOutput[25], 2);

  const rgba = makePng(640, 480, 4, () => [10, 20, 30, 128]);
  const translucent = cropAndEnlargePng(rgba, { x: 200, y: 200, width: 40, height: 40 });
  assert.equal(Buffer.from(translucent.data, "base64")[25], 6);
  assert.equal(translucent.output.width, 1024);
});

test("view_image inspects only attachments, validates crops and returns a coordinate mapping", async () => {
  const image = makePng(640, 480, 3, () => [12, 34, 56]);
  const tool = viewImageTool({ images: [{ mimeType: "image/png", data: image }] });
  const context = { toolCallId: "c1", signal: new AbortController().signal };

  const full = await tool.run({ attachment: 1 }, context);
  assert.equal(full.isError, undefined);
  assert.match(full.content, /640x480/);
  assert.equal(full.images?.[0]?.data, image);

  const cropped = await tool.run({ attachment: 1, x: 200, y: 160, width: 64, height: 64 }, context);
  assert.equal(cropped.isError, undefined);
  assert.equal(cropped.images?.length, 1);
  assert.match(cropped.content, /original_x = 200 \+ display_x \* 0\.062500/);
  assert.match(cropped.content, /original_y = 160 \+ display_y \* 0\.062500/);

  const missing = await tool.run({ attachment: 2, x: 0, y: 0, width: 20, height: 20 }, context);
  assert.equal(missing.isError, true);
  const incomplete = await tool.run({ attachment: 1, x: 0, y: 0, width: 20 }, context);
  assert.equal(incomplete.isError, true);

  for (let index = 0; index < 2; index += 1) {
    const extra = await tool.run({ attachment: 1, x: 240, y: 200, width: 80, height: 80 }, context);
    assert.equal(extra.isError, undefined);
  }
  const fourth = await tool.run({ attachment: 1, x: 240, y: 200, width: 80, height: 80 }, context);
  assert.equal(fourth.isError, true);
  assert.match(fourth.content, /already returned 3 crops/);

  const jpegTool = viewImageTool({ images: [{ mimeType: "image/jpeg", data: "aGVsbG8=" }] });
  const jpegCrop = await jpegTool.run({ attachment: 1, x: 0, y: 0, width: 10, height: 10 }, context);
  assert.equal(jpegCrop.isError, true);
  assert.match(jpegCrop.content, /supports PNG/);
});

test("view_image maps displayPoint from a crop or full image without model arithmetic", async () => {
  const image = makePng(640, 480, 3, () => [100, 120, 140]);
  const tool = viewImageTool({ images: [{ mimeType: "image/png", data: image }] });
  const context = { toolCallId: "map-1", signal: new AbortController().signal };

  // Full image has 1:1 mapping until a crop is requested.
  // 请求裁剪前整张图是 1:1 映射。
  const fullMapped = await tool.run({ attachment: 1, displayPoint: [123, 234] }, context);
  assert.equal(fullMapped.isError, undefined);
  assert.match(fullMapped.content, /Mapped displayPoint \[123,234\] .* \[123, 234\]/);
  assert.match(fullMapped.content, /Result JSON: \{"point":\[123,234\]/);

  const cropped = await tool.run({ attachment: 1, x: 400, y: 300, width: 200, height: 160 }, context);
  assert.equal(cropped.isError, undefined);
  assert.match(cropped.content, /1024x\d+/);
  const outputHeight = Math.round(160 * (1024 / 200));
  const expected = mapDisplayPointToOriginal([512, Math.round(outputHeight / 2)], { x: 400, y: 300, width: 200, height: 160 }, { width: 1024, height: outputHeight });
  assert.deepEqual(expected, [500, 380]);
  const mapped = await tool.run({ attachment: 1, displayPoint: [512, Math.round(outputHeight / 2)] }, context);
  assert.equal(mapped.isError, undefined);
  assert.match(mapped.content, /Result JSON: \{"point":\[500,380\]/);

  const outside = await tool.run({ attachment: 1, displayPoint: [5000, 10] }, context);
  assert.equal(outside.isError, true);
  assert.match(outside.content, /outside the displayed image/);
});

test("imageAttachmentGuidance lists dimensions and asks for focused crops", () => {
  const image = { mimeType: "image/png", data: makePng(64, 32, 3, () => [0, 0, 0]) };
  const guidance = imageAttachmentGuidance([image], "Click the gear icon.");
  assert.match(guidance, /1\) 64x32 PNG/);
  assert.match(guidance, /at most three in this turn/);
  assert.match(guidance, /original image/i);
  assert.match(guidance, /displayPoint/);
  assert.match(guidance, /table_label_point/);
  assert.doesNotMatch(guidance, /insertion gap/);
  assert.doesNotMatch(guidance, /requested destination/);
  assert.doesNotMatch(guidance, /directional chevron/);
  assert.doesNotMatch(guidance, /scrollbar track/);
  assert.doesNotMatch(guidance, /header handle/);
  assert.doesNotMatch(guidance, /title cell/);
  const slider = imageAttachmentGuidance([image], "Drag the saturation slider to the far right.");
  assert.match(slider, /requested destination/);
  const cursor = imageAttachmentGuidance([image], "Place the cursor immediately after the number 1.");
  assert.match(cursor, /insertion gap/);
  const table = imageAttachmentGuidance([image], "Click the lower-right corner of cell I27.");
  assert.match(table, /row and column headers/);
  assert.match(imageAttachmentGuidance([image], "把滑块拖到最右端"), /requested destination/);
  assert.match(imageAttachmentGuidance([image], "把光标放在数字 1 后面"), /insertion gap/);
  assert.match(imageAttachmentGuidance([image], "点击单元格 I27 的右下角"), /row and column headers/);
  const panel = imageAttachmentGuidance([image], "Collapse the Properties panel by clicking on the right arrow.");
  assert.match(panel, /directional chevron/);
  assert.match(imageAttachmentGuidance([image], "收起右侧属性面板"), /directional chevron/);
  const scroll = imageAttachmentGuidance([image], "Scroll up the screen in terminal.");
  assert.match(scroll, /scrollbar track above\/below the thumb/);
  assert.match(imageAttachmentGuidance([image], "向下滚动终端"), /scrollbar track above\/below the thumb/);
  const row = imageAttachmentGuidance([image], "Select the entire row 16.");
  assert.match(row, /header handle/);
  assert.match(imageAttachmentGuidance([image], "选中整行"), /header handle/);
  const column = imageAttachmentGuidance([image], "Click the Apr Column header.");
  assert.match(column, /title cell/);
  assert.match(imageAttachmentGuidance([image], "点击 Apr 列头"), /title cell/);
});

test("native main agent offers view_image, forwards crop images, keeps the newest crop and removes the tool after three calls", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-view-image-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const image = makePng(640, 480, 3, (x, y) => (x < 320 ? [255, 0, 0] : [0, 0, 255]));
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
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "view_image", arguments: JSON.stringify({ attachment: 1, x: 280, y: 200, width: 80, height: 80 }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    if (calls === 2) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "view_image", arguments: JSON.stringify({ attachment: 1, x: 290, y: 210, width: 60, height: 60 }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    if (calls === 3) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c3", type: "function", function: { name: "view_image", arguments: JSON.stringify({ attachment: 1, x: 300, y: 220, width: 40, height: 40 }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "[320, 240]" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Find the click point in the attached screenshot.",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
    images: [{ type: "image", data: image, mimeType: "image/png" }],
  });

  assert.equal(result.error, undefined);
  assert.equal(result.reply, "[320, 240]");
  assert.ok(bodies[0]?.tools?.some((tool) => tool.function.name === "view_image"));
  assert.ok(bodies[0]?.tools?.some((tool) => tool.function.name === "table_cell_point"));
  assert.ok(bodies[0]?.tools?.some((tool) => tool.function.name === "table_label_point"));
  assert.match(String(bodies[0]?.messages[0]?.content), /Image attachments in this turn:/);
  assert.match(String(bodies[0]?.messages[0]?.content), /640x480 PNG/);

  const firstToolMessage = bodies[1]?.messages.find((message) => message.role === "tool");
  assert.ok(Array.isArray(firstToolMessage?.content));
  assert.ok((firstToolMessage?.content as Array<{ type: string }>).some((part) => part.type === "image_url"));

  const toolMessages = bodies[2]?.messages.filter((message) => message.role === "tool") ?? [];
  assert.equal(toolMessages.length, 2);
  const imageCounts = toolMessages.map((message) =>
    Array.isArray(message.content)
      ? message.content.filter((part) => part.type === "image_url").length
      : 0,
  );
  assert.deepEqual(imageCounts, [0, 1]);

  const finalTools = bodies[3]?.tools?.map((tool) => tool.function.name) ?? [];
  assert.equal(finalTools.includes("view_image"), false);
  const finalToolMessages = bodies[3]?.messages.filter((message) => message.role === "tool") ?? [];
  assert.deepEqual(
    finalToolMessages.map((message) =>
      Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url").length : 0),
    [0, 0, 1],
  );
});

test("native image turn uses displayPoint conversion for the final coordinate reply", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-display-point-turn-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const image = makePng(640, 480, 3, () => [12, 34, 56]);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "d-1", type: "function", function: { name: "view_image", arguments: JSON.stringify({ attachment: 1, x: 400, y: 300, width: 200, height: 160 }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    if (calls === 2) {
      return sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "d-2", type: "function", function: { name: "view_image", arguments: JSON.stringify({ displayPoint: [512, 410] }) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    return sseResponse([
      { choices: [{ delta: { content: "[999, 999]" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Find the control. Reply with ONLY a JSON array [x, y] in original image pixels.",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
    images: [{ type: "image", data: image, mimeType: "image/png" }],
  });
  assert.equal(result.error, undefined);
  // output height is 820 for a 200x160 crop scaled to 1024: 400 + 512*0.1953125 = 500, 300 + 410*0.19512 = 380
  // 200x160 裁剪放大到 1024x820：400 + 512*0.1953125 = 500，300 + 410*0.19512 ≈ 380。
  assert.deepEqual(result.reply.match(/\d+/g)?.map(Number), [500, 380]);
});

test("imageTools false omits view_image and attachment guidance", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-no-view-image-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const image = makePng(64, 32, 3, () => [0, 0, 0]);
  const bodies: Array<{
    messages: Array<{ role: string; content?: unknown }>;
    tools?: Array<{ function: { name: string } }>;
  }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as (typeof bodies)[number]);
    return sseResponse([
      { choices: [{ delta: { content: "[10, 10]" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
  }) as unknown as typeof fetch;

  const result = await runNativeMainAgentTurn({
    dataDirectory: directory,
    text: "Find the point.",
    source: "cli",
    endpoint: { baseUrl: "http://gateway", model: "test-model" },
    fetchImpl,
    imageTools: false,
    images: [{ type: "image", data: image, mimeType: "image/png" }],
  });

  assert.equal(result.error, undefined);
  assert.equal(result.reply, "[10, 10]");
  assert.equal(bodies[0]?.tools?.some((tool) => tool.function.name === "view_image"), false);
  assert.doesNotMatch(String(bodies[0]?.messages[0]?.content), /Image attachments in this turn:/);
});
