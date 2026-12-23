/**
 * Deterministic spreadsheet row and column label pointing through local OCR.
 *
 * Printed row numbers, column letters and header labels are stronger evidence
 * than asking a vision model to decide whether a repeated word belongs to the
 * header or a data row. The tool is read-only, uses only in-memory attachment
 * bytes and falls back to view_image when the label grid cannot be recovered.
 *
 * 通过本地 OCR 确定性定位电子表格行列标签。
 *
 * 已印出的行号、列字母与标题文字比“让视觉模型判断重复词属于表头还是数据行”更可靠。
 * 该工具只读，只使用内存中的附件字节；无法恢复标签网格时回退到 view_image。
 */
import type { AgentToolSpec } from "../../agent/loop.ts";
import { imageDimensions } from "../image-crop.ts";
import {
  parseTableOcrTokens,
  runTesseract,
  type TableOcr,
  type TableOcrImage,
  type TableOcrToken,
} from "./table-cell-point.ts";

export type TableLabelRequest =
  | { kind: "row"; row: number }
  | { kind: "column"; column: string }
  | { kind: "value-row"; column: string; value: string }
  | { kind: "named-column"; label: string };

export interface TableLabelResolution {
  request: TableLabelRequest;
  point: [number, number];
  labelToken: TableOcrToken;
  headerToken?: TableOcrToken;
  rowLabelSide: number;
}

export interface TableLabelPointToolOptions {
  images: ReadonlyArray<TableOcrImage>;
  instruction: string;
  ocr?: TableOcr;
}

async function labelOcr(image: TableOcrImage, signal: AbortSignal): Promise<string> {
  const [layout, sparse] = await Promise.all([
    runTesseract(image, signal, "6"),
    runTesseract(image, signal, "11"),
  ]);
  return `${layout}\n${sparse}`;
}

function normalizeLabel(text: string): string {
  return text.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").toLowerCase();
}

const NAMED_COLUMN_STOPWORDS = new Set([
  "named",
  "entire",
  "spreadsheet",
  "same",
  "target",
  "title",
  "header",
  "table",
  "the",
  "this",
  "that",
]);

function namedColumnLabel(instruction: string): string | undefined {
  const patterns = [
    /\b([A-Za-z][A-Za-z0-9._-]{1,15})\s+column\b/gi,
    /\bcolumn\s+(?:header\s+)?["“']([^"”']+)["”']/gi,
    /([A-Za-z0-9._-]{2,16})\s*列(?:标题|头)?/g,
  ];
  for (const pattern of patterns) {
    for (const match of instruction.matchAll(pattern)) {
      const label = match[1]?.trim();
      if (label !== undefined && label.length > 0 && !NAMED_COLUMN_STOPWORDS.has(label.toLowerCase())) {
        return label;
      }
    }
  }
  return undefined;
}

/** Parse an explicit row/column label request from ordinary spreadsheet language. 从普通表格语言解析显式行列标签请求。 */
export function parseTableLabelRequest(instruction: string): TableLabelRequest | undefined {
  const valueRow = /\b(?:value|cell)\s+in\s+(?:column|col)\s+([A-Za-z]{1,2})\s+(?:is|equals|contains)\s+["']?([A-Za-z0-9._-]+)["']?/i.exec(instruction);
  if (valueRow !== null) {
    const column = valueRow[1]!.toUpperCase();
    const value = valueRow[2]!.replace(/[.,;:!?]+$/, "");
    if (/^[A-Z]{1,2}$/.test(column) && value.length > 0) return { kind: "value-row", column, value };
  }
  const chineseValueRow = /([A-Za-z]{1,2})\s*列[^。]{0,24}?(?:值|内容)(?:为|是)\s*["']?([A-Za-z0-9._-]+)["']?/i.exec(instruction);
  if (chineseValueRow !== null) {
    return {
      kind: "value-row",
      column: chineseValueRow[1]!.toUpperCase(),
      value: chineseValueRow[2]!.replace(/[.,;:!?]+$/, ""),
    };
  }

  const row = /\b(?:entire\s+)?row\s+(\d{1,3})\b/i.exec(instruction)
    ?? /(\d{1,3})(?:st|nd|rd|th)?\s+(?:entire\s+)?row\b/i.exec(instruction)
    ?? /第\s*(\d{1,3})\s*行/.exec(instruction);
  if (row !== null) {
    const number = Number(row[1]);
    if (Number.isInteger(number) && number > 0) return { kind: "row", row: number };
  }

  const column = /\b(?:entire\s+)?column\s+([A-Za-z]{1,2})\b/i.exec(instruction)
    ?? /第\s*([A-Za-z]{1,2})\s*列/.exec(instruction);
  if (column !== null) return { kind: "column", column: column[1]!.toUpperCase() };

  const named = namedColumnLabel(instruction);
  if (named !== undefined) return { kind: "named-column", label: named };
  return undefined;
}

/**
 * Strict request parser for automatic preflight before a model turn.
 * Rejects qualified cell references, chart/color/menu uses of "row"/"column"
 * and long surrounding clauses that a header handle cannot answer.
 * 自动预检前的严格请求解析：拒绝带限定的单元格引用、图表/颜色/菜单里的“行列”
 * 以及标题手柄回答不了的长从句。
 */
export function parseExplicitTableLabelInstruction(instruction: string): TableLabelRequest | undefined {
  const trimmed = instruction.trim().replace(/[.。]+$/, "");
  const valueRow = /\bSelect the row where the value in (?:column|col) ([A-Za-z]{1,2}) is ([A-Za-z0-9._-]+)\b/i.exec(trimmed)
    ?? /\b(?:value|cell) in (?:column|col) ([A-Za-z]{1,2}) is ([A-Za-z0-9._-]+)/i.exec(trimmed);
  if (valueRow !== null) {
    const value = valueRow[2]!.replace(/[.,;:!?]+$/, "");
    return { kind: "value-row", column: valueRow[1]!.toUpperCase(), value };
  }
  const chineseValue = /^([A-Za-z]{1,2})\s*列(?:的)?(?:值|内容)(?:为|是)\s*([A-Za-z0-9._-]+)\s*(?:的整行|所在行)?$/.exec(trimmed);
  if (chineseValue !== null) {
    return { kind: "value-row", column: chineseValue[1]!.toUpperCase(), value: chineseValue[2]! };
  }

  const row = /^(?:Please\s+)?(?:Click|Select|Choose|Highlight)\s+(?:the\s+)?(?:entire\s+)?row\s+(\d{1,3})(?:\s+header)?$/i.exec(trimmed)
    ?? /^(?:Select|Click)\s+(?:entire\s+)?row\s+(\d{1,3})$/i.exec(trimmed)
    ?? /^选择(?:第)?\s*(\d{1,3})\s*行(?:标题)?$/.exec(trimmed);
  if (row !== null) {
    const rowNumber = Number(row[1]);
    if (Number.isInteger(rowNumber) && rowNumber > 0) return { kind: "row", row: rowNumber };
  }

  const column = /^(?:Please\s+)?(?:Click|Select|Choose|Highlight)\s+(?:the\s+)?(?:entire\s+)?column\s+([A-Za-z]{1,2})(?:\s+header)?$/i.exec(trimmed)
    ?? /^选择(?:第)?\s*([A-Za-z]{1,2})\s*列(?:标题)?$/.exec(trimmed);
  if (column !== null) return { kind: "column", column: column[1]!.toUpperCase() };

  const named = /^([A-Za-z][A-Za-z0-9]{1,15})\s+Column$/i.exec(trimmed)
    ?? /^([A-Za-z0-9_一-龥]{2,16})\s*列标题$/.exec(trimmed);
  if (named !== null) {
    const label = named[1]!;
    if (!NAMED_COLUMN_STOPWORDS.has(label.toLowerCase()) && !/^(?:blue|red|green|yellow|white|black|gray|grey|orange|purple|pink|brown)$/i.test(label)) {
      return { kind: "named-column", label };
    }
  }
  return undefined;
}

function center(token: TableOcrToken): [number, number] {
  return [token.left + token.width / 2, token.top + token.height / 2];
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function headerLetters(tokens: readonly TableOcrToken[], height: number): TableOcrToken[] {
  const letters = tokens.filter((token) =>
    /^[A-Za-z]$/.test(token.text)
    && token.top > height * 0.1
    && token.top < height * 0.45);
  const groups = new Map<number, TableOcrToken[]>();
  for (const token of letters) {
    const key = Math.round(token.top / 8);
    const group = groups.get(key) ?? [];
    group.push(token);
    groups.set(key, group);
  }
  return [...groups.values()].sort((left, right) => {
    const uniqueLeft = new Set(left.map((token) => token.text.toUpperCase())).size;
    const uniqueRight = new Set(right.map((token) => token.text.toUpperCase())).size;
    return uniqueRight - uniqueLeft;
  })[0] ?? [];
}

function resolveValueRow(
  tokens: readonly TableOcrToken[],
  request: Extract<TableLabelRequest, { kind: "value-row" }>,
  width: number,
  height: number,
): TableLabelResolution | undefined {
  const header = headerLetters(tokens, height)
    .find((token) => token.text.toUpperCase() === request.column);
  if (header === undefined) return undefined;
  const requested = normalizeLabel(request.value);
  const values = tokens
    .filter((token) =>
      token.top > header.top
      && token.left > width * 0.08
      && normalizeLabel(token.text) === requested)
    .sort((left, right) =>
      Math.abs(center(left)[0] - center(header)[0]) - Math.abs(center(right)[0] - center(header)[0]));
  const value = values[0];
  if (value === undefined) return undefined;
  const rowLabels = tokens.filter((token) =>
    /^\d{1,3}$/.test(token.text)
    && token.top > height * 0.1
    && token.left < width * 0.08);
  const rowSide = median(rowLabels.map((token) => center(token)[0]));
  if (rowSide === undefined) return undefined;
  return {
    request,
    point: [
      Math.max(0, Math.min(width, Math.round(rowSide))),
      Math.max(0, Math.min(height, Math.round(center(value)[1]))),
    ],
    labelToken: value,
    headerToken: header,
    rowLabelSide: rowSide,
  };
}

/**
 * Resolve a row, column or named column header from OCR tokens.
 * 从 OCR 词框解析行、列或具名列标题。
 */
export function resolveTableLabelPoint(
  tokens: readonly TableOcrToken[],
  request: TableLabelRequest,
  width: number,
  height: number,
): TableLabelResolution | undefined {
  if (request.kind === "value-row") return resolveValueRow(tokens, request, width, height);
  if (request.kind === "row") {
    const token = tokens
      .filter((item) =>
        item.text === String(request.row)
        && item.top > height * 0.1
        && item.left < width * 0.08)
      .sort((left, right) => right.confidence - left.confidence)[0];
    if (token === undefined) return undefined;
    return {
      request,
      point: [Math.round(center(token)[0]), Math.round(center(token)[1])],
      labelToken: token,
      rowLabelSide: center(token)[0],
    };
  }
  const letters = headerLetters(tokens, height);
  if (request.kind === "column") {
    const token = letters.find((item) => item.text.toUpperCase() === request.column);
    if (token === undefined) return undefined;
    return {
      request,
      point: [Math.round(center(token)[0]), Math.round(center(token)[1])],
      labelToken: token,
      headerToken: token,
      rowLabelSide: 0,
    };
  }
  const requested = normalizeLabel(request.label);
  const label = tokens
    .filter((token) => token.top < height * 0.5 && normalizeLabel(token.text) === requested)
    .sort((left, right) => left.top - right.top || right.confidence - left.confidence)[0];
  if (label === undefined || letters.length === 0) return undefined;
  const header = [...letters].sort((left, right) =>
    Math.abs(center(left)[0] - center(label)[0]) - Math.abs(center(right)[0] - center(label)[0]))[0];
  if (header === undefined) return undefined;
  return {
    request,
    point: [Math.round(center(header)[0]), Math.round(center(header)[1])],
    labelToken: label,
    headerToken: header,
    rowLabelSide: 0,
  };
}

/** Build the opt-in OCR-backed spreadsheet label tool. 构建可选的 OCR-backed 电子表格标签工具。 */
export function tableLabelPointTool(options: TableLabelPointToolOptions): AgentToolSpec {
  return {
    name: "table_label_point",
    description:
      "Read spreadsheet row numbers, column letters and header text with local OCR and return the requested label point in original image pixels. "
      + "Use this to select an entire row/column, find the row whose value in a named column matches, or click a named column header. It is read-only, uses no network or temporary file, and falls back to view_image when labels are unavailable.",
    parameters: {
      type: "object",
      properties: {
        attachment: { type: "integer", description: "1-based attachment index; defaults to 1." },
        instruction: { type: "string", description: "Optional spreadsheet label instruction; defaults to the current user request." },
      },
      additionalProperties: false,
    },
    parallelSafe: false,
    run: async (args, context) => {
      const requestedIndex = typeof args.attachment === "number" && Number.isFinite(args.attachment)
        ? Math.trunc(args.attachment)
        : 1;
      if (requestedIndex < 1 || requestedIndex > options.images.length) {
        return { content: `Attachment ${requestedIndex} does not exist; this turn has ${options.images.length} attached image(s).`, isError: true };
      }
      const image = options.images[requestedIndex - 1]!;
      const instruction = typeof args.instruction === "string" && args.instruction.trim().length > 0
        ? args.instruction.trim()
        : options.instruction.trim();
      const request = parseTableLabelRequest(instruction) ?? parseTableLabelRequest(options.instruction);
      if (request === undefined) {
        return {
          content: "table_label_point could not find an explicit spreadsheet row, column or column-header request.",
          isError: true,
        };
      }
      const dimensions = imageDimensions(image.data, image.mimeType);
      if (dimensions === undefined) {
        return { content: "table_label_point could not read the attachment dimensions.", isError: true };
      }
      try {
        const tsv = await (options.ocr ?? labelOcr)(image, context.signal);
        const resolution = resolveTableLabelPoint(
          parseTableOcrTokens(tsv),
          request,
          dimensions.width,
          dimensions.height,
        );
        if (resolution === undefined) {
          return { content: "table_label_point could not recover the requested label from OCR; use view_image.", isError: true };
        }
        const evidence = resolution.headerToken === undefined
          ? `OCR label ${resolution.labelToken.text}`
          : `OCR label ${resolution.labelToken.text} mapped to column ${resolution.headerToken.text}`;
        return {
          content: [
            `Spreadsheet label point: [${resolution.point[0]}, ${resolution.point[1]}] in the original ${dimensions.width}x${dimensions.height} image.`,
            `${evidence} at x=${Math.round(center(resolution.labelToken)[0])}.`,
            `Result JSON: ${JSON.stringify({ point: resolution.point, request })}`,
            "Copy these coordinates verbatim into the final answer; do not blend them with a visual estimate.",
          ].join("\n"),
        };
      } catch (error: unknown) {
        return {
          content: `table_label_point OCR failed: ${error instanceof Error ? error.message : String(error)}. Use view_image instead.`,
          isError: true,
        };
      }
    },
  };
}
