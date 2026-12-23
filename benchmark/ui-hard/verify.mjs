#!/usr/bin/env node
// Model-free qualification: every starter fixture must fail its checks and
// every reference solution must pass all of its check viewports.
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : fallback; };
const manifest = JSON.parse(await readFile(resolve(flag("manifest", join(here, "manifest.json"))), "utf8"));
const only = flag("task");
const tasks = manifest.tasks.filter((task) => only === undefined || task.id === only);
if (tasks.length === 0) { console.error("no task selected"); process.exit(2); }
const run = promisify(execFile);
const concurrency = Math.max(1, Number(flag("concurrency", "4")));

async function qualify(task) {
  const fixtureWorkspace = await mkdtemp(join(tmpdir(), `ui-hard-fixture-${task.id}-`));
  const referenceWorkspace = await mkdtemp(join(tmpdir(), `ui-hard-reference-${task.id}-`));
  try {
    await cp(join(here, task.fixture), fixtureWorkspace, { recursive: true });
    await cp(join(here, task.reference), referenceWorkspace, { recursive: true });
    const specs = [
      { file: task.checks },
      ...(task.checksTablet ? [{ file: task.checksTablet, width: "800", height: "900" }] : []),
      ...(task.checksMobile ? [{ file: task.checksMobile, width: "375", height: "800" }] : []),
    ];
    let fixtureFailed = false;
    for (const spec of specs) {
      try {
        await run(process.execPath, [join(here, "check.mjs"), "--workspace", fixtureWorkspace, "--checks", join(here, spec.file), ...(spec.width ? ["--width", spec.width, "--height", spec.height] : [])], { cwd: fixtureWorkspace, maxBuffer: 8 * 1024 * 1024 });
      } catch {
        fixtureFailed = true;
      }
    }
    let referencePassed = true;
    for (const spec of specs) {
      try {
        await run(process.execPath, [join(here, "check.mjs"), "--workspace", referenceWorkspace, "--checks", join(here, spec.file), ...(spec.width ? ["--width", spec.width, "--height", spec.height] : [])], { cwd: referenceWorkspace, maxBuffer: 8 * 1024 * 1024 });
      } catch (error) {
        referencePassed = false;
        console.error(`  ${task.id} ${spec.file}: ${String(error.stdout ?? error.message).trim()}`);
      }
    }
    const ok = fixtureFailed && referencePassed;
    console.log(`${ok ? "READY" : "INVALID"} ${task.id} (fixture ${fixtureFailed ? "fails" : "UNEXPECTEDLY PASSES"}, reference ${referencePassed ? "passes" : "FAILS"})`);
    return ok;
  } finally {
    await Promise.all([
      rm(fixtureWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
      rm(referenceWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
    ]);
  }
}

let ready = 0;
let next = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
  while (next < tasks.length) {
    const task = tasks[next++];
    if (await qualify(task)) ready += 1;
  }
}));
console.log(`Qualified: ${ready}/${tasks.length}`);
process.exit(ready === tasks.length ? 0 : 1);
