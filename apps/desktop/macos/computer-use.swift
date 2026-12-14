import AppKit
import ApplicationServices
import Foundation

private let bundleId = CommandLine.arguments.count == 2 ? CommandLine.arguments[1] : ""
private let supportedButtons = ["AXButton", "AXCheckBox", "AXRadioButton"]
private let editableFields = ["AXTextField", "AXTextArea"]
private let tools: [[String: Any]] = [
    ["name": "snapshot", "description": "Read the front window of the app selected by the owner.",
     "inputSchema": ["type": "object", "properties": [String: Any]()]],
    ["name": "press", "description": "Press a button or checkbox using a reference from the last snapshot.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"]], "required": ["ref"]]],
    ["name": "set_text", "description": "Set the value of a non-secure text field from the last snapshot.",
     "inputSchema": ["type": "object", "properties": ["ref": ["type": "string"], "text": ["type": "string"]],
                     "required": ["ref", "text"]]],
]

private enum ComputerError: Error {
    case message(String)
}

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

private final class ComputerSession {
    private var pid: pid_t = 0
    private var window: AXUIElement?
    private var references: [String: AXUIElement] = [:]

    func run(_ name: String, _ arguments: [String: Any]) throws -> [String: Any] {
        guard AXIsProcessTrusted() else {
            throw ComputerError.message("Grant Accessibility to the Clone AI Computer Use helper in System Settings.")
        }
        let frontWindow = try currentWindow()
        if name == "snapshot" {
            references.removeAll()
            window = frontWindow
            return ["app": bundleId, "window": label(frontWindow, kAXTitleAttribute) ?? "", "nodes": snapshot(frontWindow)]
        }

        guard let ref = arguments["ref"] as? String, let element = references[ref],
              let window, CFEqual(frontWindow, window), let elementWindow = elementAttribute(element, kAXWindowAttribute),
              CFEqual(elementWindow, frontWindow) else {
            references.removeAll()
            throw ComputerError.message("Capture the current window before acting on a control.")
        }
        references.removeAll()
        let role = label(element, kAXRoleAttribute) ?? ""
        guard !secure(element, role), (attribute(element, kAXEnabledAttribute) as? Bool) != false else {
            throw ComputerError.message("That control is secure or disabled.")
        }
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
        return ["app": bundleId, "performed": name, "ref": ref, "refreshSnapshot": true]
    }

    private func currentWindow() throws -> AXUIElement {
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).filter { !$0.isTerminated }
        guard running.count == 1, let app = running.first else {
            throw ComputerError.message("Open exactly one instance of the configured macOS app.")
        }
        if pid != app.processIdentifier {
            pid = app.processIdentifier
            references.removeAll()
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            references.removeAll()
            throw ComputerError.message("Bring the configured app to the foreground to use its window.")
        }
        let root = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(root, 0.15)
        guard let focused = elementAttribute(root, kAXFocusedWindowAttribute) else {
            throw ComputerError.message("The selected macOS app has no focused accessibility window.")
        }
        return focused
    }

    private func snapshot(_ root: AXUIElement) -> [[String: Any]] {
        let deadline = Date().addingTimeInterval(3)
        var nodes: [[String: Any]] = []
        var pending = [(root, 0)]
        var visited = Set<AXUIElement>()
        while let (element, depth) = pending.popLast(), visited.count < 120, Date() < deadline {
            guard visited.insert(element).inserted, let role = label(element, kAXRoleAttribute) else { continue }
            if secure(element, role) {
                nodes.append(["role": role, "depth": depth, "secure": true])
                continue
            }
            var node: [String: Any] = ["role": role, "depth": depth]
            node["title"] = label(element, kAXTitleAttribute) ?? label(element, kAXDescriptionAttribute)
            if role == "AXStaticText" || editableFields.contains(role) {
                node["value"] = label(element, kAXValueAttribute)
            }
            if supportedButtons.contains(role) || editableFields.contains(role) {
                let ref = UUID().uuidString
                node["ref"] = ref
                node["enabled"] = (attribute(element, kAXEnabledAttribute) as? Bool) ?? true
                references[ref] = element
            }
            nodes.append(node)
            if depth < 7, let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
                pending.append(contentsOf: children.prefix(50).reversed().map { ($0, depth + 1) })
            }
        }
        return nodes
    }
}

private func encode(_ value: [String: Any]) throws -> String {
    return String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]), as: UTF8.self)
}

if bundleId.range(of: #"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$"#, options: .regularExpression) == nil {
    FileHandle.standardError.write(Data("Supply the owner-selected app bundle ID.\n".utf8))
    exit(2)
}

private let session = ComputerSession()
while let line = readLine() {
    guard let request = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
          let id = request["id"], let method = request["method"] as? String else { continue }
    let result: [String: Any]
    switch method {
    case "initialize":
        result = ["protocolVersion": "2025-06-18", "capabilities": ["tools": [String: Any]()],
                  "serverInfo": ["name": "computer-use", "version": "0.1.0"]]
    case "tools/list":
        result = ["tools": tools]
    case "tools/call":
        let params = request["params"] as? [String: Any] ?? [:]
        let name = params["name"] as? String ?? ""
        let arguments = params["arguments"] as? [String: Any] ?? [:]
        do {
            guard tools.contains(where: { $0["name"] as? String == name }) else { throw ComputerError.message("Unknown computer-use tool.") }
            result = ["content": [["type": "text", "text": try encode(session.run(name, arguments))]]]
        } catch ComputerError.message(let message) {
            result = ["isError": true, "content": [["type": "text", "text": message]]]
        } catch {
            result = ["isError": true, "content": [["type": "text", "text": "The desktop observation could not be encoded."]]]
        }
    default:
        if let error = try? encode(["jsonrpc": "2.0", "id": id, "error": ["code": -32601, "message": "Unknown method."]]) { print(error) }
        fflush(stdout)
        continue
    }
    if let reply = try? encode(["jsonrpc": "2.0", "id": id, "result": result]) { print(reply) }
    fflush(stdout)
}
