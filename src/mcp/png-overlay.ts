import { deflateSync, inflateSync } from "node:zlib";

export interface DecodedPng {
  width: number;
  height: number;
  data: Uint8Array;
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS_BY_COLOR_TYPE: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const RED: Rgb = { r: 255, g: 32, b: 32 };

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  CRC_TABLE[index] = value >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = (CRC_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const diagonalDistance = Math.abs(estimate - upLeft);
  if (leftDistance <= upDistance && leftDistance <= diagonalDistance) return left;
  return upDistance <= diagonalDistance ? up : upLeft;
}

export function decodePng(bytes: Uint8Array): DecodedPng {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("Expected a PNG image.");
  let width = 0;
  let height = 0;
  let channels = 0;
  let headerSeen = false;
  const idat: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > buffer.length) throw new Error("Truncated PNG chunk.");
    const data = buffer.subarray(start, end);
    if (type === "IHDR") {
      if (length !== 13) throw new Error("Invalid PNG header.");
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const bitDepth = data[8];
      const colorType = data[9];
      const interlace = data[12];
      channels = CHANNELS_BY_COLOR_TYPE[colorType ?? -1] ?? 0;
      if (width <= 0 || height <= 0 || width * height > 50_000_000) throw new Error("Unsupported PNG dimensions.");
      if (bitDepth !== 8 || channels === 0 || interlace !== 0 || data[10] !== 0 || data[11] !== 0) {
        throw new Error("Only 8-bit non-interlaced grayscale, RGB, grayscale-alpha and RGBA PNG images are supported.");
      }
      headerSeen = true;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = end + 4;
  }
  if (!headerSeen || idat.length === 0) throw new Error("PNG is missing image data.");
  const inflated = inflateSync(Buffer.concat(idat));
  const rowBytes = width * channels;
  const expectedBytes = height * (rowBytes + 1);
  if (inflated.length < expectedBytes) throw new Error("PNG image data is truncated.");
  const rgba = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(rowBytes);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[cursor] ?? 0;
    cursor += 1;
    const current = new Uint8Array(rowBytes);
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= channels ? current[x - channels] ?? 0 : 0;
      const up = previous[x] ?? 0;
      const upLeft = x >= channels ? previous[x - channels] ?? 0 : 0;
      let value = inflated[cursor + x] ?? 0;
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) value += paeth(left, up, upLeft);
      else if (filter !== 0) throw new Error(`Unsupported PNG filter ${filter}.`);
      current[x] = value & 0xff;
    }
    cursor += rowBytes;
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      if (channels === 1) {
        rgba[target] = current[source] ?? 0;
        rgba[target + 1] = current[source] ?? 0;
        rgba[target + 2] = current[source] ?? 0;
        rgba[target + 3] = 255;
      } else if (channels === 2) {
        rgba[target] = current[source] ?? 0;
        rgba[target + 1] = current[source] ?? 0;
        rgba[target + 2] = current[source] ?? 0;
        rgba[target + 3] = current[source + 1] ?? 255;
      } else {
        rgba[target] = current[source] ?? 0;
        rgba[target + 1] = current[source + 1] ?? 0;
        rgba[target + 2] = current[source + 2] ?? 0;
        rgba[target + 3] = channels === 4 ? current[source + 3] ?? 255 : 255;
      }
    }
    previous = current;
  }
  return { width, height, data: rgba };
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

export function encodePng(image: DecodedPng): Uint8Array {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || data.length !== width * height * 4) {
    throw new Error("RGBA image data does not match its dimensions.");
  }
  const stride = width * 4;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paint(image: DecodedPng, x: number, y: number, color: Rgb): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const offset = (y * image.width + x) * 4;
  image.data[offset] = color.r;
  image.data[offset + 1] = color.g;
  image.data[offset + 2] = color.b;
  image.data[offset + 3] = 255;
}

function stampDisk(image: DecodedPng, centerX: number, centerY: number, radius: number, color: Rgb): void {
  const limit = radius * radius + 0.25;
  for (let y = Math.floor(centerY - radius); y <= Math.ceil(centerY + radius); y += 1) {
    for (let x = Math.floor(centerX - radius); x <= Math.ceil(centerX + radius); x += 1) {
      const dx = x - centerX;
      const dy = y - centerY;
      if (dx * dx + dy * dy <= limit) paint(image, x, y, color);
    }
  }
}

function strokeLine(image: DecodedPng, x1: number, y1: number, x2: number, y2: number, width: number, color: Rgb): void {
  const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1)));
  const radius = Math.max(0.5, (width - 1) / 2);
  for (let step = 0; step <= steps; step += 1) {
    const ratio = step / steps;
    stampDisk(image, Math.round(x1 + (x2 - x1) * ratio), Math.round(y1 + (y2 - y1) * ratio), radius, color);
  }
}

function strokeCircle(image: DecodedPng, centerX: number, centerY: number, radius: number, width: number, color: Rgb): void {
  const outer = radius + width / 2;
  for (let y = Math.floor(centerY - outer); y <= Math.ceil(centerY + outer); y += 1) {
    for (let x = Math.floor(centerX - outer); x <= Math.ceil(centerX + outer); x += 1) {
      if (Math.abs(Math.hypot(x - centerX, y - centerY) - radius) <= width / 2) paint(image, x, y, color);
    }
  }
}

export function drawPointerCrosshair(image: DecodedPng, x: number, y: number): void {
  const centerX = Math.round(x);
  const centerY = Math.round(y);
  const ringRadius = 14;
  const arm = 22;
  strokeCircle(image, centerX, centerY, ringRadius, 6, WHITE);
  strokeLine(image, centerX - arm, centerY, centerX + arm, centerY, 5, WHITE);
  strokeLine(image, centerX, centerY - arm, centerX, centerY + arm, 5, WHITE);
  strokeCircle(image, centerX, centerY, ringRadius, 3.4, RED);
  strokeLine(image, centerX - arm, centerY, centerX + arm, centerY, 3, RED);
  strokeLine(image, centerX, centerY - arm, centerX, centerY + arm, 3, RED);
  stampDisk(image, centerX, centerY, 3.5, WHITE);
  stampDisk(image, centerX, centerY, 2.5, RED);
}

export function annotatePointerCrosshair(base64Png: string, x: number, y: number): string {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Pointer crosshair coordinates must be finite.");
  const image = decodePng(Buffer.from(base64Png, "base64"));
  drawPointerCrosshair(image, x, y);
  return Buffer.from(encodePng(image)).toString("base64");
}
