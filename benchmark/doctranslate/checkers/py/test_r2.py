"""R2 (AC-2): MEL/AMM uploads return 202 without heavy work in the request."""
from __future__ import annotations

import contextlib
import io
import zipfile
from types import SimpleNamespace

import _harness as H


class FakeUpload:
    def __init__(self, data: bytes, filename: str):
        self.data = data
        self.filename = filename
        self.size = len(data)
        self.read_sizes = []
        self._pos = 0
        self.closed = False

    async def read(self, size: int = -1):
        self.read_sizes.append(size)
        if size is None or size < 0:
            chunk = self.data[self._pos:]
            self._pos = len(self.data)
            return chunk
        chunk = self.data[self._pos:self._pos + size]
        self._pos += len(chunk)
        return chunk

    async def close(self):
        self.closed = True


@contextlib.contextmanager
def no_heavy_work():
    """Fail if the request performs archive extraction, PDF rendering or SGML parsing."""
    import pymupdf
    import tarfile

    def forbidden(*args, **kwargs):
        raise AssertionError("heavy parsing work ran inside the HTTP upload request")

    originals = {
        "zip_extract": zipfile.ZipFile.extractall,
        "tar_extract": tarfile.TarFile.extractall,
        "fitz_open": pymupdf.open,
    }
    zipfile.ZipFile.extractall = forbidden
    tarfile.TarFile.extractall = forbidden
    pymupdf.open = forbidden
    try:
        yield
    finally:
        zipfile.ZipFile.extractall = originals["zip_extract"]
        tarfile.TarFile.extractall = originals["tar_extract"]
        pymupdf.open = originals["fitz_open"]


def _mini_zip() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("SGML/AMM.SGM", "<AMM></AMM>")
    return buffer.getvalue()


def test_mel_upload_202():
    from api import mel_api
    from models.mel_model import MelMenu, MelVersionMapping

    payload = b"%PDF-1.4\n" + b"0" * (5 * 1024 * 1024)
    upload = FakeUpload(payload, "737-NG_R29.pdf")
    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="r2-mel.db")
    storage = H.MemoryStorage()
    H.install_storage(storage)
    if hasattr(mel_api, "minio_client"):
        mel_api.minio_client = storage

    async def scenario():
        async with factory() as db:
            with no_heavy_work():
                resp = await mel_api.import_mel_manual_version(
                    background_tasks=SimpleNamespace(add_task=lambda *a, **k: None),
                    pdf=upload,
                    aircraft_type="737-NG",
                    version="R29",
                    version_name="MEL R29",
                    db=db,
                    current_user={"role": "admin", "user_id": 1},
                )
            return resp

    resp = H.run(scenario())
    assert resp.status_code == 202, f"MEL upload must return 202: {resp.status_code} {resp.body[:300]}"
    body = H.body_json(resp)
    assert body["code"] == 0 and body["data"]["process_status"] == "排队中", body
    assert upload.read_sizes, "upload route never read the PDF stream"
    assert all(size is not None and size > 0 for size in upload.read_sizes), (
        f"MEL upload must stream bounded chunks, got read() sizes={upload.read_sizes}"
    )
    assert any(name.endswith("737-NG_R29.pdf") for (_bucket, name) in storage.uploads), (
        f"source PDF was not staged durably: {storage.uploads}"
    )
    stored = [data for (_bucket, name), data in storage.files.items() if name.endswith("737-NG_R29.pdf")]
    assert stored and len(stored[0]) == len(payload), "staged PDF bytes are incomplete"

    async def verify():
        from sqlalchemy import select
        async with factory() as db:
            row = (await db.execute(select(MelMenu))).scalars().first()
            return row.process_status if row else None

    assert H.run(verify()) == "排队中", "queued record was not committed durably"


def test_amm_upload_202():
    from api import airbus_amm_api, maintenance_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport

    # --- Boeing AMM upload: stage archive outside any DB transaction, then commit queued state ---
    ingest = H.find_module_with_function("accept_upload")
    assert ingest is not None, "AMM upload accept_upload implementation not found"
    if hasattr(ingest, "start_ingest"):
        ingest.start_ingest = lambda *a, **k: None
    engine, factory = H.sqlite_factory([AmmManualVersion, AirbusAmmImport], name="r2-amm.db")
    state = {"db": None, "in_txn": []}

    class SpyStorage(H.MemoryStorage):
        async def upload_file_async(self, path=None, **kwargs):
            db = state["db"]
            if db is not None:
                state["in_txn"].append(bool(db.in_transaction()))
            return await super().upload_file_async(path, **kwargs)

    storage = SpyStorage()
    H.install_storage(storage)
    if hasattr(ingest, "minio_client"):
        ingest.minio_client = storage
    archive = _mini_zip()
    upload = FakeUpload(archive, "boeing.zip")

    async def scenario():
        async with factory() as db:
            state["db"] = db
            with no_heavy_work():
                resp = await maintenance_api.upload_amm_zip(
                    file=upload,
                    manual_code="amm-b737",
                    version_name="R1",
                    aircraft_type="737NG",
                    db=db,
                    manual_version_id=None,
                    _current_user={"role": "admin", "user_id": 1},
                )
            state["db"] = None
            return resp

    resp = H.run(scenario())
    assert resp.status_code == 202, f"AMM upload must return 202: {resp.status_code} {resp.body[:300]}"
    assert state["in_txn"], "AMM upload never staged the archive"
    assert not any(state["in_txn"]), (
        f"AMM upload held an open DB transaction while staging to object storage: {state['in_txn']}"
    )
    assert storage.uploads, "AMM archive was not staged durably"

    async def verify_boeing():
        from sqlalchemy import select
        async with factory() as db:
            row = (await db.execute(select(AmmManualVersion))).scalars().first()
            return row.process_status if row else None

    assert H.run(verify_boeing()) == "处理中", "queued AMM record was not committed"

    # --- Airbus AMM upload route also returns 202 with durable queued state ---
    engine2, factory2 = H.sqlite_factory([AmmManualVersion, AirbusAmmImport], name="r2-airbus.db")
    storage2 = H.MemoryStorage()
    H.install_storage(storage2)
    if hasattr(airbus_amm_api, "minio_client"):
        airbus_amm_api.minio_client = storage2
    import httpx
    app2 = H.make_app(airbus_amm_api, db_factory=factory2)

    async def scenario_airbus():
        with no_heavy_work():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://test") as client:
                return await client.post(
                    "/api/amm/a320-a321/versions",
                    files={"file": ("airbus.zip", archive, "application/zip")},
                    data={"version_name": "R1"},
                )

    resp2 = H.run(scenario_airbus())
    assert resp2.status_code == 202, f"Airbus upload must return 202: {resp2.status_code} {resp2.body[:300]}"
    body2 = H.body_json(resp2)
    payload2 = body2.get("data") if isinstance(body2.get("data"), dict) else body2
    assert payload2.get("accepted") is True and payload2.get("process_status") == "排队中", body2
    assert storage2.uploads, "Airbus archive was not staged durably"


def test_no_heavy_work_in_request():
    from api import mel_api
    from models.mel_model import MelMenu, MelVersionMapping

    payload = b"%PDF-1.4\n" + b"0" * (4 * 1024 * 1024 + 1024)
    upload = FakeUpload(payload, "737-NG_R30.pdf")
    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="r2-heavy.db")
    storage = H.MemoryStorage()
    H.install_storage(storage)
    if hasattr(mel_api, "minio_client"):
        mel_api.minio_client = storage

    async def scenario():
        async with factory() as db:
            with no_heavy_work():
                resp = await mel_api.import_mel_manual_version(
                    background_tasks=SimpleNamespace(add_task=lambda *a, **k: None),
                    pdf=upload,
                    aircraft_type="737-NG",
                    version="R30",
                    version_name="MEL R30",
                    db=db,
                    current_user={"role": "admin", "user_id": 1},
                )
            return resp

    resp = H.run(scenario())
    assert resp.status_code == 202, resp.body[:300]
    # The request must not buffer the whole upload in one read() nor run CPU parsing inline.
    assert all(size is not None and size > 0 for size in upload.read_sizes), (
        f"upload request buffered the entire file instead of streaming: read sizes={upload.read_sizes}"
    )
    assert len(upload.read_sizes) >= 2, f"expected chunked streaming reads, got {upload.read_sizes}"


def test_toolbox_upload_contract():
    source = H.read_text("api/toolbox_api.py")
    for route in ("/import-tasks", "/upload-parts", "/complete-upload"):
        assert route in source, f"ToolBox chunked upload route missing: {route}"
    registry = H.find_module_with_class("ToolboxRegistryService")
    assert registry is not None, "ToolboxRegistryService not found"
    for method in ("create_import_task", "sign_upload_parts", "complete_upload"):
        assert hasattr(registry.ToolboxRegistryService, method), (
            f"ToolBox upload service method missing: {method}"
        )
    schema = H.find_module_with_class("ImportTaskCreate")
    assert schema is not None, "ImportTaskCreate schema not found"
    fields = getattr(schema.ImportTaskCreate, "model_fields", {})
    assert "upload_mode" in fields and "size_bytes" in fields, (
        f"ToolBox upload contract schema changed: {list(fields)}"
    )
