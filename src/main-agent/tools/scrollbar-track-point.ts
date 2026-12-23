/**
 * Deterministic pointing for scrollbar-track auto-scroll trigger areas.
 *
 * Dropdown lists that overflow place an auto-scroll trigger strip below (or
 * above) the scrollbar thumb, right against the menu edge. Vision models tend
 * to click footer text or the thumb itself. This tool locates a narrow
 * scrollbar thumb adjacent to a light list interior, measures the empty track
 * segment between the thumb and the list edge, and returns its midpoint.
 *
 * 确定性定位滚动条轨道的自动滚动触发区。
 *
 * 溢出的下拉列表会把自动滚动触发区放在滚动条滑块下方（或上方）紧贴菜单边缘的位置。
 * 视觉模型容易点到页脚文字或滑块本身。本工具定位紧邻亮色列表内部的窄滚动条滑块，
 * 测量滑块与列表边缘之间的空轨道段并返回其中点。
 */
import type { AgentToolSpec } from "../../agent/loop.ts";
import { decodePng, type DecodedPng } from "../image-crop.ts";

export interface ScrollbarThumb {
  cx: number;
  left: number;
  width: number;
  thumbTop: number;
  thumbBottom: number;
  panelBottom: number;
  interiorLightRatio: number;
}

export type TrackDirection = "top" | "bottom";

export interface ScrollbarTrackToolOptions {
  images: ReadonlyArray<{ mimeType: string; data: string }>;
  instruction: string;
}

/** Return `top`/`bottom` only for explicit auto-scroll trigger or auto-scroll region requests. 只对显式自动滚动触发/区域请求返回方向。 */
export function parseTrackTriggerDirection(instruction: string): TrackDirection | undefined {
  const triggerPhrase = /\b(?:scroll trigger|auto[- ]?scroll(?:\s+(?:area|region|zone))?|automatic scroll(?:ing)? (?:area|region))\b|自动滚动(?:触发|区域|条带)?|滚动触发/i.test(instruction);
  if (!triggerPhrase) return undefined;
  if (/\b(?:bottom|lower)\b|底部|下边缘|下方/i.test(instruction)) return "bottom";
  if (/\b(?:top|upper)\b|顶部|上边缘|上方/i.test(instruction)) return "top";
  return undefined;
}

/** Find narrow scrollbar thumbs adjacent to a light list interior. 寻找紧邻亮色列表内部的窄滚动条滑块。 */
export function detectScrollbarThumbs(image: DecodedPng): ScrollbarThumb[] {
  const { width, height, rgba } = image;
  const channels = (x: number, y: number): [number, number, number] => {
    const offset = (y * width + x) * 4;
    return [rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!];
  };
  const lum = (c: readonly number[]): number => (c[0]! * 299 + c[1]! * 587 + c[2]! * 114) / 1000;
  const sat = (c: readonly number[]): number => Math.max(c[0]!, c[1]!, c[2]!) - Math.min(c[0]!, c[1]!, c[2]!);
  const isThumbPixel = (x: number, y: number): boolean => {
    const c = channels(x, y);
    const l = lum(c);
    return sat(c) >= 50 ? l >= 60 : l >= 100 && l <= 195;
  };

  const thumbs: ScrollbarThumb[] = [];
  for (let x0 = 2; x0 < width - 2; x0 += 1) {
    let y = 0;
    while (y < height) {
      while (y < height && !isThumbPixel(x0, y)) y += 1;
      const y0 = y;
      while (y < height && isThumbPixel(x0, y)) y += 1;
      const y1 = y - 1;
      const thumbHeight = y1 - y0 + 1;
      if (thumbHeight < 40 || thumbHeight > height * 0.92) continue;
      const c0 = channels(x0, y0 + 5);
      const sameColor = (c: readonly number[]): boolean =>
        Math.hypot(c[0]! - c0[0]!, c[1]! - c0[1]!, c[2]! - c0[2]!) < 25;
      const middle = Math.round((y0 + y1) / 2);
      let left = x0;
      let right = x0;
      while (left > 0 && sameColor(channels(left - 1, middle))) left -= 1;
      while (right < width - 1 && sameColor(channels(right + 1, middle))) right += 1;
      const barWidth = right - left + 1;
      if (barWidth < 2 || barWidth > 12) continue;
      const probeX = Math.max(0, left - 6);
      let lightRows = 0;
      for (let yy = y0; yy <= y1; yy += 4) if (lum(channels(probeX, yy)) >= 225) lightRows += 1;
      const samples = Math.ceil(thumbHeight / 4);
      const interiorLightRatio = lightRows / samples;
      if (interiorLightRatio < 0.7) continue;
      let panelBottom = y1;
      while (panelBottom < height - 1 && lum(channels(probeX, panelBottom + 1)) >= 215) panelBottom += 1;
      const duplicate = thumbs.some((item) =>
        Math.abs(item.cx - (left + (barWidth - 1) / 2)) <= 6
        && Math.abs(item.thumbTop - y0) < 20
        && Math.abs(item.thumbBottom - y1) < 20);
      if (!duplicate) {
        thumbs.push({
          cx: Math.round(left + (barWidth - 1) / 2),
          left,
          width: barWidth,
          thumbTop: y0,
          thumbBottom: y1,
          panelBottom,
          interiorLightRatio,
        });
      }
    }
  }
  return thumbs;
}

/** Compute the midpoint of the empty track above or below a thumb. 计算滑块上方或下方空轨道的中点。 */
export function trackPoint(thumb: ScrollbarThumb, direction: TrackDirection): [number, number] {
  if (direction === "bottom") {
    const start = thumb.thumbBottom + 4;
    const end = Math.max(start + 6, thumb.panelBottom - 12);
    return [thumb.cx, Math.round((start + end) / 2)];
  }
  const start = Math.max(0, thumb.thumbTop - 260);
  const end = thumb.thumbTop - 8;
  return [thumb.cx, Math.max(0, Math.round((start + end) / 2))];
}

/** Build the opt-in read-only scrollbar-track tool. 构建可选的只读滚动条轨道工具。 */
export function scrollbarTrackPointTool(options: ScrollbarTrackToolOptions): AgentToolSpec {
  return {
    name: "scrollbar_track_point",
    description:
      "Locate a menu or list auto-scroll trigger strip on a scrollbar track (above or below the thumb) in an attached PNG. "
      + "Use this for explicit scroll-trigger / auto-scroll requests. It is read-only, uses in-memory pixels only, and returns an error when no unambiguous trigger track is found so you can fall back to view_image.",
    parameters: {
      type: "object",
      properties: {
        attachment: { type: "integer", description: "1-based attachment index; defaults to 1." },
        direction: { type: "string", enum: ["top", "bottom"], description: "Which end of the scrollbar track triggers scrolling." },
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
        return { content: `scrollbar_track_point supports PNG attachments; attachment ${requested} is ${image.mimeType}. Use view_image instead.`, isError: true };
      }
      const direction = args.direction === "top" || args.direction === "bottom"
        ? args.direction
        : parseTrackTriggerDirection(typeof args.instruction === "string" ? args.instruction : options.instruction);
      if (direction === undefined) {
        return { content: "scrollbar_track_point needs a top or bottom direction for an explicit auto-scroll trigger; otherwise use view_image.", isError: true };
      }
      try {
        const decoded = decodePng(image.data);
        const thumbs = detectScrollbarThumbs(decoded).filter((thumb) => {
          if (direction === "bottom") return thumb.panelBottom - thumb.thumbBottom >= 20;
          return thumb.thumbTop >= 80;
        });
        // Prefer a thumb near a menu edge (thick interior margin on the left) rather than arbitrary text blocks. 优先选靠近菜单边缘（左侧有亮内部区）的滑块，而不是任意文本块。
        const ranked = [...thumbs].sort((left, right) =>
          direction === "bottom"
            ? (right.panelBottom - right.thumbBottom) - (left.panelBottom - left.thumbBottom)
            : right.thumbTop - left.thumbTop);
        const chosen = ranked[0];
        if (chosen === undefined) {
          return { content: `scrollbar_track_point found no scroll track on the ${direction} side; use view_image.`, isError: true };
        }
        const point = trackPoint(chosen, direction);
        return {
          content: [
            `Scrollbar ${direction} track trigger midpoint: [${point[0]}, ${point[1]}] in the original ${decoded.width}x${decoded.height} image.`,
            `Thumb y=${chosen.thumbTop}..${chosen.thumbBottom} at x≈${chosen.cx}, list bottom y≈${chosen.panelBottom}.`,
            `Result JSON: ${JSON.stringify({ point, direction, thumb: chosen })}`,
            "Copy these coordinates verbatim into the final answer; do not blend them with a visual estimate.",
          ].join("\n"),
        };
      } catch (error: unknown) {
        return {
          content: `scrollbar_track_point failed: ${error instanceof Error ? error.message : String(error)}. Use view_image instead.`,
          isError: true,
        };
      }
    },
  };
}
