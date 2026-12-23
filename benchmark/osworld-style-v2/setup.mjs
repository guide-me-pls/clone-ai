// Setup and teardown for OSWorld-style v2 local workspaces and per-task HTTP services.
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { randomBytes } from "node:crypto";

import { getSpec } from "./lib/catalog.mjs";
import { startVerificationServer } from "./lib/server.mjs";
import { captureBaseline } from "./grader.mjs";

export function resolveInside(rootDir, relPath) {
  const root = resolve(rootDir);
  const target = resolve(root, normalize(relPath));
  if (target !== root && !target.startsWith(`${root}/`) && !target.startsWith(`${root}\\`)) {
    throw new Error(`setup path escapes workspace: ${relPath}`);
  }
  return target;
}

export function materializeFixture(taskId, workspaceDir) {
  const spec = getSpec(taskId);
  if (!spec) throw new Error(`unknown task fixture: ${taskId}`);
  for (const [rel, content] of Object.entries(spec.setupFiles)) {
    const target = resolveInside(workspaceDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8"));
  }
  return spec;
}

export function applyConfigSteps(task, workspaceDir) {
  for (const step of task.config ?? []) {
    const params = step.parameters ?? {};
    if (step.type === "write_file") {
      const target = resolveInside(workspaceDir, params.path);
      mkdirSync(dirname(target), { recursive: true });
      const buf = params.encoding === "base64"
        ? Buffer.from(params.content, "base64")
        : Buffer.from(String(params.content ?? ""), "utf8");
      writeFileSync(target, buf);
    } else if (step.type === "mkdir") {
      mkdirSync(resolveInside(workspaceDir, params.path), { recursive: true });
    } else if (step.type === "materialize_fixture") {
      materializeFixture(params.fixture_key, workspaceDir);
    } else {
      throw new Error(`unsupported setup config step type: ${step.type}`);
    }
  }
  return workspaceDir;
}

export async function startTaskService(task, workspaceDir) {
  const spec = getSpec(task.id);
  if (!spec) throw new Error(`task ${task.id} not found in v2 catalog`);
  if (!existsSync(join(workspaceDir, "config"))) {
    materializeFixture(task.id, workspaceDir);
  }
  const secretKey = randomBytes(32).toString("hex");
  const server = await startVerificationServer({
    task: {
      id: spec.id,
      instruction: spec.instruction,
      deliverablePaths: spec.deliverablePaths,
      deliverables: spec.deliverables,
    },
    workspaceDir,
    secretKey,
  });
  return server;
}

export async function prepareTaskRun(task, workspaceDir) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(workspaceDir, { recursive: true });
  applyConfigSteps(task, workspaceDir);
  const server = await startTaskService(task, workspaceDir);
  const baseline = captureBaseline(workspaceDir);
  return {
    workspaceDir,
    server,
    secretKey: server.secretKey,
    baseline,
    async close() {
      await server.close();
    },
  };
}
