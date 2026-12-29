import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentModelRequest, AgentModelResponse } from "../src/agent/loop.ts";
import type { Scope } from "../src/authority/scope.ts";
import {
  ConnectorActionRegistry,
  MAX_CONNECTOR_ACTION_ARGUMENT_BYTES,
  validateConnectorActionArguments,
  type ActionConnector,
  type ConnectorActionRisk,
  type ConnectorActionResult,
} from "../src/connectors/action-connector.ts";
import type { JournalEvent, PlanStep, Run } from "../src/core/contracts.ts";
import { checkJournalInvariants } from "../src/core/invariants.ts";
import { JsonlJournalStore } from "../src/core/journal.ts";
import { DefaultPolicyEngine } from "../src/core/policy.ts";
import { CloneRuntime } from "../src/core/runtime.ts";
import { EvidenceVerifier } from "../src/core/verification.ts";
import { MemoryPipeline } from "../src/memory/memory-pipeline.ts";
import { decideTool, NativeAgentWorker } from "../src/workers/native-agent-worker.ts";
import { StaticAgentRegistry } from "../src/workers/static-worker-registry.ts";

interface ConnectorCall {
  action: string;
  input: Record<string, unknown>;
  operationId: string;
}

async function tempDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-connector-action-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

function mailConnector(options: {
  risk?: ConnectorActionRisk;
  scopes?: Scope[];
  result?: ConnectorActionResult;
  failFirst?: boolean;
} = {}): { connector: ActionConnector; calls: ConnectorCall[] } {
  const calls: ConnectorCall[] = [];
  let count = 0;
  const connector: ActionConnector = {
    id: "mail",
    label: "Mail",
    scope: "Send mail through smtp.example.com",
    actions: [{
      name: "send",
      description: "Send one message.",
      risk: options.risk ?? "external_side_effect",
      requiredScopes: options.scopes ?? [{ domain: "network", resource: "smtp.example.com", access: "write" }],
    }],
    execute: async (action, input, context) => {
      calls.push({ action, input, operationId: context.operationId });
      count += 1;
      if (options.failFirst === true && count === 1) {
        return { ok: false, summary: "refused", error: "temporary refusal" };
      }
      return options.result ?? { ok: true, summary: "sent to owner@example", locator: "mail://sent/1" };
    },
  };
  return { connector, calls };
}

function createRuntime(
  home: string,
  workspace: string,
  journal: JsonlJournalStore,
  actionConnectors?: ConnectorActionRegistry,
): CloneRuntime {
  return new CloneRuntime({
    journal,
    policy: new DefaultPolicyEngine(),
    verifier: new EvidenceVerifier(),
    memory: new MemoryPipeline(journal),
    workspacePath: workspace,
    isolatedWorkspaceRoot: join(home, "isolated"),
    ...(actionConnectors === undefined ? {} : { actionConnectors }),
  });
}

async function attachExternalRun(
  runtime: CloneRuntime,
  options: { scopes?: Scope[]; risk?: PlanStep["risk"] } = {},
): Promise<Run> {
  const { run } = await runtime.acceptTrigger({
    kind: "query",
    summary: "Send the approved update.",
    payload: {},
  });
  await runtime.attachPlan(run.id, {
    summary: "Send after approval.",
    steps: [{
      id: "send",
      agentId: "native",
      requiredCapabilities: ["drafting"],
      title: "Send update",
      instructions: "Send the approved update through the mail connector.",
      risk: options.risk ?? "external_side_effect",
      acceptanceCriteria: ["A delivery receipt exists"],
      scopes: options.scopes ?? [{ domain: "network", resource: "smtp.example.com", access: "write" }],
    }],
  });
  return run;
}

function scriptedWorker(offered: string[][]): NativeAgentWorker {
  return new NativeAgentWorker({
    id: "native",
    label: "Native",
    workCapabilities: ["drafting"],
    tools: [],
    createClient: () => {
      let round = 0;
      return {
        async complete(request: AgentModelRequest): Promise<AgentModelResponse> {
          offered.push((request.tools ?? []).map((tool) => tool.name));
          round += 1;
          if (round === 1) {
            return {
              content: null,
              toolCalls: [{
                id: "call-1",
                name: "connector_action",
                arguments: JSON.stringify({
                  connectorId: "mail",
                  action: "send",
                  arguments: { to: "owner@example", subject: "Approved update" },
                }),
              }],
            };
          }
          return { content: "Sent the approved update.", toolCalls: [] };
        },
      };
    },
  });
}

test("action connector declarations validate risk, scopes and duplicate ids", () => {
  const { connector } = mailConnector();
  const registry = new ConnectorActionRegistry([connector]);
  assert.deepEqual(registry.list().map((item) => `${item.connectorId}/${item.action}`), ["mail/send"]);
  assert.equal(registry.get("mail", "send")?.connector, connector);
  assert.equal(registry.get("mail", "missing"), undefined);

  assert.throws(() => new ConnectorActionRegistry([connector, connector]), /Duplicate action connector id/);
  assert.throws(() => new ConnectorActionRegistry([{
    ...connector,
    actions: [{ ...connector.actions[0]!, risk: "read_only" as never }],
  }]), /risk must be external_side_effect or irreversible/);
  assert.throws(() => new ConnectorActionRegistry([{
    ...connector,
    actions: [{ ...connector.actions[0]!, requiredScopes: [] }],
  }]), /at least one required scope/);
  assert.throws(() => new ConnectorActionRegistry([{
    ...connector,
    actions: [{ ...connector.actions[0]!, requiredScopes: [{ domain: "mail", resource: "inbox", access: "write" }] }],
  }]), /unenforced domain/);
});

test("connector action arguments are bounded JSON objects", () => {
  assert.deepEqual(validateConnectorActionArguments({ to: "a@example" }), { to: "a@example" });
  assert.throws(() => validateConnectorActionArguments(null), /JSON object/);
  assert.throws(() => validateConnectorActionArguments([]), /JSON object/);
  assert.throws(
    () => validateConnectorActionArguments({ payload: "x".repeat(MAX_CONNECTOR_ACTION_ARGUMENT_BYTES + 1) }),
    /exceed/,
  );
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => validateConnectorActionArguments(cyclic), /JSON-serializable/);
});

test("external tools stay refused unless the Kernel marks the generated connector tool", () => {
  const grants = { readRoots: ["/tmp"], writeRoots: ["/tmp"], network: true };
  assert.equal(decideTool({ risk: "external", grants, workspace: "/tmp" }).allowed, false);
  assert.equal(decideTool({ risk: "external", grants, workspace: "/tmp", allowExternalAction: true }).allowed, true);
});

test("an approved external step runs one connector action and records a Kernel receipt", async (t) => {
  const home = await tempDirectory(t);
  const workspace = await tempDirectory(t);
  const journal = new JsonlJournalStore(join(home, "journal.jsonl"));
  const { connector, calls } = mailConnector();
  const runtime = createRuntime(home, workspace, journal, new ConnectorActionRegistry([connector]));
  const run = await attachExternalRun(runtime);
  const offered: string[][] = [];
  const registry = new StaticAgentRegistry([scriptedWorker(offered)]);

  const first = await runtime.execute(run.id, registry);
  assert.equal(first.status, "waiting_approval");
  assert.equal(calls.length, 0);
  await assert.rejects(
    runtime.executeConnectorAction({
      runId: run.id,
      stepId: "send",
      connectorId: "mail",
      action: "send",
      arguments: { to: "owner@example" },
    }),
    /exact approval/,
  );

  await runtime.grantApproval(run.id, "send", "Owner approved the send.");
  const second = await runtime.execute(run.id, registry);
  assert.equal(second.status, "completed", second.verification?.summary);
  assert.equal(second.verification?.passed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.action, "send");
  assert.deepEqual(calls[0]?.input, { to: "owner@example", subject: "Approved update" });
  assert.match(calls[0]?.operationId ?? "", /^[a-f0-9]{64}$/);
  assert.ok(offered.some((names) => names.includes("connector_action")));

  const events = await journal.list();
  const receipt = events.find((event) => (
    event.type === "evidence.recorded"
    && (event.payload as { kind?: string }).kind === "receipt"
  ));
  assert.ok(receipt, "the Kernel must record a receipt");
  const payload = receipt.payload as { producedBy?: string; origin?: string; locator?: string };
  assert.equal(payload.producedBy, "connector:mail");
  assert.equal(payload.origin, "kernel");
  assert.equal(payload.locator, "mail://sent/1");
  assert.deepEqual(checkJournalInvariants(events), []);
});

test("a connector action is not offered or executable when the step scope does not cover it", async (t) => {
  const home = await tempDirectory(t);
  const workspace = await tempDirectory(t);
  const journal = new JsonlJournalStore(join(home, "journal.jsonl"));
  const { connector, calls } = mailConnector();
  const runtime = createRuntime(home, workspace, journal, new ConnectorActionRegistry([connector]));
  const run = await attachExternalRun(runtime, {
    scopes: [{ domain: "network", resource: "other.example.com", access: "write" }],
  });
  await runtime.grantApproval(run.id, "send");

  await assert.rejects(
    runtime.executeConnectorAction({
      runId: run.id,
      stepId: "send",
      connectorId: "mail",
      action: "send",
      arguments: { to: "owner@example" },
    }),
    /does not declare a scope covering/,
  );

  const offered: string[][] = [];
  const result = await runtime.execute(run.id, new StaticAgentRegistry([scriptedWorker(offered)]));
  assert.equal(result.status, "failed");
  assert.equal(calls.length, 0);
  assert.ok(offered.length > 0);
  assert.equal(offered[0]?.includes("connector_action"), false);
});

test("an irreversible connector action is refused under an external_side_effect step", async (t) => {
  const home = await tempDirectory(t);
  const workspace = await tempDirectory(t);
  const journal = new JsonlJournalStore(join(home, "journal.jsonl"));
  const { connector, calls } = mailConnector({ risk: "irreversible" });
  const runtime = createRuntime(home, workspace, journal, new ConnectorActionRegistry([connector]));
  const run = await attachExternalRun(runtime);
  await runtime.grantApproval(run.id, "send");

  await assert.rejects(
    runtime.executeConnectorAction({
      runId: run.id,
      stepId: "send",
      connectorId: "mail",
      action: "send",
      arguments: { to: "owner@example" },
    }),
    /only external_side_effect/,
  );

  const offered: string[][] = [];
  const result = await runtime.execute(run.id, new StaticAgentRegistry([scriptedWorker(offered)]));
  assert.equal(result.status, "failed");
  assert.equal(calls.length, 0);
  assert.equal(offered[0]?.includes("connector_action"), false);
});

test("a successful connector action cannot be repeated inside the same approved step", async (t) => {
  const home = await tempDirectory(t);
  const workspace = await tempDirectory(t);
  const journal = new JsonlJournalStore(join(home, "journal.jsonl"));
  const { connector, calls } = mailConnector();
  const runtime = createRuntime(home, workspace, journal, new ConnectorActionRegistry([connector]));
  const run = await attachExternalRun(runtime);
  await runtime.grantApproval(run.id, "send");

  const receipt = await runtime.executeConnectorAction({
    runId: run.id,
    stepId: "send",
    connectorId: "mail",
    action: "send",
    arguments: { to: "owner@example" },
  });
  assert.equal(receipt.status, "completed");
  await assert.rejects(
    runtime.executeConnectorAction({
      runId: run.id,
      stepId: "send",
      connectorId: "mail",
      action: "send",
      arguments: { to: "owner@example" },
    }),
    /already has a receipt/,
  );
  assert.equal(calls.length, 1);
  const receipts = (await journal.list()).filter((event) => (
    event.type === "evidence.recorded"
    && (event.payload as { kind?: string }).kind === "receipt"
  ));
  assert.equal(receipts.length, 1);
});

test("a failed connector action records no receipt and can be retried", async (t) => {
  const home = await tempDirectory(t);
  const workspace = await tempDirectory(t);
  const journal = new JsonlJournalStore(join(home, "journal.jsonl"));
  const { connector, calls } = mailConnector({ failFirst: true });
  const runtime = createRuntime(home, workspace, journal, new ConnectorActionRegistry([connector]));
  const run = await attachExternalRun(runtime);
  await runtime.grantApproval(run.id, "send");

  await assert.rejects(
    runtime.executeConnectorAction({
      runId: run.id,
      stepId: "send",
      connectorId: "mail",
      action: "send",
      arguments: { to: "owner@example" },
    }),
    /temporary refusal/,
  );
  assert.equal((await journal.list()).filter((event) => (
    event.type === "evidence.recorded"
    && (event.payload as { kind?: string }).kind === "receipt"
  )).length, 0);

  const receipt = await runtime.executeConnectorAction({
    runId: run.id,
    stepId: "send",
    connectorId: "mail",
    action: "send",
    arguments: { to: "owner@example" },
  });
  assert.equal(receipt.status, "completed");
  assert.equal(calls.length, 2);
});

test("journal invariants accept a Kernel receipt only from a trusted connector producer", () => {
  const occurredAt = "2026-12-28T00:00:00.000Z";
  const dispatch: JournalEvent = {
    id: "event-1",
    sequence: 1,
    occurredAt,
    runId: "run-1",
    taskId: "task-1",
    type: "subagent.dispatched",
    payload: {
      id: "sub-1",
      runId: "run-1",
      stepId: "send",
      workOrderId: "wo-1",
      agentId: "native",
      role: "maker",
      title: "Send",
      status: "running",
      attempt: 1,
      startedAt: occurredAt,
      updatedAt: occurredAt,
      authorizedEvidenceKinds: ["artifact", "observation"],
      trustedReceiptProducers: ["connector:mail"],
    },
  };
  const evidence = (origin: "kernel" | "adapter", producedBy: string): JournalEvent => ({
    id: "event-2",
    sequence: 2,
    occurredAt,
    runId: "run-1",
    taskId: "task-1",
    type: "evidence.recorded",
    payload: {
      id: "ev-1",
      runId: "run-1",
      stepId: "send",
      workOrderId: "wo-1",
      kind: "receipt",
      summary: "sent",
      locator: "mail://1",
      producedBy,
      origin,
      createdAt: occurredAt,
    },
  });

  assert.deepEqual(checkJournalInvariants([dispatch, evidence("kernel", "connector:mail")]), []);
  assert.equal(
    checkJournalInvariants([dispatch, evidence("adapter", "connector:mail")])[0]?.invariant,
    "evidence-kind-authorized",
  );
  assert.equal(
    checkJournalInvariants([dispatch, evidence("kernel", "connector:other")])[0]?.invariant,
    "evidence-kind-authorized",
  );
});
