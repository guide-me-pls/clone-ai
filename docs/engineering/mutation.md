# Mutation score

**English** · [简体中文](mutation.zh-CN.md)

`npm run mutation` measures how many small mechanical mistakes in `src/` the
unit tests catch. It is one number with an interval, a table per directory, and
a list of survivors worth reading. The trade-off it belongs to is the
2026-11-30 entry in [`trade-offs.md`](../architecture/trade-offs.md), item 2.

## What a mutation score is

The runner generates **single-token mutants** in `src/**/*.ts`: it swaps
`===` with `!==`, `&&` with `||`, `<` with `<=`, `>` with `>=` and `true` with
`false`, in both directions, at every token position a TypeScript parse finds.
It samples them uniformly with a seeded PRNG so nobody chose the sample. For
each sampled mutant it exports `HEAD` into a scratch directory, applies the
swap, and runs `npm run typecheck`, `npm run gate` and the unit tests there.
A mutant that fails typecheck is **invalid** and excluded. Among the valid
ones, a **kill** is a new failing test that is not an infrastructure failure,
or a non-zero gate. The score is `killed / valid`, with a Wilson 95% interval.

The first unbiased run (seed 20261130, 150 sampled, 68 valid in `src/`) killed
48.5%, Wilson 95% 37 to 60%. The gate killed none of them. That number is the
reason this command exists: half of the production-code mutants survived.

## What it is not

- **Not coverage.** A line can be executed by twenty tests and still have every
  mutant survive, because none of them asserts on the result. The score only
  counts what a test can tell apart from the original.
- **Not the live layer.** Nothing here calls a model or runs a task. It says
  nothing about planner quality, judgment or the owner's experience; the
  benchmark and the owner task set answer those.
- **Not a proof.** A 100% score means the sampled swaps were caught, not that
  the code is right.
- **Not comparable across pools.** A run restricted to `src/core` is a
  different pool from `src/`; compare runs with the same `--directory`, and
  compare a before and an after at the same seed when you want the same
  sample.
- **Not every survivor is a missing test.** Some mutants are equivalent: the
  swapped condition is dominated by a later check, so no behavior changes and
  no test can kill it. A survivor is a question to read, not a verdict.

## How to run it

```
npm run mutation -- --dry-run --seed 20261130 --sample 20      # list the sample, run nothing
npm run mutation -- --seed 20261130 --sample 150 --json mutation-report.json
npm run mutation -- --validate --sample 0                       # known-answer check of test selection
npm run mutation -- --append-history                            # add a line to the history file
npm run mutation -- --select full                               # full suite per mutant, no selection
npm run mutation -- --directory src/core --sample 40            # one subtree only
npm run mutation -- --help
```

| Flag | Meaning | Default |
| --- | --- | --- |
| `--seed <n>` | PRNG seed; the same seed and pool give the same sample in the same order | 20261130 |
| `--sample <n>` | how many mutants to run | 150 |
| `--directory <prefix>` | restrict the pool to that path under `src/` | all of `src/` |
| `--select imports\|full` | `imports` runs only the tests that reach the module (see below) | `imports` |
| `--jobs <n>` | scratch copies in parallel | `min(4, cpus - 2)` |
| `--dry-run` | print the sampled mutants and exit | — |
| `--validate` | replay the known-answer set with selection before the run | — |
| `--json <path>` | write the full report, every mutant included | — |
| `--append-history` | append one line to `docs/engineering/mutation-scores.jsonl` | — |
| `--keep` | keep the scratch directory | — |

The command runs `node --experimental-strip-types scripts/mutation.mjs` under
the hood; the rules live in `src/eval/mutation.ts` and the CLI only owns the
side effects. The checkout is never modified: the mutants are applied to a
scratch export of `HEAD`, and `node_modules` is linked into it.

The report goes to stdout, progress to stderr. It names the commit, whether the
tree was dirty, the seed, the sample size, the pool size, the invalid and
valid counts, the score with its interval, a per-directory and a per-operator
table, the test files that kill the most, and every survivor with its code
line. Two counters in the header say how much noise the run had: survivors
whose only fresh failures were infrastructure, and mutants for which the rerun
dropped an unstable kill. `--json` adds the full mutant list with outcomes,
timings and, for each kill, the test title and the first error lines.

A dirty tree is measured at `HEAD` (the export is `git archive HEAD`), the
report says so, and `--append-history` refuses to record it. The exit code is
0 for a finished run and 1 for a refused or failed one, including a baseline
whose typecheck or gate is red — a score on a red baseline measures nothing.

## How to read a survivor

A survivor line looks like this:

```
src/main-agent/workspace-ledger.ts:974  >= -> >   if (entries.length >= 2 && ...) {
```

Open the file at that line and ask what changes when the swap is made. Then:

1. If the change is observable and nothing asserts on it, **write the test**
   that fails with the mutant and passes without it. The commits `d82501b`,
   `47049d2`, `3176935` and `7526a23` did exactly this for the 30 survivors of
   the designed probe; they are the model to follow.
2. If the mutant is equivalent — a later check dominates, or the value is
   never read — leave it. Do not write a test that pins an accident.
3. If the survivor is in a module the unit tests cannot reach (a spawned CLI,
   the desktop surface), say so; that is a finding about the suite, not about
   the line.

The `survivors with infra-only failures` count in the header says how many
survivors had a fresh failure that was classified as infrastructure. Read that
number before trusting a survivor: a run on a busy machine can turn real kills
into survivors there.

## Covering a module

Pinning one survivor does not move a score taken over 9,141 sites: on
2026-11-30, 78 rules were pinned and the score stayed inside the earlier run's
interval. To raise the score where it is lowest, cover the module whole.

1. **Enumerate every mutant of the module.**
   `npm run mutation -- --directory src/<module> --seed 1 --sample <pool size> --jobs 1 --json /tmp/<module>.json`;
   `--dry-run` prints the pool size. A module too large to enumerate
   (`src/main-agent`: 2,035 candidates; `src/companion-server.ts`: 1,316) is
   sampled, with a seed other than the recorded one, so that the recorded
   sample stays an out-of-sample check of the coverage.
2. **Reproduce every survivor before classifying it.** Apply the swap and
   look at the difference. Five classes: a real gap, a
   configuration-dependent gap, unreachable by default, equivalent (it needs the
   proof from the code — a later check that dominates it, an identity, a value
   nobody reads — not a failure to find a difference), and a hang (a loop or a
   wait that never ends). The official report lists the survivors with their
   lines. To see a survivor, or to see a new test go red, copy the working tree
   to a scratch directory, apply the swap there and run only the new test file;
   the checkout is never touched.
3. **One test per real gap, seen red.** Run the new test with the mutant
   applied and with the line restored. A test that passes under its mutant is
   not a pin. Three things were learned the hard way on 2026-12-01:
   - **A wait that can never end is not a kill.** `node:test` has no default
     timeout. A test waiting on something the mutant broke hangs its whole file;
     the runner kills the run at its timeout and scores the mutant `hang`,
     whatever other tests failed before. Wait on the condition, with a deadline
     far longer than the wait needs (thirty seconds).
   - **The deadline must hold the event loop open.** `AbortSignal.timeout` does
     not: the loop drains, node:test cancels the test with `Promise resolution
     is still pending but the event loop has already resolved`, and the runner
     classifies that as infrastructure. Use a timer that is cleared when the
     wait settles.
   - **A load-sensitive test turns kills into survivors.** A test that fails in
     the control run has its failures subtracted from every mutant, so a mutant
     that only that test would have caught survives. Runs made under a load
     average above 100 counted hangs that were artefacts of the load; the
     2026-12-01 entry in `optimizations.md` says which.
4. **Say what was not killed and why.** A module is covered when every survivor
   has a class and a reason, not when its number is 100%.

## What counts as a candidate

The pool is built from a TypeScript parse, not from a regular expression, so
strings, template text, comments and regex literals contain no candidates
because they contain no tokens. A `${...}` hole inside a template is an
expression and does contain them. The reason for the parse: a swap inside a
string or a regex still typechecks and no test can see it, so every such
mutant would be a false survivor and bias the score downward; the first
prototype counted quote characters and still produced some.

| Swap | Note |
| --- | --- |
| `===` ↔ `!==` | whole token; `==` and `!=` are never touched |
| `&&` ↔ `||` | |
| `<` ↔ `<=`, `>` ↔ `>=` | whole tokens; `=>`, `<<`, `>>` are different tokens and `<`/`>` in a type position is type-argument punctuation, not an expression |
| `true` ↔ `false` | only as a value: not as a member name (`obj.true`), an object key (`{ true: 1 }`) or a type literal (`{ ok: true }` as a type) |

Excluding the type positions costs nothing and keeps the invalid count honest:
those mutants would fail typecheck anyway, and counting them as "invalid"
would hide how many real candidates the pool has.

Every candidate is deterministic: the same source and the same seed produce the
same list in the same order. `test/mutation.test.ts` pins this, and the
trade-off names it as the reversal condition.

## Test selection and the known-answer validation

A full `npm test` is 13 s per mutant; 150 mutants would be 30 minutes of tests
alone. By default the runner runs only the test files that reach the mutated
module: it builds an import graph over every `.ts`, `.mts`, `.mjs` and `.js`
file outside `node_modules`, reading specifiers with regular expressions —
static `from "..."`, bare `import "..."`, dynamic `import("...")` and
`require("...")` — and follows it backwards from the mutated file to every
unit-test file in the closure. Two things make the graph conservative on
purpose:

- A test file also depends on every module path it names in a string literal.
  The source-text tests (`ui-structure`, `desktop-only-surface`) read `src/`
  files as text and kill mutants in files they never import; an import-only
  graph would drop them. The known-answer set contains one such kill.
- When nothing is selected — two modules today, `src/mobile/whatsapp-main.ts`
  and `src/eval/mutation.ts` — the full suite runs instead and the record says
  `selectionFallback`.

Regular expressions rather than a parse, because the graph must cover
`.mjs` scripts and test helpers, and a false extra edge only costs time while a
missing edge costs a kill.

**The validation.** `test/fixtures/mutation-known-answer.json` holds the 60
designed mutants of the 2026-11-30 probe, each with the outcome the full suite
gave it at commit `2ab7df7`: 29 were killed by tests, 1 by the gate only, 30
survived (and were pinned in the four commits above). `--validate` replays
the 29 with test selection on; every one must still be killed. On 2026-11-30 at
commit `7526a23` the result is **29 of 29**. A unit test checks the static form
of the same fact on every `npm test`: for each of the 29, the selected set
must contain at least one of the test files that killed it under the full
suite.

If the count ever drops below 29, make `--select full` the default and say so
in the report; a selection that misses a known kill is not a selection.

## Parallel runs and infrastructure failures

`--jobs N` keeps N scratch copies and runs N mutants at once. The suite still
has one fixed listening port (`127.0.0.1:4318` in `test/whatsapp-bridge.test.ts`),
and the first prototype's control run hit it (`listen EADDRINUSE … 127.0.0.1:4318`)
while another copy was running: two copies that run that test at the same
moment collide. The runner therefore never counts these as kills:

| Failure | Treated as |
| --- | --- |
| `EADDRINUSE`, `listen EADDR` | infrastructure |
| a test timeout (`test timed out`, `timed out after`) | infrastructure |
| a process that could not be spawned or was killed (`spawn … ENOENT`, `killed by signal`) | infrastructure |
| `ECONNREFUSED`, `ECONNRESET`, `EPIPE`, `ENOSPC`, `EMFILE` | infrastructure |
| anything else — a failed assertion, a `TypeError` the mutant caused, a stack overflow | kill |

A control run of the unmutated export records which tests already fail on
this machine, and those are subtracted before a kill is counted. A mutant
whose only fresh failures are infrastructure is a survivor, and the header
counts it; a mutant whose test run was killed by the runner's timeout, or whose
failures the parser could not name, is `hang or unparsed` — valid, not killed,
and visible. The same holds for a step that did not finish: a typecheck or gate
the runner killed or could not spawn has no exit status, and no exit status is
never a failure — it is `hang`, not a gate kill and not an invalid mutant. (A
gate killed at 1 ms once turned a 50% sample into 100% under `status !== 0`;
`stepVerdict` and `judgeSteps` in `src/eval/mutation.ts` now carry the rule,
and `test/mutation.test.ts` pins it.)

**A kill must reproduce.** Not every false kill wears an infrastructure
message: `test/workspace-watch.test.ts` asserts on a file-watcher event and,
under four parallel copies, failed on an *unmutated* tree during this lane's
negative check (`Expected 1 operation record, got 0` — an assertion, not an
`EADDRINUSE`), and even killed `calendar-connector.ts`, a module it never
imports. So whenever a run reports a kill, only the test files that killed it
run again, together in one process; only the failures that repeat count. A
failure that vanishes is a flaky test, the mutant is scored on the repeated
failures alone, and the header counts it under `mutants with unstable kills
dropped`. The rerun is a handful of files rather than the whole closure, so
it costs a fraction of the first run.

The infrastructure list is deliberately narrow. The first prototype also
treated the bare word "exceeded" as infrastructure, which would have hidden a
stack overflow the mutant caused; `test/mutation.test.ts` pins that case.

## Cost of a run

Measured on 2026-11-30 on an 18-core laptop (Node v26.8.1), commit `7526a23`:

- Control run: about 16 s (`typecheck` 2 s, gate 0.2 s, full suite 13 s).
- Per mutant: an invalid one (typecheck fails) about 2 s; a valid one is
  `typecheck` + gate + the selected test files — the closure is 1 to 124
  files out of 168 and the slow files dominate, so 9 to 13 s for a large
  closure — plus, when it is killed, one rerun of the killing files. In the
  final 6-mutant acceptance run the two real kills took 14 to 15 s each, the
  two survivors 13 to 15 s, the invalid ones 2 s.
- With 4 jobs the 6-mutant sample took 27 s wall on a quiet machine; the same
  sample inside the final invocation (`--validate --sample 6`, machine load
  average 30 from other sessions) took under a minute of the 2 m 30 s total,
  the rest being the 29-mutant validation (2 m 18 s on a quiet machine) and
  the control run. The designed mutants sit in modules with large closures,
  about 16 s of work each. A 150-mutant run is therefore about 6 to 10
  minutes. A ±5-point interval needs about 385 valid mutants (sample 770 at
  the prototype's 37% invalid rate), which extrapolates to 30 minutes or
  more with 4 jobs — at the reversal condition in the trade-off, so a run
  that fine needs more jobs or a narrower `--directory`.
- Disk: one pristine export (12 MB) plus up to `jobs` copies of it at a time;
  every copy is removed after its mutant.

## History

`--append-history` adds one JSON line to
[`mutation-scores.jsonl`](mutation-scores.jsonl): `date`, `commit`, `seed`,
`sample`, `valid`, `killed`, `score`, `lower`, `upper`, `selection`,
`selectionValidated`, `jobs`, `durationSeconds`. The file has no header comment
(JSONL has none) and nothing writes to it except that flag, on a clean tree.
A score without its line there is an anecdote.

## Files

- `scripts/mutation.mjs` — the CLI: arguments, scratch copies, subprocesses,
  the report and the history line.
- `src/eval/mutation.ts` — the pure rules: candidate generation, sampling, the
  import graph and selection, failure classification, the Wilson interval and
  report rendering.
- `test/mutation.test.ts` — the unit tests for every rule above, including the
  static known-answer check.
- `test/fixtures/mutation-known-answer.json` — the 60 designed mutants with
  their outcomes under the full suite.
