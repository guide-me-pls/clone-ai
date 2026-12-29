import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function readPid(file: string): number | undefined {
  if (!existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

async function waitFor(check: () => boolean, timeoutMs: number, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return check();
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("killing the run_tests owner kills its detached node --test process group", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups only");
    return;
  }
  const workspace = mkdtempSync(join(tmpdir(), "run-node-tests-owner-"));
  const ownerDir = mkdtempSync(join(tmpdir(), "run-tests-owner-"));
  const leaderPidFile = join(workspace, "hang.pid");
  const grandchildPidFile = join(workspace, "child.pid");
  let owner: ChildProcess | undefined;
  let leaderPid: number | undefined;
  let grandchildPid: number | undefined;
  const killPid = (pid: number | undefined): void => {
    if (pid === undefined || pid <= 0) return;
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone; 已退出。 */ }
  };
  t.after(() => {
    killPid(owner?.pid);
    if (leaderPid !== undefined) {
      try { process.kill(-leaderPid, "SIGKILL"); } catch { /* group already gone; 进程组已退出。 */ }
    }
    killPid(leaderPid);
    killPid(grandchildPid);
    rmSync(workspace, { recursive: true, force: true });
    rmSync(ownerDir, { recursive: true, force: true });
  });
  writeFileSync(join(workspace, "package.json"), "{\"name\":\"fixture\",\"private\":true}\n");
  writeFileSync(
    join(workspace, "hang-proof.test.mjs"),
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import test from 'node:test';",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync(new URL('child.pid', import.meta.url), String(child.pid));",
      "writeFileSync(new URL('hang.pid', import.meta.url), String(process.pid));",
      "test('hang', () => new Promise(() => {}));",
      "",
    ].join("\n"),
  );
  const factoryUrl = new URL("../../src/workers/native-worker-factory.ts", import.meta.url).href;
  const ownerScript = join(ownerDir, "owner.mjs");
  writeFileSync(
    ownerScript,
    [
      `import { fileTools } from ${JSON.stringify(factoryUrl)};`,
      "const workspace = process.argv[2];",
      "const tool = fileTools().find((entry) => entry.name === 'run_tests');",
      "if (!tool) throw new Error('run_tests tool missing');",
      "await tool.run({ name: 'run_tests', input: { paths: ['hang-proof.test.mjs'], timeoutMs: 60000 } }, { workspace });",
      "",
    ].join("\n"),
  );
  let ownerOutput = "";
  owner = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", ownerScript, workspace], {
    cwd: ownerDir,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  owner.stdout?.on("data", (chunk: Buffer) => { ownerOutput += chunk.toString("utf8"); });
  owner.stderr?.on("data", (chunk: Buffer) => { ownerOutput += chunk.toString("utf8"); });
  const started = await waitFor(() => readPid(leaderPidFile) !== undefined && readPid(grandchildPidFile) !== undefined, 20000);
  leaderPid = readPid(leaderPidFile);
  grandchildPid = readPid(grandchildPidFile);
  assert.ok(started && leaderPid !== undefined && grandchildPid !== undefined,
    `run_tests never started the hanging node fixture: ${ownerOutput}`);
  assert.ok(isAlive(leaderPid), "fixture leader exited before the owner was killed");
  // SIGKILL the owner: its timeout timer and abort listener can never run.
  // 强杀拥有者：它的超时定时器与 abort 监听永远不会执行。
  assert.ok(owner.pid !== undefined);
  process.kill(owner.pid, "SIGKILL");
  const dead = await waitFor(() => !isAlive(leaderPid!) && !isAlive(grandchildPid!), 8000);
  assert.ok(dead, `detached node --test group survived the owner's SIGKILL (leader ${leaderPid}, grandchild ${grandchildPid})`);
});
