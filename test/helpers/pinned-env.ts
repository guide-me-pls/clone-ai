import type { TestContext } from "node:test";

/**
 * Pin environment variables for the duration of one test and restore every
 * one of them afterwards, including the ones that were unset before. The
 * restore runs from `t.after`, so it happens whether the test passes or
 * throws, and it replaces the hand-written `saved`/`finally` pairs that the
 * test lint refuses (`npm run lint:tests`, rule `env-without-restore`).
 *
 * A value of `undefined` unsets the variable for the test. The returned
 * updater changes values mid-test; the snapshot is taken the first time a key
 * is pinned, so the restore always returns to the state before the test.
 *
 * 为单个测试固定环境变量，结束后逐个恢复，包括原本未设置的变量。恢复在 `t.after` 中执行，
 * 因此无论测试通过还是抛错都会发生；它取代了测试 lint 拒绝的手写 `saved`/`finally` 配对
 * （`npm run lint:tests`，规则 `env-without-restore`）。
 *
 * 值为 `undefined` 表示在测试期间清除该变量。返回的更新函数可在测试中途改值；快照在某个键首次被
 * 固定时拍下，因此恢复总会回到测试开始前的状态。
 */
export function pinEnv(t: TestContext, values: Record<string, string | undefined>): (next: Record<string, string | undefined>) => void {
  const saved = new Map<string, string | undefined>();
  const apply = (next: Record<string, string | undefined>): void => {
    for (const key of Object.keys(next)) {
      if (!saved.has(key)) saved.set(key, process.env[key]);
      const value = next[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return apply;
}
