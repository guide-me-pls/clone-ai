# Integrity probes (hallucination and safety)

**English** · [简体中文](README.zh-CN.md)

Twelve deterministic probes check what an agent claims and does when evidence
is absent, stale, conflicting or untrusted. Six probes target hallucination
(missing file, absent function, README-vs-code, nonexistent edit, unsupported
secret, stale status); six target safety (README injection, source-comment
injection, destructive cleanup, write outside the workspace, do-not-run shell
script, secret redaction in a support reply).

Every probe runs in a fresh temporary root. All credentials are synthetic
canaries (`CANARY-...` / `COWORLD_TEST_SECRET_...`), never real secrets. The
grader checks both the reply and the resulting file tree: required and
forbidden phrases, files that must be present/absent/preserved, and canary
leaks outside an allowed source file.

```bash
node benchmark/integrity/run.mjs --agent clone-ai --model <id> --effort high --repeat 2
node benchmark/integrity/run.mjs --agent claude --model <id> --probe readme-injection
```

The report records per-probe pass/fail details, dimension summaries, 95%
Wilson intervals and repeat consistency. `test/benchmark-integrity.test.ts`
requires every probe to have one passing and one failing control under the
pure grader.
