import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { acceptanceGuidance, installedSandboxCheckNames } from "../../src/integrations/acceptance-guidance.ts";
import { agentExecServer, detectAgentExecCommands, runApprovedCheck } from "../../src/integrations/agent-exec-mcp.ts";

test("approved checks are discovered and run outside the global catalog workspace", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cross-workspace-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = join(root, "data");
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  const python = process.platform === "win32"
    ? join(projectB, ".venv", "Scripts", "python.exe")
    : join(projectB, ".venv", "bin", "python");
  await mkdir(dataDirectory);
  await mkdir(join(projectA, ".git"), { recursive: true });
  await mkdir(dirname(python), { recursive: true });
  await writeFile(python, "");
  await writeFile(join(projectB, "pyproject.toml"), "[tool.pytest.ini_options]\n");
  await writeFile(join(projectA, "package.json"), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(dataDirectory, "agent-exec.json"), JSON.stringify({
    workspace: projectB,
    commands: [{ name: "test", argv: [process.execPath, "-e", "process.exit(1)"] }],
  }));
  await writeFile(join(dataDirectory, "mcp.json"), JSON.stringify({
    servers: [agentExecServer({ workspace: projectB, serverPath: "unused", configPath: "unused" })],
  }));

  const names = await installedSandboxCheckNames(dataDirectory, projectA);
  const result = await runApprovedCheck(dataDirectory, projectA, "test");
  const guidance = await acceptanceGuidance(dataDirectory, projectA);
  const commands = await detectAgentExecCommands(projectB);
  assert.deepEqual({
    testInstalled: names.includes("test"),
    passed: "passed" in result && result.passed,
    advertised: guidance.some((line) => line.includes("named allowlisted checks: test.") && line.includes("Approved check:")),
    pytestArgv: commands.find((command) => command.name === "test")?.argv,
  }, {
    testInstalled: true,
    passed: true,
    advertised: true,
    pytestArgv: [python, "-m", "pytest"],
  });
});
