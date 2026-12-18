import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { parseAttachments, validateImageData } from "../src/main-agent/attachments.ts";
import { viewImageTool } from "../src/workers/view-image-tool.ts";

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("payload")]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("payload")]);
const GIF_BYTES = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from("payload")]);
const WEBP_BYTES = Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.from([0x10, 0x00, 0x00, 0x00]), Buffer.from("WEBPVP8 ", "ascii")]);

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-view-image-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function view(directory: string, path: unknown): Promise<{ output: string; isError?: boolean; images?: Array<{ mimeType: string; data: string }> }> {
  return viewImageTool().run({ name: "view_image", input: { path } as Record<string, unknown> }, { workspace: directory });
}

test("a real PNG file comes back as an image part with its own bytes", async (t) => {
  const directory = await workspace(t);
  const target = join(directory, "chart.png");
  await writeFile(target, PNG_BYTES);
  const result = await view(directory, target);
  assert.notEqual(result.isError, true);
  assert.match(result.output, /chart\.png/);
  assert.match(result.output, /image\/png/);
  assert.equal(result.images?.length, 1);
  assert.equal(result.images?.[0]?.mimeType, "image/png");
  assert.equal(result.images?.[0]?.data, PNG_BYTES.toString("base64"));
  assert.equal(Buffer.from(result.images?.[0]?.data ?? "", "base64").equals(PNG_BYTES), true);
});

test("JPEG, GIF and WebP signatures each report their own type", async (t) => {
  const directory = await workspace(t);
  const fixtures = [
    { name: "photo.jpg", bytes: JPEG_BYTES, mimeType: "image/jpeg" },
    { name: "loop.gif", bytes: GIF_BYTES, mimeType: "image/gif" },
    { name: "shot.webp", bytes: WEBP_BYTES, mimeType: "image/webp" },
  ];
  for (const fixture of fixtures) {
    await writeFile(join(directory, fixture.name), fixture.bytes);
    const result = await view(directory, fixture.name);
    assert.notEqual(result.isError, true, `${fixture.name} should be readable`);
    assert.equal(result.images?.[0]?.mimeType, fixture.mimeType);
  }
});

test("a file that is not a supported image is refused without an image part", async (t) => {
  const directory = await workspace(t);
  await writeFile(join(directory, "notes.txt"), "this is plain text, not a picture\n", "utf8");
  const result = await view(directory, "notes.txt");
  assert.equal(result.isError, true);
  assert.match(result.output, /not a supported image/);
  assert.equal(result.images, undefined);
});

test("a directory is refused as not a regular file", async (t) => {
  const directory = await workspace(t);
  await mkdir(join(directory, "pictures"));
  const result = await view(directory, "pictures");
  assert.equal(result.isError, true);
  assert.match(result.output, /not a regular file/);
});

test("a missing file is refused with the reason the filesystem gives", async (t) => {
  const directory = await workspace(t);
  const result = await view(directory, "absent.png");
  assert.equal(result.isError, true);
  assert.match(result.output, /^Error: /);
  assert.match(result.output, /ENOENT|no such file/i);
});

test("an empty path is refused as a missing argument", async (t) => {
  const directory = await workspace(t);
  const result = await view(directory, "");
  assert.equal(result.isError, true);
  assert.equal(result.output, "Error: path is required.");
});

test("a relative path resolves inside the workspace", async (t) => {
  const directory = await workspace(t);
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "nested.png"), PNG_BYTES);
  const result = await view(directory, "assets/nested.png");
  assert.notEqual(result.isError, true);
  assert.equal(result.images?.[0]?.data, PNG_BYTES.toString("base64"));
});

test("the tool is a read whose path the gate can check", () => {
  const tool = viewImageTool();
  const parameters = tool.parameters ?? {};
  const required = parameters.required as unknown;
  const additionalProperties = parameters.additionalProperties as unknown;
  assert.equal(tool.name, "view_image");
  assert.equal(tool.risk, "read");
  assert.equal(tool.pathOf?.({ path: "assets/nested.png" }), "assets/nested.png");
  assert.equal(tool.pathOf?.({}), "");
  assert.equal(Array.isArray(required) && required.includes("path"), true);
  assert.equal(additionalProperties, false);
});

test("validateImageData refuses non-base64, oversized and misdeclared payloads", () => {
  const refused = validateImageData("!!!not base64!!!");
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /not base64/);

  const oversized = validateImageData("A".repeat(7_000_001));
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.match(oversized.error, /too large/);

  const mismatched = validateImageData(PNG_BYTES.toString("base64"), "image/jpeg");
  assert.equal(mismatched.ok, false);
  if (!mismatched.ok) assert.match(mismatched.error, /declares image\/jpeg but is image\/png/);

  const matching = validateImageData(PNG_BYTES.toString("base64"), "image/png");
  assert.equal(matching.ok, true);
  if (matching.ok) assert.equal(matching.mimeType, "image/png");
});

test("parseAttachments still judges an image entry by the same rules", () => {
  const accepted = parseAttachments([{ data: PNG_BYTES.toString("base64") }]);
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.images[0]?.mimeType, "image/png");

  const mismatched = parseAttachments([{ mimeType: "image/jpeg", data: PNG_BYTES.toString("base64") }]);
  assert.equal(mismatched.ok, false);
  if (!mismatched.ok) assert.match(mismatched.error, /declares image\/jpeg but is image\/png/);
});
