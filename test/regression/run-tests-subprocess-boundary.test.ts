import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileTools } from "../../src/workers/native-worker-factory.ts";

const pythonCandidates = [
  "python3",
  "python",
  "/usr/bin/python3",
  "/usr/local/bin/python3",
  "/opt/homebrew/bin/python3",
  "/opt/homebrew/bin/python3.13",
  "/opt/homebrew/bin/python3.12",
  "/opt/homebrew/bin/python3.11",
  "/usr/bin/python3.11",
  "/usr/bin/python3.12",
];

function pytestPython(): string | undefined {
  for (const candidate of pythonCandidates) {
    const probe = spawnSync(candidate, ["-c", "import pytest, sys; print(sys.executable)"], { encoding: "utf8" });
    if (probe.status === 0) {
      const resolved = probe.stdout.trim();
      if (resolved.length > 0) return resolved;
    }
  }
  return undefined;
}

function pythonWorkspace(): { workspace: string; python: string } {
  const python = pytestPython();
  assert.ok(python !== undefined, "no python interpreter with pytest available for the fixture");
  const workspace = mkdtempSync(join(tmpdir(), "run-tests-group-"));
  mkdirSync(join(workspace, ".venv", "bin"), { recursive: true });
  symlinkSync(python, join(workspace, ".venv", "bin", "python"));
  writeFileSync(join(workspace, "pytest.ini"), "[pytest]\n");
  return { workspace, python };
}

test("pytest timeout kills the grandchild processes of the test run", async (t) => {
  const { workspace } = pythonWorkspace();
  t.after(() => {
    const recorded = join(workspace, "child.pid");
    if (existsSync(recorded)) {
      const pid = Number(readFileSync(recorded, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) spawnSync("kill", ["-9", String(pid)]);
    }
    rmSync(workspace, { recursive: true, force: true });
  });
  writeFileSync(
    join(workspace, "test_group.py"),
    [
      "import subprocess",
      "import sys",
      "import time",
      "",
      "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])",
      "with open('child.pid', 'w') as handle:",
      "    handle.write(str(child.pid))",
      "time.sleep(120)",
      "",
    ].join("\n"),
  );
  const tool = fileTools().find((entry) => entry.name === "run_tests");
  assert.ok(tool);
  await tool.run(
    { name: "run_tests", input: { paths: ["test_group.py"], timeoutMs: 10000 } },
    { workspace },
  );
  const pidFile = join(workspace, "child.pid");
  assert.ok(existsSync(pidFile), "pytest never started the fixture grandchild process");
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(grandchild) && grandchild > 0, "fixture did not record a grandchild pid");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.throws(() => process.kill(grandchild, 0), "grandchild process survived the run_tests timeout");
});

test("pytest test subprocesses carry the test-subprocess marker", async (t) => {
  const { workspace } = pythonWorkspace();
  t.after(() => { rmSync(workspace, { recursive: true, force: true }); });
  writeFileSync(
    join(workspace, "test_env.py"),
    [
      "import os",
      "",
      "def test_marker():",
      "    assert os.environ.get('CLONE_AI_TEST_SUBPROCESS') == '1'",
      "",
    ].join("\n"),
  );
  const tool = fileTools().find((entry) => entry.name === "run_tests");
  assert.ok(tool);
  const result = await tool.run(
    { name: "run_tests", input: { paths: ["test_env.py"] } },
    { workspace },
  );
  assert.equal(result.isError, false, result.output);
});

test("node test runner timeout kills the grandchildren of its test files", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "run-node-tests-group-"));
  t.after(() => {
    for (const name of ["child.pid", "hang.pid"]) {
      const file = join(workspace, name);
      if (!existsSync(file)) continue;
      const pid = Number(readFileSync(file, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) spawnSync("kill", ["-9", String(pid)]);
    }
    rmSync(workspace, { recursive: true, force: true });
  });
  writeFileSync(join(workspace, "package.json"), "{\"name\":\"fixture\",\"private\":true}\n");
  writeFileSync(
    join(workspace, "group-proof.test.mjs"),
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import test from 'node:test';",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync(new URL('child.pid', import.meta.url), String(child.pid));",
      "test('group', () => {});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(workspace, "hang-proof.test.mjs"),
    [
      "import { writeFileSync } from 'node:fs';",
      "import test from 'node:test';",
      "writeFileSync(new URL('hang.pid', import.meta.url), String(process.pid));",
      "test('hang', () => new Promise(() => {}));",
      "",
    ].join("\n"),
  );
  const tool = fileTools().find((entry) => entry.name === "run_tests");
  assert.ok(tool);
  const result = await tool.run(
    { name: "run_tests", input: { paths: ["group-proof.test.mjs", "hang-proof.test.mjs"], timeoutMs: 12000 } },
    { workspace },
  );
  const pidFile = join(workspace, "child.pid");
  assert.ok(existsSync(pidFile), `node test runner never started the fixture grandchild: ${result.output}`);
  const grandchild = Number(readFileSync(pidFile, "utf8").trim());
  const hangPidFile = join(workspace, "hang.pid");
  const hangPid = existsSync(hangPidFile) ? Number(readFileSync(hangPidFile, "utf8").trim()) : undefined;
  t.after(() => {
    spawnSync("kill", ["-9", String(grandchild)]);
    if (hangPid !== undefined) spawnSync("kill", ["-9", String(hangPid)]);
  });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.throws(() => process.kill(grandchild, 0), "grandchild process survived the run_tests timeout");
});
