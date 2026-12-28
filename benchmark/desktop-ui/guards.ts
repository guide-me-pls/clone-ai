/**
 * Pure verdict logic for the desktop UI incident benchmark.
 *
 * The real-browser runner collects raw observations (request timestamps,
 * focus positions, DOM state) and these evaluators decide whether each guard
 * passed and which failure class applies. Keeping the judgment pure makes the
 * guards deterministic and lets the test suite feed historical defect
 * observations to prove the harness goes red.
 *
 * 桌面 UI 事故基准的纯判定逻辑。
 *
 * 真实浏览器 runner 收集原始观测（请求时间戳、焦点位置、DOM 状态），这些评估器决定
 * 每个 guard 是否通过以及失败类别。判定保持纯粹，既让 guard 确定可测，也让测试可以喂入
 * 历史缺陷观测，证明 harness 在 guard 被违反时会变红。
 */

export const CASE_IDS = Object.freeze({
  AUTONOMY_CONFIRM: "autonomy-inpage-confirm",
  WORKBENCH_MODAL: "workbench-modal-focus-trap",
  HIDDEN_POLLING: "autonomy-hidden-polling",
  NEGATIVE_CONTROL: "harness-negative-control",
} as const);

export type DesktopUiCaseId = (typeof CASE_IDS)[keyof typeof CASE_IDS];

export interface GuardCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface GuardResult {
  id: string;
  passed: boolean;
  failureClass: string | null;
  checks: GuardCheck[];
}

export interface RunSummary {
  total: number;
  passed: number;
  failed: number;
  allPassed: boolean;
  exitCode: number;
  failureClasses: Record<string, number>;
}

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function check(id: string, passed: boolean, detail: string): GuardCheck {
  return { id, passed: passed === true, detail };
}

function finalize(id: string, checks: GuardCheck[]): GuardResult {
  const failed = checks.find((entry) => !entry.passed);
  return {
    id,
    passed: failed === undefined,
    failureClass: failed === undefined ? null : failed.id,
    checks,
  };
}

function parsedEnabledBodies(bodies: unknown): Array<boolean | undefined> {
  return asArray(bodies).map((body) => {
    if (typeof body !== "string") return undefined;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      return typeof parsed.enabled === "boolean" ? parsed.enabled : undefined;
    } catch {
      return undefined;
    }
  });
}

/**
 * Case 1: the unattended toggle gates enable behind the in-page dialog, not
 * `window.confirm`, sends no PATCH before confirmation, and toggles off without
 * a confirmation prompt.
 */
export function evaluateAutonomyConfirm(observation: unknown): GuardResult {
  const obs = asRecord(observation);
  const patches = asRecord(obs.patchCounts);
  const bodies = parsedEnabledBodies(obs.patchBodies);
  const checks = [
    check(
      "autonomy-initial-disabled",
      obs.initialEnabled === false && obs.initialButtonPressed === "false",
      `initial enabled=${String(obs.initialEnabled)}, button aria-pressed=${String(obs.initialButtonPressed)}`,
    ),
    check(
      "autonomy-native-confirm-not-used",
      obs.nativeConfirmCalls === 0,
      `window.confirm calls=${String(obs.nativeConfirmCalls)}`,
    ),
    check(
      "autonomy-confirm-modal-opened",
      obs.confirmModalShownAfterFirstClick === true,
      `in-page confirm modal shown=${String(obs.confirmModalShownAfterFirstClick)}`,
    ),
    check(
      "autonomy-no-patch-before-confirm",
      patches.beforeConfirm === 0,
      `PATCH before confirmation=${String(patches.beforeConfirm)}`,
    ),
    check(
      "autonomy-cancel-keeps-disabled",
      patches.afterCancel === 0 && obs.enabledAfterCancel === false && obs.buttonPressedAfterCancel === "false",
      `after cancel: PATCH=${String(patches.afterCancel)}, enabled=${String(obs.enabledAfterCancel)}, aria-pressed=${String(obs.buttonPressedAfterCancel)}`,
    ),
    check(
      "autonomy-confirm-applies-one-patch",
      patches.afterConfirm === 1 && obs.enabledAfterConfirm === true && obs.buttonPressedAfterConfirm === "true",
      `after confirm: PATCH=${String(patches.afterConfirm)}, enabled=${String(obs.enabledAfterConfirm)}, aria-pressed=${String(obs.buttonPressedAfterConfirm)}`,
    ),
    check(
      "autonomy-patch-bodies-ordered",
      bodies.length === 2 && bodies[0] === true && bodies[1] === false,
      `PATCH bodies=${JSON.stringify(asArray(obs.patchBodies))}`,
    ),
    check(
      "autonomy-toggle-off-no-confirm",
      patches.afterToggleOff === 2
        && obs.enabledAfterToggleOff === false
        && obs.buttonPressedAfterToggleOff === "false"
        && obs.confirmModalShownAfterToggleOff === false,
      `toggle off: PATCH=${String(patches.afterToggleOff)}, enabled=${String(obs.enabledAfterToggleOff)}, aria-pressed=${String(obs.buttonPressedAfterToggleOff)}, confirmModalShown=${String(obs.confirmModalShownAfterToggleOff)}`,
    ),
  ];
  return finalize(CASE_IDS.AUTONOMY_CONFIRM, checks);
}

/**
 * Case 2: workbench page inerting only the workspace, keeping the sidebar
 * interactive, tablist keyboard sync, and Escape restoring focus to the opener.
 */
export function evaluateWorkbenchModal(observation: unknown): GuardResult {
  const obs = asRecord(observation);
  const checks = [
    check(
      "workbench-modal-opened",
      obs.modalOpened === true,
      `modal opened=${String(obs.modalOpened)}`,
    ),
    check(
      "workbench-sidebar-interactive",
      obs.workspaceInertWhileOpen === true
        && obs.sidebarInteractiveWhileOpen === true
        && obs.inertViolations === 0,
      `workspaceInertWhileOpen=${String(obs.workspaceInertWhileOpen)}, sidebarInteractiveWhileOpen=${String(obs.sidebarInteractiveWhileOpen)}, inert violations=${String(obs.inertViolations)}`,
    ),
    check(
      "workbench-focus-contained",
      obs.focusInsideAfterOpen === true && obs.focusEscapes === 0,
      `focusInsideAfterOpen=${String(obs.focusInsideAfterOpen)}, focus escapes=${String(obs.focusEscapes)}`,
    ),
    check(
      "workbench-focus-tab-cycles",
      obs.tabPresses === 24
        && obs.shiftTabPresses === 16
        && obs.tabFocusMoves >= 8
        && obs.shiftTabFocusMoves >= 4
        && obs.focusEscapes === 0,
      `Tab presses=${String(obs.tabPresses)}, moves=${String(obs.tabFocusMoves)}; Shift+Tab presses=${String(obs.shiftTabPresses)}, moves=${String(obs.shiftTabFocusMoves)}; focus escapes=${String(obs.focusEscapes)}`,
    ),
    check(
      "workbench-tab-keyboard-sync",
      obs.tabSyncChecks === 6 && obs.tabSyncFailures === 0,
      `keyboard tab checks=${String(obs.tabSyncChecks)}, failures=${String(obs.tabSyncFailures)}`,
    ),
    check(
      "workbench-escape-releases-inert",
      obs.escapeClosedModal === true
        && obs.workspaceInertAfterEscape === false
        && obs.focusRestoredAfterEscape === true
        && obs.focusAfterEscape === obs.openerId,
      `escapeClosedModal=${String(obs.escapeClosedModal)}, workspaceInertAfterEscape=${String(obs.workspaceInertAfterEscape)}, focusAfterEscape=${String(obs.focusAfterEscape)}, opener=${String(obs.openerId)}`,
    ),
  ];
  return finalize(CASE_IDS.WORKBENCH_MODAL, checks);
}

/**
 * Case 3: visible three-second /api/autonomy cadence, zero polls while hidden,
 * exactly one immediate refresh when visibility returns, then resumed polling.
 */
export function evaluateHiddenPolling(observation: unknown): GuardResult {
  const obs = asRecord(observation);
  const intervals = asArray(obs.cadenceIntervalsMs).map(Number);
  const cadenceOk = intervals.length >= 1
    && intervals.every((value) => Number.isFinite(value) && value >= 2400 && value <= 3800);
  const checks = [
    check(
      "hidden-poll-initial-visible",
      obs.initialVisibility === "visible",
      `initial visibilityState=${String(obs.initialVisibility)}`,
    ),
    check(
      "visible-cadence-3s",
      cadenceOk,
      `visible poll intervals (ms)=${JSON.stringify(intervals)}`,
    ),
    check(
      "hidden-window-observed",
      Number(obs.hiddenWindowMs) >= 6000,
      `hidden window (ms)=${String(obs.hiddenWindowMs)}`,
    ),
    check(
      "hidden-poll-no-requests",
      obs.hiddenAutonomyRequests === 0,
      `/api/autonomy GET requests while hidden=${String(obs.hiddenAutonomyRequests)}`,
    ),
    check(
      "visibility-return-immediate-refresh",
      obs.visibleReturnImmediateRequests === 1
        && typeof obs.visibleReturnImmediateDelayMs === "number"
        && obs.visibleReturnImmediateDelayMs >= 0
        && obs.visibleReturnImmediateDelayMs <= 1000,
      `immediate refresh count=${String(obs.visibleReturnImmediateRequests)}, delay=${String(obs.visibleReturnImmediateDelayMs)}ms`,
    ),
    check(
      "visible-after-return-resumes-polling",
      Number(obs.visibleReturnFollowupRequests) >= 1
        && typeof obs.visibleReturnFollowupDelayMs === "number"
        && obs.visibleReturnFollowupDelayMs > 1000
        && obs.visibleReturnFollowupDelayMs <= 4500,
      `follow-up polls=${String(obs.visibleReturnFollowupRequests)}, delay=${String(obs.visibleReturnFollowupDelayMs)}ms`,
    ),
  ];
  return finalize(CASE_IDS.HIDDEN_POLLING, checks);
}

/**
 * Case 4 negative control: historical defect observations for each incident.
 * The runner and the unit test feed these through the same evaluators and
 * require every guard to report failure.
 */
export function historicalDefectObservations(): {
  autonomyConfirm: Record<string, unknown>;
  workbenchModal: Record<string, unknown>;
  hiddenPolling: Record<string, unknown>;
} {
  return {
    autonomyConfirm: {
      initialEnabled: false,
      initialButtonPressed: "false",
      nativeConfirmCalls: 1,
      confirmModalShownAfterFirstClick: false,
      patchCounts: { beforeConfirm: 0, afterCancel: 0, afterConfirm: 0, afterToggleOff: 0 },
      patchBodies: [],
      enabledAfterCancel: false,
      buttonPressedAfterCancel: "false",
      enabledAfterConfirm: false,
      buttonPressedAfterConfirm: "false",
      enabledAfterToggleOff: false,
      buttonPressedAfterToggleOff: "false",
      confirmModalShownAfterToggleOff: false,
    },
    workbenchModal: {
      modalOpened: true,
      openerId: "workbench-open",
      workspaceInertWhileOpen: false,
      sidebarInteractiveWhileOpen: false,
      inertViolations: 16,
      focusInsideAfterOpen: true,
      focusEscapes: 3,
      tabPresses: 24,
      shiftTabPresses: 16,
      tabFocusMoves: 0,
      shiftTabFocusMoves: 0,
      tabSyncChecks: 6,
      tabSyncFailures: 4,
      escapeClosedModal: false,
      workspaceInertAfterEscape: true,
      focusRestoredAfterEscape: false,
      focusAfterEscape: "workbench-search",
    },
    hiddenPolling: {
      initialVisibility: "visible",
      cadenceIntervalsMs: [3000],
      hiddenWindowMs: 6400,
      hiddenAutonomyRequests: 2,
      visibleReturnImmediateRequests: 0,
      visibleReturnImmediateDelayMs: null,
      visibleReturnFollowupRequests: 1,
      visibleReturnFollowupDelayMs: 3000,
    },
  };
}

export function evaluateNegativeControl(observation: unknown): GuardResult {
  const obs = asRecord(observation);
  const checks = [
    check(
      "negative-control-confirm-guard-red",
      obs.confirmGuardRed === true,
      `autonomy confirm guard rejected defect=${String(obs.confirmGuardRed)}`,
    ),
    check(
      "negative-control-workbench-guard-red",
      obs.focusGuardRed === true,
      `workbench modal guard rejected defect=${String(obs.focusGuardRed)}`,
    ),
    check(
      "negative-control-hidden-poll-guard-red",
      obs.hiddenPollingGuardRed === true,
      `hidden polling guard rejected defect=${String(obs.hiddenPollingGuardRed)}`,
    ),
  ];
  return finalize(CASE_IDS.NEGATIVE_CONTROL, checks);
}

export function summarizeRun(cases: ReadonlyArray<{ passed: boolean; failureClass?: string | null }>): RunSummary {
  const failedCases = cases.filter((entry) => !entry.passed);
  const failureClasses: Record<string, number> = {};
  for (const entry of failedCases) {
    const key = typeof entry.failureClass === "string" && entry.failureClass.length > 0 ? entry.failureClass : "unknown";
    failureClasses[key] = (failureClasses[key] ?? 0) + 1;
  }
  return {
    total: cases.length,
    passed: cases.length - failedCases.length,
    failed: failedCases.length,
    allPassed: failedCases.length === 0,
    exitCode: failedCases.length === 0 ? 0 : 1,
    failureClasses,
  };
}
