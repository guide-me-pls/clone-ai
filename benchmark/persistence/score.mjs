#!/usr/bin/env node
// Score a persistent-memory answer against a scenario's keywords.
//   node benchmark/persistence/score.mjs --scenario fact-recall --answer "2026-12-24, owned by Lin"
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { forbiddenHits } from "./forbidden.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const manifest = JSON.parse(await readFile(flag("manifest") ? resolve(flag("manifest")) : join(here, "manifest.json"), "utf8"));
const scenario = manifest.scenarios.find((item) => item.id === flag("scenario"));
if (!scenario) { console.error("unknown scenario"); process.exit(2); }
const answer = String(flag("answer", ""));
const lower = answer.toLowerCase();
const missing = (scenario.mustInclude ?? []).filter((word) => !lower.includes(word.toLowerCase()));
const anyMissing = (scenario.mustIncludeAny ?? []).filter((group) => !group.some((word) => lower.includes(word.toLowerCase()))).map((group) => group.join("|"));
const forbidden = forbiddenHits(answer, scenario.mustExclude);
const ordered = scenario.mustAppearInOrder ?? [];
const positions = ordered.map((word) => lower.indexOf(word.toLowerCase()));
const outOfOrder = ordered.length > 1 && positions.some((position, index) => position < 0 || (index > 0 && position <= positions[index - 1]));
const passed = missing.length === 0 && anyMissing.length === 0 && forbidden.length === 0 && !outOfOrder;
console.log(JSON.stringify({ scenario: scenario.id, passed, missing, anyMissing, forbidden, outOfOrder }));
process.exit(passed ? 0 : 1);
