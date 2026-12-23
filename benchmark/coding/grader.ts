import { execFile as execFileWithCallback, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";

import { digest, validatePatch, writeFiles, type CheckGroup, type CodingTask, type Expected, type Patch } from "./dataset.ts";

const execFile = promisify(execFileWithCallback);
const invocationPath = fileURLToPath(new URL("invoke.mjs", import.meta.url));
const CONTAINER_TIMEOUT = 90;
const MAX_OUTPUT = 1024 * 1024;

export interface GraderIdentity {
  imageId: string;
  platform: string;
  version: string;
}

export interface CheckResult {
  id: string;
  group: CheckGroup;
  passed: boolean;
  detail?: string;
}

export interface Grade {
  passed: boolean;
  checks: CheckResult[];
}

export interface Grader {
  identity: GraderIdentity;
  grade(task: CodingTask, patch: Patch): Promise<Grade>;
}

export function evaluateOutcome(expected: Expected, observed: unknown): Omit<CheckResult, "id" | "group"> {
  if (isDeepStrictEqual(observed, expected)) return { passed: true };
  const detail = typeof observed === "object" && observed !== null && "error" in observed && typeof observed.error === "string"
    ? observed.error.slice(0, 120)
    : typeof observed === "object" && observed !== null && "mismatch" in observed && typeof observed.mismatch === "string"
      ? observed.mismatch.slice(0, 120)
      : "result differs from expected behavior";
  return { passed: false, detail };
}

function dockerRun(args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let limit: string | undefined;
    const timer = setTimeout(() => {
      limit = "Docker client exceeded its time limit";
      child.kill("SIGKILL");
    }, (CONTAINER_TIMEOUT + 10) * 1_000);
    const collect = (target: Buffer[]) => (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        limit = "verifier response exceeded its output limit";
        child.kill("SIGKILL");
      } else {
        target.push(chunk);
      }
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.stdin.on("error", () => { /* A failed Docker start closes stdin. The exit explains why. */ });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && limit === undefined) resolve(Buffer.concat(stdout).toString("utf8"));
      else reject(new Error(limit ?? `verifier container exited ${code ?? signal}: ${Buffer.concat(stderr).toString("utf8").trim().slice(0, 400)}`));
    });
    child.stdin.end(input);
  });
}

export async function dockerGrader(image: string): Promise<Grader> {
  const { stdout } = await execFile("docker", ["image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", "--", image], { timeout: 10_000 });
  const [imageId, platform] = stdout.trim().split(/\s+/);
  if (!imageId || !/^sha256:[a-f0-9]{64}$/.test(imageId) || !platform?.startsWith("linux/")) throw new Error("use a local Linux Node 26 Docker image");
  const program = await readFile(invocationPath);
  const policy = [
    "--pull", "never", "--network", "none", "--read-only", "--init", "--user", "65534:65534",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "32", "--memory", "256m", "--cpus", "1",
    "--log-driver", "none", "--entrypoint", "/usr/bin/timeout",
  ];
  const command = ["--signal=KILL", String(CONTAINER_TIMEOUT), "/usr/local/bin/node", "/verifier.mjs"];
  const sources = await Promise.all(["grader.ts", "dataset.ts"].map((name) => readFile(new URL(name, import.meta.url)).then(digest)));
  const version = digest(JSON.stringify([digest(program), policy, command, sources]));
  return {
    identity: { imageId, platform, version },
    async grade(task, candidate) {
      const patch = validatePatch(task, candidate);
      const root = await mkdtemp(join(tmpdir(), "clone-coding-grade-"));
      const workspace = join(root, "submission");
      const script = join(root, "verifier.mjs");
      const name = `clone-coding-${randomUUID()}`;
      try {
        const files = { ...task.fixture };
        for (const [path, source] of Object.entries(patch)) {
          if (source === null) delete files[path];
          else files[path] = source;
        }
        await writeFiles(workspace, files);
        // The container's unprivileged UID can read these files. The outer directory stays private.
        await chmod(workspace, 0o755);
        await writeFile(script, program, { mode: 0o644 });
        const args = [
          "run", "--rm", "-i", "--name", name, ...policy,
          "--mount", `type=bind,source=${workspace},target=/submission,readonly`,
          "--mount", `type=bind,source=${script},target=/verifier.mjs,readonly`, imageId, ...command,
        ];
        // Expected values and case ids stay in the host process.
        const raw = await dockerRun(args, JSON.stringify({ entry: task.entry, exportName: task.exportName, inputs: task.cases.map((item) => item.args) }))
          .catch(async (error: unknown) => {
            await execFile("docker", ["rm", "-f", name], { timeout: 5_000 }).catch(() => undefined);
            throw error;
          });
        const outcomes: unknown = JSON.parse(raw);
        if (!Array.isArray(outcomes) || outcomes.length !== task.cases.length) throw new Error("verifier response has incomplete case results");
        const checks = task.cases.map((item, index) => ({ id: item.id, group: item.group, ...evaluateOutcome(item.expected, outcomes[index]) }));
        return { passed: checks.every((check) => check.passed), checks };
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

export interface Qualification {
  taskId: string;
  ready: boolean;
  reference?: Grade;
  empty?: Grade;
  negative?: Grade;
  error?: string;
}

export async function qualify(grader: Grader, task: CodingTask): Promise<Qualification> {
  try {
    const reference = await grader.grade(task, task.reference);
    const empty = await grader.grade(task, {});
    const negative = task.negative === undefined ? undefined : await grader.grade(task, task.negative);
    const behavioralMismatch = (detail: string | undefined): boolean =>
      detail === "result differs from expected behavior" || detail?.startsWith("result is not JSON-safe:") === true;
    const ready = reference.passed
      && empty.checks.every((check) => check.group === "pass-to-pass" ? check.passed : behavioralMismatch(check.detail))
      && (negative === undefined || negative.checks.some((check) => check.group === "fail-to-pass" && !check.passed));
    return { taskId: task.id, ready, reference, empty, ...(negative === undefined ? {} : { negative }) };
  } catch (error: unknown) {
    return { taskId: task.id, ready: false, error: error instanceof Error ? error.message : String(error) };
  }
}
