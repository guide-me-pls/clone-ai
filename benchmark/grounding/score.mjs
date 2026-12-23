#!/usr/bin/env node
// Score a predicted point (or box) against a ScreenSpot-style ground-truth box.
//   node benchmark/grounding/score.mjs --task settings-gear --point "350,40"
//   node benchmark/grounding/score.mjs --task settings-gear --box "330,20,370,60"
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const manifest = JSON.parse(await readFile(flag("manifest") ? resolve(flag("manifest")) : join(here, "manifest.json"), "utf8"));
const task = manifest.cases.find((item) => item.id === flag("task"));
if (!task) { console.error("unknown task"); process.exit(2); }
const box = task.bbox;
let point;
if (flag("point")) {
  const [x, y] = flag("point").split(",").map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) { console.error("bad point"); process.exit(2); }
  point = [x, y];
} else {
  const [x1, y1, x2, y2] = flag("box", "").split(",").map(Number);
  point = [(x1 + x2) / 2, (y1 + y2) / 2];
}
const hit = point[0] >= box[0] && point[0] <= box[2] && point[1] >= box[1] && point[1] <= box[3];
const dx = Math.max(box[0] - point[0], 0, point[0] - box[2]);
const dy = Math.max(box[1] - point[1], 0, point[1] - box[3]);
console.log(JSON.stringify({ task: task.id, hit, distance: Math.round(Math.hypot(dx, dy)), point, bbox: box }));
process.exit(hit ? 0 : 1);
