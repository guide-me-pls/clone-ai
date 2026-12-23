// Manifest/suite loader for computer-use-long (issue #99).
// 支持默认 8 题、authority 4 题以及显式 manifest JSON 文件，互不改写原有题目。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { LONG_CASES } from "./tasks.mjs";
import { AUTHORITY_CASES } from "./authority-tasks.mjs";

export const AUTHORITY_SUITE_NAME = "computer-use-long-authority";

export function loadManifestFile(path) {
  return JSON.parse(readFileSync(resolve(path), "utf8"));
}

export function selectLongCases(options = {}) {
  const { suite, manifestPath, manifest, onlyIds } = options;
  const catalog = [...LONG_CASES, ...AUTHORITY_CASES];
  let cases = LONG_CASES;
  let datasetName = "computer-use-long";
  let datasetVersion = "1.0.0";

  if (suite === "authority" || manifestPath !== undefined) {
    datasetName = AUTHORITY_SUITE_NAME;
    if (suite !== undefined && suite !== "authority" && suite !== "computer-use-long") {
      throw new Error(`unknown suite: ${suite}`);
    }
    const doc = manifest ?? (manifestPath !== undefined ? loadManifestFile(manifestPath) : { taskIds: AUTHORITY_CASES.map((item) => item.id) });
    datasetName = doc.name ?? datasetName;
    datasetVersion = doc.version ?? datasetVersion;
    const pool = [...catalog, ...(Array.isArray(doc.tasks) ? doc.tasks : [])];
    const wanted = doc.taskIds;
    if (Array.isArray(wanted) && wanted.length > 0) {
      cases = wanted.map((id) => {
        const found = pool.find((item) => item.id === id);
        if (!found) throw new Error(`manifest task not found: ${id}`);
        return found;
      });
    } else {
      cases = AUTHORITY_CASES;
    }
  } else if (suite === "computer-use-long") {
    cases = LONG_CASES;
  } else if (suite !== undefined) {
    throw new Error(`unknown suite: ${suite}`);
  }

  if (onlyIds !== undefined) {
    const ids = onlyIds instanceof Set ? onlyIds : new Set(onlyIds);
    cases = cases.filter((item) => ids.has(item.id));
  }
  return { cases, datasetName, datasetVersion };
}
