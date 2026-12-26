#!/usr/bin/env node
/**
 * Optional local high-accuracy voice model installer for macOS dictation.
 * 可选的 macOS 高精度本地语音模型安装脚本。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const home = homedir();
const cacheRoot = join(home, ".cache", "clone-ai");
const venv = resolve(process.env.CLONE_AI_WHISPER_VENV ?? join(cacheRoot, "voice", "mlx-whisper"));
const modelDir = resolve(process.env.CLONE_AI_WHISPER_MODEL_DIR ?? join(cacheRoot, "models", "whisper-large-v3-turbo"));
const indexURL = process.env.CLONE_AI_PIP_INDEX_URL ?? "https://pypi.tuna.tsinghua.edu.cn/simple";
const repo = "mlx-community/whisper-large-v3-turbo";
const files = [
  {
    name: "config.json",
    sha256: "b34fc29e4e11e0a25e812775dd67f4dd16fc2c8eb43d28ae25ff7d660ecb6379",
  },
  {
    name: "weights.safetensors",
    sha256: "951ed3fc1203e6a62467abb2144a96ce7eafca8fa77e3704fdb8635ff3e7f8a6",
  },
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

function hasCommand(command) {
  return spawnSync("which", [command], { stdio: "ignore" }).status === 0;
}

async function sha256(file) {
  const hash = createHash("sha256");
  await new Promise((resolvePromise, reject) => {
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", resolvePromise);
  });
  return hash.digest("hex");
}

function installRuntime() {
  const python = join(venv, "bin", "python");
  if (!existsSync(python)) {
    const basePython = process.env.CLONE_AI_VOICE_PYTHON
      ?? ["/Library/Frameworks/Python.framework/Versions/3.12/bin/python3", "/opt/homebrew/bin/python3", "python3"]
        .find((candidate) => candidate === "python3" || existsSync(candidate))
      ?? "python3";
    mkdirSync(join(cacheRoot, "voice"), { recursive: true });
    if (hasCommand("uv")) {
      run("uv", ["venv", "--python", basePython, venv]);
    } else {
      run(basePython, ["-m", "venv", venv]);
    }
  }
  const packages = ["mlx-whisper", "soundfile", "opencc-python-reimplemented"];
  if (hasCommand("uv")) {
    run("uv", ["pip", "install", "--index-url", indexURL, "--python", python, ...packages]);
  } else {
    run(python, ["-m", "pip", "install", "--index-url", indexURL, ...packages]);
  }
}

async function downloadModel() {
  mkdirSync(modelDir, { recursive: true });
  for (const file of files) {
    const destination = join(modelDir, file.name);
    const partial = `${destination}.part`;
    const url = `https://www.modelscope.cn/models/${repo}/resolve/master/${file.name}`;
    if (!existsSync(destination) || statSync(destination).size === 0) {
      run("curl", [
        "-fL",
        "--retry", "8",
        "--retry-delay", "2",
        "--retry-all-errors",
        "-C", "-",
        "-o", partial,
        url,
      ]);
      renameSync(partial, destination);
    }
    if (await sha256(destination) !== file.sha256) {
      if (existsSync(partial)) unlinkSync(partial);
      throw new Error(`Checksum mismatch for ${file.name}; remove ${destination} and rerun the installer.`);
    }
  }
}

installRuntime();
await downloadModel();
console.log(`Voice runtime: ${join(venv, "bin", "python")}`);
console.log(`Voice model:   ${modelDir}`);
console.log("Restart Clone AI to use local high-accuracy Whisper final transcripts.");
