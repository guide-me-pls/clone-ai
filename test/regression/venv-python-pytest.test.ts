import { strict as assert } from "node:assert";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileTools } from "../../src/workers/native-worker-factory.ts";

test("run_tests uses the workspace .venv python for pytest when it exists", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "venv-pytest-regression-"));
  try {
    await mkdir(join(workspace, ".venv", "bin"), { recursive: true });
    await mkdir(join(workspace, "tests"), { recursive: true });
    const venvPython = join(workspace, ".venv", "bin", "python");
    await writeFile(venvPython, "#!/bin/sh\necho VENV_USED\nexit 0\n");
    await chmod(venvPython, 0o755);
    await writeFile(join(workspace, "tests", "test_x.py"), "def test_x():\n    assert True\n");

    const tool = fileTools().find((t) => t.name === "run_tests");
    assert.ok(tool);
    const result = await tool.run(
      { name: "run_tests", input: { paths: ["tests/test_x.py"] } },
      { workspace },
    );

    assert.notEqual(result.isError, true, result.output);
    assert.match(result.output, /VENV_USED/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
