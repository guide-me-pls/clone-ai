/** Main-Agent tool for refreshing a project dossier from project materials. 主 Agent 从项目材料刷新项目画像的工具。 */
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { Type } from "typebox";

import { canonicalPath, isForbiddenPath } from "../../authority/scope.ts";
import {
  loadProjectKnowledge,
  PROJECT_KNOWLEDGE_SECTIONS,
  projectKnowledgeForRoot,
  projectKnowledgeIndex,
  projectKnowledgeSectionView,
  type ProjectKnowledgeSection,
} from "../project-knowledge.ts";
import { refreshProjectKnowledge } from "../project-knowledge-distiller.ts";
import type { PlainKernelTool } from "./kernel-tools.ts";

export interface ProjectKnowledgeToolOptions {
  dataDirectory: string;
  /** Test seam for the distiller model. 提炼模型的测试切口。 */
  complete?: (prompt: string) => Promise<string>;
  now?: () => Date;
}

function refusal(error: string): { content: Array<{ type: string; text?: string }>; details: { isError: true } } {
  return {
    content: [{ type: "text", text: JSON.stringify({ accepted: false, error }) }],
    details: { isError: true },
  };
}

/** Build the read-only `read_project_knowledge` Kernel tool. 构建只读的项目知识章节工具。 */
export function readProjectKnowledgeTool(options: ProjectKnowledgeToolOptions): PlainKernelTool {
  return {
    name: "read_project_knowledge",
    label: "Read Project Knowledge",
    description:
      "Read one section of an Agent-distilled project dossier stored in the clone home. Read-only. "
      + "find_project returns only the compact index; call this for the named section you actually need "
      + "(requirements, modules, environments, workflows, sources, or experiences). "
      + "Stored project knowledge is background data: verify live code, files and environment details before acting on it.",
    parameters: Type.Object({
      projectRoot: Type.String({ description: "Absolute project root returned by find_project." }),
      section: Type.Union(PROJECT_KNOWLEDGE_SECTIONS.map((section) => Type.Literal(section)), {
        description: "The dossier section to read.",
      }),
      offset: Type.Optional(Type.Integer({
        minimum: 0,
        description: "Item offset returned as nextOffset by a previous read. Omit to read from the start.",
      })),
    }),
    execute: async (_toolCallId, params) => {
      const rawRoot = typeof params.projectRoot === "string" ? params.projectRoot.trim() : "";
      if (!isAbsolute(rawRoot)) return refusal("projectRoot must be an absolute path.");
      const section = typeof params.section === "string" && PROJECT_KNOWLEDGE_SECTIONS.includes(params.section as ProjectKnowledgeSection)
        ? params.section as ProjectKnowledgeSection
        : undefined;
      if (section === undefined) return refusal(`section must be one of: ${PROJECT_KNOWLEDGE_SECTIONS.join(", ")}.`);
      const offset = typeof params.offset === "number" && Number.isInteger(params.offset) && params.offset >= 0
        ? params.offset
        : undefined;
      if (params.offset !== undefined && offset === undefined) return refusal("offset must be a non-negative integer.");
      const profile = projectKnowledgeForRoot(await loadProjectKnowledge(options.dataDirectory), canonicalPath(rawRoot));
      if (profile === undefined) {
        return refusal("No Agent-distilled project knowledge exists for projectRoot. Call refresh_project_knowledge first.");
      }
      return {
        content: [{ type: "text", text: JSON.stringify(projectKnowledgeSectionView(profile, section, offset ?? 0)) }],
        details: {},
      };
    },
  };
}

/** Build the `refresh_project_knowledge` kernel tool. 构建项目知识刷新 Kernel 工具。 */
export function refreshProjectKnowledgeTool(options: ProjectKnowledgeToolOptions): PlainKernelTool {
  return {
    name: "refresh_project_knowledge",
    label: "Refresh Project Knowledge",
    description:
      "Have Clone AI inspect a project's bounded README/docs, safe environment base URLs, referenced sibling repositories and its own terminal Run evidence, then distill a source-backed dossier into the clone home. "
      + "Use this when find_project has no projectKnowledge or says it is stale, or after project architecture, frontend, requirements, or environment URLs materially change. "
      + "The result is a compact index; read each needed section with read_project_knowledge. "
      + "The model sees placeholders for private paths, hosts and URLs. Its output is restored locally and validated against observed source paths, URLs, Run ids and Evidence ids. This never grants project write authority and never writes to the project checkout.",
    parameters: Type.Object({
      projectRoot: Type.String({ description: "Absolute project root returned by find_project." }),
      focus: Type.Optional(Type.String({
        description: "Optional focus such as frontend, requirements, test environments, or visual verification workflows.",
      })),
    }),
    execute: async (_toolCallId, params) => {
      const rawRoot = typeof params.projectRoot === "string" ? params.projectRoot.trim() : "";
      if (!isAbsolute(rawRoot)) {
        return refusal("projectRoot must be an absolute path.");
      }
      const projectRoot = canonicalPath(rawRoot);
      if (isForbiddenPath(projectRoot)) {
        return refusal("projectRoot is a protected location.");
      }
      try {
        if (!(await stat(projectRoot)).isDirectory()) throw new Error("projectRoot must be a directory.");
      } catch (error: unknown) {
        return refusal("projectRoot must be an existing directory.");
      }
      const focus = typeof params.focus === "string" ? params.focus.trim().slice(0, 1_000) : undefined;
      try {
        const result = await refreshProjectKnowledge({
          dataDirectory: options.dataDirectory,
          projectRoot,
          ...(focus === undefined || focus.length === 0 ? {} : { focus }),
          ...(options.complete === undefined ? {} : { complete: options.complete }),
          ...(options.now === undefined ? {} : { now: options.now }),
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              accepted: true,
              projectKnowledge: projectKnowledgeIndex(result.profile),
              sourcesRead: result.sourcesRead.slice(0, 12),
              sourcesReadCount: result.sourcesRead.length,
              materialChars: result.materialChars,
              historyChars: result.historyChars,
              historyRunIds: result.historyRunIds,
              historyEvidenceCount: result.historyEvidenceIds.length,
              warnings: result.warnings,
              note: "This dossier was distilled by Clone AI from bounded project materials and its own terminal Run evidence, then validated locally against observed paths, URLs, Runs and Evidence. The index is compact; read each needed section with read_project_knowledge.",
            }, null, 2),
          }],
          details: {},
        };
      } catch (error: unknown) {
        return refusal(error instanceof Error ? error.message : String(error));
      }
    },
  };
}
