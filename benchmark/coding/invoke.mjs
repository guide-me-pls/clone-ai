import { readFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const readInput = () => JSON.parse(readFileSync(0, "utf8"));

if (process.argv[2] === "invoke") {
  const [, , , entry, exportName] = process.argv;
  const args = readInput();
  const stringify = JSON.stringify;
  const keys = Object.keys;
  const fn = (await import(pathToFileURL(`/submission/${entry}`).href))[exportName];
  if (typeof fn !== "function") throw new TypeError(`Missing function export ${exportName}`);

  let outcome;
  try {
    const result = await fn(...args);
    const undefinedKeys = result && typeof result === "object" && !Array.isArray(result)
      ? keys(result).filter((key) => result[key] === undefined).sort()
      : [];
    outcome = { returns: result, ...(undefinedKeys.length === 0 ? {} : { undefinedKeys }) };
  } catch (error) {
    outcome = { throws: typeof error?.message === "string" ? error.message : String(error) };
  }
  writeSync(3, stringify(outcome));
} else {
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
