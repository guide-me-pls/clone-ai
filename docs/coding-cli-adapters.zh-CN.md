# 执行 Provider（Beta）

[English](coding-cli-adapters.md) · **简体中文**

Clone AI 只有一个执行 Provider：进程内的**原生 Worker**。黑盒 CLI Worker（Claude Code、
Codex、Pi CLI、opencode）已移除，因为它们把工具调用与凭据藏在 Kernel 看不到的地方。
CLI 可以声称成功却不暴露它读了什么、写了什么、发送了什么；Kernel 无法审计或拦截其内部
工具循环。

## 当前边界

```text
WorkOrder -> 策略 + 能力 + 审批
  -> 原生 Worker（进程内）
       逐次路径闸门 · 写 Scope · 风险等级 · 审批
       工具事件 · token 用量 · Evidence
  <- 观察到的 Artifact + 验证 + Run 状态
```

每次工具调用都在发生的瞬间检查。`read_only` 步骤不会拿到写工具；每个写入步骤必须携带
`files` 写 Scope；路径检查解析符号链接；受保护位置被拒绝；外部或不可逆动作必须经过策略
审批。工具能力边界是执行契约。

模型账号不是执行 Provider。订阅 OAuth 与 API Key Profile 只决定由哪个模型回答，不授予
工具，也不绕过策略。

## 接入新的 Provider

新 Provider 必须实现同样可审计的边界，而不是包一层黑盒：

- 把每次工具调用与参数暴露给 Kernel；
- 遵守逐次路径、写 Scope、风险与审批检查；
- 报告精确 token 用量与结构化失败类别；
- 产生 Runtime 能独立验证的 Evidence；
- 绝不能让 Provider 写入长期记忆或关闭 Run。

## 恢复与工作区安全

工作区检查点与差异由 Kernel 观察，不信任 Provider 文本。涉及不确定外部影响的失败或中断
不会自动重放，必须由所有者复核。WorkOrder 执行期间工作区持有独占 lease，防止并发 Worker
互相覆盖，也防止读者看到写入一半的项目。

## 失败 JSON

失败使用稳定类别，例如 `launch_failed`、`timeout`、`nonzero_exit`、`no_artifact`、
`missing_credential`、`missing_input`、`permission_denied`、`network`、
`partial_side_effect`、`unexpected_side_effect`、`recovery_blocked` 与 `unknown`。
报告带有 Provider/Agent 身份、归一化 signature 和脱敏 detail；诊断文件绝不授予执行权限。

## 已验证的边界

确定性测试覆盖工作区产物、只声明不写入、命令不存在、截止时间、环境隔离、失败类别、
检查点裁决、工作区锁和跨 Provider 印证。默认套件不发起付费 Provider 请求。
