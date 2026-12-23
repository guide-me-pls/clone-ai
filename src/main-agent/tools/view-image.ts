/**
 * Read-only visual inspection of images attached to the current turn.
 *
 * The tool never accepts a path: it can only inspect the validated in-memory
 * attachments already present on this turn. That keeps grounded cropping
 * available without opening any filesystem or network surface.
 *
 * 只读检查当前回合附带图片的工具。
 *
 * 该工具不接受路径，只能检查本回合已经校验过的内存附件。这样既能提供视觉裁剪，
 * 又不会打开任何文件系统或网络访问面。
 */
import type { AgentToolSpec } from "../../agent/loop.ts";
import {
  cropAndEnlargePng,
  imageDimensions,
  type CropRect,
  type PngCropResult,
} from "../image-crop.ts";

export interface ViewImageToolOptions {
  /** Initial images or a live supplier (initial attachments plus screenshots returned by tools). 初始附件或动态图片源（初始附件加工具返回的截图）。 */
  images: ReadonlyArray<{ mimeType: string; data: string }> | (() => ReadonlyArray<{ mimeType: string; data: string }>);
}

export const MAX_VIEW_IMAGE_CROPS = 3;

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseCropArgs(args: Record<string, unknown>): CropRect | undefined {
  const keys = ["x", "y", "width", "height"] as const;
  const values = keys.map((key) => finiteNumber(args[key]));
  const provided = values.filter((value) => value !== undefined).length;
  if (provided === 0) return undefined;
  if (provided !== keys.length) {
    throw new Error("Provide x, y, width and height together, or omit all four to view the full image.");
  }
  return {
    x: values[0]!,
    y: values[1]!,
    width: values[2]!,
    height: values[3]!,
  };
}

function formatMapping(crop: PngCropResult): string {
  const sourceX = crop.crop.width / crop.output.width;
  const sourceY = crop.crop.height / crop.output.height;
  return [
    `Viewed attachment crop of original pixels x=${crop.crop.x}..${crop.crop.x + crop.crop.width}, y=${crop.crop.y}..${crop.crop.y + crop.crop.height} (${crop.crop.width}x${crop.crop.height}).`,
    `The returned image is enlarged to ${crop.output.width}x${crop.output.height}.`,
    `Map display coordinates back to the original ${crop.sourceWidth}x${crop.sourceHeight} image with: original_x = ${crop.crop.x} + display_x * ${sourceX.toFixed(6)}; original_y = ${crop.crop.y} + display_y * ${sourceY.toFixed(6)}.`,
    `Use this crop only to inspect visual detail; report coordinates in the original image when asked.`,
  ].join("\n");
}

/** Build the per-turn view_image tool over already validated attachments. 基于已校验附件构建本回合的 view_image 工具。 */
export function viewImageTool(options: ViewImageToolOptions): AgentToolSpec {
  let cropCount = 0;
  return {
    name: "view_image",
    description:
      "Inspect an image attached to this turn, optionally cropping and enlarging a region in original pixel coordinates. "
      + "Use this for tiny icons, fine text, or exact point coordinates. Start with a region around your best estimate; for targets under about 20 px (slider ends, cursors, cell corners), inspect a second tight crop around your first estimate to verify the exact coordinate before answering. Tight crops down to 64 px are supported, with at most three crops per turn. "
      + "The tool is read-only and can only see attachments from this turn.",
    parameters: {
      type: "object",
      properties: {
        attachment: {
          type: "integer",
          description: "1-based image index (initial attachments first, then screenshots returned by tools in order); defaults to the newest image.",
        },
        x: { type: "number", description: "Original image left pixel of the region to inspect." },
        y: { type: "number", description: "Original image top pixel of the region to inspect." },
        width: { type: "number", description: "Region width in original image pixels." },
        height: { type: "number", description: "Region height in original image pixels." },
      },
      additionalProperties: false,
    },
    parallelSafe: false,
    run: async (args) => {
      const pool = typeof options.images === "function" ? options.images() : options.images;
      const requestedIndex = finiteNumber(args.attachment);
      const attachmentIndex = requestedIndex === undefined ? pool.length : Math.trunc(requestedIndex);
      if (pool.length === 0 || attachmentIndex < 1 || attachmentIndex > pool.length) {
        return {
          content: `Attachment ${attachmentIndex} does not exist; this turn currently has ${pool.length} image(s).`,
          isError: true,
        };
      }
      const image = pool[attachmentIndex - 1]!;
      try {
        const crop = parseCropArgs(args);
        if (crop === undefined) {
          const dimensions = imageDimensions(image.data, image.mimeType);
          return {
            content: [
              `Viewed attachment ${attachmentIndex} (${image.mimeType}${dimensions === undefined ? "" : `, ${dimensions.width}x${dimensions.height}`}).`,
              "The full original image is returned unchanged. Use x, y, width and height to request a magnified crop when small details matter.",
            ].join("\n"),
            images: [{ mimeType: image.mimeType, data: image.data }],
          };
        }
        if (image.mimeType !== "image/png") {
          return {
            content: `view_image cropping currently supports PNG attachments; attachment ${attachmentIndex} is ${image.mimeType}. The full image remains visible to you.`,
            isError: true,
          };
        }
        if (cropCount >= MAX_VIEW_IMAGE_CROPS) {
          return {
            content:
              `view_image already returned ${MAX_VIEW_IMAGE_CROPS} crops in this turn. Answer now from the most recent crop and its coordinate mapping; do not call view_image again.`,
            isError: true,
          };
        }
        const result = cropAndEnlargePng(image.data, crop);
        cropCount += 1;
        const finalCropNote = cropCount >= MAX_VIEW_IMAGE_CROPS
          ? `\nThis is crop ${cropCount} of ${MAX_VIEW_IMAGE_CROPS} and the final crop for this turn; answer now from this crop and its mapping.`
          : "";
        return {
          content: `Attachment ${attachmentIndex} source image: ${result.sourceWidth}x${result.sourceHeight}.\n${formatMapping(result)}${finalCropNote}`,
          images: [{ mimeType: "image/png", data: result.data }],
        };
      } catch (error: unknown) {
        return {
          content: `view_image could not inspect attachment ${attachmentIndex}: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
}

/** Describe attached image dimensions and how to use view_image. 说明附件尺寸以及如何使用 view_image。 */
export function imageAttachmentGuidance(
  images: ReadonlyArray<{ mimeType: string; data: string }>,
  query = "",
): string {
  const entries = images.map((image, index) => {
    const dimensions = imageDimensions(image.data, image.mimeType);
    const kind = image.mimeType.replace(/^image\//, "").toUpperCase();
    return `${index + 1}) ${dimensions === undefined ? "unknown dimensions" : `${dimensions.width}x${dimensions.height}`} ${kind}`;
  });
  const semanticRules: string[] = [];
  if (/\b(?:drag|slider|progress|seek|control bar|replay|playback|track)\b|拖动|拖拽|滑块|滑杆|进度|控制条|重播|播放条|播放控制/i.test(query)) {
    semanticRules.push("- For a slider, progress bar or drag instruction, target the requested destination (far end, percentage position or row boundary), not the current handle. A request to replay or seek from the beginning targets the progress/seek bar's left endpoint, not the transport buttons.");
  }
  if (/\b(?:cursor|caret|insertion|immediately|before|after|position|place)\b|光标|插入|之前|之后|前面|后面/i.test(query)) {
    semanticRules.push("- Follow spatial language literally: \"after/before <text>\" means the insertion gap after/before that glyph, not the glyph center.");
  }
  if (/(?:\b(?:row|line)\b|行|文本行|选区)/i.test(query) && /(?:\b(?:start|select|drag)\b|起点|选择|拖拽|拖动)/i.test(query)) {
    semanticRules.push("- For a row or text-line start, target the start of its content, not the line number or outside margin.");
  }
  if (/\b(?:cell|row|column|sheet|spreadsheet|table|grid)\b|单元格|行|列|工作表|表格|网格/i.test(query)) {
    semanticRules.push("- For a table cell, use the row and column headers to locate the requested cell, then target the requested corner.");
  }
  if (/(?:\b(?:collapse|expand|hide|show|open|close)\b[\s\S]{0,48}\b(?:panel|sidebar|tool menu|properties|inspector)\b)|(?:(?:收合|折叠|展开|收起|隐藏|显示|打开|关闭)[\s\S]{0,20}(?:面板|侧栏|工具栏|属性|检查器))/i.test(query)) {
    semanticRules.push("- For a collapse/expand/hide/show request on a panel, sidebar or tool menu, target its directional chevron or arrow on the panel boundary or section header; do not choose an X, minimize, maximize or other window-level control.");
  }
  if (/(?:\bscroll\s+(?:up|down)\b|\bauto[- ]?scroll\b|\bscroll trigger\b|向上滚动|向下滚动|上滚|下滚|自动滚动|滚动触发)/i.test(query)) {
    semanticRules.push("- For scroll up/down, target the scrollbar track above/below the thumb and the direction that moves the content the requested way. For a menu or list auto-scroll request, target the narrow edge strip that scrolls the list, not menu items or content.");
  }
  if (/(?:\b(?:select|choose|highlight)\b[\s\S]{0,40}\b(?:entire\s+)?(?:row|column)\b|(?:选择|选中)[\s\S]{0,20}(?:整行|整列|行|列))/i.test(query)) {
    semanticRules.push("- When selecting an entire spreadsheet row or column, target its row-number or column-letter header handle at the table edge, not a data cell that happens to contain the requested value.");
  }
  if (/(?:\b[A-Za-z]{2,12}\s+column\b|\bcolumn\s+header\b|\bheader\s+of\s+(?:the\s+)?column\b|列标题|列头)/i.test(query)) {
    semanticRules.push("- For a named column header, target the title cell in the header row above the data body, even when the same label appears again in a data row.");
  }
  const lines = [
    "Image attachments in this turn:",
    ...entries,
    "- A full screenshot may be downsampled by the vision encoder. For a PNG attachment, if an icon, label, cursor target or exact coordinate is too small to resolve confidently, call view_image with the attachment index and original-pixel x, y, width and height before answering. Use focused crops, at most three in this turn; for targets smaller than about 20 px, verify with a second tight crop centered on your first estimate before answering, and answer as soon as the target is clear.",
    "- view_image returns a magnified crop and an exact display-to-original coordinate mapping. Do not answer with crop-display coordinates when the owner asked for coordinates in the original image.",
    "- For a spreadsheet cell with explicit row and column labels, call table_cell_point and use its returned coordinates verbatim; it is deterministic OCR evidence. Do not replace either coordinate with a visual estimate. If OCR is unavailable or the table is not label-structured, use view_image instead.",
    "- For an entire spreadsheet row/column, a row selected by a value in a named column, or a named column header, call table_label_point and use its returned coordinates verbatim. If OCR cannot recover the label grid, use view_image instead.",
    "- For an explicit panel or tool-menu edge collapse arrow (such as 'right arrow' or a tool menu on the right edge), call vertical_handle_point and copy its returned point verbatim if it finds a unique handle; if it returns an error, use view_image.",
    "- For an explicit menu auto-scroll trigger area (top or bottom scroll trigger / auto-scroll region), call scrollbar_track_point and copy its returned point verbatim if it finds a track; if it returns an error, use view_image.",
    ...semanticRules,
    ...(semanticRules.length === 0 ? [] : ["- Aim at the requested gap, end or corner itself; use the centre only when the instruction names a whole control."]),
    "- Do not call view_image for ordinary high-level questions that are already clear from the attached image.",
  ];
  return lines.join("\n");
}
