/**
 * Holds a macOS idle-system-sleep assertion while Main Agent turns are running.
 *
 * The daemon owns the turn, so the assertion lives here instead of in the
 * window shell: a closed window or a non-desktop caller must not let the
 * machine sleep in the middle of a Worker. `caffeinate -i` only blocks idle
 * system sleep; the display may still turn off (熄屏) while the turn finishes.
 * One helper process is shared by overlapping turns and stopped when the last
 * one releases.
 *
 * 在 Main Agent 回合运行期间持有 macOS 空闲系统休眠断言。
 *
 * 回合归 Daemon 所有，因此断言放在这里而不是窗口壳里：关闭窗口或非桌面调用方都不能让机器
 * 在 Worker 运行中途睡过去。`caffeinate -i` 只阻止空闲系统休眠，屏幕仍可熄灭（熄屏）而
 * 回合继续跑完。重叠的回合共用一个辅助进程，最后一个释放时才停止。
 */
import { spawn, type ChildProcess } from "node:child_process";

/** Bound for an orphaned helper; the Main Agent's own ceiling is 15 minutes. 孤儿辅助进程的上限；Main Agent 自身上限是 15 分钟。 */
const CAFFEINATE_TIMEOUT_SECONDS = "3600";

export interface IdleSleepGuard {
  /** Hold the assertion for one turn; call the returned release when it settles. 为一个回合持有断言；回合结束时调用返回的释放函数。 */
  acquire(): () => void;
  /** Drop every hold and stop the helper process. 放弃所有持有并停止辅助进程。 */
  dispose(): void;
}

export interface IdleSleepGuardOptions {
  /** Defaults to macOS only. 默认仅在 macOS 启用。 */
  enabled?: boolean;
  /** Test seam for starting the helper process. 启动辅助进程的测试切口。 */
  spawnImpl?: (command: string, args: readonly string[]) => ChildProcess;
}

export function createIdleSleepGuard(options: IdleSleepGuardOptions = {}): IdleSleepGuard {
  const enabled = options.enabled ?? process.platform === "darwin";
  const spawnImpl = options.spawnImpl ?? ((command: string, args: readonly string[]) => {
    const child = spawn(command, [...args], { stdio: "ignore" });
    child.on("error", () => undefined);
    return child;
  });
  let holders = 0;
  let child: ChildProcess | undefined;
  const stop = (): void => {
    const current = child;
    child = undefined;
    try {
      current?.kill();
    } catch {
      // The helper may already be gone; releasing must never throw.
      // 辅助进程可能已经退出；释放绝不能抛错。
    }
  };
  const start = (): void => {
    if (!enabled) return;
    try {
      const started = spawnImpl("caffeinate", ["-i", "-t", CAFFEINATE_TIMEOUT_SECONDS]);
      started.on("error", () => undefined);
      started.unref?.();
      child = started;
    } catch {
      child = undefined;
    }
  };
  return {
    acquire: () => {
      if (!enabled) return () => undefined;
      holders += 1;
      if (holders === 1) start();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders = Math.max(0, holders - 1);
        if (holders === 0) stop();
      };
    },
    dispose: () => {
      holders = 0;
      stop();
    },
  };
}
