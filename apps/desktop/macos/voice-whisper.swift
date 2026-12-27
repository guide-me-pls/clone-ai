import Foundation

enum CloneWhisperError: LocalizedError {
    case unavailable
    case failed(String)

    var errorDescription: String? {
        switch self {
        case .unavailable:
            return "Local Whisper runtime is unavailable."
        case .failed(let message):
            return message
        }
    }
}

final class CloneWhisperTranscriber {
    private struct Configuration {
        let python: String
        let worker: String
        let model: String
    }

    private let configuration: Configuration?
    private let queue = DispatchQueue(label: "ai.clone.voice.whisper", qos: .userInitiated)
    private var process: Process?
    private var inputHandle: FileHandle?
    private var outputBuffer = Data()
    private var nextID = 0
    private var pending: [String: (Result<String, Error>) -> Void] = [:]
    private var fatalError: String?

    init() {
        configuration = CloneWhisperTranscriber.resolveConfiguration()
    }

    var isAvailable: Bool {
        configuration != nil
    }

    func prepare() {
        queue.async { [weak self] in
            self?.startIfNeeded { _ in }
        }
    }

    func transcribe(audioURL: URL, locale: String, completion: @escaping (Result<String, Error>) -> Void) {
        queue.async { [weak self] in
            guard let self else { return }
            self.startIfNeeded { result in
                switch result {
                case .failure(let error):
                    completion(.failure(error))
                case .success:
                    self.nextID += 1
                    let requestID = String(self.nextID)
                    self.pending[requestID] = completion
                    let payload: [String: Any] = [
                        "id": requestID,
                        "audio": audioURL.path,
                        "locale": locale,
                        "initial_prompt": CloneWhisperTranscriber.initialPrompt(for: locale),
                    ]
                    do {
                        var line = try JSONSerialization.data(withJSONObject: payload)
                        line.append(0x0A)
                        guard let inputHandle = self.inputHandle else {
                            self.pending.removeValue(forKey: requestID)
                            completion(.failure(CloneWhisperError.failed("Whisper helper input is closed.")))
                            return
                        }
                        try inputHandle.write(contentsOf: line)
                    } catch {
                        self.pending.removeValue(forKey: requestID)
                        completion(.failure(CloneWhisperError.failed("Could not send audio to Whisper helper: \(error.localizedDescription)")))
                    }
                }
            }
        }
    }

    private func startIfNeeded(_ completion: @escaping (Result<Void, Error>) -> Void) {
        if let process, process.isRunning {
            completion(.success(()))
            return
        }
        guard let configuration else {
            completion(.failure(CloneWhisperError.unavailable))
            return
        }
        process = nil
        inputHandle = nil
        outputBuffer.removeAll(keepingCapacity: true)
        fatalError = nil

        let child = Process()
        child.executableURL = URL(fileURLWithPath: configuration.python)
        child.arguments = [configuration.worker, "--model", configuration.model]
        var environment = ProcessInfo.processInfo.environment
        environment["PYTHONUNBUFFERED"] = "1"
        environment["HF_HUB_OFFLINE"] = "1"
        child.environment = environment
        let inputPipe = Pipe()
        let outputPipe = Pipe()
        child.standardInput = inputPipe
        child.standardOutput = outputPipe
        child.standardError = FileHandle.nullDevice
        outputPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard let self, !data.isEmpty else { return }
            self.queue.async { self.consumeOutput(data) }
        }
        child.terminationHandler = { [weak self] finished in
            self?.queue.async { self?.handleTermination(status: finished.terminationStatus) }
        }
        do {
            try child.run()
        } catch {
            outputPipe.fileHandleForReading.readabilityHandler = nil
            completion(.failure(CloneWhisperError.failed("Could not start Whisper helper: \(error.localizedDescription)")))
            return
        }
        process = child
        inputHandle = inputPipe.fileHandleForWriting
        completion(.success(()))
    }

    private func consumeOutput(_ data: Data) {
        outputBuffer.append(data)
        while let newline = outputBuffer.firstIndex(of: 0x0A) {
            let line = outputBuffer.subdata(in: outputBuffer.startIndex..<newline)
            outputBuffer.removeSubrange(outputBuffer.startIndex...newline)
            guard !line.isEmpty, let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else {
                continue
            }
            if let type = object["type"] as? String, type == "fatal" {
                fatalError = object["error"] as? String ?? "Whisper helper failed to load the model."
                continue
            }
            guard let requestID = object["id"] as? String, let callback = pending.removeValue(forKey: requestID) else {
                continue
            }
            if (object["ok"] as? Bool) == true {
                callback(.success(object["text"] as? String ?? ""))
            } else {
                callback(.failure(CloneWhisperError.failed(object["error"] as? String ?? "Whisper transcription failed.")))
            }
        }
    }

    private func handleTermination(status: Int32) {
        process = nil
        inputHandle = nil
        outputBuffer.removeAll(keepingCapacity: true)
        let callbacks = Array(pending.values)
        pending.removeAll()
        let message = fatalError ?? "Whisper helper exited with status \(status)."
        fatalError = nil
        for callback in callbacks {
            callback(.failure(CloneWhisperError.failed(message)))
        }
    }

    private static let defaultGlossary = [
        "doc_translate",
        "Clone AI",
        "GitHub",
        "MCP",
        "DeepSeek",
        "PDF",
        "API",
        "main",
        "knowledge_base",
        "workbuddy",
        "Codex",
        "Claude Code",
    ]

    private static func initialPrompt(for locale: String) -> String {
        let environment = ProcessInfo.processInfo.environment
        if let override = environment["CLONE_AI_WHISPER_GLOSSARY"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !override.isEmpty {
            return override
        }
        if locale.lowercased().hasPrefix("zh") {
            return "以下是普通话技术讨论，可能涉及这些术语：" + defaultGlossary.joined(separator: "、") + "。"
        }
        return "Technical discussion, possibly mentioning these terms: " + defaultGlossary.joined(separator: ", ") + "."
    }

    private static func resolveConfiguration() -> Configuration? {
        let environment = ProcessInfo.processInfo.environment
        let fileManager = FileManager.default
        let home = fileManager.homeDirectoryForCurrentUser

        let pythonCandidates = [
            environment["CLONE_AI_WHISPER_PYTHON"],
            home.appendingPathComponent(".cache/clone-ai/voice/mlx-whisper/bin/python").path,
            home.appendingPathComponent(".cache/clone-ai/voice/venv/bin/python").path,
        ].compactMap { $0 }
        guard let python = pythonCandidates.first(where: { fileManager.isExecutableFile(atPath: $0) }) else {
            return nil
        }

        let workerCandidates = [
            environment["CLONE_AI_WHISPER_WORKER"],
            Bundle.main.resourceURL?.appendingPathComponent("runtime/src/desktop/voice-whisper-worker.py").path,
            fileManager.currentDirectoryPath + "/src/desktop/voice-whisper-worker.py",
        ].compactMap { $0 }
        guard let worker = workerCandidates.first(where: { fileManager.fileExists(atPath: $0) }) else {
            return nil
        }

        let modelCandidates = [
            environment["CLONE_AI_WHISPER_MODEL"],
            home.appendingPathComponent(".cache/clone-ai/models/whisper-large-v3").path,
            home.appendingPathComponent(".cache/clone-ai/models/whisper-large-v3-fp16").path,
            home.appendingPathComponent(".cache/clone-ai/models/whisper-large-v3-turbo").path,
        ].compactMap { $0 }
        let model = modelCandidates.first { directory in
            let config = directory + "/config.json"
            let weights = directory + "/weights.safetensors"
            let npz = directory + "/weights.npz"
            return fileManager.fileExists(atPath: config)
                && (fileManager.fileExists(atPath: weights) || fileManager.fileExists(atPath: npz))
        }
        guard let model else { return nil }
        return Configuration(python: python, worker: worker, model: model)
    }
}
