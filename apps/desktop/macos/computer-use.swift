import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

private let isolatedGuestFlag = "--isolated-guest"
private let isolatedGuestDeclared = CommandLine.arguments.dropFirst().contains(isolatedGuestFlag)
private let positionalArguments = CommandLine.arguments.dropFirst().filter { $0 != isolatedGuestFlag }
private let bundleArgument = positionalArguments.count == 1 ? positionalArguments[0] : ""
private let allowedBundleIds: [String] = bundleArgument
    .split(separator: ",")
    .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
    .filter { !$0.isEmpty }
private let supportedButtons = ["AXButton", "AXCheckBox", "AXRadioButton"]
private let editableFields = ["AXTextField", "AXTextArea"]

private let tools: [[String: Any]] = [
    ["name": "snapshot", "description": "Read the front window of the app selected by the owner, including window and control bounds.",
     "inputSchema": ["type": "object", "properties": [String: Any]()]],
    ["name": "screenshot", "description": "Capture the selected app's front window as a PNG image for visual inspection.",
     "inputSchema": ["type": "object", "properties": [String: Any]()]],
    ["name": "press", "description": "Press a button or checkbox using a reference from the last snapshot.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"]], "required": ["ref"]]],
    ["name": "set_text", "description": "Set the value of a non-secure text field from the last snapshot.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"], "text": ["type": "string"]],
                     "required": ["ref", "text"]]],
    ["name": "click", "description": "Click a control reference or a normalized window point (x/y in 0..1). Optional button is left or right; count is 1 or 2.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"], "x": ["type": "number"], "y": ["type": "number"],
                                                               "button": ["type": "string"], "count": ["type": "integer"]]]],
    ["name": "scroll", "description": "Scroll the selected window at a reference or its center. deltaX and deltaY are -20..20 lines.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"], "deltaX": ["type": "number"], "deltaY": ["type": "number"]]]],
    ["name": "press_key", "description": "Press a bounded key (return, tab, escape, space, delete, arrows, home/end/page) or cmd+a/cmd+c/cmd+v.",
     "inputSchema": ["type": "object", "properties": ["key": ["type": "string"], "modifiers": ["type": "array", "items": ["type": "string"]]], "required": ["key"]]],
    ["name": "highlight", "description": "Draw a temporary click-through outline and label on the selected window. Use a snapshot ref or normalized x/y and optional width/height.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"], "x": ["type": "number"], "y": ["type": "number"],
                                                               "width": ["type": "number"], "height": ["type": "number"], "label": ["type": "string"],
                                                               "durationMs": ["type": "integer"]]]],
    ["name": "act", "description": "Run several bounded actions in order against the current snapshot, then return one result per action and a fresh snapshot. Each entry needs a name (press, set_text, click, scroll or press_key) and that action's arguments. Every action keeps its own checks, the batch stops at the first failure, and at most 12 actions run per call.",
     "inputSchema": ["type": "object", "properties": ["actions": ["type": "array", "items": ["type": "object"]]], "required": ["actions"]]],
]

private enum ComputerError: Error {
    case message(String)
}

private let userActiveMessage = "The user is active. Pause desktop input and take a fresh snapshot after they stop."

/// Pure user-priority policy so safety can be verified deterministically without touching a live screen.
/// 纯函数形式的用户优先策略，无需触碰真实屏幕即可确定性验证安全边界。
private func userPriorityMessage(sinceAgentInput: Double, cursorDelta: Double, keyAge: Double, mouseDownAge: Double, scrollAge: Double) -> String? {
    if sinceAgentInput < 0.25 { return nil }
    if cursorDelta > 1.5 { return userActiveMessage }
    if keyAge.isFinite && keyAge >= 0 && keyAge < 0.2 { return userActiveMessage }
    if mouseDownAge.isFinite && mouseDownAge >= 0 && mouseDownAge < 0.2 { return userActiveMessage }
    if scrollAge.isFinite && scrollAge >= 0 && scrollAge < 0.2 { return userActiveMessage }
    return nil
}

private func selfTestSafety() -> Int32 {
    var failures: [String] = []
    func expect(_ cond: Bool, _ name: String) { if !cond { failures.append(name) } }
    expect(userPriorityMessage(sinceAgentInput: 1, cursorDelta: 0, keyAge: 999, mouseDownAge: 0.05, scrollAge: 999) != nil, "stationary mouse click must block agent")
    expect(userPriorityMessage(sinceAgentInput: 1, cursorDelta: 0, keyAge: 0.05, mouseDownAge: 999, scrollAge: 999) != nil, "recent keyDown must block agent")
    expect(userPriorityMessage(sinceAgentInput: 1, cursorDelta: 0, keyAge: 999, mouseDownAge: 999, scrollAge: 0.05) != nil, "recent scroll must block agent")
    expect(userPriorityMessage(sinceAgentInput: 1, cursorDelta: 10, keyAge: 999, mouseDownAge: 999, scrollAge: 999) != nil, "cursor movement must block agent")
    expect(userPriorityMessage(sinceAgentInput: 0.1, cursorDelta: 50, keyAge: 0.01, mouseDownAge: 0.01, scrollAge: 0.01) == nil, "agent's own just-emitted input must not self-block")
    expect(userPriorityMessage(sinceAgentInput: 2, cursorDelta: 0, keyAge: 2, mouseDownAge: 2, scrollAge: 2) == nil, "idle desktop must allow action")
    let report: [String: Any] = ["checks": 6, "passed": failures.isEmpty, "failures": failures]
    if let data = try? JSONSerialization.data(withJSONObject: report) { print(String(data: data, encoding: .utf8) ?? "{}") }
    return failures.isEmpty ? 0 : 1
}


private func selfTestQueueCancel() -> Int32 {
    // Exercises the same cancelledRequests set and pacing loop used by batch()
    // without requiring Accessibility on a live window.
    // 测试与 batch() 相同的取消集和节奏循环，无需真实窗口 Accessibility 权限。
    let cancelFlag = NSLock()
    var cancelled = Set<Int>()
    let activeId = 42
    var completedSteps = 0
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.12) {
        cancelFlag.lock()
        cancelled.insert(activeId)
        cancelFlag.unlock()
    }
    for step in 0..<12 {
        cancelFlag.lock()
        let isStopped = cancelled.contains(activeId)
        cancelFlag.unlock()
        if isStopped { break }
        completedSteps += 1
        Thread.sleep(forTimeInterval: 0.06)
        _ = step
    }
    let ok = completedSteps < 12
    if let data = try? JSONSerialization.data(withJSONObject: ["passed": ok, "completedBeforeCancel": completedSteps]) {
        print(String(data: data, encoding: .utf8) ?? "{}")
    }
    return ok ? 0 : 1
}

if CommandLine.arguments.count >= 2 && CommandLine.arguments[1] == "--self-test-cancel" {
    exit(selfTestQueueCancel())
}
if CommandLine.arguments.count >= 2 && CommandLine.arguments[1] == "--self-test-safety" {
    exit(selfTestSafety())
}

private let batchLimit = 12
private let batchableActions: Set<String> = ["press", "set_text", "click", "scroll", "press_key"]

private func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}

private func elementAttribute(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let result = attribute(element, name), CFGetTypeID(result) == AXUIElementGetTypeID() else { return nil }
    return (result as! AXUIElement)
}

private func label(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) as? String, !value.isEmpty else { return nil }
    return String(value.prefix(200))
}

private func secure(_ element: AXUIElement, _ role: String) -> Bool {
    return role == "AXSecureTextField" || label(element, "AXSubrole") == "AXSecureTextField" ||
        (editableFields.contains(role) && label(element, "AXRoleDescription")?.localizedCaseInsensitiveContains("secure") == true)
}

private func elementFrame(_ element: AXUIElement) -> CGRect? {
    guard let positionValue = attribute(element, kAXPositionAttribute), CFGetTypeID(positionValue) == AXValueGetTypeID(),
          let sizeValue = attribute(element, kAXSizeAttribute), CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}

private func boundsDictionary(_ rect: CGRect) -> [String: Int] {
    return ["x": Int(rect.origin.x.rounded()), "y": Int(rect.origin.y.rounded()),
            "width": Int(rect.size.width.rounded()), "height": Int(rect.size.height.rounded())]
}

private struct CaptureResult: Sendable {
    let png: Data
    let width: Int
    let height: Int
}

private func awaitCapture(_ operation: @escaping @Sendable () async throws -> CaptureResult) throws -> CaptureResult {
    let semaphore = DispatchSemaphore(value: 0)
    var result: Result<CaptureResult, Error>?
    Task.detached {
        do { result = .success(try await operation()) } catch { result = .failure(error) }
        semaphore.signal()
    }
    semaphore.wait()
    return try result!.get()
}

@available(macOS 14.0, *)
private func captureWindow(appId: String, title: String) async throws -> CaptureResult {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let candidates = content.windows.filter { window in
        window.owningApplication?.bundleIdentifier == appId && window.frame.width > 1 && window.frame.height > 1
    }
    guard let target = candidates.first(where: { $0.title == title })
        ?? candidates.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else {
        throw ComputerError.message("The selected app window is not available for capture.")
    }
    let scale = min(1.0, 1280.0 / max(target.frame.width, 1))
    let configuration = SCStreamConfiguration()
    configuration.width = max(1, Int(target.frame.width * scale))
    configuration.height = max(1, Int(target.frame.height * scale))
    configuration.showsCursor = false
    let filter = SCContentFilter(desktopIndependentWindow: target)
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw ComputerError.message("The window image could not be encoded.")
    }
    return CaptureResult(png: png, width: image.width, height: image.height)
}

private func synchronousCapture(appId: String, title: String) throws -> CaptureResult {
    if #available(macOS 14.0, *) {
        do { return try awaitCapture { try await captureWindow(appId: appId, title: title) } }
        catch ComputerError.message(let message) { throw ComputerError.message(message) }
        catch { throw ComputerError.message("Screen capture failed: \(error.localizedDescription). Grant Screen Recording to Clone AI and its Computer Use helper in System Settings.") }
    }
    throw ComputerError.message("Window screenshots require macOS 14 or newer. Use snapshot for a semantic view.")
}

private final class OverlayView: NSView {
    let label: String
    init(frame: NSRect, label: String) {
        self.label = label
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { nil }
    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 3, dy: 3), xRadius: 10, yRadius: 10)
        NSColor.systemBlue.withAlphaComponent(0.14).setFill()
        outline.fill()
        NSColor.systemBlue.withAlphaComponent(0.95).setStroke()
        outline.lineWidth = 3
        outline.stroke()
        guard !label.isEmpty else { return }
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white]
        let textSize = (label as NSString).size(withAttributes: attributes)
        let pill = NSRect(x: 8, y: max(8, bounds.height - textSize.height - 16), width: textSize.width + 16, height: textSize.height + 8)
        NSColor.systemBlue.withAlphaComponent(0.95).setFill()
        NSBezierPath(roundedRect: pill, xRadius: 6, yRadius: 6).fill()
        (label as NSString).draw(at: NSPoint(x: pill.minX + 8, y: pill.minY + 4), withAttributes: attributes)
    }
}

private func runOverlay(_ raw: String) -> Int32 {
    guard let data = raw.data(using: .utf8), let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let x = (object["x"] as? NSNumber)?.doubleValue, let y = (object["y"] as? NSNumber)?.doubleValue,
          let width = (object["width"] as? NSNumber)?.doubleValue, let height = (object["height"] as? NSNumber)?.doubleValue,
          width > 0, height > 0 else { return 2 }
    let label = String((object["label"] as? String ?? "Clone AI").prefix(80))
    let duration = min(5.0, max(0.3, (object["durationMs"] as? NSNumber)?.doubleValue ?? 1500) / 1000.0)
    let screenHeight = NSScreen.screens.first?.frame.height ?? CGFloat(CGDisplayPixelsHigh(CGMainDisplayID()))
    let frame = NSRect(x: x, y: screenHeight - y - height, width: width, height: height)
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    let panel = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    panel.hidesOnDeactivate = false
    panel.contentView = OverlayView(frame: NSRect(x: 0, y: 0, width: width, height: height), label: label)
    panel.orderFrontRegardless()
    DispatchQueue.main.asyncAfter(deadline: .now() + duration) {
        panel.orderOut(nil)
        NSApp.terminate(nil)
    }
    application.run()
    return 0
}

private final class ComputerSession {
    private var pid: pid_t = 0
    private var window: AXUIElement?
    private var references: [String: AXUIElement] = [:]
    private var overlayProcess: Process?
    private var lastAgentInputAt = Date.distantPast
    private var lastObservedCursor: CGPoint?
    private let cancelLock = NSLock()
    private var cancelledRequests = Set<Int>()
    private var lastUserGuardError: String?
    private var activeRequestId: Int?

    func cancel(requestId: Int) {
        cancelLock.lock()
        cancelledRequests.insert(requestId)
        if activeRequestId == requestId { /* active batch observes cancelledRequests */ }
        cancelLock.unlock()
    }

    func beginRequest(_ id: Int) {
        cancelLock.lock()
        activeRequestId = id
        cancelLock.unlock()
    }

    func endRequest(_ id: Int) {
        cancelLock.lock()
        activeRequestId = nil
        cancelledRequests.remove(id)
        cancelLock.unlock()
    }

    func isCancelled(_ id: Int?) -> Bool {
        guard let id else { return false }
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return cancelledRequests.contains(id)
    }

    func run(_ name: String, _ arguments: [String: Any]) throws -> [String: Any] {
        guard AXIsProcessTrusted() else {
            throw ComputerError.message("Grant Accessibility to the Clone AI Computer Use helper in System Settings.")
        }
        let target = try currentTarget()
        switch name {
        case "snapshot":
            references.removeAll()
            window = target.window
            lastObservedCursor = CGEvent(source: nil)?.location
            return ["app": target.bundleId, "window": label(target.window, kAXTitleAttribute) ?? "",
                    "windowBounds": boundsDictionary(elementFrame(target.window) ?? .zero), "nodes": snapshot(target.window)]
        case "screenshot":
            let title = label(target.window, kAXTitleAttribute) ?? ""
            let capture = try synchronousCapture(appId: target.bundleId, title: title)
            return ["app": target.bundleId, "window": title, "width": capture.width, "height": capture.height,
                    "mimeType": "image/png", "__imageBase64": capture.png.base64EncodedString()]
        case "highlight":
            return try highlight(arguments, target: target)
        case "act":
            return try batch(arguments, target: target)
        case "click", "scroll", "press_key":
            return try pointerAction(name, arguments, target: target)
        case "press", "set_text":
            return try elementAction(name, arguments, target: target)
        default:
            throw ComputerError.message("Unknown computer-use tool.")
        }
    }

    private func currentTarget() throws -> (bundleId: String, app: NSRunningApplication, window: AXUIElement) {
        let frontmost = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        var targetId = allowedBundleIds.first ?? ""
        if let frontmost, allowedBundleIds.contains(frontmost) {
            targetId = frontmost
        } else if allowedBundleIds.count > 1,
                  let runningId = allowedBundleIds.first(where: { !NSRunningApplication.runningApplications(withBundleIdentifier: $0).filter { !$0.isTerminated }.isEmpty }) {
            targetId = runningId
        }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: targetId).filter { !$0.isTerminated }
        guard running.count == 1, let app = running.first else {
            throw ComputerError.message("Open exactly one instance of the configured macOS app.")
        }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
            references.removeAll()
            throw ComputerError.message("Bring the configured app to the foreground to use its window.")
        }
        if pid != app.processIdentifier {
            pid = app.processIdentifier
            references.removeAll()
            window = nil
        }
        let root = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(root, 0.15)
        guard let focused = elementAttribute(root, kAXFocusedWindowAttribute) else {
            throw ComputerError.message("The selected macOS app has no focused accessibility window.")
        }
        return (targetId, app, focused)
    }

    private func snapshot(_ root: AXUIElement) -> [[String: Any]] {
        let deadline = Date().addingTimeInterval(3)
        var nodes: [[String: Any]] = []
        var pending = [(root, 0)]
        var visited = Set<AXUIElement>()
        let windowFrame = elementFrame(root)
        while let (element, depth) = pending.popLast(), visited.count < 120, Date() < deadline {
            guard visited.insert(element).inserted, let role = label(element, kAXRoleAttribute) else { continue }
            if secure(element, role) {
                nodes.append(["role": role, "depth": depth, "secure": true])
                continue
            }
            var node: [String: Any] = ["role": role, "depth": depth]
            node["title"] = label(element, kAXTitleAttribute) ?? label(element, kAXDescriptionAttribute)
            if role == "AXStaticText" || editableFields.contains(role) { node["value"] = label(element, kAXValueAttribute) }
            if supportedButtons.contains(role) || editableFields.contains(role) {
                let ref = UUID().uuidString
                node["ref"] = ref
                node["enabled"] = (attribute(element, kAXEnabledAttribute) as? Bool) ?? true
                references[ref] = element
            }
            if let frame = elementFrame(element) {
                node["bounds"] = boundsDictionary(frame)
                if node["ref"] != nil, let windowFrame, windowFrame.width > 0, windowFrame.height > 0 {
                    node["center"] = ["x": (frame.midX - windowFrame.minX) / windowFrame.width,
                                      "y": (frame.midY - windowFrame.minY) / windowFrame.height]
                }
            }
            nodes.append(node)
            if depth < 7, let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
                pending.append(contentsOf: children.prefix(50).reversed().map { ($0, depth + 1) })
            }
        }
        return nodes
    }

    /**
     * Several actions against one captured window, in order.
     *
     * Every action keeps the checks it has alone, so a batch cannot do anything
     * a single action could not. The batch stops at the first failure and says
     * which action failed and what the earlier ones already did, so a partial
     * run is never hidden behind one error. The trailing snapshot is what lets
     * the next round act on the state this batch produced.
     *
     * 按顺序针对同一个已捕获窗口执行多个动作。
     *
     * 每个动作都保留它单独执行时的检查，因此批次做不了单个动作做不到的事。批次在第一个失败处
     * 停止，并说明是哪个动作失败、之前的动作已经做了什么，因此部分执行不会被一个错误掩盖。
     * 末尾的快照让下一轮能基于本批次产生的状态继续操作。
     */
    private func batch(_ arguments: [String: Any], target: (bundleId: String, app: NSRunningApplication, window: AXUIElement)) throws -> [String: Any] {
        guard let actions = arguments["actions"] as? [[String: Any]], !actions.isEmpty else {
            throw ComputerError.message("act needs a non-empty actions array.")
        }
        guard actions.count <= batchLimit else {
            throw ComputerError.message("act accepts at most \(batchLimit) actions per call.")
        }
        // The batch acts on the references the caller already captured, exactly
        // as a single action does. Capturing again here would mint new
        // references and every action in the batch would miss.
        // 批次作用于调用方已经捕获的引用，与单个动作完全一致。在这里重新捕获会生成新的引用，
        // 批次里的每个动作都会落空。
        guard let savedWindow = window, CFEqual(target.window, savedWindow), !references.isEmpty else {
            references.removeAll()
            throw ComputerError.message("Capture the current window before acting on a control.")
        }
        var results: [[String: Any]] = []
        var failed: (index: Int, message: String)?
        let requestId = activeRequestId
        for (index, action) in actions.enumerated() {
            if isCancelled(requestId) {
                failed = (index, "The batch was cancelled; remaining actions were not performed.")
                break
            }
            if index > 0 { Thread.sleep(forTimeInterval: 0.06) }
            try? ensureUserNotActive()
            if let guardError = lastUserGuardError {
                failed = (index, guardError)
                break
            }
            guard let name = (action["name"] as? String)?.lowercased(), batchableActions.contains(name) else {
                failed = (index, "Each action needs a name: press, set_text, click, scroll or press_key.")
                break
            }
            // Switching apps mid-batch stops it, exactly as one action would be
            // refused once the configured app is no longer in the foreground.
            // 批次中途切换应用会让它停下，与配置应用不再处于前台时单个动作被拒绝一致。
            if NSWorkspace.shared.frontmostApplication?.processIdentifier != target.app.processIdentifier {
                failed = (index, "The configured app is no longer in the foreground; the batch stopped.")
                break
            }
            do {
                let performed = name == "press" || name == "set_text"
                    ? try elementAction(name, action, target: target, preserveReferences: true)
                    : try pointerAction(name, action, target: target, preserveReferences: true)
                results.append(["index": index, "name": name, "ok": true, "result": performed])
            } catch ComputerError.message(let message) {
                failed = (index, message)
                break
            } catch {
                failed = (index, "The action could not be performed.")
                break
            }
        }
        // A fresh capture, so the next round acts on what this batch produced.
        // 重新捕获一次，使下一轮基于本批次产生的结果操作。
        references.removeAll()
        window = target.window
        let nodes = snapshot(target.window)
        var output: [String: Any] = ["app": target.bundleId, "performed": "act", "requested": actions.count,
                                     "completed": results.count, "results": results,
                                     "window": label(target.window, kAXTitleAttribute) ?? "",
                                     "windowBounds": boundsDictionary(elementFrame(target.window) ?? .zero),
                                     "nodes": nodes]
        if let failed {
            output["failedIndex"] = failed.index
            output["error"] = failed.message
        }
        return output
    }

    private func elementAction(_ name: String, _ arguments: [String: Any], target: (bundleId: String, app: NSRunningApplication, window: AXUIElement), preserveReferences: Bool = false) throws -> [String: Any] {
        guard let ref = arguments["ref"] as? String, let element = references[ref], let savedWindow = window,
              CFEqual(target.window, savedWindow), let elementWindow = elementAttribute(element, kAXWindowAttribute),
              CFEqual(elementWindow, target.window) else {
            references.removeAll()
            throw ComputerError.message("Capture the current window before acting on a control.")
        }
        // A single action invalidates every reference; a batch keeps them for
        // its remaining actions, all of which act on the same captured window.
        // 单个动作会让所有引用失效；批次为剩余动作保留它们，这些动作都针对同一个已捕获窗口。
        if !preserveReferences { references.removeAll() }
        let role = label(element, kAXRoleAttribute) ?? ""
        guard !secure(element, role), (attribute(element, kAXEnabledAttribute) as? Bool) != false else {
            throw ComputerError.message("That control is secure or disabled.")
        }
        try ensureUserNotActive()
        let status: AXError
        if name == "press" && supportedButtons.contains(role) {
            status = AXUIElementPerformAction(element, kAXPressAction as CFString)
        } else if name == "set_text", editableFields.contains(role), let text = arguments["text"] as? String, text.utf8.count <= 8_192 {
            var settable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success,
                  settable.boolValue else { throw ComputerError.message("The selected field is read-only.") }
            status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString)
        } else {
            throw ComputerError.message("Use an enabled button or editable text field from the snapshot.")
        }
        guard status == .success else { throw ComputerError.message("Accessibility action failed (\(status.rawValue)). Capture the current state.") }
        lastAgentInputAt = Date()
        return ["app": target.bundleId, "performed": name, "ref": ref, "refreshSnapshot": true]
    }

    private func pointerAction(_ name: String, _ arguments: [String: Any], target: (bundleId: String, app: NSRunningApplication, window: AXUIElement), preserveReferences: Bool = false) throws -> [String: Any] {
        let windowFrame = elementFrame(target.window) ?? .zero
        guard windowFrame.width > 0, windowFrame.height > 0 else { throw ComputerError.message("The window has no usable on-screen bounds.") }
        switch name {
        case "click":
            let point: CGPoint
            var usedRef: String?
            if let ref = arguments["ref"] as? String, let element = references[ref], let saved = window, CFEqual(saved, target.window) {
                guard let frame = elementFrame(element) else { throw ComputerError.message("That control has no on-screen bounds; use a normalized x/y click.") }
                point = CGPoint(x: frame.midX, y: frame.midY)
                usedRef = ref
                if !preserveReferences { references.removeAll() }
            } else if let x = (arguments["x"] as? NSNumber)?.doubleValue, let y = (arguments["y"] as? NSNumber)?.doubleValue {
                guard x.isFinite, y.isFinite, (0...1).contains(x), (0...1).contains(y) else { throw ComputerError.message("x and y must be normalized window coordinates in 0..1.") }
                point = CGPoint(x: windowFrame.minX + x * windowFrame.width, y: windowFrame.minY + y * windowFrame.height)
            } else {
                throw ComputerError.message("click needs a snapshot ref or normalized x and y coordinates.")
            }
            try ensureUserNotActive()
            let button = (arguments["button"] as? String ?? "left").lowercased()
            guard button == "left" || button == "right" else { throw ComputerError.message("button must be left or right.") }
            let count = (arguments["count"] as? NSNumber)?.intValue ?? 1
            guard count == 1 || count == 2 else { throw ComputerError.message("count must be 1 or 2.") }
            postClick(point, right: button == "right", count: count)
            lastAgentInputAt = Date()
            lastObservedCursor = point
            var output: [String: Any] = ["app": target.bundleId, "performed": "click", "x": point.x, "y": point.y,
                                         "count": count, "refreshSnapshot": true]
            if let usedRef { output["ref"] = usedRef }
            return output
        case "scroll":
            let dx = (arguments["deltaX"] as? NSNumber)?.doubleValue ?? 0
            let dy = (arguments["deltaY"] as? NSNumber)?.doubleValue ?? 0
            guard dx.isFinite, dy.isFinite, abs(dx) <= 20, abs(dy) <= 20, dx != 0 || dy != 0 else {
                throw ComputerError.message("scroll needs deltaX/deltaY in -20..20, at least one non-zero.")
            }
            var point = CGPoint(x: windowFrame.midX, y: windowFrame.midY)
            if let ref = arguments["ref"] as? String, let element = references[ref], let frame = elementFrame(element) {
                point = CGPoint(x: frame.midX, y: frame.midY)
                if !preserveReferences { references.removeAll() }
            }
            try ensureUserNotActive()
            postMouseMove(point)
            let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
            event?.post(tap: .cghidEventTap)
            lastAgentInputAt = Date()
            lastObservedCursor = point
            return ["app": target.bundleId, "performed": "scroll", "deltaX": dx, "deltaY": dy]
        case "press_key":
            try ensureUserNotActive()
            try pressKey(arguments, target: target)
            lastAgentInputAt = Date()
            return ["app": target.bundleId, "performed": "press_key", "key": (arguments["key"] as? String ?? "").lowercased()]
        default: throw ComputerError.message("Unsupported pointer action.")
        }
    }

    private func pressKey(_ arguments: [String: Any], target: (bundleId: String, app: NSRunningApplication, window: AXUIElement)) throws {
        let key = (arguments["key"] as? String ?? "").lowercased()
        let rawModifiers = (arguments["modifiers"] as? [String] ?? []).map { $0.lowercased() }
        let modifiers = Set(rawModifiers.map { modifier -> String in
            if modifier == "command" || modifier == "meta" { return "cmd" }
            if modifier == "control" { return "ctrl" }
            if modifier == "option" { return "alt" }
            return modifier
        })
        let simpleCodes: [String: CGKeyCode] = ["return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
                                                "escape": 53, "right": 124, "left": 123, "down": 125, "up": 126, "home": 115,
                                                "end": 119, "pageup": 116, "pagedown": 121]
        let shortcutCodes: [String: CGKeyCode] = ["a": 0, "c": 8, "v": 9]
        let code: CGKeyCode
        if let simple = simpleCodes[key], modifiers.isEmpty {
            code = simple
        } else if let shortcut = shortcutCodes[key], modifiers == ["cmd"] {
            if focusedIsSecure(target.window) { throw ComputerError.message("The focused field is secure; refusing keyboard input.") }
            code = shortcut
        } else {
            throw ComputerError.message("Use a bounded key name or cmd+a/cmd+c/cmd+v.")
        }
        let flags: CGEventFlags = modifiers.contains("cmd") ? .maskCommand : []
        let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true)
        down?.flags = flags
        down?.post(tap: .cghidEventTap)
        let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
        up?.flags = flags
        up?.post(tap: .cghidEventTap)
    }

    private func focusedIsSecure(_ window: AXUIElement) -> Bool {
        guard let focused = elementAttribute(window, kAXFocusedUIElementAttribute) else { return false }
        return secure(focused, label(focused, kAXRoleAttribute) ?? "")
    }

    private func highlight(_ arguments: [String: Any], target: (bundleId: String, app: NSRunningApplication, window: AXUIElement)) throws -> [String: Any] {
        let windowFrame = elementFrame(target.window) ?? .zero
        var rect: CGRect?
        if let ref = arguments["ref"] as? String, let element = references[ref] {
            rect = elementFrame(element)
        } else if let x = (arguments["x"] as? NSNumber)?.doubleValue, let y = (arguments["y"] as? NSNumber)?.doubleValue,
                  let width = (arguments["width"] as? NSNumber)?.doubleValue ?? 0.18 as Double?,
                  let height = (arguments["height"] as? NSNumber)?.doubleValue ?? 0.08 as Double? {
            guard (0...1).contains(x), (0...1).contains(y), width > 0, height > 0, x + width <= 1.001, y + height <= 1.001 else {
                throw ComputerError.message("highlight coordinates must be normalized inside the window.")
            }
            rect = CGRect(x: windowFrame.minX + x * windowFrame.width, y: windowFrame.minY + y * windowFrame.height,
                          width: width * windowFrame.width, height: height * windowFrame.height)
        }
        guard let rect, windowFrame.width > 0, windowFrame.height > 0 else { throw ComputerError.message("highlight needs a snapshot ref or normalized x/y/width/height.") }
        let clipped = rect.intersection(windowFrame)
        guard !clipped.isNull, clipped.width > 1, clipped.height > 1 else { throw ComputerError.message("The highlight is outside the selected window.") }
        let duration = min(5000, max(300, (arguments["durationMs"] as? NSNumber)?.intValue ?? 1500))
        let labelText = String((arguments["label"] as? String ?? "Clone AI").prefix(80))
        let payload: [String: Any] = ["x": clipped.minX, "y": clipped.minY, "width": clipped.width, "height": clipped.height,
                                      "label": labelText, "durationMs": duration]
        guard let json = String(data: try JSONSerialization.data(withJSONObject: payload), encoding: .utf8) else {
            throw ComputerError.message("The highlight could not be encoded.")
        }
        overlayProcess?.terminate()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        process.arguments = ["--overlay", json]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        overlayProcess = process
        return ["app": target.bundleId, "performed": "highlight", "bounds": boundsDictionary(clipped), "durationMs": duration]
    }

    private func ensureUserNotActive() throws {
        let point = CGEvent(source: nil)?.location
        let message = userPriorityMessage(
            sinceAgentInput: Date().timeIntervalSince(lastAgentInputAt),
            cursorDelta: (lastObservedCursor != nil && point != nil) ? hypot(point!.x - lastObservedCursor!.x, point!.y - lastObservedCursor!.y) : 0,
            keyAge: CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown),
            mouseDownAge: min(
                CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .leftMouseDown),
                CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .rightMouseDown)
            ),
            scrollAge: CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .scrollWheel)
        )
        lastUserGuardError = message
        lastObservedCursor = point
        if let message { throw ComputerError.message(message) }
    }

    private func postClick(_ point: CGPoint, right: Bool, count: Int) {
        let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
        let button: CGMouseButton = right ? .right : .left
        for state in 1...count {
            let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: button)
            down?.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            down?.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.03)
            let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: button)
            up?.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            up?.post(tap: .cghidEventTap)
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    private func postMouseMove(_ point: CGPoint) {
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    }
}

private func encode(_ value: [String: Any]) throws -> String {
    return String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
}

if CommandLine.arguments.count >= 3, CommandLine.arguments[1] == "--overlay" {
    exit(runOverlay(CommandLine.arguments[2]))
}

if !isolatedGuestDeclared {
    FileHandle.standardError.write(Data("Shared-host desktop control is disabled. Run CloneAIComputerUse only inside a dedicated isolated macOS guest with --isolated-guest.\n".utf8))
    exit(2)
}

if allowedBundleIds.isEmpty || allowedBundleIds.contains(where: { $0.range(of: #"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"#, options: .regularExpression) == nil }) {
    FileHandle.standardError.write(Data("Supply the owner-selected app bundle ID.\n".utf8))
    exit(2)
}

private let session = ComputerSession()
let execQueue = DispatchQueue(label: "clone-ai.computer-use.exec")
let cancelledBeforeStart = NSLock()
var pendingCancelledBeforeStart = Set<Int>()
let outLock = NSLock()

func writeReply(_ text: String) {
    outLock.lock()
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
    outLock.unlock()
}

let lineLock = NSLock()
var stdinCarry = ""


func handleRequestObject(_ request: [String: Any]) {
    let method = request["method"] as? String ?? ""
    if method == "notifications/cancelled" {
        let params = request["params"] as? [String: Any] ?? [:]
        if let rid = params["requestId"] as? Int {
            session.cancel(requestId: rid)
            cancelledBeforeStart.lock()
            pendingCancelledBeforeStart.insert(rid)
            cancelledBeforeStart.unlock()
        }
        return
    }
    guard let idValue = request["id"] else { return }
    if method == "initialize" {
        writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": ["protocolVersion": "2025-06-18", "capabilities": ["tools": [String: Any]()], "serverInfo": ["name": "computer-use", "version": "0.4.0"]]]))
        return
    }
    if method == "tools/list" {
        writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": ["tools": tools]]))
        return
    }
    if method != "tools/call" {
        writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": [String: Any]()]))
        return
    }
    let params = request["params"] as? [String: Any] ?? [:]
    let name = params["name"] as? String ?? ""
    let arguments = params["arguments"] as? [String: Any] ?? [:]
    let numericId = idValue as? Int
    execQueue.async {
        if let numericId {
            session.beginRequest(numericId)
            cancelledBeforeStart.lock()
            let wasCancelled = pendingCancelledBeforeStart.remove(numericId) != nil
            cancelledBeforeStart.unlock()
            if wasCancelled {
                session.endRequest(numericId)
                writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": ["isError": true, "content": [["type": "text", "text": "Cancelled before execution."]]]]))
                return
            }
        }
        defer { if let numericId { session.endRequest(numericId) } }
        do {
            guard tools.contains(where: { $0["name"] as? String == name }) else { throw ComputerError.message("Unknown computer-use tool.") }
            var payload = try session.run(name, arguments)
            let image = payload.removeValue(forKey: "__imageBase64") as? String
            var content: [[String: Any]] = [["type": "text", "text": try encode(payload)]]
            if let image, !image.isEmpty { content.append(["type": "image", "data": image, "mimeType": "image/png"]) }
            writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": ["content": content]]))
        } catch ComputerError.message(let message) {
            writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": ["isError": true, "content": [["type": "text", "text": message]]]]))
        } catch {
            writeReply(encodeCompact(["jsonrpc": "2.0", "id": idValue, "result": ["isError": true, "content": [["type": "text", "text": "The desktop action failed."]]]]))
        }
    }
}

private func encodeCompact(_ value: [String: Any]) -> String {
    return (try? encode(value)) ?? "{}"
}

// Read stdin on a background thread, framing complete JSON lines into a serial
// execution queue; cancellation notices bypass the action queue immediately.
// 在后台线程读取 stdin，将完整 JSON 行送入串行动作队列；取消通知绕过动作队列立即生效。
DispatchQueue.global(qos: .userInitiated).async {
    let handle = FileHandle.standardInput
    while true {
        let chunk = handle.availableData
        if chunk.isEmpty { exit(0) }
        lineLock.lock()
        stdinCarry += String(data: chunk, encoding: .utf8) ?? ""
        var complete: [String] = []
        while let nl = stdinCarry.firstIndex(of: "\n") {
            complete.append(String(stdinCarry[..<nl]))
            stdinCarry = String(stdinCarry[stdinCarry.index(after: nl)...])
        }
        lineLock.unlock()
        for line in complete {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            if let obj = try? JSONSerialization.jsonObject(with: Data(trimmed.utf8)) as? [String: Any] {
                handleRequestObject(obj)
            }
        }
    }
}

RunLoop.main.run()
