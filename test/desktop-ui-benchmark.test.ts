/**
 * Contract and negative-control tests for benchmark/desktop-ui.
 *
 * The real-browser runner is standalone and needs Chrome/Chromium; these tests
 * stay fast and deterministic by exercising the same pure guard evaluators the
 * runner uses and by replaying the historical defect observations. Every guard
 * must pass the healthy observation and go red with the expected failure class
 * when the old incident is injected.
 *
 * 本测试是 benchmark/desktop-ui 的契约与负向对照测试。真实浏览器 runner 可以独立运行，
 * 需要 Chrome/Chromium；这些测试不启动浏览器，只驱动 runner 使用的同一组纯 guard 评估器，
 * 并重放历史缺陷观测，确保每个 guard 对健康观测通过、对旧事故注入按预期失败类别变红。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  CASE_IDS,
  evaluateAutonomyConfirm,
  evaluateHiddenPolling,
  evaluateNegativeControl,
  evaluateWorkbenchModal,
  historicalDefectObservations,
  summarizeRun,
} from "../benchmark/desktop-ui/guards.ts";
import { auditManifest } from "../src/eval/methodology.ts";

function passingAutonomyConfirm(): Record<string, any> {
  return {
    initialEnabled: false,
    initialButtonPressed: "false",
    nativeConfirmCalls: 0,
    confirmModalShownAfterFirstClick: true,
    confirmOpenCountAfterFirstClick: 1,
    patchCounts: {
      beforeConfirm: 0,
      beforeConfirmSecondAttempt: 0,
      afterCancel: 0,
      afterConfirm: 1,
      afterToggleOff: 2,
    },
    patchBodies: ['{"enabled":true}', '{"enabled":false}'],
    enabledAfterCancel: false,
    buttonPressedAfterCancel: "false",
    enabledAfterConfirm: true,
    buttonPressedAfterConfirm: "true",
    enabledAfterToggleOff: false,
    buttonPressedAfterToggleOff: "false",
    confirmModalShownAfterToggleOff: false,
    confirmOpenCountAfterToggleOff: 2,
  };
}

function passingWorkbenchModal(): Record<string, any> {
  return {
    modalOpened: true,
    openerId: "workbench-open",
    workspaceInertWhileOpen: true,
    sidebarInteractiveWhileOpen: true,
    inertViolations: 0,
    focusInsideAfterOpen: true,
    focusEscapes: 0,
    tabPresses: 24,
    shiftTabPresses: 16,
    tabFocusMoves: 24,
    shiftTabFocusMoves: 16,
    tabSyncChecks: 6,
    tabSyncFailures: 0,
    escapeClosedModal: true,
    workspaceInertAfterEscape: false,
    focusRestoredAfterEscape: true,
    focusAfterEscape: "workbench-open",
  };
}

function passingHiddenPolling(): Record<string, any> {
  return {
    initialVisibility: "visible",
    cadenceIntervalsMs: [3000],
    hiddenWindowMs: 6400,
    hiddenAutonomyRequests: 0,
    visibleReturnImmediateRequests: 1,
    visibleReturnImmediateDelayMs: 35,
    visibleReturnFollowupRequests: 1,
    visibleReturnFollowupDelayMs: 2600,
    totalAutonomyGetRequests: 4,
  };
}

test("the desktop-ui manifest declares full metadata and audits without warnings", async () => {
  const manifestPath = join(process.cwd(), "benchmark", "desktop-ui", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    name: string;
    version: string;
    split: string;
    fixed: string[];
    rotating: string[];
    cases: Array<Record<string, any>>;
  };
  assert.equal(manifest.name, "clone-desktop-ui-incidents");
  assert.match(manifest.version, /^2026-12-26\.desktop-ui\./);
  assert.equal(manifest.split, "development");
  assert.equal(manifest.fixed.length, 3);
  assert.equal(manifest.rotating.length, 1);
  assert.deepEqual(
    manifest.cases.map((entry) => entry.id),
    [CASE_IDS.AUTONOMY_CONFIRM, CASE_IDS.WORKBENCH_MODAL, CASE_IDS.HIDDEN_POLLING, CASE_IDS.NEGATIVE_CONTROL],
  );
  for (const entry of manifest.cases) {
    assert.equal(typeof entry.prompt, "string");
    assert.ok(entry.prompt.length > 40, `${entry.id} prompt is too short`);
    assert.ok(entry.input !== null && typeof entry.input === "object", `${entry.id} input must be an object`);
    assert.ok(entry.expected !== null && typeof entry.expected === "object", `${entry.id} expected must be an object`);
    assert.ok(["positive", "negative", "boundary"].includes(String(entry.bucket)), `${entry.id} bucket`);
    assert.match(String(entry.difficulty), /^L[1-5]$/);
    assert.ok(typeof entry.provenance === "string" && entry.provenance.length > 0, `${entry.id} provenance`);
  }

  const audit = auditManifest("benchmark/desktop-ui/manifest.json", manifest);
  const warningsOrErrors = audit.findings.filter((finding) => finding.severity === "error" || finding.severity === "warn");
  assert.deepEqual(
    warningsOrErrors,
    [],
    `eval audit findings: ${warningsOrErrors.map((finding) => `${finding.rule}: ${finding.message}`).join(" | ")}`,
  );
});

test("the autonomy confirm guard passes and goes red for the old WKWebView defect", () => {
  const baseline = passingAutonomyConfirm();
  const healthy = evaluateAutonomyConfirm(baseline);
  assert.equal(healthy.passed, true);
  assert.equal(healthy.failureClass, null);

  const nativeDefect = structuredClone(baseline);
  nativeDefect.nativeConfirmCalls = 1;
  nativeDefect.confirmModalShownAfterFirstClick = false;
  nativeDefect.patchCounts.afterConfirm = 0;
  nativeDefect.patchCounts.afterToggleOff = 0;
  nativeDefect.patchBodies = [];
  nativeDefect.enabledAfterConfirm = false;
  nativeDefect.buttonPressedAfterConfirm = "false";
  const nativeRed = evaluateAutonomyConfirm(nativeDefect);
  assert.equal(nativeRed.passed, false);
  assert.equal(nativeRed.failureClass, "autonomy-native-confirm-not-used");

  const patchBeforeConfirm = structuredClone(baseline);
  patchBeforeConfirm.patchCounts.beforeConfirm = 1;
  assert.equal(evaluateAutonomyConfirm(patchBeforeConfirm).failureClass, "autonomy-no-patch-before-confirm");

  const cancelMutated = structuredClone(baseline);
  cancelMutated.patchCounts.afterCancel = 1;
  cancelMutated.enabledAfterCancel = true;
  assert.equal(evaluateAutonomyConfirm(cancelMutated).failureClass, "autonomy-cancel-keeps-disabled");

  const toggleOffPrompted = structuredClone(baseline);
  toggleOffPrompted.confirmModalShownAfterToggleOff = true;
  assert.equal(evaluateAutonomyConfirm(toggleOffPrompted).failureClass, "autonomy-toggle-off-no-confirm");

  const wrongBodies = structuredClone(baseline);
  wrongBodies.patchBodies = ['{"enabled":false}', '{"enabled":true}'];
  assert.equal(evaluateAutonomyConfirm(wrongBodies).failureClass, "autonomy-patch-bodies-ordered");
});

test("the workbench page guard goes red on inert leaks, focus escape, tab desync and missing Escape", () => {
  const baseline = passingWorkbenchModal();
  const healthy = evaluateWorkbenchModal(baseline);
  assert.equal(healthy.passed, true);

  const inertDefect = structuredClone(baseline);
  inertDefect.workspaceInertWhileOpen = false;
  assert.equal(evaluateWorkbenchModal(inertDefect).failureClass, "workbench-sidebar-interactive");

  const focusDefect = structuredClone(baseline);
  focusDefect.focusEscapes = 1;
  assert.equal(evaluateWorkbenchModal(focusDefect).failureClass, "workbench-focus-contained");

  const tabDefect = structuredClone(baseline);
  tabDefect.tabSyncFailures = 1;
  assert.equal(evaluateWorkbenchModal(tabDefect).failureClass, "workbench-tab-keyboard-sync");

  const escapeDefect = structuredClone(baseline);
  escapeDefect.escapeClosedModal = false;
  escapeDefect.workspaceInertAfterEscape = true;
  escapeDefect.focusRestoredAfterEscape = false;
  escapeDefect.focusAfterEscape = "workbench-search";
  assert.equal(evaluateWorkbenchModal(escapeDefect).failureClass, "workbench-escape-releases-inert");
});

test("the hidden polling guard goes red on hidden leaks, missing refresh and cadence drift", () => {
  const baseline = passingHiddenPolling();
  const healthy = evaluateHiddenPolling(baseline);
  assert.equal(healthy.passed, true);

  const leakDefect = structuredClone(baseline);
  leakDefect.hiddenAutonomyRequests = 2;
  assert.equal(evaluateHiddenPolling(leakDefect).failureClass, "hidden-poll-no-requests");

  const missingImmediate = structuredClone(baseline);
  missingImmediate.visibleReturnImmediateRequests = 0;
  missingImmediate.visibleReturnImmediateDelayMs = null;
  assert.equal(evaluateHiddenPolling(missingImmediate).failureClass, "visibility-return-immediate-refresh");

  const duplicateImmediate = structuredClone(baseline);
  duplicateImmediate.visibleReturnImmediateRequests = 2;
  assert.equal(evaluateHiddenPolling(duplicateImmediate).failureClass, "visibility-return-immediate-refresh");

  const slowCadence = structuredClone(baseline);
  slowCadence.cadenceIntervalsMs = [1500];
  assert.equal(evaluateHiddenPolling(slowCadence).failureClass, "visible-cadence-3s");

  const missingFollowup = structuredClone(baseline);
  missingFollowup.visibleReturnFollowupRequests = 0;
  missingFollowup.visibleReturnFollowupDelayMs = null;
  assert.equal(evaluateHiddenPolling(missingFollowup).failureClass, "visible-after-return-resumes-polling");
});

test("the negative control rejects historical defects and runner exit codes follow guard results", () => {
  const defects = historicalDefectObservations();
  const confirm = evaluateAutonomyConfirm(defects.autonomyConfirm);
  const workbench = evaluateWorkbenchModal(defects.workbenchModal);
  const hidden = evaluateHiddenPolling(defects.hiddenPolling);
  assert.equal(confirm.passed, false, "the old window.confirm defect must be rejected");
  assert.equal(workbench.passed, false, "the old workbench focus defect must be rejected");
  assert.equal(hidden.passed, false, "the old hidden polling leak must be rejected");

  const control = evaluateNegativeControl({
    confirmGuardRed: !confirm.passed,
    focusGuardRed: !workbench.passed,
    hiddenPollingGuardRed: !hidden.passed,
  });
  assert.equal(control.passed, true);

  const brokenControl = evaluateNegativeControl({
    confirmGuardRed: true,
    focusGuardRed: false,
    hiddenPollingGuardRed: true,
  });
  assert.equal(brokenControl.passed, false);
  assert.equal(brokenControl.failureClass, "negative-control-workbench-guard-red");

  const passingCases = [
    evaluateAutonomyConfirm(passingAutonomyConfirm()),
    evaluateWorkbenchModal(passingWorkbenchModal()),
    evaluateHiddenPolling(passingHiddenPolling()),
    control,
  ];
  const green = summarizeRun(passingCases);
  assert.equal(green.allPassed, true);
  assert.equal(green.exitCode, 0);
  assert.equal(green.passed, 4);

  const red = summarizeRun([
    ...passingCases.slice(0, 3),
    { passed: false, failureClass: "workbench-escape-releases-inert" },
  ]);
  assert.equal(red.allPassed, false);
  assert.equal(red.exitCode, 1);
  assert.equal(red.failed, 1);
  assert.equal(red.failureClasses["workbench-escape-releases-inert"], 1);
});
