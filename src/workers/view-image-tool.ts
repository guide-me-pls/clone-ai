/**
 * The worker's read-only image viewer.
 *
 * The loop already forwards `images` on a tool result to the model as content
 * parts, but until now only an MCP screenshot could produce one. This tool
 * closes the gap for the files a step already has on disk: it reads the bytes,
 * hands them to the same validator the owner's attachments pass, and returns
 * the image itself so the model can look at it instead of a description.
 *
 * Worker 的只读图片查看工具。
 *
 * 循环本来就会把工具结果里的 `images` 作为内容片段转给模型，但此前只有 MCP 截图能产生图片。
 * 这个工具补上磁盘上已有文件的缺口：读取字节，交由所有者附件所经过的同一个校验器校验，并
 * 返回图片本身，让模型直接看图而不是看一段描述。
 */
import { resolve } from "node:path";

import { validateImageData } from "../main-agent/attachments.ts";
import type { NativeToolSpec } from "./native-agent-worker.ts";

/** The worker's read-only image viewer. Worker 的只读图片查看工具。 */
export function viewImageTool(): NativeToolSpec {
  return {
    name: "view_image",
    description:
      "Open a local image file (PNG, JPEG, GIF or WebP) so you can look at it. "
      + "The path may be absolute or relative to the workspace. It returns the image itself, not text describing it.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Image file to open; absolute, or relative to the workspace." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    risk: "read",
    pathOf: (input) => String(input.path ?? ""),
    run: async (call, { workspace }) => {
      const requested = call.input.path;
      if (typeof requested !== "string" || requested.length === 0) {
        return { output: "Error: path is required.", isError: true };
      }
      const { readFile, stat } = await import("node:fs/promises");
      const target = resolve(workspace, requested);
      // A device or FIFO can block forever or never end, and a directory has no
      // bytes to show; both are refused before anything is read.
      // 设备或 FIFO 可能永远阻塞或永不结束，目录也没有可展示的字节；两者都在读取之前拒绝。
      const info = await stat(target).catch(() => undefined);
      if (info !== undefined && !info.isFile()) {
        return { output: `Error: ${requested} is not a regular file.`, isError: true };
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(target);
      } catch (error: unknown) {
        return { output: `Error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
      const data = bytes.toString("base64");
      // The attachment validator is the one place that decides what an image
      // payload may be, so a file a worker opens cannot be laxer than one the
      // owner pasted.
      // 附件校验器是决定图片载荷可以是什么的唯一一处，因此 Worker 打开的文件不会比所有者粘贴的
      // 附件更宽松。
      const image = validateImageData(data);
      if (!image.ok) return { output: `Error: ${requested} ${image.error}`, isError: true };
      return {
        output: `${requested} (${image.mimeType}, ${bytes.length} bytes)`,
        images: [{ mimeType: image.mimeType, data }],
      };
    },
  };
}
