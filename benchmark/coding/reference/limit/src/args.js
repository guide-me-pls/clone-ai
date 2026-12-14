export function parseArgs(argv) {
  const options = { limit: undefined };
  for (const arg of argv) {
    if (!arg.startsWith("--limit=")) throw new Error(`未知参数：${arg}`);
    const raw = arg.slice("--limit=".length);
    const value = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
      throw new Error("limit 必须是正整数");
    }
    options.limit = value;
  }
  return options;
}
