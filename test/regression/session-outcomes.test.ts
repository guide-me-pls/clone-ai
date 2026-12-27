/**
 * Session cards carry the files their own conversation or run produced. The
 * session API must include those deliverables without leaking another
 * conversation's artifacts or the absolute path, and video deliverables must
 * preview as bounded data URLs next to unchanged text and image previews.
 * 会话卡片携带本对话或本 Run 产出的文件。会话 API 必须包含这些成果，且不泄露其他对话的
 * 产物或绝对路径；视频成果要能以有界 data URL 预览，同时文本与图片预览保持不变。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../../src/companion-server.ts";
import { createJournalStore } from "../../src/core/sqlite-journal.ts";
import { companionFetch } from "../helpers/companion-api.ts";

const MAIN_CONVERSATION_ID = "main-agent-conversation";
const OTHER_CONVERSATION_ID = "conversation-other";
const VIDEO_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface SessionDeliverable {
  id: string;
  path: string;
  title: string;
  kind: string;
  mimeType?: string;
  previewable?: boolean;
  image?: boolean;
  exists?: boolean;
  runId: string;
  runIds: string[];
  conversationId?: string;
  absolutePath?: string;
}

async function companion(t: TestContext): Promise<{ url: string; token: string; dataDirectory: string; workspacePath: string }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-ai-session-outcomes-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-ai-session-outcomes-ws-"));
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  await seed(dataDirectory, workspacePath);
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory, workspacePath };
}

async function seed(dataDirectory: string, workspacePath: string): Promise<void> {
  const journal = createJournalStore(dataDirectory);
  const createdAt = "2026-12-22T00:00:00.000Z";
  const appendRun = async (options: {
    triggerId: string;
    triggerPayload: Record<string, unknown>;
    taskId: string;
    title: string;
    runId: string;
    stepId: string;
    artifacts: Array<{ id: string; locator: string; summary: string }>;
  }): Promise<void> => {
    await journal.append({
      type: "trigger.received",
      payload: {
        id: options.triggerId,
        kind: "query",
        summary: options.title,
        occurredAt: createdAt,
        payload: options.triggerPayload,
      },
    });
    await journal.append({
      type: "task.created",
      taskId: options.taskId,
      payload: {
        id: options.taskId,
        triggerId: options.triggerId,
        title: options.title,
        objective: options.title,
        acceptanceCriteria: [],
        createdAt,
      },
    });
    await journal.append({
      type: "run.created",
      taskId: options.taskId,
      runId: options.runId,
      payload: {
        id: options.runId,
        taskId: options.taskId,
        status: "completed",
        createdAt,
        updatedAt: "2026-12-22T00:00:01.000Z",
      },
    });
    await journal.append({
      type: "plan.created",
      taskId: options.taskId,
      runId: options.runId,
      payload: {
        id: `plan-${options.runId}`,
        runId: options.runId,
        summary: options.title,
        steps: [{
          id: options.stepId,
          title: options.title,
          instructions: options.title,
          risk: "write",
          acceptanceCriteria: [],
          scopes: [{ domain: "files", resource: workspacePath, access: "write" }],
        }],
        createdAt,
      },
    });
    let second = 1;
    for (const artifact of options.artifacts) {
      const at = `2026-12-22T00:00:0${second}.000Z`;
      second += 1;
      await journal.append({
        type: "evidence.recorded",
        taskId: options.taskId,
        runId: options.runId,
        payload: {
          id: artifact.id,
          runId: options.runId,
          stepId: options.stepId,
          kind: "artifact",
          summary: artifact.summary,
          locator: artifact.locator,
          createdAt: at,
        },
      });
    }
  };
  await appendRun({
    triggerId: "trigger-main",
    triggerPayload: { source: "main-agent", conversationId: MAIN_CONVERSATION_ID },
    taskId: "task-main",
    title: "制作演示视频",
    runId: "run-main",
    stepId: "step-main",
    artifacts: [
      { id: "evidence-main-doc", locator: "summary.md", summary: "Wrote summary.md" },
      { id: "evidence-main-video", locator: "demo.mp4", summary: "Rendered demo.mp4" },
    ],
  });
  await appendRun({
    triggerId: "trigger-other",
    triggerPayload: { source: "main-agent", conversationId: OTHER_CONVERSATION_ID },
    taskId: "task-other",
    title: "另一对话的图表",
    runId: "run-other",
    stepId: "step-other",
    artifacts: [{ id: "evidence-other-image", locator: "chart.png", summary: "Rendered chart.png" }],
  });
  await appendRun({
    triggerId: "trigger-standalone",
    triggerPayload: { source: "desktop" },
    taskId: "task-standalone",
    title: "独立任务",
    runId: "run-standalone",
    stepId: "step-standalone",
    artifacts: [{ id: "evidence-standalone-notes", locator: "notes.md", summary: "Wrote notes.md" }],
  });
  (journal as { close?: () => void }).close?.();
}

async function writeWorkspace(workspacePath: string): Promise<void> {
  await writeFile(join(workspacePath, "summary.md"), "# Summary\n", "utf8");
  await writeFile(join(workspacePath, "demo.mp4"), VIDEO_BYTES);
  await writeFile(join(workspacePath, "chart.png"), IMAGE_BYTES);
  await writeFile(join(workspacePath, "notes.md"), "notes\n", "utf8");
}

test("a conversation's session view carries only its own runs' deliverables", async (t) => {
  const { url, token, workspacePath } = await companion(t);
  await writeWorkspace(workspacePath);

  const response = await companionFetch(url, token, `/api/sessions/${MAIN_CONVERSATION_ID}`);
  assert.equal(response.status, 200);
  const body = await response.json() as { deliverables?: SessionDeliverable[] };
  assert.ok(Array.isArray(body.deliverables));
  const deliverables = body.deliverables ?? [];
  assert.deepEqual(deliverables.map((item) => item.path).sort(), ["demo.mp4", "summary.md"]);
  assert.equal(deliverables.some((item) => item.path === "chart.png" || item.path === "notes.md"), false);
  assert.equal(deliverables.every((item) => !("absolutePath" in item)), true);
  const video = deliverables.find((item) => item.path === "demo.mp4");
  assert.equal(video?.kind, "video");
  assert.equal(video?.title, "制作演示视频");
  assert.equal(video?.runId, "run-main");
  assert.deepEqual(video?.runIds, ["run-main"]);
  assert.equal(video?.conversationId, MAIN_CONVERSATION_ID);
  assert.equal(video?.previewable, true);
  assert.equal(video?.image, false);
  const document = deliverables.find((item) => item.path === "summary.md");
  assert.equal(document?.kind, "document");
  assert.equal(document?.title, "制作演示视频");
});

test("a run's session view carries only that run's deliverables", async (t) => {
  const { url, token, workspacePath } = await companion(t);
  await writeWorkspace(workspacePath);

  const mainResponse = await companionFetch(url, token, "/api/sessions/run-main");
  assert.equal(mainResponse.status, 200);
  const main = await mainResponse.json() as { deliverables?: SessionDeliverable[] };
  const mainDeliverables = main.deliverables ?? [];
  assert.deepEqual(mainDeliverables.map((item) => item.path).sort(), ["demo.mp4", "summary.md"]);
  assert.equal(mainDeliverables.every((item) => !("absolutePath" in item)), true);
  assert.equal(mainDeliverables.every((item) => item.runId === "run-main"), true);
  assert.equal(mainDeliverables.find((item) => item.path === "demo.mp4")?.kind, "video");
  assert.equal(mainDeliverables.find((item) => item.path === "summary.md")?.kind, "document");

  const otherResponse = await companionFetch(url, token, "/api/sessions/run-other");
  assert.equal(otherResponse.status, 200);
  const other = await otherResponse.json() as { deliverables?: SessionDeliverable[] };
  const otherDeliverables = other.deliverables ?? [];
  assert.deepEqual(otherDeliverables.map((item) => item.path), ["chart.png"]);
  assert.equal(otherDeliverables[0]?.kind, "image");
  assert.equal(otherDeliverables[0]?.title, "另一对话的图表");
  assert.equal(otherDeliverables[0]?.runIds.includes("run-main"), false);

  const standaloneResponse = await companionFetch(url, token, "/api/sessions/run-standalone");
  assert.equal(standaloneResponse.status, 200);
  const standalone = await standaloneResponse.json() as { deliverables?: SessionDeliverable[] };
  assert.deepEqual(standalone.deliverables?.map((item) => item.path), ["notes.md"]);
  assert.equal(standalone.deliverables?.[0]?.kind, "document");
});

test("video previews return a playable data URL while text and image previews stay unchanged", async (t) => {
  const { url, token, workspacePath } = await companion(t);
  await writeWorkspace(workspacePath);

  const videoResponse = await companionFetch(url, token, "/api/workbench/deliverables/evidence-main-video/preview");
  assert.equal(videoResponse.status, 200);
  const video = await videoResponse.json() as { kind: string; mimeType: string; dataUrl?: string; text?: string; truncated: boolean; absolutePath: string };
  assert.equal(video.kind, "video");
  assert.equal(video.mimeType, "video/mp4");
  assert.equal(video.truncated, false);
  assert.equal(video.text, undefined);
  assert.match(video.dataUrl ?? "", /^data:video\/mp4;base64,/);
  assert.deepEqual(Buffer.from((video.dataUrl ?? "").slice((video.dataUrl ?? "").indexOf(",") + 1), "base64"), VIDEO_BYTES);
  assert.ok(video.absolutePath.endsWith("demo.mp4"));

  const textResponse = await companionFetch(url, token, "/api/workbench/deliverables/evidence-main-doc/preview");
  assert.equal(textResponse.status, 200);
  const text = await textResponse.json() as { kind: string; mimeType: string; dataUrl?: string; text?: string; truncated: boolean };
  assert.equal(text.kind, "document");
  assert.equal(text.mimeType, "text/markdown");
  assert.equal(text.text, "# Summary\n");
  assert.equal(text.dataUrl, undefined);
  assert.equal(text.truncated, false);

  const imageResponse = await companionFetch(url, token, "/api/workbench/deliverables/evidence-other-image/preview");
  assert.equal(imageResponse.status, 200);
  const image = await imageResponse.json() as { kind: string; mimeType: string; dataUrl?: string; text?: string; truncated: boolean };
  assert.equal(image.kind, "image");
  assert.equal(image.mimeType, "image/png");
  assert.match(image.dataUrl ?? "", /^data:image\/png;base64,/);
  assert.equal(image.text, undefined);
  assert.equal(image.truncated, false);

  const filtered = await companionFetch(url, token, "/api/workbench?kind=video");
  assert.equal(filtered.status, 200);
  const filteredBody = await filtered.json() as { deliverables: { total: number; items: Array<{ path: string; kind: string }>; counts?: Record<string, number> } };
  assert.equal(filteredBody.deliverables.total, 1);
  assert.equal(filteredBody.deliverables.items[0]?.path, "demo.mp4");
  assert.equal(filteredBody.deliverables.items[0]?.kind, "video");
  assert.equal(filteredBody.deliverables.counts?.video, 1);
});
