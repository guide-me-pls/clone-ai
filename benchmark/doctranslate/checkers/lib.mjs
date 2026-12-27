import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const PY_DIR = join(HERE, "py");

function resolvePython(worktree) {
  const candidates = [
    process.env.DOCTRANSLATE_PYTHON,
    join(worktree, ".venv", "bin", "python"),
    "/private/tmp/clone-ai-doctranslate-eval-6/work/.venv/bin/python",
    "python3",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["-c", "import pytest, fastapi, sqlalchemy, httpx"], {
      encoding: "utf8",
      timeout: 20000,
    });
    if (probe.status === 0) return candidate;
  }
  return "python3";
}

export function runPyChecks(worktree, testFile, checks, options = {}) {
  const timeoutMs = options.timeoutMs ?? 90000;
  const python = resolvePython(worktree);
  const runner = join(PY_DIR, "runner.py");
  const testPath = join(PY_DIR, testFile);
  const scratch = mkdtempSync(join(tmpdir(), "doctranslate-check-"));
  try {
    const env = {
      ...process.env,
      DOCTRANSLATE_WORKTREE: resolve(worktree),
      DOCTRANSLATE_CHECK_SCRATCH: scratch,
      PYTHONPATH: `${resolve(worktree)}:${PY_DIR}`,
      PYTHONDONTWRITEBYTECODE: "1",
      ENV: "test",
      PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1",
    };
    const proc = spawnSync(python, [runner, testPath], {
      cwd: resolve(worktree),
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
    });
    let parsed = null;
    const stdout = proc.stdout || "";
    const marker = stdout.lastIndexOf("__CHECK_RESULT__");
    if (marker >= 0) {
      try {
        parsed = JSON.parse(stdout.slice(marker + "__CHECK_RESULT__".length).trim());
      } catch {
        parsed = null;
      }
    }
    const results = parsed?.results || {};
    const fallbackDetail = (() => {
      if (parsed?.error) return parsed.error;
      if (proc.error) return String(proc.error.message || proc.error);
      if (proc.signal) return `python runner killed by signal ${proc.signal}`;
      const tail = (stdout + "\n" + (proc.stderr || "")).trim().slice(-1200);
      return `python runner produced no result (exit=${proc.status}): ${tail}`;
    })();
    const out = checks.map((check) => {
      const key = `test_${check.id.replace(/-/g, "_")}`;
      const found = results[key];
      if (!found) {
        return {
          id: check.id,
          passed: false,
          detail: parsed?.missing?.[key] || fallbackDetail,
        };
      }
      return {
        id: check.id,
        passed: Boolean(found.passed),
        detail: found.detail || (found.passed ? "ok" : "failed"),
      };
    });
    return { passed: out.every((check) => check.passed), checks: out };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

