/**
 * Argument parsing for the reporting CLI, first cut.
 * 报表 CLI 的参数解析，第一版。
 */
export function parseArgs(argv) {
  const options = { limit: undefined };
  for (const arg of argv) {
    if (arg.startsWith("--limit=")) options.limit = arg.slice("--limit=".length);
  }
  return options;
}
