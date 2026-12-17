import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  loadProjectKnowledge,
  normalizeProjectKnowledgeProfile,
  PROJECT_KNOWLEDGE_FILE,
  projectKnowledgeForRoot,
  saveProjectKnowledgeProfile,
  type ProjectKnowledgeProfile,
} from "../src/main-agent/project-knowledge.ts";
import { findProjectTool } from "../src/main-agent/tools/project-tools.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => rm(base, { recursive: true, force: true }));
  return base;
}

function profile(projectRoot: string): ProjectKnowledgeProfile {
  return {
    version: 1,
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

test("find_project attaches stored project knowledge to the matching project", async (t) => {
  const home = await tempDir(t, "clone-knowledge-discover-");
  const projectRoot = join(home, "work", "example_service");
  await mkdir(join(projectRoot, ".git"), { recursive: true });
  await saveProjectKnowledgeProfile(home, profile(projectRoot));
  const tool = findProjectTool({
    dataDirectory: home,
    home,
    spotlight: async () => undefined,
  });
  const result = await tool.execute("find-doc-translate", { project: "example_service" });
  const text = result.content.map((part) => part.type === "text" ? part.text ?? "" : "").join("\n");
  const output = JSON.parse(text) as {
    matches: Array<{ projectRoot: string; projectKnowledge?: { name: string; frontend?: { name?: string }; environments?: Array<{ url: string }> } }>;
  };
  const match = output.matches.find((entry) => entry.projectRoot === projectRoot);
  assert.ok(match, "the temporary example_service project must be discovered");
  assert.equal(match.projectKnowledge?.name, "example_service");
  assert.equal(match.projectKnowledge?.frontend?.name, "web-client");
  assert.equal(match.projectKnowledge?.environments?.[0]?.url, "http://test.example/app");
});
