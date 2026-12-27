/**
 * The composer's stall watchdog must tell a sleeping/frozen page from a dead
 * server, and every received chunk (including SSE keepalive comments) refreshes
 * its window. 输入区的停滞看门狗必须区分休眠/冻结的页面与死掉的服务端，并且每个收到的
 * 分块（包括 SSE 保活注释）都会刷新窗口。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the stall watchdog re-arms after a sleep-sized gap instead of aborting the turn", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function stallTimerSleepGap(");
  assert.ok(start >= 0, "stallTimerSleepGap must exist in apps/desktop/ui/app.js");
  const end = app.indexOf("\n}", start);
  assert.ok(end > start, "stallTimerSleepGap must be a top-level function");
  const { stallTimerSleepGap } = runInNewContext(`${app.slice(start, end + 2)}; ({ stallTimerSleepGap })`) as {
    stallTimerSleepGap: (armedAt: number, now: number, timeoutMs: number) => boolean;
  };
  assert.equal(stallTimerSleepGap(0, 180_000, 180_000), false);
  assert.equal(stallTimerSleepGap(0, 240_000, 180_000), false);
  assert.equal(stallTimerSleepGap(0, 270_000, 180_000), false);
  assert.equal(stallTimerSleepGap(0, 270_001, 180_000), true);
  assert.equal(stallTimerSleepGap(1_000, 601_000, 180_000), true);
  assert.match(
    app,
    /const armStallTimer = \(\) => \{[\s\S]*?const armedAt = Date\.now\(\);[\s\S]*?if \(stallTimerSleepGap\(armedAt, Date\.now\(\), STALL_TIMEOUT_MS\)\) \{\s*armStallTimer\(\);\s*return;\s*\}\s*controller\.abort\(\);/,
  );
});

test("receiving any SSE chunk refreshes the stall window, so keepalive comments count as liveness", async () => {
  const app = await read("apps/desktop/ui/app.js");
  assert.match(app, /const \{ value, done \} = await reader\.read\(\); if \(done\) break;\s*armStallTimer\(\);/);
  assert.match(app, /if \(!event \|\| !data\) continue;/);
});
