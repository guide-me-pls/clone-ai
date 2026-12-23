/**
 * Deterministic spreadsheet cell pointing through local OCR.
 *
 * Dense sheets make a vision model count rows and columns unreliably. The
 * sheet already prints row numbers and column headers, so a local OCR pass can
 * read those labels and let code compute the cell corner. OCR is optional and
 * read-only: bytes go through stdin, no path is created, and failure falls back
 * to the visual tools.
 *
 * 通过本地 OCR 确定性定位表格单元格。
 *
 * 密集表格会让视觉模型不可靠地数行/列。表格本身已经印出行号与列头，本地 OCR 可以读出
 * 这些标签，再由代码计算单元格角点。OCR 是可选的只读能力：字节经 stdin 传入，不创建
 * 路径；失败时回退到视觉工具。
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";

import type { AgentToolSpec } from "../../agent/loop.ts";
import { imageDimensions } from "../image-crop.ts";

const MAX_TSV_BYTES = 8_000_000;
const OCR_TIMEOUT_MS = 12_000;

export interface TableOcrImage {
  mimeType: string;
  data: string;
}

export interface TableOcrToken {
  left: number;
  top: number;
  width: number;
  height: number;
  confidence: number;
  text: string;
}

export interface TableCellReference {
  column: string;
  columnIndex: number;
  row: number;
}

export interface TableCellResolution {
  reference: TableCellReference;
  point: [number, number];
  rowToken: TableOcrToken;
  nextRowToken?: TableOcrToken;
  columnToken?: TableOcrToken;
  headerSlope: number;
  headerIntercept: number;
}

export type TableOcr = (image: TableOcrImage, signal: AbortSignal) => Promise<string>;

export interface TableCellPointToolOptions {
  images: ReadonlyArray<TableOcrImage>;
  instruction: string;
  ocr?: TableOcr;
}

export interface TesseractBinaryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isExecutable?: (path: string) => boolean;
}

function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve Tesseract without relying on the PATH inherited by a GUI app.
 * 不依赖 GUI 应用继承的 PATH 来解析 Tesseract。
 */
export function resolveTesseractBinary(options: TesseractBinaryOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isExecutable = options.isExecutable ?? executableFile;
  const configured = env.CLONE_AI_TESSERACT_BIN?.trim();
  if (configured !== undefined && configured.length > 0) {
    if (configured.includes("\0") || !isExecutable(configured)) {
      throw new Error("CLONE_AI_TESSERACT_BIN must name an executable file.");
    }
    return configured;
  }
  if (platform === "darwin") {
    for (const candidate of [
      "/opt/homebrew/bin/tesseract",
      "/usr/local/bin/tesseract",
      "/opt/local/bin/tesseract",
      "/usr/bin/tesseract",
    ]) {
      if (isExecutable(candidate)) return candidate;
    }
  }
  return platform === "win32" ? "tesseract.exe" : "tesseract";
}

function finite(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function columnNumberToLetter(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 1 || index > 702) return undefined;
  let value = index;
  let result = "";
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function columnLetterToIndex(letter: string): number {
  let value = 0;
  for (const character of letter.toUpperCase()) {
    const code = character.charCodeAt(0);
    if (code < 65 || code > 90) return 0;
    value = value * 26 + (code - 64);
  }
  return value;
}

/** Parse a cell reference from ordinary spreadsheet instructions. 从普通表格指令中解析单元格引用。 */
export function parseTableCellReference(instruction: string): TableCellReference | undefined {
  const explicit = /\b([A-Za-z]{1,2})\s*(\d{1,3})\b/.exec(instruction);
  if (explicit !== null) {
    const column = explicit[1]!.toUpperCase();
    const row = Number(explicit[2]);
    const columnIndex = columnLetterToIndex(column);
    if (columnIndex > 0 && Number.isInteger(row) && row > 0) return { column, columnIndex, row };
  }
  const columnRow = /(\d{1,2})(?:st|nd|rd|th)?\s*(?:column|col)[\s\S]{0,80}?(\d{1,3})(?:st|nd|rd|th)?\s*(?:row|line)/i.exec(instruction);
  const rowColumn = /(\d{1,3})(?:st|nd|rd|th)?\s*(?:row|line)[\s\S]{0,80}?(\d{1,2})(?:st|nd|rd|th)?\s*(?:column|col)/i.exec(instruction);
  const rowThenColumn = /(?:\brow|行)\s*(\d{1,3})(?:st|nd|rd|th)?[\s\S]{0,16}?(?:\bcolumn|列)\s*(\d{1,2})(?:st|nd|rd|th)?/i.exec(instruction);
  const columnThenRow = /(?:\bcolumn|列)\s*(\d{1,2})(?:st|nd|rd|th)?[\s\S]{0,16}?(?:\brow|行)\s*(\d{1,3})(?:st|nd|rd|th)?/i.exec(instruction);
  const pair = columnRow !== null
    ? { columnIndex: Number(columnRow[1]), row: Number(columnRow[2]) }
    : rowColumn !== null
      ? { columnIndex: Number(rowColumn[2]), row: Number(rowColumn[1]) }
      : rowThenColumn !== null
        ? { columnIndex: Number(rowThenColumn[2]), row: Number(rowThenColumn[1]) }
        : columnThenRow !== null
          ? { columnIndex: Number(columnThenRow[1]), row: Number(columnThenRow[2]) }
          : undefined;
  if (pair === undefined) return undefined;
  const column = columnNumberToLetter(pair.columnIndex);
  if (column === undefined || !Number.isInteger(pair.row) || pair.row < 1) return undefined;
  return { column, columnIndex: pair.columnIndex, row: pair.row };
}

/** Parse Tesseract TSV word rows without trusting non-word levels. 只解析 Tesseract TSV 的词级行。 */
export function parseTableOcrTokens(tsv: string): TableOcrToken[] {
  const tokens: TableOcrToken[] = [];
  for (const line of tsv.split(/\r?\n/).slice(1)) {
    const fields = line.split("\t");
    if (fields.length < 12 || fields[0] !== "5") continue;
    const left = finite(fields[6]!);
    const top = finite(fields[7]!);
    const width = finite(fields[8]!);
    const height = finite(fields[9]!);
    const confidence = finite(fields[10]!);
    const text = fields[11]!.trim();
    if (left === undefined || top === undefined || width === undefined || height === undefined || confidence === undefined) continue;
    if (text.length === 0 || confidence < 20) continue;
    tokens.push({ left, top, width, height, confidence, text });
  }
  return tokens;
}

function fitHeader(tokens: TableOcrToken[]): { slope: number; intercept: number } | undefined {
  const values = tokens
    .filter((token) => /^[A-Za-z]$/.test(token.text))
    .map((token) => ({
      index: columnLetterToIndex(token.text),
      x: token.left + token.width / 2,
    }))
    .filter((token) => token.index > 0 && token.index <= 26);
  if (values.length < 2) return undefined;
  const count = values.length;
  const sumX = values.reduce((sum, value) => sum + value.index, 0);
  const sumY = values.reduce((sum, value) => sum + value.x, 0);
  const sumXX = values.reduce((sum, value) => sum + value.index * value.index, 0);
  const sumXY = values.reduce((sum, value) => sum + value.index * value.x, 0);
  const denominator = count * sumXX - sumX * sumX;
  if (denominator === 0) return undefined;
  const slope = (count * sumXY - sumX * sumY) / denominator;
  if (!Number.isFinite(slope) || slope < 4 || slope > 240) return undefined;
  return { slope, intercept: (sumY - slope * sumX) / count };
}

/**
 * Resolve a requested cell's lower-right point from OCR tokens.
 * 从 OCR 词框解析请求单元格的右下角坐标。
 */
export function resolveTableCellPoint(
  tokens: readonly TableOcrToken[],
  reference: TableCellReference,
  width: number,
  height: number,
): TableCellResolution | undefined {
  const rowTokens = tokens
    .filter((token) => /^\d{1,3}$/.test(token.text) && token.left < width * 0.2 && token.top > height * 0.1)
    .sort((left, right) => left.top - right.top);
  const rowToken = rowTokens.find((token) => Number(token.text) === reference.row);
  if (rowToken === undefined) return undefined;
  const nextRowToken = rowTokens.find((token) => Number(token.text) === reference.row + 1);
  const rowBottom = nextRowToken === undefined
    ? rowToken.top + rowToken.height
    : nextRowToken.top;
  const headerTokens = tokens.filter((token) => {
    if (!/^[A-Za-z]$/.test(token.text) || token.top >= height * 0.45 || token.left <= width * 0.25) return false;
    return true;
  });
  const groups = new Map<number, TableOcrToken[]>();
  for (const token of headerTokens) {
    const key = Math.round(token.top / 8);
    const group = groups.get(key) ?? [];
    group.push(token);
    groups.set(key, group);
  }
  const headerGroup = [...groups.values()].sort((left, right) => right.length - left.length)[0];
  const fit = headerGroup === undefined ? undefined : fitHeader(headerGroup);
  if (fit === undefined) return undefined;
  const recognized = headerGroup?.find((token) => columnLetterToIndex(token.text) === reference.columnIndex);
  const center = recognized === undefined
    ? fit.intercept + fit.slope * reference.columnIndex
    : recognized.left + recognized.width / 2;
  const columnRight = center + fit.slope / 2;
  const point: [number, number] = [
    Math.max(0, Math.min(width, Math.round(columnRight))),
    Math.max(0, Math.min(height, Math.round(rowBottom))),
  ];
  return {
    reference,
    point,
    rowToken,
    ...(nextRowToken === undefined ? {} : { nextRowToken }),
    ...(recognized === undefined ? {} : { columnToken: recognized }),
    headerSlope: fit.slope,
    headerIntercept: fit.intercept,
  };
}

/** Run the local Tesseract binary over in-memory PNG bytes. 对内存 PNG 字节运行本机 Tesseract。 */
export function runTesseract(
  image: TableOcrImage,
  signal: AbortSignal,
  pageSegmentationMode = "6",
): Promise<string> {
  return new Promise((resolveRun, reject) => {
    let binary: string;
    try {
      binary = resolveTesseractBinary();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const child = spawn(binary, ["stdin", "stdout", "-l", "eng", "--psm", pageSegmentationMode, "tsv"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (error === undefined) resolveRun(stdout);
      else reject(error);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("Tesseract timed out."));
    }, OCR_TIMEOUT_MS);
    const onAbort = (): void => {
      child.kill("SIGKILL");
      finish(new Error("Tesseract was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_TSV_BYTES) {
        child.kill("SIGKILL");
        finish(new Error("Tesseract output was too large."));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-1000);
    });
    child.on("error", (error) => finish(new Error(`Tesseract is unavailable: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(`Tesseract exited with ${code}${stderr.length === 0 ? "" : `: ${stderr}`}`));
    });
    child.stdin.end(Buffer.from(image.data, "base64"));
  });
}

/** Build the opt-in OCR-backed table cell tool. 构建可选的 OCR-backed 表格单元格工具。 */
export function tableCellPointTool(options: TableCellPointToolOptions): AgentToolSpec {
  return {
    name: "table_cell_point",
    description:
      "Read a spreadsheet cell's row and column labels with local OCR and return its lower-right corner in original image pixels. "
      + "Use this for explicit cell references such as I27 or '9th column, 27th row'. It is read-only, uses no network or temporary file, and returns an error if OCR is unavailable so you can fall back to view_image.",
    parameters: {
      type: "object",
      properties: {
        attachment: { type: "integer", description: "1-based attachment index; defaults to 1." },
        instruction: { type: "string", description: "Optional cell instruction; defaults to the current user request." },
      },
      additionalProperties: false,
    },
    parallelSafe: false,
    run: async (args, context) => {
      const requested = typeof args.attachment === "number" && Number.isFinite(args.attachment)
        ? Math.trunc(args.attachment)
        : 1;
      if (requested < 1 || requested > options.images.length) {
        return { content: `Attachment ${requested} does not exist; this turn has ${options.images.length} attached image(s).`, isError: true };
      }
      const image = options.images[requested - 1]!;
      const instruction = typeof args.instruction === "string" && args.instruction.trim().length > 0
        ? args.instruction.trim()
        : options.instruction.trim();
      const reference = parseTableCellReference(instruction);
      if (reference === undefined) {
        return { content: "table_cell_point could not find a cell reference such as I27 in the instruction.", isError: true };
      }
      const dimensions = imageDimensions(image.data, image.mimeType);
      if (dimensions === undefined) {
        return { content: "table_cell_point could not read the attachment dimensions.", isError: true };
      }
      try {
        const tsv = await (options.ocr ?? runTesseract)(image, context.signal);
        const resolution = resolveTableCellPoint(parseTableOcrTokens(tsv), reference, dimensions.width, dimensions.height);
        if (resolution === undefined) {
          return { content: "table_cell_point could not find the row or column labels in OCR; use view_image.", isError: true };
        }
        return {
          content: [
            `Table cell ${reference.column}${reference.row} lower-right corner: [${resolution.point[0]}, ${resolution.point[1]}] in the original ${dimensions.width}x${dimensions.height} image.`,
            `OCR row ${reference.row} at y=${resolution.rowToken.top}; next row ${reference.row + 1} at y=${resolution.nextRowToken?.top ?? "unavailable"}; header fit slope=${resolution.headerSlope.toFixed(2)}.`,
            `Result JSON: ${JSON.stringify({ point: resolution.point, cell: `${reference.column}${reference.row}`, row: reference.row, column: reference.column })}`,
            "Copy these coordinates verbatim into the final answer; do not blend them with a visual estimate.",
          ].join("\n"),
        };
      } catch (error: unknown) {
        return {
          content: `table_cell_point OCR failed: ${error instanceof Error ? error.message : String(error)}. Use view_image instead.`,
          isError: true,
        };
      }
    },
  };
}
