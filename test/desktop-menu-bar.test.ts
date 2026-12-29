/**
 * The macOS menu bar status item keeps the resident app reachable after its
 * window closes and routes Quit through the normal application lifecycle.
 *
 * macOS 菜单栏状态项让常驻应用在窗口关闭后仍可访问，并让“退出”走正常的应用生命周期。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("the macOS status item shows the window and quits through the app lifecycle", async () => {
  const mainSwift = await readFile(join(process.cwd(), "apps", "desktop", "macos", "main.swift"), "utf8");

  assert.match(mainSwift, /private var statusItem: NSStatusItem\?/);

  const launchStart = mainSwift.indexOf("func applicationDidFinishLaunching");
  const launchEnd = mainSwift.indexOf("private func activateExistingInstance", launchStart);
  assert.ok(launchStart >= 0 && launchEnd > launchStart, "applicationDidFinishLaunching must exist");
  const launchBody = mainSwift.slice(launchStart, launchEnd);
  assert.match(launchBody, /installMenu\(\)[\s\S]*installStatusItem\(\)/);

  const statusStart = mainSwift.indexOf("private func installStatusItem()");
  const statusEnd = mainSwift.indexOf("private func installSignalHandlers()", statusStart);
  assert.ok(statusStart >= 0 && statusEnd > statusStart, "installStatusItem must exist");
  const statusBody = mainSwift.slice(statusStart, statusEnd);
  assert.match(statusBody, /NSStatusBar\.system\.statusItem\(withLength: NSStatusItem\.squareLength\)/);
  assert.match(statusBody, /NSMenuItem\(title: "显示窗口", action: #selector\(showWindowFromStatusItem\(_:\)\)/);
  assert.match(statusBody, /NSMenuItem\(title: "退出 Clone AI", action: #selector\(NSApplication\.terminate\(_:\)\)/);
  assert.match(statusBody, /quit\.target = NSApp/);
  assert.match(statusBody, /item\.menu = menu/);
  assert.match(statusBody, /statusItem = item/);
  // Quit must go through NSApp.terminate so applicationShouldTerminate can
  // detach a launchd-owned resident daemon instead of killing it directly.
  // 退出必须走 NSApp.terminate，让 applicationShouldTerminate 能断开 launchd 托管的
  // 常驻 daemon，而不是直接杀死它。
  assert.doesNotMatch(statusBody, /exit\(/);
  assert.doesNotMatch(statusBody, /Darwin\.kill/);

  const showStart = mainSwift.indexOf("private func presentMainWindow()");
  const showEnd = mainSwift.indexOf("@objc private func showWindowFromStatusItem", showStart);
  assert.ok(showStart >= 0 && showEnd > showStart, "presentMainWindow must exist");
  const showBody = mainSwift.slice(showStart, showEnd);
  assert.match(showBody, /mainWindow\.deminiaturize\(nil\)/);
  assert.match(showBody, /NSApp\.unhide\(nil\)/);
  assert.match(showBody, /mainWindow\.makeKeyAndOrderFront\(nil\)/);
  assert.match(showBody, /NSApp\.activate\(ignoringOtherApps: true\)/);

  const reopenStart = mainSwift.indexOf("func applicationShouldHandleReopen");
  const reopenEnd = mainSwift.indexOf("func applicationShouldTerminate", reopenStart);
  assert.ok(reopenStart >= 0 && reopenEnd > reopenStart, "applicationShouldHandleReopen must exist");
  assert.match(mainSwift.slice(reopenStart, reopenEnd), /presentMainWindow\(\)/);

  const existingStart = mainSwift.indexOf("@objc private func showExistingWindow");
  const existingEnd = mainSwift.indexOf("private func presentMainWindow", existingStart);
  assert.ok(existingStart >= 0 && existingEnd > existingStart, "showExistingWindow must exist");
  assert.match(mainSwift.slice(existingStart, existingEnd), /presentMainWindow\(\)/);
});
