/**
 * Local CPU benchmark for the read-only discovery tools (`search_text`,
 * `find_files`) in the agent-tools MCP server.
 *
 * It builds a synthetic tree (many nested directories, small text files) in a
 * temporary directory and times `runTool` against it, so the protected-root
 * guard and the directory walk can be compared before and after a change
 * without any provider calls.
 *
 * Usage: node benchmark/agent-tools-walk.mjs [--dirs 1200] [--out path]
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runTool } from "../src/mcp/agent-tools-server.ts";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

const dirCount = Math.max(50, Number(flag("--dirs", "1200")));
const outPath = flag("--out", undefined);

const root = await realpath(await mkdtemp(join(tmpdir(), "agent-tools-walk-bench-")));
const home = await realpath(await mkdtemp(join(tmpdir(), "agent-tools-walk-home-")));

try {
  // Build a wide, deep tree: /d0..d11/x0..x9/y0..y9, one file per leaf dir.
  const width = 12;
  const perTop = Math.ceil(dirCount / width);
  const second = Math.ceil(Math.sqrt(perTop));
  const files = [];
  let created = 0;
  for (let i = 0; i < width && created < dirCount; i += 1) {
    for (let j = 0; j < second && created < dirCount; j += 1) {
      for (let k = 0; k < second && created < dirCount; k += 1) {
        const dir = join(root, `d${i}`, `x${j}`, `y${k}`);
        await mkdir(dir, { recursive: true });
        const file = join(dir, `note-${i}-${j}-${k}.txt`);
        await writeFile(file, `line one\nneedle ${i}-${j}-${k}\nline three\n`);
        files.push(file);
        created += 1;
      }
    }
  }

  const timings = {};
  const time = async (label, fn) => {
    const started = performance.now();
    const result = await fn();
    timings[label] = Math.round(performance.now() - started);
    return result;
  };

  const found = await time("find_files_ms", () =>
    runTool("find_files", { pattern: "**/note-0-0-*.txt", path: root, maxResults: 100 }, { cwd: root, home }),
  );
  const searched = await time("search_text_ms", () =>
    runTool("search_text", { query: "needle 0-0-", path: root, maxResults: 20 }, { cwd: root, home }),
  );
  const missed = await time("search_text_miss_ms", () =>
    runTool("search_text", { query: "definitely-absent-token", path: root, maxResults: 20 }, { cwd: root, home }),
  );

  const summary = {
    schemaVersion: 1,
    dirs: created,
    files: files.length,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    ...timings,
    find_files_hits: found.text.split("\n").filter((line) => line.startsWith("d0/")).length,
    search_text_hits: searched.text.split("\n").filter((line) => line.includes("needle 0-0-")).length,
    miss_reported: missed.text === "No matches.",
  };
  const text = JSON.stringify(summary);
  console.log(text);
  if (outPath !== undefined) {
    const { writeFile: write } = await import("node:fs/promises");
    await write(outPath, `${text}\n`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
}
