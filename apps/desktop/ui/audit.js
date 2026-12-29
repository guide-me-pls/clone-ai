/*
 * Audit & eval view. One self-contained module so the conversation UI and this
 * view can change independently. It only reads /api/audit and posts two owner
 * actions (label a run, delete/restore a session); the journal stays the truth.
 *
 * 审计与评估视图。独立模块，使对话界面与本视图可以各自演进。它只读 /api/audit，并提交两类
 * 所有者动作（给 Run 打标、删除/恢复会话）；Journal 仍是唯一真相。
 */
(() => {
  const esc = (value) => String(value ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const STATUS = {
    completed: ["已完成", "ok"], failed: ["失败", "bad"], cancelled: ["已取消", "mute"], running: ["运行中", "info"],
    queued: ["排队中", "info"], planning: ["规划中", "info"], verifying: ["验证中", "info"],
    waiting_approval: ["等待审批", "warn"], waiting_review: ["等待复核", "warn"], created: ["已创建", "mute"],
  };
  const STAGE = { none: "无", planning: "规划", policy: "策略", execution: "执行", verification: "验证", cancelled: "取消", unknown: "未记录" };
  const FAILURE_CATEGORY = {
    launch_failed: "启动失败",
    timeout: "超时",
    aborted: "已中止",
    nonzero_exit: "进程异常退出",
    no_artifact: "未生成产物",
    missing_credential: "缺少凭据",
    missing_input: "缺少输入",
    permission_denied: "权限不足",
    network: "网络错误",
    partial_side_effect: "部分生效",
    unexpected_side_effect: "意外改动",
    recovery_blocked: "无法安全恢复",
    budget_exceeded: "超出预算",
    no_progress: "没有进展",
    unknown: "未知原因",
  };
  const OUTCOME = { allowed: ["允许", "ok"], approval_required: ["需审批", "warn"], denied: ["拒绝", "bad"] };
  const PROVIDER_LABEL = { native: "内置 Agent" };
  const failureCategoryLabel = (category) => (typeof category === "string" && category.length > 0 ? FAILURE_CATEGORY[category] ?? category : undefined);
  const providerLabel = (id) => (typeof id === "string" && id.length > 0 ? PROVIDER_LABEL[id] ?? id : id);
  const state = {
    data: null, turns: [], view: "overview", status: "all", provider: "all", query: "", showDeleted: true,
    selected: null, loading: false, error: null, raw: false, traces: new Map(),
    review: null, reviewBusy: false, reviewError: null,
    invocations: [], invocationSelected: null, invocationDetail: null,
    invocationQuery: "", invocationShowDeleted: false, invocationTotal: 0, invocationHidden: 0,
    turnQuery: "", turnTotal: 0, turnFilter: null, turnError: null, turnLoading: false,
    toolTurn: null, toolTurnScroll: 0,
    cases: null, improvement: null,
  };

  let invocationSeq = 0;
  let turnSeq = 0;
  let invocationTimer;
  let turnTimer;

  const root = () => document.getElementById("audit-root");
  const pct = (value) => (value === null || value === undefined ? "—" : `${Math.round(value * 100)}%`);
  const ms = (value) => {
    if (value === null || value === undefined) return "—";
    if (value < 1000) return `${value} ms`;
    const s = value / 1000;
    return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
  };
  const usd = (value) => (value === undefined || value === null ? "—" : value === 0 ? "$0" : value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);
  const num = (value) => (value ?? 0).toLocaleString("zh-CN");
  const stamp = (value) => (value ? new Date(value).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");
  const badge = (text, tone = "mute") => `<span class="au-badge au-${tone}">${esc(text)}</span>`;
  const statusBadge = (status) => { const [label, tone] = STATUS[status] ?? [status, "mute"]; return badge(label, tone); };
  /**
   * Tool inputs are rendered by the shared formatter; a missing module falls
   * back to the recorded text rather than hiding the call.
   * 工具输入由共享格式化器渲染；模块缺失时退回记录文本，而不是隐藏调用。
   */
  const toolInput = (name, summary) => (typeof summary !== "string" || summary.length === 0
    ? ""
    : window.CloneToolFormat?.toolInputMarkup(name, summary) ?? `<span>${esc(summary.slice(0, 180))}</span>`);

  async function load() {
    state.loading = true; state.error = null; render();
    try {
      state.data = await api("/api/audit");
      // A failure here must not erase a filtered turn that a concurrent
      // showTurns request loaded; only the newest turn request may clear it.
      // 这里的失败不能抹掉并发的 showTurns 已加载的筛选回合；只有最新的回合请求才能清空。
      const turnRequest = turnSeq + 1;
      await loadTurns().catch(() => {
        if (turnSeq !== turnRequest) return;
        state.turns = [];
        state.turnTotal = 0;
        state.turnError = "无法读取回合记录。";
      });
      await loadInvocations().catch(() => { state.invocations = []; state.invocationTotal = 0; });
      state.review = (await api("/api/audit/review").catch(() => ({ review: null }))).review ?? null;
      state.selfcheck = (await api("/api/audit/selfcheck").catch(() => ({ rounds: [] }))).rounds ?? [];
      state.improvement = await api("/api/improvement").catch(() => null);
      state.cases = await api("/api/reporting/bad-cases").catch(() => ({ text: "" }));
      if (state.selected && !state.data.records.some((r) => r.runId === state.selected)) state.selected = null;
      if (state.invocationSelected && !state.invocations.some((r) => r.id === state.invocationSelected)) { state.invocationSelected = null; state.invocationDetail = null; }
    } catch (error) { state.error = error.message; }
    state.loading = false; render();
  }

  /**
   * Turns are searched on the server for the same reason as invocations: the
   * journal holds every turn, and the view shows only one page of them.
   * 回合与调用一样在服务端搜索：Journal 保存所有回合，视图只显示其中一页。
   */
  async function loadTurns() {
    const seq = ++turnSeq;
    const filter = state.turnFilter;
    const params = new URLSearchParams({ limit: "100" });
    // The exact filter is sent as the server query (the journal search covers
    // turn ids) and checked again below: the server search is a substring match
    // across many fields, so only the matching turn and conversation may stay.
    // 精确筛选作为服务端 query 发送（Journal 搜索覆盖回合 id），并在下面再次校验：
    // 服务端搜索是跨多个字段的子串匹配，因此只能留下匹配的回合与对话。
    const q = filter ? filter.turnId : state.turnQuery.trim();
    if (q) params.set("q", q);
    const data = await api(`/api/audit/turns?${params}`);
    if (seq !== turnSeq) return false;
    const turns = data.turns ?? [];
    const byTurn = filter === null ? turns : turns.filter((turn) => turn.turnId === filter.turnId);
    // Prefer the exact conversation, but do not turn a conversation-id mismatch
    // into an empty landing: a session id and a journal conversation id can
    // differ for a channel, while the turn id is still unique enough to land.
    // 优先精确对话，但不要把对话 id 不一致变成空落点：某个通道的会话 id 与 Journal 对话 id
    // 可能不同，而回合 id 仍足以落到该回合。
    const narrowed = filter?.conversationId === undefined
      ? byTurn
      : byTurn.filter((turn) => turn.conversationId === filter.conversationId);
    state.turns = filter === null ? turns : (narrowed.length > 0 ? narrowed : byTurn);
    state.turnTotal = filter ? state.turns.length : (typeof data.total === "number" ? data.total : state.turns.length);
    state.turnError = null;
    return true;
  }

  async function refreshTurns(focusQuery = false) {
    state.turnLoading = true;
    try {
      const loaded = await loadTurns();
      state.turnLoading = false;
      if (!loaded) return;
      render();
      if (focusQuery) restoreFocus("[data-au-turn-query]");
    } catch (error) {
      state.turnLoading = false;
      // The settings page covers the conversation, and its empty state would
      // otherwise read as "this turn was never recorded". Paint the failure in
      // the view as well as the toast.
      // 设置页盖住对话，空状态否则会读成"这个回合从未被记录"。除了 toast，也把失败画进
      // 视图里。
      state.turnError = error.message;
      render();
      announce(`搜索失败：${error.message}`, true);
    }
  }

  /**
   * The invocation list is filtered and searched on the server: the ledger is
   * shared across data directories and can hold far more records than one page.
   * 调用列表在服务端过滤与搜索：账本跨数据目录共享，记录数可能远超一页。
   */
  async function loadInvocations() {
    const seq = ++invocationSeq;
    const params = new URLSearchParams({ limit: "200" });
    const q = state.invocationQuery.trim();
    if (q) params.set("q", q);
    if (state.invocationShowDeleted) params.set("includeDeleted", "1");
    let data;
    try {
      data = await api(`/api/invocations?${params}`);
    } catch (error) {
      // A failed older request must not wipe a newer, successful search.
      // 失败的上一次请求不能抹掉更新的成功搜索结果。
      if (seq === invocationSeq) throw error;
      return false;
    }
    if (seq !== invocationSeq) return false;
    state.invocations = data.records ?? [];
    state.invocationTotal = typeof data.total === "number" ? data.total : state.invocations.length;
    state.invocationHidden = typeof data.hidden === "number" ? data.hidden : 0;
    return true;
  }

  function restoreFocus(selector) {
    const next = root()?.querySelector(selector);
    if (!(next instanceof HTMLInputElement)) return;
    next.focus();
    next.setSelectionRange(next.value.length, next.value.length);
  }

  async function refreshInvocations(focusSelector = null) {
    try {
      if (!(await loadInvocations())) return;
      if (state.invocationSelected && !state.invocations.some((r) => r.id === state.invocationSelected)) {
        state.invocationSelected = null; state.invocationDetail = null;
      }
      render();
      if (focusSelector) restoreFocus(focusSelector);
      // A refreshed list can hold a newer reply for the selected record; re-read
      // it so the detail pane does not keep a stale snapshot.
      // 刷新后的列表可能带有选中记录更新的回复；重新读取它，避免详情面板保留旧快照。
      if (state.invocationSelected) await syncSelectedInvocation();
    } catch (error) { announce(`搜索失败：${error.message}`, true); }
  }

  async function syncSelectedInvocation() {
    const id = state.invocationSelected;
    if (!id) return;
    try {
      const detail = (await api(`/api/invocations/${encodeURIComponent(id)}`)).record;
      if (state.invocationSelected === id) state.invocationDetail = detail;
    } catch {
      if (state.invocationSelected === id) state.invocationDetail = undefined;
    }
    render();
  }

  async function markInvocations(ids, deleted) {
    if (!ids.length) return;
    try {
      const result = await api(`/api/invocations/${deleted ? "delete" : "restore"}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }),
      });
      announce(deleted ? `已隐藏 ${result.changed} 条调用记录，可在「含已删除」里恢复。` : `已恢复 ${result.changed} 条调用记录。`);
      if (deleted && !state.invocationShowDeleted) { state.invocationSelected = null; state.invocationDetail = null; }
      await refreshInvocations();
    } catch (error) { announce(error.message, true); }
  }

  const records = () => state.data?.records ?? [];
  const providersOf = (record) => [...new Set(record.executions.map((e) => e.providerId).filter(Boolean))];
  const costOf = (record) => record.executions.reduce((sum, e) => sum + (e.gatewayUsage?.costUsd ?? 0), 0);
  const filtered = () => records().filter((r) => {
    if (!state.showDeleted && r.deleted) return false;
    if (state.status === "failed" && r.status !== "failed") return false;
    if (state.status === "completed" && r.status !== "completed") return false;
    if (state.status === "active" && ["completed", "failed", "cancelled"].includes(r.status)) return false;
    if (state.status === "review" && r.status !== "waiting_review") return false;
    if (state.provider !== "all" && !providersOf(r).includes(state.provider)) return false;
    const q = state.query.trim().toLowerCase();
    if (q && !`${r.runId} ${r.taskTitle ?? ""} ${r.objective ?? ""} ${r.outcome.reason ?? ""}`.toLowerCase().includes(q)) return false;
    return true;
  });

  /* ---------- charts (plain SVG/CSS; no dependency) ---------- */
  function dayChart(days) {
    const max = Math.max(1, ...days.map((d) => d.completed + d.failed + d.other));
    const w = 28, gap = 8, h = 120;
    const bars = days.map((d, i) => {
      const x = i * (w + gap);
      const seg = (value, offset, cls) => (value ? `<rect class="${cls}" x="${x}" y="${h - offset - (value / max) * h}" width="${w}" height="${(value / max) * h}" rx="3"/>` : "");
      const total = d.completed + d.failed + d.other;
      return `<g><title>${esc(d.day)}：完成 ${d.completed} · 失败 ${d.failed} · 其他 ${d.other}</title>`
        + seg(d.completed, 0, "au-seg-ok") + seg(d.failed, (d.completed / max) * h, "au-seg-bad") + seg(d.other, ((d.completed + d.failed) / max) * h, "au-seg-mute")
        + `<text x="${x + w / 2}" y="${h + 14}" text-anchor="middle">${esc(d.day.slice(5))}</text>`
        + (total ? `<text x="${x + w / 2}" y="${h - (total / max) * h - 4}" text-anchor="middle" class="au-count">${total}</text>` : "") + `</g>`;
    }).join("");
    const width = days.length * (w + gap) - gap;
    return `<svg class="au-daychart" viewBox="0 -14 ${width} ${h + 32}" role="img" aria-label="最近 14 天运行数量">${bars}</svg>`
      + `<div class="au-legend"><i class="au-dot au-seg-ok"></i>完成 <i class="au-dot au-seg-bad"></i>失败 <i class="au-dot au-seg-mute"></i>其他</div>`;
  }

  function hbars(map, labels = {}, tone = "bad") {
    const entries = Object.entries(map).sort((a, b) => b[1] - a[1]);
    if (!entries.length) return `<p class="au-empty">暂无数据</p>`;
    const max = entries[0][1];
    return `<div class="au-hbars">${entries.map(([key, value]) => `<div class="au-hbar"><span class="au-hbar-label">${esc(labels[key] ?? key)}</span><span class="au-hbar-track"><i class="au-fill-${tone}" style="width:${(value / max) * 100}%"></i></span><b>${value}</b></div>`).join("")}</div>`;
  }

  function stat(label, value, detail = "", tone = "") {
    return `<div class="au-stat ${tone ? `au-stat-${tone}` : ""}"><span>${esc(label)}</span><strong>${esc(value)}</strong>${detail ? `<small>${esc(detail)}</small>` : ""}</div>`;
  }

  const activeProviderIds = () => {
    const ids = state.data?.activeProviders;
    return Array.isArray(ids) ? ids : ["native"];
  };
  const isActiveProvider = (id) => activeProviderIds().includes(id);

  /* ---------- views ---------- */
  function overview() {
    const s = state.data.summary;
    if (!s.runs) {
      return `<div class="au-empty-panel"><b>还没有运行记录</b><p>发起一个任务后，这里会出现通过率、耗时、失败阶段与网关费用。你也可以先查看云舟回合。</p><button type="button" class="au-btn" data-au-view="turns">查看云舟回合</button></div>`;
    }
    const failed = s.byStatus.failed ?? 0;
    const providerRows = Object.entries(s.byProvider).filter(([id]) => isActiveProvider(id)).map(([id, p]) => {
      const done = p.completed + p.failed;
      const rate = done ? p.completed / done : null;
      return `<tr><td><b>${esc(providerLabel(id))}</b></td><td>${p.runs}</td><td><span class="au-ratebar"><i style="width:${(rate ?? 0) * 100}%"></i></span> ${pct(rate)}</td><td>${p.failed}</td><td>${ms(p.medianDurationMs)}</td><td>${usd(p.costUsd)}</td><td>${p.gatewayErrors ? badge(`${p.gatewayErrors} 个网关错误`, "bad") : "—"}</td></tr>`;
    }).join("");
    return `
      <div class="au-stats">
        ${stat("运行总数", s.runs)}
        ${stat("通过率", pct(s.passRate), "完成 ÷ （完成 + 失败）", s.passRate !== null && s.passRate < 0.5 ? "bad" : "")}
        ${stat("待你复核", s.byStatus.waiting_review ?? 0, "验证器无法自动判断，等你确认", (s.byStatus.waiting_review ?? 0) ? "warn" : "")}
        ${stat("失败", failed, "点击「运行记录」查看原因", failed ? "bad" : "")}
        ${stat("平均耗时", ms(s.averageDurationMs))}
        ${stat("网关费用", usd(s.totals.costUsd), `${num(s.totals.inputTokens)} 入 / ${num(s.totals.outputTokens)} 出 tokens`)}
        ${stat("网关错误", s.totals.gatewayErrors, "模型请求返回 4xx/5xx 的次数", s.totals.gatewayErrors ? "warn" : "")}
      </div>
      <div class="au-grid">
        <section class="au-card"><h4>最近 14 天</h4>${dayChart(s.byDay)}</section>
        <section class="au-card"><h4>失败发生在哪一步</h4>${hbars(s.byFailureStage, STAGE)}<p class="au-note">规划→策略→执行→验证。「未记录」表示 Journal 里没有留下原因。</p></section>
        <section class="au-card"><h4>失败类别</h4>${hbars(s.byFailureCategory, FAILURE_CATEGORY)}</section>
        <section class="au-card au-wide"><h4>各 Agent 工具对比</h4>${providerRows ? `<table class="au-table"><thead><tr><th>工具</th><th>运行</th><th>成功率</th><th>失败</th><th>中位耗时</th><th>费用</th><th>网关</th></tr></thead><tbody>${providerRows}</tbody></table>` : `<p class="au-empty">当前 Agent 工具还没有执行记录。</p>`}<p class="au-note">费用与网关错误来自 Magpie，按时间窗口关联到执行，是推断而非精确归因。</p></section>
      </div>`;
  }

  function runRow(r) {
    const why = r.outcome.reason && r.status !== "completed"
      ? `<span class="au-run-reason"><b>${esc(STAGE[r.outcome.failureStage] ?? r.outcome.failureStage)}${r.outcome.failureCategory ? ` · ${esc(failureCategoryLabel(r.outcome.failureCategory))}` : ""}</b>${esc(r.outcome.reason.slice(0, 180))}</span>`
      : "";
    const label = r.label ? badge(r.label.verdict === "pass" ? "人工：合格" : "人工：不合格", r.label.verdict === "pass" ? "ok" : "bad") : "";
    return `<button type="button" class="au-run-item${r.runId === state.selected ? " is-selected" : ""}${r.deleted ? " is-deleted" : ""}" data-au-run="${esc(r.runId)}"${r.runId === state.selected ? ' aria-current="true"' : ""}>
      <span class="au-run-title">${esc(r.taskTitle || r.objective || r.runId.slice(0, 8))}</span>
      ${statusBadge(r.status)}${why}
      <span class="au-run-foot"><span>${esc(providersOf(r).map(providerLabel).join(", ") || "—")}</span><span>${ms(r.durationMs)}</span><span>${usd(costOf(r))}</span><time>${stamp(r.createdAt)}</time>${r.deleted ? badge("已删除", "mute") : ""}${label}</span>
    </button>`;
  }

  function runs() {
    if (state.provider !== "all" && !isActiveProvider(state.provider)) state.provider = "all";
    const list = filtered();
    const providers = [...new Set(records().flatMap(providersOf))].filter(isActiveProvider);
    const chips = [["all", "全部"], ["failed", "失败"], ["completed", "完成"], ["review", "待复核"], ["active", "进行中"]]
      .map(([v, l]) => `<button type="button" class="au-chip${state.status === v ? " is-on" : ""}" data-au-status="${v}">${l}</button>`).join("");
    const selected = records().find((r) => r.runId === state.selected);
    return `<div class="au-toolbar">${chips}
        <select data-au-provider aria-label="按工具筛选"><option value="all">所有工具</option>${providers.map((p) => `<option value="${esc(p)}"${state.provider === p ? " selected" : ""}>${esc(providerLabel(p))}</option>`).join("")}</select>
        <input type="search" data-au-query placeholder="搜索任务、原因、Run ID" value="${esc(state.query)}" />
        <label class="au-check"><input type="checkbox" data-au-deleted ${state.showDeleted ? "checked" : ""}/> 含已删除</label></div>
      <div class="au-split"><div class="au-list" role="list">${list.length ? list.map(runRow).join("") : `<p class="au-empty">没有符合条件的运行记录。</p>`}</div>
      <aside class="au-detail">${selected ? detail(selected) : `<p class="au-empty">选择左侧一条记录，查看它的完整轨迹：计划、策略判定、执行时间线、网关用量、证据与验证。</p>`}</aside></div>`;
  }

  function stages(r) {
    const failedAt = r.outcome.failureStage;
    const done = r.status === "completed";
    const nodes = [
      ["规划", r.plan.length ? "ok" : (failedAt === "planning" ? "bad" : "mute")],
      ["策略", r.policy.some((p) => p.outcome === "denied") ? "bad" : r.policy.length ? (r.policy.some((p) => p.outcome === "approval_required") ? "warn" : "ok") : "mute"],
      ["执行", r.executions.length ? (r.executions.some((e) => e.outcome === "failed") ? "bad" : done || r.executions.every((e) => e.outcome === "completed") ? "ok" : "info") : "mute"],
      ["验证", r.verification ? (r.verification.passed ? "ok" : r.verification.needsReview ? "warn" : "bad") : "mute"],
    ];
    return `<ol class="au-stages">${nodes.map(([l, t], i) => `<li class="au-stage au-${t}${STAGE[failedAt] === l ? " is-fail" : ""}"><i>${i + 1}</i>${l}</li>`).join("")}</ol>`;
  }

  function timeline(r) {
    if (!r.executions.length) return `<p class="au-empty">没有执行记录${r.outcome.failureStage === "policy" ? "：在策略阶段就被拒绝了" : ""}。</p>`;
    const total = Math.max(1, ...r.executions.map((e) => e.durationMs ?? 0));
    return r.executions.map((e) => {
      const u = e.gatewayUsage;
      const tone = e.outcome === "failed" ? "bad" : e.outcome === "completed" ? "ok" : "info";
      return `<div class="au-exec"><div class="au-exec-head"><b>${esc(providerLabel(e.providerId) ?? "?")}</b><span>${esc(e.agentId ?? "")}${e.workOrderId ? ` · ${esc(e.workOrderId)}` : ""} · 步骤 ${esc(e.stepId)}</span>${badge(e.outcome === "failed" ? "失败" : e.outcome === "completed" ? "完成" : "未结束", tone)}<em>${ms(e.durationMs)}</em></div>
        <div class="au-bar"><i class="au-fill-${tone}" style="width:${Math.max(3, ((e.durationMs ?? 0) / total) * 100)}%"></i></div>
        <div class="au-chips"><span>${e.progressEvents} 条进度</span>${e.usage ? `<span>精确用量 ${num(e.usage.inputTokens ?? 0)}↑ ${num(e.usage.outputTokens ?? 0)}↓ tokens</span>${e.usage.modelCalls !== undefined ? `<span>${e.usage.modelCalls} 次模型调用</span>` : ""}` : ""}${u ? `<span>${u.calls} 次模型调用</span><span>${num(u.inputTokens)}↑ ${num(u.outputTokens)}↓ tokens</span><span>${usd(u.costUsd)}</span><span>${esc(u.models.join(", "))}</span><span title="网关无法确认请求属于哪个 Run">按时间窗口推断</span>` : `<span>无网关数据</span>`}</div>
        ${toolCalls(e.tools)}
        ${e.failure ? `<div class="au-callout au-callout-bad"><b>${esc(failureCategoryLabel(e.failure.category) ?? "失败")}</b>${e.failure.exitCode != null ? ` · 退出码 ${esc(e.failure.exitCode)}` : ""}<pre>${esc(e.failure.message)}</pre></div>` : ""}
        ${u?.errorSamples?.length ? `<div class="au-callout au-callout-warn"><b>网关返回的错误（${u.errors}）</b>${u.errorSamples.map((x) => `<pre>${esc(x.status)} ${esc(x.model ?? "")}\n${esc(x.message)}</pre>`).join("")}</div>` : ""}</div>`;
    }).join("");
  }

  /**
   * The tools a worker actually called, in order. This is where the visual
   * iteration is visible: a screenshot that returned an image leaves no
   * path-based evidence row, and before this list the owner could not see that
   * the worker looked at its own render at all.
   * Worker 实际按顺序调用的工具。视觉迭代在这里可见：返回图片的截图不留下基于路径的证据行，
   * 在这个列表之前，所有者根本看不到 Worker 是否看过自己的渲染。
   */
  function toolCalls(tools) {
    if (!tools || !tools.length) return "";
    const rows = tools.map((call) => `<li><code>${esc(call.tool)}</code>${call.isError ? badge("错误", "bad") : ""}${call.durationMs !== undefined ? `<em>${ms(call.durationMs)}</em>` : ""}${toolInput(call.tool, call.inputSummary)}</li>`).join("");
    return `<details class="au-tools"><summary>工具调用 ${tools.length} 次</summary><ul class="au-turn-tools">${rows}</ul></details>`;
  }

  /** The run's whole journal trace, loaded on demand. 该 Run 的完整 Journal 轨迹，按需加载。 */
  function traceBlock(r) {
    const trace = state.traces.get(r.runId);
    if (trace === undefined) return `<button type="button" class="au-btn" data-au-trace="${esc(r.runId)}">加载完整轨迹</button>`;
    if (trace === null) return `<p class="au-empty">正在读取轨迹…</p>`;
    if (trace.length === 0) return `<p class="au-empty">这条记录没有可显示的轨迹事件。</p>`;
    return `<ol class="au-trace">${trace.map((item) => `<li class="au-trace-item">
      <time>${stamp(item.at)}</time>
      <div><b>${esc(item.label)}</b><span>${esc(item.detail)}</span></div>
      <details class="au-trace-raw"><summary>原始数据</summary><pre>${esc(item.payload)}</pre></details>
    </li>`).join("")}</ol>`;
  }

  /** How each step was routed to a worker: chosen agent, provider, source, reason. 每步如何路由到 Worker：选中者、Provider、来源、理由。 */
  function dispatchBlock(r) {
    const trace = state.traces.get(r.runId);
    if (trace === undefined) return `<button type="button" class="au-btn" data-au-trace="${esc(r.runId)}">加载派发详情</button>`;
    if (trace === null) return `<p class="au-empty">正在读取派发记录…</p>`;
    const sources = { explicit: "你明确指定", rule: "能力与优先级规则", memory: "过去的结果", description: "Worker 自述" };
    const rows = trace.flatMap((item) => {
      if (item.type !== "dispatch.decided") return [];
      let payload = {};
      try { payload = JSON.parse(item.payload); } catch { payload = {}; }
      return [{
        at: item.at,
        stepId: payload.stepId ?? "—",
        agent: payload.selectedAgentId ?? "—",
        provider: payload.providerId ?? "—",
        source: sources[payload.source] ?? payload.source ?? "规则",
        reason: payload.reason ?? "",
      }];
    });
    if (rows.length === 0) return `<p class="au-empty">这次运行没有派发记录（例如只做了直接对话）。</p>`;
    return `<ul class="au-dispatch">${rows.map((row) => `<li>
      <time>${stamp(row.at)}</time>
      <b>${esc(row.agent)}</b>
      <span>Provider ${esc(providerLabel(row.provider))} · 步骤 ${esc(row.stepId)} · 依据：${esc(row.source)}</span>
      ${row.reason ? `<small>${esc(row.reason)}</small>` : ""}
    </li>`).join("")}</ul>`;
  }

  function policyBlock(r) {
    if (!r.policy.length) return `<p class="au-empty">没有策略判定记录。</p>`;
    return r.policy.map((p) => {
      const [label, tone] = OUTCOME[p.outcome] ?? [p.outcome, "mute"];
      const verdicts = (p.scopeVerdicts ?? []).map((v) => `<li>${badge((OUTCOME[v.outcome] ?? [v.outcome])[0], (OUTCOME[v.outcome] ?? [0, "mute"])[1])} <code>${esc(v.scope.domain)}:${esc(v.scope.access)}:${esc(v.scope.resource)}</code> ${esc(v.reason)}</li>`).join("");
      return `<div class="au-policy"><div>${badge(label, tone)} 步骤 <code>${esc(p.stepId)}</code> — ${esc(p.reason)}${p.policyIds?.length ? ` <small>策略 ${p.policyIds.map((x) => esc(x.slice(0, 8))).join(", ")}</small>` : ""}</div>${verdicts ? `<ul>${verdicts}</ul>` : ""}</div>`;
    }).join("");
  }

  function labelBlock(r) {
    const finished = ["completed", "failed", "cancelled", "waiting_review"].includes(r.status);
    if (!finished) return `<p class="au-empty">运行结束后才能做人工判定。</p>`;
    const systemPass = r.status === "completed";
    let agree = "";
    if (r.label && r.status === "waiting_review") {
      agree = badge("系统在等你判定，这就是最终结论", "info");
    } else if (r.label) {
      const same = (r.label.verdict === "pass") === systemPass;
      agree = same ? badge("与系统判定一致", "ok") : badge(systemPass ? "误判通过：系统说完成，你判不合格" : "误判失败：系统说失败，你判合格", "bad");
    }
    return `<div class="au-label"><div>系统判定：${statusBadge(r.status)} ${r.label ? `· 你的判定：${badge(r.label.verdict === "pass" ? "合格" : "不合格", r.label.verdict === "pass" ? "ok" : "bad")} ${agree}` : "· 你还没有判定"}</div>
      <textarea data-au-note rows="2" placeholder="备注（可选）：结果哪里对、哪里不对">${esc(r.label?.note ?? "")}</textarea>
      <div class="au-actions"><button type="button" class="au-btn au-btn-ok" data-au-label="pass" data-au-run="${esc(r.runId)}">结果合格</button><button type="button" class="au-btn au-btn-bad" data-au-label="fail" data-au-run="${esc(r.runId)}">结果不合格</button></div></div>`;
  }

  function detail(r) {
    const reason = r.status !== "completed" && r.outcome.reason
      ? `<div class="au-callout au-callout-bad"><b>为什么没成功</b> · 阶段：${esc(STAGE[r.outcome.failureStage] ?? r.outcome.failureStage)}${r.outcome.failureCategory ? ` · 类别：${esc(failureCategoryLabel(r.outcome.failureCategory))}` : ""}<pre>${esc(r.outcome.reason)}</pre></div>` : "";
    const evidence = r.evidence.length ? r.evidence.map((e) => `<li>${badge(e.kind, "info")} ${esc(e.locator ?? "")} <small>${esc((e.summary ?? "").slice(0, 160))}</small></li>`).join("") : `<li class="au-empty">没有证据。</li>`;
    const plan = r.plan.map((p) => {
      const scopes = (p.scopes ?? []).map((s) => `${s.domain}:${s.access} ${s.resource}`).join("、");
      return `<li><code>${esc(p.id)}</code> ${esc(p.title)} ${badge(p.risk, p.risk === "read_only" ? "ok" : p.risk === "reversible_write" ? "info" : "warn")}${p.agentId ? ` <small>${esc(p.agentId)}</small>` : ""}${scopes ? ` <small class="au-scopes">${esc(scopes)}</small>` : ""}</li>`;
    }).join("");
    return `<header class="au-detail-head"><div><h4>${esc(r.taskTitle || r.runId.slice(0, 8))}</h4><small>${esc(r.runId)}</small></div>${statusBadge(r.status)}${r.deleted ? badge("已删除", "mute") : ""}</header>
      <div class="au-facts"><span>创建 ${stamp(r.createdAt)}</span><span>耗时 ${ms(r.durationMs)}</span><span>触发 ${esc(r.triggerKind ?? "—")}</span><span>${r.basis.events} 条事件</span></div>
      ${stages(r)}${reason}
      <h5>执行时间线</h5>${timeline(r)}
      <h5>完整轨迹 <small class="au-hint">按发生顺序，每条都可展开原始数据</small></h5>${traceBlock(r)}
      <h5>策略判定</h5>${policyBlock(r)}
      <h5>Worker 派发</h5>${dispatchBlock(r)}
      <h5>计划</h5><ul class="au-plain">${plan || `<li class="au-empty">无计划。</li>`}</ul>
      <h5>证据</h5><ul class="au-plain">${evidence}</ul>
      <h5>验证</h5>${r.verification ? `<p>${badge(r.verification.passed ? "通过" : r.verification.needsReview ? "需人工复核" : "未通过", r.verification.passed ? "ok" : r.verification.needsReview ? "warn" : "bad")} ${esc(r.verification.summary)}${r.verification.unverifiedCriteria.length ? `<br><small>未能自动验证：${esc(r.verification.unverifiedCriteria.join("；"))}</small>` : ""}</p>` : `<p class="au-empty">未进入验证。</p>`}
      <h5>人工判定（评估真值）</h5>${labelBlock(r)}
      <h5>完整性</h5><p class="au-digest"><code title="对该 Run 全部事件的 sha256，可与 Journal 对账">${esc(r.digest)}</code> <button type="button" class="au-link" data-au-copy="${esc(r.digest)}">复制</button></p>
      <div class="au-actions"><button type="button" class="au-btn" data-au-open="${esc(r.runId)}"${r.deleted ? " disabled" : ""}>打开对话</button>
        ${["queued", "running", "planning", "verifying", "waiting_approval"].includes(r.status) ? `<button type="button" class="au-btn au-btn-bad" data-au-cancel="${esc(r.runId)}">取消运行</button>` : ""}
        ${r.deleted ? `<button type="button" class="au-btn" data-au-restore="${esc(r.runId)}">恢复会话</button>` : `<button type="button" class="au-btn au-btn-bad" data-au-delete="${esc(r.runId)}">删除会话</button>`}
        <button type="button" class="au-btn" data-au-raw>${state.raw ? "收起" : "查看"}原始记录</button></div>
      ${state.raw ? `<pre class="au-raw">${esc(JSON.stringify(r, null, 2))}</pre>` : ""}`;
  }

  function reviewBlock() {
    const busy = state.reviewBusy ? "生成中…（读取最近运行，可能需要十几秒）" : "生成评审";
    const review = state.review;
    const error = state.reviewError ? `<div class="au-callout au-callout-bad"><b>评审失败</b><pre>${esc(state.reviewError)}</pre></div>` : "";
    if (!review) {
      return `<section class="au-card au-review"><div class="au-review-head"><div><h4>AI 自我评审</h4><p class="au-note">读取最近运行、失败原因、网关错误和你的判定，给出发现项与可一键应用的配置改动。只碰模型与推理强度，全部可撤销。</p></div><button type="button" class="au-btn au-btn-primary" data-au-review-run ${state.reviewBusy ? "disabled" : ""}>${busy}</button></div>${error}</section>`;
    }
    const findings = review.findings.length
      ? `<ul class="au-findings">${review.findings.map((finding) => `<li>${badge({ high: "高", medium: "中", low: "低" }[finding.severity] ?? finding.severity, finding.severity === "high" ? "bad" : finding.severity === "medium" ? "warn" : "mute")}<div><b>${esc(finding.area || "发现")}</b><span>${esc(finding.recommendation)}</span>${finding.evidence ? `<small>依据：${esc(finding.evidence)}</small>` : ""}</div></li>`).join("")}</ul>`
      : `<p class="au-empty">没有发现需要改动的地方。</p>`;
    const actions = review.actions.length
      ? `<div class="au-actions-list">${review.actions.map((action) => `<div class="au-action${action.appliedAt ? " is-applied" : ""}">
          <div><b>${esc(action.title)}</b>${action.reason ? `<span>${esc(action.reason)}</span>` : ""}<small>${esc(action.kind)}${action.providerId ? ` · ${esc(providerLabel(action.providerId))}` : ""} · ${action.from === undefined ? "默认" : esc(action.from)} → <code>${esc(action.value)}</code></small></div>
          <div class="au-actions">${action.appliedAt
            ? `<span class="au-applied-mark">已应用</span><button type="button" class="au-btn" data-au-revert="${esc(action.id)}">撤销</button>`
            : `<button type="button" class="au-btn au-btn-primary" data-au-apply="${esc(action.id)}">应用</button>`}</div>
        </div>`).join("")}</div>`
      : `<p class="au-empty">这次评审没有提出可以一键应用的配置改动。</p>`;
    return `<section class="au-card au-review">
      <div class="au-review-head"><div><h4>AI 自我评审</h4><p class="au-note">生成于 ${stamp(review.generatedAt)}${review.model ? ` · 评审模型 ${esc(review.model)}` : ""} · ${review.ai ? "模型参与生成" : "只有实测数据（模型未参与）"}</p></div><button type="button" class="au-btn" data-au-review-run ${state.reviewBusy ? "disabled" : ""}>${busy}</button></div>
      ${error}
      <p class="au-review-summary">${esc(review.summary)}</p>
      <h5>发现</h5>${findings}
      <h5>可一键应用的改动 <small class="au-hint">只改配置，写入前后值，可撤销</small></h5>${actions}
    </section>`;
  }

  function selfCheckBlock() {
    const rounds = state.selfcheck || [];
    const latest = rounds[0];
    const history = rounds.slice(1, 6).map((round) => `<li><time>${stamp(round.generatedAt)}</time>${round.verdict === "green" ? badge("绿色", "ok") : badge("红色", "bad")}<span>探针 ${round.probes.passed}/${round.probes.total} · gate ${round.gate.skipped ? "跳过" : round.gate.status === 0 ? "通过" : `exit ${round.gate.status}`}</span></li>`).join("");
    const failures = latest === undefined ? "" : latest.probes.probes.filter((probe) => !probe.passed)
      .map((probe) => `<li>${badge("红", "bad")}<div><b>${esc(probe.boundary)}</b><span>${esc(probe.attack)}</span><small>${esc(probe.detail ?? "")}</small></div></li>`).join("");
    return `<section class="au-card au-selfcheck">
      <div class="au-review-head"><div><h4>自检回路</h4><p class="au-note">对抗性探针攻击本机的边界，门禁重跑确定性行为；每一轮写入 Journal。探针变红时导出失败轨迹，交给夜间修复通道——回路自己不改代码。</p></div>
        <div class="au-actions"><label class="au-check"><input type="checkbox" data-au-selfcheck-full ${state.selfcheckFull ? "checked" : ""}/> 含全量测试</label><button type="button" class="au-btn au-btn-primary" data-au-selfcheck-run ${state.selfcheckBusy ? "disabled" : ""}>${state.selfcheckBusy ? "运行中…" : "运行一轮"}</button></div></div>
      ${latest === undefined ? `<p class="au-empty">还没有运行过自检。</p>` : `
        <p class="au-review-summary">${latest.verdict === "green" ? badge("绿色", "ok") : badge("红色", "bad")} · ${latest.probes.passed}/${latest.probes.total} 个探针通过 · gate ${latest.gate.skipped ? "应用内跳过（未打包夹具）" : latest.gate.status === 0 ? "通过" : `失败（exit ${latest.gate.status}）`}${latest.tests === undefined ? "" : ` · 全量测试 ${latest.tests.status === 0 ? "通过" : `失败（exit ${latest.tests.status}）`}`}${latest.traceExport ? ` · 已导出 ${latest.traceExport.written.length} 条轨迹` : ""}</p>
        ${failures ? `<ul class="au-findings">${failures}</ul>` : ""}
        ${latest.gate.status !== 0 ? `<pre class="au-raw">${esc(latest.gate.tail)}</pre>` : ""}
        ${history ? `<h5>历史</h5><ul class="au-history">${history}</ul>` : ""}`}
    </section>`;
  }

  function casesView() {
    const text = state.cases?.text ?? "";
    return `<section class="au-card au-wide"><div class="au-review-head"><div><h4>坏案例日志</h4><p class="au-note">运行时记录的失败、取消与验证不通过，写在本地 <code>reporting/bad-cases.md</code>。优化回路从这里开始。</p></div><button type="button" class="au-btn" data-au-cases-refresh>刷新</button></div>${text.trim() ? `<pre class="au-raw">${esc(text)}</pre>` : `<p class="au-empty">还没有记录坏案例。</p>`}</section>`;
  }

  function improvementBlock() {
    const data = state.improvement;
    if (data === null) return "";
    if (data.enabled !== true) return `<section class="au-card au-wide"><h4>改进建议</h4><p class="au-empty">改进环路已关闭（CLONE_AI_IMPROVEMENT=0）。</p></section>`;
    const suggestions = data.suggestions || [];
    const usage = data.usage || [];
    const rows = suggestions.map((suggestion) => `<div class="au-queue"><div><b>${esc(suggestion.title)}</b><small>${esc(suggestion.rationale)}</small>${suggestion.proposedSummary ? `<pre class="au-pre">${esc(suggestion.proposedSummary)}</pre>` : ""}${suggestion.evidenceRunIds?.length ? `<small>证据 Run：${suggestion.evidenceRunIds.map((id) => esc(id.slice(0, 8))).join("、")}</small>` : ""}</div><div class="au-actions"><button type="button" class="au-btn au-btn-ok" data-au-improve="approve" data-au-id="${esc(suggestion.id)}">批准</button><button type="button" class="au-btn" data-au-improve="dismiss" data-au-id="${esc(suggestion.id)}">驳回</button></div></div>`).join("");
    return `<section class="au-card au-wide"><div class="au-review-head"><div><h4>改进建议</h4><p class="au-note">来自记忆使用情况与失败聚类的建议；只有你批准后，它才会经记忆治理写入。分身不会自己改动代码、提示词或权限。</p></div></div>${suggestions.length ? rows : `<p class="au-empty">没有待处理的建议。</p>`}${usage.length ? `<h5>记忆使用情况</h5><ul class="au-history">${usage.map((item) => `<li><span>${esc(item.memoryId)}</span><span>${item.good}/${item.exposures} 次有效</span></li>`).join("")}</ul>` : ""}</section>`;
  }

  function evaluation() {
    const e = state.data.summary.evaluation;
    const queue = records().filter((r) => !r.label && ["completed", "failed", "waiting_review"].includes(r.status)).slice(0, 12);
    const dis = records().filter((r) => r.label && ["completed", "failed"].includes(r.status) && (r.label.verdict === "pass") !== (r.status === "completed"));
    return `${selfCheckBlock()}${reviewBlock()}${improvementBlock()}<div class="au-stats">
        ${stat("已人工判定", e.labeled, "评估的真值样本")}
        ${stat("与系统一致率", pct(e.agreement), "系统判定 vs 你的判定", e.agreement !== null && e.agreement < 0.8 ? "warn" : "")}
        ${stat("误判通过", e.falsePass, "系统说完成，你判不合格——最危险", e.falsePass ? "bad" : "")}
        ${stat("误判失败", e.falseFail, "系统说失败，你判合格")}
        ${stat("待判定", e.unlabeledFinished, "已结束但还没有你的判定")}
      </div>
      <p class="au-note">这里的评估不依赖模型打分：你对结果做「合格 / 不合格」的判定，系统把它和自己的验证结论对照。误判通过说明验证器放过了不该放过的结果，应当收紧验证标准。样本越多越可信。</p>
      <div class="au-grid">
        <section class="au-card au-wide"><h4>待判定队列 <small>${num(queue.length)}</small></h4>${queue.length ? queue.map((r) => `<div class="au-queue"><div><b>${esc(r.taskTitle || r.runId.slice(0, 8))}</b> ${statusBadge(r.status)}<small>${esc(providersOf(r).map(providerLabel).join(", "))} · ${ms(r.durationMs)}</small></div><div class="au-actions"><button type="button" class="au-btn au-btn-ok" data-au-quick="pass" data-au-run="${esc(r.runId)}">合格</button><button type="button" class="au-btn au-btn-bad" data-au-quick="fail" data-au-run="${esc(r.runId)}">不合格</button><button type="button" class="au-btn" data-au-jump="${esc(r.runId)}">查看</button></div></div>`).join("") : `<p class="au-empty">没有待判定的运行。</p>`}</section>
        <section class="au-card au-wide"><h4>系统与你不一致的记录</h4>${dis.length ? dis.map((r) => `<div class="au-queue"><div><b>${esc(r.taskTitle || r.runId.slice(0, 8))}</b> ${statusBadge(r.status)} ${badge(r.label.verdict === "pass" ? "你：合格" : "你：不合格", r.label.verdict === "pass" ? "ok" : "bad")}<small>${esc(r.label.note ?? "")}</small></div><button type="button" class="au-btn" data-au-jump="${esc(r.runId)}">查看</button></div>`).join("") : `<p class="au-empty">暂无不一致。</p>`}</section>
      </div>`;
  }

  /** 云舟（Cloudark）turns: input, reply, tools, model usage. 云舟回合：输入、回复、工具、模型用量。 */
  function assemblyBlock(turn) {
    // "How was this task assembled" is not one field: it is the conversation,
    // the history window, the prompt materials, the offered tools and the runs
    // the turn dispatched. This block is the answer in one place.
    // "这个任务怎么组装的"不是一个字段：它是对话、历史窗口、提示词材料、工具表与本回合派发的
    // Run。这个块把这些放在一处。
    const snapshot = turn.snapshot;
    const conversation = turn.conversationId;
    const history = turn.historyMessages === undefined && turn.historyTurns === undefined
      ? "未记录"
      : `${num(turn.historyMessages ?? 0)} 条消息 · ${num(turn.historyTurns ?? 0)} 个已完成回合`;
    const compactions = turn.compactions.length ? ` · ${num(turn.compactions.length)} 次压缩` : "";
    const model = [turn.usage?.modelId ?? turn.modelId ?? snapshot?.modelId, turn.provider ?? snapshot?.provider, turn.effort ?? snapshot?.effort, turn.usage?.modelProfileId ? `profile ${turn.usage.modelProfileId}` : ""]
      .filter((value) => typeof value === "string" && value.length > 0).join(" · ") || "默认模型";
    const routeAttempts = Array.isArray(turn.usage?.routeAttempts) ? turn.usage.routeAttempts : [];
    const routeLine = routeAttempts.length > 1 || routeAttempts.some((attempt) => attempt.outcome === "failed")
      ? `<dt>模型路由</dt><dd>${routeAttempts.map((attempt) => `${esc(attempt.profileId)} ${attempt.outcome === "succeeded" ? "成功" : "失败"}${attempt.status ? ` (${attempt.status})` : ""}`).join(" → ")}</dd>`
      : "";
    const contextPartLabels = { charter: "规则 charter", instructions: "项目指令", briefing: "情境简报", memory: "受治理记忆", skills: "技能列表", "system-other": "其他系统提示", history: "历史", tools: "工具表", "mcp-tools": "MCP 工具", user: "当前消息" };
    const context = turn.context;
    const contextBlock = context?.parts?.length
      ? `<dt>上下文账本</dt><dd><ul class="au-assembly-context">${context.parts.map((part) => `<li><span>${esc(contextPartLabels[part.id] ?? part.id)}</span><b>约 ${num(part.estimatedTokens)} tokens</b><small>${num(part.characters)} 字符 · ${context.estimatedTokens > 0 ? Math.round((part.estimatedTokens / context.estimatedTokens) * 100) : 0}%</small></li>`).join("")}</ul><small>${context.source === "calibrated" ? "已标定估算" : "引导估算"} · 合计约 ${num(context.estimatedTokens)} tokens · 压缩阈值 ${num(context.window?.compactAt ?? 0)} / 有效窗口 ${num(context.window?.effectiveWindow ?? 0)}</small></dd>`
      : "";
    const materials = snapshot
      ? [
          `charter v${snapshot.charterVersion}`,
          snapshot.hasBriefing ? "情境简报" : "无简报",
          ...snapshot.instructionSources,
        ].join(" · ")
      : "未记录（提示词快照捕获失败）";
    const warnings = snapshot?.instructionWarnings?.length
      ? `<dd class="au-assembly-warn">${esc(snapshot.instructionWarnings.join("；"))}</dd>`
      : "";
    const tools = snapshot?.toolNames?.length
      ? `<dd>${num(snapshot.toolNames.length)} 个：${esc(snapshot.toolNames.join("、"))}</dd>`
      : "<dd>未记录</dd>";
    const runs = turn.runs ?? [];
    const runRows = runs.length
      ? `<ul class="au-assembly-runs">${runs.map((run) => `<li><code>${esc(run.id.slice(0, 8))}</code> <b>${esc(run.title ?? run.id)}</b>${run.status ? statusBadge(run.status) : ""}${run.steps?.length ? `<small>${esc(run.steps.join(" → "))}</small>` : ""}</li>`).join("")}</ul>`
      : "本轮未派发任务";
    // Compaction summaries used to sit in the conversation's 上下文 block. The
    // audit is now their only home, so it must show the summary text, not just
    // the count.
    // 压缩摘要过去放在对话的"上下文"块里。审计现在是它们唯一的家，因此必须显示摘要正文，
    // 而不只是计数。
    const compactionRows = turn.compactions.length
      ? `<ul class="au-assembly-compactions">${turn.compactions.map((compaction) => `<li><span>${stamp(compaction.at)}</span><b>丢弃 ${num(compaction.droppedMessages)} 条 / 保留 ${num(compaction.keptMessages)} 条</b>${compaction.estimatedTokens ? `<small>约 ${num(Math.round(compaction.estimatedTokens))}${compaction.estimatedTokensAfter !== undefined ? ` → ${num(Math.round(compaction.estimatedTokensAfter))} tokens（节省 ${num(Math.round(compaction.savedTokens ?? Math.max(0, compaction.estimatedTokens - compaction.estimatedTokensAfter)))}）` : " tokens"}</small>` : ""}${compaction.summary ? `<p>${esc(compaction.summary)}</p>` : ""}</li>`).join("")}</ul>`
      : "";
    const material = snapshot?.materialHash ? ` · 材料 ${snapshot.materialHash.slice(0, 8)}` : "";
    const routing = turn.routing
      ? `${turn.routing.decision === "continue" ? "沿用对话" : "新开云舟"} · ${turn.routing.reason}（${turn.routing.source === "model" ? "模型判断" : turn.routing.source === "fallback" ? "模型不可用，按新开处理" : "规则判断"}）`
      : "直接由所选对话处理";
    const searches = (turn.historySearches ?? []).map((search) => {
      const found = [...new Set(search.hits.map((hit) => hit.conversationId === turn.conversationId
        ? "本对话"
        : `对话 ${hit.conversationId.replace(/^conversation-/, "").slice(0, 12)}`))].join("、");
      return `<li><b>${esc(search.query)}</b> · ${search.scope === "conversation" ? "本对话" : "全部对话"} → ${num(search.hitCount)} 条${found ? ` · ${esc(found)}` : ""}</li>`;
    }).join("");
    return `<details class="au-assembly"><summary>任务组装 · ${num(runs.length)} 个 Run${searches ? ` · 检索 ${num((turn.historySearches ?? []).length)} 次` : ""}${material}</summary>
      <dl class="au-assembly-grid">
        <dt>对话</dt><dd>${esc(conversation)}</dd>
        <dt>路由</dt><dd>${esc(routing)}</dd>
        <dt>历史窗口</dt><dd>${esc(history + compactions)}</dd>
        <dt>模型</dt><dd>${esc(model)}</dd>
        ${routeLine}
        <dt>提示词材料</dt><dd>${esc(materials)}</dd>
        ${warnings}
        <dt>工具表</dt>${tools}
        ${contextBlock}
      </dl>
      <p class="au-note">派发的任务</p>${runRows}
      ${compactionRows ? `<p class="au-note">上下文压缩</p>${compactionRows}` : ""}
      ${searches ? `<p class="au-note">历史检索</p><ul class="au-assembly-searches">${searches}</ul>` : ""}
    </details>`;
  }
  /**
   * A reply is model output, so it is Markdown. The conversation already owns an
   * escaping renderer for headings, lists, tables, code and inline marks; using
   * the same one keeps both surfaces identical and a second escaping path out of
   * the app. A missing renderer falls back to the recorded text.
   * 回复是模型输出，因此是 Markdown。对话已经有一个先转义的渲染器，负责标题、列表、表格、
   * 代码与行内标记；复用同一个渲染器让两个界面一致，也不引入第二条转义路径。渲染器缺失时
   * 退回记录文本。
   */
  const markdownReply = (text) => {
    const rendered = typeof window.cloneMarkdownForPreview === "function"
      ? window.cloneMarkdownForPreview(String(text ?? ""))
      : null;
    return rendered === null
      ? `<pre class="au-pre">${esc(text)}</pre>`
      : `<div class="au-reply log-reply">${rendered}</div>`;
  };
  const turnTone = (status) => (status === "completed" ? "ok" : status === "failed" ? "bad" : status === "interrupted" ? "warn" : "info");
  const turnLabel = (status) => (status === "completed" ? "完成" : status === "failed" ? "失败" : status === "interrupted" ? "中断" : "进行中");
  const toolStats = (calls) => ({
    kinds: new Set(calls.map((call) => call.name)).size,
    failed: calls.filter((call) => call.isError).length,
    duration: calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0),
  });

  /**
   * The tools a turn used, as one line with one jump. The card used to print
   * every call and its labeled input, which turned each card into a wall and
   * made the turn list unscannable; the detail now lives on its own page.
   * 本回合用了哪些工具，压缩成一行加一个跳转。卡片过去打印每次调用与带标签输入，把每张卡片
   * 变成一面墙，回合列表无法扫读；细节现在放在单独一页。
   */
  function turnToolsLine(turn) {
    const calls = turn.toolCalls ?? [];
    if (!calls.length) return `<p class="au-turn-tools-empty">本轮没有调用工具。</p>`;
    const stats = toolStats(calls);
    return `<div class="au-turn-tools-line"><span>工具调用 <b>${num(calls.length)}</b> 次 · ${num(stats.kinds)} 种${stats.failed ? ` · ${num(stats.failed)} 次失败` : ""}${stats.duration ? ` · ${ms(stats.duration)}` : ""}</span><button type="button" class="au-btn au-btn-link" data-au-turn-tools="${esc(turn.turnId)}" data-au-turn-tools-conversation="${esc(turn.conversationId)}" aria-label="查看工具调用：${num(calls.length)} 次 · ${num(stats.kinds)} 种工具">查看工具调用 ›</button></div>`;
  }

  /**
   * The tool page for one turn: first which tools (grouped, with counts,
   * failures and summed duration), then the calls in order with each input
   * behind its own toggle. The jump target is the turn, so the page is a stable
   * address rather than an expansion buried in the list.
   * 单个回合的工具页：先看用了哪些工具（按名分组，带次数、失败与合计耗时），再看按顺序的
   * 调用，每次输入各自留在开关之后。跳转目标是回合，页面因此是稳定地址，而不是埋在列表里的
   * 展开块。
   */
  function turnToolsView(turn) {
    const calls = turn.toolCalls ?? [];
    const back = `<div class="au-toolbar"><button type="button" class="au-btn" data-au-tools-back>‹ 返回回合</button><span class="au-count-note">${esc(turn.conversationId)}</span></div>`;
    if (!calls.length) return `${back}<p class="au-empty">这个回合没有调用工具。</p>`;
    const stats = toolStats(calls);
    const groups = new Map();
    for (const call of calls) {
      const group = groups.get(call.name) ?? { name: call.name, calls: 0, failed: 0, duration: 0 };
      group.calls += 1;
      if (call.isError) group.failed += 1;
      group.duration += call.durationMs ?? 0;
      groups.set(call.name, group);
    }
    const groupRows = [...groups.values()]
      .sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name))
      .map((group) => `<li><code>${esc(group.name)}</code><span>${num(group.calls)} 次${group.failed ? ` · ${num(group.failed)} 次失败` : ""}</span>${group.duration ? `<em>${ms(group.duration)}</em>` : ""}</li>`)
      .join("");
    const rows = calls.map((call, index) => `<li><details class="au-tool-call"><summary><span class="au-tool-index">${index + 1}</span><code>${esc(call.name)}</code>${call.isError ? badge("错误", "bad") : ""}${call.durationMs !== undefined ? `<em>${ms(call.durationMs)}</em>` : ""}</summary><div class="au-tool-input">${toolInput(call.name, call.inputSummary) || `<span class="au-empty">没有记录输入。</span>`}</div></details></li>`).join("");
    const preview = String(turn.input ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    return `${back}<section class="au-card au-tools-page">
      <div class="au-turn-head"><span class="au-turn-who">clone-ai</span>${badge(turnLabel(turn.status), turnTone(turn.status))}<small>${esc(turn.source)} · ${stamp(turn.startedAt)}${turn.durationMs !== undefined ? ` · ${ms(turn.durationMs)}` : ""}</small></div>
      <div class="au-tools-title"><h4>工具调用 · ${num(calls.length)} 次</h4>${preview ? `<p>${esc(preview)}</p>` : ""}</div>
      <div class="au-chips"><span>${num(stats.kinds)} 种工具</span>${stats.failed ? `<span>${num(stats.failed)} 次失败</span>` : `<span>没有失败</span>`}${stats.duration ? `<span>合计 ${ms(stats.duration)}</span>` : ""}</div>
      <p class="au-note">按工具</p><ul class="au-tool-groups">${groupRows}</ul>
      <p class="au-note">按时间 · 展开一次调用可看输入</p><ol class="au-turn-tools au-tool-log">${rows}</ol>
    </section>`;
  }
  function turnsView() {
    const turns = state.turns ?? [];
    const filter = state.turnFilter;
    // A jump lands on the tool page of the turn it names. If a refresh no longer
    // returns that turn, fall back to the list instead of painting a stale page.
    // 跳转落在它点名的回合的工具页。刷新后若该回合已不在，退回列表，而不是画一个过期页面。
    if (state.toolTurn) {
      const focused = turns.find((turn) => turn.turnId === state.toolTurn.turnId && turn.conversationId === state.toolTurn.conversationId);
      if (focused) return turnToolsView(focused);
      state.toolTurn = null;
    }
    const toolbar = `<div class="au-toolbar"><input type="search" data-au-turn-query placeholder="搜索输入、回复、工具、模型、对话、Run、组装" value="${esc(state.turnQuery)}" aria-label="搜索云舟回合" /><span class="au-count-note">显示 ${num(turns.length)} / 共 ${num(state.turnTotal)} 条</span>${filter ? `<button type="button" class="au-btn" data-au-turn-clear>显示全部回合</button>` : ""}</div>`;
    if (state.turnError) {
      return `${toolbar}<div class="au-callout au-callout-bad"><b>读取回合失败</b><pre>${esc(state.turnError)}</pre></div>`;
    }
    if (!turns.length && state.turnLoading) {
      return `${toolbar}<p class="au-empty">正在读取回合…</p>`;
    }
    if (!turns.length) {
      return `${toolbar}<p class="au-empty">${state.turnQuery.trim() || filter ? "没有符合条件的回合记录。" : "还没有云舟回合记录。CLI、桌面或 WhatsApp 的每一次对话都会出现在这里。"}</p>`;
    }
    return `${toolbar}<div class="au-turns">${turns.map((turn) => {
      const tone = turnTone(turn.status);
      const label = turnLabel(turn.status);
      const usage = turn.usage ? `<span>${num(turn.usage.totalTokens ?? 0)} tokens</span>${turn.usage.costUsd !== undefined ? `<span>${usd(turn.usage.costUsd)}</span>` : ""}` : "";
      // The owner's request and the twin's answer read as one exchange: the
      // request is a right-aligned bubble, the answer is the left column, and
      // the assembly and tool evidence sit below them. The input used to be
      // repeated in the head and again as the first of two identical grey
      // blocks; with no .au-turn* styles left after a merge, "mixed together"
      // was the honest description.
      // 所有者的请求与分身的回答读成一次交流：请求是靠右的气泡，回答是左侧一栏，任务组装与
      // 工具证据排在它们下面。过去输入在标题里重复一次、又作为两个相同灰块中的第一个出现；
      // 合并时丢失 .au-turn* 样式后，"混在一起"是诚实的描述。
      return `<section class="au-card au-turn" data-au-turn-id="${esc(turn.turnId)}" data-au-turn-conversation="${esc(turn.conversationId)}">
        <div class="au-turn-head"><span class="au-turn-who">clone-ai</span>${badge(label, tone)}
          <small>${esc(turn.source)} · ${esc(turn.modelId ?? "默认模型")}${turn.effort ? ` · ${esc(turn.effort)}` : ""} · ${stamp(turn.startedAt)}${turn.durationMs !== undefined ? ` · ${ms(turn.durationMs)}` : ""}</small></div>
        <div class="au-turn-exchange">
          <div class="au-turn-query" aria-label="你的请求"><span class="au-turn-role">你</span><pre>${esc(turn.input)}</pre></div>
          <div class="au-turn-answer" aria-label="clone-ai 的回复"><span class="au-turn-role">clone-ai</span>${turn.reply && turn.reply.trim().length > 0 ? markdownReply(turn.reply) : `<p class="au-empty">本轮没有返回文字。</p>`}${turn.error ? `<div class="au-callout au-callout-bad"><b>错误</b><pre>${esc(turn.error)}</pre></div>` : ""}</div>
        </div>
        ${assemblyBlock(turn)}
        ${turnToolsLine(turn)}
        <div class="au-chips">${usage}${turn.promptMaterialHash ? `<span>prompt ${esc(turn.promptMaterialHash.slice(0, 8))}</span>` : ""}${turn.spawnedRunIds?.length ? `<span>${turn.spawnedRunIds.length} 个 Run</span>` : ""}</div>
      </section>`;
    }).join("")}</div>`;
  }

  function invocationsView() {
    const list = state.invocations;
    const selected = list.find((record) => record.id === state.invocationSelected);
    const detail = state.invocationDetail;
    const deletable = list.filter((record) => !record.deleted);
    const promptTitle = (record) => String(record.prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || "（无请求内容）";
    const callerLine = (record) => [record.caller?.kind ?? "unknown", record.surface, record.modelId]
      .filter((value) => typeof value === "string" && value.trim().length > 0)
      .map((value) => esc(value))
      .join(" · ");
    const rows = list.map((record) => `<div class="au-row">
      <button type="button" class="au-row-pick${record.id === state.invocationSelected ? " is-selected" : ""}${record.deleted ? " is-deleted" : ""}" data-au-invocation="${esc(record.id)}" aria-pressed="${record.id === state.invocationSelected ? "true" : "false"}">
      <span class="au-row-main"><b class="au-row-title">${esc(promptTitle(record))}</b>
      <small class="au-why">${callerLine(record)}</small></span>
      <span class="au-row-meta">${badge(record.status === "completed" ? "已完成" : record.status === "failed" ? "失败" : "运行中", record.status === "completed" ? "ok" : record.status === "failed" ? "bad" : "info")}${record.deleted ? badge("已删除", "mute") : ""}<small>${stamp(record.startedAt)} · ${ms(record.durationMs)}</small></span>
      </button>
      ${record.deleted
        ? `<button type="button" class="au-row-action" data-au-inv-restore="${esc(record.id)}" title="恢复这条记录" aria-label="恢复这条记录">恢复</button>`
        : `<button type="button" class="au-row-action au-row-action-bad" data-au-inv-delete="${esc(record.id)}" title="删除这条记录" aria-label="删除这条记录">删除</button>`}
    </div>`).join("");
    const toolbar = `<div class="au-toolbar">
        <input type="search" data-au-inv-query placeholder="搜索请求、回复、错误、调用者、模型、Run ID" value="${esc(state.invocationQuery)}" aria-label="搜索 Agent 调用" />
        <label class="au-check"><input type="checkbox" data-au-inv-deleted ${state.invocationShowDeleted ? "checked" : ""}/> 含已删除</label>
        <span class="au-count-note">显示 ${num(list.length)} / 共 ${num(state.invocationTotal)} 条${state.invocationHidden ? ` · 另有 ${num(state.invocationHidden)} 条已隐藏` : ""}</span>
        <button type="button" class="au-btn" data-au-inv-delete-shown ${deletable.length ? "" : "disabled"}>删除这 ${num(deletable.length)} 条</button>
      </div>`;
    const body = selected === undefined
      ? `<aside class="au-detail is-empty"><p class="au-empty">选择左侧一次 Agent 调用，查看调用者、请求、回复、错误、模型和 Run。</p></aside>`
      : `<aside class="au-detail">
          <div class="au-detail-head"><div><small>${esc(selected.caller?.kind ?? "unknown")} · ${esc(selected.surface)}</small><h4>${esc(selected.prompt.slice(0, 120) || "Agent 调用")}</h4></div>${badge(selected.status === "completed" ? "完成" : selected.status === "failed" ? "失败" : "运行中", selected.status === "completed" ? "ok" : selected.status === "failed" ? "bad" : "info")}${selected.deleted ? badge("已删除", "mute") : ""}</div>
          <div class="au-chips"><span>${stamp(selected.startedAt)}</span><span>${ms(selected.durationMs)}</span><span>${esc(selected.workspacePath)}</span>${selected.modelId ? `<span>${esc(selected.modelId)}${selected.effort ? ` · ${esc(selected.effort)}` : ""}</span>` : ""}</div>
          <h5>请求</h5><pre class="au-pre">${esc(selected.prompt)}</pre>
          ${detail === null ? `<p class="au-empty">正在读取调用详情…</p>` : detail === undefined ? `<p class="au-empty">无法读取调用详情。</p>` : `
            ${detail.reply ? `<h5>回复</h5>${markdownReply(detail.reply)}` : ""}
            ${detail.error ? `<div class="au-callout au-callout-bad"><b>错误</b><pre>${esc(detail.error)}</pre></div>` : ""}
            ${detail.newRuns?.length ? `<h5>产生的 Run</h5><div class="au-chips">${detail.newRuns.map((run) => `<button type="button" class="au-btn" data-au-jump="${esc(run.id)}">${esc(run.id.slice(0, 8))} · ${esc(run.status)}</button>`).join("")}</div>` : ""}
            <h5>运行位置</h5><p class="au-note"><code>${esc(detail.dataDirectory)}</code>${detail.sessionFile ? `<br/><code>${esc(detail.sessionFile)}</code>` : ""}</p>`}
          <div class="au-actions">${selected.deleted
            ? `<button type="button" class="au-btn" data-au-inv-restore="${esc(selected.id)}">恢复记录</button>`
            : `<button type="button" class="au-btn au-btn-bad" data-au-inv-delete="${esc(selected.id)}">删除记录</button>`}</div>
        </aside>`;
    return `<p class="au-note">这是所有 Agent 调用 Clone AI 的共享账本。即使调用方使用临时数据目录，记录也会写到这里；它记录可见请求与回复，不记录模型私有推理。删除只是把记录从这个列表隐藏并标为「已删除」，账本原文保留，可随时恢复。</p>
      ${toolbar}<div class="au-split"><div class="au-list" role="list">${rows || `<p class="au-empty">${state.invocationQuery.trim()
        ? "没有符合条件的调用记录。"
        : state.invocationHidden
          ? `已隐藏全部 ${num(state.invocationHidden)} 条记录。勾选「含已删除」可查看并恢复。`
          : "还没有 Agent 调用记录。下一次 CLI、桌面或 WhatsApp 调用会出现在这里。"}</p>`}</div>${body}</div>`;
  }

  function render() {
    const host = root();
    if (!host) return;
    const keep = host.querySelector(".au-list")?.scrollTop ?? 0;
    const keepDetail = host.querySelector(".au-detail")?.scrollTop ?? 0;
    // Rebuilding the root destroys the focused control; remember what the owner
    // was typing in so an asynchronous re-render does not drop their keystrokes.
    // 重建根节点会销毁焦点控件；记住所有者正在输入什么，异步重渲染才不会吞掉按键。
    const active = document.activeElement;
    const activeField = active instanceof HTMLInputElement && host.contains(active)
      ? { selector: active.matches("[data-au-inv-query]") ? "[data-au-inv-query]" : active.matches("[data-au-turn-query]") ? "[data-au-turn-query]" : null, start: active.selectionStart, end: active.selectionEnd }
      : null;
    const tabs = [["overview", "总览"], ["turns", "云舟回合"], ["runs", "运行记录"], ["invocations", "Agent 调用"], ["cases", "坏案例"], ["eval", "评估"]]
      .map(([v, l]) => `<button type="button" class="au-tab${state.view === v ? " is-on" : ""}" data-au-view="${v}">${l}</button>`).join("");
    let body = "";
    // A turn landing must not wait for the whole audit overview, and must not
    // disappear when the overview request fails: the turn projection succeeds
    // independently of the run/gateway data. The turns view owns its own error.
    // 回合落点不应等待整个审计总览，也不应在总览请求失败时消失：回合投影独立于
    // Run/网关数据成功。回合视图自己显示自己的错误。
    if (state.view === "turns" && ((state.turns ?? []).length > 0 || state.turnFilter !== null || state.turnQuery.trim() !== "" || state.turnError !== null)) body = turnsView();
    else if (state.error) body = `<div class="au-callout au-callout-bad"><b>读取审计失败</b><pre>${esc(state.error)}</pre></div>`;
    else if (!state.data) body = `<p class="au-empty">${state.loading ? "正在读取…" : "尚未加载。"}</p>`;
    else if (state.view === "overview") body = overview();
    else if (!state.data.records.length && !(state.turns ?? []).length && !(state.invocations ?? []).length) body = `<p class="au-empty">还没有任何记录。发起一个任务或对话后，这里会出现它的完整轨迹。</p>`;
    else body = state.view === "turns" ? turnsView() : state.view === "runs" ? runs() : state.view === "invocations" ? invocationsView() : state.view === "cases" ? casesView() : evaluation();
    host.innerHTML = `<div class="au-head"><div><h3>审计与评估</h3><p>每个 Run 的轨迹都从 Journal 投影而来：为什么成功或失败、哪个工具、花了多久和多少钱，一目了然。</p></div>
        <div class="au-actions"><button type="button" class="au-btn" data-au-refresh>${state.loading ? "刷新中…" : "刷新"}</button><button type="button" class="au-btn" data-au-export>导出 JSONL</button></div></div>
      <div class="au-tabs" role="tablist">${tabs}</div>${body}`;
    const list = host.querySelector(".au-list"); if (list) list.scrollTop = keep;
    const side = host.querySelector(".au-detail"); if (side) side.scrollTop = keepDetail;
    if (activeField?.selector) {
      const next = host.querySelector(activeField.selector);
      if (next instanceof HTMLInputElement) {
        next.focus();
        next.setSelectionRange(activeField.start ?? next.value.length, activeField.end ?? next.value.length);
      }
    }
  }

  async function exportJsonl() {
    try {
      const response = await fetch("/api/audit/export", { headers: authHeaders() });
      if (!response.ok) throw new Error(`导出失败（${response.status}）`);
      const url = URL.createObjectURL(await response.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: `clone-ai-audit-${new Date().toISOString().slice(0, 10)}.jsonl` });
      document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    } catch (error) { announce(error.message, true); }
  }
  // Reuse whatever auth the main client attaches by asking it for a throwaway request's headers.
  // 复用主客户端附带的认证：不重新实现 token 逻辑。
  function authHeaders() { return typeof apiHeaders === "function" ? apiHeaders() : (window.CLONE_AI_TOKEN ? { authorization: `Bearer ${window.CLONE_AI_TOKEN}` } : {}); }

  async function label(runId, verdict, note) {
    try {
      await api(`/api/audit/${encodeURIComponent(runId)}/label`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ verdict, note }) });
      announce(verdict === "pass" ? "已记为合格。" : "已记为不合格。");
      await load();
    } catch (error) { announce(error.message, true); }
  }

  document.addEventListener("click", async (event) => {
    const t = event.target;
    if (!(t instanceof Element) || !root()?.contains(t)) return;
    const pick = (selector) => t.closest(selector);
    let el;
    if ((el = pick("[data-au-view]"))) {
      const view = el.dataset.auView;
      // Choosing the tab is a request for the turn list, not for the one turn a
      // 依据 link landed on.
      // 点标签是要求看回合列表，而不是"依据"链接落到的单个回合。
      const clearedFilter = view === "turns" && state.turnFilter !== null;
      state.view = view;
      state.toolTurn = null;
      if (view === "turns") state.turnFilter = null;
      render();
      if (clearedFilter) await refreshTurns();
      return;
    }
    if ((el = pick("[data-au-turn-tools]"))) {
      // Remember where the list was before the page replaces it: with 37 turns
      // open, returning to the top would lose the card the owner was reading.
      // 在页面替换列表之前记住列表的位置：在 37 个回合都展开时，回到顶部会丢掉所有者
      // 正在读的那张卡。
      state.toolTurnScroll = root()?.closest(".settings-content")?.scrollTop ?? 0;
      state.toolTurn = { turnId: el.dataset.auTurnTools, conversationId: el.dataset.auTurnToolsConversation ?? "" };
      render();
      // The page replaces the list, so the toolbar's back control is the
      // keyboard landing; without this the jump would drop focus to the body.
      // 页面替换了列表，工具栏的返回控件是键盘落点；否则跳转会丢失焦点到 body。
      root()?.querySelector("[data-au-tools-back]")?.focus();
      return;
    }
    if (pick("[data-au-tools-back]")) {
      state.toolTurn = null;
      render();
      const scroller = root()?.closest(".settings-content");
      if (scroller) scroller.scrollTop = state.toolTurnScroll;
      return;
    }
    if (pick("[data-au-turn-clear]")) { state.toolTurn = null; state.turnFilter = null; state.turnQuery = ""; render(); await refreshTurns(); return; }
    // A Markdown reply brings the conversation's table and code controls with
    // it; the shared handlers live in app.js and are scoped to the conversation,
    // so the audit forwards them here instead of leaving a dead button.
    // Markdown 回复会带来看表格与代码控件；共享处理器在 app.js 且只作用于对话，审计在这里
    // 转发它们，而不是留下失效按钮。
    if ((el = pick("[data-copy-code]"))) {
      if (typeof window.copyMarkdownCode === "function") { await window.copyMarkdownCode?.(el); return; }
      const code = el.parentElement?.querySelector("code, .md-diff__body");
      try { await navigator.clipboard.writeText(code?.textContent ?? ""); announce("已复制。"); } catch { announce("复制失败，请重试。", true); }
      return;
    }
    if ((el = pick("[data-export-table]"))) {
      if (typeof exportMarkdownTable === "function") exportMarkdownTable(el.dataset.exportCsv ?? "");
      return;
    }
    if ((el = pick("[data-au-invocation]"))) {
      state.invocationSelected = el.dataset.auInvocation;
      state.invocationDetail = null;
      render();
      await syncSelectedInvocation();
      return;
    }
    if ((el = pick("[data-au-status]"))) { state.status = el.dataset.auStatus; render(); return; }
    if (pick("[data-au-refresh]")) { await load(); return; }
    if (pick("[data-au-export]")) { await exportJsonl(); return; }
    if (pick("[data-au-cases-refresh]")) {
      try { state.cases = await api("/api/reporting/bad-cases"); } catch (error) { announce(error.message, true); }
      render();
      return;
    }
    if ((el = pick("[data-au-improve]"))) {
      el.disabled = true;
      try {
        await api(`/api/improvement/suggestions/${encodeURIComponent(el.dataset.auId)}/${el.dataset.auImprove}`, { method: "POST" });
        announce(el.dataset.auImprove === "approve" ? "建议已批准并写入记忆库。" : "建议已驳回。");
        await load();
      } catch (error) { el.disabled = false; announce(error.message, true); }
      return;
    }
    if ((el = pick("[data-au-cancel]"))) {
      if (!(await confirmDialog("取消这个 Run？正在执行的步骤会停止，已产生的证据会保留。", "取消运行"))) return;
      try {
        await api(`/api/runs/${encodeURIComponent(el.dataset.auCancel)}/cancel`, { method: "POST" });
        announce("运行已取消。");
        await load();
      } catch (error) { announce(error.message, true); }
      return;
    }
    if ((el = pick("[data-au-copy]"))) { try { await navigator.clipboard.writeText(el.dataset.auCopy); announce("摘要已复制。"); } catch { announce("无法访问剪贴板。", true); } return; }
    if (pick("[data-au-raw]")) { state.raw = !state.raw; render(); return; }
    if ((el = pick("[data-au-quick]"))) { await label(el.dataset.auRun, el.dataset.auQuick, ""); return; }
    if ((el = pick("[data-au-label]"))) { await label(el.dataset.auRun, el.dataset.auLabel, root().querySelector("[data-au-note]")?.value ?? ""); return; }
    if ((el = pick("[data-au-jump]"))) { state.view = "runs"; state.status = "all"; state.selected = el.dataset.auJump; render(); return; }
    if (pick("[data-au-selfcheck-run]")) {
      state.selfcheckBusy = true; render();
      try {
        const result = await api("/api/audit/selfcheck", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullTests: state.selfcheckFull }) });
        state.selfcheck = [result.round, ...(state.selfcheck || [])].slice(0, 10);
        announce(result.round.verdict === "green" ? "自检通过。" : "自检发现红色探针，已导出轨迹。", result.round.verdict !== "green");
      } catch (error) { announce(error.message, true); }
      state.selfcheckBusy = false; render();
      return;
    }
    if (pick("[data-au-review-run]")) {
      state.reviewBusy = true; state.reviewError = null; render();
      try {
        state.review = (await api("/api/audit/review", { method: "POST" })).review;
      } catch (error) {
        state.reviewError = error.message;
      }
      state.reviewBusy = false; render();
      return;
    }
    if ((el = pick("[data-au-apply]")) || (el = pick("[data-au-revert]"))) {
      const actionId = el.dataset.auApply ?? el.dataset.auRevert;
      const path = el.dataset.auApply ? "/api/audit/apply" : "/api/audit/revert";
      try {
        const result = await api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actionId }) });
        state.review = result.review ?? state.review;
        announce(el.dataset.auApply ? "改动已应用，可在同一行撤销。" : "改动已撤销。");
      } catch (error) { announce(error.message, true); }
      render();
      return;
    }
    if ((el = pick("[data-au-trace]"))) {
      const runId = el.dataset.auTrace;
      state.traces.set(runId, null);
      render();
      try {
        const result = await api(`/api/runs/${encodeURIComponent(runId)}/trace`);
        state.traces.set(runId, result.items ?? []);
      } catch (error) {
        state.traces.set(runId, []);
        announce(`读取轨迹失败：${error.message}`, true);
      }
      render();
      return;
    }
    if ((el = pick("[data-au-open]"))) { closeSettings(); void selectSession(el.dataset.auOpen); return; }
    if ((el = pick("[data-au-delete]"))) {
      if (!(await confirmDialog("删除这个会话？它会从对话列表消失，但审计记录会保留并标为「已删除」，评估数据不会丢。之后可在这里恢复。", "删除"))) return;
      try { await api(`/api/sessions/${encodeURIComponent(el.dataset.auDelete)}`, { method: "DELETE" }); announce("会话已删除，审计记录保留。"); await load(); void refresh({ preserveScroll: false }); } catch (error) { announce(error.message, true); }
      return;
    }
    if ((el = pick("[data-au-restore]"))) {
      try { await api(`/api/sessions/${encodeURIComponent(el.dataset.auRestore)}/restore`, { method: "POST" }); announce("会话已恢复。"); await load(); void refresh({ preserveScroll: false }); } catch (error) { announce(error.message, true); }
      return;
    }
    if ((el = pick("[data-au-inv-delete]"))) {
      if (!(await confirmDialog("删除这条 Agent 调用记录？它会从审计列表隐藏并标为「已删除」；账本原文保留，勾选「含已删除」后可恢复。", "删除"))) return;
      await markInvocations([el.dataset.auInvDelete], true);
      return;
    }
    if ((el = pick("[data-au-inv-restore]"))) { await markInvocations([el.dataset.auInvRestore], false); return; }
    if (pick("[data-au-inv-delete-shown]")) {
      // Delete exactly the set painted in the list, in case a refresh is mid-flight.
      // 精确删除列表中画出来的那一组记录，以防刷新尚未完成。
      const ids = [...(root()?.querySelectorAll("[data-au-invocation]") ?? [])]
        .filter((row) => !row.classList.contains("is-deleted"))
        .map((row) => row.dataset.auInvocation);
      if (!ids.length) return;
      if (!(await confirmDialog(`删除当前列表里的 ${ids.length} 条 Agent 调用？它们会从审计列表隐藏并标为「已删除」；账本原文保留，勾选「含已删除」后可恢复。`, "删除"))) return;
      await markInvocations(ids, true);
      return;
    }
    if ((el = pick("[data-au-run]"))) { state.selected = el.dataset.auRun; state.raw = false; render(); }
  });
  document.addEventListener("input", (event) => {
    const t = event.target;
    if (t instanceof HTMLInputElement && t.matches("[data-au-query]")) { state.query = t.value; const pos = t.selectionStart; render(); const next = root().querySelector("[data-au-query]"); next?.focus(); next?.setSelectionRange(pos, pos); }
    if (t instanceof HTMLInputElement && t.matches("[data-au-turn-query]")) {
      // Typing replaces the exact one-turn filter; the owner is searching now.
      // 输入会取代单个回合的精确筛选：现在由所有者搜索。
      state.turnFilter = null;
      state.turnQuery = t.value;
      clearTimeout(turnTimer);
      turnTimer = setTimeout(() => { void refreshTurns(true); }, 250);
    }
    if (t instanceof HTMLInputElement && t.matches("[data-au-inv-query]")) {
      state.invocationQuery = t.value;
      clearTimeout(invocationTimer);
      invocationTimer = setTimeout(() => { void refreshInvocations("[data-au-inv-query]"); }, 250);
    }
  });
  document.addEventListener("change", (event) => {
    const t = event.target;
    if (t instanceof HTMLSelectElement && t.matches("[data-au-provider]")) { state.provider = t.value; render(); }
    if (t instanceof HTMLInputElement && t.matches("[data-au-deleted]")) { state.showDeleted = t.checked; render(); }
    if (t instanceof HTMLInputElement && t.matches("[data-au-inv-deleted]")) { state.invocationShowDeleted = t.checked; void refreshInvocations("[data-au-inv-deleted]"); }
    if (t instanceof HTMLInputElement && t.matches("[data-au-selfcheck-full]")) { state.selfcheckFull = t.checked; }
  });

  /**
   * Land on the one turn a 依据 line names. The locator is the turn id (plus
   * the conversation id), not the request text: the request can be long enough
   * for a 431 and is stored redacted, while the id is short and exact. Focus
   * moves to the turn search so a keyboard user lands inside the opened view.
   * 落在"依据"行所指的那一个回合。定位键是回合 id（加对话 id），而不是请求文本：
   * 请求可能长到触发 431，且存储时已脱敏；id 短且精确。焦点移到回合搜索框，键盘用户
   * 因此落在新打开的视图里。
   */
  async function showTurns(turnId, conversationId) {
    const id = String(turnId ?? "").trim();
    const conversation = String(conversationId ?? "").trim();
    state.view = "turns";
    state.toolTurn = null;
    state.turnQuery = "";
    state.turnError = null;
    state.turnLoading = true;
    state.turnFilter = id.length > 0
      ? { turnId: id, ...(conversation.length > 0 ? { conversationId: conversation } : {}) }
      : null;
    render();
    await refreshTurns(true);
  }

  // Load whenever the audit section opens. 每次打开审计分区时加载。
  const original = typeof selectSettingsSection === "function" ? selectSettingsSection : undefined;
  if (original) {
    selectSettingsSection = (section) => { original(section); if (section === "audit") void load(); };
  }
  window.CloneAudit = Object.freeze({ load, showTurns });
})();
