import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { restrictProcessWorkspace } from "../src/authority/scope.ts";
import { findFilesTool, searchTextTool } from "../src/main-agent/tools/search-files.ts";

/**
 * The text of a plain tool result. 普通工具结果的文本。
 */
function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

// A trusted launcher pins the process to one workspace. The discovery tools
// used to delegate straight to agent-tools, which only knows home-relative
// protected roots, so a search rooted above the boundary listed files outside.
// 可信启动器把进程固定在一个工作区。发现类工具此前直接交给 agent-tools，而它只认识
// 家目录相对的受保护根，因此以边界之上的路径为根的搜索会列出边界之外的文件。
test("search_text and find_files refuse paths outside the process workspace boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "clone-search-boundary-"));
  const work = join(root, "work");
  const outside = join(root, "outside");
  await mkdir(work, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(work, "inside.ts"), "export const inside = 'needle-inside';\n");
  await writeFile(join(outside, "secret.txt"), "needle-outside\n");
  restrictProcessWorkspace(work);

  const find = findFilesTool({ workspacePath: work });
  const search = searchTextTool({ workspacePath: work });

  const insideFind = await find.execute("c1", { pattern: "*", path: work });
  assert.match(textOf(insideFind), /inside\.ts/, "a path inside the boundary is still searchable");

  const outsideFind = await find.execute("c2", { pattern: "*", path: root });
  assert.match(textOf(outsideFind), /outside the workspace boundary/);
  assert.doesNotMatch(textOf(outsideFind), /secret\.txt/, "files outside the boundary must not be listed");

  const outsideSearch = await search.execute("c3", { query: "needle-outside", path: root });
  assert.match(textOf(outsideSearch), /outside the workspace boundary/);
  assert.doesNotMatch(textOf(outsideSearch), /needle-outside/, "content outside the boundary must not be returned");
});
