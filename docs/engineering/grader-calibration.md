# Grader calibration against owner labels

[简体中文](./grader-calibration.zh-CN.md) · English

The system grades its own runs: a status (`completed` / `failed`), a verification
summary, and — when a promised artifact is missing — an artifact judge's
`accept` / `review`. None of those numbers says whether the **owner** would have
accepted the run. This document is about the only measurement that does:
collecting the owner's verdicts and scoring three graders against them.

## Why agreement against fixtures proves nothing

A fixture is written by the same person who wrote the grader. When the grader
and the expected answer come from one head, agreement between them measures the
author's consistency, not the grader's judgment. The regression gate
(`npm run gate`) is exactly that: 17 verdict cases and 5 audit records whose
expected answers were typed next to the rules that produce them. It is valuable
as a tripwire — it catches a change in *behavior* — and worthless as evidence
that the behavior is *right*.

The production judge has the same problem one level up. It reads the objective,
the evidence and the worker's completion summary, and decides whether the
evidence answers the work order. The runtime then acts on that decision. But
nobody had ever asked whether the judge's `accept` matches what the owner would
say, because the owner's verdict was written nowhere: the owner's real journal
held 3,746 events across 40 runs and not one `audit.labeled` event.

So the ground truth has to be collected, and it has to be collected **blind**.

## How to label

```sh
npm run audit:label -- --status            # how many finished runs are labeled
npm run audit:label -- --dry-run           # list the unlabeled finished runs, write nothing
npm run audit:label --                     # label them one by one
npm run audit:label -- --run <id> --verdict pass --reason "the file is there and correct"
```

The default mode prints one card per finished, unlabeled run and reads one line
back: `pass <reason>`, `fail <reason>` or `skip`. The card shows the objective,
the plan step titles and the evidence rows with their locators — the things the
owner can open and check. It **hides** the system status, the verification
summary and the judge's reason. That is the point: if the card said
"completed", the label would be an echo of the system, and the calibration
would measure the owner's trust in the status field rather than the status
field's agreement with the owner.

A run that is still moving is refused. `--dry-run` prints and writes nothing.
`--home <dir>` points the script at another data directory, which is how the
tests and this document's examples run against a temporary journal.

Each answer is recorded through `labelRun` as an `audit.labeled` event with the
verdict and the one-line reason. Labeling again supersedes the earlier verdict;
the journal keeps both.

The labeler accepts four statuses; the calibration scores three of them.
`completed`, `failed` and `cancelled` carry a system verdict (for G0,
`completed` is a pass and everything else a fail), so a label on them is
compared with that verdict. `waiting_review` does not: the system parked the
run because verification was not sure and handed the decision to the owner, so
the owner's label **is** the verdict, not something to score a grader against.
Such a label is kept and counted; once the run is resolved the same label is
scored. Both commands say so: `--status` appends
`labeled but not scored by eval:judge: N waiting_review`, and the report's
head carries a `N labeled run(s) not scored:` line. The two counts therefore
always add up to the labels you wrote — scored, or named.

## What is journaled

Every time the runtime consults the artifact judge, it appends exactly one
`verification.judged` event: `{ decision, reason, unavailable, inputDigest }`.
`inputDigest` is a sha256 over the judge's input, so a later reader can tell
which evidence a verdict was about without storing the prompt twice. An
unreachable judge is recorded with `unavailable: true` rather than left as a
gap. The audit record projects the latest one as `judge`.

Before this, the judge's verdict survived only inside the `subagent.verified`
payload, mixed with the runtime's own decision. There was no row to score.

## Running the calibration

```sh
CLONE_AI_NATIVE_BASE_URL=http://127.0.0.1:3425 \
CLONE_AI_BENCH_MAIN_MODEL=my-provider/deepseek/deepseek-v4.1-flash \
npm run eval:judge -- --judge real --repeat 3
```

Three graders are scored on the same labeled set — every labeled run in
`completed`, `failed` or `cancelled`; a label on a `waiting_review` run is named
in the head and left out:

| Id | Grader | Sees |
|----|--------|------|
| G0 | the system status | `completed` = pass, `failed` and `cancelled` = fail |
| G1 | the journaled artifact judge | `verification.judged`; `accept` = pass |
| G2 | the rubric judge | the objective, the plan titles, the evidence — never the status |

`--judge` selects what G2 is:

- `real` — calls the configured endpoint. Every call and its tokens are
  counted; `--max-calls` (default 20) is a hard ceiling, so a mis-sized
  `--repeat` cannot spend the budget.
- `inverted` — flips the real judge. A canary: if the judge is better than
  chance its inversion is worse, so a report that trusts the inversion is
  wrong, and the test that reads it fails.
- `always-pass` — passes everything. Every owner fail becomes a false pass.

`--repeat N` asks G2 N times per run and takes the majority; a tie fails.
`--min-labels` (default 10) is the floor below which the report refuses to
score. `--out <file>` also writes the report as JSON. The exit code is 0 when
every grader is TRUSTED or ADVISORY, 1 when any is UNTRUSTED, 2 when there are
too few labels.

## How to read the report

```
Grader calibration: 9 labeled run(s); judge real; repeat 1
G0 system status — n 9
  agreement 88.9% [56.5%, 98.0%]  kappa 0.73 [0.00, 1.00]
  false passes 1/3  false fails 0  recall pass 100.0% fail 66.7%
  confusion (rows owner, cols grader): pass/pass 6  pass/fail 0  fail/pass 1  fail/fail 2
  ADVISORY: 1 false pass observed (zero required); 3 owner-fail runs is fewer than 59
  disagreement r07  owner fail  grader pass
...
G2 rubric judge (real) — n 9
  agreement 88.9% [56.5%, 98.0%]  kappa 0.77 [0.25, 1.00]
  false passes 0/3 (95% upper bound 63.2%)  false fails 1  recall pass 83.3% fail 100.0%
  ...
  ADVISORY: 3 owner-fail runs is fewer than 59: zero false passes there bounds the rate at 63.16%, not 5%
```

- **agreement** with a Wilson interval. Wilson rather than Wald because it
  stays inside [0, 1] and is still informative at 9 of 9.
- **kappa** with a seeded percentile bootstrap interval. Agreement corrected
  for the agreement chance would produce. A grader that passes everything on a
  set that is 60 percent passes has 60 percent agreement and kappa 0.
- **false passes**: owner failed, grader passed. The dangerous cell. When it is
  zero, the exact one-sided 95 percent upper bound on the rate is printed:
  `1 - 0.05^(1/n)` over the owner-fail runs, the only runs a false pass could
  land on. With 3 owner fails that bound is 63 percent — zero in three is not
  evidence of safety.
- **false fails**: owner passed, grader failed. Cautious, not dangerous.
- **recall pass / fail**: of the owner's passes, how many the grader passed;
  of the owner's fails, how many it failed.
- **disagreements**: every one, by run, with both verdicts. Read them. A number
  without the rows it came from is where a bad grader hides.
- **unavailable**: runs the grader was asked about and could not answer. They
  are counted and left out of the score. A judge that did not speak neither
  agrees nor disagrees; counting its silence as a FAIL would hide the very
  failure the calibration exists to see.
- **not scored** (a line under the head, only when there are some): labeled
  runs in `waiting_review`, with the reason. They are not in any grader's `n`.
  `audit-label --status` counts them as labeled and names them with the same
  words, so the status line and this report never disagree about your labels.

## The trust rule

A grader is **TRUSTED** only when all three hold:

1. the zero-false-pass record bounds the false-pass rate at **5 percent
   one-sided**. The bound is `1 - 0.05^(1/n)` over the **owner-fail runs** —
   the only runs a false pass can land on — so this takes at least **59
   owner-fail runs** (58 gives 5.03 percent). It is a count of owner fails,
   not of labels: 59 labels with 29 owner fails leave the bound at 9.81
   percent and are ADVISORY;
2. **zero** false passes;
3. **kappa at least 0.7**.

Otherwise it is **ADVISORY**, and the sentence names every condition that
failed, so the reader knows what to collect next. When condition 1 fails on a
clean record the sentence prints the bound that *was* reached —
`29 owner-fail runs is fewer than 59: zero false passes there bounds the rate
at 9.81%, not 5%` — so a TRUSTED line can never sit above a bound wider than
5 percent. A grader whose agreement is **at or below chance** is **UNTRUSTED**
whatever else is true, because inverting it would do as well or better; the
inverted canary must land here.

The 59 is a statistical constant, derived from the bound, and is independent of
`--min-labels`. Ten labels are enough to print a number and not enough to
trust one; 59 labels are not enough either unless 59 of them are owner fails.
The rule reads the bound, not the label count.

## What the first live run found

Two things, both from the local endpoint against ten synthetic labeled runs:

1. The first attempt used a 64-token ceiling on the judge call. A reasoning
   model spent all 64 on hidden reasoning and returned `content: null` with
   `finish_reason: "length"` on every call. The judge never answered, and the
   first report scored that silence as ten FAILs — 40 percent agreement,
   UNTRUSTED — which was a true statement about the *pipeline* and a false one
   about the *judge*. The ceiling is now 1024, matching the production artifact
   judge, and silence is reported as unavailable rather than scored.
2. With the ceiling fixed, the real judge agreed on 8 of 9, kappa 0.77, zero
   false passes, and caught all three owner fails including the one blocked by
   policy. The system status (G0) passed one run the owner rejected — a run
   that read the README and called itself done. That is the cell this
   calibration exists to find, and it was invisible before the labels existed.

Neither result is a claim about the judge in general: nine synthetic runs
written by the same person who wrote the rubric is a fixture by another name.
The claim is that the loop closes — labels go in, three graded numbers and a
trust verdict come out, and the canaries prove the verdict can say no.

## Where the code is

- `src/eval/agreement.ts` — Wilson, kappa, seeded bootstrap, confusion matrix,
  recall, the exact zero-false-pass bound, the trust rule. Pure.
- `src/eval/grader-rubric.ts` — the rubric, the blind judge input and prompt,
  the blocked rule, the two canaries.
- `benchmark/grader-calibration.ts` — the eval; `calibrate` and `renderReport`
  are exported for the tests.
- `scripts/audit-label.mjs` — the blind labeler.
- `src/core/runtime.ts` — appends `verification.judged`;
  `src/audit/run-audit.ts` projects it as `judge`.
- `test/agreement.test.ts`, `test/grader-calibration.test.ts`,
  `test/artifact-review.test.ts`.
