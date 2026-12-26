import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import type { ExecutionAssignment, ExecutionEvent, RuntimeAdapter, RuntimeCapabilities } from "../../src/core/contracts.ts";
import { runRepairLane } from "../../src/repair/repair-lane.ts";
import { runCommand } from "../../src/repair/worktree.ts";
import { StaticAgentRegistry } from "../../src/workers/static-worker-registry.ts";

const regressionPath = "test/regression/repro.test.ts";
const RED_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { answer } from "../../src/bug.ts";

test("repro", () => {
  assert.equal(answer(), 2);
});
`;

class FakeRepairWorker implements RuntimeAdapter {
  readonly id = "worker";
  readonly providerId = "native";

  async capabilities(): Promise<RuntimeCapabilities> {
    return {
      resume: false,
      cancellation: false,
      approvalCallback: false,
      parallelAssignments: false,
      work: ["filesystem_read", "filesystem_write", "drafting"],
      evidenceKinds: ["artifact", "observation"],
    };
  }

  async *execute(input: ExecutionAssignment): AsyncIterable<ExecutionEvent> {
    if (input.workspacePath === undefined) throw new Error("missing repair workspace");
    const writingTest = input.step.id === "write-regression-test";
    const path = writingTest ? regressionPath : "src/bug.ts";
    const target = join(input.workspacePath, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, writingTest ? RED_TEST : "export function answer() { return 2; }\n");
    yield { type: "evidence", evidence: { kind: "artifact", summary: `wrote ${path}`, locator: path } };
    yield { type: "completed", summary: `wrote ${path}` };
  }
}

test("repair gate commands see the unchanged host environment during a repair", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "repair-env-leak-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const dataDirectory = join(root, "home");
  const traces = join(dataDirectory, "failed-traces");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(traces, { recursive: true });
  await writeFile(join(repo, "src", "bug.ts"), "export function answer() { return 1; }\n");
  for (const args of [
    ["init", "-b", "main"],
    ["add", "src/bug.ts"],
    ["-c", "user.name=Repair Test", "-c", "user.email=repair@example.test", "-c", "commit.gpgSign=false", "commit", "-m", "fixture"],
  ]) {
    const result = await runCommand("git", args, repo);
    assert.equal(result.status, 0, result.stderr);
  }
  await writeFile(join(dataDirectory, "settings.json"), JSON.stringify({
    agents: [{ id: "worker", providerId: "native", role: "draft", enabled: true }],
  }));
  await writeFile(join(traces, "repro.json"), JSON.stringify({ runId: "repro", title: "wrong answer" }));

  const keys = ["CLONE_AI_NATIVE_WRITE_FILE", "CLONE_AI_NATIVE_MAX_ROUNDS"] as const;
  const readEnvironment = () => keys.map((key) => process.env[key]);
  const original = readEnvironment();
  t.after(() => {
    for (const [index, key] of keys.entries()) {
      const value = original[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.CLONE_AI_NATIVE_WRITE_FILE = "overwrite";
  process.env.CLONE_AI_NATIVE_MAX_ROUNDS = "7";
  const expected = ["overwrite", "7"];
  const observations: Array<{ command: string; environment: Array<string | undefined> }> = [];
  let regressionInvoked = false;
  const report = await runRepairLane({
    repo,
    base: "main",
    dataDirectory,
    worktreesRoot: join(root, "worktrees"),
    registry: new StaticAgentRegistry([new FakeRepairWorker()]),
    log: () => undefined,
    run: async (command, args, cwd) => {
      observations.push({ command, environment: readEnvironment() });
      if (command === "git") return runCommand(command, args, cwd);
      // Keep the regression gate offline and avoid invoking a nested suite.
      // 让回归闸门离线运行，避免启动嵌套测试套件。
      if (command === "node" && args.includes("--test")) {
        regressionInvoked = true;
        return { status: 1, stdout: "not ok 1 - repro\n# fail 1\n", stderr: "" };
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    },
  });

  assert.ok(regressionInvoked, `repair did not reach the regression gate: ${report.failedGate}: ${report.error}`);
  assert.deepEqual(readEnvironment(), expected, "host environment after repair");
  for (const { command, environment } of observations) {
    assert.deepEqual(environment, expected, `host environment during ${command}`);
  }
});
