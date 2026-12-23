// Applies OSWorld `config` setup steps to an isolated local workspace directory.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

export function applyConfigSteps(task, workspaceDir) {
  for (const step of task.config ?? []) {
    const params = step.parameters ?? {};
    if (step.type === "write_file") {
      const target = resolveInside(workspaceDir, params.path);
      mkdirSync(dirname(target), { recursive: true });
      const buf = params.encoding === "base64" ? Buffer.from(params.content, "base64") : Buffer.from(String(params.content ?? ""), "utf8");
      writeFileSync(target, buf);
    } else if (step.type === "mkdir") {
      mkdirSync(resolveInside(workspaceDir, params.path), { recursive: true });
    } else {
      throw new Error(`unsupported setup config step type: ${step.type}`);
    }
  }
  return workspaceDir;
}

export function resolveInside(rootDir, relPath) {
  const root = resolve(rootDir);
  const target = resolve(root, normalize(relPath));
  if (target !== root && !target.startsWith(`${root}/`) && !target.startsWith(`${root}\\`)) {
    throw new Error(`setup path escapes workspace: ${relPath}`);
  }
  return target;
}
