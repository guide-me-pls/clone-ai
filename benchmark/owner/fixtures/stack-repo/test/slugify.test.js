import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("slugify lowercases and joins words with hyphens", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("  Clone AI 2026 "), "clone-ai-2026");
});

test("slugify collapses runs of separators", () => {
  assert.equal(slugify("a__b  c"), "a-b-c");
  assert.equal(slugify("--edges--"), "edges");
});
