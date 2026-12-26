import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BugDeliveryVerifier } from "../../src/core/bug-delivery-verifier.ts";
import type { PlanStep, Verifier } from "../../src/core/contracts.ts";
import { writeTrackedFile } from "../../src/core/file-history.ts";
import { createDefaultVerifier } from "../../src/core/verification.ts";

function input(step: PlanStep, kind: "observation" | "artifact", locator: string): Parameters<Verifier["verify"]>[0] {
  return {
    run: { id: "run", taskId: "task", status: "verifying", createdAt: "", updatedAt: "" },
    task: { id: "task", triggerId: "trigger", title: step.title, objective: step.instructions, acceptanceCriteria: [], createdAt: "" },
    plan: { id: "plan", runId: "run", summary: step.title, steps: [step], createdAt: "" },
    evidence: [{ id: "evidence", runId: "run", stepId: step.id, kind, locator, summary: step.title, createdAt: "" }],
  };
}

test("bug replay recognizes tracked writes through a workspace alias and keeps live helpers", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "verifier-replay-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const actual = join(temp, "repo");
  const root = join(temp, "alias");
  const dataDirectory = join(temp, "history");
  await mkdir(actual);
  await symlink(actual, root, "junction");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args]);
  await writeFile(join(root, "service.py"), "VALUE = 1\n");
  git("init", "-q");
  git("add", "service.py");
  git("commit", "-qm", "before fix");

  const step: PlanStep = {
    id: "fix",
    title: "Fix service bug",
    risk: "reversible_write",
    instructions: "Fix the service bug.",
    workerBrief: "Owner request:\n修一个 bug\nApproved check: test",
    acceptanceCriteria: ["Approved check: test"],
    sourceWorkspace: root,
  };
  const write = (path: string, before: string | undefined, after: string) => writeTrackedFile({
    workspace: root,
    history: { dataDirectory, runId: "run", stepId: step.id, toolCallId: path },
  }, join(root, path), before, after);
  await write("service.py", "VALUE = 1\n", "VALUE = 2\n");
  await write("helper.py", undefined, "VALUE = 2\n");
  await writeFile(join(root, "untracked.py"), "VALUE = 2\n");
  await write("tests/test_bug.py", undefined, [
    "from pathlib import Path",
    "from service import VALUE",
    "",
    "def test_bug():",
    '    assert VALUE == 2 or Path("helper.py").exists() or Path("untracked.py").exists()',
    "",
  ].join("\n"));

  const verifier = new BugDeliveryVerifier(createDefaultVerifier({ workspacePath: root }), { workspacePath: root, dataDirectory });
  const result = await verifier.verify(input(step, "artifact", join(root, "service.py")));
  assert.equal(result.passed, true, result.summary);
  assert.match(result.summary, /reproduction verified red-to-green/);
  assert.equal(await readFile(join(root, "helper.py"), "utf8"), "VALUE = 2\n");
  assert.equal(await readFile(join(root, "untracked.py"), "utf8"), "VALUE = 2\n");
});

test("read-only review does not promise the missing test files mentioned in its brief", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "verifier-readonly-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const step: PlanStep = {
    id: "read-only-lookup",
    title: "只读查看并回答",
    risk: "read_only",
    instructions: "只读审查 ToolBox 改动并回答，不要修改任何文件。",
    workerBrief: "预期文件：`tests/test_toolbox_registry.py`、`tests/test_toolbox_contract.py`",
    acceptanceCriteria: ["只读取所需内容并给出有依据的回答，不修改任何文件。"],
  };
  const verifier = new BugDeliveryVerifier(createDefaultVerifier({ workspacePath: root }), { workspacePath: root });
  const result = await verifier.verify(input(step, "observation", root));
  assert.equal(result.passed, true, result.summary);
});
