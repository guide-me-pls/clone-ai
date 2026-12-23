/**
 * Deterministic pointing for edge-mounted vertical UI handles in attached PNGs.
 *
 * Panel and tool-menu edge handles are narrow mid-gray bars (around 7 px wide)
 * with a bright directional arrow in the middle, so a naive connected-component
 * pass either merges them with the surrounding border or breaks them in two.
 * This detector pairs the two collinear gray segments separated by a bright
 * arrow gap and only preflights explicit edge-handle instructions with a
 * unique matching candidate. It reads only in-memory RGBA pixels.
 *
 * 确定性定位附件 PNG 中边缘安装的竖向 UI 手柄。
 *
 * 面板与工具菜单的边缘手柄是窄中灰条（约 7 px 宽），中间嵌一个亮色方向箭头；普通连通域
 * 要么把它和相邻边框合并，要么把它断成两截。本检测器把被亮箭头间隙分开的两段共线灰段配对，
 * 并且只在显式边缘手柄指令存在唯一匹配候选时预执行。只读取内存 RGBA 像素。
 */
import type { AgentToolSpec } from "../../agent/loop.ts";
import { decodePng, type DecodedPng } from "../image-crop.ts";

export interface VerticalHandleCandidate {
  point: [number, number];
  left: number;
  top: number;
  width: number;
  height: number;
  arrowGap: number;
  sideBrightRatio: number;
}

export type VerticalHandleSide = "left" | "right";

export interface VerticalHandleToolOptions {
  images: ReadonlyArray<{ mimeType: string; data: string }>;
  instruction: string;
  detect?: (image: DecodedPng) => VerticalHandleCandidate[];
}

/**
 * Only explicit edge-arrow / side-handle requests qualify for auto-preflight.
 * Title-bar folding ("collapse Character panel") and border dragging do not.
 * 只有显式边缘箭头/侧边手柄请求才进入自动预检；标题栏折叠和拖动边框不算。
 */
export function shouldAutoResolveVerticalHandle(instruction: string): VerticalHandleSide | undefined {
  if (/\b(?:drag|dragging)\b|拖动|拖拽/i.test(instruction)) return undefined;
  const isPanelMenu = /\b(?:panel|sidebar|tool menu|side menu|properties)\b|面板|侧栏|工具菜单|侧边栏/i.test(instruction);
  if (!isPanelMenu) return undefined;
  const isHandleAction = /\b(?:collapse|fold up|expand|hide)\b|收合|折叠|收起|隐藏/i.test(instruction);
  if (!isHandleAction) return undefined;
  if (/\b(?:right arrow|right edge|right border)\b|右箭头|右边缘|右边框/i.test(instruction)) return "right";
  if (/\b(?:left arrow|left edge|left border)\b|左箭头|左边缘|左边框/i.test(instruction)) return "left";
  if (/\btool menu on the right\b|右侧工具菜单|工具菜单在右侧/i.test(instruction)) return "right";
  if (/\btool menu on the left\b|左侧工具菜单|工具菜单在左侧/i.test(instruction)) return "left";
  return undefined;
}

/** Detect paired mid-gray segments separated by a bright arrow gap. 检测被亮箭头间隙分开的成对中灰段。 */
export function detectVerticalHandles(image: DecodedPng): VerticalHandleCandidate[] {
  const { width, height, rgba } = image;
  const grayAt = (x: number, y: number): boolean => {
    const offset = (y * width + x) * 4;
    const red = rgba[offset]!;
    const green = rgba[offset + 1]!;
    const blue = rgba[offset + 2]!;
    return Math.max(red, green, blue) - Math.min(red, green, blue) <= 8 && red >= 144 && red <= 168;
  };
  const brightAt = (x: number, y: number): boolean => {
    const offset = (y * width + x) * 4;
    const red = rgba[offset]!;
    const green = rgba[offset + 1]!;
    const blue = rgba[offset + 2]!;
    const luminance = (red * 299 + green * 587 + blue * 114) / 1000;
    return Math.max(red, green, blue) - Math.min(red, green, blue) <= 24 && luminance >= 215;
  };

  const segments: Array<{ cx: number; left: number; width: number; y0: number; y1: number; height: number }> = [];
  for (let x = 2; x < width - 2; x += 1) {
    let y = 0;
    while (y < height) {
      while (y < height && !grayAt(x, y)) y += 1;
      const y0 = y;
      while (y < height && grayAt(x, y)) y += 1;
      const y1 = y - 1;
      const segmentHeight = y1 - y0 + 1;
      if (segmentHeight < 18) continue;
      let left = x;
      let right = x;
      const middle = Math.round((y0 + y1) / 2);
      while (left > 0 && grayAt(left - 1, middle)) left -= 1;
      while (right < width - 1 && grayAt(right + 1, middle)) right += 1;
      const segmentWidth = right - left + 1;
      if (segmentWidth < 4 || segmentWidth > 14) continue;
      let brightSide = 0;
      for (let yy = y0; yy <= y1; yy += 1) {
        if (brightAt(Math.max(0, left - 2), yy) || brightAt(Math.min(width - 1, right + 2), yy)) brightSide += 1;
      }
      if (brightSide / segmentHeight < 0.85) continue;
      const cx = left + (segmentWidth - 1) / 2;
      const duplicate = segments.some((item) => Math.abs(item.cx - cx) < 3 && Math.abs(item.y0 - y0) < 4);
      if (!duplicate) segments.push({ cx, left, width: segmentWidth, y0, y1, height: segmentHeight });
    }
  }

  const candidates: VerticalHandleCandidate[] = [];
  for (const upper of segments) {
    for (const lower of segments) {
      if (upper === lower) continue;
      const gap = lower.y0 - upper.y1 - 1;
      if (gap < 5 || gap > 16) continue;
      if (Math.abs(upper.cx - lower.cx) > 2 || Math.abs(upper.width - lower.width) > 3) continue;
      if (Math.abs(upper.height - lower.height) > 8) continue;
      let brightGap = 0;
      for (let yy = upper.y1 + 1; yy < lower.y0; yy += 1) {
        let found = false;
        for (let xx = Math.round(upper.cx - upper.width / 3); xx <= Math.round(upper.cx + upper.width / 3); xx += 1) {
          if (brightAt(xx, yy)) {
            found = true;
            break;
          }
        }
        if (found) brightGap += 1;
      }
      if (brightGap < Math.max(2, gap * 0.6)) continue;
      const top = upper.y0;
      const totalHeight = lower.y1 - top + 1;
      const cx = Math.round((upper.cx + lower.cx) / 2);
      let sideBrightRows = 0;
      for (let yy = top; yy < lower.y1; yy += 1) {
        if (brightAt(Math.max(0, Math.round(cx - upper.width)), yy) || brightAt(Math.min(width - 1, Math.round(cx + upper.width)), yy)) {
          sideBrightRows += 1;
        }
      }
      candidates.push({
        point: [cx, Math.round(top + (totalHeight - 1) / 2)],
        left: Math.round(cx - upper.width / 2),
        top,
        width: upper.width,
        height: totalHeight,
        arrowGap: gap,
        sideBrightRatio: sideBrightRows / totalHeight,
      });
    }
  }
  return candidates;
}

/** Select a unique handle on the requested side of the image. 选择请求侧的唯一手柄。 */
export function selectVerticalHandle(
  candidates: readonly VerticalHandleCandidate[],
  side: VerticalHandleSide,
  imageWidth: number,
): VerticalHandleCandidate | undefined {
  const onSide = candidates.filter((candidate) =>
    side === "right"
      ? candidate.point[0] >= imageWidth * 0.55
      : candidate.point[0] <= imageWidth * 0.45);
  if (onSide.length !== 1) return undefined;
  return onSide[0];
}

/** Build the opt-in deterministic vertical-handle tool. 构建可选的确定性竖向手柄工具。 */
export function verticalHandlePointTool(options: VerticalHandleToolOptions): AgentToolSpec {
  return {
    name: "vertical_handle_point",
    description:
      "Locate an edge-mounted panel or tool-menu collapse/expand handle (a narrow gray bar with a central arrow) in an attached PNG and return its center in original pixels. "
      + "It is read-only, uses only in-memory pixels, and returns an error when there is not a unique handle on the requested side so you can fall back to view_image.",
    parameters: {
      type: "object",
      properties: {
        attachment: { type: "integer", description: "1-based attachment index; defaults to 1." },
        side: { type: "string", enum: ["left", "right"], description: "Which side of the screen holds the panel handle." },
      },
      additionalProperties: false,
    },
    parallelSafe: false,
    run: async (args) => {
      const requested = typeof args.attachment === "number" && Number.isFinite(args.attachment)
        ? Math.trunc(args.attachment)
        : 1;
      if (requested < 1 || requested > options.images.length) {
        return { content: `Attachment ${requested} does not exist; this turn has ${options.images.length} attached image(s).`, isError: true };
      }
      const image = options.images[requested - 1]!;
      if (image.mimeType !== "image/png") {
        return { content: `vertical_handle_point supports PNG attachments; attachment ${requested} is ${image.mimeType}. Use view_image instead.`, isError: true };
      }
      const requestedSide = args.side === "left" || args.side === "right"
        ? args.side
        : shouldAutoResolveVerticalHandle(typeof args.instruction === "string" ? args.instruction : options.instruction);
      if (requestedSide === undefined) {
        return {
          content: "vertical_handle_point needs an explicit panel/tool-menu edge request on the left or right; otherwise use view_image.",
          isError: true,
        };
      }
      try {
        const decoded = decodePng(image.data);
        const chosen = selectVerticalHandle((options.detect ?? detectVerticalHandles)(decoded), requestedSide, decoded.width);
        if (chosen === undefined) {
          return { content: `vertical_handle_point found no unique handle on the ${requestedSide} side; use view_image.`, isError: true };
        }
        return {
          content: [
            `Panel edge handle center: [${chosen.point[0]}, ${chosen.point[1]}] in the original ${decoded.width}x${decoded.height} image.`,
            `Handle bar ${chosen.width}x${chosen.height} with a ${chosen.arrowGap}px arrow gap.`,
            `Result JSON: ${JSON.stringify({ point: chosen.point, side: requestedSide, handle: chosen })}`,
            "Copy these coordinates verbatim into the final answer; do not blend them with a visual estimate.",
          ].join("\n"),
        };
      } catch (error: unknown) {
        return {
          content: `vertical_handle_point failed: ${error instanceof Error ? error.message : String(error)}. Use view_image instead.`,
          isError: true,
        };
      }
    },
  };
}
