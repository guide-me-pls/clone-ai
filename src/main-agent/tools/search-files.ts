/**
 * Read-only code discovery for the Main Agent.
 *
 * Reuses the bounded search implementation from agent-tools, but never
 * defaults to `/` or the home directory when the turn has no real workspace.
 *
 * Main Agent 的只读代码检索。
 *
 * 复用 agent-tools 中有界的搜索实现，但在回合没有真实工作区时绝不默认搜索 `/` 或家目录。
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { Type } from "typebox";

import { outsideProcessWorkspace } from "../../authority/scope.ts";
import { runTool } from "../../mcp/agent-tools-server.ts";
import type { PlainKernelTool } from "./kernel-tools.ts";

export interface SearchFilesToolOptions {
  workspacePath?: string;
  home?: string;
}

function activeWorkspace(options: SearchFilesToolOptions): string | undefined {
  if (options.workspacePath === undefined || resolve(options.workspacePath) === resolve("/")) return undefined;
  return options.workspacePath;
}

function expandedPath(raw: unknown, home: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (value.length === 0) return undefined;
  return value.startsWith("~/") ? join(home, value.slice(2)) : value;
}

function resolveInput(
  params: Record<string, unknown>,
  options: SearchFilesToolOptions,
): { ok: true; input: Record<string, unknown>; cwd: string } | { ok: false; error: string } {
  const home = options.home ?? homedir();
  const workspace = activeWorkspace(options);
  const requested = expandedPath(params.path, home);
  if (requested === undefined) {
    if (workspace === undefined) {
      return {
        ok: false,
        error: "Provide an explicit project directory in path. There is no fixed working directory for this turn.",
      };
    }
    return { ok: true, input: { ...params, path: workspace }, cwd: workspace };
  }
  if (!isAbsolute(requested) && workspace === undefined) {
    return {
      ok: false,
      error: "A relative path needs a real active workspace. Pass an absolute project path or `~/...`.",
    };
  }
  // A trusted launcher can pin this process to one workspace. The agent-tools
  // server only knows home-relative protected roots, so a search rooted above
  // the boundary would otherwise list files outside it.
  // 可信启动器可以把本进程固定在一个工作区。agent-tools 服务器只认识家目录相对的受保护根，
  // 因此以边界之上的路径为根的搜索会列出边界之外的文件。
  if (outsideProcessWorkspace(requested, home)) {
    return {
      ok: false,
      error: `${requested} is outside the workspace boundary this process may read. Search inside the workspace instead.`,
    };
  }
  return { ok: true, input: { ...params, path: requested }, cwd: workspace ?? home };
}

export function searchTextTool(options: SearchFilesToolOptions): PlainKernelTool {
  return {
    name: "search_text",
    label: "Search Text",
    description:
      "Search text in files under a directory and return `path:line: text`. Read-only. "
      + "Use this to find symbols, call sites and edit anchors without paging through a large file. "
      + "Pass `path` as an absolute project directory or `~/...` when there is no active workspace. "
      + "Skips generated directories, binary files and protected locations.",
    parameters: Type.Object({
      query: Type.String({ description: "Literal text, or a regular expression when regex is true." }),
      path: Type.Optional(Type.String({ description: "Directory or file to search. Defaults to the active workspace." })),
      glob: Type.Optional(Type.String({ description: "Only search files whose base name or relative path matches this glob." })),
      regex: Type.Optional(Type.Boolean({ description: "Treat query as a regular expression. Defaults to false." })),
      caseSensitive: Type.Optional(Type.Boolean({ description: "Match case-sensitively. Defaults to false." })),
      maxResults: Type.Optional(Type.Number({ description: "Maximum matching lines to return. Defaults to 50." })),
      context: Type.Optional(Type.Integer({ minimum: 0, maximum: 8, description: "Lines before and after each match. Defaults to zero." })),
    }),
    execute: async (_toolCallId, params) => {
      const resolved = resolveInput(params, options);
      if (!resolved.ok) return { content: [{ type: "text", text: `Error: ${resolved.error}` }], details: {} };
      const result = await runTool("search_text", resolved.input, {
        cwd: resolved.cwd,
        ...(options.home === undefined ? {} : { home: options.home }),
      });
      return { content: [{ type: "text", text: result.text }], details: {} };
    },
  };
}

export function findFilesTool(options: SearchFilesToolOptions): PlainKernelTool {
  return {
    name: "find_files",
    label: "Find Files",
    description:
      "Find files under a directory by glob and return their relative paths. Read-only. "
      + "Pass `path` as an absolute project directory or `~/...` when there is no active workspace.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob to match; ** crosses directories." }),
      path: Type.Optional(Type.String({ description: "Directory to search. Defaults to the active workspace." })),
      maxResults: Type.Optional(Type.Number({ description: "Maximum paths to return. Defaults to 200." })),
    }),
    execute: async (_toolCallId, params) => {
      const resolved = resolveInput(params, options);
      if (!resolved.ok) return { content: [{ type: "text", text: `Error: ${resolved.error}` }], details: {} };
      const result = await runTool("find_files", resolved.input, {
        cwd: resolved.cwd,
        ...(options.home === undefined ? {} : { home: options.home }),
      });
      return { content: [{ type: "text", text: result.text }], details: {} };
    },
  };
}
