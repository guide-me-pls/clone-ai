import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createJournalStore } from "../src/core/sqlite-journal.ts";
import {
  collectProjectKnowledgeMaterials,
  refreshProjectKnowledge,
} from "../src/main-agent/project-knowledge-distiller.ts";
import { loadProjectKnowledge, saveProjectKnowledgeProfile } from "../src/main-agent/project-knowledge.ts";
import { refreshProjectKnowledgeTool } from "../src/main-agent/tools/project-knowledge-tool.ts";

async function sandbox(t: TestContext): Promise<{ home: string; projectRoot: string; frontendRoot: string }> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "clone-project-distill-")));
  const work = join(home, "work");
  const projectRoot = join(work, "backend-service");
  const frontendRoot = join(work, "web-client");
  await mkdir(join(projectRoot, "docs"), { recursive: true });
  await mkdir(frontendRoot, { recursive: true });
  await writeFile(join(projectRoot, "README.md"), "# Example backend\n\nMaintenance and task-card service.\n");
  await writeFile(join(projectRoot, "docs", "architecture.md"), [
    "# Architecture",
    "The web client lives in `web-client` beside this backend.",
    "It renders maintenance manuals and task cards.",
    "The test backend base URL is documented in the frontend environment file.",
  ].join("\n"));
  await writeFile(join(frontendRoot, "README.md"), "# Work card web client\n\nReact UI for task cards.\n");
  await writeFile(join(frontendRoot, "package.json"), JSON.stringify({ name: "web-client", description: "Task-card UI" }));
  await writeFile(join(frontendRoot, ".env.test"), [
    "DOC_TRANSLATE_BACKEND=http://backend.test:18000",
    "FRONTEND_BASE_URL=http://frontend.test/app/",
    "SECRET_TOKEN=must-not-reach-the-distiller",
  ].join("\n"));
  t.after(async () => rm(home, { recursive: true, force: true }));
  return { home, projectRoot, frontendRoot };
}

function completedProfile(): string {
  return JSON.stringify({
    name: "sample-service",
    aliases: ["example-backend"],
    summary: "A maintenance document and task-card service with a separate web client.",
    frontend: {
      name: "web-client",
      path: "{{RELATED_ROOT_1}}",
      stack: ["React", "TypeScript"],
      routes: ["/cards"],
    },
    backend: { path: "{{PROJECT_ROOT_1}}", entrypoints: ["main.py"] },
    requirements: ["Render task cards and maintenance documents.", "Expose a test backend for browser verification."],
    modules: ["backend-service: document and task-card APIs", "web-client: maintenance UI"],
    environments: [
      { name: "test-backend", url: "{{URL_1}}", purpose: "Test API" },
      { name: "test-frontend", url: "{{URL_2}}", purpose: "Browser verification" },
    ],
    workflows: ["Inspect the frontend in a browser, compare it with source manuals, then fix the isolated worktree."],
    sources: [{ path: "{{SOURCE_1}}" }, { path: "{{SOURCE_5}}" }],
  });
}

async function seedProjectHistory(home: string, projectRoot: string): Promise<{ runId: string; evidenceId: string }> {
  const journal = createJournalStore(home);
  const taskId = "task-project-work";
  const runId = "run-project-work";
  const evidenceId = "evidence-project-work";
  try {
    await journal.appendBatch!([
      {
        type: "task.created",
        taskId,
        payload: {
          id: taskId,
          triggerId: "trigger-project-work",
          title: "Repair task cards",
          objective: `Repair the task-card UI in ${projectRoot} after comparing it with the maintenance manual.`,
          acceptanceCriteria: ["The card renders the maintenance reference."],
          createdAt: "2026-12-16T00:00:00.000Z",
        },
      },
      {
        type: "run.created",
        taskId,
        runId,
        payload: { id: runId, taskId, status: "created", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z" },
      },
      {
        type: "plan.created",
        taskId,
        runId,
        payload: {
          id: "plan-project-work",
          runId,
          summary: "Repair and observe the task-card app.",
          createdAt: "2026-12-16T00:01:00.000Z",
          steps: [{
            id: "repair",
            title: "Repair task cards",
            instructions: "Open the test frontend, compare with the manual, and edit the isolated source workspace.",
            sourceWorkspace: projectRoot,
            risk: "reversible_write",
            acceptanceCriteria: ["Rendered card matches the reference."],
            scopes: [{ kind: "fs.write", resource: projectRoot }],
          }],
        },
      },
      {
        type: "evidence.recorded",
        taskId,
        runId,
        payload: {
          id: evidenceId,
          runId,
          stepId: "repair",
          kind: "test",
          summary: "Browser comparison and regression check passed.",
          locator: `${projectRoot}/test-result.json`,
          createdAt: "2026-12-16T00:02:00.000Z",
        },
      },
      {
        type: "verification.completed",
        taskId,
        runId,
        payload: {
          runId,
          passed: true,
          summary: "The isolated patch rendered the reference correctly.",
          checkedEvidenceIds: [evidenceId],
          createdAt: "2026-12-16T00:03:00.000Z",
        },
      },
      {
        type: "execution.completed",
        taskId,
        runId,
        payload: { stepId: "repair", summary: "Task-card repair completed." },
      },
      {
        type: "run.status_changed",
        taskId,
        runId,
        payload: { status: "completed" },
      },
    ]);
    await journal.appendBatch!([
      {
        type: "task.created",
        taskId: "task-unrelated",
        payload: {
          id: "task-unrelated",
          triggerId: "trigger-unrelated",
          title: "Summarize unrelated project",
          objective: "Read the unrelated project README and summarize it in three sentences.",
          acceptanceCriteria: ["Return three sentences."],
          createdAt: "2026-12-16T01:00:00.000Z",
        },
      },
      {
        type: "run.created",
        taskId: "task-unrelated",
        runId: "run-unrelated",
        payload: {
          id: "run-unrelated",
          taskId: "task-unrelated",
          status: "created",
          createdAt: "2026-12-16T01:00:00.000Z",
          updatedAt: "2026-12-16T01:00:00.000Z",
        },
      },
      {
        type: "plan.created",
        taskId: "task-unrelated",
        runId: "run-unrelated",
        payload: {
          id: "plan-unrelated",
          runId: "run-unrelated",
          summary: "Summarize the README.",
          createdAt: "2026-12-16T01:01:00.000Z",
          steps: [{
            id: "read",
            title: "Read README",
            instructions: `Use ${projectRoot} only as a comparison example.`,
            sourceWorkspace: "/Users/example/work/unrelated-project",
            risk: "read_only",
            acceptanceCriteria: ["Return three sentences."],
            scopes: [{ kind: "fs.read", resource: "/Users/example/work/unrelated-project" }],
          }],
        },
      },
      {
        type: "evidence.recorded",
        taskId: "task-unrelated",
        runId: "run-unrelated",
        payload: {
          id: "evidence-unrelated",
          runId: "run-unrelated",
          stepId: "read",
          kind: "observation",
          summary: `Compared the README with ${projectRoot}.`,
          locator: "/Users/example/work/unrelated-project/README.md",
          createdAt: "2026-12-16T01:02:00.000Z",
        },
      },
      {
        type: "run.status_changed",
        taskId: "task-unrelated",
        runId: "run-unrelated",
        payload: { status: "completed" },
      },
    ]);
  } finally {
    (journal as { close?: () => void }).close?.();
  }
  return { runId, evidenceId };
}

test("the collector reads project docs, related frontend config and excludes secret values", async (t) => {
  const { projectRoot, frontendRoot } = await sandbox(t);
  const materials = await collectProjectKnowledgeMaterials(projectRoot);
  assert.match(materials.text, /web-client/);
  assert.match(materials.text, /http:\/\/backend\.test:18000/);
  assert.ok(materials.sourcePaths.includes(join(frontendRoot, ".env.test")));
  assert.ok(materials.relatedRoots.includes(frontendRoot));
  assert.ok(materials.webRoots.includes(frontendRoot));
  assert.doesNotMatch(materials.text, /must-not-reach-the-distiller/);
});

test("the collector sends package identity, never the raw package manifest", async (t) => {
  const { projectRoot } = await sandbox(t);
  await writeFile(join(projectRoot, "package.json"), JSON.stringify({
    name: "backend-service",
    description: "Backend service",
    scripts: { test: "node --test", deploy: "node deploy.js --private-flag" },
  }));
  const materials = await collectProjectKnowledgeMaterials(projectRoot);
  assert.ok(materials.sourcePaths.includes(join(projectRoot, "package.json")));
  assert.match(materials.text, /name: backend-service/);
  assert.match(materials.text, /web_client_candidate: no/);
  assert.doesNotMatch(materials.text, /private-flag/);
  assert.doesNotMatch(materials.text, /deploy\.js/);
});

test("the Agent-distilled profile is validated, persisted and journaled", async (t) => {
  const { home, projectRoot, frontendRoot } = await sandbox(t);
  let prompt = "";
  const result = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    focus: "frontend requirements and test environments",
    complete: async (value) => {
      prompt = value;
      return completedProfile();
    },
    now: () => new Date("2026-12-17T00:00:00.000Z"),
  });
  assert.match(prompt, /Observed source placeholders:/);
  assert.match(prompt, /\{\{PROJECT_ROOT_1\}\}/);
  assert.match(prompt, /\{\{SOURCE_1\}\}/);
  assert.match(prompt, /\{\{URL_1\}\}/);
  assert.doesNotMatch(prompt, new RegExp(projectRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(prompt, new RegExp(frontendRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(prompt, /http:\/\/backend\.test:18000/);
  assert.equal(result.profile.frontend?.path, frontendRoot);
  assert.equal(result.profile.environments?.[0]?.url, "http://backend.test:18000");
  assert.equal(result.profile.sources?.length, 2);
  const stored = await loadProjectKnowledge(home);
  assert.equal(stored[0]?.name, "sample-service");
  const journal = createJournalStore(home);
  try {
    const events = await journal.list();
    const updated = events.find((event) => event.type === "project.knowledge.updated");
    assert.ok(updated);
    assert.equal((updated.payload as { name?: string }).name, "sample-service");
  } finally {
    (journal as { close?: () => void }).close?.();
  }
});

test("a correction focus cannot reintroduce private paths or URLs into the model prompt", async (t) => {
  const { home, projectRoot, frontendRoot } = await sandbox(t);
  let prompt = "";
  await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    focus: `Use ${frontendRoot} and http://backend.test:18000 instead of the wrong frontend.`,
    complete: async (value) => {
      prompt = value;
      return completedProfile();
    },
  });
  const focusLine = prompt.split("\n").find((line) => line.startsWith("Focus: "));
  assert.equal(focusLine, "Focus: Use {{RELATED_ROOT_1}} and {{URL_1}} instead of the wrong frontend.");
  assert.doesNotMatch(prompt, new RegExp(frontendRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(prompt, /http:\/\/backend\.test:18000/);
});

test("the dossier learns only from matching terminal Runs and keeps evidence auditable", async (t) => {
  const { home, projectRoot } = await sandbox(t);
  const { runId, evidenceId } = await seedProjectHistory(home, projectRoot);
  let prompt = "";
  const result = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async (value) => {
      prompt = value;
      return JSON.stringify({
        ...JSON.parse(completedProfile()) as Record<string, unknown>,
        experiences: [{ runId: "invented-run", objective: "Invented", outcome: "completed", recordedAt: "2026-12-17T00:00:00.000Z" }],
        learnedFromRunIds: ["invented-run"],
      });
    },
    now: () => new Date("2026-12-17T00:00:00.000Z"),
  });
  assert.match(prompt, /Prior Run evidence:/);
  assert.match(prompt, /Browser comparison and regression check passed/);
  assert.match(prompt, /\{\{RUN_1\}\}/);
  assert.match(prompt, /\{\{EVIDENCE_1\}\}/);
  assert.doesNotMatch(prompt, new RegExp(runId));
  assert.doesNotMatch(prompt, new RegExp(evidenceId));
  assert.deepEqual(result.profile.learnedFromRunIds, [runId]);
  assert.equal(result.profile.experiences?.[0]?.runId, runId);
  assert.equal(result.profile.experiences?.[0]?.verification?.passed, true);
  assert.equal(result.profile.experiences?.[0]?.evidence?.[0]?.id, evidenceId);
  assert.ok(result.profile.sources?.some((source) => source.path === join(home, "journal.sqlite3")));
  assert.deepEqual(result.historyEvidenceIds, [evidenceId]);
});

test("a refresh replaces stale learned Runs that no longer match the project Journal", async (t) => {
  const { home, projectRoot } = await sandbox(t);
  const { runId } = await seedProjectHistory(home, projectRoot);
  await saveProjectKnowledgeProfile(home, {
    version: 1,
    origin: "agent-distilled",
    projectRoot,
    name: "sample-service",
    summary: "Old summary.",
    experiences: [{
      runId: "stale-unrelated-run",
      outcome: "completed",
      objective: "Summarize another project.",
      recordedAt: "2026-12-16T00:00:00.000Z",
    }],
    learnedFromRunIds: ["stale-unrelated-run"],
    updatedAt: "2026-12-16T00:00:00.000Z",
  });
  const result = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async () => completedProfile(),
    now: () => new Date("2026-12-17T00:00:00.000Z"),
  });
  assert.deepEqual(result.profile.learnedFromRunIds, [runId]);
  assert.equal(result.profile.experiences?.some((experience) => experience.runId === "stale-unrelated-run"), false);
});

test("unsupported sources and URLs are dropped while an observed web client repairs the frontend path", async (t) => {
  const { home, projectRoot, frontendRoot } = await sandbox(t);
  const result = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async () => JSON.stringify({
      name: "sample-service",
      summary: "A source-backed summary.",
      frontend: { name: "invented", path: "/definitely/not/a/frontend" },
      requirements: ["A requirement from the materials."],
      environments: [
        { name: "invented", url: "http://evil.example/" },
        { name: "malformed", url: "not-a-url" },
      ],
      sources: [
        { path: "/definitely/not/a/source.md" },
        { path: 42 },
      ],
    }),
  });
  assert.equal(result.profile.frontend?.path, frontendRoot);
  assert.equal(result.profile.environments, undefined);
  assert.equal(result.profile.sources, undefined);
  assert.ok(result.warnings.length >= 2);
  assert.ok(result.warnings.some((warning) => /malformed environment/.test(warning)));
  assert.ok(result.warnings.some((warning) => /malformed source/.test(warning)));
});

test("oversized descriptive text is clipped while invalid identity fields are dropped, both with warnings", async (t) => {
  const { home, projectRoot, frontendRoot } = await sandbox(t);
  const result = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async () => JSON.stringify({
      name: "sample-service",
      summary: `s${"x".repeat(2_500)}`,
      frontend: {
        name: "web-client",
        path: "{{RELATED_ROOT_1}}",
        stack: ["React", `r${"x".repeat(200)}`],
        routes: [`/${"x".repeat(300)}`],
      },
      backend: { path: "{{PROJECT_ROOT_1}}", entrypoints: ["main.py"] },
      requirements: [`q${"x".repeat(900)}`],
      modules: [`m${"x".repeat(500)}`],
      environments: [{
        name: "test-backend",
        url: "{{URL_1}}",
        purpose: `p${"x".repeat(500)}`,
        note: `n${"x".repeat(900)}`,
      }],
      workflows: [`w${"x".repeat(1_200)}`],
      sources: [{ path: "{{SOURCE_1}}", note: `o${"x".repeat(500)}` }],
    }),
  });
  assert.equal(result.profile.summary.length, 2_000);
  assert.equal(result.profile.requirements?.[0]?.length, 600);
  assert.equal(result.profile.modules?.[0]?.length, 300);
  assert.equal(result.profile.workflows?.[0]?.length, 800);
  assert.equal(result.profile.frontend?.path, frontendRoot);
  assert.deepEqual(result.profile.frontend?.stack, ["React"]);
  assert.equal(result.profile.frontend?.routes, undefined);
  assert.equal(result.profile.environments?.[0]?.url, "http://backend.test:18000");
  assert.equal(result.profile.environments?.[0]?.name, "test-backend");
  assert.equal(result.profile.environments?.[0]?.purpose?.length, 300);
  assert.equal(result.profile.environments?.[0]?.note?.length, 500);
  assert.equal(result.profile.sources?.[0]?.note?.length, 300);
  const clipped = result.warnings.find((warning) => warning.startsWith("Oversized descriptive text was clipped"));
  assert.ok(clipped, JSON.stringify(result.warnings));
  assert.match(clipped, /summary/);
  assert.match(clipped, /modules\[1\]/);
  assert.match(clipped, /environments\[2\]/);
  assert.match(clipped, /sources\[1\]/);
  const dropped = result.warnings.find((warning) => warning.startsWith("Invalid or oversized identity fields were dropped"));
  assert.ok(dropped, JSON.stringify(result.warnings));
  assert.match(dropped, /frontend\.stack\[1\]/);
  assert.match(dropped, /frontend\.routes\[1\]/);
});

test("an unusable project name falls back to the observed project directory name", async (t) => {
  const { home, projectRoot } = await sandbox(t);
  const result = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async () => JSON.stringify({
      name: `n${"x".repeat(300)}`,
      summary: "A source-backed summary.",
    }),
  });
  assert.equal(result.profile.name, "backend-service");
  assert.ok(result.warnings.some((warning) => /Unusable identity fields were replaced with observed values: name/.test(warning)));
});

test("optional fields of the wrong type are dropped while required fields still fail validation", async (t) => {
  const { home, projectRoot } = await sandbox(t);
  const optional = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async () => JSON.stringify({
      name: "sample-service",
      summary: "A source-backed summary.",
      aliases: "not-a-list",
      requirements: { text: "not-a-list" },
      modules: 42,
      workflows: null,
      environments: "not-a-list",
      sources: [42],
      frontend: "not-an-object",
      backend: [],
    }),
  });
  assert.equal(optional.profile.name, "sample-service");
  assert.equal(optional.profile.aliases, undefined);
  assert.equal(optional.profile.requirements, undefined);
  assert.equal(optional.profile.modules, undefined);
  assert.equal(optional.profile.workflows, undefined);
  assert.equal(optional.profile.environments, undefined);
  assert.equal(optional.profile.sources, undefined);
  assert.equal(optional.profile.frontend, undefined);
  assert.equal(optional.profile.backend, undefined);
  const dropped = optional.warnings.find((warning) => warning.startsWith("Invalid or oversized identity fields were dropped"));
  assert.ok(dropped, JSON.stringify(optional.warnings));
  assert.match(dropped, /aliases \(wrong type\)/);
  assert.match(dropped, /requirements \(wrong type\)/);
  assert.match(dropped, /environments \(wrong type\)/);
  assert.match(dropped, /frontend \(wrong type\)/);

  const replaced = await refreshProjectKnowledge({
    dataDirectory: home,
    projectRoot,
    complete: async () => JSON.stringify({ name: 42, summary: "A source-backed summary." }),
  });
  assert.equal(replaced.profile.name, "backend-service");
  assert.ok(replaced.warnings.some((warning) => /Unusable identity fields were replaced with observed values: name/.test(warning)));

  await assert.rejects(
    refreshProjectKnowledge({
      dataDirectory: home,
      projectRoot,
      complete: async () => JSON.stringify({ name: "sample-service", summary: 42 }),
    }),
    /profile.summary must be a string/,
  );
});

test("the refresh_project_knowledge tool exposes the same self-distillation path", async (t) => {
  const { home, projectRoot, frontendRoot } = await sandbox(t);
  const tool = refreshProjectKnowledgeTool({
    dataDirectory: home,
    complete: async () => completedProfile(),
  });
  const response = await tool.execute("refresh", { projectRoot, focus: "frontend and test URLs" });
  const text = response.content.map((part) => part.text ?? "").join("\n");
  const parsed = JSON.parse(text) as { accepted: boolean; projectKnowledge?: { name: string; frontend?: { path?: string } } };
  assert.equal(parsed.accepted, true);
  assert.equal(parsed.projectKnowledge?.name, "sample-service");
  assert.equal(parsed.projectKnowledge?.frontend?.path, frontendRoot);
});

test("a refused refresh is a tool error, not an ordinary result", async (t) => {
  const { home } = await sandbox(t);
  const tool = refreshProjectKnowledgeTool({
    dataDirectory: home,
    complete: async () => {
      throw new Error("the endpoint answered 499");
    },
  });
  const refused = await tool.execute("refresh", { projectRoot: "relative/project" });
  assert.deepEqual(refused.details, { isError: true });
  assert.match(refused.content[0]?.text ?? "", /projectRoot must be an absolute path/);

  const failed = await tool.execute("refresh", { projectRoot: join(home, "work", "backend-service") });
  assert.deepEqual(failed.details, { isError: true });
  assert.match(failed.content[0]?.text ?? "", /the endpoint answered 499/);
});
