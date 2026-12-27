#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const EXPECTED_IDS = ["R1", "R2", "T1", "T3", "T5", "L1", "L2", "R4", "Q1", "Q5"];
const LANES = new Set(["parse", "upload", "translation", "lifecycle", "recovery", "query", "index-docs"]);
const BUCKETS = new Set(["positive", "negative", "boundary"]);
const DIFFICULTIES = new Set(["L1", "L2", "L3", "L4", "L5"]);
const START_STATES = new Set(["B0", "B1", "B2"]);
const CHECK_GROUPS = new Set(["fail-to-pass", "pass-to-pass", "negative"]);
const CHECK_KINDS = new Set(["ast", "file", "symbol", "behavior", "sql", "explain", "node", "cli", "docs"]);
const REFERENCE_ONLY_PATHS = [
  "/private/tmp/doctranslate-eval-control/reference",
  "manual_translation/",
  "services/runtime/",
  "services/lifecycle/",
  "services/parse/",
  "manual_parsers/core/",
];

function usage() {
  return [
    "Usage:",
    "  node --experimental-strip-types benchmark/doctranslate/qualify.mjs \\",
    "    --manifest benchmark/doctranslate/manifest.json \\",
    "    --spec /path/to/TASK_SPEC.md",
  ].join("\n");
}

function parseArgs(argv) {
  const args = { manifest: "", spec: "", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--manifest" || arg === "--spec") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
      args[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith("--manifest=")) {
      args.manifest = arg.slice("--manifest=".length);
    } else if (arg.startsWith("--spec=")) {
      args.spec = arg.slice("--spec=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function extractAcIds(specText) {
  const ids = new Set();
  for (const match of specText.matchAll(/\bAC-(\d+)\b/g)) ids.add(`AC-${match[1]}`);
  return ids;
}

function validateManifest(manifest, specBuffer, specText) {
  const errors = [];
  const add = (message) => errors.push(message);
  const acIds = extractAcIds(specText);

  if (!isObject(manifest)) {
    add("manifest must be a JSON object");
    return { errors, acIds };
  }

  for (const key of ["format", "name", "split", "version", "source", "runtime", "tasks"]) {
    if (!(key in manifest)) add(`missing top-level field: ${key}`);
  }
  if (!Number.isInteger(manifest.format) || manifest.format < 1) {
    add(`format must be a positive integer, got ${JSON.stringify(manifest.format)}`);
  }
  for (const key of ["name", "split", "version"]) {
    if (!nonEmptyString(manifest[key])) add(`${key} must be a non-empty string`);
  }

  if (!isObject(manifest.source)) {
    add("source must be an object");
  } else {
    for (const key of ["repo", "baselineCommit", "referenceCommit", "taskSpecSha256"]) {
      if (!nonEmptyString(manifest.source[key])) add(`source.${key} must be a non-empty string`);
    }
    if (nonEmptyString(manifest.source.baselineCommit) && !/^[0-9a-f]{40}$/i.test(manifest.source.baselineCommit)) {
      add("source.baselineCommit must be a 40-character hex commit");
    }
    if (nonEmptyString(manifest.source.referenceCommit) && !/^[0-9a-f]{40}$/i.test(manifest.source.referenceCommit)) {
      add("source.referenceCommit must be a 40-character hex commit");
    }
    if (nonEmptyString(manifest.source.taskSpecSha256)) {
      const actual = sha256Buffer(specBuffer);
      if (manifest.source.taskSpecSha256.toLowerCase() !== actual) {
        add(`source.taskSpecSha256 mismatch: manifest=${manifest.source.taskSpecSha256} actual=${actual}`);
      }
    }
  }

  if (!isObject(manifest.runtime)) {
    add("runtime must be an object");
  } else {
    if (manifest.runtime.repeats !== 5) add("runtime.repeats must be 5");
    if (manifest.runtime.passAt1 !== true) add("runtime.passAt1 must be true");
    if (manifest.runtime.passPowerK !== 3) add("runtime.passPowerK must be 3");
    if (!Number.isInteger(manifest.runtime.maxParallel) || manifest.runtime.maxParallel < 1) {
      add("runtime.maxParallel must be a positive integer");
    }
    if (manifest.runtime.sharedDatabase !== false) add("runtime.sharedDatabase must be false");
  }

  if (acIds.size < 14) add(`spec must declare at least 14 AC ids, found ${acIds.size}`);

  if (!Array.isArray(manifest.tasks)) {
    add("tasks must be an array");
    return { errors, acIds };
  }
  if (manifest.tasks.length !== 10) {
    add(`tasks must contain exactly 10 checkpoints, got ${manifest.tasks.length}`);
  }

  const taskIds = new Set();
  const presentIds = new Set(manifest.tasks.map((task) => task?.id).filter(Boolean));
  for (const expected of EXPECTED_IDS) {
    if (!presentIds.has(expected)) add(`missing required checkpoint id: ${expected}`);
  }
  for (const id of presentIds) {
    if (!EXPECTED_IDS.includes(id)) add(`unexpected checkpoint id: ${id}`);
  }

  const referenceCommit = manifest.source?.referenceCommit || "";
  const referenceShort = referenceCommit.slice(0, 7);
  const promptForbidden = [
    referenceCommit,
    referenceShort,
    ...REFERENCE_ONLY_PATHS,
  ].filter(Boolean);

  manifest.tasks.forEach((task, index) => {
    const where = `tasks[${index}]${task?.id ? ` (${task.id})` : ""}`;
    if (!isObject(task)) {
      add(`${where} must be an object`);
      return;
    }
    for (const key of [
      "id", "ac", "lane", "bucket", "difficulty", "source", "provenance",
      "start", "prompt", "promptSha256", "checker", "timeoutMs", "checks",
      "negative", "expected",
    ]) {
      if (!(key in task)) add(`${where} missing field: ${key}`);
    }

    if (!nonEmptyString(task.id)) {
      add(`${where}.id must be a non-empty string`);
    } else {
      if (taskIds.has(task.id)) add(`${where} duplicate task id: ${task.id}`);
      taskIds.add(task.id);
    }

    if (!Array.isArray(task.ac) || task.ac.length === 0) {
      add(`${where}.ac must be a non-empty array`);
    } else {
      for (const ac of task.ac) {
        if (!nonEmptyString(ac) || !acIds.has(ac)) add(`${where} references unknown AC id: ${ac}`);
      }
    }

    if (!LANES.has(task.lane)) add(`${where}.lane invalid: ${JSON.stringify(task.lane)}`);
    if (!BUCKETS.has(task.bucket)) add(`${where}.bucket invalid: ${JSON.stringify(task.bucket)}`);
    if (!DIFFICULTIES.has(task.difficulty)) add(`${where}.difficulty invalid: ${JSON.stringify(task.difficulty)}`);
    if (!nonEmptyString(task.source)) add(`${where}.source must be a non-empty string`);

    if (!isObject(task.provenance)) {
      add(`${where}.provenance must be an object`);
    } else {
      if (!nonEmptyString(task.provenance.kind)) add(`${where}.provenance.kind must be a non-empty string`);
      if (!nonEmptyString(task.provenance.ref)) add(`${where}.provenance.ref must be a non-empty string`);
    }

    if (!isObject(task.start)) {
      add(`${where}.start must be an object`);
    } else {
      if (!nonEmptyString(task.start.baselineCommit)) {
        add(`${where}.start.baselineCommit must be a non-empty string`);
      } else if (task.start.baselineCommit !== manifest.source?.baselineCommit) {
        add(`${where}.start.baselineCommit must match source.baselineCommit`);
      }
      if (!Array.isArray(task.start.allowedPaths) || task.start.allowedPaths.length === 0) {
        add(`${where}.start.allowedPaths must be a non-empty array`);
      }
      if (!Array.isArray(task.start.forbiddenPaths) || task.start.forbiddenPaths.length === 0) {
        add(`${where}.start.forbiddenPaths must be a non-empty array`);
      }
      if (task.start.state !== undefined && !START_STATES.has(task.start.state)) {
        add(`${where}.start.state must be one of B0, B1, B2`);
      }
    }

    if (!nonEmptyString(task.prompt)) {
      add(`${where}.prompt must be a non-empty string`);
    } else {
      const words = wordCount(task.prompt);
      if (words < 80 || words > 200) add(`${where}.prompt must be 80-200 words, got ${words}`);
      const actualHash = sha256Text(task.prompt);
      if (!nonEmptyString(task.promptSha256) || task.promptSha256.toLowerCase() !== actualHash) {
        add(`${where}.promptSha256 mismatch: manifest=${task.promptSha256} actual=${actualHash}`);
      }
      const lowerPrompt = task.prompt.toLowerCase();
      for (const token of promptForbidden) {
        if (lowerPrompt.includes(token.toLowerCase())) {
          add(`${where}.prompt leaks forbidden reference token: ${token}`);
        }
      }
      if (/\btest_[a-z0-9_]+\b/i.test(task.prompt)) {
        add(`${where}.prompt contains a hidden test name pattern`);
      }
    }

    if (!nonEmptyString(task.checker)) add(`${where}.checker must be a non-empty string`);
    if (!Number.isInteger(task.timeoutMs) || task.timeoutMs <= 0) {
      add(`${where}.timeoutMs must be a positive integer`);
    }

    if (!Array.isArray(task.checks) || task.checks.length === 0) {
      add(`${where}.checks must be a non-empty array`);
    } else {
      const checkIds = new Set();
      task.checks.forEach((check, checkIndex) => {
        const checkWhere = `${where}.checks[${checkIndex}]`;
        if (!isObject(check)) {
          add(`${checkWhere} must be an object`);
          return;
        }
        for (const key of ["id", "group", "kind"]) {
          if (!nonEmptyString(check[key])) add(`${checkWhere}.${key} must be a non-empty string`);
        }
        if (nonEmptyString(check.id)) {
          if (checkIds.has(check.id)) add(`${where} duplicate check id: ${check.id}`);
          checkIds.add(check.id);
        }
        if (!CHECK_GROUPS.has(check.group)) add(`${checkWhere}.group invalid: ${JSON.stringify(check.group)}`);
        if (!CHECK_KINDS.has(check.kind)) add(`${checkWhere}.kind invalid: ${JSON.stringify(check.kind)}`);
      });
    }

    if (!nonEmptyString(task.negative)) add(`${where}.negative must be a non-empty string`);
    if (!isObject(task.expected)) {
      add(`${where}.expected must be an object`);
    } else {
      if (!nonEmptyString(task.expected.baseline)) add(`${where}.expected.baseline must be a non-empty string`);
      if (!nonEmptyString(task.expected.target)) add(`${where}.expected.target must be a non-empty string`);
    }
  });

  return { errors, acIds };
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`qualify: ${error.message}`);
  console.error(usage());
  process.exit(1);
}

if (args.help) {
  console.log(usage());
  process.exit(0);
}

if (!args.manifest || !args.spec) {
  console.error("qualify: --manifest and --spec are required");
  console.error(usage());
  process.exit(1);
}

let manifest;
let specBuffer;
try {
  manifest = JSON.parse(readFileSync(resolve(args.manifest), "utf8"));
  specBuffer = readFileSync(resolve(args.spec));
} catch (error) {
  console.error(`qualify: cannot read input: ${error.message}`);
  process.exit(1);
}

const { errors, acIds } = validateManifest(manifest, specBuffer, specBuffer.toString("utf8"));
if (errors.length > 0) {
  console.error(`qualify: FAILED (${errors.length} error(s))`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log("qualify: OK");
console.log(`manifest: ${args.manifest}`);
console.log(`tasks: ${manifest.tasks.length}`);
console.log(`acIds: ${acIds.size}`);
console.log(`promptHashes: ${manifest.tasks.length}`);
console.log(`specSha256: ${manifest.source.taskSpecSha256}`);
console.log(`referenceCommit: ${manifest.source.referenceCommit}`);
