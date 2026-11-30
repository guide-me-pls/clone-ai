import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";

import { repositoryRoot } from "./helpers/benchmark-endpoint.ts";

/**
 * Every source file must be reached by something: an import from another file,
 * or run directly by a script. A file nothing imports is checked by
 * no test, however green the suite is — `src/workers/worker-env.ts` sat
 * unimported and untested for 24 days after its last caller was removed.
 * 每个源文件都必须被某个东西引用：另一个文件的 import，或被某个脚本直接运行。
 * 没人导入的文件不会被任何测试检查到，套件再绿也一样——`src/workers/worker-env.ts` 在最后一个
 * 调用方被删除后，无人导入、无人测试地放了 24 天。
 */

const SOURCE_DIRECTORIES = ["src", "scripts", "benchmark", "test", "apps"];
const CODE_FILE = /\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx)$/;
const SOURCE_FILE = /\.ts$/;

async function codeFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      // Dependencies and build output are not this repository's code.
      // 依赖与构建产物不是本仓库的代码。
      if (["node_modules", "dist", "build", ".git"].includes(entry.name)) continue;
      found.push(...await codeFiles(path));
      continue;
    }
    if (CODE_FILE.test(entry.name)) found.push(path);
  }
  return found;
}

/** Relative specifiers in an import, a re-export or a dynamic `import()`. import、再导出或动态 `import()` 里的相对说明符。 */
const SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"'?]*)["']/g;

/** Resolve a relative specifier the way Node's type stripping does. 按 Node 类型剥离的方式解析相对说明符。 */
function resolveSpecifier(importer: string, specifier: string): string {
  const base = resolve(dirname(importer), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.js`, join(base, "index.ts")]) {
    if (SOURCE_FILE.test(candidate)) return candidate;
  }
  return `${base}.ts`;
}

/**
 * Source files that are run directly instead of imported, each with the thing
 * that runs it. A name may be added only with its runner.
 * 被直接运行而不经 import 的源文件，各自带上运行它的东西。只有在写明运行方时才能新增。
 */
const RUN_DIRECTLY: ReadonlyArray<{ path: string; runner: string }> = [
  // Run by `npm run mobile:whatsapp`. 由 `npm run mobile:whatsapp` 运行。
  { path: "src/mobile/whatsapp-main.ts", runner: "package.json script mobile:whatsapp" },
  // Bundled by `scripts/build-sidecar.mjs` and launched by the macOS app and `scripts/install-daemon.mjs`.
  // 由 `scripts/build-sidecar.mjs` 打包，由 macOS App 与 `scripts/install-daemon.mjs` 启动。
  { path: "src/desktop-sidecar.ts", runner: "scripts/build-sidecar.mjs, scripts/install-daemon.mjs, apps/desktop/macos/main.swift" },
];

test("every file under src/ is imported by something or run directly", async () => {
  const root = resolve(repositoryRoot);
  const code = (await Promise.all(SOURCE_DIRECTORIES.map((directory) => codeFiles(join(root, directory))))).flat();
  const sources = code.filter((path) => relative(root, path).startsWith("src/") && SOURCE_FILE.test(path));
  const reached = new Set<string>();
  for (const file of code) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(SPECIFIER)) {
      reached.add(resolveSpecifier(file, match[1]!));
    }
  }
  // Each declared entry is checked against the file that is supposed to run it, so a stale line fails here.
  // 每个声明的入口都对照应当运行它的文件检查，因此过期的行会在这里失败。
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
  assert.match(String(manifest.scripts?.["mobile:whatsapp"] ?? ""), /src\/mobile\/whatsapp-main\.ts$/);
  assert.match(await readFile(join(root, "scripts/build-sidecar.mjs"), "utf8"), /"src", "desktop-sidecar\.ts"/);
  assert.match(await readFile(join(root, "scripts/install-daemon.mjs"), "utf8"), /"src", "desktop-sidecar\.ts"/);
  for (const entry of RUN_DIRECTLY) reached.add(join(root, entry.path));

  const orphans = sources.filter((path) => !reached.has(path)).map((path) => relative(root, path)).sort();
  assert.deepEqual(orphans, [], `nothing imports these files, so no test can reach them: ${orphans.join(", ")}`);
  // The scan must see the sources it rules on; an empty list would pass for the wrong reason.
  // 扫描必须看得到它所裁定的源文件；空列表会因为错误的原因而通过。
  assert.ok(sources.length > 100, `only ${sources.length} source files were found`);
});
