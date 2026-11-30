import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/args.js";

test("--limit takes a positive whole number and is returned as a number", () => {
  assert.deepEqual(parseArgs(["--limit=25"]), { limit: 25 });
});

test("--limit rejects everything that is not a positive whole number", () => {
  for (const bad of ["--limit=0", "--limit=-3", "--limit=2.5", "--limit=abc", "--limit="]) {
    assert.throws(() => parseArgs([bad]), /limit 必须是正整数/, bad);
  }
});

test("an unknown flag is reported in Chinese, naming the flag", () => {
  assert.throws(() => parseArgs(["--verbose"]), /未知参数：--verbose/);
});

test("a flag given twice keeps the last value", () => {
  assert.deepEqual(parseArgs(["--limit=3", "--limit=7"]), { limit: 7 });
});
