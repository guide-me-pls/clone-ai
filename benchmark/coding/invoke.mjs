import { readFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function normalizeOutcome(result) {
  const undefinedKeys = [];
  const seen = new WeakSet();
  const visit = (value, path, arrayElement) => {
    if (value === undefined) {
      if (arrayElement || path.length === 0) {
        throw new TypeError(path.length === 0 ? "result is undefined" : "array element is undefined");
      }
      undefinedKeys.push(path.join("."));
      return;
    }
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError("non-finite number");
      return;
    }
    if (typeof value !== "object") throw new TypeError(`unsupported ${typeof value} value`);
    if (seen.has(value)) throw new TypeError("cyclic result");
    seen.add(value);
    try {
      if (typeof value.toJSON === "function") throw new TypeError("toJSON is not JSON-safe");
      if (Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) {
          throw new TypeError("sparse or non-index array");
        }
        for (let index = 0; index < value.length; index += 1) {
          visit(value[index], [...path, String(index)], true);
        }
        return;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("non-plain object");
      if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("symbol-keyed property");
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key], false);
    } finally {
      seen.delete(value);
    }
  };
  visit(result, [], false);
  return { returns: result, ...(undefinedKeys.length === 0 ? {} : { undefinedKeys: undefinedKeys.sort() }) };
}

const readInput = () => JSON.parse(readFileSync(0, "utf8"));
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain && process.argv[2] === "invoke") {
  const [, , , entry, exportName] = process.argv;
  const args = readInput();
  const fn = (await import(pathToFileURL(`/submission/${entry}`).href))[exportName];
  if (typeof fn !== "function") throw new TypeError(`Missing function export ${exportName}`);

  let outcome;
  try {
    const result = await fn(...args);
    try {
      outcome = normalizeOutcome(result);
    } catch (error) {
      outcome = { mismatch: `result is not JSON-safe: ${error instanceof Error ? error.message : String(error)}` };
    }
  } catch (error) {
    outcome = { throws: typeof error?.message === "string" ? error.message : String(error) };
  }
  writeSync(3, JSON.stringify(outcome));
} else if (isMain) {
  const { entry, exportName, inputs } = readInput();
  const outcomes = inputs.map((args) => {
    const result = spawnSync(process.execPath, [
      "--permission", "--allow-fs-read=/submission", "--allow-fs-read=/verifier.mjs",
      "/verifier.mjs", "invoke", entry, exportName,
    ], {
      input: JSON.stringify(args),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      timeout: 1_500,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
    if (result.error) return { error: result.error.code ?? "could not run candidate" };
    if (result.status !== 0) return { error: `candidate exited ${result.status ?? result.signal}` };
    try {
      return JSON.parse(result.output[3]);
    } catch {
      return { error: "candidate did not return a serializable result" };
    }
  });
  process.stdout.write(JSON.stringify(outcomes));
}
