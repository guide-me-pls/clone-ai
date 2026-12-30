/**
 * Routine design choices are made by the agent: ask_owner is reserved for
 * decisions only the owner can make, so the owner is interrupted less.
 * 常规设计选择由 Agent 自主决定：ask_owner 只留给必须由所有者拍板的事，
 * 减少对所有人的打断。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { MAIN_AGENT_CHARTER, MAIN_AGENT_CHARTER_VERSION } from "../../src/main-agent/prompt.ts";

test("the charter prefers autonomous design choices over asking the owner", () => {
  assert.equal(MAIN_AGENT_CHARTER_VERSION, 34);
  assert.match(MAIN_AGENT_CHARTER, /Prefer momentum over interrogation/);
  assert.match(MAIN_AGENT_CHARTER, /explore 2–3 plausible approaches yourself/);
  assert.match(MAIN_AGENT_CHARTER, /pick the strongest one for the owner's goal/);
  assert.match(MAIN_AGENT_CHARTER, /state your assumption briefly, and continue without asking/);
  assert.match(MAIN_AGENT_CHARTER, /Use ask_owner only when the decision is genuinely the owner's/);
  assert.match(MAIN_AGENT_CHARTER, /irreversible or externally visible action/);
  assert.match(MAIN_AGENT_CHARTER, /missing fact or private preference only the owner can supply/);
  assert.doesNotMatch(MAIN_AGENT_CHARTER, /When you need the owner's choice before continuing/);
});

test("the ask_owner tool describes itself as a narrow exception", async () => {
  const source = await readFile(join(process.cwd(), "src", "main-agent", "native-runtime.ts"), "utf8");
  const start = source.indexOf('name: "ask_owner"');
  const end = source.indexOf("parameters: Type.Object", start);
  assert.ok(start >= 0 && end > start, "the ask_owner tool definition must exist");
  const description = source.slice(start, end).replace(/"\s*\+\s*"/g, "").replace(/\s+/g, " ");
  assert.match(description, /Do not ask for reversible design, naming, style, interpretation or implementation choices/);
  assert.match(description, /explore plausible approaches, pick the strongest one for the owner's goal, state your assumption and continue/);
  assert.match(description, /Use only when a decision is genuinely the owner's/);
  assert.match(description, /missing fact or private preference only the owner can supply/);
  assert.doesNotMatch(description, /Ask the owner to choose before you continue/);
});
