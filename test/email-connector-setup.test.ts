/**
 * The email connection wizard stores only the SMTP declaration in
 * connectors.json and keeps the authorization code in a 0600 local secret map.
 * 邮箱连接向导只在 connectors.json 保存 SMTP 声明，把授权码放在 0600 本地密钥表。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  EMAIL_PROVIDER_PRESETS,
  readEmailConnectorStatus,
  saveEmailConnector,
} from "../src/connectors/email-connector-setup.ts";
import {
  buildActionConnectorRegistry,
  readActionConnectorSecrets,
  readActionConnectorSettings,
} from "../src/connectors/action-connector-registry.ts";

async function tempDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clone-email-setup-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("email presets cover Google, Outlook, QQ, 163, iCloud and custom SMTP", () => {
  for (const id of ["gmail", "outlook", "qq", "163", "icloud", "custom"]) {
    assert.ok(id in EMAIL_PROVIDER_PRESETS);
  }
  assert.equal(EMAIL_PROVIDER_PRESETS.gmail.host, "smtp.gmail.com");
  assert.equal(EMAIL_PROVIDER_PRESETS.outlook.host, "smtp.office365.com");
  assert.equal(EMAIL_PROVIDER_PRESETS.qq.host, "smtp.qq.com");
  assert.match(EMAIL_PROVIDER_PRESETS.gmail.helpUrl, /google\.com/);
  assert.match(EMAIL_PROVIDER_PRESETS.outlook.loginUrl, /outlook\.live\.com/);
  assert.match(EMAIL_PROVIDER_PRESETS.qq.loginUrl, /mail\.qq\.com/);
});

test("saving an email connector keeps the secret out of connectors.json and returns a sanitized status", async (t) => {
  const directory = await tempDirectory(t);
  const testSecret = "test-app-secret-123";
  const status = await saveEmailConnector(directory, {
    provider: "gmail",
    email: "owner@example.com",
    password: testSecret,
  });
  assert.equal(status.configured, true);
  assert.equal(status.provider, "gmail");
  assert.equal(status.email, "owner@example.com");
  assert.equal(status.host, "smtp.gmail.com");
  assert.equal(status.port, 465);
  assert.equal(status.secure, true);
  assert.equal(status.hasPassword, true);
  assert.equal(JSON.stringify(status).includes(testSecret), false);

  const rawConfig = await readFile(join(directory, "connectors.json"), "utf8");
  assert.equal(rawConfig.includes(testSecret), false);
  const parsed = JSON.parse(rawConfig) as { actions: Array<Record<string, unknown>> };
  assert.equal(parsed.actions[0]?.id, "email-action");
  assert.equal(parsed.actions[0]?.provider, "gmail");
  assert.equal(typeof parsed.actions[0]?.passwordEnv, "string");
  assert.equal(parsed.actions[0]?.from, "owner@example.com");
  assert.equal(parsed.actions[0]?.to, "owner@example.com");

  const secretPath = join(directory, "connectors-secrets.json");
  const secretMode = (await stat(secretPath)).mode & 0o777;
  assert.equal(secretMode, 0o600);
  const secrets = await readActionConnectorSecrets(directory);
  assert.equal(Object.values(secrets)[0], testSecret);

  const settings = await readActionConnectorSettings(directory);
  const registry = buildActionConnectorRegistry(settings, {}, secrets);
  assert.deepEqual(registry?.list().map((action) => `${action.connectorId}/${action.action}`), ["email-action/send"]);
  assert.deepEqual(await readEmailConnectorStatus(directory), status);
});

test("email setup validates provider, address, TLS and preserves an existing secret", async (t) => {
  const directory = await tempDirectory(t);
  await saveEmailConnector(directory, {
    provider: "qq",
    email: "owner@qq.com",
    password: "qq-authorization-code",
  });
  const kept = await saveEmailConnector(directory, {
    provider: "qq",
    email: "owner@qq.com",
  });
  assert.equal(kept.configured, true);
  assert.equal(kept.hasPassword, true);
  assert.equal(Object.values(await readActionConnectorSecrets(directory))[0], "qq-authorization-code");

  await assert.rejects(
    saveEmailConnector(directory, { provider: "custom", email: "owner@example.com", password: "x" }),
    /SMTP 需要填写服务器地址/,
  );
  await assert.rejects(
    saveEmailConnector(directory, { provider: "gmail", email: "not-an-email", password: "x" }),
    /有效的邮箱地址/,
  );
  await assert.rejects(
    saveEmailConnector(directory, {
      provider: "custom",
      email: "owner@example.com",
      password: "x",
      host: "smtp.example.com",
      secure: true,
      startTls: true,
    }),
    /不能同时开启/,
  );
  const fresh = await tempDirectory(t);
  await assert.rejects(
    saveEmailConnector(fresh, { provider: "outlook", email: "new@example.com" }),
    /请填写邮箱授权码/,
  );
});
