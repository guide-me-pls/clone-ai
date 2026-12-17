import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  loadProjectKnowledge,
  normalizeProjectKnowledgeProfile,
  PROJECT_KNOWLEDGE_FILE,
  PROJECT_KNOWLEDGE_SECTIONS,
  projectKnowledgeForRoot,
  projectKnowledgeIndex,
  projectKnowledgeSectionView,
  saveProjectKnowledgeProfile,
  type ProjectKnowledgeProfile,
} from "../src/main-agent/project-knowledge.ts";
import { readProjectKnowledgeTool } from "../src/main-agent/tools/project-knowledge-tool.ts";
import { describeProjectMatches } from "../src/main-agent/project-discovery.ts";
import { findProjectTool } from "../src/main-agent/tools/project-tools.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => rm(base, { recursive: true, force: true }));
  return base;
}

function profile(projectRoot: string): ProjectKnowledgeProfile {
  return {
    version: 1,
    origin: "agent-distilled",
    projectRoot,
    name: "example_service",
    aliases: ["doc-translate"],
    summary: "示例服务后端项目。",
    frontend: {
      name: "web-client",
      stack: ["React 18", "Vite", "TypeScript"],
      routes: ["/cards", "/editor"],
    },
    backend: { path: projectRoot },
    requirements: ["模块解析与双语阅读"],
    environments: [
      { name: "test", url: "http://test.example/app/", purpose: "测试环境前端入口" },
    ],
    workflows: ["先在工作树修复，再用测试环境截图对比源内容。"],
    sources: [{ path: join(projectRoot, "docs/architecture.md") }],
    updatedAt: "2026-12-17T00:00:00.000Z",
  };
}

test("a saved project profile round-trips and matches the canonical project root", async (t) => {
  const home = await tempDir(t, "clone-knowledge-");
  const projectRoot = join(home, "work", "example_service");
  await mkdir(projectRoot, { recursive: true });
  await saveProjectKnowledgeProfile(home, profile(projectRoot));
  const loaded = await loadProjectKnowledge(home);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.name, "example_service");
  assert.equal(projectKnowledgeForRoot(loaded, projectRoot)?.frontend?.name, "web-client");
  assert.equal(loaded[0]?.environments?.[0]?.url, "http://test.example/app");
});

test("profile validation rejects relative roots and credential-bearing or query URLs", async (t) => {
  const home = await tempDir(t, "clone-knowledge-invalid-");
  const root = join(home, "repo");
  const base = profile(root);
  assert.throws(() => normalizeProjectKnowledgeProfile({ ...base, projectRoot: "relative/repo" }), /absolute path/);
  assert.throws(() => normalizeProjectKnowledgeProfile({
    ...base,
    environments: [{ name: "bad", url: "http://user:pass@example.com/test" }],
  }), /credentials/);
  assert.throws(() => normalizeProjectKnowledgeProfile({
    ...base,
    environments: [{ name: "bad", url: "http://example.com/test?token=abc" }],
  }), /query or fragment/);
  assert.throws(() => normalizeProjectKnowledgeProfile({
    ...base,
    environments: [{ name: "bad", url: "file:///tmp/manual" }],
  }), /http\(s\) URL/);
});

test("a malformed knowledge file is ignored instead of breaking project discovery", async (t) => {
  const home = await tempDir(t, "clone-knowledge-corrupt-");
  await writeFile(join(home, PROJECT_KNOWLEDGE_FILE), "{broken");
  assert.deepEqual(await loadProjectKnowledge(home), []);
});

test("a hand-authored legacy dossier without Agent provenance is ignored", async (t) => {
  const home = await tempDir(t, "clone-knowledge-legacy-");
  const projectRoot = join(home, "repo");
  const { origin: _origin, ...legacy } = profile(projectRoot);
  await writeFile(join(home, PROJECT_KNOWLEDGE_FILE), JSON.stringify({ version: 1, projects: [legacy] }));
  assert.deepEqual(await loadProjectKnowledge(home), []);
});

test("find_project reports missing, stale and current knowledge and attaches only the compact index", async (t) => {
  const home = await tempDir(t, "clone-knowledge-discover-");
  const projectRoot = join(home, "work", "example_service");
  await mkdir(join(projectRoot, ".git"), { recursive: true });
  const tool = findProjectTool({
    dataDirectory: home,
    home,
    spotlight: async () => undefined,
  });
  const matchOf = async (): Promise<{
    knowledgeStatus: string;
    projectKnowledge?: {
      name: string;
      frontend?: { name?: string };
      sections: Array<{ name: string; count: number }>;
      environments?: Array<{ url: string }>;
    };
  }> => {
    const result = await tool.execute("find-doc-translate", { project: "example_service" });
    const text = result.content.map((part) => part.type === "text" ? part.text ?? "" : "").join("\n");
    const output = JSON.parse(text) as { matches: Array<ReturnType<typeof matchOf> extends Promise<infer Match> ? Match & { projectRoot: string } : never> };
    const match = output.matches.find((entry) => entry.projectRoot === projectRoot);
    assert.ok(match, "the temporary example_service project must be discovered");
    return match;
  };

  const missing = await matchOf();
  assert.equal(missing.knowledgeStatus, "missing");
  assert.equal(missing.projectKnowledge, undefined);

  await saveProjectKnowledgeProfile(home, {
    ...profile(projectRoot),
    updatedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1_000).toISOString(),
  });
  const stale = await matchOf();
  assert.equal(stale.knowledgeStatus, "stale");

  await saveProjectKnowledgeProfile(home, {
    ...profile(projectRoot),
    updatedAt: new Date().toISOString(),
  });
  const current = await matchOf();
  assert.equal(current.knowledgeStatus, "current");
  assert.equal(current.projectKnowledge?.name, "example_service");
  assert.equal(current.projectKnowledge?.frontend?.name, "web-client");
  assert.deepEqual(current.projectKnowledge?.sections, [
    { name: "requirements", count: 1 },
    { name: "environments", count: 1 },
    { name: "workflows", count: 1 },
    { name: "sources", count: 1 },
  ]);
  assert.equal(current.projectKnowledge?.environments, undefined, "the index must not carry section facts");
});

test("the dossier index is compact and every section stays inside the tool result budget", () => {
  const stored = {
    ...profile("/Users/example/work/example_service"),
    requirements: Array.from({ length: 20 }, (_, index) => `requirement ${index} ${"x".repeat(600)}`),
    modules: Array.from({ length: 12 }, (_, index) => `module ${index} ${"x".repeat(500)}`),
    environments: Array.from({ length: 40 }, (_, index) => ({
      name: `environment ${index}`,
      url: `http://environment-${index}.example/app`,
      purpose: "x".repeat(300),
      note: "y".repeat(500),
    })),
    workflows: Array.from({ length: 10 }, (_, index) => `workflow ${index} ${"x".repeat(700)}`),
    sources: Array.from({ length: 30 }, (_, index) => ({
      path: `/Users/example/work/example_service/docs/source-${index}.md`,
      note: "z".repeat(300),
    })),
    experiences: Array.from({ length: 12 }, (_, index) => ({
      runId: `run-${index}`,
      outcome: "completed" as const,
      objective: `objective ${index} ${"x".repeat(900)}`,
      acceptanceCriteria: Array.from({ length: 20 }, (__, criterionIndex) => `criterion ${criterionIndex} ${"x".repeat(300)}`),
      evidence: Array.from({ length: 8 }, (__, evidenceIndex) => ({
        id: `evidence-${index}-${evidenceIndex}`,
        kind: "test" as const,
        summary: "evidence body should stay out of the tool view",
      })),
      recordedAt: "2026-12-17T00:00:00.000Z",
    })),
    learnedFromRunIds: Array.from({ length: 12 }, (_, index) => `run-${index}`),
  };
  const index = projectKnowledgeIndex(stored);
  assert.ok(JSON.stringify(index).length < 3_000, `index was ${JSON.stringify(index).length} characters`);
  assert.equal(index.frontend?.path, undefined);
  assert.equal(index.learnedFromRunIds.length, 8);
  assert.equal(index.sections.find((section) => section.name === "environments")?.count, 40);
  assert.doesNotMatch(JSON.stringify(index), /evidence body should stay out/);

  for (const section of PROJECT_KNOWLEDGE_SECTIONS) {
    const first = projectKnowledgeSectionView(stored, section);
    assert.ok(JSON.stringify(first).length < 8_000, `${section} was ${JSON.stringify(first).length} characters`);
    assert.equal(first.total, section === "requirements" ? 20 : section === "modules" ? 12 : section === "environments" ? 40 : section === "workflows" ? 10 : section === "sources" ? 30 : 12);
    assert.equal(first.offset, 0);
    assert.equal(first.omitted, first.total - first.items.length);
    assert.equal(first.nextOffset === undefined, first.omitted === 0, `${section} nextOffset must match omitted items`);
  }
  const environments = projectKnowledgeSectionView(stored, "environments");
  assert.ok(environments.nextOffset !== undefined);
  const next = projectKnowledgeSectionView(stored, "environments", environments.nextOffset);
  assert.equal(next.offset, environments.nextOffset);
  assert.ok(next.items.length > 0);
  assert.doesNotMatch(JSON.stringify(projectKnowledgeSectionView(stored, "experiences")), /evidence body should stay out/);
});

test("only the highest-scoring match with a dossier carries its index", () => {
  const indexedRoot = "/Users/example/work/indexed_service";
  const otherRoot = "/Users/example/work/other_service";
  const text = describeProjectMatches([
    { projectRoot: otherRoot, name: "other_service", isGit: true, source: "common-root", score: 70 },
    { projectRoot: indexedRoot, name: "indexed_service", isGit: true, source: "learned", score: 100 },
  ], [{ ...profile(indexedRoot), updatedAt: new Date().toISOString() }]);
  const output = JSON.parse(text) as {
    matches: Array<{ projectRoot: string; projectKnowledge?: { name: string } }>;
  };
  assert.equal(output.matches.find((match) => match.projectRoot === indexedRoot)?.projectKnowledge?.name, "example_service");
  assert.equal(output.matches.find((match) => match.projectRoot === otherRoot)?.projectKnowledge, undefined);
  assert.ok(text.length < 4_000, `discovery result was ${text.length} characters`);
});

test("the highest-scoring dossier wins the index even when it is not listed first", () => {
  const indexedRoot = "/Users/example/work/indexed_service";
  const otherRoot = "/Users/example/work/other_service";
  const text = describeProjectMatches([
    { projectRoot: indexedRoot, name: "indexed_service", isGit: true, source: "learned", score: 100 },
    { projectRoot: otherRoot, name: "other_service", isGit: true, source: "common-root", score: 70 },
  ], [{ ...profile(indexedRoot), updatedAt: new Date().toISOString() }]);
  const output = JSON.parse(text) as {
    matches: Array<{ projectRoot: string; projectKnowledge?: { name: string } }>;
  };
  assert.equal(output.matches[0]?.projectRoot, indexedRoot);
  assert.equal(output.matches[0]?.projectKnowledge?.name, "example_service");
  assert.equal(output.matches[1]?.projectKnowledge, undefined);
});

test("read_project_knowledge returns one bounded section and refuses unknown profiles", async (t) => {
  const home = await tempDir(t, "clone-knowledge-section-");
  const projectRoot = join(home, "work", "example_service");
  await mkdir(projectRoot, { recursive: true });
  await saveProjectKnowledgeProfile(home, profile(projectRoot));
  const tool = readProjectKnowledgeTool({ dataDirectory: home });

  const read = await tool.execute("read", { projectRoot, section: "environments" });
  const parsed = JSON.parse(read.content[0]?.text ?? "{}") as {
    section?: string;
    items?: Array<{ url?: string }>;
    omitted?: number;
  };
  assert.deepEqual(read.details, {});
  assert.equal(parsed.section, "environments");
  assert.equal(parsed.items?.[0]?.url, "http://test.example/app");
  assert.equal(parsed.omitted, 0);

  const missing = await tool.execute("read", { projectRoot: join(home, "work", "other"), section: "environments" });
  assert.deepEqual(missing.details, { isError: true });
  assert.match(missing.content[0]?.text ?? "", /No Agent-distilled project knowledge/);

  const invalid = await tool.execute("read", { projectRoot, section: "secrets" });
  assert.deepEqual(invalid.details, { isError: true });
  assert.match(invalid.content[0]?.text ?? "", /section must be one of/);

  const badOffset = await tool.execute("read", { projectRoot, section: "environments", offset: -1 });
  assert.deepEqual(badOffset.details, { isError: true });
  assert.match(badOffset.content[0]?.text ?? "", /offset must be a non-negative integer/);
});
