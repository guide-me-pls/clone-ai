import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareRecords } from "../benchmark/compare.ts";
import {
  captureEnvironmentEnvelope,
  detectProxyMode,
  environmentEnvelopeReasons,
  hostEnvironment,
  type EnvironmentEnvelope,
} from "../benchmark/environment-envelope.ts";
import {
  IncompatibleRunError,
  compatibilityReasons,
  type RunRecord,
} from "../benchmark/run-record.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

const fixedHost = {
  platform: "darwin",
  release: "25.0.0",
  arch: "arm64",
  cpuModel: "Apple M5 Pro",
  cpuCount: 18,
  memoryBytes: 24 * 1024 ** 3,
  nodeVersion: "v26.0.0",
};

async function fixedEnvelope(overrides: Partial<Parameters<typeof captureEnvironmentEnvelope>[0]> = {}): Promise<EnvironmentEnvelope> {
  return captureEnvironmentEnvelope({
    model: "m",
    endpoint: "http://127.0.0.1:1",
    effort: "high",
    temperature: 0.5,
    seed: 42,
    timeoutMs: 600_000,
    maxTokens: 1_500_000,
    maxCalls: 20,
    maxSamples: 90,
    environment: { HTTPS_PROXY: "http://proxy.invalid:8080" },
    harness: { gitCommit: "a".repeat(40), dirty: false },
    host: fixedHost,
    now: new Date("2026-12-26T00:00:00.000Z"),
    ...overrides,
  });
}

test("captureEnvironmentEnvelope records host, runtime, sampling, caps, proxy mode and harness commit", async () => {
  const envelope = await fixedEnvelope();
  assert.deepEqual(envelope, {
    version: 1,
    capturedAt: "2026-12-26T00:00:00.000Z",
    os: { platform: "darwin", release: "25.0.0", arch: "arm64" },
    arch: "arm64",
    cpu: { model: "Apple M5 Pro", count: 18 },
    memoryBytes: 24 * 1024 ** 3,
    nodeVersion: "v26.0.0",
    model: "m",
    endpoint: "http://127.0.0.1:1",
    effort: "high",
    temperature: 0.5,
    seed: 42,
    timeoutMs: 600_000,
    maxTokens: 1_500_000,
    maxCalls: 20,
    maxSamples: 90,
    proxyMode: "env",
    harness: { gitCommit: "a".repeat(40), dirty: false },
  });

  const host = hostEnvironment();
  assert.equal(host.platform, process.platform);
  assert.equal(host.arch, process.arch);
  assert.equal(host.nodeVersion, process.version);
  assert.ok(host.cpuCount > 0);
  assert.ok(host.memoryBytes > 0);
  assert.ok(host.cpuModel.length > 0);

  assert.equal(detectProxyMode({}), "direct");
  assert.equal(detectProxyMode({ HTTP_PROXY: "http://proxy.invalid" }), "env");
  assert.equal(detectProxyMode({ https_proxy: " " }), "direct");
  assert.equal(detectProxyMode({ ALL_PROXY: "socks5://proxy.invalid" }), "env");

  const fromGit = await fixedEnvelope({ harness: undefined, repoDirectory: repositoryRoot });
  assert.match(fromGit.harness.gitCommit, /^[0-9a-f]{40}$/);
  assert.equal(typeof fromGit.harness.dirty, "boolean");
});

test("environmentEnvelopeReasons names every environment mismatch and ignores the harness commit", async () => {
  const base = await fixedEnvelope();
  assert.deepEqual(environmentEnvelopeReasons(base, base), []);
  assert.deepEqual(environmentEnvelopeReasons(undefined, base), [], "a legacy baseline has no envelope to mismatch");
  assert.deepEqual(environmentEnvelopeReasons(base, undefined), [], "a legacy run has no envelope to mismatch");

  const mutations: Array<[string, (envelope: EnvironmentEnvelope) => void]> = [
    ["os.platform", (envelope) => { envelope.os.platform = "linux"; }],
    ["os.release", (envelope) => { envelope.os.release = "6.1.0"; }],
    ["os.arch", (envelope) => { envelope.os.arch = "x64"; }],
    ["arch", (envelope) => { envelope.arch = "x64"; }],
    ["cpu.model", (envelope) => { envelope.cpu.model = "Other CPU"; }],
    ["cpu.count", (envelope) => { envelope.cpu.count = 8; }],
    ["memoryBytes", (envelope) => { envelope.memoryBytes = 16 * 1024 ** 3; }],
    ["nodeVersion", (envelope) => { envelope.nodeVersion = "v24.0.0"; }],
    ["timeoutMs", (envelope) => { envelope.timeoutMs = 120_000; }],
    ["maxTokens", (envelope) => { envelope.maxTokens = 2_048; }],
    ["maxCalls", (envelope) => { envelope.maxCalls = 10; }],
    ["maxSamples", (envelope) => { envelope.maxSamples = 30; }],
    ["proxyMode", (envelope) => { envelope.proxyMode = "direct"; }],
    ["model", (envelope) => { envelope.model = "other"; }],
    ["endpoint", (envelope) => { envelope.endpoint = "http://127.0.0.1:2"; }],
    ["effort", (envelope) => { envelope.effort = "low"; }],
    ["temperature", (envelope) => { envelope.temperature = 0; }],
    ["seed", (envelope) => { envelope.seed = 7; }],
  ];
  for (const [label, mutate] of mutations) {
    const changed = structuredClone(base);
    mutate(changed);
    const reasons = environmentEnvelopeReasons(base, changed);
    assert.equal(reasons.length, 1, `${label}: ${reasons.join("; ")}`);
    assert.ok(reasons[0]!.startsWith(`environment ${label} differs: baseline `), reasons[0]);
  }

  const moved = structuredClone(base);
  moved.harness.gitCommit = "b".repeat(40);
  assert.deepEqual(environmentEnvelopeReasons(base, moved), [], "the harness commit is the measured change, not a mismatch");

  const cross = structuredClone(base);
  cross.model = "other";
  cross.endpoint = "http://127.0.0.1:2";
  cross.effort = "low";
  cross.temperature = 0;
  cross.seed = 7;
  assert.equal(environmentEnvelopeReasons(base, cross).length, 5);
  assert.deepEqual(environmentEnvelopeReasons(base, cross, "baseline", { allowDifferentModel: true }), []);
  const otherHost = structuredClone(cross);
  otherHost.os.platform = "linux";
  assert.equal(
    environmentEnvelopeReasons(base, otherHost, "baseline", { allowDifferentModel: true }).length,
    1,
    "the flag does not excuse a different host",
  );
});

function syntheticRecord(environment?: EnvironmentEnvelope): RunRecord {
  return {
    ranAt: "2026-12-26T00:00:00.000Z",
    model: "m",
    endpoint: "http://127.0.0.1:1",
    effort: "high",
    temperature: 0.5,
    seed: 42,
    ...(environment === undefined ? {} : { environment }),
    taskSetVersion: "main-agent-0123456789ab",
    repeat: 1,
    tasks: [],
    records: [{
      runtime: "native", taskId: "a", expectation: "direct", prompt: "p", passed: true,
      durationMs: 1, totalTokens: 1, modelCalls: 1, toolCalls: [], runs: 0, replyLength: 1, journalEvents: 1,
    }],
    summary: { repeat: 1, native: { passed: 1, samples: 1 } },
  };
}

test("compatibilityReasons and compareRecords refuse an envelope mismatch but tolerate legacy records", async () => {
  const base = await fixedEnvelope();
  const changed = structuredClone(base);
  changed.os.platform = "linux";
  const baseline = syntheticRecord(base);
  const run = syntheticRecord(changed);
  const reasons = compatibilityReasons(baseline, run);
  assert.deepEqual(reasons, ["environment os.platform differs: baseline darwin, run linux."]);
  assert.throws(
    () => compareRecords(baseline, run),
    (error: unknown) => {
      assert.ok(error instanceof IncompatibleRunError);
      assert.deepEqual(error.reasons, reasons);
      return true;
    },
  );
  assert.deepEqual(compatibilityReasons(syntheticRecord(undefined), baseline), [], "a legacy record without an envelope still compares");
  assert.equal(compareRecords(syntheticRecord(undefined), baseline, { samples: 20, seed: 1 }).decision, "NO_CHANGE");
});

