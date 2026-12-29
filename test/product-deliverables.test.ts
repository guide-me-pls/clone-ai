import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, open, rm, stat, symlink, writeFile } from "node:fs/promises";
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

test("video deliverables classify, report MIME types and preview within the bounded cap", async (t) => {
  const root = await workspace(t);
  const sample = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  await writeFile(join(root, "demo.mp4"), sample);
  await writeFile(join(root, "demo.mov"), sample);
  await writeFile(join(root, "demo.webm"), sample);
  await writeFile(join(root, "demo.m4v"), sample);
  await writeFile(join(root, "demo.mkv"), sample);
  await writeFile(join(root, "demo.avi"), sample);

  assert.equal(deliverableKind("demo.mp4"), "video");
  assert.equal(deliverableKind("demo.mov"), "video");
  assert.equal(deliverableKind("demo.webm"), "video");
  assert.equal(deliverableKind("demo.m4v"), "video");
  assert.equal(deliverableKind("demo.mkv"), "video");
  assert.equal(deliverableKind("demo.avi"), "video");
  assert.equal(deliverableMimeType("demo.mp4"), "video/mp4");
  assert.equal(deliverableMimeType("demo.mov"), "video/quicktime");
  assert.equal(deliverableMimeType("demo.webm"), "video/webm");
  assert.equal(deliverableMimeType("demo.m4v"), "video/x-m4v");
  assert.equal(deliverableMimeType("demo.mkv"), "video/x-matroska");
  assert.equal(deliverableMimeType("demo.avi"), "video/x-msvideo");

  const preview = await readDeliverablePreview(root, { id: "demo", locator: "demo.mp4" });
  assert.equal(preview?.kind, "video");
  assert.equal(preview?.mimeType, "video/mp4");
  assert.equal(preview?.text, undefined);
  assert.equal(preview?.truncated, false);
  assert.equal(preview?.sizeBytes, sample.length);
  assert.match(preview?.dataUrl ?? "", /^data:video\/mp4;base64,/);
  const encoded = (preview?.dataUrl ?? "").slice((preview?.dataUrl ?? "").indexOf(",") + 1);
  assert.deepEqual(Buffer.from(encoded, "base64"), sample);

  // A video over the inline cap stays metadata only: no data URL is built.
  // 超过内联上限的视频只保留元数据，不构建 data URL。
  const oversizedBytes = 26 * 1024 * 1024;
  const handle = await open(join(root, "large.mp4"), "w");
  try {
    await handle.truncate(oversizedBytes);
  } finally {
    await handle.close();
  }
  const oversized = await readDeliverablePreview(root, { id: "large", locator: "large.mp4" });
  assert.equal(oversized?.kind, "video");
  assert.equal(oversized?.mimeType, "video/mp4");
  assert.equal(oversized?.dataUrl, undefined);
  assert.equal(oversized?.text, undefined);
  assert.equal(oversized?.sizeBytes, oversizedBytes);
});

test("video deliverables are counted in their own bucket without changing text or image previews", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "summary.md"), "# Summary\n", "utf8");
  await writeFile(join(root, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(root, "demo.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
  const events = [
    planEvent("run-1", "step-1", root),
    evidenceEvent("run-1", "step-1", "summary.md"),
    evidenceEvent("run-1", "step-1", "chart.png"),
    evidenceEvent("run-1", "step-1", "demo.mp4"),
  ];
  const page = await buildDeliverablePage(events, { workspaceRoot: root });
  assert.equal(page.total, 3);
  assert.deepEqual(page.counts, { all: 3, document: 1, image: 1, video: 1, code: 0, data: 0, archive: 0, other: 0 });
  const byPath = new Map(page.items.map((item) => [item.path, item]));
  assert.equal(byPath.get("summary.md")?.kind, "document");
  assert.equal(byPath.get("summary.md")?.previewable, true);
  assert.equal(byPath.get("chart.png")?.kind, "image");
  assert.equal(byPath.get("chart.png")?.image, true);
  assert.equal(byPath.get("demo.mp4")?.kind, "video");
  assert.equal(byPath.get("demo.mp4")?.previewable, true);
  assert.equal(byPath.get("demo.mp4")?.image, false);
  assert.equal(page.items.some((item) => "absolutePath" in item), false);

  const videoOnly = await buildDeliverablePage(events, { workspaceRoot: root, kind: "video" });
  assert.equal(videoOnly.total, 1);
  assert.equal(videoOnly.items[0]?.path, "demo.mp4");

  const text = await readDeliverablePreview(root, { id: "summary", locator: "summary.md" });
  assert.equal(text?.text, "# Summary\n");
  assert.equal(text?.dataUrl, undefined);
  const image = await readDeliverablePreview(root, { id: "chart", locator: "chart.png" });
  assert.match(image?.dataUrl ?? "", /^data:image\/png;base64,/);
  assert.equal(image?.text, undefined);
});

test("runIds scope evidence, counts and provenance to the requested runs", async (t) => {
  const root = await workspace(t);
  await mkdir(join(root, "reports"), { recursive: true });
  await writeFile(join(root, "reports", "summary.md"), "# Summary\n", "utf8");
  await writeFile(join(root, "other.md"), "# Other\n", "utf8");
  const events = [
    planEvent("run-1", "step-1", root),
    evidenceEvent("run-1", "step-1", "reports/summary.md", "2026-12-22T00:00:01.000Z"),
    planEvent("run-2", "step-2", root),
    evidenceEvent("run-2", "step-2", "other.md", "2026-12-22T00:00:02.000Z"),
    evidenceEvent("run-2", "step-2", "reports/summary.md", "2026-12-22T00:00:03.000Z"),
  ];
  const runIds = new Set(["run-1"]);
  const scopedEvidence = collectDeliverableEvidence(events, { workspaceRoot: root, runIds });
  assert.deepEqual(scopedEvidence.map((item) => item.locator), ["reports/summary.md"]);
  assert.equal(scopedEvidence[0]?.count, 1);
  assert.deepEqual(scopedEvidence[0]?.runIds, ["run-1"]);
  assert.deepEqual(scopedEvidence[0]?.evidenceIds, ["evidence-run-1-reports/summary.md"]);

  const scopedPage = await buildDeliverablePage(events, { workspaceRoot: root, runIds });
  assert.equal(scopedPage.total, 1);
  assert.equal(scopedPage.counts.all, 1);
  assert.equal(scopedPage.counts.document, 1);
  assert.equal(scopedPage.counts.video, 0);
  assert.equal(scopedPage.items[0]?.path, "reports/summary.md");
  assert.equal(scopedPage.items[0]?.count, 1);
  assert.deepEqual(scopedPage.items[0]?.runIds, ["run-1"]);
  assert.equal(scopedPage.items[0]?.id, "evidence-run-1-reports/summary.md");

  const emptyScope = await buildDeliverablePage(events, { workspaceRoot: root, runIds: new Set<string>() });
  assert.equal(emptyScope.total, 0);
  assert.deepEqual(emptyScope.items, []);

  const unscoped = await buildDeliverablePage(events, { workspaceRoot: root });
  assert.equal(unscoped.total, 2);
  const shared = unscoped.items.find((item) => item.path === "reports/summary.md");
  assert.equal(shared?.count, 2);
  assert.deepEqual([...(shared?.runIds ?? [])].sort(), ["run-1", "run-2"]);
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
