/**
 * A request timeout that does not fire across a machine sleep.
 *
 * `AbortSignal.timeout(ms)` counts wall-clock time, so a request that was in
 * flight when the laptop closed its lid aborts on wake even though the
 * provider never had a chance to answer. This timer checks how much real time
 * passed when it fires: a gap far larger than the timeout means the machine
 * slept, so it starts another full interval instead of aborting. A genuinely
 * slow request fires at about `ms` and is aborted as before.
 * 不会被机器休眠触发的请求超时。
 *
 * `AbortSignal.timeout(ms)` 按墙钟计时，因此合盖时仍在进行的请求会在唤醒时被中止，尽管
 * Provider 根本没有机会回答。这个定时器触发时检查实际经过的时间：远大于超时的间隔意味着
 * 机器休眠过，于是重新开始一个完整间隔而不是中止。真正缓慢的请求会在约 `ms` 时触发并照旧中止。
 */
export function sleepAwareTimeout(ms: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const slackMs = Math.max(60_000, Math.floor(ms / 2));
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    const armedAt = Date.now();
    timer = setTimeout(() => {
      if (Date.now() - armedAt > ms + slackMs) {
        arm();
        return;
      }
      controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }, ms);
    timer.unref?.();
  };
  arm();
  return {
    signal: controller.signal,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
