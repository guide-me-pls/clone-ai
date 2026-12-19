import assert from "node:assert/strict";
import test from "node:test";

import { render } from "../src/index.mjs";

test("interpolation escapes HTML and supports dot paths", () => {
  assert.equal(render("Hi {{name}}!", { name: "<b>" }), "Hi &lt;b&gt;!");
  assert.equal(render("{{a.b}}", { a: { b: "x" } }), "x");
  assert.equal(render("{{missing}}", {}), "");
});

test("triple braces are raw", () => {
  assert.equal(render("{{{html}}}", { html: "<b>x</b>" }), "<b>x</b>");
});

test("if/else uses JavaScript truthiness", () => {
  assert.equal(render("{{#if ok}}Y{{else}}N{{/if}}", { ok: 1 }), "Y");
  assert.equal(render("{{#if ok}}Y{{else}}N{{/if}}", { ok: 0 }), "N");
});

test("each iterates arrays with @index and parent scope", () => {
  assert.equal(render("{{#each items}}[{{this}}]{{/each}}", { items: [1, 2] }), "[1][2]");
  assert.equal(render("{{#each items}}{{@index}}:{{name}};{{/each}}", { items: [{ name: "a" }, { name: "b" }] }), "0:a;1:b;");
  assert.equal(render("{{#each items}}{{prefix}}{{this}}{{/each}}", { prefix: "-", items: [1, 2] }), "-1-2");
});

test("comments are ignored", () => {
  assert.equal(render("a{{! note }}b", {}), "ab");
});
