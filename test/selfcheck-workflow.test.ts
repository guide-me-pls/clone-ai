import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const workflowPath = join(process.cwd(), ".github", "workflows", "selfcheck.yml");

async function workflow(): Promise<string> {
  return readFile(workflowPath, "utf8");
}

test("the self-check workflow is scheduled daily at 10:00 Asia/Shanghai and manually dispatchable", async () => {
  const source = await workflow();
  assert.match(source, /^\s*schedule:\s*$/m);
  assert.match(source, /cron:\s*["']0 2 \* \* \*["']/);
  assert.match(source, /^\s*workflow_dispatch:\s*$/m);
  assert.match(source, /timeout-minutes:\s*45\b/);
});

test("the self-check workflow runs deterministic --full without repair and uploads evidence", async () => {
  const source = await workflow();
  assert.match(source, /CLONE_AI_DATA_DIR:\s*\$\{\{\s*github\.workspace\s*\}\}\/\.automation\/selfcheck/);
  assert.match(source, /run:\s*npm run selfcheck -- --full\b/);
  assert.doesNotMatch(source, /--repair\b/);
  assert.doesNotMatch(source, /\$\{\{\s*secrets\./);
  assert.match(source, /uses:\s*actions\/upload-artifact@v4/);
  assert.match(source, /if:\s*always\(\)/);
  assert.match(source, /\.automation\/selfcheck\/selfcheck\//);
  assert.match(source, /\.automation\/selfcheck\/failed-traces\//);
});
