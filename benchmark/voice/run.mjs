#!/usr/bin/env node
/**
 * Deterministic, zero-model-API voice-input eval for the macOS dictation
 * pipeline (SFSpeechRecognizer preview + local MLX Whisper final pass).
 *
 * It synthesizes each manifest utterance locally with `say` + `afconvert`,
 * sends the WAV to the persistent worker (src/desktop/voice-whisper-worker.py),
 * scores the transcript with benchmark/voice/score.mjs, and writes a result
 * JSON without raw audio.
 *
 * Usage:
 *   node --experimental-strip-types benchmark/voice/run.mjs --variant baseline --out benchmark/results/voice-baseline.json
 *   node --experimental-strip-types benchmark/voice/run.mjs --variant prompt --out benchmark/results/voice-prompt.json --baseline benchmark/results/voice-baseline.json
 *   node --experimental-strip-types benchmark/voice/run.mjs --variant baseline --limit 5
 *   node --experimental-strip-types benchmark/voice/run.mjs --variant baseline --only zh-doc-translate-pdf
 *
 * `--variant prompt` adds an `initial_prompt` field built from
 * benchmark/voice/glossary.json. Until the worker accepts that field, the
 * prompt variant measures the same behavior as baseline.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { absoluteAcceptance, pairedSummary, scoreCase, summarizeCases } from "./score.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const DEFAULT_MODEL = "/Users/qihoo/.cache/clone-ai/models/whisper-large-v3-turbo";
const DEFAULT_PYTHON = "/Users/qihoo/.cache/clone-ai/voice/mlx-whisper/bin/python";
const DEFAULT_WORKER = join(repoRoot, "src/desktop/voice-whisper-worker.py");

const HELP = `Usage: node --experimental-strip-types benchmark/voice/run.mjs [options]

Options:
  --variant baseline|prompt   baseline: plain request; prompt: adds initial_prompt from glossary.json
  --out <json>                result path (default: benchmark/results/voice-<variant>.json)
  --limit <N>                 run only the first N selected cases
  --only <id[,id...]>         run only the listed manifest case ids
  --baseline <json>           load a baseline result and include a paired summary
  --model <path>              local Whisper model path (default: ${DEFAULT_MODEL})
  --python <path>             mlx-whisper venv python (default: ${DEFAULT_PYTHON})
  --worker <path>             worker script (default: src/desktop/voice-whisper-worker.py)
  --timeout-ms <ms>           per-request timeout (default: 30000)
  --startup-timeout-ms <ms>   worker warm-up timeout (default: 120000)
  --keep-audio                keep the temporary WAV/AIFF directory
  --help                      show this help
`;

function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:=@+-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

function parseArgs(argv) {
  const args = {
    variant: "baseline",
    out: null,
    limit: null,
    only: [],
    baseline: null,
    model: process.env.CLONE_AI_VOICE_MODEL || DEFAULT_MODEL,
    python: process.env.CLONE_AI_VOICE_PYTHON || DEFAULT_PYTHON,
    worker: DEFAULT_WORKER,
    timeoutMs: 30000,
    startupTimeoutMs: 120000,
    keepAudio: false,
    help: false,
  };

  const nextValue = (flag, index) => {
    if (index + 1 >= argv.length) throw new Error(`${flag} requires a value`);
    return argv[index + 1];
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case "--variant":
        args.variant = nextValue(flag, index);
        index += 1;
        break;
      case "--out":
        args.out = nextValue(flag, index);
        index += 1;
        break;
      case "--limit":
        args.limit = Number(nextValue(flag, index));
        index += 1;
        break;
      case "--only":
        args.only = nextValue(flag, index)
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        index += 1;
        break;
      case "--baseline":
        args.baseline = nextValue(flag, index);
        index += 1;
        break;
      case "--model":
        args.model = nextValue(flag, index);
        index += 1;
        break;
      case "--python":
        args.python = nextValue(flag, index);
        index += 1;
        break;
      case "--worker":
        args.worker = nextValue(flag, index);
        index += 1;
        break;
      case "--timeout-ms":
        args.timeoutMs = Number(nextValue(flag, index));
        index += 1;
        break;
      case "--startup-timeout-ms":
        args.startupTimeoutMs = Number(nextValue(flag, index));
        index += 1;
        break;
      case "--keep-audio":
        args.keepAudio = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }

  if (!["baseline", "prompt"].includes(args.variant)) {
    throw new Error(`--variant must be baseline or prompt, got ${args.variant}`);
  }
  if (args.limit !== null && (!Number.isInteger(args.limit) || args.limit <= 0)) {
    throw new Error(`--limit must be a positive integer, got ${args.limit}`);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive number, got ${args.timeoutMs}`);
  }
  if (!Number.isFinite(args.startupTimeoutMs) || args.startupTimeoutMs <= 0) {
    throw new Error(`--startup-timeout-ms must be a positive number, got ${args.startupTimeoutMs}`);
  }
  return args;
}

class WhisperWorker {
  constructor({ python, workerPath, modelPath, startupTimeoutMs, requestTimeoutMs }) {
    this.python = python;
    this.workerPath = workerPath;
    this.modelPath = modelPath;
    this.startupTimeoutMs = startupTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.proc = null;
    this.rl = null;
    this.pending = new Map();
    this.stderr = "";
    this.exitInfo = null;
    this.warmupMs = null;
    this.starting = null;
    this.spawnCount = 0;
  }

  isRunning() {
    return Boolean(this.proc) && !this.exitInfo;
  }

  async start() {
    if (this.isRunning()) return this.warmupMs;
    if (this.starting) return this.starting;
    this.starting = this.#startInternal();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async #startInternal() {
    this.cleanup();
    this.stderr = "";
    this.exitInfo = null;
    this.spawnCount += 1;
    const startedAt = Date.now();
    const proc = spawn(this.python, [this.workerPath, "--model", this.modelPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    let readyResolve;
    let readyReject;
    const readyPromise = new Promise((resolvePromise, rejectPromise) => {
      readyResolve = resolvePromise;
      readyReject = rejectPromise;
    });
    const failAll = (error) => {
      readyReject(error);
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    };
    proc.on("error", (error) => {
      this.exitInfo = { error };
      failAll(error);
    });
    proc.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      const tail = this.stderr.trim().slice(-600);
      failAll(
        new Error(`worker exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`),
      );
    });

    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (message.type === "ready") {
        readyResolve();
        return;
      }
      if (message.type === "fatal") {
        readyReject(new Error(`worker fatal: ${message.error}`));
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    });

    const timer = setTimeout(() => {
      readyReject(new Error(`worker startup timeout after ${this.startupTimeoutMs}ms`));
    }, this.startupTimeoutMs);
    try {
      await readyPromise;
      clearTimeout(timer);
      this.warmupMs = Date.now() - startedAt;
      return this.warmupMs;
    } catch (error) {
      clearTimeout(timer);
      this.kill();
      throw error;
    }
  }

  async transcribe({ id, audio, locale, initialPrompt }) {
    await this.start();
    if (!this.isRunning()) throw new Error("worker is not running");
    const request = { id, audio, locale };
    if (initialPrompt) request.initial_prompt = initialPrompt;
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`request timeout after ${this.requestTimeoutMs}ms`);
        error.timeout = true;
        rejectPromise(error);
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.proc.stdin.write(`${JSON.stringify(request)}\n`, (error) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(error);
      });
    });
  }

  async shutdown() {
    if (!this.isRunning()) {
      this.cleanup();
      return;
    }
    const proc = this.proc;
    await new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
        resolvePromise();
      }, 3000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      try {
        proc.stdin.write(`${JSON.stringify({ action: "shutdown" })}\n`);
      } catch {
        clearTimeout(timer);
        resolvePromise();
      }
    });
    this.cleanup();
  }

  kill() {
    if (this.proc && !this.exitInfo) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    this.cleanup();
  }

  cleanup() {
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    this.proc = null;
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
  }
}

async function synthesizeCase(caseDef, tempDir) {
  const aiffPath = join(tempDir, `${caseDef.id}.aiff`);
  const wavPath = join(tempDir, `${caseDef.id}.wav`);
  await execFileAsync("say", ["-v", caseDef.voice, "-o", aiffPath, caseDef.text], {
    timeout: 30000,
    maxBuffer: 1024 * 1024,
  });
  await execFileAsync(
    "afconvert",
    ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiffPath, wavPath],
    { timeout: 30000, maxBuffer: 1024 * 1024 },
  );
  const info = await stat(wavPath);
  if (info.size < 1000) {
    throw new Error(
      `say produced empty audio (${info.size} bytes); on macOS run outside the sandbox or with escalation`,
    );
  }
  return wavPath;
}

function buildInitialPrompt(glossary, locale) {
  const template =
    locale === "en-US"
      ? glossary.promptTemplateEn
      : locale === "mixed"
        ? glossary.promptTemplateMixed || glossary.promptTemplate
        : glossary.promptTemplate;
  const separator = locale === "en-US" ? ", " : glossary.termSeparator || "、";
  return String(template).replace("{terms}", glossary.terms.join(separator));
}

/**
 * "mixed" is an eval category, not a locale the worker understands: a Chinese
 * user mixing English terms still dictates with the zh-CN locale, so the
 * worker gets zh-CN (forced Chinese decoding + t2s normalization).
 */
function workerLocaleFor(caseDef) {
  return caseDef.locale === "mixed" ? "zh-CN" : caseDef.locale;
}

function formatPercent(rate) {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "-";
  return `${(rate * 100).toFixed(2)}%`;
}

function padCell(value, width) {
  const text = String(value);
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

function printSummary(result) {
  const { summary, cases } = result;
  console.log(
    `Voice eval — variant=${result.variant} · ${summary.okCases}/${summary.cases} cases ok · model=${result.model}`,
  );
  console.log(
    `${padCell("id", 30)} ${padCell("locale", 8)} ${padCell("CER%", 8)} ${padCell("WER%", 8)} ${padCell("terms", 7)} ${padCell("viol", 5)} ${padCell("ms", 7)} status`,
  );
  for (const item of cases) {
    const status = item.ok
      ? "ok"
      : item.timeout
        ? "timeout"
        : item.crash
          ? "crash"
          : `error: ${item.error ?? "unknown"}`;
    console.log(
      `${padCell(item.id, 30)} ${padCell(item.locale, 8)} ${padCell(formatPercent(item.cer), 8)} ${padCell(formatPercent(item.wer), 8)} ${padCell(`${item.termHits}/${item.termExpected}`, 7)} ${padCell(item.formatViolations ?? 0, 5)} ${padCell(item.elapsedMs ?? "-", 7)} ${status}`,
    );
  }
  console.log("");
  console.log(
    `Overall: CER zh=${formatPercent(summary.zhCer)} mixed=${formatPercent(summary.mixedCer)} all=${formatPercent(summary.overallCer)} · WER en=${formatPercent(summary.enWer)}`,
  );
  console.log(
    `Technical terms: ${summary.termHits}/${summary.termExpected} (${formatPercent(summary.termHitRate)}) · format violations: ${summary.formatViolations}`,
  );
  console.log(
    `Warm latency: p50=${summary.warmP50Ms ?? "-"}ms p95=${summary.warmP95Ms ?? "-"}ms mean=${summary.warmMeanMs ?? "-"}ms · warm-up=${summary.warmupMs ?? "-"}ms · spawns=${result.config.workerSpawns}`,
  );
  console.log(
    `Failures: timeouts=${summary.timeouts} crashes=${summary.crashes} errors=${summary.errors}`,
  );
  const acceptance = result.acceptance;
  console.log(
    `Acceptance (absolute): ${acceptance.pass ? "PASS" : "FAIL"}${acceptance.failed.length ? ` (failed: ${acceptance.failed.join(", ")})` : ""}`,
  );
  if (result.paired) {
    console.log(
      `Paired vs baseline: ${result.paired.pass ? "PASS" : "FAIL"}${result.paired.failed.length ? ` (failed: ${result.paired.failed.join(", ")})` : ""}`,
    );
    console.log(
      `  Δ termHit=${result.paired.deltas.termHitRate.deltaPp >= 0 ? "+" : ""}${result.paired.deltas.termHitRate.deltaPp}pp · Δ zhCER=${result.paired.deltas.zhCer.deltaPp >= 0 ? "+" : ""}${result.paired.deltas.zhCer.deltaPp}pp · Δ enWER=${result.paired.deltas.enWer.deltaPp >= 0 ? "+" : ""}${result.paired.deltas.enWer.deltaPp}pp · Δ violations=${result.paired.deltas.formatViolations.delta}`,
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const manifestPath = join(here, "manifest.json");
  const glossaryPath = join(here, "glossary.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const glossary = JSON.parse(await readFile(glossaryPath, "utf8"));

  if (!existsSync(args.python)) throw new Error(`mlx-whisper python not found: ${args.python}`);
  if (!existsSync(args.worker)) throw new Error(`worker script not found: ${args.worker}`);
  if (!existsSync(args.model)) throw new Error(`Whisper model not found: ${args.model}`);

  let selected = manifest.cases;
  if (args.only.length > 0) {
    const known = new Set(manifest.cases.map((item) => item.id));
    const unknown = args.only.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`Unknown case id(s): ${unknown.join(", ")}`);
    const wanted = new Set(args.only);
    selected = selected.filter((item) => wanted.has(item.id));
  }
  if (args.limit !== null) selected = selected.slice(0, args.limit);
  if (selected.length === 0) throw new Error("No cases selected");

  const baselineResult = args.baseline
    ? JSON.parse(await readFile(resolve(process.cwd(), args.baseline), "utf8"))
    : null;

  const outPath = resolve(
    process.cwd(),
    args.out ?? join("benchmark", "results", `voice-${args.variant}.json`),
  );

  const tempDir = await mkdtemp(join(tmpdir(), "clone-ai-voice-eval-"));
  const worker = new WhisperWorker({
    python: args.python,
    workerPath: args.worker,
    modelPath: args.model,
    startupTimeoutMs: args.startupTimeoutMs,
    requestTimeoutMs: args.timeoutMs,
  });

  const results = [];
  let timeouts = 0;
  let crashes = 0;
  let errors = 0;
  let initialWarmupMs = null;

  try {
    for (const caseDef of selected) {
      const base = {
        id: caseDef.id,
        locale: caseDef.locale,
        workerLocale: workerLocaleFor(caseDef),
        voice: caseDef.voice,
        bucket: caseDef.bucket,
        difficulty: caseDef.difficulty,
        provenance: caseDef.provenance,
        ref: caseDef.ref,
        terms: caseDef.terms,
        ok: false,
        timeout: false,
        crash: false,
        error: null,
        output: "",
        elapsedMs: null,
        wallMs: null,
      };

      let audioPath;
      try {
        audioPath = await synthesizeCase(caseDef, tempDir);
      } catch (error) {
        errors += 1;
        base.error = `synthesis: ${error.message}`;
        results.push({ ...base, ...scoreCase(caseDef, "") });
        continue;
      }

      const initialPrompt =
        args.variant === "prompt" ? buildInitialPrompt(glossary, caseDef.locale) : undefined;
      const startedAt = performance.now();
      try {
        const warmup = await worker.start();
        if (initialWarmupMs === null) initialWarmupMs = warmup;
        const response = await worker.transcribe({
          id: caseDef.id,
          audio: audioPath,
          locale: workerLocaleFor(caseDef),
          initialPrompt,
        });
        base.wallMs = Math.round(performance.now() - startedAt);
        if (!response.ok) {
          errors += 1;
          base.error = `worker: ${response.error ?? "ok=false"}`;
          results.push({ ...base, ...scoreCase(caseDef, "") });
          continue;
        }
        base.ok = true;
        base.output = String(response.text ?? "");
        base.elapsedMs = Number.isFinite(response.elapsedMs) ? response.elapsedMs : null;
        results.push({ ...base, ...scoreCase(caseDef, base.output) });
      } catch (error) {
        base.wallMs = Math.round(performance.now() - startedAt);
        if (error.timeout) {
          timeouts += 1;
          base.timeout = true;
          base.error = error.message;
        } else {
          crashes += 1;
          base.crash = true;
          base.error = error.message;
        }
        results.push({ ...base, ...scoreCase(caseDef, "") });
        worker.kill();
      }
    }
  } finally {
    await worker.shutdown();
    if (!args.keepAudio) await rm(tempDir, { recursive: true, force: true });
  }

  const summary = summarizeCases(results, {
    warmupMs: initialWarmupMs,
    timeouts,
    crashes,
    errors,
  });
  const acceptance = absoluteAcceptance(summary);

  const command = [
    "node",
    "--experimental-strip-types",
    "benchmark/voice/run.mjs",
    ...process.argv.slice(2).map(shellQuote),
  ].join(" ");

  const result = {
    kind: "voice-input-eval",
    date: new Date().toISOString(),
    variant: args.variant,
    command,
    provider: "none",
    model: "whisper-large-v3-turbo (local MLX Whisper)",
    machine: `${os.platform()} ${os.release()} ${os.arch()} · ${os.cpus().length} cores · ${Math.round(os.totalmem() / 1e9)} GB RAM · Node ${process.version}`,
    manifest: {
      name: manifest.name,
      version: manifest.version,
      split: manifest.split,
      source: manifest.source,
      caseCount: manifest.cases.length,
      selectedCount: selected.length,
      ids: selected.map((item) => item.id),
    },
    config: {
      variant: args.variant,
      python: args.python,
      worker: args.worker,
      modelPath: args.model,
      glossaryVersion: glossary.version,
      glossaryTerms: glossary.terms,
      initialPromptByLocale:
        args.variant === "prompt"
          ? Object.fromEntries(
              [...new Set(selected.map((item) => item.locale))].map((locale) => [
                locale,
                buildInitialPrompt(glossary, locale),
              ]),
            )
          : null,
      timeoutMs: args.timeoutMs,
      startupTimeoutMs: args.startupTimeoutMs,
      workerSpawns: worker.spawnCount,
    },
    summary,
    acceptance,
    cases: results,
  };
  if (baselineResult) {
    result.paired = pairedSummary(baselineResult, result);
  }

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");

  printSummary(result);
  console.log(`Result: ${outPath}`);
  if (args.keepAudio) console.log(`Audio kept in: ${tempDir}`);

  return timeouts === 0 && crashes === 0 && errors === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`voice eval failed: ${error.message}`);
    process.exitCode = 1;
  });
