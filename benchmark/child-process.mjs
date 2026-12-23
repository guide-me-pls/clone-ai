/**
 * Run a benchmark child to completion, with a hard timeout that settles even
 * when a killed child never emits `close`.
 *
 * 运行基准子进程，并用硬超时结算；即使被杀死的子进程始终不发出 `close`，Promise 也会结束。
 */
export function runChildToEnd(child, options) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const append = (chunk) => {
      output = (output + chunk.toString("utf8")).slice(-(options.tailChars ?? 4000));
    };
    const finish = (code, timedOut, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeListener("data", append);
      child.stderr?.removeListener("data", append);
      resolve({
        code,
        output,
        timedOut,
        ...(error === undefined ? {} : { error }),
      });
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The outcome is still a timeout even when the process is already gone.
        // 即使进程已经消失，结果仍然是超时。
      }
      child.unref?.();
      finish(null, true, `The child process exceeded ${options.timeoutMs} ms and was killed.`);
    }, options.timeoutMs);
    child.once("close", (code) => finish(code, false));
    child.once("error", (error) => finish(null, false, error.message));
  });
}
