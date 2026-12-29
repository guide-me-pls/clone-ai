/**
 * The composer model picker shows each model id once, never a provider suffix
 * or a duplicate profile row.
 * 输入框模型选择器每个模型 ID 只显示一次，不追加供应商后缀或重复 profile 行。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path: string) => readFile(join(process.cwd(), path), "utf8");

test("composer model options show each model id once", async () => {
  const app = await read("apps/desktop/ui/app.js");
  const start = app.indexOf("function selectableModels(");
  const end = app.indexOf("const EFFORT_LEVEL_KEYS", start);
  assert.ok(start >= 0 && end > start, "selectableModels must exist before the effort label map");
  const state = {
    modelOptions: [
      {
        id: "my-provider/deepseek/deepseek-v4.1-flash",
        reference: "profile::magpie::my-provider/deepseek/deepseek-v4.1-flash",
        label: "my-provider/deepseek/deepseek-v4.1-flash",
        provider: "Magpie",
      },
      {
        id: "my-provider/deepseek/deepseek-v4.1-flash",
        reference: "profile::codex::my-provider/deepseek/deepseek-v4.1-flash",
        label: "my-provider/deepseek/deepseek-v4.1-flash",
        provider: "Codex",
      },
      {
        id: "gateway-model-id",
        reference: "gateway-model-id",
        label: "Gateway Display Name",
        provider: "magpie",
      },
    ],
  };
  const { selectableModels } = runInNewContext(
    `${app.slice(start, end)}; ({ selectableModels })`,
    { state },
  ) as { selectableModels: () => Array<{ value: string; label: string }> };
  const options = JSON.parse(JSON.stringify(selectableModels())) as Array<{ value: string; label: string }>;
  assert.deepEqual(options, [
    {
      value: "profile::magpie::my-provider/deepseek/deepseek-v4.1-flash",
      label: "my-provider/deepseek/deepseek-v4.1-flash",
    },
    {
      value: "gateway-model-id",
      label: "gateway-model-id",
    },
  ]);
  assert.ok(options.every((option) => !option.label.includes(" · ")));
});
