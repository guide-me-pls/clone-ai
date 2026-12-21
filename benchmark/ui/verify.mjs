#!/usr/bin/env node
// Qualify the UI suite without a model: every reference must pass its checks
// and every starter fixture must fail them.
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

let ready = 0;
for (const task of tasks) {
  const fixtureWorkspace = await mkdtemp(join(tmpdir(), `ui-verify-fixture-${task.id}-`));
  const referenceWorkspace = await mkdtemp(join(tmpdir(), `ui-verify-reference-${task.id}-`));
  try {
    await cp(join(here, task.fixture), fixtureWorkspace, { recursive: true });
    await cp(join(here, task.reference), referenceWorkspace, { recursive: true });
    let fixtureFailed = false;
    try {
      await run(process.execPath, [join(here, "check.mjs"), "--workspace", fixtureWorkspace, "--checks", join(here, task.checks)], { cwd: fixtureWorkspace, maxBuffer: 8 * 1024 * 1024 });
    } catch {
      fixtureFailed = true;
    }
    let referencePassed = true;
    for (const spec of [{ file: task.checks }, ...(task.checksMobile ? [{ file: task.checksMobile, width: "375", height: "800" }] : [])]) {
      try {
        await run(process.execPath, [
          join(here, "check.mjs"), "--workspace", referenceWorkspace, "--checks", join(here, spec.file),
          ...(spec.width ? ["--width", spec.width, "--height", spec.height] : []),
        ], { cwd: referenceWorkspace, maxBuffer: 8 * 1024 * 1024 });
      } catch (error) {
        referencePassed = false;
        console.error(`  ${task.id} ${spec.file}: ${String(error.stdout ?? error.message).trim()}`);
      }
    }
    const ok = fixtureFailed && referencePassed;
    if (ok) ready += 1;
    console.log(`${ok ? "READY" : "INVALID"} ${task.id} (fixture ${fixtureFailed ? "fails" : "UNEXPECTEDLY PASSES"}, reference ${referencePassed ? "passes" : "FAILS"})`);
  } finally {
    await Promise.all([
      rm(fixtureWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
      rm(referenceWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }),
    ]);
  }
}
console.log(`Qualified: ${ready}/${tasks.length}`);
process.exit(ready === tasks.length ? 0 : 1);
