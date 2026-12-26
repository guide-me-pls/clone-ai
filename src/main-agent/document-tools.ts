/**
 * Optional local adapters for document parsing.
 *
 * Every adapter runs an allowlisted executable with argv (never a shell),
 * bounded stdin/stdout, a hard timeout, and an isolated temporary directory
 * that is removed before returning. No owner document is sent over the network.
 *
 * 文档解析的可选本机适配器。
 *
 * 每个适配器都用 argv 运行白名单可执行文件（绝不经过 shell），限制 stdin/stdout
 * 大小与硬超时，并使用返回前即清理的隔离临时目录。所有者文档不会经网络发送。
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PROCESS_OUTPUT_BYTES = 4_000_000;

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve an optional binary from an explicit override, PATH, or common macOS
 * package-manager locations. A GUI-launched app often has a tiny PATH.
 * 从显式覆盖、PATH 或常见 macOS 包管理器目录解析可选程序；GUI 启动的 App 的 PATH 往往很短。
 */
export function resolveOptionalBinary(
  env: NodeJS.ProcessEnv,
  envName: string,
  names: readonly string[],
  extraCandidates: readonly string[] = [],
): string | undefined {
  const configured = env[envName]?.trim();
  if (configured !== undefined && configured.length > 0) {
    return isExecutable(configured) ? configured : undefined;
  }
  const directories = [
    ...extraCandidates,
    ...(env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    "/usr/bin",
  ];
  for (const name of names) {
    for (const directory of directories) {
      const candidate = join(directory, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface ProcessResult {
  stdout: Buffer;
  stderr: Buffer;
  code: number;
}

export interface ProcessOptions {
  input?: Buffer;
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  detached?: boolean;
}

/**
 * Run one executable directly with bounded I/O. A timeout kills the whole
 * process group when detached, so a converter cannot leave a worker behind.
 * 直接用受限 I/O 运行一个可执行文件。超时会杀掉整个进程组（若已分离），避免转换器留下子进程。
 */
export function runDocumentProcess(command: string, args: readonly string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_PROCESS_OUTPUT_BYTES;
  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: options.detached === true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    const kill = (): void => {
      try {
        if (options.detached === true && process.platform !== "win32" && child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // The process may already have exited. 进程可能已经退出。
      }
    };
    const finish = (error?: Error, code = -1): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) reject(error);
      else resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code });
    };
    const timer = setTimeout(() => {
      kill();
      finish(new Error(`${command} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const collect = (target: Buffer[], chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        kill();
        finish(new Error(`${command} produced too much output`));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(undefined, code ?? -1));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? Buffer.alloc(0));
  });
}

function formatPdfPages(raw: string): string {
  const pages = raw.replace(/\r\n?/g, "\n").split("\f");
  while (pages.length > 0 && pages[pages.length - 1]!.trim().length === 0) pages.pop();
  return pages
    .map((page, index) => {
      const text = page.replace(/[ \t]+\n/g, "\n").trim();
      return text.length === 0 ? `[Page ${index + 1}]` : `[Page ${index + 1}]\n${text}`;
    })
    .join("\n\n");
}

/**
 * Poppler's layout mode preserves columns and tables better than raw PDF
 * content order. It is optional: callers fall back to the built-in PDF reader.
 * Poppler 的 layout 模式比原始 PDF 内容流顺序更能保留分栏与表格；它是可选的，调用方会回退到内置读取器。
 */
export interface PdfLayoutResult {
  text: string;
  pages?: number;
}

export async function extractPdfLayoutWithPoppler(
  bytes: Buffer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PdfLayoutResult | undefined> {
  const binary = resolveOptionalBinary(env, "CLONE_AI_PDFTOTEXT_BIN", ["pdftotext"]);
  if (binary === undefined) return undefined;
  try {
    const result = await runDocumentProcess(binary, ["-layout", "-enc", "UTF-8", "-l", "300", "-", "-"], {
      input: bytes,
      timeoutMs: 30_000,
      maxOutputBytes: 4_000_000,
    });
    if (result.code !== 0) return undefined;
    const text = formatPdfPages(result.stdout.toString("utf8"));
    if (text.trim().length === 0) return undefined;
    let pages: number | undefined;
    const infoBinary = resolveOptionalBinary(env, "CLONE_AI_PDFINFO_BIN", ["pdfinfo"]);
    if (infoBinary !== undefined) {
      try {
        const info = await runDocumentProcess(infoBinary, ["-"], { input: bytes, timeoutMs: 10_000, maxOutputBytes: 100_000 });
        if (info.code === 0) {
          const match = /^Pages:\s+(\d+)/m.exec(info.stdout.toString("utf8"));
          if (match !== null) pages = Number(match[1]);
        }
      } catch {
        pages = undefined;
      }
    }
    return { text, ...(pages === undefined ? {} : { pages }) };
  } catch {
    return undefined;
  }
}

async function withTempDirectory<T>(prefix: string, action: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    await chmod(directory, 0o700);
    return await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * OCR one image with Tesseract when the native Vision helper is unavailable.
 * 原生 Vision 助手不可用时，用 Tesseract 识别单张图片。
 */
export async function ocrImageWithTesseract(
  bytes: Buffer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const binary = resolveOptionalBinary(env, "CLONE_AI_TESSERACT_BIN", ["tesseract"]);
  if (binary === undefined) return undefined;
  try {
    return await withTempDirectory("clone-ai-ocr-", async (directory) => {
      const input = join(directory, "input.image");
      await writeFile(input, bytes, { mode: 0o600 });
      const languages = env.CLONE_AI_TESSERACT_LANGS?.trim();
      const args = [input, "stdout", "--psm", "6", ...(languages === undefined || languages.length === 0 ? [] : ["-l", languages])];
      const result = await runDocumentProcess(binary, args, {
        timeoutMs: 45_000,
        maxOutputBytes: 2_000_000,
        cwd: directory,
      });
      if (result.code !== 0) return undefined;
      const text = result.stdout.toString("utf8").trim();
      return text.length === 0 ? undefined : text;
    });
  } catch {
    return undefined;
  }
}

/**
 * Convert a legacy Office container to an OOXML container through a headless
 * LibreOffice instance with a throwaway profile. Macros are never executed by
 * our readers; only the converted package XML is inspected.
 * 通过使用一次性 profile 的无头 LibreOffice 把旧式 Office 容器转为 OOXML；读取器不执行宏，只检查转换后的包 XML。
 */
export async function convertWithLibreOffice(
  bytes: Buffer,
  inputExtension: string,
  outputExtension: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer | undefined> {
  const binary = resolveOptionalBinary(env, "CLONE_AI_SOFFICE_BIN", ["soffice", "libreoffice"]);
  if (binary === undefined) return undefined;
  try {
    return await withTempDirectory("clone-ai-office-", async (directory) => {
      const profile = await mkdtemp(join(directory, "profile-"));
      const out = join(directory, "out");
      await mkdir(out, { recursive: true });
      await writeFile(join(directory, "input." + inputExtension), bytes, { mode: 0o600 });
      const result = await runDocumentProcess(binary, [
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--nodefault",
        "--nofirststartwizard",
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        "--convert-to",
        outputExtension,
        "--outdir",
        out,
        join(directory, "input." + inputExtension),
      ], {
        timeoutMs: 60_000,
        maxOutputBytes: 200_000,
        cwd: directory,
        detached: true,
        env: {
          PATH: env.PATH ?? "",
          HOME: directory,
          TMPDIR: directory,
          LANG: env.LANG ?? "C.UTF-8",
        },
      });
      if (result.code !== 0) return undefined;
      let files: string[];
      try {
        files = await readdir(out);
      } catch {
        return undefined;
      }
      const produced = files.find((name) => name.toLowerCase().endsWith(`.${outputExtension.toLowerCase()}`));
      if (produced === undefined) return undefined;
      return await readFile(join(out, produced));
    });
  } catch {
    return undefined;
  }
}
