/**
 * Main Agent tools for context-based project discovery and isolated worktrees.
 *
 * `find_project` is read-only. `create_workspace` only creates a linked git
 * worktree under the clone home and records it in the Journal; it never edits
 * the owner's checkout.
 *
 * Main Agent 用于上下文项目发现与隔离工作树的工具。
 *
 * `find_project` 只读。`create_workspace` 只在 clone home 下创建 linked git worktree 并写入
 * Journal，不修改所有者检出。
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { Type } from "typebox";

import { canonicalPath } from "../../authority/scope.ts";
import { createAgentWorkspace, recordAgentWorkspaceCreated } from "../../core/agent-workspace.ts";
import { loadProjectKnowledge } from "../project-knowledge.ts";
import { describeProjectMatches, discoverProjects, type DiscoveredProject } from "../project-discovery.ts";
import type { PlainKernelTool } from "./kernel-tools.ts";

export interface ProjectToolsOptions {
  dataDirectory: string;
  workspacePath?: string;
  query?: string;
  home?: string;
  spotlight?: (name: string) => Promise<string[] | undefined>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Read-only project lookup for a personal agent with no fixed working directory. 无固定工作目录的只读项目查找。 */
export function findProjectTool(options: ProjectToolsOptions): PlainKernelTool {
  return {
    name: "find_project",
    label: "Find Project",
    description:
      "Locate a project directory on this computer from the owner's context. Read-only. "
      + "Pass the project name (for example doc_translate or knowledge-base), or an explicit path, and optional context. "
      + "Searches explicit paths, the active workspace, folders learned from past requests, bounded common workspace roots and Spotlight. "
      + "Returns candidate projectRoot paths, whether each is a git repository, and a compact projectKnowledge index (frontend/backend paths, section counts, learned Run ids, freshness) when available. "
      + "The index omits the facts themselves: read only the needed section with read_project_knowledge. If knowledgeStatus is missing or stale, call refresh_project_knowledge for the selected project before relying on remembered project facts. "
      + "When matches conflict or are weak, do not guess: use search_history or ask the owner.",
    parameters: Type.Object({
      project: Type.Optional(Type.String({
        description: "Project name or absolute path. If omitted, the current owner request is used as context.",
      })),
      context: Type.Optional(Type.String({
        description: "Optional surrounding context, such as the task's project name and what the owner wants changed.",
      })),
    }),
    execute: async (_toolCallId, params) => {
      const project = text(params.project) || undefined;
      const context = text(params.context);
      const query = [project, context, options.query].filter((part): part is string => part !== undefined && part.length > 0).join(" ");
      let matches: DiscoveredProject[] = [];
      try {
        matches = await discoverProjects({
          dataDirectory: options.dataDirectory,
          query,
          ...(project === undefined ? {} : { project }),
          ...(options.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
          ...(options.home === undefined ? {} : { home: options.home }),
          ...(options.spotlight === undefined ? {} : { spotlight: options.spotlight }),
        });
      } catch (error: unknown) {
        return {
          content: [{ type: "text", text: JSON.stringify({
            matches: [],
            error: error instanceof Error ? error.message : String(error),
          }, null, 2) }],
          details: {},
        };
      }
      const knowledge = await loadProjectKnowledge(options.dataDirectory);
      return {
        content: [{ type: "text", text: describeProjectMatches(matches, knowledge) }],
        details: { matches },
      };
    },
  };
}

/** Create one isolated worktree and branch for an edit task. 为一次编辑任务创建隔离工作树与分支。 */
export function createWorkspaceTool(options: ProjectToolsOptions): PlainKernelTool {
  return {
    name: "create_workspace",
    label: "Create Isolated Workspace",
    description:
      "Create an isolated git worktree and clone-agent/... branch for a project discovery or edit task. "
      + "Call this before editing a git project found by the owner. It never changes the original checkout. "
      + "Input projectRoot must be an absolute git repository root, normally from find_project. "
      + "Returns workspacePath and branch: pass workspacePath to dispatch_task, or set it as the step's sourceWorkspace with a files write scope inside it in propose_work_plan. "
      + "Reuse the returned workspace for the task instead of creating another for the same work.",
    parameters: Type.Object({
      projectRoot: Type.String({ description: "Absolute root of the git repository, usually a projectRoot returned by find_project." }),
      label: Type.Optional(Type.String({ description: "Optional short label for the branch and worktree directory." })),
    }),
    execute: async (_toolCallId, params) => {
      const rawRoot = text(params.projectRoot);
      const home = options.home ?? homedir();
      if (rawRoot.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({ created: false, error: "projectRoot is required." }) }], details: {} };
      }
      const expanded = rawRoot.startsWith("~/") ? join(home, rawRoot.slice(2)) : rawRoot;
      if (!isAbsolute(expanded)) {
        return { content: [{ type: "text", text: JSON.stringify({
          created: false,
          error: "projectRoot must be an absolute path returned by find_project.",
        }) }], details: {} };
      }
      try {
        const workspace = await createAgentWorkspace({
          dataDirectory: options.dataDirectory,
          projectRoot: canonicalPath(expanded, home),
          ...(text(params.label).length === 0 ? {} : { label: text(params.label) }),
          home,
        });
        await recordAgentWorkspaceCreated(options.dataDirectory, workspace).catch(() => {
          // The worktree is already real on disk; audit failure must not make
          // the model create a duplicate. The next kernel check validates the
          // worktree metadata directly.
          // 工作树已在磁盘上；审计写入失败不应让模型重复创建。后续 Kernel 校验会直接核对
          // 工作树元数据。
        });
        return {
          content: [{ type: "text", text: JSON.stringify({
            created: true,
            ...workspace,
            note: "Edit only inside workspacePath. Keep projectRoot untouched. Next, call dispatch_task with this workspacePath (or propose_work_plan with it as sourceWorkspace) and let the Worker read the code. After this tool, at most four read_file/search_text/find_files calls remain before dispatch.",
          }, null, 2) }],
          details: { workspace },
        };
      } catch (error: unknown) {
        return {
          content: [{ type: "text", text: JSON.stringify({
            created: false,
            error: error instanceof Error ? error.message : String(error),
          }, null, 2) }],
          details: {},
        };
      }
    },
  };
}
