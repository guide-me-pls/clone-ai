/**
 * Regression: the git reads of recent_file_changes must not share one fixed limit.
 *
 * Before the fix every git read of a repository was given 4000 ms and its
 * failure was swallowed, so on a loaded machine the branch, the uncommitted
 * changes or the commits vanished from the report. The first read gets the
 * ceiling because nothing has been measured yet; the later two reads get a
 * limit derived from the first read's duration, and a first read that is
 * abandoned by its limit stops the report.
 *
 * 回归：recent_file_changes 的 git 读取不能共用一个固定上限。
 *
 * 修复前，对仓库的每次 git 读取都只有 4000 ms，且失败被吞掉，所以在负载高的机器上报
 * 告会丢掉分支、未提交改动或提交。第一次读取拿到上限值，因为还没有任何测量；后两次
 * 读取的上限由第一次读取的耗时推出；第一次读取若被上限终止，则停止生成报告。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import * as recentChanges from "../../src/main-agent/tools/recent-changes.ts";

const exec = promisify(execFile);
const { collectFolderReport } = recentChanges;

/** Write one fake `git` executable whose delay is made in-process by perl. 写一个假的 `git` 可执行文件，延迟由 perl 在同一进程内制造。 */
async function fakeGit(prefix: string, revParseSeconds: string, statusSeconds: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const script = [
    "#!/bin/sh",
    'case "$*" in',
    `  *"rev-parse --abbrev-ref HEAD"*) /usr/bin/perl -e 'select(undef, undef, undef, ${revParseSeconds})' ;;`,
    `  *"status --porcelain=v1"*) /usr/bin/perl -e 'select(undef, undef, undef, ${statusSeconds})' ;;`,
    "esac",
    'exec /usr/bin/git "$@"',
    "",
  ].join("\n");
  const path = join(directory, "git");
  await writeFile(path, script, "utf8");
  await chmod(path, 0o755);
  return directory;
}

test("the limit of a later git read follows the first read, and a stuck first read stops the report", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "clone-regression-gitlm-home-"));
  const quick = await fakeGit("clone-regression-gitlm-quick-", "0.05", "0.05");
  const stuck = await fakeGit("clone-regression-gitlm-stuck-", "60", "0.05");
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(quick, { recursive: true, force: true });
    await rm(stuck, { recursive: true, force: true });
  });

  const work = join(home, "work");
  const repo = join(work, "knowledge_base");
  await mkdir(repo, { recursive: true });
  let branch = "";
  try {
    await exec("git", ["init", "-q", repo]);
    await exec("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    await exec("git", ["-C", repo, "config", "user.name", "test"]);
    await writeFile(join(repo, "README.md"), "# 知识库", "utf8");
    await exec("git", ["-C", repo, "add", "README.md"]);
    await exec("git", ["-C", repo, "commit", "-q", "-m", "first"]);
    await writeFile(join(repo, "README.md"), "# 知识库\n\n改动", "utf8");
    branch = (await exec("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  } catch {
    t.skip("git is not available");
    return;
  }

  const savedPath = process.env.PATH ?? "";
  t.after(() => {
    process.env.PATH = savedPath;
  });
  const since = new Date(Date.now() - 24 * 3_600_000);

  process.env.PATH = `${quick}:${savedPath}`;
  const limited = await collectFolderReport(work, {
    since,
    limit: 20,
    home,
    gitLimits: { floorMs: 20, multipleMs: 256, ceilingMs: 30_000 },
  } as never);
  assert.equal(limited.repos.length, 1, JSON.stringify(limited.repos));
  assert.equal(limited.repos[0].error, undefined, JSON.stringify(limited.repos));
  assert.equal(limited.repos[0].branch, branch, JSON.stringify(limited.repos));
  assert.ok(
    limited.repos[0].status.some((line) => line.includes("README.md")),
    JSON.stringify(limited.repos),
  );

  process.env.PATH = `${quick}:${savedPath}`;
  const pinnedToFloor = await collectFolderReport(work, {
    since,
    limit: 20,
    home,
    gitLimits: { floorMs: 20, multipleMs: 0, ceilingMs: 30_000 },
  } as never);
  assert.equal(pinnedToFloor.repos.length, 1, JSON.stringify(pinnedToFloor.repos));
  assert.equal(pinnedToFloor.repos[0].error, undefined, JSON.stringify(pinnedToFloor.repos));
  assert.equal(pinnedToFloor.repos[0].branch, branch, JSON.stringify(pinnedToFloor.repos));
  assert.deepEqual(pinnedToFloor.repos[0].status, [], JSON.stringify(pinnedToFloor.repos));

  process.env.PATH = `${stuck}:${savedPath}`;
  const abandoned = await collectFolderReport(work, {
    since,
    limit: 20,
    home,
    gitLimits: { floorMs: 20, multipleMs: 256, ceilingMs: 100 },
  } as never);
  assert.equal(abandoned.repos.length, 1, JSON.stringify(abandoned.repos));
  assert.equal(abandoned.repos[0].error, "git could not read this repository", JSON.stringify(abandoned.repos));
  assert.equal(abandoned.repos[0].branch, undefined, JSON.stringify(abandoned.repos));
  assert.deepEqual(abandoned.repos[0].status, [], JSON.stringify(abandoned.repos));
  assert.deepEqual(abandoned.repos[0].commits, [], JSON.stringify(abandoned.repos));
});
