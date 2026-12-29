/**
 * The macOS shell registers a bounded global shortcut with Carbon so the
 * resident window can be summoned from any app without Accessibility
 * permission, and unregisters it cleanly when the app terminates.
 *
 * macOS 外壳用 Carbon 注册有边界的全局快捷键，让常驻窗口无需辅助功能权限即可从任意
 * 应用唤起，并在应用退出时干净地注销。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("the macOS shell registers Command+Shift+Space globally with Carbon and unregisters it", async () => {
  const [mainSwift, buildScript] = await Promise.all([
    readFile(join(process.cwd(), "apps", "desktop", "macos", "main.swift"), "utf8"),
    readFile(join(process.cwd(), "scripts", "build-macos-app.mjs"), "utf8"),
  ]);

  assert.match(mainSwift, /import Carbon\.HIToolbox/);
  assert.match(mainSwift, /private var globalHotKeyRef: EventHotKeyRef\?/);
  assert.match(mainSwift, /private var globalHotKeyHandlerRef: EventHandlerRef\?/);

  const launchStart = mainSwift.indexOf("func applicationDidFinishLaunching");
  const launchEnd = mainSwift.indexOf("private func activateExistingInstance", launchStart);
  assert.ok(launchStart >= 0 && launchEnd > launchStart, "applicationDidFinishLaunching must exist");
  assert.match(mainSwift.slice(launchStart, launchEnd), /installStatusItem\(\)[\s\S]*installGlobalHotKey\(\)/);

  const installStart = mainSwift.indexOf("private func installGlobalHotKey()");
  const installEnd = mainSwift.indexOf("private func uninstallGlobalHotKey()", installStart);
  assert.ok(installStart >= 0 && installEnd > installStart, "installGlobalHotKey must exist");
  const installBody = mainSwift.slice(installStart, installEnd);
  assert.match(installBody, /InstallEventHandler\(/);
  assert.match(installBody, /GetApplicationEventTarget\(\)/);
  assert.match(installBody, /kEventClassKeyboard/);
  assert.match(installBody, /kEventHotKeyPressed/);
  assert.match(installBody, /GetEventParameter\(/);
  assert.match(installBody, /kEventParamDirectObject/);
  assert.match(installBody, /typeEventHotKeyID/);
  assert.match(installBody, /RegisterEventHotKey\(/);
  assert.match(installBody, /kVK_Space/);
  assert.match(installBody, /cmdKey \| shiftKey/);
  assert.match(installBody, /EventHotKeyID\(signature:/);
  assert.match(installBody, /DispatchQueue\.main\.async/);
  assert.match(installBody, /desktop\.presentMainWindow\(\)/);
  // Registration is best-effort: a failed handler or a taken shortcut must
  // unwind instead of crashing or leaving a stale handler behind.
  // 注册是尽力而为：处理器失败或快捷键被占用时必须回滚，而不是崩溃或留下悬挂处理器。
  assert.match(installBody, /guard handlerStatus == noErr else/);
  assert.match(installBody, /guard registerStatus == noErr, let hotKeyRef else/);
  assert.match(installBody, /uninstallGlobalHotKey\(\)/);
  assert.doesNotMatch(installBody, /fatalError|preconditionFailure|try!/);
  // Carbon RegisterEventHotKey needs no Accessibility grant; do not replace it
  // with an event tap or a global monitor.
  // Carbon RegisterEventHotKey 不需要辅助功能授权；不要换成事件监听或全局监视器。
  assert.doesNotMatch(installBody, /AXIsProcessTrusted|CGEventTap|addGlobalMonitorForEvents/);

  const uninstallStart = mainSwift.indexOf("private func uninstallGlobalHotKey()");
  const uninstallEnd = mainSwift.indexOf("private func installSignalHandlers()", uninstallStart);
  assert.ok(uninstallStart >= 0 && uninstallEnd > uninstallStart, "uninstallGlobalHotKey must exist");
  const uninstallBody = mainSwift.slice(uninstallStart, uninstallEnd);
  assert.match(uninstallBody, /UnregisterEventHotKey\(globalHotKeyRef\)/);
  assert.match(uninstallBody, /RemoveEventHandler\(globalHotKeyHandlerRef\)/);
  assert.match(uninstallBody, /globalHotKeyRef = nil/);
  assert.match(uninstallBody, /globalHotKeyHandlerRef = nil/);

  const terminateStart = mainSwift.indexOf("func applicationWillTerminate");
  const terminateEnd = mainSwift.indexOf("@objc private func navigateFromMenu", terminateStart);
  assert.ok(terminateStart >= 0 && terminateEnd > terminateStart, "applicationWillTerminate must exist");
  assert.match(mainSwift.slice(terminateStart, terminateEnd), /uninstallGlobalHotKey\(\)/);

  const mainCompileStart = buildScript.indexOf('"main.swift"');
  const mainCompileEnd = buildScript.indexOf('"-o", executable', mainCompileStart);
  assert.ok(mainCompileStart >= 0 && mainCompileEnd > mainCompileStart, "main.swift compile command must exist");
  assert.match(buildScript.slice(mainCompileStart, mainCompileEnd), /"-framework", "Carbon"/);
});
