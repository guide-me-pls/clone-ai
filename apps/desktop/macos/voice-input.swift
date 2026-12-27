/**
 * Native macOS continuous voice input for the composer.
 *
 * AVAudioEngine captures microphone buffers into one locked sink. Speech.framework
 * recognizes the stream through replaceable request/task segments: an early
 * system `isFinal` or a transient error commits the current segment and starts a
 * fresh request without stopping the microphone. Only an explicit stop emits the
 * final transcript; no audio bytes leave this process except through macOS's own
 * Speech service when on-device recognition is unavailable.
 *
 * 输入框的原生 macOS 连续语音输入。
 *
 * AVAudioEngine 把一个带锁音频 sink 持续送入麦克风缓冲。Speech.framework 通过可替换的
 * request/task 分段识别：系统提前返回 `isFinal` 或出现短暂错误时，仅提交当前分段并在不停止
 * 麦克风的情况下创建新请求。只有用户明确停止才发出 final；除本机离线资源不可用时使用
 * macOS 自己的语音服务外，音频字节不会离开这个进程。
 */
import AVFoundation
import Foundation
import Speech

private final class VoiceAudioSink: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recordingFile: AVAudioFile?
    private var recordingURL: URL?

    func replace(with request: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        self.request = request
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        request?.append(buffer)
        if let recordingFile {
            do {
                try recordingFile.write(from: buffer)
            } catch {
                self.recordingFile = nil
            }
        }
        lock.unlock()
    }

    func beginRecording(format: AVAudioFormat) -> URL? {
        lock.lock()
        defer { lock.unlock() }
        if let recordingURL {
            try? FileManager.default.removeItem(at: recordingURL)
        }
        recordingFile = nil
        recordingURL = nil
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("clone-voice-\(UUID().uuidString).caf")
        do {
            let file = try AVAudioFile(
                forWriting: url,
                settings: format.settings,
                commonFormat: format.commonFormat,
                interleaved: format.isInterleaved
            )
            recordingFile = file
            recordingURL = url
            return url
        } catch {
            return nil
        }
    }

    func finishRecording() -> URL? {
        lock.lock()
        defer { lock.unlock() }
        if #available(macOS 15.0, *) {
            recordingFile?.close()
        }
        recordingFile = nil
        let url = recordingURL
        recordingURL = nil
        return url
    }
}

final class CloneVoiceInput: NSObject {
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var engine: AVAudioEngine?
    private var active = false
    private var stopping = false
    private var tapInstalled = false
    private var lastPartial = ""
    private var committedText = ""
    private var segmentGeneration = 0
    private var restartAttempts = 0
    private var emptyFinalCount = 0
    private var finalTimer: Timer?
    private var restartWorkItem: DispatchWorkItem?
    private let audioSink = VoiceAudioSink()
    private let whisper = CloneWhisperTranscriber()
    private var activeLocale = "zh-CN"
    private var sessionToken = 0
    private var whisperRecordingURL: URL?
    private var whisperPending = false
    private var refinePending = false
    private var refineToken = 0

    var onEvent: (([String: Any]) -> Void)?
    /**
     * Optional model cleanup hook: raw transcript, live preview, locale and a
     * completion with the cleaned text (nil falls back to the raw text).
     * 可选的模型校对钩子：原始转写、实时预览、语言，以及带回校对文本的完成回调
     *（nil 表示回退到原始转写）。
     */
    var refine: ((String, String, String, @escaping (String?) -> Void) -> Void)?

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
        guard !active, !stopping else { return }
        sessionToken += 1
        activeLocale = normalizedLocale(localeIdentifier)
        whisperPending = false
        discardWhisperRecording()
        active = true
        stopping = false
        lastPartial = ""
        committedText = ""
        restartAttempts = 0
        emptyFinalCount = 0
        segmentGeneration += 1
        cancelSegmentRestart()
        audioSink.replace(with: nil)
        if whisper.isAvailable {
            whisper.prepare()
        }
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
        self.recognizer = recognizer

        let engine = AVAudioEngine()
        self.engine = engine
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            fail(code: "audio-input-unavailable")
            return
        }
        if whisper.isAvailable {
            whisperRecordingURL = audioSink.beginRecording(format: format)
        }
        let sink = audioSink
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [sink] buffer, _ in
            sink.append(buffer)
        }
        tapInstalled = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            fail(code: "audio-start-failed", detail: error.localizedDescription)
            return
        }

        emit([
            "type": "state",
            "state": "listening",
            "onDevice": recognizer.supportsOnDeviceRecognition,
        ])
        startSegment()
    }

    private func startSegment() {
        guard active, !stopping, let recognizer else { return }
        cancelSegmentRestart()
        segmentGeneration += 1
        let generation = segmentGeneration
        audioSink.replace(with: nil)
        let previousTask = task
        request = nil
        task = nil
        previousTask?.cancel()

        let nextRequest = SFSpeechAudioBufferRecognitionRequest()
        nextRequest.shouldReportPartialResults = true
        nextRequest.taskHint = .dictation
        if #available(macOS 13.0, *) {
            nextRequest.addsPunctuation = true
        }
        nextRequest.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        audioSink.replace(with: nextRequest)
        request = nextRequest
        task = recognizer.recognitionTask(with: nextRequest) { [weak self] result, error in
            DispatchQueue.main.async {
                self?.handleResult(result, error: error, generation: generation)
            }
        }
    }

    private func handleResult(_ result: SFSpeechRecognitionResult?, error: Error?, generation: Int) {
        guard active, generation == segmentGeneration else { return }
        if let result {
            let segment = result.bestTranscription.formattedString
            if !segment.isEmpty {
                lastPartial = segment
                restartAttempts = 0
                emptyFinalCount = 0
                emit(["type": "partial", "text": fullTranscript()])
            }
            if result.isFinal {
                if stopping {
                    if !whisperPending {
                        finishWithRefinement(text: fullTranscript(), preview: fullTranscript())
                    }
                    return
                }
                // A system final with an empty segment (a pause or a timeout)
                // must still commit the last partial the owner already saw;
                // otherwise the next segment's partial replaces it and the old
                // text only comes back from the Whisper final pass.
                // 系统以空段收尾（停顿或超时）时，仍要提交所有者已经看到的最后一次
                // partial；否则下一段的 partial 会替换它，旧文字只在 Whisper 终稿里回来。
                let finalSegment = segment.isEmpty ? lastPartial : segment
                if !finalSegment.isEmpty {
                    commitSegment(finalSegment)
                    detachSegment()
                    scheduleSegmentRestart(after: 0.08)
                } else {
                    emptyFinalCount += 1
                    detachSegment()
                    scheduleSegmentRestart(after: min(1.0, 0.2 * Double(emptyFinalCount)))
                }
                return
            }
        }
        if let error {
            if stopping {
                if !whisperPending {
                    finishWithRefinement(text: fullTranscript(), preview: fullTranscript())
                }
                return
            }
            handleRecognitionError(error)
        }
    }

    private func handleRecognitionError(_ error: Error) {
        guard active, !stopping else { return }
        commitSegment(lastPartial)
        detachSegment()
        restartAttempts += 1
        if restartAttempts > 30 {
            fail(code: "recognition-failed", detail: error.localizedDescription)
            return
        }
        scheduleSegmentRestart(after: min(1.0, 0.2 * Double(restartAttempts)))
    }

    private func scheduleSegmentRestart(after delay: TimeInterval) {
        guard active, !stopping else { return }
        restartWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.active, !self.stopping else { return }
            self.restartWorkItem = nil
            self.startSegment()
        }
        restartWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func cancelSegmentRestart() {
        restartWorkItem?.cancel()
        restartWorkItem = nil
    }

    private func detachSegment() {
        segmentGeneration += 1
        audioSink.replace(with: nil)
        let finishedTask = task
        request = nil
        task = nil
        finishedTask?.cancel()
    }

    private func commitSegment(_ segment: String) {
        let trimmed = segment.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            committedText = joinTranscripts(committedText, trimmed)
        }
        lastPartial = ""
    }

    private func fullTranscript() -> String {
        joinTranscripts(committedText, lastPartial)
    }

    private func joinTranscripts(_ left: String, _ right: String) -> String {
        let first = left.trimmingCharacters(in: .whitespacesAndNewlines)
        let second = right.trimmingCharacters(in: .whitespacesAndNewlines)
        if first.isEmpty { return second }
        if second.isEmpty { return first }
        guard let lastScalar = first.unicodeScalars.last, let firstScalar = second.unicodeScalars.first else {
            return first + second
        }
        if isCJK(lastScalar) || isCJK(firstScalar) { return first + second }
        if CharacterSet.punctuationCharacters.contains(firstScalar) { return first + second }
        return first + " " + second
    }

    private func isCJK(_ scalar: UnicodeScalar) -> Bool {
        switch scalar.value {
        case 0x2E80...0x9FFF, 0xF900...0xFAFF, 0xFF00...0xFFEF, 0x20000...0x2FA1F:
            return true
        default:
            return false
        }
    }

    private func stopOnMain() {
        guard active, !stopping else { return }
        stopping = true
        cancelSegmentRestart()
        emit(["type": "state", "state": "processing"])
        audioSink.replace(with: nil)
        stopAudio()
        if let recordedURL = audioSink.finishRecording() {
            whisperRecordingURL = recordedURL
        }
        let hadRequest = request != nil
        request?.endAudio()
        let token = sessionToken
        if whisper.isAvailable, let audioURL = whisperRecordingURL {
            whisperPending = true
            finalTimer?.invalidate()
            finalTimer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: false) { [weak self] _ in
                guard let self, self.active, self.stopping, self.sessionToken == token else { return }
                self.whisperPending = false
                self.finishWithRefinement(text: self.fullTranscript(), preview: self.fullTranscript())
            }
            whisper.transcribe(audioURL: audioURL, locale: activeLocale) { [weak self] result in
                DispatchQueue.main.async {
                    self?.handleWhisperResult(result, token: token)
                }
            }
            return
        }
        if !hadRequest {
            finishWithRefinement(text: fullTranscript(), preview: fullTranscript())
            return
        }
        finalTimer?.invalidate()
        finalTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.finishWithRefinement(text: self.fullTranscript(), preview: self.fullTranscript())
        }
    }

    private func handleWhisperResult(_ result: Result<String, Error>, token: Int) {
        guard active, stopping, token == sessionToken else { return }
        whisperPending = false
        finalTimer?.invalidate()
        finalTimer = nil
        let fallback = fullTranscript()
        switch result {
        case .success(let text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            finishWithRefinement(text: trimmed.isEmpty ? fallback : trimmed, preview: fallback)
        case .failure:
            finishWithRefinement(text: fallback, preview: fallback)
        }
    }

    /**
     * Hand the final transcript to the optional model cleanup hook and then
     * emit the final event. A missing hook, an empty answer or a six-second
     * timeout falls back to the raw transcript so dictation never hangs.
     * 把终稿交给可选的模型校对钩子后再发出 final。没有钩子、答案为空或六秒超时
     * 都回退到原始转写，听写不会卡住。
     */
    private func finishWithRefinement(text: String, preview: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let refine, !trimmed.isEmpty else {
            finish(text: trimmed.isEmpty ? preview : trimmed)
            return
        }
        refineToken += 1
        let token = refineToken
        let session = sessionToken
        refinePending = true
        refine(trimmed, preview, activeLocale) { [weak self] refined in
            DispatchQueue.main.async {
                guard let self, self.refinePending, self.refineToken == token, self.sessionToken == session else { return }
                self.refinePending = false
                let cleaned = (refined ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                self.finish(text: cleaned.isEmpty ? trimmed : cleaned)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in
            guard let self, self.refinePending, self.refineToken == token, self.sessionToken == session else { return }
            self.refinePending = false
            self.finish(text: trimmed)
        }
    }

    private func cancelOnMain() {
        let wasActive = active || stopping
        active = false
        stopping = false
        clearSession()
        if wasActive {
            emit(["type": "state", "state": "idle"])
        }
    }

    private func finish(text: String) {
        guard active || stopping else { return }
        active = false
        stopping = false
        clearSession()
        emit(["type": "final", "text": text])
        emit(["type": "state", "state": "idle"])
    }

    private func fail(code: String, detail: String? = nil) {
        active = false
        stopping = false
        clearSession()
        var event: [String: Any] = ["type": "error", "code": code]
        if let detail, !detail.isEmpty { event["detail"] = detail }
        emit(event)
        emit(["type": "state", "state": "idle"])
    }

    private func clearSession() {
        finalTimer?.invalidate()
        finalTimer = nil
        cancelSegmentRestart()
        segmentGeneration += 1
        sessionToken += 1
        whisperPending = false
        refinePending = false
        refineToken += 1
        discardWhisperRecording()
        audioSink.replace(with: nil)
        stopAudio()
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        recognizer = nil
        lastPartial = ""
        committedText = ""
        restartAttempts = 0
        emptyFinalCount = 0
    }

    private func discardWhisperRecording() {
        if let leftover = audioSink.finishRecording() {
            try? FileManager.default.removeItem(at: leftover)
        }
        if let recorded = whisperRecordingURL {
            try? FileManager.default.removeItem(at: recorded)
        }
        whisperRecordingURL = nil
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
        restartWorkItem?.cancel()
        audioSink.replace(with: nil)
        stopAudio()
        task?.cancel()
    }
}
