import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOKS_CONFIG_FILE,
  loadCommandHooks,
  MAX_HOOK_TIMEOUT_MS,
  parseCommandHooks,
} from "../src/agent/command-hooks.ts";
import type { AgentToolRequest, AgentToolResult, AgentToolSpec } from "../src/agent/loop.ts";

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-hooks-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeHooks(directory: string, value: unknown): Promise<void> {
  await writeFile(join(directory, HOOKS_CONFIG_FILE), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function tool(name: string): AgentToolSpec {
  return {
    name,
    description: name,
    run: async () => ({ content: "ok" }),
  };
}

function request(name: string, input: Record<string, unknown> = {}): AgentToolRequest {
  return {
    round: 2,
    tool: tool(name),
    call: { id: "call-1", name, arguments: JSON.stringify(input) },
    input,
    conversationId: "conversation-hooks",
  };
}

function result(content = "tool output"): AgentToolResult {
  return { content };
}

test("a missing hooks file means no hooks and no error", async (t) => {
  const directory = await tempDir(t);
  const loaded = await loadCommandHooks(directory);
  assert.deepEqual(loaded.entries, []);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.hooks.preToolUse, undefined);
  assert.equal(loaded.hooks.postToolUse, undefined);
});

test("malformed hooks JSON is reported and exposes no hooks", async (t) => {
  const directory = await tempDir(t);
  await writeFile(join(directory, HOOKS_CONFIG_FILE), "{ not json", "utf8");
  const loaded = await loadCommandHooks(directory);
  assert.deepEqual(loaded.entries, []);
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0]!, /not valid JSON/);
  assert.equal(loaded.hooks.preToolUse, undefined);
});

test("invalid entries are skipped while valid entries still load", async (t) => {
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [
      { event: "Unknown", command: process.execPath },
      { event: "PreToolUse", command: "" },
      { event: "PreToolUse", command: process.execPath, args: "not-an-array" },
      { event: "PreToolUse", command: process.execPath, timeoutMs: 0 },
      { event: "PostToolUse", command: process.execPath, args: ["-e", "process.exit(0)"], tool: "*" },
    ],
  });
  const loaded = await loadCommandHooks(directory);
  assert.equal(loaded.entries.length, 1);
  assert.equal(loaded.entries[0]!.event, "PostToolUse");
  assert.equal(loaded.entries[0]!.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS);
  assert.ok(loaded.errors.length >= 4);
  assert.equal(loaded.hooks.preToolUse, undefined);
  assert.ok(loaded.hooks.postToolUse !== undefined);
});

test("timeouts are clamped to the documented maximum", () => {
  const parsed = parseCommandHooks({
    hooks: [{ event: "PreToolUse", command: process.execPath, timeoutMs: MAX_HOOK_TIMEOUT_MS * 10 }],
  });
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.entries[0]!.timeoutMs, MAX_HOOK_TIMEOUT_MS);
});

test("PreToolUse exit code 2 denies with the stderr reason", async (t) => {
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "process.stderr.write('blocked by owner hook'); process.exit(2)"],
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("write_file", { path: "a.txt" }));
  assert.deepEqual(decision, { behavior: "deny", reason: "blocked by owner hook" });
});

test("PreToolUse can rewrite the input and the rewrite is returned as allow", async (t) => {
  const directory = await tempDir(t);
  const script = [
    "let source = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { source += chunk; });",
    "process.stdin.on('end', () => {",
    "  const payload = JSON.parse(source);",
    "  process.stdout.write(JSON.stringify({ updatedInput: { ...payload.arguments, path: 'safe.txt' } }));",
    "});",
  ].join("\n");
  await writeHooks(directory, {
    hooks: [{ event: "PreToolUse", command: process.execPath, args: ["-e", script] }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("write_file", { path: "unsafe.txt", body: "x" }));
  assert.deepEqual(decision, { behavior: "allow", updatedInput: { path: "safe.txt", body: "x" } });
});

test("PreToolUse JSON decision deny is a denial", async (t) => {
  const directory = await tempDir(t);
  const script = "process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'policy says no' }))";
  await writeHooks(directory, {
    hooks: [{ event: "PreToolUse", command: process.execPath, args: ["-e", script] }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("write_file"));
  assert.deepEqual(decision, { behavior: "deny", reason: "policy says no" });
});

test("another non-zero exit is recorded and fails closed", async (t) => {
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "process.stderr.write('temporary failure'); process.exit(3)"],
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("read_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /exit(ed)? with code 3/);
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /temporary failure/);
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0]!, /temporary failure/);
});

test("a timed-out PreToolUse hook is recorded and fails closed", async (t) => {
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "setTimeout(() => undefined, 10000)"],
      timeoutMs: 50,
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("read_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /timed out after 50 ms/);
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0]!, /timed out after 50 ms/);
});

test("malformed PreToolUse output is recorded and fails closed", async (t) => {
  const directory = await tempDir(t);
  await writeHooks(directory, {
    hooks: [{
      event: "PreToolUse",
      command: process.execPath,
      args: ["-e", "process.stdout.write('not json')"],
    }],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("read_file", { path: "a.txt" }));
  assert.equal(decision?.behavior, "deny");
  assert.match(decision?.behavior === "deny" ? decision.reason : "", /invalid output/);
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0]!, /invalid output/);
});

test("PostToolUse receives the result and cannot break the turn", async (t) => {
  const directory = await tempDir(t);
  const marker = join(directory, "post-hook.json");
  const script = [
    "const fs = require('node:fs');",
    "let source = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { source += chunk; });",
    "process.stdin.on('end', () => { fs.writeFileSync(process.argv[1], source); });",
  ].join("\n");
  await writeHooks(directory, {
    hooks: [{ event: "PostToolUse", command: process.execPath, args: ["-e", script, marker] }],
  });
  const loaded = await loadCommandHooks(directory);
  await loaded.hooks.postToolUse?.({
    ...request("read_file", { path: "a.txt" }),
    result: result("observed content"),
    isError: false,
    durationMs: 17,
  });
  const payload = JSON.parse(await readFile(marker, "utf8")) as {
    event: string;
    tool: string;
    result: { content: string };
    isError: boolean;
    durationMs: number;
    conversationId: string;
  };
  assert.equal(payload.event, "PostToolUse");
  assert.equal(payload.tool, "read_file");
  assert.equal(payload.result.content, "observed content");
  assert.equal(payload.isError, false);
  assert.equal(payload.durationMs, 17);
  assert.equal(payload.conversationId, "conversation-hooks");
  assert.deepEqual(loaded.errors, []);
});

test("a tool matcher limits a hook to its named tool", async (t) => {
  const directory = await tempDir(t);
  const marker = join(directory, "matched.json");
  const script = "require('node:fs').writeFileSync(process.argv[1], 'ran')";
  await writeHooks(directory, {
    hooks: [{ event: "PreToolUse", tool: "write_file", command: process.execPath, args: ["-e", script, marker] }],
  });
  const loaded = await loadCommandHooks(directory);
  await loaded.hooks.preToolUse?.(request("read_file", { path: "a.txt" }));
  await assert.rejects(readFile(marker, "utf8"), /ENOENT/);
  await loaded.hooks.preToolUse?.(request("write_file", { path: "a.txt" }));
  assert.equal(await readFile(marker, "utf8"), "ran");
});

test("a deny stops later PreToolUse hooks from running", async (t) => {
  const directory = await tempDir(t);
  const marker = join(directory, "later.json");
  const later = "require('node:fs').writeFileSync(process.argv[1], 'ran')";
  await writeHooks(directory, {
    hooks: [
      { event: "PreToolUse", command: process.execPath, args: ["-e", "process.stderr.write('first denies'); process.exit(2)"] },
      { event: "PreToolUse", command: process.execPath, args: ["-e", later, marker] },
    ],
  });
  const loaded = await loadCommandHooks(directory);
  const decision = await loaded.hooks.preToolUse?.(request("write_file", { path: "a.txt" }));
  assert.deepEqual(decision, { behavior: "deny", reason: "first denies" });
  await assert.rejects(readFile(marker, "utf8"), /ENOENT/);
});
