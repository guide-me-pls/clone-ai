#!/usr/bin/env node
import { incidentSuiteIsGreen, runIncidentReplaySuite } from "./suite.ts";

const HELP = `Usage: node --experimental-strip-types benchmark/incident-replay/run.ts [options]

Runs deterministic incident-replay cases with real production modules in fresh
temporary directories. No provider or external network is used.

Options:
  --repeat k       run every selected case k times in fresh directories
  --case id        run only this case (repeatable)
  --json           accepted for compatibility; JSON is always printed
  --help           show this text

Exit code is 0 only when every selected case passes every repeat and no guard is
breached. When --repeat is omitted (repeat=1), pass^k consistency is reported as
null and must not be claimed.`;

function parseArgs(argv: readonly string[]): {
  repeat: number;
  caseIds: string[];
  help: boolean;
} {
  let repeat = 1;
  const caseIds: string[] = [];
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") continue;
    if (arg === "--repeat") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--repeat requires a positive integer");
      repeat = Number(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--repeat=")) {
      repeat = Number(arg.slice("--repeat=".length));
      continue;
    }
    if (arg === "--case") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--case requires a case id");
      caseIds.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--case=")) {
      caseIds.push(arg.slice("--case=".length));
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat must be a positive integer");
  return { repeat, caseIds, help };
}

let parsed: ReturnType<typeof parseArgs>;
try {
  parsed = parseArgs(process.argv.slice(2));
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}\n`);
  process.exit(2);
}
if (parsed.help) {
  process.stdout.write(`${HELP}\n`);
  process.exit(0);
}

const report = await runIncidentReplaySuite({
  repeat: parsed.repeat,
  ...(parsed.caseIds.length === 0 ? {} : { caseIds: parsed.caseIds }),
});
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exitCode = incidentSuiteIsGreen(report) ? 0 : 1;
