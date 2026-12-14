import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("produce lowercase slugs", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("  Clone AI 2026 "), "clone-ai-2026");
});

test("collapse separators", () => {
  assert.equal(slugify("a__b  c"), "a-b-c");
  assert.equal(slugify("--edges--"), "edges");
});
