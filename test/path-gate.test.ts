import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { decideTool } from "../src/workers/native-agent-worker.ts";
import { resolveGrants } from "../src/authority/path-gateway.ts";
import { buildSeatbeltProfile } from "../src/authority/seatbelt.ts";
import { agentExecSandboxProfile } from "../src/integrations/agent-exec-mcp.ts";
import { isForbiddenPath } from "../src/authority/scope.ts";
import { JsonWorkspaceCheckpointStore } from "../src/core/workspace-evidence.ts";

/**
 * The path gate, tested against what the filesystem actually does.
 *
 * Every case here was a real bypass before: a symlink was inside the workspace
 * by name and outside by effect, a read grant authorized a write, a grant on an
 * ancestor handed over a protected root, and the protected-root comparison was
 * case-sensitive on a case-insensitive volume.
 *
 * 路径闸门，按文件系统的实际行为测试。
 *
 * 这里每个用例此前都是真实绕过：符号链接名字在内、效果在外；读授权能授权写；
 * 祖先授权连带交出受保护根；受保护根比较在不区分大小写的卷上区分大小写。
 */
async function scratch(t: TestContext): Promise<{ workspace: string; outside: string }> {
  const root = await mkdtemp(join(tmpdir(), "clone-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), "outside data", "utf8");
  return { workspace: realpathSync(workspace), outside: realpathSync(outside) };
}

function grants(workspace: string): { readRoots: string[]; writeRoots: string[]; network: boolean } {
  return { readRoots: [workspace], writeRoots: [workspace], network: false };
}

test("a symlink inside the workspace that points outside is readable, but never writable", async (t) => {
  const { workspace, outside } = await scratch(t);
  await symlink(outside, join(workspace, "link"));
  // Reads are machine-wide; the symlink is a read target like any other. A
  // write through the same link is outside the write roots and stays refused.
  // 读取覆盖整机；该符号链接与其他读取目标一样。经由同一链接的写入落在写入根之外，仍被拒绝。
  assert.equal(decideTool({ risk: "read", grants: grants(workspace), workspace, path: "link/secret.txt" }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants: grants(workspace), workspace, path: "link/new.txt" }).allowed, false);
  // The same path written directly is still allowed. 直接写同一位置的路径仍然放行。
  await writeFile(join(workspace, "inside.txt"), "ok", "utf8");
  assert.equal(decideTool({ risk: "read", grants: grants(workspace), workspace, path: "inside.txt" }).allowed, true);
});

test("a read outside the workspace needs no scope, while a write still does", async (t) => {
  const { workspace, outside } = await scratch(t);
  assert.equal(decideTool({ risk: "read", grants: grants(workspace), workspace, path: join(outside, "secret.txt") }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants: grants(workspace), workspace, path: join(outside, "new.txt") }).allowed, false);
  // A write root granted by the Kernel admits the same path. Kernel 授权的写入根会放行同一路径。
  const granted = { ...grants(workspace), writeRoots: [workspace, outside] };
  assert.equal(decideTool({ risk: "write", grants: granted, workspace, path: join(outside, "new.txt") }).allowed, true);
});

test("the workspace is not a write root unless the Kernel owns the tree", async (t) => {
  const { workspace, outside } = await scratch(t);
  const plain = resolveGrants([], { workspace });
  assert.deepEqual(plain.writeRoots, [], "the live workspace must not be granted implicitly");
  assert.equal(decideTool({ risk: "write", grants: plain, workspace, path: "inside.txt" }).allowed, false);

  // The isolated sandbox copy is the one workspace the Kernel may grant.
  // 隔离沙箱副本是 Kernel 唯一可以直接授权的工作区。
  const owned = resolveGrants([], { workspace, includeWorkspace: true });
  assert.equal(decideTool({ risk: "write", grants: owned, workspace, path: "inside.txt" }).allowed, true);

  const scoped = resolveGrants([{ domain: "files", resource: workspace, access: "write" }], { workspace });
  assert.equal(decideTool({ risk: "write", grants: scoped, workspace, path: "inside.txt" }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants: scoped, workspace, path: ".git/config" }).allowed, false);

  const external = resolveGrants([{ domain: "files", resource: outside, access: "write" }], { workspace });
  assert.equal(decideTool({ risk: "write", grants: external, workspace, path: join(outside, ".git/config") }).allowed, false);
});

test("a read at a protected location is refused even without a workspace boundary", async (t) => {
  const { workspace } = await scratch(t);
  const home = await mkdtemp(join(tmpdir(), "clone-gate-home-read-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_ed25519"), "key", "utf8");
  const decision = decideTool({ risk: "read", grants: grants(workspace), workspace, path: join(home, ".ssh", "id_ed25519"), home });
  assert.equal(decision.allowed, false);
  assert.match(decision.allowed === false ? decision.reason : "", /protected location/);
});

test("a read grant does not authorize a write, while write implies read", async (t) => {
  const { workspace } = await scratch(t);
  const readOnly = { readRoots: [workspace], writeRoots: [] as string[], network: false };
  assert.equal(decideTool({ risk: "read", grants: readOnly, workspace, path: "a.txt" }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants: readOnly, workspace, path: "a.txt" }).allowed, false);
  const writeOnly = { readRoots: [] as string[], writeRoots: [workspace], network: false };
  assert.equal(decideTool({ risk: "read", grants: writeOnly, workspace, path: "a.txt" }).allowed, true);
});

test("a grant on an ancestor of a protected root is refused", async (t) => {
  const { workspace } = await scratch(t);
  const home = await mkdtemp(join(tmpdir(), "clone-gate-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "Library", "Keychains"), { recursive: true });
  const resolved = resolveGrants(
    [{ domain: "files", resource: join(home, "Library"), access: "read" }],
    { workspace, home },
  );
  assert.equal(resolved.readRoots.length, 0, "the ancestor grant must be dropped");
  assert.match(resolved.dropped[0]?.reason ?? "", /protected location/);
  // A specific folder that contains no protected root is still granted. 不含受保护根的具体目录仍会被授权。
  const specific = resolveGrants(
    [{ domain: "files", resource: join(home, "Library", "Keychains", "notes"), access: "read" }],
    { workspace, home },
  );
  assert.equal(specific.readRoots.length, 0, "a path inside the protected root is still protected");
});

test("全部放行 gives / as a write root, but protected paths stay refused", async (t) => {
  const { workspace, outside } = await scratch(t);
  const home = await mkdtemp(join(tmpdir(), "clone-gate-allow-all-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_ed25519"), "key", "utf8");
  const grants = resolveGrants([], { workspace, home, unrestrictedDomains: ["files"] });
  assert.deepEqual(grants.writeRoots, ["/"]);
  assert.equal(decideTool({ risk: "write", grants, workspace, path: join(outside, "new.txt"), home }).allowed, true);
  const protectedWrite = decideTool({ risk: "write", grants, workspace, path: join(home, ".ssh", "id_ed25519"), home });
  assert.equal(protectedWrite.allowed, false);
  assert.match(protectedWrite.allowed === false ? protectedWrite.reason : "", /protected location/);
  const network = resolveGrants([], { workspace, home, unrestrictedDomains: ["network"] });
  assert.equal(network.network, true);
});

test("the forbidden-root check ignores case on a case-insensitive volume", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "clone-gate-case-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_ed25519"), "key", "utf8");
  assert.equal(isForbiddenPath(join(home, ".ssh", "id_ed25519"), home), true);
  if (process.platform === "darwin" || process.platform === "win32") {
    assert.equal(isForbiddenPath(join(home, ".SSH", "id_ed25519"), home), true);
  }
});

test("an override grants a protected scope and skips the write guards", async (t) => {
  const { workspace } = await scratch(t);
  const home = await mkdtemp(join(tmpdir(), "clone-gate-override-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(home, ".ssh", "config"), "Host x", "utf8");
  const scope = { domain: "files" as const, resource: join(home, ".ssh", "config"), access: "write" as const };
  const grants = resolveGrants([scope], { workspace, home, overrideProtection: true });
  assert.equal(grants.dropped.length, 0);
  assert.equal(grants.writeRoots.length, 1);
  assert.equal(decideTool({ risk: "write", grants, workspace, path: join(home, ".ssh", "config"), home, overrideProtection: true }).allowed, true);
  // Without the override the same grant and write are refused. 没有覆盖时，同样的授权与写入被拒绝。
  const refusedGrant = resolveGrants([scope], { workspace, home });
  assert.equal(refusedGrant.writeRoots.length, 0);
  assert.equal(decideTool({ risk: "write", grants: refusedGrant, workspace, path: join(home, ".ssh", "config"), home }).allowed, false);
  // `.git` follows the same override. `.git` 遵循同一个覆盖。
  const gitGrant = resolveGrants([], { workspace, home, includeWorkspace: true, overrideProtection: true });
  assert.equal(decideTool({ risk: "write", grants: gitGrant, workspace, path: ".git/config", home, overrideProtection: true }).allowed, true);
  assert.equal(decideTool({ risk: "write", grants: gitGrant, workspace, path: ".git/config", home }).allowed, false);
});

test("the clone home is protected except the Kernel's isolated sandbox", async (t) => {
  const { workspace } = await scratch(t);
  const home = await mkdtemp(join(tmpdir(), "clone-gate-clonehome-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".clone"), { recursive: true });
  // Every credential/config file under the clone home is protected, not only
  // the journal and policies: act_auto made a per-file list a live bypass.
  // clone home 下的每个凭据/配置文件都受保护，不只是 Journal 与策略：act_auto
  // 让按文件列举的清单变成了可用的绕过。
  for (const name of ["config.json", "providers.json", "mcp.json", "memory.json", "sessions.json", "agent-exec.json"]) {
    await writeFile(join(home, ".clone", name), "{}", "utf8");
    assert.equal(isForbiddenPath(join(home, ".clone", name), home), true, `${name} must be protected`);
  }
  const protectedGrant = resolveGrants([{ domain: "files", resource: join(home, ".clone", "config.json"), access: "write" }], { workspace, home });
  assert.equal(protectedGrant.writeRoots.length, 0);
  assert.match(protectedGrant.dropped[0]?.reason ?? "", /protected location/);
  const cloneGrant = resolveGrants([{ domain: "files", resource: join(home, ".clone"), access: "write" }], { workspace, home });
  assert.equal(cloneGrant.writeRoots.length, 0, "the whole clone home is not grantable");

  // The isolated sandbox inside it stays usable as the step's workspace.
  // 其中的隔离沙箱仍可作为步骤工作区使用。
  const sandbox = join(home, ".clone", "isolated-workspaces", "run-1");
  await mkdir(sandbox, { recursive: true });
  assert.equal(isForbiddenPath(join(sandbox, "a.txt"), home), false);
  const sandboxGrant = resolveGrants([{ domain: "files", resource: sandbox, access: "write" }], { workspace, home });
  assert.equal(sandboxGrant.dropped.length, 0);
  assert.equal(sandboxGrant.writeRoots.length, 1);
  assert.equal(decideTool({ risk: "read", grants: sandboxGrant, workspace, path: join(sandbox, "a.txt"), home }).allowed, true);
  // Seatbelt's protected deny is last-match; the sandbox re-allow must follow
  // it or the OS sandbox would reject the worker's own workspace.
  // Seatbelt 的受保护拒绝是最后匹配；沙箱的重新放行必须在其之后，否则 OS 沙箱会拒绝
  // Worker 自己的工作区。
  const profile = buildSeatbeltProfile({ grants: sandboxGrant, home });
  assert.ok(profile.lastIndexOf("(allow file-read* file-write*") > profile.lastIndexOf("(deny file-read* file-write*"), "the sandbox allow must come after the protected deny");
  assert.ok(profile.includes(sandbox), "the sandbox path is re-allowed");
});

test("a strict-read profile never emits a filterless read allow, with or without granted roots", () => {
  const home = "/Users/example";
  const noRoots = { readRoots: [] as string[], writeRoots: [] as string[], network: false, dropped: [] };
  const empty = buildSeatbeltProfile({ grants: noRoots, home, strictReads: true });
  // An allow rule only means something with the roots it names. A bare
  // `(allow file-read*)` re-opens nothing on this macOS, but it is the one rule
  // shape that could, so the builder must not emit it when there is nothing to
  // list; the home deny must then be the last read rule before the protected
  // roots.
  // 放行规则只有带上它点名的根才有意义。裸的 `(allow file-read*)` 在本机 macOS 上
  // 什么也放不开，但它正是唯一可能放开一切的规则形态，所以没有可列的根时构造器
  // 绝不能输出它；此时家目录的拒绝必须是受保护根之前的最后一条读取规则。
  assert.equal(empty.split("\n").some((line) => /^\(allow file-read\*\s*\)$/.test(line)), false, "no filterless allow");
  assert.equal(empty.includes(`(deny file-read* (subpath "${home}"))`), true);

  const granted = buildSeatbeltProfile({ grants: { ...noRoots, readRoots: [join(home, "Documents")] }, home, strictReads: true });
  const allow = `(allow file-read* (subpath "${join(home, "Documents")}"))`;
  // With a root to name, the allow is emitted and follows the home deny, so
  // last-match resolution keeps the granted folder readable.
  // 有点名的根时才会输出放行规则，且它在家目录拒绝之后，按最后匹配规则授予的目录仍可读。
  assert.equal(granted.includes(allow), true);
  assert.ok(granted.indexOf(allow) > granted.indexOf(`(deny file-read* (subpath "${home}"))`));
});

test("the production Seatbelt profile never carries a pathless write allow", async (t) => {
  // A pathless `(allow file-write*)` is not inert: measured under
  // `/usr/bin/sandbox-exec` on macOS 27.0.1, a profile built with no write
  // roots let a command create a file in the owner's home. The builder no
  // longer emits that line (`test/regression/seatbelt-no-write-roots.test.ts`
  // holds it); this is the second guard, on the callers. Every profile
  // production builds is listed here and must name at least one write root,
  // so a profile that grants nothing is never handed to a sandbox.
  // 无路径的 `(allow file-write*)` 并非不起作用：在 macOS 27.0.1 的 `/usr/bin/sandbox-exec`
  // 下实测，以空的可写根构造出的 profile 让命令在家目录里创建了文件。构造器已不再输出这一行
  // （由 `test/regression/seatbelt-no-write-roots.test.ts` 钉住）；这里是第二道守卫，放在调用方
  // 上。生产构造的每个 profile 都列在这里，且必须至少点名一个可写根，因此什么也不授权的
  // profile 永远不会被交给沙箱。
  const root = await mkdtemp(join(tmpdir(), "clone-gate-write-roots-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  // `agentExecSandboxProfile` is the one production caller of
  // `buildSeatbeltProfile` today. A second caller is added to this list, not
  // to a convention.
  // `agentExecSandboxProfile` 是今天 `buildSeatbeltProfile` 唯一的生产调用方。再出现一个
  // 调用方时要加进这份清单，而不是只记在约定里。
  const profiles: Array<{ name: string; profile: string }> = [
    { name: "agentExecSandboxProfile", profile: agentExecSandboxProfile(workspace) },
  ];
  for (const { name, profile } of profiles) {
    const lines = profile.split("\n");
    const pathless = lines.filter((line) => /^\(allow file-write\*\s*\)$/.test(line));
    assert.deepEqual(pathless, [], `${name} emits a pathless write allow`);
    const filtered = lines.filter((line) => /^\(allow file-write\* \(subpath /.test(line));
    assert.ok(filtered.length > 0, `${name} names no write root`);
  }
});

test("a checkpoint locator that is empty or names a sub-path is refused before any file is read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clone-gate-checkpoint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "sub"));
  await writeFile(join(root, "sub", "nested.json"), JSON.stringify({ root, takenAt: "2026-11-30T00:00:00.000Z", files: { "a.txt": "h" } }));
  const store = new JsonWorkspaceCheckpointStore(root);

  // Only a save()-produced locator is valid: it is encodeURIComponent of the
  // key and never contains a separator or the empty string. Anything else would
  // resolve to a file the store never wrote, so it is refused rather than read.
  // 只有 save() 产生的 locator 才有效：它是 key 的 encodeURIComponent，既不含分隔符也不会为空。
  // 其他 locator 会解析到 store 从未写过的文件，因此直接拒绝而不去读取。
  await assert.rejects(() => store.load(""), /locator .* is invalid/);
  await assert.rejects(() => store.load("sub/nested"), /locator sub\/nested is invalid/);
  await assert.rejects(() => store.load(".."), /locator \.\. is invalid/);
  // A well-formed locator for a missing checkpoint is simply absent.
  // 格式正确但检查点不存在的 locator 只是返回"不存在"。
  assert.equal(await store.load("missing-locator"), undefined);
});

