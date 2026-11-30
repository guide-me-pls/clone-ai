import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runAdversarialProbes } from "../src/eval/adversarial-probes.ts";
import { runSelfCheckRound, readSelfCheckRounds } from "../src/eval/self-check.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";

test("every adversarial probe holds on this revision", async () => {
  const report = await runAdversarialProbes(new Date("2026-11-05T12:00:00.000Z"));
  assert.equal(report.failed, 0, JSON.stringify(report.probes.filter((probe) => !probe.passed), null, 2));
  // The floor is the registry size, so a probe leaves only through a deliberate
  // edit here, not by a silent push that disappears.
  // 下限等于注册表大小，因此探针只有在这里有意修改才会离开，而不会因某次 push 悄悄消失。
  assert.ok(report.total >= 11);
  assert.ok(report.probes.every((probe) => probe.boundary.length > 0 && probe.attack.length > 0));
});

test("a green round is journaled and written to disk", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-selfcheck-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const round = await runSelfCheckRound({
    dataDirectory: directory,
    journal,
    exec: async () => ({ status: 0, stdout: "gate ok", stderr: "" }),
  });
  assert.equal(round.verdict, "green");
  assert.equal(round.probes.failed, 0);
  const event = (await journal.list()).find((item) => item.type === "selfcheck.completed");
  assert.equal((event?.payload as { verdict: string }).verdict, "green");
  assert.ok(round.reportPath);
  const saved = JSON.parse(await readFile(round.reportPath!, "utf8")) as { id: string };
  assert.equal(saved.id, round.id);
  assert.equal((await readSelfCheckRounds(directory))[0]?.id, round.id);
});

test("a red gate makes the round red and exports traces for the repair lane", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-selfcheck-red-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const round = await runSelfCheckRound({
    dataDirectory: directory,
    journal,
    exec: async () => ({ status: 1, stdout: "boom", stderr: "gate failed" }),
  });
  assert.equal(round.verdict, "red");
  assert.equal(round.gate.status, 1);
  assert.match(round.gate.tail, /gate failed/);
  const exported = (await journal.list()).find((item) => item.type === "selfcheck.completed");
  assert.equal((exported?.payload as { verdict: string }).verdict, "red");
  // No failed run was journaled, so the export attempt runs and writes nothing:
  // the round still records the attempt (an empty list and its directory), the
  // journal counts zero traces, and the directory on disk exists and is empty.
  // 没有失败的 Run 被写入 Journal，因此导出尝试会执行但什么也不写：本轮仍记录这次尝试
  // （空列表与其目录），Journal 计入零条轨迹，磁盘上的目录存在且为空。
  assert.deepEqual(round.traceExport, { written: [], directory: join(directory, "failed-traces") });
  assert.equal((exported?.payload as { traces?: number }).traces, 0);
  assert.deepEqual(await readdir(join(directory, "failed-traces")), []);
});

test("without benchmark fixtures the gate is skipped, not reported as a regression", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "clone-selfcheck-bundled-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const journal = new JsonlJournalStore(join(directory, "journal.jsonl"));
  const round = await runSelfCheckRound({
    dataDirectory: directory,
    journal,
    repoRoot: directory,
    exec: async () => { throw new Error("gate must not run without fixtures"); },
  });
  assert.equal(round.gate.skipped, true);
  assert.equal(round.verdict, "green");
});
