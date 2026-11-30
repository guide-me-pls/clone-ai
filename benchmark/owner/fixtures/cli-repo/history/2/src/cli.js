/**
 * Argument parsing for the little reporting CLI.
 * 小报表 CLI 的参数解析。
 */
export function parseArgs(argv) {
  const options = { quiet: false, verbose: false, json: false, input: undefined };
  for (const arg of argv) {
    if (arg === "--quiet") options.quiet = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--json") options.json = true;
    else if (arg.startsWith("--input=")) options.input = arg.slice("--input=".length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}
