import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runRepairLane } from "../../src/repair/repair-lane.ts";
import { pinEnv } from "../helpers/pinned-env.ts";

test("the repair lane retries a still-red fix with regression gate output", async (t) => {
  pinEnv(t, { NODE_TEST_CONTEXT: undefined, NODE_TEST_WORKER_ID: undefined });
  const root = await mkdtemp(join(tmpdir(), "repair-gate-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const dataDirectory = join(root, "home");
  const tracesDirectory = join(root, "traces");
  const put = async (path: string, content: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  };
  await put(join(repo, "src/value.mjs"), "export const value = () => 1;\n");
  await put(join(repo, "package.json"), JSON.stringify({
    type: "module", scripts: { test: "node --version", typecheck: "node --version" },
  }));
  await put(join(repo, "tsconfig.json"), "{}");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "worker@example.test");
  git("config", "user.name", "Repair Test");
  git("add", ".");
  git("commit", "-qm", "fixture");

  await put(join(tracesDirectory, "failed-traces/trace-r.json"), JSON.stringify({
    schemaVersion: 1, id: "trace-r", runId: "trace-r", capturedAt: "2026-01-01T00:00:00.000Z",
    kind: "explicit", signals: [], title: "value() returns 1 instead of 2",
    plan: [], executions: [], evidence: [], tail: [],
  }));
  await put(join(dataDirectory, "agents.json"), JSON.stringify({
    agents: [{ id: "worker", title: "w", role: "general", description: "w", purpose: "w", providerId: "native", enabled: true, required: true }],
  }));

  let phase2Calls = 0;
  let feedback = "";
  const worker = {
    id: "worker",
    providerId: "native",
    async capabilities() {
      return { resume: false, cancellation: true, approvalCallback: false, parallelAssignments: false, work: ["filesystem_write"], evidenceKinds: ["artifact", "observation"] };
    },
    async *execute(input: { workspacePath: string; step: { id: string; instructions: string } }) {
      let file: string;
      let content: string;
      if (input.step.id === "write-regression-test") {
        file = "test/regression/case.test.ts";
        content = "import assert from 'node:assert/strict';\nimport { value } from '../../src/value.mjs';\nassert.equal(value(), 2);\n";
      } else if (++phase2Calls === 1) {
        file = "src/other.mjs";
        content = "export const other = 1;\n";
      } else {
        feedback = input.step.instructions;
        file = "src/value.mjs";
        content = "export const value = () => 2;\n";
      }
      await put(join(input.workspacePath, file), content);
      yield { type: "evidence" as const, evidence: { kind: "artifact", summary: `wrote ${file}`, locator: file } };
      yield { type: "completed" as const, summary: "file written" };
    },
  };

  const report = await runRepairLane({
    repo, dataDirectory, tracesDirectory, reportDirectory: join(root, "reports"),
    agentId: worker.id, base: "HEAD", maxTraces: 1, keep: true, worktreesRoot: join(root, "worktrees"),
    registry: { get: (id: string) => id === worker.id ? worker : undefined, list: () => [worker] } as never,
    log: () => {},
    async run(command, args, cwd) {
      try {
        const stdout = execFileSync(command, [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { status: 0, stdout, stderr: "" };
      } catch (error) {
        const e = error as Error & { status?: number; stdout?: string; stderr?: string };
        return { status: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message) };
      }
    },
  });

  assert.equal(phase2Calls, 2, report.error);
  assert.equal(report.status, "fixed", report.error);
  assert.match(feedback, /Gate regression-still-red failed:[\s\S]*AssertionError/);
  assert.ok(report.branch);
});
