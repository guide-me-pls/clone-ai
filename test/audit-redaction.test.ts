import assert from "node:assert/strict";
import test from "node:test";

import { redactAuditText } from "../src/core/runtime.ts";

test("audit redaction keeps prose that follows a credential label", () => {
  const summary = "Rules: password: required → \"Password is required.\"; password: empty → error; token: missing; secret: checked.";
  assert.equal(redactAuditText(summary), summary);
});

test("audit redaction still hides quoted, opaque and structured credential values", () => {
  const raw = [
    "api_key=alpha-value-111",
    "token=beta-value-222",
    "password=\"hunter\"",
    "secret: s3cr3t!",
    "authorization: Bearer abcdefghijklmnop",
    "{\"password\":\"letmein\",\"note\":\"keep\"}",
  ].join("\n");
  const redacted = redactAuditText(raw);
  for (const value of ["alpha-value-111", "beta-value-222", "hunter", "s3cr3t!", "abcdefghijklmnop", "letmein"]) {
    assert.equal(redacted.includes(value), false, `${value} must be redacted`);
  }
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /"note":"keep"/);
});
