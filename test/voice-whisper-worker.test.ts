/**
 * Deterministic tests for the local Whisper worker's glossary and punctuation normalization.
 *
 * 本地 Whisper worker 的术语表与标点规范化确定性测试。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const workerPath = join(root, "src", "desktop", "voice-whisper-worker.py");

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePython(): string | undefined {
  const candidates = [
    process.env.CLONE_AI_WHISPER_PYTHON,
    join(homedir(), ".cache", "clone-ai", "voice", "mlx-whisper", "bin", "python"),
    "python3",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (candidate === "python3") {
      const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
      if (!probe.error && probe.status === 0) return candidate;
      continue;
    }
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

const python = resolvePython();
const pythonSkip = python === undefined ? "python interpreter unavailable" : false;

function requirePython(): string {
  if (python === undefined) {
    throw new Error("python interpreter unavailable");
  }
  return python;
}

interface NormalizeCase {
  text: string;
  locale?: string;
  glossary?: string[];
}

const NORMALIZE_SCRIPT = `
import importlib.util
import json
import sys

worker_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("voice_whisper_worker", worker_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

payload = json.loads(sys.stdin.read())
results = []
for case in payload["cases"]:
    results.append(module.normalize_transcript(case["text"], case.get("locale", "zh-CN"), case.get("glossary")))
print(json.dumps(results, ensure_ascii=False))
`;

function runNormalize(cases: NormalizeCase[]): string[] {
  const interpreter = requirePython();
  const result = spawnSync(interpreter, ["-B", "-c", NORMALIZE_SCRIPT, workerPath], {
    input: JSON.stringify({ cases }),
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, `python failed to start: ${result.error?.message ?? ""}`);
  assert.equal(result.status, 0, `python exited with ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout) as string[];
}

interface ProtocolProbe {
  transcribe_calls: Array<Record<string, unknown>>;
  without_prompt: string;
  with_prompt: string;
  empty_prompt: string;
  main_calls: Array<{
    model_path: string;
    audio_path: string;
    locale: string;
    initial_prompt: string | null;
    glossary: string[] | null;
  }>;
  stdout_lines: Array<Record<string, unknown>>;
}

const PROTOCOL_SCRIPT = `
import importlib.util
import io
import json
import sys
import types

worker_path = sys.argv[1]
spec = importlib.util.spec_from_file_location("voice_whisper_worker", worker_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

transcribe_calls = []
def fake_mlx_transcribe(audio, **kwargs):
    transcribe_calls.append(kwargs)
    return {"text": "帮我把doc.translate的测试跑一遍,然后告诉我结果。"}

fake_module = types.ModuleType("mlx_whisper")
fake_module.transcribe = fake_mlx_transcribe
sys.modules["mlx_whisper"] = fake_module
module.load_audio = lambda path: [0.0]

without_prompt = module.transcribe("model", "audio.wav", "zh-CN")
with_prompt = module.transcribe("model", "audio.wav", "zh-CN", initial_prompt="  doc_translate  ", glossary=["my_term"])
empty_prompt = module.transcribe("model", "audio.wav", "zh-CN", initial_prompt="   ")

main_calls = []
def fake_transcribe(model_path, audio_path, locale, initial_prompt=None, glossary=None):
    main_calls.append({
        "model_path": model_path,
        "audio_path": audio_path,
        "locale": locale,
        "initial_prompt": initial_prompt,
        "glossary": glossary,
    })
    return "transcribed"

module.warm_up = lambda model_path: None
module.transcribe = fake_transcribe
sys.argv = ["voice-whisper-worker.py", "--model", "model"]
sys.stdin = io.StringIO(
    json.dumps({"id": "1", "audio": "a.wav", "locale": "zh-CN", "initial_prompt": " doc_translate ", "glossary": ["my_term", ""]}) + "\\n"
    + json.dumps({"id": "2", "audio": "b.wav", "locale": "zh-CN"}) + "\\n"
)
stdout = io.StringIO()
real_stdout = sys.stdout
sys.stdout = stdout
module.main()
sys.stdout = real_stdout
stdout_lines = [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]

print(json.dumps({
    "transcribe_calls": transcribe_calls,
    "without_prompt": without_prompt,
    "with_prompt": with_prompt,
    "empty_prompt": empty_prompt,
    "main_calls": main_calls,
    "stdout_lines": stdout_lines,
}, ensure_ascii=False))
`;

function runProtocolProbe(): ProtocolProbe {
  const interpreter = requirePython();
  const result = spawnSync(interpreter, ["-B", "-c", PROTOCOL_SCRIPT, workerPath], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, `python failed to start: ${result.error?.message ?? ""}`);
  assert.equal(result.status, 0, `python exited with ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout) as ProtocolProbe;
}

test("normalizes doc_translate variants and Chinese punctuation after a prompt", { skip: pythonSkip }, () => {
  const [output, halfWidthPeriod, sentenceBreak] = runNormalize([
    { text: "帮我把doc.translate的测试跑一遍,然后告诉我结果。" },
    { text: "帮我把doc.translate的测试跑一遍,然后告诉我结果." },
    { text: "帮我把doc.translate的测试跑一遍.然后告诉我结果。" },
  ]);
  assert.equal(output, "帮我把 doc_translate 的测试跑一遍，然后告诉我结果。");
  assert.match(output, /doc_translate/);
  assert.match(output, /，/);
  assert.doesNotMatch(output, /doc\.translate/);
  assert.equal(halfWidthPeriod, "帮我把 doc_translate 的测试跑一遍，然后告诉我结果。");
  assert.equal(sentenceBreak, "帮我把 doc_translate 的测试跑一遍。然后告诉我结果。");
});

test("restores glossary casing and separator variants", { skip: pythonSkip }, () => {
  const [output, variants, extended] = runNormalize([
    { text: "deepseek 和 github 都要看" },
    { text: "clone.ai 和 claude-code 还有 knowledge base" },
    { text: "看看 my.term 和 github", glossary: ["my_term"] },
  ]);
  assert.equal(output, "DeepSeek 和 GitHub 都要看");
  assert.match(output, /DeepSeek/);
  assert.match(output, /GitHub/);
  assert.equal(variants, "Clone AI 和 Claude Code 还有 knowledge_base");
  assert.equal(extended, "看看 my_term 和 GitHub");
});

test("leaves pure English and ordinary words untouched", { skip: pythonSkip }, () => {
  const [englishEnglish, englishChinese, ordinary] = runNormalize([
    { text: "The quick brown fox jumps over the lazy dog.", locale: "en-US" },
    { text: "The quick brown fox jumps over the lazy dog.", locale: "zh-CN" },
    { text: "I will clone a repository and check the apiary, pdfs, and githubber.", locale: "en-US" },
  ]);
  assert.equal(englishEnglish, "The quick brown fox jumps over the lazy dog.");
  assert.equal(englishChinese, "The quick brown fox jumps over the lazy dog.");
  assert.equal(ordinary, "I will clone a repository and check the apiary, pdfs, and githubber.");
});

test("adds conservative spaces between Latin tokens and CJK", { skip: pythonSkip }, () => {
  const [output, version] = runNormalize([
    { text: "我用GitHub和MCP。" },
    { text: "版本3.14的API" },
  ]);
  assert.equal(output, "我用 GitHub 和 MCP。");
  assert.equal(version, "版本3.14的 API");
});

test("passes initial_prompt and glossary through the worker protocol", { skip: pythonSkip }, () => {
  const probe = runProtocolProbe();
  assert.equal(probe.transcribe_calls.length, 3);
  assert.equal("initial_prompt" in probe.transcribe_calls[0], false);
  assert.equal(probe.transcribe_calls[1].initial_prompt, "doc_translate");
  assert.equal("initial_prompt" in probe.transcribe_calls[2], false);
  assert.equal(probe.without_prompt, "帮我把 doc_translate 的测试跑一遍，然后告诉我结果。");
  assert.equal(probe.with_prompt, "帮我把 doc_translate 的测试跑一遍，然后告诉我结果。");
  assert.equal(probe.empty_prompt, "帮我把 doc_translate 的测试跑一遍，然后告诉我结果。");
  assert.equal(probe.main_calls.length, 2);
  assert.equal(probe.main_calls[0].initial_prompt, "doc_translate");
  assert.deepEqual(probe.main_calls[0].glossary, ["my_term"]);
  assert.equal(probe.main_calls[1].initial_prompt, null);
  assert.equal(probe.main_calls[1].glossary, null);
  assert.equal(probe.stdout_lines[0].type, "ready");
  assert.equal(probe.stdout_lines[1].id, "1");
  assert.equal(probe.stdout_lines[1].ok, true);
  assert.equal(probe.stdout_lines[1].text, "transcribed");
  assert.equal(probe.stdout_lines[2].id, "2");
  assert.equal(probe.stdout_lines[2].ok, true);
});

test("Swift bridge sends an initial prompt and supports the glossary override", async () => {
  const swift = await readFile(join(root, "apps", "desktop", "macos", "voice-whisper.swift"), "utf8");
  assert.match(swift, /"initial_prompt":\s*CloneWhisperTranscriber\.initialPrompt\(for:\s*locale\)/);
  assert.match(swift, /CLONE_AI_WHISPER_GLOSSARY/);
  assert.match(swift, /doc_translate/);
  assert.match(swift, /knowledge_base/);
  assert.match(swift, /Claude Code/);
  assert.match(swift, /workbuddy/);
});
