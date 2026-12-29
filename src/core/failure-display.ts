/**
 * Convert raw worker failures into a short owner-facing diagnosis. The raw
 * text stays in the execution trace; the headline should say what happened
 * and what the owner can do next.
 *
 * 把原始 Worker 失败转换成面向所有者的简短诊断。原始文本仍保留在执行轨迹中；
 * 标题应说明发生了什么，以及下一步能做什么。
 */
export interface OwnerFailureDisplay {
  summary: string;
  guidance: string;
  /** Whether this failure is known to be caused by worker permissions. 是否属于已知的 Worker 权限问题。 */
  permissionBlocked: boolean;
  /** Whether the owner or caller stopped the turn, so it is a pause rather than an error. 是否为所有者或调用方停止的暂停而非报错。 */
  cancelled: boolean;
}

export interface FailureDisplayContext {
  category?: string;
  providerId?: string;
}

/**
 * The specific reason inside a raw failure message. The runtime wraps worker
 * failures in generic prefixes ("Agent execution failed:") and some guards put
 * the actionable reason in a trailing parenthesized clause; the owner-facing
 * line should keep only that detail.
 *
 * 原始失败消息里真正说明原因的部分。运行时会包上通用前缀（"Agent execution failed:"），
 * 有些守卫把可行动的原因放在末尾括号里；面向所有者的那一行只保留这段 detail。
 */
export function failureDetailForOwner(reason: string | undefined): string {
  const firstLine = (reason ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) return "";
  const stripped = firstLine.replace(/^Agent execution failed:\s*/i, "").trim();
  if (stripped.length === 0) return "";
  const wrapped = /^[A-Za-z][^()]*\((.+)\)$/.exec(stripped);
  if (wrapped !== null && /[\u3400-\u9fff]/.test(wrapped[1]!)) {
    return wrapped[1]!.trim();
  }
  return stripped;
}

export function describeFailureForOwner(
  reason: string | undefined,
  context: FailureDisplayContext = {},
): OwnerFailureDisplay {
  const text = reason?.trim() ?? "";
  const provider = context.providerId ?? "";
  const permissionBlocked = context.category === "permission_denied"
    || /Unrestricted host execution|no enforced sandbox|permission_denied|worker-boundary-refused/i.test(text);
  const cancelled = /(?:^|[^a-z])(?:turn|worker|run|agent|execution|operation|request|wait) (?:was|has been) cancell?ed\b|cancell?ed by (?:the )?(?:caller|user|owner)|aborted by (?:the )?(?:caller|user|owner)|stopped by (?:the )?(?:owner|user)|owner stopped (?:this|the) (?:turn|run)|已按你的要求停止|用户.*停止|停止本次回答/i.test(text);

  if (cancelled) {
    return {
      summary: "这次先停在这里。",
      guidance: "想继续时，直接说“继续”就好。",
      permissionBlocked: false,
      cancelled: true,
    };
  }

  if (permissionBlocked) {
    return {
      summary: "本机 Worker 没有强制沙箱，默认禁止不受限运行。",
      guidance: "打开「设置 → Agent」，为这个 Worker 明确允许不受限运行；也可以把该角色改绑到其他已允许的 Worker。",
      permissionBlocked: true,
      cancelled: false,
    };
  }
  if (/External actions require a separately governed action connector/i.test(text)) {
    return {
      summary: "黑盒 Worker 不能执行外部动作。",
      guidance: "请改用受治理的外部执行 Connector，或到「设置 → Agent」调整这个步骤的执行角色。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/missing capabilities|no executor|No adapter is registered/i.test(text)) {
    return {
      summary: "绑定的 Worker 缺少完成这一步所需的能力。",
      guidance: "打开「设置 → Agent」，更换一个具备该能力且已安装的 Worker。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/missing_credential|credential|unauthori[sz]ed|authentication|401|403/i.test(text)) {
    return {
      summary: "Worker 认证失败或缺少可用凭据。",
      guidance: "检查该 Provider 的登录状态与环境变量配置，然后重新发送任务。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timed? out|timeout/i.test(text)) {
    return {
      summary: "Worker 无法连接网络，或请求超时。",
      guidance: "检查本地网关和网络连接，确认 Provider 可用后重新发送。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/repeated the same tool call|made no progress|no progress/i.test(text)) {
    return {
      summary: "这一轮反复调用同一个工具、得到相同结果，已停止以免空转。",
      guidance: "换一种做法，或直接说明下一步要查什么；这次尝试已记录在下方轨迹中。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  const budgetDetail = /(?:Token 用量|估算费用)达到预算上限（[^）]+）/.exec(text);
  if (budgetDetail !== null) {
    return {
      summary: budgetDetail[0],
      guidance: "查看执行轨迹，确认失败原因后重新发送。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/attempt budget|retry budget|exceeded/i.test(text)) {
    return {
      summary: "这个任务已经用完当前的重试预算。",
      guidance: "查看执行轨迹，修正失败条件后再重新发送。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/local runtime stopped|runtime stopped|connection .*interrupted|连接在回复完成前中断/i.test(text)) {
    return {
      summary: "本地运行时在回复完成前中断了这次对话。",
      guidance: "确认应用仍在运行后重新发送；这次中断已经记录。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/model ended the turn with an error|model call was interrupted|模型的?调用.*(失败|中断)/i.test(text)) {
    return {
      summary: "Main Agent 的模型调用失败或被中断。",
      guidance: "到「设置」检查 Main Agent 模型与网关是否可用，然后重新发送。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/content_filter|content filter|safety|provider blocked|stopped without completing an answer/i.test(text)) {
    return {
      summary: "提供方拦截或中止了这次回答。",
      guidance: "调整提问内容或换一种说法后重试；这次没有生成完整回答。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (text.length === 0) {
    return {
      summary: "这次任务没有完成，但没有记录到具体原因。",
      guidance: "查看下方“本地执行轨迹”里最后一次动作，确认 Worker 是否安装、登录并拥有所需权限。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  if (/[\u3400-\u9fff]/.test(text)) {
    return {
      summary: text,
      guidance: "查看下方“本地执行轨迹”里的失败步骤，修正后重新发送。",
      permissionBlocked: false,
      cancelled: false,
    };
  }
  return {
    summary: "Worker 执行失败。",
    guidance: "查看下方“本地执行轨迹”中的原始错误和最后一次动作，修正后重新发送。",
    permissionBlocked: false,
    cancelled: false,
  };
}
