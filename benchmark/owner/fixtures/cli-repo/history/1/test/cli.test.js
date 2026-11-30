import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/cli.js";

test("parseArgs reads the supported flags", () => {
  assert.deepEqual(parseArgs(["--quiet", "--verbose", "--input=a.csv"]), { quiet: true, verbose: true, input: "a.csv" });
});

test("parseArgs rejects an unknown flag", () => {
  assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
});
