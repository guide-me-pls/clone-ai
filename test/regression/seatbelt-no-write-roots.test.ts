import assert from "node:assert/strict";
import test from "node:test";

import { buildSeatbeltProfile } from "../../src/authority/seatbelt.ts";

test("seatbelt only allows file writes through named roots", () => {
  const home = "/Users/example";
  const grants = { readRoots: [] as string[], writeRoots: [] as string[], network: false, dropped: [] };
  const deny = "(deny file-write*)";
  const devices = '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))';
  const empty = buildSeatbeltProfile({ grants, home });
  assert.equal(empty.split("\n").some((line) => /^\(allow file-write\*\s*\)$/.test(line)), false);
  assert.ok(empty.includes(deny));
  assert.ok(empty.includes(devices));

  const root = "/workspace";
  const extra = "/agent-state";
  for (const [writeRoots, extraWriteRoots, expected] of [
    [[root], [], `(allow file-write* (subpath "${root}"))`],
    [[], [extra], `(allow file-write* (subpath "${extra}"))`],
    [[root], [extra], `(allow file-write* (subpath "${root}") (subpath "${extra}"))`],
  ] as const) {
    const profile = buildSeatbeltProfile({ grants: { ...grants, writeRoots: [...writeRoots] }, home, extraWriteRoots });
    assert.ok(profile.includes(`${deny}\n${expected}\n${devices}`));
  }
});
