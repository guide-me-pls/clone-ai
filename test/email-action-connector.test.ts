/**
 * The governed SMTP action connector sends one email only after the Kernel
 * supplies an approved action context; its settings never store credentials.
 * 受治理的 SMTP 动作连接器只在 Kernel 提供已批准动作上下文后发送一封邮件；设置绝不保存凭据。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { EmailActionConnector } from "../src/connectors/email-action-connector.ts";
import {
  buildActionConnector,
  buildActionConnectorRegistry,
  readActionConnectorSettings,
  validateActionConnectorSettings,
  writeActionConnectorSettings,
} from "../src/connectors/action-connector-registry.ts";
import { writeConnectorSettings } from "../src/connectors/connector-registry.ts";
import { createRuntimeAssembly } from "../src/core/runtime-factory.ts";

async function tempDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-email-action-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fakeSmtp(t: TestContext): Promise<{ port: number; transcript: string[] }> {
  const transcript: string[] = [];
  const server = createServer((socket: Socket) => {
    socket.write("220 fake.local ESMTP\r\n");
    let inData = false;
    socket.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\r\n")) {
        if (line.length === 0) continue;
        transcript.push(line);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 OK queued\r\n");
          }
          continue;
        }
        if (line.startsWith("EHLO")) socket.write("250-fake.local\r\n250 AUTH LOGIN\r\n");
        else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) socket.write("250 OK\r\n");
        else if (line === "DATA") { inData = true; socket.write("354 End data\r\n"); }
        else if (line === "QUIT") socket.write("221 bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no SMTP test address");
  return { port: address.port, transcript };
}

test("an email action declares external risk and the SMTP host network scope", () => {
  const connector = new EmailActionConnector({
    host: "smtp.example.com",
    from: "owner@example.com",
    to: "default@example.com",
  });
  assert.equal(connector.id, "email-action");
  assert.equal(connector.actions.length, 1);
  assert.equal(connector.actions[0]?.name, "send");
  assert.equal(connector.actions[0]?.risk, "external_side_effect");
  assert.deepEqual(connector.actions[0]?.requiredScopes, [
    { domain: "network", resource: "smtp.example.com", access: "write" },
  ]);
});

test("email action sends the configured or explicit recipient and returns a durable locator", async () => {
  const calls: Array<{ config: Record<string, unknown>; message: Record<string, unknown> }> = [];
  const connector = new EmailActionConnector({
    host: "smtp.example.com",
    from: "owner@example.com",
    to: "default@example.com",
    user: "owner",
    pass: "secret",
    secure: true,
    send: async (config, message) => {
      calls.push({ config: config as unknown as Record<string, unknown>, message: message as unknown as Record<string, unknown> });
    },
  });
  const context = { operationId: "a".repeat(64), signal: new AbortController().signal };
  const result = await connector.execute("send", { subject: "Status", text: "All good" }, context);
  assert.equal(result.ok, true);
  assert.equal(result.summary, "Sent email to default@example.com");
  assert.match(result.locator ?? "", /^smtp:\/\/smtp\.example\.com\/default%40example\.com#a{64}$/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.config.host, "smtp.example.com");
  assert.equal(calls[0]?.config.port, 465);
  assert.equal(calls[0]?.config.secure, true);
  assert.equal(calls[0]?.message.subject, "Status");
  assert.equal(calls[0]?.message.text, "All good");

  const explicit = await connector.execute("send", { to: "other@example.com", subject: "Hi", text: "Body" }, context);
  assert.equal(explicit.ok, true);
  assert.equal(explicit.summary, "Sent email to other@example.com");
  assert.equal(calls[1]?.config.to, "other@example.com");
});

test("email action rejects invalid arguments, cancellation and sender failures", async () => {
  const connector = new EmailActionConnector({
    host: "smtp.example.com",
    from: "owner@example.com",
    send: async () => {
      throw new Error("SMTP refused");
    },
  });
  const context = { operationId: "b".repeat(64), signal: new AbortController().signal };
  assert.equal((await connector.execute("send", { subject: "No recipient", text: "Body" }, context)).ok, false);
  assert.equal((await connector.execute("send", { to: "a@example.com", subject: "Hi", text: 3 }, context)).ok, false);
  assert.equal((await connector.execute("other", {}, context)).ok, false);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await connector.execute("send", { to: "a@example.com", subject: "Hi", text: "Body" }, {
    operationId: "c".repeat(64),
    signal: aborted.signal,
  });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.error ?? "", /cancelled/i);

  const failed = await connector.execute("send", { to: "a@example.com", subject: "Hi", text: "Body" }, context);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /SMTP refused/);
});

test("email action completes a real SMTP conversation through the production sender", async (t) => {
  const smtp = await fakeSmtp(t);
  const connector = new EmailActionConnector({
    host: "127.0.0.1",
    port: smtp.port,
    from: "clone-ai@local",
    to: "owner@example.com",
  });
  const result = await connector.execute("send", { subject: "Status", text: "All good" }, {
    operationId: "d".repeat(64),
    signal: new AbortController().signal,
  });
  assert.equal(result.ok, true);
  assert.match(result.summary ?? "", /owner@example\.com/);
  assert.ok(smtp.transcript.some((line) => line.startsWith("MAIL FROM:<clone-ai@local>")));
  assert.ok(smtp.transcript.some((line) => line.startsWith("RCPT TO:<owner@example.com>")));
  assert.ok(smtp.transcript.includes("Subject: Status"));
});

test("action connector settings validate, preserve read connectors and never store credentials", async (t) => {
  const directory = await tempDirectory(t);
  await writeConnectorSettings(directory, [{ id: "local-files", enabled: true, target: directory }]);
  const stored = await writeActionConnectorSettings(directory, [{
    id: "email-action",
    enabled: true,
    kind: "smtp",
    host: "smtp.example.com",
    from: "owner@example.com",
    user: "owner",
    passwordEnv: "CLONE_AI_TEST_SMTP_PASS",
  }]);
  assert.equal(stored[0]?.passwordEnv, "CLONE_AI_TEST_SMTP_PASS");
  const raw = JSON.parse(await readFile(join(directory, "connectors.json"), "utf8")) as {
    connectors: Array<{ id: string }>;
    actions: Array<{ id: string; passwordEnv?: string }>;
  };
  assert.deepEqual(raw.connectors.map((entry) => entry.id), ["local-files"]);
  assert.deepEqual(raw.actions.map((entry) => entry.id), ["email-action"]);
  assert.equal(JSON.stringify(raw).includes("super-secret"), false);
  assert.deepEqual((await readActionConnectorSettings(directory)).map((entry) => entry.id), ["email-action"]);

  assert.throws(() => validateActionConnectorSettings({ ...stored[0], kind: "calendar" }, 0), /kind must be/);
  assert.throws(() => validateActionConnectorSettings({ ...stored[0], port: 0 }, 0), /port must be/);
  assert.throws(() => validateActionConnectorSettings({ ...stored[0], passwordEnv: "TOKEN=secret" }, 0), /environment variable name/);
  assert.throws(() => validateActionConnectorSettings({ ...stored[0], user: undefined }, 0), /both user and passwordEnv/);
});

test("action connector builder resolves credentials from the environment and runtime factory wires the registry", async (t) => {
  const directory = await tempDirectory(t);
  const settings = {
    id: "email-action",
    enabled: true,
    kind: "smtp" as const,
    host: "smtp.example.com",
    from: "owner@example.com",
    to: "owner@example.com",
    user: "owner",
    passwordEnv: "CLONE_AI_TEST_SMTP_PASS",
  };
  assert.equal(buildActionConnector(settings, {}), undefined);
  const built = buildActionConnector(settings, { CLONE_AI_TEST_SMTP_PASS: "secret" });
  assert.ok(built);
  const registry = buildActionConnectorRegistry([settings], { CLONE_AI_TEST_SMTP_PASS: "secret" });
  assert.deepEqual(registry?.list().map((action) => `${action.connectorId}/${action.action}`), ["email-action/send"]);

  const previous = process.env.CLONE_AI_TEST_SMTP_PASS;
  process.env.CLONE_AI_TEST_SMTP_PASS = "secret";
  t.after(() => {
    if (previous === undefined) delete process.env.CLONE_AI_TEST_SMTP_PASS;
    else process.env.CLONE_AI_TEST_SMTP_PASS = previous;
  });
  await writeActionConnectorSettings(directory, [settings]);
  const assembly = await createRuntimeAssembly({ dataDirectory: directory, workspacePath: directory });
  t.after(() => assembly.close());
  assert.deepEqual(assembly.runtime.connectorActions().map((action) => `${action.connectorId}/${action.action}`), ["email-action/send"]);
});
