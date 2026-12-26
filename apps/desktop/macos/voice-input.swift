/**
 * Native macOS voice input for the composer.
 *
 * AVAudioEngine captures microphone buffers and Speech.framework turns them
 * into partial and final transcripts. Events are plain JSON-serializable
 * dictionaries sent to the page through the main shell; no audio bytes leave
 * this process except through macOS's own Speech service when on-device
 * recognition is unavailable.
 *
 * 输入框的原生 macOS 语音输入。
 *
 * AVAudioEngine 捕获麦克风缓冲，Speech.framework 产出 partial 与 final 转写。事件是
 * 可通过 JSON 序列化的字典，经主壳发给页面；除系统在本机离线资源不可用时使用 macOS
 * 自己的语音服务外，音频字节不会离开这个进程。
 */
import AVFoundation
import Foundation
import Speech

final class CloneVoiceInput: NSObject {
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var engine: AVAudioEngine?
    private var active = false
    private var stopping = false
    private var tapInstalled = false
    private var lastPartial = ""
    private var finalTimer: Timer?
    private var maxTimer: Timer?

    var onEvent: (([String: Any]) -> Void)?

    func start(localeIdentifier: String) {
        DispatchQueue.main.async { [weak self] in
            self?.startOnMain(localeIdentifier: localeIdentifier)
        }
    }

    func stop() {
        DispatchQueue.main.async { [weak self] in
            self?.stopOnMain()
        }
    }

    func cancel() {
        DispatchQueue.main.async { [weak self] in
            self?.cancelOnMain()
        }
    }

    private func startOnMain(localeIdentifier: String) {
        guard !active else { return }
        active = true
        stopping = false
        lastPartial = ""
        emit(["type": "state", "state": "starting"])
        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            DispatchQueue.main.async {
                guard let self else { return }
                guard self.active, !self.stopping else { return }
                guard status == .authorized else {
                    self.fail(code: "speech-permission-denied")
                    return
                }
                self.checkMicrophone(localeIdentifier: localeIdentifier)
            }
        }
    }

    private func checkMicrophone(localeIdentifier: String) {
        guard active, !stopping else { return }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            beginRecognition(localeIdentifier: localeIdentifier)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    guard let self else { return }
                    guard self.active, !self.stopping else { return }
                    if granted {
                        self.beginRecognition(localeIdentifier: localeIdentifier)
                    } else {
                        self.fail(code: "microphone-permission-denied")
                    }
                }
            }
        case .denied, .restricted:
            fail(code: "microphone-permission-denied")
        @unknown default:
            fail(code: "microphone-permission-denied")
        }
    }

    private func normalizedLocale(_ value: String) -> String {
        let lower = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.contains("zh-tw") || lower.contains("zh-hant") { return "zh-TW" }
        if lower.contains("zh-hk") { return "zh-HK" }
        if lower.hasPrefix("zh") { return "zh-CN" }
        if lower.hasPrefix("en") { return "en-US" }
        return "zh-CN"
    }

    private func beginRecognition(localeIdentifier: String) {
        guard active, !stopping else { return }
        let identifier = normalizedLocale(localeIdentifier)
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: identifier))
            ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              recognizer.isAvailable else {
            fail(code: "speech-unavailable")
            return
        }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            fail(code: "audio-input-unavailable")
            return
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
            request?.append(buffer)
        }
        tapInstalled = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            stopAudio()
            fail(code: "audio-start-failed", detail: error.localizedDescription)
            return
        }

        self.recognizer = recognizer
        self.request = request
        self.engine = engine
        self.task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                self?.handleResult(result, error: error)
            }
        }
        emit([
            "type": "state",
            "state": "listening",
            "onDevice": recognizer.supportsOnDeviceRecognition,
        ])
        maxTimer?.invalidate()
        maxTimer = Timer.scheduledTimer(withTimeInterval: 120, repeats: false) { [weak self] _ in
            self?.stopOnMain()
        }
    }

    private func handleResult(_ result: SFSpeechRecognitionResult?, error: Error?) {
        if let result {
            let text = result.bestTranscription.formattedString
            if !text.isEmpty {
                lastPartial = text
                emit(["type": "partial", "text": text])
            }
            if result.isFinal {
                finish(text: text.isEmpty ? lastPartial : text)
                return
            }
        }
        if let error, active {
            if stopping {
                finish(text: lastPartial)
            } else {
                fail(code: "recognition-failed", detail: error.localizedDescription)
            }
        }
    }

    private func stopOnMain() {
        guard active, !stopping else { return }
        stopping = true
        maxTimer?.invalidate()
        maxTimer = nil
        emit(["type": "state", "state": "processing"])
        stopAudio()
        request?.endAudio()
        finalTimer?.invalidate()
        finalTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.finish(text: self.lastPartial)
        }
    }

    private func cancelOnMain() {
        let wasActive = active || stopping
        active = false
        stopping = false
        finalTimer?.invalidate()
        finalTimer = nil
        maxTimer?.invalidate()
        maxTimer = nil
        stopAudio()
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        recognizer = nil
        if wasActive {
            emit(["type": "state", "state": "idle"])
        }
    }

    private func finish(text: String) {
        guard active || stopping else { return }
        active = false
        stopping = false
        finalTimer?.invalidate()
        finalTimer = nil
        maxTimer?.invalidate()
        maxTimer = nil
        stopAudio()
        task?.cancel()
        request = nil
        task = nil
        recognizer = nil
        emit(["type": "final", "text": text])
        emit(["type": "state", "state": "idle"])
    }

    private func fail(code: String, detail: String? = nil) {
        active = false
        stopping = false
        finalTimer?.invalidate()
        finalTimer = nil
        maxTimer?.invalidate()
        maxTimer = nil
        stopAudio()
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        recognizer = nil
        var event: [String: Any] = ["type": "error", "code": code]
        if let detail, !detail.isEmpty { event["detail"] = detail }
        emit(event)
        emit(["type": "state", "state": "idle"])
    }

    private func stopAudio() {
        if tapInstalled, let engine {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        engine?.stop()
        engine = nil
    }

    private func emit(_ event: [String: Any]) {
        if Thread.isMainThread {
            onEvent?(event)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.onEvent?(event)
            }
        }
    }

    deinit {
        finalTimer?.invalidate()
        maxTimer?.invalidate()
        stopAudio()
        task?.cancel()
    }
}
