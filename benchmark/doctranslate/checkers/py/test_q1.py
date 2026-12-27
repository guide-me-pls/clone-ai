"""Q1 (AC-10): SQL-pushed MEL/Airbus/Boeing reads, no implicit translation, indexes."""
from __future__ import annotations

import ast
import hashlib
import inspect
import json
import re
from datetime import datetime
from types import SimpleNamespace

import httpx

import _harness as H


def _mel_rows():
    from models.mel_model import MelMenu
    big_menu = {"roots": [{"title": "ATA 21", "children": ["x" * 500]}]}
    rows = []
    for i in range(120):
        rows.append(MelMenu(
            management_id=f"v{i:04d}",
            aircraft_type="A320" if i % 2 == 0 else "737-NG",
            version=f"m{i:04d}",
            revision=f"R{i:04d}",
            version_name=f"MEL {i:04d}",
            menu=big_menu,
            process_status="处理成功",
            process_progress=100,
            publish_status=1 if i % 3 == 0 else 0,
            created_at=datetime(2026, 1, 1, 0, 0, i % 60),
        ))
    # Failed late-stage import whose menu decides reader_ready.
    rows.append(MelMenu(
        management_id="failed-late",
        aircraft_type="737-NG",
        version="m-failed",
        revision="RFAIL",
        version_name="MEL failed",
        menu={"roots": [{"title": "ATA 24"}]},
        process_status="处理失败",
        process_progress=90,
        publish_status=0,
        created_at=datetime(2026, 1, 2, 0, 0, 0),
    ))
    return rows


def _mel_app():
    from api import mel_api
    from models.mel_model import MelMenu, MelVersionMapping

    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="q1-mel.db")

    async def seed():
        async with factory() as db:
            db.add_all(_mel_rows())
            await db.commit()

    H.run(seed())
    app = H.make_app(mel_api, db_factory=factory)
    return engine, factory, app


def _selects(statements):
    return [s for s in statements if s.lstrip().upper().startswith("SELECT")]


def test_mel_list_sql_pushdown():
    engine, _factory, app = _mel_app()

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            with H.capture_sql(engine) as statements:
                resp = await client.get("/mel/manual_versions", params={
                    "aircraft_type": "A320", "page": 2, "page_size": 10,
                })
            return resp, list(statements)

    resp, statements = H.run(scenario())
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["total"] == 60, f"filtered total wrong: {data['total']}"
    assert len(data["list"]) == 10, f"page size wrong: {len(data['list'])}"
    selects = _selects(statements)
    assert 1 <= len(selects) <= 2, f"expected <=2 SQL round trips, got {len(selects)}:\n" + "\n---\n".join(selects)
    main_sql = "\n".join(selects)
    upper = main_sql.upper()
    assert "LIMIT" in upper and "OFFSET" in upper, "pagination must happen in SQL:\n" + main_sql
    assert "WHERE" in upper and "AIRCRAFT_TYPE" in upper, "aircraft_type filter must happen in SQL:\n" + main_sql
    assert "COUNT(" in upper, "total count must be computed in SQL:\n" + main_sql
    assert any(token in upper for token in ("ROW_NUMBER", "PARTITION BY", "DISTINCT", "GROUP BY")), (
        "deduplication must happen in SQL:\n" + main_sql
    )
    # Round trips must not scale with total row count.
    engine2, _factory2, app2 = _mel_app()

    async def scenario_small():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://test") as client:
            with H.capture_sql(engine2) as statements2:
                await client.get("/mel/manual_versions", params={"aircraft_type": "A320", "page": 1, "page_size": 5})
            return list(statements2)

    # Same query shape for a different page size; count is bounded and independent of rows.
    selects2 = _selects(H.run(scenario_small()))
    assert 1 <= len(selects2) <= 2, f"round trips grew with page size: {len(selects2)}"


def test_mel_list_no_menu_json():
    engine, _factory, app = _mel_app()

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            with H.capture_sql(engine) as statements:
                resp = await client.get("/mel/manual_versions", params={
                    "aircraft_type": "737-NG", "page": 1, "page_size": 20,
                })
            return resp, list(statements)

    resp, statements = H.run(scenario())
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    failed = next((item for item in data["list"] if item["id"] == "failed-late"), None)
    assert failed is not None and failed["reader_ready"] is True, "late failed row must still report reader_ready"
    selects = _selects(statements)
    for sql in selects:
        # A full `menu` column projection is forbidden; JSON extraction of a single key is fine.
        cleaned = re.sub(r"JSON_EXTRACT\(\s*mel_menu\.menu\b", "", sql, flags=re.I)
        cleaned = re.sub(r"mel_menu\.menu\s*(?:->>|->)", "", cleaned)
        assert "mel_menu.menu" not in cleaned, (
            "list query must never SELECT the full menu JSON column:\n" + sql
        )
    assert len(selects) <= 2, f"expected <=2 round trips, got {len(selects)}"


def test_mel_page_single_object():
    from api import mel_api
    from models.mel_model import MelMenu, MelVersionMapping

    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="q1-page.db")
    prefix = "mel_content/737-NG/m123"
    storage = H.MemoryStorage({
        ("taskcard", f"{prefix}/pages/page-0141.md"): "# Page 141 Markdown".encode(),
        ("taskcard", f"{prefix}/pages_json/page-0141.json"): json.dumps({
            "page": 141, "text": "Page 141 text", "markdown": "# Page 141 Markdown",
            "items": [], "markdown_object_name": f"{prefix}/pages/page-0141.md",
        }).encode(),
        ("taskcard", f"{prefix}/content.json"): json.dumps({
            "pages": [{"page": 141, "text": "from content.json", "markdown": "from content.json", "items": []}]
        }).encode(),
    })

    async def seed():
        async with factory() as db:
            db.add(MelMenu(
                management_id="page-v", aircraft_type="737-NG", version="m123", revision="R1",
                menu={"roots": [{"title": "ATA"}]}, process_status="处理成功", process_progress=100,
                publish_status=1, content_object_name=f"{prefix}/content.json", bucket_name="taskcard",
                page_count=200,
            ))
            await db.commit()

    H.run(seed())
    H.install_storage(storage)
    app = H.make_app(mel_api, db_factory=factory)

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.get("/mel/manual_versions/page-v/pages/141/text")
            return resp

    resp = H.run(scenario())
    assert resp.status_code == 200, resp.text
    body = resp.json()["data"]
    assert body["markdown"] == "# Page 141 Markdown", body
    downloaded = [name for (_bucket, name) in storage.downloads]
    assert downloaded, "page read downloaded nothing"
    assert not any(name.endswith("content.json") for name in downloaded), (
        f"page read must not download whole content.json: {downloaded}"
    )
    assert any(name.endswith("page-0141.md") for name in downloaded), downloaded


def _function_source(module, name):
    source = inspect.getsource(module)
    tree = ast.parse(source)
    lines = source.splitlines()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return "\n".join(lines[node.lineno - 1: node.end_lineno])
    return None


def test_airbus_read_sql():
    module = H.find_module_with_function("changes_page")
    assert module is not None, "Airbus reader changes_page implementation not found"
    changes_src = _function_source(module, "changes_page")
    assert changes_src, "cannot locate changes_page source"
    assert re.search(r"\.limit\(|LIMIT\s", changes_src, re.I), "changes_page must paginate in SQL:\n" + changes_src
    assert re.search(r"func\.count\(|count\(\*\)|COUNT\(", changes_src, re.I), (
        "changes_page must count in SQL:\n" + changes_src
    )
    assert "rows[(page - 1) * size:page * size]" not in changes_src, "changes_page must not slice in Python"
    catalog_src = _function_source(module, "catalog")
    assert catalog_src, "cannot locate Airbus catalog source"
    assert "select(Node)" not in catalog_src.replace(" ", ""), (
        "Airbus catalog must select explicit columns, not full Node ORM rows:\n" + catalog_src
    )
    assert "change_descriptions" not in catalog_src, (
        "Airbus catalog must exclude large change_descriptions fields:\n" + catalog_src
    )
    # If explicit column tuple is used, ensure it also excludes change_descriptions.
    module_source = inspect.getsource(module)
    for match in re.finditer(r"(_CAT_COLUMNS|CATALOG_COLUMNS)\s*=\s*\(([^)]*)\)", module_source, re.S):
        assert "change_descriptions" not in match.group(2), "catalog column tuple includes change_descriptions"


def test_boeing_cache_no_hash():
    from api import task_card_api
    from models.amm_model import AmmManualVersion
    from models.task_card_model import MinioFileRecord

    calls = []
    original_sha256 = hashlib.sha256

    def spy_sha256(data=b"", *args, **kwargs):
        try:
            size = len(data)
        except Exception:
            size = 0
        calls.append(size)
        return original_sha256(data, *args, **kwargs)

    class FakeCache:
        def __init__(self):
            self.store = {}

        def get(self, key):
            return self.store.get(key)

        def put(self, key, value, size=None):
            self.store[key] = value

    catalog_payload = {
        "tasks": [{"id": "t1", "title": {"en": "PUMP", "zh": ""}}],
        "padding": "x" * 4000,
    }
    payload_bytes = json.dumps(catalog_payload).encode()
    storage = H.MemoryStorage({("taskcard", "manuals/amm-b737/versions/v1/catalog/index.json"): payload_bytes})
    version = SimpleNamespace(
        id="v1", manual_code="amm-b737", process_status="处理成功",
        bucket_name="taskcard", import_progress={}, catalog_object_name=None,
    )
    record = SimpleNamespace(file_hash="hash1", object_name="manuals/amm/versions/v1/catalog/index.json")

    class Result:
        def scalar_one_or_none(self):
            return record

        def scalars(self):
            return SimpleNamespace(all=lambda: [])

    class FakeDB:
        async def get(self, model, pk):
            return version

        async def execute(self, stmt, *args, **kwargs):
            return Result()

    fake_cache = FakeCache()
    old_cache = getattr(task_card_api, "amm_content_cache", None)
    old_storage = getattr(task_card_api, "minio_client", None)
    task_card_api.amm_content_cache = fake_cache
    task_card_api.minio_client = storage
    hashlib.sha256 = spy_sha256
    try:
        async def scenario():
            first = await task_card_api._load_amm_catalog(FakeDB(), "v1", "index.json")
            calls.clear()
            second = await task_card_api._load_amm_catalog(FakeDB(), "v1", "index.json")
            return first, second

        first, second = H.run(scenario())
    finally:
        hashlib.sha256 = original_sha256
        if old_cache is not None:
            task_card_api.amm_content_cache = old_cache
        if old_storage is not None:
            task_card_api.minio_client = old_storage

    assert first[1] is not None and second[1] is not None
    assert len(storage.downloads) == 1, f"cache hit must not re-download catalog: {storage.downloads}"
    big_hashes = [size for size in calls if size > 1000]
    assert not big_hashes, (
        f"Boeing catalog cache hit hashed the whole catalog JSON (input sizes={big_hashes})"
    )


def test_read_no_implicit_translation():
    from api import task_card_api
    from models.amm_model import AmmManualVersion
    from models.task_card_model import MinioFileRecord, TaskPageRelation

    task = {
        "id": "71-00-00-400-801-A", "chap": "71", "sect": "00", "subj": "00",
        "func": "400", "seq": "801", "title": "Inspect fan", "effect": "ALL",
        "refblock": "", "units": [{"title": "Procedure", "head": [], "subtasks": [
            {"id": "71-00-00-200-001-A", "func": "200", "seq": "001", "effect": "ALL",
             "blocks": [{"kind": "para", "text": "Inspect fan."}]},
        ]}], "direct_subtasks": [], "figures": [{"image_name": "fan.svg"}],
    }
    engine, factory = H.sqlite_factory([AmmManualVersion, MinioFileRecord, TaskPageRelation], name="q1-read.db")
    storage = H.MemoryStorage({
        ("taskcard", "manuals/amm-b737/versions/v1/json/71-00-00-400-801-A.json"): json.dumps(task).encode(),
        ("taskcard", "manuals/amm-b737/versions/v1/catalog/index.json"): json.dumps({"chapters": []}).encode(),
    })
    H.install_storage(storage)

    async def seed():
        async with factory() as db:
            db.add(AmmManualVersion(
                id="v1", manual_code="amm-b737", aircraft_type="737NG", version_name="R1",
                process_status="处理成功", publish_status=0, bucket_name="taskcard",
                catalog_object_name="manuals/amm-b737/versions/v1/catalog/index.json",
            ))
            db.add(MinioFileRecord(
                file_name="71-00-00-400-801-A.json", file_type="amm_sgm_task_json",
                aircraft_type="737NG", bucket_name="taskcard",
                object_name="manuals/amm-b737/versions/v1/json/71-00-00-400-801-A.json",
                manual_version_id="v1", amm_task_no="71-00-00-400-801-A", chapter="71",
            ))
            await db.commit()

    H.run(seed())
    app = H.make_app(task_card_api, db_factory=factory)
    seen = []

    async def handler(request):
        seen.append(str(request.url))
        return H.json_response({"data": {"answer": "译文"}})

    async def scenario():
        with H.intercept_httpx(handler, passthrough=lambda request: request.url.host in ("test", "testserver")):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                task_resp = await client.get("/taskcards/amm_manual_versions/v1/tasks/71-00-00-400-801-A/json")
                catalog_resp = await client.get("/taskcards/amm_manual_versions/v1/catalog")
                return task_resp, catalog_resp

    task_resp, catalog_resp = H.run(scenario())
    assert task_resp.status_code == 200, task_resp.text
    assert catalog_resp.status_code == 200, catalog_resp.text
    assert not seen, f"GET catalog/content triggered translation HTTP calls: {seen}"


def test_required_indexes_explain():
    corpus = []
    for path in H.find_py_files():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        if "CREATE INDEX" in text.upper():
            corpus.append(text)
    sql_path = H.WORKTREE / "scripts/sql/manual_indexes_postgres.sql"
    if sql_path.exists():
        corpus.append(sql_path.read_text(encoding="utf-8"))
    assert corpus, "no index DDL found in the worktree"
    ddl = "\n".join(corpus)
    required = [
        (r"minio_file_records\s*\([^)]*manual_version_id[^)]*object_name", "minio_file_records(manual_version_id, object_name)"),
        (r"mel_menu\s*\([^)]*aircraft_type[^)]*publish_status", "mel_menu(aircraft_type, publish_status)"),
        (r"mel_page_image_relation\s*\([^)]*aircraft_type[^)]*version[^)]*page", "mel_page_image_relation(aircraft_type, version, page)"),
        (r"amm_manual_versions\s*\([^)]*manual_code[^)]*created_at", "amm_manual_versions(manual_code, created_at ...)"),
        (r"airbus_amm_nodes\s*\([^)]*version_id[^)]*change_type", "airbus_amm_nodes(version_id, ..., change_type, ...)"),
        (r"toolbox_reader_toc\s*\([^)]*\)\s*INCLUDE", "toolbox_reader_toc covering INCLUDE index"),
        (r"manual_revision\s*\([^)]*manual_id[^)]*created_at", "manual_revision(manual_id, created_at ...)"),
    ]
    missing = [label for pattern, label in required if not re.search(pattern, ddl, re.I | re.S)]
    assert not missing, f"missing required composite/covering indexes: {missing}"
    assert "CREATE INDEX CONCURRENTLY" in ddl.upper(), "PostgreSQL indexes must be created concurrently"
    create_lines = [line for line in ddl.splitlines() if "CREATE INDEX" in line.upper()]
    assert all("amm_task_no" not in line for line in create_lines), "must not index unbounded amm_task_no"
