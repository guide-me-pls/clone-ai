# Deterministic checker contracts

Phase 0 defines one deterministic checker contract per checkpoint. Checkers run
against the candidate worktree after the agent finishes; they must not call a
model, the network, a shared database, or the reference branch. Prefer behavior
tests with injected fakes over source-text assertions. Source-text/AST checks
are allowed only for invariants that are hard to observe at runtime (for
example, a forbidden import or an online-only DDL form). Reference-only tests
added on `62a8f6b` are qualification assets, not reusable fixtures: do not copy
them into prompts or checkers. Reuse the baseline `7c5f062` tests named below
where their assertions still match the new contract; update assertions only for
the behavior explicitly changed by the task spec.

## R1 — AC-1 parse budget (`checkers/r1-parse-budget`)

Use a behavior test with a controlled CPU task that records PID, active count
and elapsed time: submit more jobs than `parse_max_concurrent` across MEL,
Boeing AMM, Airbus AMM and ToolBox and assert the observed peak never exceeds
the configured budget, every CPU job runs in a `spawn` child PID, and the child
does not report `database` or `minio_client` in `sys.modules`. Run a
lightweight coroutine probe beside the CPU load and assert the event loop keeps
getting scheduled (no long stall). Add an AST/import guard only for the
`spawn` context and forbidden child imports. Reuse baseline
`tests/test_amm_parse_concurrency.py` (shared parse limit and runtime bounds)
and `tests/test_manual_load_isolation.py` (separate parse slot pool, subprocess
CPU pool, no DB/MinIO in child); `tests/test_toolbox_parse_runner.py` can supply
the existing subprocess-timeout fixture pattern.

## R2 — AC-2 upload 202 (`checkers/r2-upload-202`)

Use HTTP route behavior tests with temporary upload payloads and spies around
archive expansion, PDF rendering, SGML scanning and background enqueueing.
Assert MEL and AMM upload responses return `202` after the queued record is
durable, the request path performs none of the heavy operations, and a
background worker can later pick up the queued version. Keep a pass-to-pass
check that ToolBox's existing chunked direct-upload contract still works. Do
not assert internal helper names. Reuse baseline
`tests/test_amm_upload_service.py` (streaming upload and unsafe archive
rejection), `tests/test_mel_version_routes.py` (upload route contract),
`tests/test_airbus_amm_api.py` (Airbus upload `202` flow) and
`tests/test_toolbox_upload_minio.py` (ToolBox upload contract).

## T1 — AC-4 unified translation endpoint (`checkers/t1-unified-translation`)

Use a behavior test with an in-process `httpx.MockTransport` or local fake
server that records every request URL, active in-flight count and response
shape. Assert endpoint precedence (`MANUAL_TRANSLATION_API_URL` >
`[translation].api_url` > `api_text` > `amm_api_url`), `/api/translate`
normalization, no fallback to the hardcoded `10.236.167.96` host, one shared
semaphore bounded by `translation_max_concurrent`/environment override across
all manual families, and acceptance of both `data.answer` and top-level
`answer_rag`. Include a pass-to-pass check that existing translation callers
still work through the gateway. Reuse baseline
`tests/test_toolbox_translation.py` (deduplication and parallel-request limit),
`tests/test_toolbox_parse_worker.py` (translation queue limit),
`tests/test_amm_background_translation.py`,
`tests/test_amm_catalog_translation.py` and `tests/test_airbus_amm_api.py`
(shared parse/translation slots).

## T3 — AC-5 translation disabled (`checkers/t3-translation-disabled`)

Use behavior tests with a fake translation server and a log capture. With
`TOOLBOX_TRANSLATION_ENABLED=false`, assert every manual family's background
translation path makes zero HTTP requests and does not claim or scan
translation queues; English parse/read/publish still reaches the family's
ready state (Airbus English-ready, ToolBox parsed, Boeing reader-ready with a
translation-skipped marker), and saved translations remain readable. With
translation enabled and a fake endpoint that always raises `ConnectTimeout` or
`ConnectError`, assert the breaker opens after the configured threshold,
cooldown rejects new work without extra connection attempts, queues back off,
and warning logs are summarized rather than emitted per item or per second.
Reuse baseline `tests/test_toolbox_parse_worker.py`,
`tests/test_toolbox_translation.py`,
`tests/test_amm_background_translation.py` (English readable without
translating), `tests/test_amm_catalog_translation.py` (catalogue remains
publishable during translation) and `tests/test_amm_english_first.py`.

## T5 — AC-6 SVG translation off (`checkers/t5-svg-translation-off`)

Use behavior tests with synthetic SVG/CGM fixtures and a fake translation
server that records `/translate/svg` calls. Assert the default
`GraphicTranslationGateway`/`NullGraphicTranslationGateway` returns original
bytes or labels with zero network calls, a custom gateway can be injected,
ToolBox does not translate SVG labels and excludes untranslated SVG from
unfinished progress, Airbus AMM creates no `svg` translation queue item,
Boeing AMM never calls `/translate/svg` and still serves original images, and
body readiness/publishing is not blocked. Keep a pass-to-pass check that
CGM-to-SVG geometric conversion remains available. Reuse baseline
`tests/test_toolbox_translation.py` (SVG label handling),
`tests/test_airbus_amm_api.py` (CGM/SVG flow),
`tests/test_amm_graphic_assets.py`, `tests/test_amm_cgm_archive.py`,
`tests/test_amm_svg_xml_validation.py` and `tests/test_amm_shared_graphics.py`.

## L1 — AC-7 light publish (`checkers/l1-light-publish`)

Use behavior tests with SQL statement capture and spies around translation
HTTP, Elasticsearch, MinIO list/delete and catalog rebuild. Assert publish and
offline endpoints perform only a fixed-order short database transaction and
none of those side effects; publishing a new version atomically replaces the
same manual/aircraft published version while preserving
`expected_published_version_id` and idempotency; Airbus can publish when
English is ready; Airbus publish locks only the target, expected and published
rows rather than every historical version; and a published version still must
be offlined before deletion. Reuse baseline `tests/test_airbus_amm_api.py`
(publish/offline/delete flow), `tests/test_mel_management_service.py`
(publish/offline lock scope and published-delete guard),
`tests/test_mel_version_routes.py` and
`tests/test_amm_manual_management.py` (publish unpublishes peers and guards
offline).

## L2 — AC-8 MEL async delete (`checkers/l2-mel-async-delete`)

Use behavior tests with an isolated SQLite or PG schema plus in-memory
MinIO/ES fakes. Assert MEL and Airbus AMM DELETE commits the deleting intent
and returns `202` without object deletion in the request; Boeing keeps `202`;
ToolBox soft-delete hides data immediately and stops unfinished jobs. For MEL,
assert the product rules (unpublished and non-queued/processing only, published
must be offlined first, queued/processing `409`, deleting hidden from default
lists, read/search `404`, repeated DELETE idempotent, version number reserved
until cleanup completes), bounded background cleanup, S3 `remove_objects`
batches of at most 1000, best-effort ES cleanup that does not block DB cleanup,
DB child rows removed before parent rows, failure keeps deleting state with a
reason and retries, and restart resumes cleanup without blocking queries. Reuse
baseline `tests/test_mel_delete_service.py`, `tests/test_amm_delete_service.py`,
`tests/test_mel_management_service.py` (delete guards and background cleanup),
`tests/test_mel_version_routes.py`, `tests/test_amm_active_delete.py` and
`tests/test_airbus_amm_api.py` (update the old Airbus DELETE `200` assertion to
the new `202` contract).

## R4 — AC-9 restart recovery (`checkers/r4-restart-recovery`)

Use behavior tests with seeded SQLite/PG rows, a fake lock probe and fake
workers. Assert orphaned MEL `处理中` rows become `排队中` with the restart
requeue step and cleared failure reason and are claimed by the MEL drainer;
Boeing AMM refreshes heartbeat and resumes ingest/checkpoint work with its
lease; Airbus AMM parsing without a live lease is picked up again; FCOM
pending/processing jobs re-enqueue unpacking or resume from a complete
directory; ToolBox interrupted jobs without an execution token are requeued.
Assert live locks/leases are never disturbed, deleting/published/success rows
are untouched, and the retry ceiling stops infinite requeues. Add an AST check
that ToolBox recovery does not use the full-table JSONB `_attempt` scan. Reuse
baseline `tests/test_manual_restart_failover.py` (its old orphan-MEL-fails
assertion must be updated to the new requeue contract),
`tests/test_manual_load_isolation.py` (lease/parse slot),
`tests/test_toolbox_parse_worker.py` (polling and shutdown),
`tests/test_amm_recovery_service.py` and `tests/test_mel_management_service.py`
(stale index-worker reclaim).

## Q1 — AC-10 MEL list SQL (`checkers/q1-mel-list-sql`)

Use SQL capture and, on isolated PostgreSQL, `EXPLAIN`/index checks. Assert MEL
`list_versions` filters, deduplicates, counts and paginates in SQL, selects
only current-page non-large columns, never selects `menu` JSON, and uses at
most two SQL round trips independent of total row count; MEL page reads fetch
only the requested page Markdown/JSON object with a lightweight cache; Airbus
catalog excludes large change-description fields and `changes_page` counts and
paginates in SQL; Boeing catalog cache hits do not hash the whole catalog JSON;
all GET catalog/content endpoints return English without translation HTTP
calls; and the required btree composite indexes exist and are usable by the
target queries. Reuse baseline `tests/test_mel_management_service.py` (list
filters, pagination and deferred menu), `tests/test_mel_version_routes.py`,
`tests/test_amm_read_cache.py`, `tests/test_amm_background_translation.py`
(versioned English read without translating),
`tests/test_airbus_amm_api.py` (catalog/changes) and
`tests/test_toolbox_reader_layout.py`. Node browser tests are not used in
Phase 0; AC-12 frontend checks belong to a later phase.

## Q5 — AC-13 index script and docs (`checkers/q5-index-script-docs`)

Use file/document checks plus CLI behavior tests on an isolated PostgreSQL 16
schema. Assert `docs/changes/manual-runtime-refactor/schema-change-notes.md`
lists each new index per table with rationale, affected SQL, exact DDL, lock
impact, rollback `DROP INDEX`, ToolBox covering-index rationale, and the
zero-new-tables/columns/FK/constraints statement. Run
`scripts/ensure_manual_indexes.py` with `--check`, `--apply`, `--schema`,
`--only` and `--drop-invalid`; assert idempotent creation of public and ToolBox
covering indexes, live ToolBox schema resolution through
`ToolboxSettings.load().schema`, whitelist rejection of unsafe schema names,
and online-only `CREATE INDEX CONCURRENTLY` DDL with no `ALTER TABLE` or
column/constraint changes. Reuse baseline `tests/test_toolbox_registry.py`
(ToolBox settings/schema), `tests/test_manual_database_upgrade.py` (additive,
repeatable DDL and no index on unbounded `amm_task_no`) and
`tests/test_manual_load_isolation.py` (config `.toml` unchanged). No baseline
test directly covers the new index CLI, so the checker must add its own
isolated PG behavior test.
