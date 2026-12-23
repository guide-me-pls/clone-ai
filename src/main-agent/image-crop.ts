/**
 * Pure-Node PNG crop and enlargement for model-side image inspection.
 *
 * The vision encoder receives roughly one thousand tokens for a full desktop
 * screenshot, so a 16–32 px icon can occupy less than one visual cell. Cropping
 * and enlarging a region gives the model more visual cells on the target
 * without granting it any filesystem access.
 *
 * 纯 Node 的 PNG 裁剪与放大，用于模型侧图片检查。
 *
 * 视觉编码器对整张桌面截图通常只分配约一千个 token，16–32 px 的图标可能还占不满
 * 一个视觉单元。裁剪并放大局部区域，可以让模型把更多视觉单元用在小目标上，同时
 * 不授予它任何文件系统访问权限。
 */
import { deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_BASE64_CHARACTERS = 7_000_000;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_ENCODED_BASE64_CHARACTERS = 4_800_000;
const MIN_CROP_SIDE = 64;
const MAX_CROP_ASPECT = 2;
const OUTPUT_LONG_SIDE_LIMITS = [1024, 768, 512] as const;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PngCropResult {
  data: string;
  sourceWidth: number;
  sourceHeight: number;
  crop: CropRect;
  output: ImageDimensions;
}

interface ParsedPng {
  width: number;
  height: number;
  colorType: number;
  palette?: Buffer;
  transparency?: Buffer;
  idat: Buffer[];
}

/** Decoded RGBA pixels for read-only image analysis. 只读图片分析使用的 RGBA 像素。 */
export interface DecodedPng {
  width: number;
  height: number;
  rgba: Buffer;
  hasAlpha: boolean;
}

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

function decodeBase64(value: string): Buffer {
  const trimmed = value.trim();
  if (
    trimmed.length === 0
    || trimmed.length > MAX_BASE64_CHARACTERS
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
  ) {
    throw new Error("The image payload is not valid base64.");
  }
  return Buffer.from(trimmed, "base64");
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE);
}

/** Read PNG dimensions without decoding pixel data. 不解码像素，只读取 PNG 尺寸。 */
export function pngDimensions(base64: string): ImageDimensions | undefined {
  let bytes: Buffer;
  try {
    bytes = decodeBase64(base64);
  } catch {
    return undefined;
  }
  if (!isPng(bytes)) return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width === 0 || height === 0 || width * height > MAX_IMAGE_PIXELS) return undefined;
  return { width, height };
}

/** Read PNG or JPEG dimensions for attachment context. 读取 PNG 或 JPEG 尺寸，用于附件上下文。 */
export function imageDimensions(base64: string, mimeType: string): ImageDimensions | undefined {
  if (mimeType === "image/png") return pngDimensions(base64);
  if (mimeType !== "image/jpeg") return undefined;
  let bytes: Buffer;
  try {
    bytes = decodeBase64(base64);
  } catch {
    return undefined;
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length - 1) return undefined;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return undefined;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return undefined;
    const isStartOfFrame = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isStartOfFrame) {
      if (length < 7) return undefined;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width === 0 || height === 0 || width * height > MAX_IMAGE_PIXELS) return undefined;
      return { width, height };
    }
    offset += length;
  }
  return undefined;
}

function parsePng(base64: string): ParsedPng {
  const bytes = decodeBase64(base64);
  if (!isPng(bytes)) throw new Error("The attachment is not a PNG image.");
  let header: Omit<ParsedPng, "idat" | "palette" | "transparency"> | undefined;
  const idat: Buffer[] = [];
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    offset += 4;
    if (length > bytes.length - offset - 8) throw new Error("The PNG chunk is truncated.");
    const type = bytes.toString("ascii", offset, offset + 4);
    offset += 4;
    const data = bytes.subarray(offset, offset + length);
    offset += length + 4;
    if (type === "IHDR") {
      if (length !== 13) throw new Error("The PNG header is invalid.");
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      const bitDepth = data[8]!;
      const colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      const interlace = data[12]!;
      if (width === 0 || height === 0 || width * height > MAX_IMAGE_PIXELS) {
        throw new Error("The PNG dimensions are outside the supported range.");
      }
      if (bitDepth !== 8) throw new Error("Only 8-bit PNG images are supported for cropping.");
      if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error("The PNG color type is unsupported.");
      if (compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new Error("Only non-interlaced standard PNG images are supported for cropping.");
      }
      header = { width, height, colorType };
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      transparency = data;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (header === undefined) throw new Error("The PNG header is missing.");
  if (idat.length === 0) throw new Error("The PNG has no image data.");
  return { ...header, idat, ...(palette === undefined ? {} : { palette }), ...(transparency === undefined ? {} : { transparency }) };
}

function channelsForColorType(colorType: number): number {
  if (colorType === 0 || colorType === 3) return 1;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  return 4;
}

function paeth(left: number, up: number, upperLeft: number): number {
  const estimate = left + up - upperLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpperLeft = Math.abs(estimate - upperLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpperLeft) return left;
  if (distanceUp <= distanceUpperLeft) return up;
  return upperLeft;
}

/** Decode a validated in-memory PNG into RGBA pixels. 把已校验的内存 PNG 解码为 RGBA 像素。 */
export function decodePng(base64: string): DecodedPng {
  const parsed = parsePng(base64);
  const channels = channelsForColorType(parsed.colorType);
  const stride = parsed.width * channels;
  const expectedLength = (stride + 1) * parsed.height;
  if (expectedLength > 240_000_000) throw new Error("The decoded PNG is too large.");
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(parsed.idat), { maxOutputLength: expectedLength });
  } catch {
    throw new Error("The PNG image data could not be decoded.");
  }
  if (raw.length !== expectedLength) throw new Error("The PNG image data has an unexpected size.");
  const pixels = Buffer.alloc(stride * parsed.height);
  for (let y = 0; y < parsed.height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart]!;
    const current = pixels.subarray(y * stride, (y + 1) * stride);
    const previous = y === 0 ? undefined : pixels.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x += 1) {
      const value = raw[rowStart + 1 + x]!;
      const left = x >= channels ? current[x - channels]! : 0;
      const up = previous === undefined ? 0 : previous[x]!;
      const upperLeft = previous !== undefined && x >= channels ? previous[x - channels]! : 0;
      let decoded: number;
      if (filter === 0) decoded = value;
      else if (filter === 1) decoded = (value + left) & 0xff;
      else if (filter === 2) decoded = (value + up) & 0xff;
      else if (filter === 3) decoded = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) decoded = (value + paeth(left, up, upperLeft)) & 0xff;
      else throw new Error("The PNG filter type is unsupported.");
      current[x] = decoded;
    }
  }
  if (parsed.colorType === 3 && (parsed.palette === undefined || parsed.palette.length < 3)) {
    throw new Error("The indexed PNG has no palette.");
  }
  const rgba = Buffer.alloc(parsed.width * parsed.height * 4);
  let hasAlpha = false;
  const paletteEntries = parsed.palette === undefined ? 0 : Math.floor(parsed.palette.length / 3);
  for (let pixel = 0; pixel < parsed.width * parsed.height; pixel += 1) {
    const source = pixel * channels;
    const target = pixel * 4;
    if (parsed.colorType === 0) {
      const gray = pixels[source]!;
      rgba[target] = gray;
      rgba[target + 1] = gray;
      rgba[target + 2] = gray;
      rgba[target + 3] = 255;
    } else if (parsed.colorType === 2) {
      rgba[target] = pixels[source]!;
      rgba[target + 1] = pixels[source + 1]!;
      rgba[target + 2] = pixels[source + 2]!;
      rgba[target + 3] = 255;
    } else if (parsed.colorType === 3) {
      const index = pixels[source]!;
      if (index >= paletteEntries) throw new Error("The indexed PNG references a missing palette entry.");
      const palette = parsed.palette!;
      rgba[target] = palette[index * 3]!;
      rgba[target + 1] = palette[index * 3 + 1]!;
      rgba[target + 2] = palette[index * 3 + 2]!;
      const alpha = parsed.transparency !== undefined && index < parsed.transparency.length
        ? parsed.transparency[index]!
        : 255;
      rgba[target + 3] = alpha;
      hasAlpha = hasAlpha || alpha !== 255;
    } else if (parsed.colorType === 4) {
      const gray = pixels[source]!;
      const alpha = pixels[source + 1]!;
      rgba[target] = gray;
      rgba[target + 1] = gray;
      rgba[target + 2] = gray;
      rgba[target + 3] = alpha;
      hasAlpha = hasAlpha || alpha !== 255;
    } else {
      const alpha = pixels[source + 3]!;
      rgba[target] = pixels[source]!;
      rgba[target + 1] = pixels[source + 1]!;
      rgba[target + 2] = pixels[source + 2]!;
      rgba[target + 3] = alpha;
      hasAlpha = hasAlpha || alpha !== 255;
    }
  }
  return { width: parsed.width, height: parsed.height, rgba, hasAlpha };
}

function expandSpan(start: number, end: number, extent: number, target: number): [number, number] {
  const size = Math.min(extent, Math.max(1, Math.round(target)));
  const centered = Math.round((start + end - size) / 2);
  const clamped = Math.max(0, Math.min(extent - size, centered));
  return [clamped, clamped + size];
}

/**
 * Clamp a requested crop to the image, then expand very small or lopsided
 * regions so the vision encoder sees context around the target instead of a
 * thin strip whose coordinates are harder to map.
 * 把请求的裁剪限制在图片范围内，再扩大过小或过窄的区域，让视觉编码器看到目标周围
 * 的上下文，而不是坐标更难映射的细长条。
 */
export function resolveCropRect(imageWidth: number, imageHeight: number, requested: CropRect): CropRect {
  if (![requested.x, requested.y, requested.width, requested.height].every(Number.isFinite)) {
    throw new Error("The crop coordinates must be finite numbers.");
  }
  if (requested.width <= 0 || requested.height <= 0) {
    throw new Error("The crop width and height must be positive.");
  }
  const rawX = Math.round(requested.x);
  const rawY = Math.round(requested.y);
  const rawRight = rawX + Math.round(requested.width);
  const rawBottom = rawY + Math.round(requested.height);
  if (rawRight <= 0 || rawBottom <= 0 || rawX >= imageWidth || rawY >= imageHeight) {
    throw new Error("The requested crop does not intersect the image.");
  }
  let x0 = Math.max(0, rawX);
  let y0 = Math.max(0, rawY);
  let x1 = Math.min(imageWidth, rawRight);
  let y1 = Math.min(imageHeight, rawBottom);
  if (x1 <= x0 || y1 <= y0) throw new Error("The requested crop is empty.");
  if (x1 - x0 < MIN_CROP_SIDE) [x0, x1] = expandSpan(x0, x1, imageWidth, MIN_CROP_SIDE);
  if (y1 - y0 < MIN_CROP_SIDE) [y0, y1] = expandSpan(y0, y1, imageHeight, MIN_CROP_SIDE);
  for (let pass = 0; pass < 2; pass += 1) {
    const width = x1 - x0;
    const height = y1 - y0;
    if (width / height > MAX_CROP_ASPECT) {
      [y0, y1] = expandSpan(y0, y1, imageHeight, Math.ceil(width / MAX_CROP_ASPECT));
    } else if (height / width > MAX_CROP_ASPECT) {
      [x0, x1] = expandSpan(x0, x1, imageWidth, Math.ceil(height / MAX_CROP_ASPECT));
    }
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function resizeRgba(
  source: Buffer,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
  channels: 3 | 4,
): Buffer {
  if (sourceWidth === targetWidth && sourceHeight === targetHeight && channels === 4) {
    return Buffer.from(source);
  }
  const x0s = new Int32Array(targetWidth);
  const x1s = new Int32Array(targetWidth);
  const xWeights = new Float32Array(targetWidth);
  for (let x = 0; x < targetWidth; x += 1) {
    let position = ((x + 0.5) * sourceWidth) / targetWidth - 0.5;
    if (position < 0) position = 0;
    if (position > sourceWidth - 1) position = sourceWidth - 1;
    const left = Math.floor(position);
    x0s[x] = left;
    x1s[x] = Math.min(sourceWidth - 1, left + 1);
    xWeights[x] = position - left;
  }
  const output = Buffer.alloc(targetWidth * targetHeight * channels);
  for (let y = 0; y < targetHeight; y += 1) {
    let position = ((y + 0.5) * sourceHeight) / targetHeight - 0.5;
    if (position < 0) position = 0;
    if (position > sourceHeight - 1) position = sourceHeight - 1;
    const top = Math.floor(position);
    const bottom = Math.min(sourceHeight - 1, top + 1);
    const yWeight = position - top;
    const topRow = top * sourceWidth * 4;
    const bottomRow = bottom * sourceWidth * 4;
    const outputRow = y * targetWidth * channels;
    for (let x = 0; x < targetWidth; x += 1) {
      const left = x0s[x]! * 4;
      const right = x1s[x]! * 4;
      const xWeight = xWeights[x]!;
      const target = outputRow + x * channels;
      for (let channel = 0; channel < channels; channel += 1) {
        const topLeft = source[topRow + left + channel]!;
        const topRight = source[topRow + right + channel]!;
        const bottomLeft = source[bottomRow + left + channel]!;
        const bottomRight = source[bottomRow + right + channel]!;
        const upper = topLeft + (topRight - topLeft) * xWeight;
        const lower = bottomLeft + (bottomRight - bottomLeft) * xWeight;
        output[target + channel] = Math.round(upper + (lower - upper) * yWeight);
      }
    }
  }
  return output;
}

function encodePng(
  pixels: Buffer,
  width: number,
  height: number,
  channels: 3 | 4,
): string {
  const rowLength = width * channels;
  const raw = Buffer.alloc((rowLength + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (rowLength + 1)] = 0;
    pixels.copy(raw, y * (rowLength + 1) + 1, y * rowLength, (y + 1) * rowLength);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/**
 * Crop one PNG region and upscale it to the longest supported side.
 * The returned coordinates describe both the expanded source crop and the
 * displayed output, so callers can map a model's point precisely.
 * 裁剪一个 PNG 区域并放大到支持的最长边。返回值同时给出扩展后的源裁剪框与输出
 * 尺寸，使调用方可以把模型点精确映射回原图。
 */
export function cropAndEnlargePng(base64: string, requested: CropRect): PngCropResult {
  const decoded = decodePng(base64);
  const crop = resolveCropRect(decoded.width, decoded.height, requested);
  const cropped = Buffer.alloc(crop.width * crop.height * 4);
  for (let y = 0; y < crop.height; y += 1) {
    const sourceStart = ((crop.y + y) * decoded.width + crop.x) * 4;
    decoded.rgba.copy(cropped, y * crop.width * 4, sourceStart, sourceStart + crop.width * 4);
  }
  const channels: 3 | 4 = decoded.hasAlpha ? 4 : 3;
  for (const limit of OUTPUT_LONG_SIDE_LIMITS) {
    const scale = limit / Math.max(crop.width, crop.height);
    const outputWidth = Math.max(1, Math.round(crop.width * scale));
    const outputHeight = Math.max(1, Math.round(crop.height * scale));
    const resized = resizeRgba(cropped, crop.width, crop.height, outputWidth, outputHeight, channels);
    const encoded = encodePng(resized, outputWidth, outputHeight, channels);
    if (encoded.length <= MAX_ENCODED_BASE64_CHARACTERS) {
      return {
        data: encoded,
        sourceWidth: decoded.width,
        sourceHeight: decoded.height,
        crop,
        output: { width: outputWidth, height: outputHeight },
      };
    }
  }
  throw new Error("The enlarged crop is too large to return.");
}
