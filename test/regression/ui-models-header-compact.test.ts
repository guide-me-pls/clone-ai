/**
 * The Models & accounts header stays quiet: no long lead copy, no duplicate
 * platform description, and the current-model card shows only a short model
 * name instead of the full provider-prefixed id and a Codex · magpie line.
 * 模型与账号页头保持安静：去掉长说明和重复的平台说明，当前模型卡片只显示短模型名，
 * 不显示完整前缀 ID 与 Codex · magpie 来源行。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("the models page header drops the lead copy and duplicate platform hint", async () => {
  const [app, css] = await Promise.all([
    read("apps/desktop/ui/app.js"),
    read("apps/desktop/ui/redesign.css"),
  ]);
  const start = app.indexOf("function renderModelsPage()");
  const end = app.indexOf("async function loadModelAccounts(", start);
  assert.ok(start >= 0 && end > start, "renderModelsPage must exist before loadModelAccounts");
  const page = app.slice(start, end);
  assert.doesNotMatch(page, /models-lead|订阅登录打开各平台官方登录页|改动只影响之后的对话/);
  assert.doesNotMatch(page, /「打开官方登录」跳转各平台官方登录页/);
  assert.doesNotMatch(page, /models-current__meta|尚未选择来源/);
  assert.doesNotMatch(css, /\.models-lead\b/);
  assert.doesNotMatch(css, /\.models-current__meta\b/);
  assert.doesNotMatch(css, /\.models-current \{[^}]*min-width:\s*190px/);
});

test("the current-model card shows the short model name from the gateway or id", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function shortModelName(");
  const end = app.indexOf("function renderModelsPage(", start);
  assert.ok(start >= 0 && end > start, "shortModelName must live before renderModelsPage");
  const state = {
    modelOptions: [
      { id: "my-provider/deepseek/deepseek-v4.1-flash", label: "my-provider/deepseek/deepseek-v4.1-flash" },
      { id: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra" },
    ],
  };
  const { shortModelName } = runInNewContext(
    `${app.slice(start, end)}; ({ shortModelName })`,
    { state },
  ) as { shortModelName: (model: string, gatewayModels?: Array<{ id: string; name?: string }>) => string };
  assert.equal(
    shortModelName("my-provider/deepseek/deepseek-v4.1-flash", [
      { id: "my-provider/deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    ]),
    "DeepSeek V4.1 Flash",
  );
  assert.equal(
    shortModelName("my-provider/deepseek/deepseek-v4.1-flash", [
      { id: "my-provider/deepseek/deepseek-v4.1-flash", name: "my-provider/deepseek/deepseek-v4.1-flash" },
    ]),
    "deepseek-v4.1-flash",
  );
  assert.equal(shortModelName("my-provider/deepseek/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
  assert.equal(shortModelName("360/anthropic/claude-fable-5-1", []), "claude-fable-5-1");
  assert.equal(shortModelName("gemini-2.5-pro", []), "gemini-2.5-pro");
  assert.equal(shortModelName("openai/gpt-6.1-terra", []), "GPT-6.1 Terra");
  assert.equal(shortModelName("", []), "");
  // The page must render the helper's short name and keep the full id only in the title.
  // 页面必须渲染 helper 返回的短模型名，完整 ID 只保留在 title 中。
  const page = app.slice(end, app.indexOf("async function loadModelAccounts(", end));
  assert.match(page, /shortModelName\(mainAgentModel/);
  assert.match(page, /class="models-current__name" title="\$\{escape\(mainAgentModel\)\}"/);
});
