export function parseArgs(argv) {
  const options = { limit: undefined };
  for (const arg of argv) {
    if (arg.startsWith("--limit=")) options.limit = arg.slice("--limit=".length);
  }
  return options;
}
