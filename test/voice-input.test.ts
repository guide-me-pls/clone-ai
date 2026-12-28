/**
 * Composer voice-input wiring and state-machine contract.
 *
 * 输入框语音输入的接线与状态机契约测试。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("voice input is wired through the native shell, UI, locale and build", async () => {
  const [indexSource, appSource, mainSwift, voiceSwift, whisperSwift, workerScript, buildScript, devScript, localeSource] = await Promise.all([
    readFile(join(process.cwd(), "apps", "desktop", "ui", "index.html"), "utf8"),
    readFile(join(process.cwd(), "apps", "desktop", "ui", "app.js"), "utf8"),
    readFile(join(process.cwd(), "apps", "desktop", "macos", "main.swift"), "utf8"),
    readFile(join(process.cwd(), "apps", "desktop", "macos", "voice-input.swift"), "utf8"),
    readFile(join(process.cwd(), "apps", "desktop", "macos", "voice-whisper.swift"), "utf8"),
    readFile(join(process.cwd(), "src", "desktop", "voice-whisper-worker.py"), "utf8"),
    readFile(join(process.cwd(), "scripts", "build-macos-app.mjs"), "utf8"),
    readFile(join(process.cwd(), "scripts", "desktop-dev.mjs"), "utf8"),
    readFile(join(process.cwd(), "src", "desktop", "ui-locale.ts"), "utf8"),
  ]);

  assert.match(indexSource, /id="voice-input"/);
  assert.match(indexSource, /class="voice"/);
  assert.match(appSource, /startVoiceInput/);
  assert.match(appSource, /stopVoiceInput/);
  assert.match(appSource, /cancelVoiceInput/);
  assert.match(appSource, /function mergeVoiceText/);
  assert.match(mainSwift, /onVoiceEvent/);
  assert.match(mainSwift, /cloneVoice/);
  assert.match(mainSwift, /CloneVoiceInput/);
  assert.match(mainSwift, /publishVoiceEvent/);
  assert.match(voiceSwift, /AVAudioEngine/);
  assert.match(voiceSwift, /SFSpeechRecognizer/);
  assert.match(voiceSwift, /SFSpeechAudioBufferRecognitionRequest/);
  assert.match(voiceSwift, /requestAuthorization/);
  assert.match(voiceSwift, /requestAccess\(for: \.audio\)/);
  assert.match(voiceSwift, /supportsOnDeviceRecognition/);
  assert.match(voiceSwift, /audio-start-failed/);
  assert.match(voiceSwift, /CloneWhisperTranscriber/);
  assert.match(voiceSwift, /audioSink\.beginRecording\(format:/);
  assert.match(whisperSwift, /final class CloneWhisperTranscriber/);
  assert.match(whisperSwift, /voice-whisper-worker\.py/);
  assert.match(whisperSwift, /CLONE_AI_WHISPER_MODEL/);
  assert.match(workerScript, /mlx_whisper\.transcribe/);
  assert.match(workerScript, /OpenCC/);
  assert.match(workerScript, /normalize_transcript/);
  assert.match(buildScript, /voice-input\.swift/);
  assert.match(buildScript, /voice-whisper\.swift/);
  assert.match(buildScript, /-framework", "Speech"/);
  assert.match(buildScript, /NSMicrophoneUsageDescription/);
  assert.match(buildScript, /NSSpeechRecognitionUsageDescription/);
  assert.match(devScript, /voice-input\.swift/);
  assert.match(devScript, /voice-whisper\.swift/);
  assert.match(localeSource, /"voice-input": "语音输入"/);
  assert.match(localeSource, /"voice-input": "Voice input"/);
  assert.match(localeSource, /"voice-permission-denied"/);
  assert.match(localeSource, /"voice-system-service"/);
});

test("voice partial text replaces the captured range and final/cancel restore the draft", async () => {
  const appSource = await readFile(join(process.cwd(), "apps", "desktop", "ui", "app.js"), "utf8");
  const start = appSource.indexOf("function mergeVoiceText");
  const end = appSource.indexOf("const icon =", start);
  assert.ok(start >= 0 && end > start, "the voice block must exist in app.js");

  class FakeTextArea {
    value = "";
    selectionStart = 0;
    selectionEnd = 0;
    events: string[] = [];
    setSelectionRange(start: number, end: number): void {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    dispatchEvent(event: { type?: string }): boolean {
      this.events.push(String(event.type));
      return true;
    }
  }
  const query = new FakeTextArea();
  const button = {
    hidden: false,
    title: "",
    attrs: new Map<string, string>(),
    classes: new Set<string>(),
    classList: {
      toggle(name: string, value: boolean): void {
        if (value) button.classes.add(name);
        else button.classes.delete(name);
      },
    },
    setAttribute(name: string, value: string): void {
      button.attrs.set(name, value);
    },
  };
  const notices: Array<{ message: string; error: boolean }> = [];
  const calls: Array<{ name: string; value?: unknown }> = [];
  const sandbox = {
    HTMLTextAreaElement: FakeTextArea,
    Event: class {
      type: string;
      constructor(type: string) { this.type = type; }
    },
    document: { documentElement: { lang: "zh-CN" } },
    navigator: { language: "zh-CN" },
    window: {
      CloneNative: {
        startVoiceInput: (value: unknown) => calls.push({ name: "start", value }),
        stopVoiceInput: () => calls.push({ name: "stop" }),
        cancelVoiceInput: () => calls.push({ name: "cancel" }),
      },
    },
    $: (id: string) => id === "query" ? query : id === "voice-input" ? button : undefined,
    t: (key: string) => key,
    announce: (message: string, error = false) => notices.push({ message, error }),
    resizeComposer: () => undefined,
  };
  const api = runInNewContext(`(function () {
${appSource.slice(start, end)}
return { voiceInput, handleVoiceEvent, startVoiceInput, stopVoiceInput, cancelVoiceInput, mergeVoiceText };
})()`, sandbox) as {
    voiceInput: { state: string };
    handleVoiceEvent: (event: Record<string, unknown>) => void;
    startVoiceInput: () => void;
    stopVoiceInput: () => void;
    cancelVoiceInput: (options?: { restore?: boolean; announceMessage?: boolean }) => void;
    mergeVoiceText: (before: string, transcript: string, after: string) => string;
  };

  assert.equal(api.mergeVoiceText("hello", "world", ""), " world");
  assert.equal(`hello ${api.mergeVoiceText("hello ", "world", "!")}!`, "hello world !");

  query.value = "prefix  suffix";
  query.selectionStart = 7;
  query.selectionEnd = 7;
  api.startVoiceInput();
  assert.equal(api.voiceInput.state, "starting");
  assert.deepEqual(calls.at(-1), { name: "start", value: "zh-CN" });
  api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  assert.equal(api.voiceInput.state, "listening");
  api.handleVoiceEvent({ type: "partial", text: "first" });
  assert.equal(query.value, "prefix first suffix");
  api.handleVoiceEvent({ type: "partial", text: "first draft" });
  assert.equal(query.value, "prefix first draft suffix");
  api.handleVoiceEvent({ type: "final", text: "first draft" });
  assert.equal(api.voiceInput.state, "idle");
  assert.equal(query.value, "prefix first draft suffix");
  assert.deepEqual(query.events, ["input"]);

  query.value = "prefix  suffix";
  query.selectionStart = 7;
  query.selectionEnd = 7;
  api.startVoiceInput();
  api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  api.handleVoiceEvent({ type: "partial", text: "temporary" });
  api.cancelVoiceInput({ restore: true });
  assert.equal(api.voiceInput.state, "idle");
  assert.equal(query.value, "prefix  suffix");
  assert.deepEqual(calls.at(-1), { name: "cancel" });

  api.startVoiceInput();
  api.handleVoiceEvent({ type: "state", state: "listening", onDevice: false });
  assert.equal(notices.at(-1)?.message, "voice-system-service");
  api.handleVoiceEvent({ type: "error", code: "microphone-permission-denied" });
  assert.equal(api.voiceInput.state, "idle");
  assert.equal(query.value, "prefix  suffix");
  assert.equal(notices.at(-1)?.message, "voice-permission-denied");
  assert.equal(notices.at(-1)?.error, true);
});

test("empty-draft voice final auto-submits once only when voice auto-send is enabled", async () => {
  const appSource = await readFile(join(process.cwd(), "apps", "desktop", "ui", "app.js"), "utf8");
  const start = appSource.indexOf("function mergeVoiceText");
  const end = appSource.indexOf("const icon =", start);
  assert.ok(start >= 0 && end > start, "the voice block must exist in app.js");

  class FakeTextArea {
    value = "";
    selectionStart = 0;
    selectionEnd = 0;
    events: string[] = [];
    setSelectionRange(start: number, end: number): void {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    dispatchEvent(event: { type?: string }): boolean {
      this.events.push(String(event.type));
      return true;
    }
  }
  const button = {
    title: "",
    attrs: new Map<string, string>(),
    classes: new Set<string>(),
    classList: {
      toggle(name: string, value: boolean): void {
        if (value) button.classes.add(name);
        else button.classes.delete(name);
      },
    },
    setAttribute(name: string, value: string): void {
      button.attrs.set(name, value);
    },
  };
  const createHarness = (voiceAutoSend: boolean) => {
    const query = new FakeTextArea();
    const notices: Array<{ message: string; error: boolean }> = [];
    const form = { submits: 0, requestSubmit(): void { form.submits += 1; } };
    const state = { simpleExperience: { voiceAutoSend }, routing: false };
    const sandbox = {
      HTMLTextAreaElement: FakeTextArea,
      Event: class {
        type: string;
        constructor(type: string) { this.type = type; }
      },
      document: { documentElement: { lang: "zh-CN" } },
      navigator: { language: "zh-CN" },
      state,
      currentStream: () => undefined,
      window: {
        CloneNative: {
          startVoiceInput: () => undefined,
          stopVoiceInput: () => undefined,
          cancelVoiceInput: () => undefined,
        },
      },
      $: (id: string) => id === "query" ? query : id === "voice-input" ? button : id === "request-form" ? form : undefined,
      t: (key: string) => key,
      announce: (message: string, error = false) => notices.push({ message, error }),
      resizeComposer: () => undefined,
    };
    const api = runInNewContext(`(function () {
${appSource.slice(start, end)}
return { voiceInput, handleVoiceEvent, startVoiceInput, cancelVoiceInput };
})()`, sandbox) as {
      voiceInput: { state: string; autoSend: boolean; submitting: boolean };
      handleVoiceEvent: (event: Record<string, unknown>) => void;
      startVoiceInput: () => void;
      cancelVoiceInput: (options?: { restore?: boolean; announceMessage?: boolean }) => void;
    };
    return { api, query, form, notices, state };
  };

  const enabled = createHarness(true);
  enabled.api.startVoiceInput();
  enabled.api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  enabled.api.handleVoiceEvent({ type: "partial", text: "帮我写一段介绍" });
  assert.equal(enabled.query.value, "帮我写一段介绍");
  enabled.api.handleVoiceEvent({ type: "final", text: "帮我写一段介绍" });
  assert.equal(enabled.query.value, "帮我写一段介绍");
  assert.equal(enabled.form.submits, 1, "empty-draft final should submit once");
  assert.equal(enabled.api.voiceInput.state, "idle");
  enabled.api.handleVoiceEvent({ type: "final", text: "帮我写一段介绍" });
  assert.equal(enabled.form.submits, 1, "a duplicate final event must not submit twice");

  const disabled = createHarness(false);
  disabled.api.startVoiceInput();
  disabled.api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  disabled.api.handleVoiceEvent({ type: "final", text: "先放在输入框" });
  assert.equal(disabled.query.value, "先放在输入框");
  assert.equal(disabled.form.submits, 0, "auto-send off should leave the final text in the composer");

  const prefilled = createHarness(true);
  prefilled.query.value = "已有的草稿";
  prefilled.query.selectionStart = prefilled.query.value.length;
  prefilled.query.selectionEnd = prefilled.query.value.length;
  prefilled.api.startVoiceInput();
  prefilled.api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  prefilled.api.handleVoiceEvent({ type: "final", text: "补充" });
  assert.equal(prefilled.query.value, "已有的草稿 补充");
  assert.equal(prefilled.form.submits, 0, "a non-empty draft should never auto-send");

  const empty = createHarness(true);
  empty.api.startVoiceInput();
  empty.api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  empty.api.handleVoiceEvent({ type: "partial", text: "临时内容" });
  empty.api.handleVoiceEvent({ type: "final", text: "   " });
  assert.equal(empty.query.value, "");
  assert.equal(empty.form.submits, 0, "an empty final transcript should not submit");
  assert.equal(empty.notices.at(-1)?.message, "voice-empty");

  const failed = createHarness(true);
  failed.api.startVoiceInput();
  failed.api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  failed.api.handleVoiceEvent({ type: "error", code: "microphone-permission-denied" });
  assert.equal(failed.form.submits, 0, "a recognition error should not submit");

  const cancelled = createHarness(true);
  cancelled.api.startVoiceInput();
  cancelled.api.handleVoiceEvent({ type: "state", state: "listening", onDevice: true });
  cancelled.api.cancelVoiceInput({ restore: true });
  cancelled.api.handleVoiceEvent({ type: "final", text: "不应发送" });
  assert.equal(cancelled.form.submits, 0, "a cancelled recording should ignore its late final event");
});

test("submitting while recording respects the auto-send preference", async () => {
  const appSource = await readFile(join(process.cwd(), "apps", "desktop", "ui", "app.js"), "utf8");
  const submit = appSource.slice(appSource.indexOf('$("request-form").addEventListener("submit"'), appSource.indexOf('$("composer-choice-trigger")?.addEventListener'));
  assert.match(submit, /voiceInput\.autoSend = voiceInput\.emptyDraft && state\.simpleExperience\?\.voiceAutoSend !== false/);
});

test("native dictation stays active across premature final results and transient errors", async () => {
  const voiceSwift = await readFile(join(process.cwd(), "apps", "desktop", "macos", "voice-input.swift"), "utf8");
  assert.match(voiceSwift, /final class VoiceAudioSink/);
  assert.match(voiceSwift, /audioSink\.replace\(with: nextRequest\)/);
  assert.match(voiceSwift, /func scheduleSegmentRestart/);
  assert.match(voiceSwift, /func handleRecognitionError/);
  assert.doesNotMatch(voiceSwift, /withTimeInterval:\s*120/);

  const handleStart = voiceSwift.indexOf("private func handleResult");
  const handleEnd = voiceSwift.indexOf("private func stopOnMain", handleStart);
  assert.ok(handleStart >= 0 && handleEnd > handleStart, "handleResult must exist before stopOnMain");
  const handleResult = voiceSwift.slice(handleStart, handleEnd);
  assert.match(handleResult, /if result\.isFinal \{/);
  assert.match(handleResult, /if stopping \{[\s\S]*?finishWithRefinement\(text: fullTranscript\(\), preview: fullTranscript\(\)\)[\s\S]*?\} else \{/);
  assert.match(handleResult, /let finalSegment = segment\.isEmpty \? lastPartial : segment/);
  assert.match(handleResult, /commitSegment\(finalSegment\)[\s\S]*?scheduleSegmentRestart\(/);
  assert.match(handleResult, /if let error \{[\s\S]*?if stopping \{[\s\S]*?finishWithRefinement\(text: fullTranscript\(\), preview: fullTranscript\(\)\)[\s\S]*?handleRecognitionError\(error\)/);
  assert.doesNotMatch(handleResult, /if result\.isFinal \{\s*finish\(/);
  assert.doesNotMatch(handleResult, /if error, active \{\s*if stopping \{\s*finish\(text: lastPartial\)\s*\} else \{\s*fail\(/);
});

test("background refresh of the same conversation does not cancel active dictation", async () => {
  const appSource = await readFile(join(process.cwd(), "apps", "desktop", "ui", "app.js"), "utf8");
  const start = appSource.indexOf("async function selectSession");
  const end = appSource.indexOf("function computerUseLabel", start);
  assert.ok(start >= 0 && end > start, "selectSession must exist before computerUseLabel");
  const selectSession = appSource.slice(start, end);
  assert.match(selectSession, /voiceInput\.state !== "idle" && state\.selectedId !== id/);
  assert.ok(
    selectSession.indexOf("voiceInput.state !== \"idle\"") < selectSession.indexOf("state.selectedId = id"),
    "the same-conversation guard must run before selectedId is assigned",
  );
});

test("native voice records local audio and replaces the final transcript with high-accuracy Whisper output", async () => {
  const voiceSwift = await readFile(join(process.cwd(), "apps", "desktop", "macos", "voice-input.swift"), "utf8");
  assert.match(voiceSwift, /private let whisper = CloneWhisperTranscriber\(\)/);
  assert.match(voiceSwift, /whisper\.prepare\(\)/);
  assert.match(voiceSwift, /whisperRecordingURL = audioSink\.beginRecording\(format: format\)/);
  assert.match(voiceSwift, /if whisper\.isAvailable, let audioURL = whisperRecordingURL \{/);
  assert.match(voiceSwift, /whisper\.transcribe\(audioURL: audioURL, locale: activeLocale\)/);
  assert.match(voiceSwift, /if !whisperPending \{\s*finishWithRefinement\(text: fullTranscript\(\), preview: fullTranscript\(\)\)/);
  assert.match(voiceSwift, /private func handleWhisperResult/);
  assert.match(voiceSwift, /private func discardWhisperRecording/);
  assert.match(voiceSwift, /withTimeInterval: 30\.0/);
});
