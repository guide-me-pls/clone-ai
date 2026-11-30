import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/cli.js";

test("parseArgs reads the supported flags", () => {
  assert.deepEqual(parseArgs(["--quiet", "--verbose", "--input=a.csv"]), { quiet: true, verbose: true, json: false, input: "a.csv" });
});

test("parseArgs turns on JSON output", () => {
  assert.equal(parseArgs(["--json"]).json, true);
});

test("parseArgs rejects an unknown flag", () => {
  assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
});
