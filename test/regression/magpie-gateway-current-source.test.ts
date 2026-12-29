/**
 * Applying a Magpie gateway model must make the gateway the current source:
 * the persisted route (the first main-capable profile) has to name the picked
 * model, and the models page has to highlight the gateway picker row instead
 * of comparing mainAgentModel with every profile's model.
 * 应用 Magpie 网关模型后必须让网关成为当前来源：持久化路由（第一个可承担 main 的 Profile）
 * 必须指向所选模型，模型页也必须高亮网关选择行，而不是拿 mainAgentModel 与每个 Profile 的
 * model 逐一比较。
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { startCompanionServer, type RunningCompanionServer } from "../../src/companion-server.ts";
import { readPersistedMainAgentRoute } from "../../src/main-agent/native-runtime.ts";
import { companionFetch } from "../helpers/companion-api.ts";

const DEEPSEEK = "my-provider/deepseek/deepseek-v4.1-flash";
const KIMI = "my-provider/moonshotai/kimi-k3.2-flash";

/** A gateway that answers the two probes `inspectMagpieGateway` sends. 只回应 `inspectMagpieGateway` 两次探测的网关。 */
async function startMockGateway(t: TestContext): Promise<{ url: string }> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const json = (payload: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    if (request.url === "/") {
      json({ name: "magpie", version: "0.1.0", models: 2, apis: ["/v1/chat/completions"] });
      return;
    }
    if (request.url === "/v1/models") {
      json({
        data: [
          { id: DEEPSEEK, display_name: "DeepSeek V4.1 Flash" },
          { id: KIMI, display_name: "Kimi K3.2 Flash" },
        ],
      });
      return;
    }
    json({ error: "not found" }, 404);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Mock gateway did not bind a TCP port.");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  }));
  return { url: `http://127.0.0.1:${address.port}` };
}

async function startCompanion(t: TestContext, gatewayUrl: string): Promise<{
  url: string;
  token: string;
  dataDirectory: string;
}> {
  const dataDirectory = await mkdtemp(join(tmpdir(), "clone-magpie-source-"));
  const workspacePath = await mkdtemp(join(tmpdir(), "clone-magpie-source-ws-"));
  const previousEndpoint = process.env.MAGPIE_GATEWAY_URL;
  process.env.MAGPIE_GATEWAY_URL = gatewayUrl;
  let server: RunningCompanionServer | undefined;
  t.after(async () => {
    await server?.close();
    if (previousEndpoint === undefined) delete process.env.MAGPIE_GATEWAY_URL;
    else process.env.MAGPIE_GATEWAY_URL = previousEndpoint;
    await rm(dataDirectory, { recursive: true, force: true });
    await rm(workspacePath, { recursive: true, force: true });
  });
  server = await startCompanionServer({ port: 0, dataDirectory, workspacePath });
  return { url: server.url, token: server.token, dataDirectory };
}

function postJson(url: string, token: string, path: string, body: unknown): Promise<Response> {
  return companionFetch(url, token, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface ProfileView {
  id: string;
  model: string;
  models?: string[];
  uses?: string[];
  enabled?: boolean;
}

interface ConfigView {
  mainAgentModel?: string;
  mainAgentBaseUrl?: string;
  modelProfiles?: ProfileView[];
}

test("applying a Magpie gateway model makes the gateway the current source and the next turn's route", async (t) => {
  const gateway = await startMockGateway(t);
  const companion = await startCompanion(t, gateway.url);

  // The owner's state: Codex's local config points at Magpie and carries the
  // gateway's own model id, so the Codex profile is the first (and only) one.
  // 所有者的状态：Codex 本机配置指向 Magpie，模型 id 就是网关暴露的那个，
  // 因此 Codex Profile 是第一个（也是唯一的）Profile。
  const connected = await postJson(companion.url, companion.token, "/api/model-providers/connect", {
    providerId: "codex",
    label: "Codex · magpie",
    baseUrl: gateway.url,
    apiKey: "magpie",
    model: DEEPSEEK,
    models: [DEEPSEEK, KIMI],
  });
  assert.equal(connected.status, 200);
  const before = await readPersistedMainAgentRoute(companion.dataDirectory);
  assert.equal(before.model, DEEPSEEK);

  const appliedKimi = await postJson(companion.url, companion.token, "/api/gateways/magpie/apply", { model: KIMI });
  assert.equal(appliedKimi.status, 200);
  const kimiBody = await appliedKimi.json() as { config: ConfigView };
  assert.equal(kimiBody.config.mainAgentModel, KIMI);
  assert.equal(kimiBody.config.mainAgentBaseUrl, gateway.url);
  assert.deepEqual(kimiBody.config.modelProfiles?.map((profile) => profile.id), ["magpie", "codex"]);
  assert.equal(kimiBody.config.modelProfiles?.[0]?.model, KIMI);
  assert.deepEqual(kimiBody.config.modelProfiles?.[0]?.models, [DEEPSEEK, KIMI]);
  assert.deepEqual(kimiBody.config.modelProfiles?.[0]?.uses, ["main", "worker"]);
  assert.equal(kimiBody.config.modelProfiles?.[1]?.model, DEEPSEEK);
  const routeAfterKimi = await readPersistedMainAgentRoute(companion.dataDirectory);
  assert.equal(routeAfterKimi.model, KIMI);
  assert.equal(routeAfterKimi.baseUrl, gateway.url);

  // Applying the model id the Codex profile already names must still move the
  // gateway to the front: the page state and the route have to change.
  // 应用 Codex Profile 已命名的同一个模型 id 也必须把网关移到首位：页面状态与路由都必须变化。
  const appliedSameModel = await postJson(companion.url, companion.token, "/api/gateways/magpie/apply", { model: DEEPSEEK });
  assert.equal(appliedSameModel.status, 200);
  const sameBody = await appliedSameModel.json() as { config: ConfigView };
  assert.equal(sameBody.config.mainAgentModel, DEEPSEEK);
  assert.deepEqual(sameBody.config.modelProfiles?.map((profile) => [profile.id, profile.model]), [
    ["magpie", DEEPSEEK],
    ["codex", DEEPSEEK],
  ]);
  const routeAfterSameModel = await readPersistedMainAgentRoute(companion.dataDirectory);
  assert.equal(routeAfterSameModel.model, DEEPSEEK);

  // Selecting the Codex profile moves it back to the front; applying a gateway
  // model again puts the gateway profile first.
  // 选回 Codex Profile 会把它移回首位；再次应用网关模型又把网关 Profile 放回第一。
  const selectedCodex = await postJson(companion.url, companion.token, "/api/model-providers/select", {
    profileId: "codex",
    model: DEEPSEEK,
  });
  assert.equal(selectedCodex.status, 200);
  const selectedBody = await selectedCodex.json() as { config: ConfigView };
  assert.deepEqual(selectedBody.config.modelProfiles?.map((profile) => profile.id), ["codex", "magpie"]);

  const appliedAgain = await postJson(companion.url, companion.token, "/api/gateways/magpie/apply", { model: KIMI });
  assert.equal(appliedAgain.status, 200);
  const againBody = await appliedAgain.json() as { config: ConfigView };
  assert.deepEqual(againBody.config.modelProfiles?.map((profile) => [profile.id, profile.model]), [
    ["magpie", KIMI],
    ["codex", DEEPSEEK],
  ]);
  const routeAfterAgain = await readPersistedMainAgentRoute(companion.dataDirectory);
  assert.equal(routeAfterAgain.model, KIMI);
});

test("the models page highlights the gateway picker row as the current source", async () => {
  const app = await readFile(join(process.cwd(), "apps/desktop/ui/app.js"), "utf8");
  const start = app.indexOf("function renderModelsPage()");
  const end = app.indexOf("async function loadModelAccounts(");
  assert.ok(start >= 0 && end > start, "renderModelsPage must exist before loadModelAccounts");
  const page = app.slice(start, end);
  // "Current" is the first main-capable profile, not a model string that two
  // sources can share.
  // 「当前」取自第一个可承担 main 的 Profile，而不是两个来源可能共用的模型字符串。
  assert.match(page, /const activeProfile = mainProfiles\[0\];/);
  assert.match(page, /const activeProfileId = activeProfile\?\.id \|\| "";/);
  assert.match(page, /isCurrent = activeProfileId === profile\.id/);
  assert.doesNotMatch(page, /mainAgentModel === profile\.model/);
  // The gateway picker row can carry the current state and shows 当前 when it
  // is the active source.
  // 网关选择行可以带当前状态，成为当前来源时显示「当前」。
  assert.match(page, /models-source--magpie\$\{gatewayCurrent \? " is-current" : ""\}/);
  assert.match(page, /models-source__state">当前</);
  assert.match(page, /data-magpie-select-apply/);
  // Picking another gateway model in the dropdown asks for the apply button again.
  // 在下拉里改选另一个网关模型后会重新出现「设为当前」按钮。
  assert.match(app, /target\.id !== "models-magpie-select"/);
});
