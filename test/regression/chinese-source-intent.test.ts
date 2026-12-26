import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalPath } from "../../src/authority/scope.ts";
import { declaredSourceWorkspaces, isSourceEditRequest, sourceRequestChecks } from "../../src/planning/source-edit-request.ts";

test("Chinese bug-fix requests identify source edits and their workspace", () => {
  for (const prompt of [
    "请只读审查 src/core/verification.ts，不要修改任何文件",
    "帮我看一下怎么修复代码。",
    "只读模式查看配置，不要改代码",
  ]) {
    assert.equal(isSourceEditRequest(prompt), false, prompt);
  }

  const translation = "请在 /private/tmp/demo-ws 这个项目中修复线上故障：翻译接口抛 ValueError 时未重试，直接改代码修好。";
  const prompts = [
    {
      run: "sr-workspace-decl",
      text: "项目根目录是 /private/tmp/demo-ws。修一个线上缺陷（TDMS 联调用户管理）：来源是 TDMS 平台的用户，在用户管理里不应该允许管理员修改这类用户的权限、角色或账号状态，后端接口必须做只读保护并拒绝越权修改；普通本地账号不受影响。请直接修改后端源码修好这个问题。",
    },
    {
      run: "sr-service-code",
      text: "项目根目录是 /private/tmp/demo-ws。修一个 NRC 工卡接口报错：工卡视图转成字典返回给前端（view_to_dict）时，还在读取已经被删掉的 status 属性/字段，导致接口抛 AttributeError 或 KeyError。工卡视图返回的数据里本来就不应该再带已删除的 status 字段。请修改对应服务代码修好。",
    },
    { run: "sr-chinese-bug-verbs", text: translation },
  ];
  const workspace = canonicalPath("/private/tmp/demo-ws");

  // Compare the trace outcomes together so one mismatch cannot hide another.
  // 一起比较各条追踪的结果，避免首个不匹配掩盖其他问题。
  assert.deepEqual(
    {
      requests: prompts.map(({ run, text }) => ({
        run,
        sourceEdit: isSourceEditRequest(text),
        workspaces: declaredSourceWorkspaces(text),
      })),
      defaultChecks: sourceRequestChecks(translation, ["test"]),
      doNotSkipChecks: sourceRequestChecks(`${translation}不要跳过测试。`, ["test"]),
    },
    {
      requests: prompts.map(({ run }) => ({ run, sourceEdit: true, workspaces: [workspace] })),
      defaultChecks: ["test"],
      doNotSkipChecks: ["test"],
    },
  );
});
