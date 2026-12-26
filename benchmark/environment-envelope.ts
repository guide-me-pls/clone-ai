/**
 * The environment envelope: the host, runtime, sampling and budget facts that
 * make two benchmark runs comparable. A score without its invocation is an
 * anecdote; two scores measured on different operating systems, Node versions,
 * CPU classes, memory sizes, caps or proxy modes are two different
 * measurements even when the task set and model look the same.
 *
 * 环境包络：使两次基准运行可比较的主机、运行时、采样与预算事实。没有调用方式的分数只是
 * 轶事；即使任务集与模型看起来相同，在不同操作系统、Node 版本、CPU 级别、内存大小、
 * 上限或代理模式下测出的两个分数仍是两次不同的测量。
 */
import { execFile } from "node:child_process";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The host facts an envelope records; injectable so tests are deterministic. 包络记录的主机事实；可注入以使测试确定。 */
export interface EnvironmentHost {
  platform: string;
  release: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  memoryBytes: number;
  nodeVersion: string;
}

/** The captured environment of one run. 一次运行所捕获的环境。 */
export interface EnvironmentEnvelope {
  /** Envelope schema version; additive fields keep older envelopes readable. 包络模式版本；新增字段保持旧包络可读。 */
  version: 1;
  capturedAt: string;
  os: { platform: string; release: string; arch: string };
  /** Mirror of `os.arch` for readers that look for a top-level arch. 供查找顶层 arch 的读取方使用的 `os.arch` 镜像。 */
  arch: string;
  cpu: { model: string; count: number };
  /** Total system memory in bytes. 系统总内存（字节）。 */
  memoryBytes: number;
  nodeVersion: string;
  model: string;
  endpoint: string;
  effort: string;
  temperature: number | "provider-default";
  seed: number | "not-sent";
  /** Per-sample or per-trial wall-clock cap in milliseconds, when the runner has one. 每个样本或试验的墙钟上限（毫秒），运行器有时记录。 */
  timeoutMs?: number;
  /** Token cap (run budget or per-request completion cap), when the runner has one. token 上限（运行预算或单次请求补全上限），运行器有时记录。 */
  maxTokens?: number;
  /** Model-request cap per trial or run, when the runner has one. 每次试验或运行的模型请求上限，运行器有时记录。 */
  maxCalls?: number;
  /** Sample cap for the run, when the runner has one. 运行的样本上限，运行器有时记录。 */
  maxSamples?: number;
  /** Whether proxy environment variables were present. 是否存在代理环境变量。 */
  proxyMode: "direct" | "env";
  /** The harness commit the runner executed; the measured change, not a mismatch. 运行器执行的 harness commit；这是被测量的变更，不是不匹配。 */
  harness: { gitCommit: string; dirty: boolean };
}

/** Inputs to `captureEnvironmentEnvelope`. `captureEnvironmentEnvelope` 的输入。 */
export interface CaptureEnvelopeOptions {
  model: string;
  endpoint: string;
  effort: string;
  temperature: number | "provider-default";
  seed: number | "not-sent";
  timeoutMs?: number;
  maxTokens?: number;
  maxCalls?: number;
  maxSamples?: number;
  /** Environment read for proxy variables; defaults to `process.env`. 读取代理变量的环境；默认为 `process.env`。 */
  environment?: NodeJS.ProcessEnv;
  /** Harness git state; when absent it is read from `repoDirectory`. harness 的 git 状态；缺失时从 `repoDirectory` 读取。 */
  harness?: { gitCommit: string; dirty: boolean };
  /** Repository whose git state is the harness commit; defaults to `process.cwd()`. 其 git 状态作为 harness commit 的仓库；默认为 `process.cwd()`。 */
  repoDirectory?: string;
  /** Test seam for host facts. 主机事实的测试切口。 */
  host?: Partial<EnvironmentHost>;
  /** Test seam for the capture timestamp. 捕获时间戳的测试切口。 */
  now?: Date;
}

/**
 * Proxy mode from the environment: `"env"` when any standard proxy variable
 * is set, `"direct"` otherwise. Values are not recorded so credentials in a
 * proxy URL never enter a result file.
 * 从环境判断代理模式：任一标准代理变量有值时是 `"env"`，否则是 `"direct"`。不记录变量值，
 * 因此代理 URL 里的凭据绝不会进入结果文件。
 */
export function detectProxyMode(environment: NodeJS.ProcessEnv = process.env): "direct" | "env" {
  const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
  return keys.some((key) => (environment[key] ?? "").trim().length > 0) ? "env" : "direct";
}

/** Host facts from Node, with optional overrides for tests. 来自 Node 的主机事实，可选用测试覆盖值。 */
export function hostEnvironment(host: Partial<EnvironmentHost> = {}): EnvironmentHost {
  const cpuList = cpus();
  return {
    platform: host.platform ?? platform(),
    release: host.release ?? release(),
    arch: host.arch ?? arch(),
    cpuModel: host.cpuModel ?? cpuList[0]?.model ?? "unknown",
    cpuCount: host.cpuCount ?? cpuList.length,
    memoryBytes: host.memoryBytes ?? totalmem(),
    nodeVersion: host.nodeVersion ?? process.version,
  };
}

/**
 * Read the harness git state without importing the run-record module, which
 * imports this one; the fallback matches `readGitState`: outside a repository
 * nothing can be claimed, so the commit is `"unknown"` and the tree is dirty.
 * 不导入会反向导入本模块的 run-record 模块而读取 harness 的 git 状态；回退行为与
 * `readGitState` 一致：不在仓库中时无法声称任何事，因此 commit 为 `"unknown"` 且工作树为脏。
 */
async function readHarnessGit(repoDirectory: string): Promise<{ gitCommit: string; dirty: boolean }> {
  try {
    const { stdout: commit } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDirectory, maxBuffer: 16 * 1024 * 1024 });
    const { stdout: status } = await execFileAsync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repoDirectory, maxBuffer: 16 * 1024 * 1024 });
    const gitCommit = commit.trim();
    return { gitCommit: gitCommit.length === 0 ? "unknown" : gitCommit, dirty: status.trim().length > 0 };
  } catch {
    return { gitCommit: "unknown", dirty: true };
  }
}

/** Capture the environment envelope for one run. 捕获一次运行的环境包络。 */
export async function captureEnvironmentEnvelope(options: CaptureEnvelopeOptions): Promise<EnvironmentEnvelope> {
  const host = hostEnvironment(options.host);
  const harness = options.harness ?? await readHarnessGit(options.repoDirectory ?? process.cwd());
  const environment = options.environment ?? process.env;
  return {
    version: 1,
    capturedAt: (options.now ?? new Date()).toISOString(),
    os: { platform: host.platform, release: host.release, arch: host.arch },
    arch: host.arch,
    cpu: { model: host.cpuModel, count: host.cpuCount },
    memoryBytes: host.memoryBytes,
    nodeVersion: host.nodeVersion,
    model: options.model,
    endpoint: options.endpoint,
    effort: options.effort,
    temperature: options.temperature,
    seed: options.seed,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.maxCalls === undefined ? {} : { maxCalls: options.maxCalls }),
    ...(options.maxSamples === undefined ? {} : { maxSamples: options.maxSamples }),
    proxyMode: detectProxyMode(environment),
    harness,
  };
}

function valueText(value: unknown): string {
  return value === undefined ? "undefined" : String(value);
}

/**
 * Every reason two envelopes cannot be compared. An absent envelope is an
 * older record and contributes no reason, so legacy files still compare.
 * The harness commit is deliberately not checked: the baseline and the run
 * are expected to be different commits when the comparison measures a change.
 * 两份包络不能比较的全部原因。缺失的包络属于旧记录，不产生原因，因此旧文件仍可比较。
 * 故意不检查 harness commit：当比较是在测量变更时，基线与运行本来就应当位于不同 commit。
 */
export function environmentEnvelopeReasons(
  baseline: EnvironmentEnvelope | undefined,
  run: EnvironmentEnvelope | undefined,
  baselinePath = "baseline",
  options: { allowDifferentModel?: boolean } = {},
): string[] {
  if (baseline === undefined || run === undefined) return [];
  const reasons: string[] = [];
  const compare = (label: string, before: unknown, after: unknown): void => {
    if (before !== after) {
      reasons.push(`environment ${label} differs: baseline ${valueText(before)}, run ${valueText(after)}.`);
    }
  };
  compare("os.platform", baseline.os.platform, run.os.platform);
  compare("os.release", baseline.os.release, run.os.release);
  compare("os.arch", baseline.os.arch, run.os.arch);
  compare("arch", baseline.arch, run.arch);
  compare("cpu.model", baseline.cpu.model, run.cpu.model);
  compare("cpu.count", baseline.cpu.count, run.cpu.count);
  compare("memoryBytes", baseline.memoryBytes, run.memoryBytes);
  compare("nodeVersion", baseline.nodeVersion, run.nodeVersion);
  compare("timeoutMs", baseline.timeoutMs, run.timeoutMs);
  compare("maxTokens", baseline.maxTokens, run.maxTokens);
  compare("maxCalls", baseline.maxCalls, run.maxCalls);
  compare("maxSamples", baseline.maxSamples, run.maxSamples);
  compare("proxyMode", baseline.proxyMode, run.proxyMode);
  if (options.allowDifferentModel !== true) {
    compare("model", baseline.model, run.model);
    compare("endpoint", baseline.endpoint, run.endpoint);
    compare("effort", baseline.effort, run.effort);
    compare("temperature", baseline.temperature, run.temperature);
    compare("seed", baseline.seed, run.seed);
  }
  return reasons;
}
