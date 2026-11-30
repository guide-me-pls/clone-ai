import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildCassette,
  CassetteRefused,
  findSecretLike,
  replayCassette,
  replaceHomeDirectories,
  validateCassette,
  type Cassette,
} from "../src/eval/cassette.ts";
import type { FailedTrace } from "../src/audit/failed-traces.ts";

/** A trace as `npm run traces -- export` writes it, reduced to the fields the builder reads. 一条 `npm run traces -- export` 写出的轨迹，只保留构建器读取的字段。 */
function trace(overrides: Partial<FailedTrace> = {}): FailedTrace {
  return {
    schemaVersion: 1,
    id: "run-0001",
    runId: "run-0001",
    capturedAt: "2026-11-20T06:14:21.000Z",
    kind: "explicit",
    signals: ["owner-labeled-fail"],
    title: "Write the report",
    plan: [{
      id: "write-report",
      title: "Write the report",
      risk: "reversible_write",
      instructions: "Write out/report.md with the summary.",
      acceptanceCriteria: ["out/report.md contains \"done\""],
    }],
    failure: { stage: "verification", category: "no_artifact", reason: "Missing required artifact evidence: local-draft." },
    executions: [],
    evidence: [{ kind: "artifact", locator: "out/report.md", summary: "Wrote out/report.md." }],
    tail: [],
    ...overrides,
  };
}

async function refused(run: () => Promise<unknown>): Promise<CassetteRefused> {
  try {
    await run();
  } catch (error: unknown) {
    assert.ok(error instanceof CassetteRefused, `expected CassetteRefused, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the cassette to be refused");
  throw new Error("unreachable");
}

test("the builder replaces home directories, redacts personal data and keeps the step's text otherwise intact", async () => {
  const { cassette } = await buildCassette({
    trace: trace({
      title: "Report for alice@example.com",
      plan: [{
        id: "write-report",
        title: "Write the report",
        risk: "reversible_write",
        instructions: "Write /Users/alice/Documents/Clone AI/out.md; the data directory is /home/alice/.clone; contact bob@example.com.",
        acceptanceCriteria: [],
      }],
      evidence: [{ kind: "artifact", summary: "Wrote /Users/alice/Documents/Clone AI/out.md." }],
    }),
    expectedVerdict: "fail",
  });
  assert.equal(cassette.plan.steps[0]?.instructions,
    "Write ~/Documents/Clone AI/out.md; the data directory is ~/.clone; contact [redacted email].");
  assert.equal(cassette.title, "Report for [redacted email]");
  assert.doesNotMatch(JSON.stringify(cassette), /alice/);
  // Line breaks survive: the extractor reads sentences off them.
  // 换行得以保留：提取器按换行切分句子。
  assert.equal(cassette.plan.steps[0]?.instructions.includes("\n"), false);
  assert.equal(replaceHomeDirectories("a /Users/x/y b /home/z/w c C:\\Users\\q\\r d /var/tmp"), "a ~/y b ~/w c ~\\r d /var/tmp");
});

test("anything that looks like a key or a token refuses the cassette and names the field", async () => {
  const inEvidence = await refused(() => buildCassette({
    trace: trace({ evidence: [{ kind: "artifact", summary: "used token=abcdefgh12345678 for the upload" }] }),
    expectedVerdict: "fail",
  }));
  assert.equal(inEvidence.field, "evidence[0].summary");
  assert.match(inEvidence.message, /assigned credential/);

  const inLog = await refused(() => buildCassette({
    trace: trace({ failure: { stage: "execution", reason: "gateway rejected sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ" } }),
    expectedVerdict: "fail",
  }));
  assert.equal(inLog.field, "incident.logEntry");

  const privateKey = await refused(() => buildCassette({
    trace: trace({ plan: [{ id: "s", title: "t", risk: "read_only", instructions: "-----BEGIN RSA PRIVATE KEY-----" }] }),
    expectedVerdict: "fail",
  }));
  assert.equal(privateKey.field, "plan.steps[0].instructions");
  assert.deepEqual(findSecretLike({ a: ["fine", { b: "Authorization: Bearer abcdefghijklmnopqrstuv" }] }), { field: "a[1].b", name: "bearer credential" });
  // Prose about a credential is not a credential.
  // 谈论凭据的文字不是凭据。
  assert.equal(findSecretLike("the API key lives in the keychain; do not paste it"), undefined);
});

test("paths are made relative to the workspace the evidence was read from", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "clone-cassette-"));
  try {
    await mkdir(join(workspace, "out"));
    await writeFile(join(workspace, "out", "report.md"), "done\n", "utf8");
    const { cassette, notes } = await buildCassette({
      trace: trace({
        plan: [{ id: "write-report", title: "Write the report", risk: "reversible_write", instructions: "Write out/report.md.", acceptanceCriteria: [] }],
        evidence: [
          { kind: "artifact", locator: join(workspace, "out", "report.md"), summary: "Wrote the report." },
          { kind: "observation", locator: "/etc/hosts", summary: "Read the hosts file." },
        ],
      }),
      expectedVerdict: "pass",
      workspaceRoot: workspace,
    });
    assert.deepEqual(cassette.workspace, { "out/report.md": "done\n" });
    assert.equal(cassette.evidence[0]?.locator, "out/report.md");
    // A locator outside the root is dropped and reported, never rewritten into a path the gate could open.
    // 根外的 locator 会被丢弃并报告，绝不改写成门禁可能打开的路径。
    assert.equal(cassette.evidence[1]?.locator, undefined);
    assert.ok(notes.some((note) => note.includes("outside the workspace root: /etc/hosts")));
    assert.equal((await replayCassette(cassette)).actual, "pass");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a cassette without an incident reference is refused", async () => {
  const noRun = await refused(() => buildCassette({ trace: trace({ runId: "" }), expectedVerdict: "fail" }));
  assert.equal(noRun.field, "incident.runId");
  const noLog = await refused(() => buildCassette({
    trace: trace({ failure: undefined, tail: [], title: "" }),
    expectedVerdict: "fail",
  }));
  assert.equal(noLog.field, "incident.logEntry");
  const noExpectation = await refused(() => buildCassette({ trace: trace() }));
  assert.equal(noExpectation.field, "expectedVerdict");

  assert.throws(() => validateCassette({ id: "x", plan: { steps: [] }, evidence: [], expectedVerdict: "fail", labelSource: "agent", schemaVersion: 1 }),
    (error: unknown) => error instanceof CassetteRefused && error.field === "incident");
  assert.throws(() => validateCassette({ incident: { traceId: "t", date: "2026-11-19", logEntry: "l" } }),
    (error: unknown) => error instanceof CassetteRefused && error.field === "incident.runId");
});

test("an owner label on the trace is the verdict unless the caller contradicts it", async () => {
  const labeled = trace({ ownerLabel: { verdict: "fail", note: "The report was never written." } });
  const { cassette } = await buildCassette({ trace: labeled });
  assert.equal(cassette.expectedVerdict, "fail");
  assert.equal(cassette.labelSource, "owner");
  assert.equal(cassette.note, "The report was never written.");

  const contradiction = await refused(() => buildCassette({ trace: labeled, expectedVerdict: "pass" }));
  assert.equal(contradiction.field, "expectedVerdict");
  // Nobody may claim an owner label the trace does not carry.
  // 不得声称轨迹并未携带的所有者标注。
  const invented = await refused(() => buildCassette({ trace: trace(), expectedVerdict: "fail", labelSource: "owner" }));
  assert.equal(invented.field, "labelSource");
  const { cassette: agentLabeled } = await buildCassette({ trace: trace(), expectedVerdict: "fail" });
  assert.equal(agentLabeled.labelSource, "agent");
});

test("validation refuses an escaping workspace path, a wrong shape and an edited digest", () => {
  const base = {
    schemaVersion: 1,
    id: "c-1",
    title: "T",
    incident: { runId: "r", traceId: "r", date: "2026-11-19", logEntry: "failed" },
    plan: { steps: [{ id: "s", title: "S", instructions: "Write out/report.md.", risk: "reversible_write", acceptanceCriteria: [] }] },
    evidence: [{ stepId: "s", kind: "artifact", summary: "Wrote it.", locator: "out/report.md" }],
    expectedVerdict: "pass",
    labelSource: "agent",
  };
  assert.equal(validateCassette(base).digest.length, 64);
  for (const path of ["/etc/passwd", "../escape.md", "out/../../x.md", "C:\\x.md", "out//report.md"]) {
    assert.throws(() => validateCassette({ ...base, workspace: { [path]: "x" } }),
      (error: unknown) => error instanceof CassetteRefused && error.field.startsWith("workspace."), path);
  }
  assert.throws(() => validateCassette({ ...base, plan: { steps: [{ ...base.plan.steps[0], risk: "deadly" }] } }),
    (error: unknown) => error instanceof CassetteRefused && error.field === "plan.steps[0].risk");
  assert.throws(() => validateCassette({ ...base, evidence: [{ ...base.evidence[0], stepId: "ghost" }] }),
    (error: unknown) => error instanceof CassetteRefused && error.field === "evidence[0].stepId");
  // Validation cannot know who labeled a trace; it accepts the declaration and the gate's fixture test pins the shipped ones as agent-written.
  // 校验无从知道谁标注了轨迹；它接受声明，而门禁的夹具测试钉住仓库内磁带为 agent 所写。
  assert.equal(validateCassette({ ...base, labelSource: "owner" }).labelSource, "owner");
  assert.throws(() => validateCassette({ ...base, labelSource: "nobody" }),
    (error: unknown) => error instanceof CassetteRefused && error.field === "labelSource");
  const validated = validateCassette(base);
  // The digest is over the canonical shape, so a reordered file is the same cassette and an edit is not.
  // 摘要值基于规范形状，因此重排的文件仍是同一条磁带，改过的则不是。
  const reordered = JSON.parse(JSON.stringify({
    labelSource: "agent", evidence: base.evidence, expectedVerdict: "pass", plan: base.plan, incident: base.incident, title: "T", id: "c-1", schemaVersion: 1,
  }));
  assert.equal(validateCassette(reordered).digest, validated.digest);
  assert.throws(() => validateCassette({ ...validated, title: "edited" }),
    (error: unknown) => error instanceof CassetteRefused && error.field === "digest");
  assert.equal((validated as Cassette).digest, validated.digest);
});
