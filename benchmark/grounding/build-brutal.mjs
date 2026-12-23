#!/usr/bin/env node

/**
 * Build or verify the brutal grounding manifest from a pinned upstream
 * annotation file and a local image directory.
 *
 * 从固定上游标注文件与本地图片目录构建或核验 brutal grounding manifest。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

const sourcePath = argument("--source");
const imagesDir = argument("--images");
const check = process.argv.includes("--check");
if (sourcePath === undefined || imagesDir === undefined) {
  console.error("Usage: node benchmark/grounding/build-brutal.mjs --source <OSWorld-G.json> --images <image-dir> [--check]");
  process.exit(2);
}

const selection = JSON.parse(readFileSync(join(here, "brutal-selection.json"), "utf8"));
const annotations = JSON.parse(readFileSync(resolve(sourcePath), "utf8"));
const selectedImages = new Set();
for (const manifestName of selection.excludedManifests) {
  const manifest = JSON.parse(readFileSync(join(here, manifestName), "utf8"));
  for (const item of manifest.cases) selectedImages.add(item.image.split("/").pop());
}

const minimumShortSide = 4;
const cases = [];
for (const instruction of selection.instructions) {
  const candidates = annotations
    .filter((item) => item.instruction === instruction && !selectedImages.has(item.image_path))
    .map((item) => {
      const [x, y, width, height] = item.box_coordinates;
      return { item, x, y, width, height, area: width * height, shortSide: Math.min(width, height) };
    })
    .filter(({ item, x, y, width, height, shortSide }) => {
      const [imageWidth, imageHeight] = item.image_size;
      return width > 0 && height > 0 && shortSide >= minimumShortSide
        && x >= 0 && y >= 0 && x + width <= imageWidth && y + height <= imageHeight;
    })
    .sort((left, right) => left.area - right.area);
  const chosen = candidates[0];
  if (chosen === undefined) {
    throw new Error(`No valid unused annotation found for instruction: ${instruction}`);
  }
  const image = chosen.item.image_path;
  if (cases.some((item) => item.image.endsWith(`/${image}`))) {
    throw new Error(`Selection reuses screenshot ${image}`);
  }
  const [x, y, width, height] = chosen.item.box_coordinates;
  cases.push({
    id: chosen.item.id,
    image: `images/osworld-g-brutal/${image}`,
    size: chosen.item.image_size,
    instruction,
    bbox: [
      Number(x.toFixed(1)),
      Number(y.toFixed(1)),
      Number((x + width).toFixed(1)),
      Number((y + height).toFixed(1)),
    ],
    guiTypes: chosen.item.GUI_types,
  });
}

if (new Set(cases.map((item) => item.id)).size !== cases.length) {
  throw new Error("Brutal grounding case ids are not unique.");
}
if (new Set(cases.map((item) => item.image)).size !== cases.length) {
  throw new Error("Brutal grounding screenshots are not unique.");
}

const manifest = {
  format: 2,
  name: "clone-grounding-brutal",
  version: "2026-12-22.osworld-g.brutal.20",
  split: "brutal",
  source: `OSWorld-G (Apache-2.0, commit ${selection.source.commit})`,
  license: "Apache-2.0",
  selection: {
    sourceAnnotations: selection.source.annotations,
    excludedManifests: selection.excludedManifests,
    rule: selection.selectionRule,
    reviewedCandidates: selection.reviewedCandidates,
  },
  cases,
};
const output = `${JSON.stringify(manifest, null, 2)}\n`;
const manifestPath = join(here, "manifest.brutal.json");
if (check) {
  if (!existsSync(manifestPath) || readFileSync(manifestPath, "utf8") !== output) {
    throw new Error("manifest.brutal.json is stale; rerun build-brutal.mjs without --check.");
  }
} else {
  writeFileSync(manifestPath, output);
  const target = join(here, "images", "osworld-g-brutal");
  mkdirSync(target, { recursive: true });
  for (const item of cases) {
    const image = item.image.split("/").pop();
    copyFileSync(join(resolve(imagesDir), image), join(target, image));
  }
}
console.log(`${manifest.name}: ${cases.length} cases`);
