/**
 * Isolated git worktrees created by the personal agent for source edits.
 *
 * The owner's checkout stays untouched. Each task gets its own linked worktree
 * and `clone-agent/...` branch under the clone home, so changes can be reviewed
 * with git diff and the original branch can keep moving independently.
 *
 * 个人 Agent 为源码修改创建的隔离 git worktree。
 *
 * 所有者的检出保持不变。每个任务在 clone home 下获得独立的 linked worktree 与
 * `clone-agent/...` 分支，改动可用 git diff 复核，原分支也能继续演进。
 */
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, stat, symlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { canonicalPath, isForbiddenPath, pathWithin } from "../authority/scope.ts";
import { createJournalStore } from "./sqlite-journal.ts";

const execFileAsync = promisify(execFile);

export const AGENT_WORKSPACE_DIRECTORY = "isolated-workspaces";
export const AGENT_WORKSPACE_BRANCH_PREFIX = "clone-agent/";
const DEPENDENCY_DIRECTORIES = ["node_modules", ".venv", "venv"] as const;

export interface GitCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type AgentWorkspaceGit = (args: readonly string[], cwd: string) => Promise<GitCommandResult>;

export interface AgentWorkspace {
  /** Original repository root. 原始仓库根目录。 */
  projectRoot: string;
  /** Isolated checkout where edits belong. 改动所在的隔离检出。 */
  workspacePath: string;
  /** Branch created for this task. 本次任务创建的分支。 */
  branch: string;
  /** Commit the worktree started from. 工作树起始提交。 */
  baseCommit: string;
  /** When the worktree was created. 工作树创建时间。 */
  createdAt: string;
}

export interface CreateAgentWorkspaceOptions {
  dataDirectory: string;
  projectRoot: string;
  label?: string;
  now?: Date;
  home?: string;
  git?: AgentWorkspaceGit;
}

export interface RegisteredAgentWorkspace {
  workspacePath: string;
  branch: string;
  gitDirectory: string;
}

/** The one root that owns agent-created worktrees. 存放 Agent 创建工作树的唯一根目录。 */
export function agentWorkspacesRoot(dataDirectory: string, home = homedir()): string {
  return canonicalPath(join(dataDirectory, AGENT_WORKSPACE_DIRECTORY), home);
}

async function defaultGit(args: readonly string[], cwd: string): Promise<GitCommandResult> {
  try {
    const result = await execFileAsync(
      "git",
      ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", ...args],
      { cwd, encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    return { code: 0, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  } catch (error: unknown) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? (error instanceof Error ? error.message : String(error))),
    };
  }
}

function safeSlug(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .replace(/-+/g, "-")
    .slice(0, 48);
  return slug.length === 0 ? "project" : slug;
}

function safePath(root: string, ...parts: string[]): string {
  const candidate = resolve(root, ...parts);
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("The isolated workspace path escapes its allowed root.");
  }
  return candidate;
}

async function assertDirectory(path: string, message: string): Promise<void> {
  try {
    if ((await stat(path)).isDirectory()) return;
  } catch {
    // Fall through to the named refusal. 继续执行下面的具名拒绝。
  }
  throw new Error(message);
}

async function resolveGitRoot(projectRoot: string, git: AgentWorkspaceGit): Promise<string> {
  const result = await git(["rev-parse", "--show-toplevel"], projectRoot);
  if (result.code !== 0 || result.stdout.trim().length === 0) {
    throw new Error(`${projectRoot} is not a readable git repository.`);
  }
  const actual = await realpath(result.stdout.trim());
  if (actual !== projectRoot) {
    throw new Error(`${projectRoot} is not the root of its git repository (the root is ${actual}).`);
  }
  return actual;
}

/**
 * Create a durable linked worktree and branch for one task.
 * 为一次任务创建持久化的 linked worktree 和分支。
 */
export async function createAgentWorkspace(options: CreateAgentWorkspaceOptions): Promise<AgentWorkspace> {
  const home = options.home ?? homedir();
  const git = options.git ?? defaultGit;
  const dataDirectory = canonicalPath(options.dataDirectory, home);
  const projectRoot = canonicalPath(options.projectRoot, home);
  if (isForbiddenPath(projectRoot, home)) {
    throw new Error("An isolated workspace cannot be created from a protected location.");
  }
  await assertDirectory(projectRoot, "The project root does not exist or is not a directory.");
  await resolveGitRoot(projectRoot, git);

  const head = await git(["rev-parse", "--verify", "HEAD"], projectRoot);
  const baseCommit = head.stdout.trim();
  if (head.code !== 0 || baseCommit.length === 0) {
    throw new Error("The repository has no committed HEAD to branch from.");
  }

  const workspacesRoot = agentWorkspacesRoot(dataDirectory, home);
  if (pathWithin(projectRoot, workspacesRoot) || pathWithin(workspacesRoot, projectRoot)) {
    throw new Error("The agent workspace root must be outside the project checkout.");
  }
  if (isForbiddenPath(workspacesRoot, home)) {
    throw new Error("The clone home's isolated workspace root is protected and cannot be used.");
  }
  await mkdir(workspacesRoot, { recursive: true });

  const now = options.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new Error("The workspace clock is invalid.");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const slug = safeSlug(options.label ?? basename(projectRoot));
  const suffix = randomBytes(3).toString("hex");
  const workspacePath = safePath(workspacesRoot, `${slug}-${stamp}-${suffix}`);
  const branch = `${AGENT_WORKSPACE_BRANCH_PREFIX}${slug}-${stamp}-${suffix}`;
  try {
    await lstat(workspacePath);
    throw new Error(`The isolated workspace path already exists: ${workspacePath}`);
  } catch (error: unknown) {
    if (typeof error !== "object" || error === null || (error as { code?: unknown }).code !== "ENOENT") throw error;
  }

  const added = await git(["worktree", "add", "-b", branch, workspacePath, baseCommit], projectRoot);
  if (added.code !== 0) {
    throw new Error(`git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
  }

  await copyUntrackedInputs(projectRoot, workspacePath, git);
  await linkIgnoredDependencies(projectRoot, workspacePath, git);
  return {
    projectRoot,
    workspacePath: await realpath(workspacePath),
    branch,
    baseCommit,
    createdAt: now.toISOString(),
  };
}

/**
 * Copy untracked, non-ignored regular files from the owner checkout so the
 * worktree has the same visible inputs without copying generated trees.
 * 复制所有者检出中未跟踪且未忽略的普通文件，让工作树拥有同样的可见输入，而不复制生成目录。
 */
async function copyUntrackedInputs(projectRoot: string, workspacePath: string, git: AgentWorkspaceGit): Promise<void> {
  const listed = await git(["ls-files", "--others", "--exclude-standard", "-z"], projectRoot);
  if (listed.code !== 0) return;
  for (const relativePath of listed.stdout.split("\0")) {
    if (relativePath.length === 0) continue;
    const source = safePath(projectRoot, ...relativePath.split("/"));
    let info;
    try {
      info = lstatSync(source);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    const target = safePath(workspacePath, ...relativePath.split("/"));
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target);
    } catch {
      // A file that vanished between listing and copying is simply absent.
      // 在列出与复制之间消失的文件保持缺失即可。
    }
  }
}

/**
 * Link ignored dependency directories read-only in practice. The worker path
 * gate resolves real targets, so writes through a link still leave the
 * workspace and are refused.
 * 以只读用途链接被忽略的依赖目录。Worker 路径闸门会解析真实目标，因此穿过链接的写入仍会
 * 落到工作区之外并被拒绝。
 */
async function linkIgnoredDependencies(projectRoot: string, workspacePath: string, git: AgentWorkspaceGit): Promise<void> {
  for (const name of DEPENDENCY_DIRECTORIES) {
    const source = join(projectRoot, name);
    let info;
    try {
      info = await lstat(source);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    const ignored = await git(["check-ignore", "-q", "--", name], projectRoot);
    if (ignored.code !== 0) continue;
    const target = join(workspacePath, name);
    try {
      await lstat(target);
      continue;
    } catch {
      // The dependency directory is absent from the fresh worktree. 新工作树中还没有该依赖目录。
    }
    try {
      await symlink(source, target, "dir");
    } catch {
      // Linking is an optimization for test execution, not a requirement for editing.
      // 链接只是让测试可运行的优化，不是编辑源码的前提。
    }
  }
}

/**
 * Return the linked worktree metadata only when `candidate` is a real
 * `clone-agent/` worktree inside the clone home's workspace root.
 * 仅当 `candidate` 是 clone home 工作区根目录中真实的 `clone-agent/` linked worktree 时，
 * 才返回它的工作树信息。
 */
export async function registeredAgentWorkspace(
  dataDirectory: string,
  candidate: string,
  home = homedir(),
): Promise<RegisteredAgentWorkspace | undefined> {
  if (!isAbsolute(candidate)) return undefined;
  const root = agentWorkspacesRoot(dataDirectory, home);
  const workspacePath = canonicalPath(candidate, home);
  if (workspacePath === root || !pathWithin(root, workspacePath) || isForbiddenPath(workspacePath, home)) return undefined;
  let gitFile;
  try {
    gitFile = await lstat(join(workspacePath, ".git"));
    if (!gitFile.isFile() || gitFile.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  let source: string;
  try {
    source = await readFile(join(workspacePath, ".git"), "utf8");
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)\s*$/m.exec(source);
  if (match === null) return undefined;
  const linked = isAbsolute(match[1]!) ? resolve(match[1]!) : resolve(workspacePath, match[1]!);
  let gitDirectory: string;
  try {
    gitDirectory = await realpath(linked);
    if (!(await stat(gitDirectory)).isDirectory()) return undefined;
    const back = (await readFile(join(gitDirectory, "gitdir"), "utf8")).trim();
    const expectedGitFile = await realpath(join(workspacePath, ".git"));
    const actualBack = await realpath(isAbsolute(back) ? back : resolve(gitDirectory, back));
    if (actualBack !== expectedGitFile) return undefined;
  } catch {
    return undefined;
  }
  let head: string;
  try {
    head = (await readFile(join(gitDirectory, "HEAD"), "utf8")).trim();
  } catch {
    return undefined;
  }
  const branchRef = "ref: refs/heads/";
  if (!head.startsWith(branchRef)) return undefined;
  const branch = head.slice(branchRef.length);
  if (!branch.startsWith(AGENT_WORKSPACE_BRANCH_PREFIX)) return undefined;
  return { workspacePath, branch, gitDirectory };
}

/** True when the path is a registered agent worktree. 路径是已登记的 Agent 工作树时为真。 */
export async function isAgentWorkspace(dataDirectory: string, candidate: string, home = homedir()): Promise<boolean> {
  return (await registeredAgentWorkspace(dataDirectory, candidate, home)) !== undefined;
}

/** Record a created worktree in the clone's audit journal. 把创建工作树的事实写入 clone 审计 Journal。 */
export async function recordAgentWorkspaceCreated(dataDirectory: string, workspace: AgentWorkspace): Promise<void> {
  const journal = createJournalStore(dataDirectory);
  try {
    await journal.append({
      type: "workspace.agent_created",
      payload: { ...workspace },
    });
  } finally {
    (journal as { close?: () => void }).close?.();
  }
}

/**
 * Remove a worktree created for a task. The branch is deleted only when the
 * caller explicitly requests it.
 * 删除为任务创建的工作树。只有调用方明确要求时才删除分支。
 */
export async function discardAgentWorkspace(
  workspace: Pick<AgentWorkspace, "projectRoot" | "workspacePath" | "branch">,
  options: { deleteBranch?: boolean; git?: AgentWorkspaceGit } = {},
): Promise<void> {
  const git = options.git ?? defaultGit;
  await git(["worktree", "remove", "--force", workspace.workspacePath], workspace.projectRoot);
  if (options.deleteBranch === true) {
    await git(["branch", "-D", workspace.branch], workspace.projectRoot);
  }
}
