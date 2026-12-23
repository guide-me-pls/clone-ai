import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { JournalEvent } from "../src/core/contracts.ts";
import {
  buildDeliverablePage,
  collectDeliverableEvidence,
  deliverableKind,
  deliverableMimeType,
  protectedInodes,
  readDeliverablePreview,
  safeWorkspacePath,
} from "../src/product/deliverables.ts";

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-ai-deliverables-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function planEvent(runId: string, stepId: string, writeRoot: string, occurredAt = "2026-12-22T00:00:00.000Z"): JournalEvent {
  return {
    id: `plan-${runId}`,
    sequence: 1,
    type: "plan.created",
    occurredAt,
    runId,
    payload: {
      id: `plan-${runId}`,
      runId,
      summary: "write a deliverable",
      steps: [{
        id: stepId,
        title: "Write deliverable",
        instructions: "Write the file.",
        risk: "write",
        acceptanceCriteria: ["the file exists"],
        scopes: [{ domain: "files", resource: writeRoot, access: "write" }],
      }],
      createdAt: occurredAt,
    },
  };
}

function evidenceEvent(runId: string, stepId: string, locator: string, occurredAt = "2026-12-22T00:00:01.000Z"): JournalEvent {
  return {
    id: `evidence-${runId}-${locator}`,
    sequence: 2,
    type: "evidence.recorded",
    occurredAt,
    runId,
    payload: {
      id: `evidence-${runId}-${locator}`,
      runId,
      stepId,
      kind: "artifact",
      summary: `Wrote ${locator}`,
      locator,
      createdAt: occurredAt,
    },
  };
}

test("workspace locators are relative and never escape the project", () => {
  const root = "/tmp/clone-ai-deliverables-root";
  assert.deepEqual(safeWorkspacePath(root, "reports/summary.md"), {
    absolutePath: join(root, "reports/summary.md"),
    relativePath: "reports/summary.md",
  });
  assert.equal(safeWorkspacePath(root, "../secret.txt"), undefined);
  assert.equal(safeWorkspacePath(root, "/etc/passwd"), undefined);
  assert.equal(safeWorkspacePath(root, "https://example.com/a.md"), undefined);
  assert.equal(safeWorkspacePath(root, "file:///tmp/a.md"), undefined);
  assert.equal(safeWorkspacePath(root, "a\0b"), undefined);
  assert.equal(safeWorkspacePath("/", "etc/passwd"), undefined);
});

test("only artifacts covered by the producing step's write scope are surfaced", async (t) => {
  const root = await workspace(t);
  await mkdir(join(root, "reports"), { recursive: true });
  await writeFile(join(root, "reports", "summary.md"), "# Summary\n", "utf8");
  await writeFile(join(root, "outside.txt"), "not a deliverable\n", "utf8");

  const events = [
    planEvent("run-1", "step-1", join(root, "reports")),
    evidenceEvent("run-1", "step-1", "reports/summary.md"),
    evidenceEvent("run-1", "step-1", "outside.txt"),
  ];
  const collected = collectDeliverableEvidence(events, { workspaceRoot: root });
  assert.deepEqual(collected.map((item) => item.locator), ["reports/summary.md"]);

  const page = await buildDeliverablePage(events, { workspaceRoot: root });
  assert.equal(page.total, 1);
  assert.equal(page.items[0]?.path, "reports/summary.md");
  assert.equal(page.items[0]?.kind, "document");
  assert.equal(page.items[0]?.exists, true);
  assert.equal("absolutePath" in (page.items[0] ?? {}), false);
});

test("artifact evidence without a plan step or write scope is not surfaced", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "summary.md"), "# Summary\n", "utf8");
  const events = [evidenceEvent("run-1", "step-1", "summary.md")];
  assert.deepEqual(collectDeliverableEvidence(events, { workspaceRoot: root }), []);
});

test("sourceWorkspace narrows the project but is not a write grant", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "summary.md"), "# Summary\n", "utf8");
  const plan = planEvent("run-1", "step-1", join(root, "allowed"));
  const payload = plan.payload as { steps: Array<Record<string, unknown>> };
  payload.steps[0] = {
    ...payload.steps[0],
    sourceWorkspace: root,
    scopes: [],
  };
  const events = [plan, evidenceEvent("run-1", "step-1", "summary.md")];
  assert.deepEqual(collectDeliverableEvidence(events, { workspaceRoot: root }), []);
});

test("duplicate artifacts keep the newest evidence and aggregate provenance", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "summary.md"), "# Summary\n", "utf8");
  const events = [
    planEvent("run-1", "step-1", root),
    evidenceEvent("run-1", "step-1", "summary.md", "2026-12-22T00:00:01.000Z"),
    evidenceEvent("run-2", "step-2", "summary.md", "2026-12-22T00:00:02.000Z"),
    planEvent("run-2", "step-2", root),
  ];
  const collected = collectDeliverableEvidence(events, { workspaceRoot: root });
  assert.equal(collected.length, 1);
  assert.equal(collected[0]?.count, 2);
  assert.deepEqual([...collected[0]!.runIds].sort(), ["run-1", "run-2"]);
});

test("absolute paths in evidence summaries are redacted", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "summary.md"), "# Summary\n", "utf8");
  const evidence = evidenceEvent("run-1", "step-1", "summary.md");
  evidence.payload = {
    ...(evidence.payload as Record<string, unknown>),
    summary: "Wrote /Users/qihoo/.ssh/id_rsa",
  };
  const page = await buildDeliverablePage([planEvent("run-1", "step-1", root), evidence], { workspaceRoot: root });
  assert.equal(page.items[0]?.summary.includes("/Users/"), false);
  assert.match(page.items[0]?.summary ?? "", /<path>/);
});

test("preview reads text, truncates, and rejects symlink and hardlink escapes", async (t) => {
  const root = await workspace(t);
  const outside = await mkdtemp(join(tmpdir(), "clone-ai-deliverables-outside-"));
  t.after(async () => rm(outside, { recursive: true, force: true }));
  await writeFile(join(root, "summary.md"), "0123456789", "utf8");
  await writeFile(join(root, "hardlink-source.md"), "hardlink", "utf8");
  await writeFile(join(outside, "secret.txt"), "secret", "utf8");
  await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
  await link(join(root, "hardlink-source.md"), join(root, "hardlink.md"));

  const text = await readDeliverablePreview(root, { id: "summary", locator: "summary.md" }, 5);
  assert.equal(text?.text, "01234");
  assert.equal(text?.truncated, true);

  assert.equal(await readDeliverablePreview(root, { id: "link", locator: "link.txt" }), undefined);
  assert.equal(await readDeliverablePreview(root, { id: "hardlink", locator: "hardlink.md" }), undefined);
  assert.equal(await readDeliverablePreview(root, { id: "missing", locator: "missing.md" }), undefined);
});

test("image previews are data URLs and classification is stable", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const preview = await readDeliverablePreview(root, { id: "chart", locator: "chart.png" });
  assert.match(preview?.dataUrl ?? "", /^data:image\/png;base64,/);
  assert.equal(deliverableKind("chart.png"), "image");
  assert.equal(deliverableKind("summary.md"), "document");
  assert.equal(deliverableKind("main.ts"), "code");
  assert.equal(deliverableKind("data.json"), "data");
  assert.equal(deliverableKind("bundle.zip"), "archive");
  assert.equal(deliverableKind("unknown.bin"), "other");
  assert.equal(deliverableMimeType("summary.md"), "text/markdown");
  assert.equal(deliverableMimeType("chart.png"), "image/png");
});

test("protected inode walk finds credential files", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "clone-ai-protected-home-"));
  t.after(async () => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".ssh"), { recursive: true });
  const secret = join(home, ".ssh", "id_rsa");
  await writeFile(secret, "secret", "utf8");
  const info = await stat(secret);
  const inodes = await protectedInodes(home);
  assert.equal(inodes.has(`${info.dev}:${info.ino}`), true);
});
