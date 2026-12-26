/**
 * Non-protected supplemental verifier for bug-fix deliveries and explicit file
 * content clauses.
 *
 * Two gaps in the base verifier produce false passes on real bug reports:
 * 1. An acceptance criterion such as `settings.ts 包含 "timeout = 30"` does not
 *    give `extractFileRequirements` a file token when "文件" is absent, so
 *    `mustContain` is silently dropped and a wrong value passes.
 * 2. `Approved check: test` only re-runs pre-existing tests. When those tests do
 *    not cover the reported bug, they pass while the bug is still broken.
 *
 * For bug-fix deliveries with an `Approved check` on a native worker, this
 * verifier performs an independent counterfactual replay in a throwaway
 * directory: it applies the Run's newly created reproduction test files on top
 * of the pre-run non-test files and runs them (they must fail for an assertion
 * reason), then runs the same files against the post-fix source (they must pass).
 * The owner's working tree is never touched.
 *
 * 面向缺陷交付与显式文件内容条件的非保护补充核验器。
 *
 * 基础核验器有两个导致真实缺陷误通过的缺口：
 * 1. 像 `settings.ts 包含 "timeout = 30"` 这样的验收标准，在缺少“文件”字样时
 *    `extractFileRequirements` 认不出文件目标，`mustContain` 被悄悄丢掉，写错值也能通过。
 * 2. `Approved check: test` 只重跑既有测试。若既有测试没有覆盖所报缺陷，测试全绿但缺陷仍在。
 *
 * 对带 `Approved check` 且在原生 Worker 上执行的缺陷修复交付，本核验器在一次性临时目录里
 * 做独立的反事实回放：把本次运行新建的复现测试文件叠加到运行前的非测试文件上运行
 * （必须因真实断言失败而失败），再对修复后的源码运行同一批文件（必须通过）。绝不触碰所有者
 * 的工作树。证据不足进入 `waiting_review` 而不是 `completed`；篡改既有测试或改后仍失败则判失败。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { Evidence, PlanStep, Verifier, VerificationResult } from "./contracts.ts";
import { extractFileRequirements, type FileExpectation } from "./verification.ts";
import { approvedCheckName } from "./verifier-plugins.ts";
import { verifiedPathInRoots } from "./verified-workspace-path.ts";
import { FileHistory } from "./file-history.ts";

const BUG_INTENT = /\b(?:fix|repair)\s+[^.\n]{0,60}\b(?:bug|defect|regression|crash|fault)\b|\bbug\s*fix\b|\bbug\b|缺陷|故障|报错|接口异常/iu;
const NON_ASSERT_FAILURE = /\b(?:SyntaxError|ImportError|ModuleNotFoundError|IndentationError|ERR_MODULE_NOT_FOUND|ERR_PARSE_ERROR)\b/i;
const MAX_TEST_FILES = 8;
const REPLAY_TIMEOUT_MS = 90_000;

export interface BugDeliveryVerifierOptions {
  workspacePath?: string;
  dataDirectory?: string;
  runner?: (command: readonly string[], cwd: string, timeoutMs: number) => Promise<{ code: number; output: string }>;
  looksLikeTestProject?: (root: string) => Promise<boolean>;
}

function isTestRelativePath(rel: string): boolean {
  const normalized = rel.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  const name = segments.at(-1) ?? "";
  return segments.slice(0, -1).some((segment) => segment === "tests" || segment === "test")
    || /^(?:test_[^/\\]+|[^/\\]+_test)\.py$/i.test(name)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(name);
}

function canonicalReal(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Supplemental content expectations for criteria that explicitly bind a quoted
 * value to a named file but were not captured by `extractFileRequirements`.
 * 为未被 `extractFileRequirements` 捕获、但明确把引号内取值绑定到具名文件的条件补充期望。
 */
export function supplementalContentExpectations(
  criteria: readonly string[],
  alreadyExpectedPaths: readonly string[],
): FileExpectation[] {
  const known = new Set(alreadyExpectedPaths.map((item) => item.replaceAll("\\", "/")));
  const byPath = new Map<string, FileExpectation>();
  for (const criterion of criteria) {
    const pattern = /((?:[\w.@~-]+\/)*[\w.@~-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|sh|json|ya?ml|toml|ini|cfg|sql|txt|md))\s*(?:中|里|内)?\s*(?:必须)?\s*(?:包含|值为|等于|contains?|equals?|includes?)\s*[:：为]?\s*[`"'“]([^`"'”\n]{2,200})[`"'”]/giu;
    for (const match of criterion.matchAll(pattern)) {
      const path = match[1]!;
      const needle = match[2]!;
      if (known.has(path.replaceAll("\\", "/"))) continue;
      const entry = byPath.get(path) ?? { path, mustContain: [] };
      if (!entry.mustContain.includes(needle)) entry.mustContain.push(needle);
      byPath.set(path, entry);
    }
  }
  return [...byPath.values()];
}

/**
 * Scope the reproduction-proof gate to bug-fix steps on native workers that
 * carry either an `Approved check` or the source-delivery prose placeholder
 * (used when the project has no `agent-exec` catalog installed — the common case
 * for a repo other than clone-ai itself). Custom `propose_work_plan` / custom
 * script graded steps without those criteria keep their existing contract.
 * 红绿复现门禁作用于两类原生 Worker 缺陷修复步骤：带 `Approved check` 的，或
 * 来自源码交付直达通道、因项目未安装 `agent-exec` 白名单而只有文字占位标准的步骤。
 * 其它自定义计划或自定义脚本判分的非匹配步骤保持原有契约。
 */
export function stepRequiresReproductionProof(step: PlanStep, taskObjective: string): boolean {
  if (step.risk !== "reversible_write") return false;
  const hasSourceWorkspace = step.sourceWorkspace !== undefined && step.sourceWorkspace.trim() !== "";
  const hasNamedCheck = step.acceptanceCriteria.some((criterion) => approvedCheckName(criterion) !== undefined);
  const hasSourceDeliveryPlaceholder = step.acceptanceCriteria.some((criterion) => criterion.trim() === "Deliver the requested source edit.");
  if (!hasSourceWorkspace && !hasSourceDeliveryPlaceholder) return false;
  if (!hasNamedCheck && !hasSourceDeliveryPlaceholder) return false;
  const agentId = step.agentId ?? "";
  if (agentId !== "" && agentId !== "worker" && !agentId.includes("native")) return false;
  const text = [taskObjective, step.title, step.instructions].join("\n");
  if (BUG_INTENT.test(text)) return true;
  // The source-delivery route puts the owner's original text in the worker brief.
  // 源码交付直达通道会把用户的原始请求放进 worker brief 中。
  const brief = step.workerBrief ?? "";
  return hasSourceDeliveryPlaceholder && BUG_INTENT.test(brief);
}

/**
 * True when the owner explicitly asked for an independent check in the original
 * request (rather than the system auto-attaching `Approved check: test` via
 * `sourceRequestChecks`). Agent-authored reproduction tests are self-graded;
 * without an owner-chosen check a bug delivery stays in `waiting_review` so the
 * owner reviews the diff and can accept or reject-and-undo in one click.
 * Only a named `Approved check: <name>` line in the owner request counts; prose
 * such as "make the tests pass" or "跑通测试" is a work requirement, not a check
 * the owner chose to grade the delivery.
 * 当用户在原始请求里明确指定了独立验收检查（而非系统经 `sourceRequestChecks` 自动挂载
 * `Approved check: test`）时为 true。Agent 自建测试属于自评；没有用户指定的独立检查时，
 * 缺陷交付保持在 `waiting_review`，由所有者核对 Diff 后一键接受或「驳回并撤销」。
 * 只有请求里具名的 `Approved check: <name>` 行才算数；「确保测试通过」「跑通测试」这类
 * 叙述只是工作要求，不是用户选定的验收检查。
 */
export function hasExplicitOwnerCheck(step: PlanStep): boolean {
  const brief = step.workerBrief ?? "";
  const ownerIdx = brief.lastIndexOf("Owner request:\n");
  const ownerText = ownerIdx >= 0 ? brief.slice(ownerIdx + "Owner request:\n".length) : brief;
  return /Approved check:\s*[A-Za-z]/i.test(ownerText);
}

async function defaultLooksLikeTestProject(root: string): Promise<boolean> {
  for (const dir of ["tests", "test"]) {
    try {
      if ((await stat(join(root, dir))).isDirectory()) return true;
    } catch {
      // Check the next marker. 继续检查下一个标志。
    }
  }
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    return typeof manifest.scripts?.test === "string" && manifest.scripts.test.trim().length > 0;
  } catch {
    return false;
  }
}

function defaultRunner(command: readonly string[], cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  const [bin, ...args] = command;
  if (bin === undefined) return Promise.resolve({ code: 127, output: "empty command" });
  return new Promise((resolvePromise) => {
    const child = spawn(bin, [...args], {
      cwd,
      detached: process.platform !== "win32",
      env: {
        PATH: process.env.PATH ?? "",
        CLONE_AI_TEST_SUBPROCESS: "1",
        ...(process.env.CLONE_AI_TEST_ALLOW_NETWORK === "1" ? {} : {
          HTTP_PROXY: "http://127.0.0.1:9",
          HTTPS_PROXY: "http://127.0.0.1:9",
          http_proxy: "http://127.0.0.1:9",
          https_proxy: "http://127.0.0.1:9",
          NO_PROXY: "127.0.0.1,localhost",
          no_proxy: "127.0.0.1,localhost",
        }),
        HOME: process.env.HOME ?? "",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPATH: [cwd, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
        ENV: process.env.ENV ?? "local",
        ...(process.env.TOOLBOX_TEST_PG_DSN !== undefined ? { TOOLBOX_TEST_PG_DSN: process.env.TOOLBOX_TEST_PG_DSN } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer): void => { output = (output + chunk.toString("utf8")).slice(-24_000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ code: 127, output: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, output });
    });
  });
}

function pytestInterpreter(root: string): string {
  const posix = join(root, ".venv", "bin", "python");
  if (existsSync(posix)) return posix;
  const win = join(root, ".venv", "Scripts", "python.exe");
  if (existsSync(win)) return win;
  return "python3";
}

function testCommandFor(root: string, relativeTests: readonly string[]): string[] {
  const pythonProject = relativeTests.some((item) => item.endsWith(".py"));
  if (pythonProject) {
    return [pytestInterpreter(root), "-m", "pytest", "-q", "--tb=short", "-p", "no:cacheprovider", ...relativeTests];
  }
  return [process.execPath, "--experimental-strip-types", "--test", ...relativeTests];
}

/**
 * Distinguish assertion failures from syntax/import/collection errors so broken
 * tests never count as reproducing the product defect.
 * 区分断言失败与语法/导入/收集错误，防止写坏的测试被当成复现了业务缺陷。
 */
export function classifyTestRun(result: { code: number; output: string }, runner: "pytest" | "node"): "pass" | "assertion-fail" | "broken-test" {
  if (result.code === 0) return "pass";
  if (runner === "pytest") {
    const failedCount = Number((result.output.match(/(\d+)\s+failed\b/)?.[1]) ?? 0);
    const errorCount = Number((result.output.match(/(\d+)\s+error(?:s)?\b/i)?.[1]) ?? 0);
    if (result.code !== 1 || failedCount === 0 || errorCount > 0) return "broken-test";
    if (NON_ASSERT_FAILURE.test(result.output)) return "broken-test";
    return "assertion-fail";
  }
  if (result.code !== 1 || !/code:\s*['"]ERR_ASSERTION['"]/i.test(result.output)) return "broken-test";
  return "assertion-fail";
}

async function copyForReplay(root: string, target: string): Promise<void> {
  const skip = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "dist", "build"]);
  await cp(root, target, {
    recursive: true,
    force: true,
    dereference: false,
    filter: (source) => {
      const rel = relative(root, source);
      if (rel === "") return true;
      const first = rel.split(sep)[0] ?? "";
      return !skip.has(first);
    },
  });
  const venv = join(root, ".venv");
  if (existsSync(venv)) await symlink(venv, join(target, ".venv"), "dir").catch(() => undefined);
}

function belongsToStep(items: readonly Evidence[], step: PlanStep): boolean {
  const orderIds = new Set((step.subagents ?? []).map((order) => order.id));
  return items.some((item) => item.stepId === step.id || (item.workOrderId !== undefined && orderIds.has(item.workOrderId)));
}

async function checkSupplementalContent(
  expectations: readonly FileExpectation[],
  roots: readonly (string | undefined)[],
): Promise<string[]> {
  const failures: string[] = [];
  for (const expectation of expectations) {
    const candidates: string[] = [];
    if (isAbsolute(expectation.path)) candidates.push(expectation.path);
    for (const root of roots) {
      if (root === undefined) continue;
      candidates.push(resolve(root, expectation.path));
    }
    let checked = false;
    let problem: string | undefined;
    for (const candidate of candidates) {
      const safe = await verifiedPathInRoots(candidate, roots);
      if (safe === undefined) continue;
      try {
        if (!(await stat(safe)).isFile()) continue;
      } catch {
        continue;
      }
      checked = true;
      const contents = await readFile(safe, "utf8");
      const missing = expectation.mustContain.filter((needle) => !contents.includes(needle));
      if (missing.length > 0) problem = `"${expectation.path}" is missing required content: ${missing.map((item) => `"${item}"`).join(", ")}`;
      break;
    }
    if (!checked || problem !== undefined) {
      failures.push(problem ?? `"${expectation.path}" named in a content criterion was not found on disk`);
    }
  }
  return failures;
}

const CONDITIONAL_CRITERION = /若|如果|否则|可启动时|无法启动|\bif\b|\botherwise\b/i;
const PROSE_LIBRARIES = new Set(["three.js", "vue.js", "react.js", "node.js", "next.js", "d3.js", "express.js"]);
const namedCheckReview = (step: PlanStep): string =>
  `${step.title}: named checks require a command name, a write-capable step and an enabled catalog`;

function hasConditionalAlternative(step: PlanStep, path: string, workspacePath?: string): boolean {
  const criteria = step.acceptanceCriteria.map((text) => ({
    conditional: CONDITIONAL_CRITERION.test(text),
    paths: [...(text.match(/[\w@./\\-]+\.[a-z][\w-]*/gi) ?? [])],
  }));
  const matching = criteria.filter((criterion) => criterion.paths.includes(path));
  if (criteria.length < 2 || matching.length === 0 || matching.some((criterion) => !criterion.conditional)) return false;
  const roots = [step.sourceWorkspace, workspacePath, ...(step.scopes ?? [])
    .filter((scope) => scope.domain === "files" && scope.access === "write").map((scope) => scope.resource)];
  return criteria.some((criterion) => !matching.includes(criterion) && criterion.paths.some((alternate) =>
    roots.some((root) => {
      if (!root) return false;
      const candidate = resolve(root, alternate);
      const canonicalRoot = canonicalReal(root);
      const canonicalCandidate = canonicalReal(candidate);
      return canonicalRoot !== canonicalCandidate && insideRoot(canonicalRoot, canonicalCandidate) && existsSync(candidate);
    }),
  ));
}

function filterFalseFileDeliverableFailures(
  base: VerificationResult,
  steps: readonly PlanStep[],
  workspacePath?: string,
): VerificationResult {
  const prefix = /^Verification failed\.\s*/i;
  const segments = base.summary.replace(prefix, "").split("; ");
  let currentStep: PlanStep | undefined;
  const remaining = segments.filter((segment) => {
    const owner = steps.reduce<PlanStep | undefined>((match, step) =>
      segment.startsWith(`${step.title}: `) && (!match || step.title.length > match.title.length) ? step : match,
    undefined);
    if (owner) currentStep = owner;
    if (!currentStep) return true;
    const complaint = owner ? segment.slice(owner.title.length + 2) : segment;
    const missing = /^"([^"]+)" was promised but does not exist on disk\.?$/.exec(complaint)?.[1];
    const directory = /^"([^"]+)" is a directory, not a promised file\.?$/.exec(complaint)?.[1];
    const mentions = (path: string) => currentStep?.acceptanceCriteria.some((criterion) =>
      criterion.toLowerCase().includes(path.toLowerCase()));
    if (missing !== undefined) {
      if (currentStep.risk === "read_only") return false;
      const name = missing.split(/[/\\]/).at(-1)?.toLowerCase() ?? "";
      if (!mentions(missing) && PROSE_LIBRARIES.has(name)) return false;
      return !hasConditionalAlternative(currentStep, missing, workspacePath);
    }
    return directory === undefined || mentions(directory) || !(/^\/Applications(?:\/|$)/.test(directory) || /\.app(?:\/|$)/i.test(directory));
  });
  if (remaining.length === segments.length) return base;
  if (remaining.length > 0) return { ...base, summary: `Verification failed. ${remaining.join("; ")}` };
  return { ...base, passed: true, summary: "Base checks passed after filtering non-deliverable prose references.", createdAt: new Date().toISOString() };
}

export class BugDeliveryVerifier implements Verifier {
  readonly #inner: Verifier;
  readonly #options: BugDeliveryVerifierOptions;

  constructor(inner: Verifier, options: BugDeliveryVerifierOptions = {}) {
    this.#inner = inner;
    this.#options = options;
  }

  async verify(input: Parameters<Verifier["verify"]>[0]): Promise<VerificationResult> {
    let base = await this.#inner.verify(input);
    if (!base.passed && !base.needsReview) {
      base = filterFalseFileDeliverableFailures(base, input.plan.steps, this.#options.workspacePath);
    }
    const objective = input.task?.objective ?? "";
    const canResolveNamedCheckReview = (step: PlanStep): boolean =>
      hasExplicitOwnerCheck(step) && stepRequiresReproductionProof(step, objective)
      && step.acceptanceCriteria.filter((criterion) => /^\s*Approved check\b/i.test(criterion)).length === 1
      && step.acceptanceCriteria.some((criterion) => approvedCheckName(criterion) === "test");
    if (!base.passed && (!base.needsReview || !base.unverifiedCriteria?.some((criterion) =>
      input.plan.steps.filter((step) => namedCheckReview(step) === criterion).length === 1
      && input.plan.steps.some((step) => namedCheckReview(step) === criterion && canResolveNamedCheckReview(step)),
    ))) return base;
    const unverified = new Set(base.unverifiedCriteria ?? []);
    const failures: string[] = [];
    const replayNotes: string[] = [];

    for (const step of input.plan.steps) {
      const already = extractFileRequirements(step).flatMap((requirement) => requirement.anyOf.flat()).map((item) => item.path);
      const supplemental = supplementalContentExpectations(step.acceptanceCriteria, already);
      if (supplemental.length > 0) {
        const roots = step.sourceWorkspace !== undefined
          ? [step.sourceWorkspace]
          : [this.#options.workspacePath, ...(step.scopes ?? []).filter((scope) => scope.domain === "files" && scope.access !== "read").map((scope) => scope.resource)];
        failures.push(...await checkSupplementalContent(supplemental, roots));
      }

      if (stepRequiresReproductionProof(step, objective)) {
        const problem = await this.#verifyReproduction(step, input);
        if (problem.kind === "ok") {
          replayNotes.push(`${step.title}: ${problem.detail}`);
          if (problem.detail.startsWith("reproduction verified red-to-green") && canResolveNamedCheckReview(step)
            && input.plan.steps.filter((candidate) => candidate.title === step.title).length === 1) {
            unverified.delete(namedCheckReview(step));
          }
        } else if (problem.kind === "review") unverified.add(`${step.title}: ${problem.detail}`);
        else failures.push(`${step.title}: ${problem.detail}`);
      }
    }

    if (failures.length > 0) {
      return {
        runId: input.run.id,
        passed: false,
        summary: `Verification failed. ${failures.join("; ")}`,
        checkedEvidenceIds: base.checkedEvidenceIds,
        createdAt: new Date().toISOString(),
      };
    }
    if (unverified.size > 0) {
      return {
        runId: input.run.id,
        passed: false,
        needsReview: true,
        unverifiedCriteria: [...unverified],
        summary: `${base.summary} Additional verification needs owner review: ${[...unverified].join("; ")}`.trim(),
        checkedEvidenceIds: base.checkedEvidenceIds,
        createdAt: new Date().toISOString(),
      };
    }
    if (replayNotes.length > 0) {
      if (base.needsReview) {
        return {
          runId: base.runId,
          passed: true,
          summary: `Base evidence checks passed. ${replayNotes.join("; ")}`,
          checkedEvidenceIds: base.checkedEvidenceIds,
          createdAt: new Date().toISOString(),
        };
      }
      return { ...base, summary: `${base.summary} ${replayNotes.join("; ")}` };
    }
    return base;
  }

  async #verifyReproduction(
    step: PlanStep,
    input: Parameters<Verifier["verify"]>[0],
  ): Promise<{ kind: "ok" | "review" | "fail"; detail: string }> {
    if (!step.sourceWorkspace?.trim()) return { kind: "review", detail: "step has no sourceWorkspace" };
    const root = canonicalReal(step.sourceWorkspace);
    if (!belongsToStep(input.evidence, step)) {
      return { kind: "review", detail: "bug-fix delivery produced no step evidence" };
    }
    const looks = this.#options.looksLikeTestProject ?? defaultLooksLikeTestProject;
    if (!(await looks(root))) return { kind: "ok", detail: "not a test-bearing project; base verification applied" };
    if (this.#options.dataDirectory === undefined || !FileHistory.exists(this.#options.dataDirectory)) {
      return { kind: "review", detail: "no recorded file history is available to prove the bug was reproduced before the fix" };
    }
    const history = new FileHistory(this.#options.dataDirectory, true);
    try {
      const doneWrites = history.records(input.run.id).filter((record) => record.status === "done" && record.action === "write");
      if (doneWrites.length === 0) {
        return { kind: "review", detail: "no recorded file writes in this Run; a source bug fix must modify source files" };
      }
      const byPath = new Map<string, typeof doneWrites>();
      for (const record of doneWrites) {
        const path = canonicalReal(record.path);
        const group = byPath.get(path) ?? [];
        group.push({ ...record, path });
        byPath.set(path, group);
      }
      const sourcePaths: string[] = [];
      const newTestPaths: string[] = [];
      const modifiedExistingTests: string[] = [];
      for (const [absPath, group] of byPath) {
        if (!insideRoot(root, absPath)) continue;
        const rel = relative(root, absPath).split(sep).join("/");
        if (isTestRelativePath(rel)) {
          if (group[0]!.beforeHash !== null) {
            modifiedExistingTests.push(rel);
            continue;
          }
          const current = await readFile(absPath, "utf8").catch(() => undefined);
          const expected = history.contents(group.at(-1)!.afterHash)?.toString("utf8");
          if (current === undefined || current !== expected) {
            return { kind: "fail", detail: `new reproduction test ${rel} was deleted or altered after its recorded write` };
          }
          newTestPaths.push(rel);
        } else {
          sourcePaths.push(absPath);
        }
      }
      if (modifiedExistingTests.length > 0) {
        return { kind: "fail", detail: `pre-existing test file(s) were modified: ${modifiedExistingTests.join(", ")}` };
      }
      if (sourcePaths.length === 0) {
        return { kind: "review", detail: "bug-fix Run did not record any non-test source file change" };
      }
      if (newTestPaths.length === 0) {
        return { kind: "review", detail: "bug-fix Run added no new reproduction test file; Approved check on pre-existing tests alone does not prove the reported bug is fixed" };
      }
      const sortedTests = newTestPaths.sort().slice(0, MAX_TEST_FILES);
      const runnerName = sortedTests[0]!.endsWith(".py") ? "pytest" as const : "node" as const;

      const replayBase = await mkdtemp(join(tmpdir(), "clone-bug-replay-"));
      try {
        const beforeDir = join(replayBase, "before");
        const afterDir = join(replayBase, "after");
        await copyForReplay(root, beforeDir);
        await copyForReplay(root, afterDir);

        let revertedCount = 0;
        for (const absPath of sourcePaths) {
          const rel = relative(root, absPath);
          const chain = byPath.get(absPath)!;
          const beforeBytes = history.contents(chain[0]!.beforeHash);
          const dest = join(beforeDir, rel);
          if (beforeBytes === null) await rm(dest, { force: true });
          else {
            await mkdir(dirname(dest), { recursive: true });
            await writeFile(dest, beforeBytes);
          }
          revertedCount += 1;
        }
        if (revertedCount === 0) {
          return { kind: "review", detail: "unable to reconstruct pre-run source state for counterfactual replay" };
        }
        if (existsSync(join(root, ".git"))) {
          const untracked = spawnSync("git", ["-C", root, "ls-files", "--others", "--exclude-standard", "-z"], {
            encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH ?? "" },
          });
          if (untracked.status !== 0) return { kind: "review", detail: "unable to list untracked files for pre-fix replay" };
          const replayRoot = canonicalReal(beforeDir);
          for (const rel of untracked.stdout.split("\0")) {
            if (!rel || isAbsolute(rel) || rel.split(/[/\\]/).includes("..") || isTestRelativePath(rel)) continue;
            const dest = join(beforeDir, rel);
            if (insideRoot(beforeDir, dest) && insideRoot(replayRoot, canonicalReal(dirname(dest)))) {
              await rm(dest, { force: true }).catch(() => undefined);
            }
          }
        }
        for (const rel of sortedTests) {
          const live = await readFile(join(root, rel));
          const destBefore = join(beforeDir, rel);
          const destAfter = join(afterDir, rel);
          await mkdir(dirname(destBefore), { recursive: true });
          await mkdir(dirname(destAfter), { recursive: true });
          await writeFile(destBefore, live);
          await writeFile(destAfter, live);
        }

        const runner = this.#options.runner ?? defaultRunner;
        const beforeResult = await runner(testCommandFor(root, sortedTests), beforeDir, REPLAY_TIMEOUT_MS);
        const beforeClass = classifyTestRun(beforeResult, runnerName);
        if (beforeClass !== "assertion-fail") {
          return {
            kind: "review",
            detail: beforeClass === "pass"
              ? `new reproduction test(s) (${sortedTests.join(", ")}) also pass on pre-fix source, so they do not reproduce the reported bug`
              : `new reproduction test(s) failed on pre-fix source with a syntax/import/collection error rather than an assertion failure (exit ${beforeResult.code})`,
          };
        }
        const afterResult = await runner(testCommandFor(root, sortedTests), afterDir, REPLAY_TIMEOUT_MS);
        if (afterResult.code !== 0) {
          const tail = afterResult.output.split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 300);
          return {
            kind: "fail",
            detail: `new reproduction test(s) (${sortedTests.join(", ")}) still fail against post-fix source (exit ${afterResult.code}): ${tail}`,
          };
        }
        const note = `reproduction verified red-to-green on ${sortedTests.join(", ")}`;
        if (hasExplicitOwnerCheck(step)) return { kind: "ok", detail: note };
        // Self-graded tests alone do not prove the full business contract: hold
        // delivery in waiting_review with diff + one-click accept/reject-and-undo.
        // 仅凭自建测试通过不足以证明完整业务契约：保持在 `waiting_review`，提供差异与一键验收/驳回撤销。
        return { kind: "review", detail: `${note}, and Approved check passed, but no owner-specified independent test covers this bug; review the diff and accept, or reject and undo` };
      } finally {
        await rm(replayBase, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      history.close();
    }
  }
}
