"""L2 (AC-8): async delete intent, MEL product rules, batch cleanup, restart safety."""
from __future__ import annotations

import asyncio
import contextlib
import time
import uuid
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
from sqlalchemy import event, select

import _harness as H


def _mel_delete_module():
    module = H.find_module_with_function("physical_version_id")
    assert module is not None, "MEL delete implementation not found"
    return module


def _amm_delete_module():
    module = H.find_module_with_function("version_prefix")
    assert module is not None, "AMM delete implementation not found"
    return module


@contextlib.asynccontextmanager
async def _acquired(*_args, **_kwargs):
    yield True


def _s3_error(code: str, message: str = "err"):
    import urllib3
    from minio.error import S3Error
    return S3Error(
        urllib3.HTTPResponse(status=404 if code == "NoSuchBucket" else 500),
        code, message, None, "req", "host",
    )


class DeleteStorage(H.MemoryStorage):
    def __init__(self, names=None, *, no_such_bucket=False, block=None):
        super().__init__()
        self.names = list(names or [])
        self.no_such_bucket = no_such_bucket
        self.block = block
        self.batches = []
        self.removed = []
        self.client = SimpleNamespace(
            remove_objects=self._remove_objects,
            bucket_exists=lambda bucket: False,
        )

    def _remove_objects(self, bucket, objects):
        batch = [getattr(item, "name", str(item)) for item in objects]
        self.batches.append(batch)
        self.removed.extend((bucket, name) for name in batch)
        return iter(())

    async def list_files_async(self, *, bucket_name=None, prefix="", recursive=True, **kwargs):
        self.lists.append((bucket_name, prefix))
        if self.block is not None:
            started, release = self.block
            started.set()
            await release.wait()
        if self.no_such_bucket:
            raise _s3_error("NoSuchBucket", "bucket does not exist")
        return [name for name in self.names if name.startswith(prefix)]


def _mel_models():
    from models.mel_model import (
        MelEntryPageRelation, MelMenu, MelPageImageRelation, MelVersionMapping,
    )
    from models.task_card_model import MinioFileRecord
    return [MelMenu, MelVersionMapping, MelPageImageRelation, MelEntryPageRelation, MinioFileRecord]


def _seed_mel_deleting(factory, *, management_id="v1", aircraft="737-NG", storage="mstore1",
                       status="删除中", bucket="taskcard", revision="R1", extra_duplicate=False):
    from models.mel_model import (
        MelEntryPageRelation, MelMenu, MelPageImageRelation, MelVersionMapping,
    )
    from models.task_card_model import MinioFileRecord

    async def seed():
        async with factory() as db:
            rows = [
                MelMenu(
                    management_id=management_id, aircraft_type=aircraft, version=storage,
                    menu={}, revision=revision, process_status=status, publish_status=0,
                    bucket_name=bucket,
                    source_object_name=f"mel_source/{aircraft}/{storage}/src.pdf",
                    content_object_name=f"mel_content/{aircraft}/{storage}/content.json",
                ),
            ]
            if extra_duplicate:
                rows.append(MelMenu(
                    management_id=None, aircraft_type=aircraft, version=storage,
                    menu={}, revision=revision, process_status=status, publish_status=0,
                    bucket_name="archive-bucket",
                    source_object_name=f"mel_source/{aircraft}/{storage}/src-copy.pdf",
                ))
            db.add_all(rows)
            db.add(MelVersionMapping(aircraft_type=aircraft, display_version=revision,
                                     storage_version=storage, is_current=1))
            db.add(MelPageImageRelation(aircraft_type=aircraft, version=storage, page=1, relation_id=1))
            db.add(MelEntryPageRelation(aircraft_type=aircraft, storage_version=storage,
                                        entry_no="21-01", page=1, title="t", entry_type="dispatch"))
            db.add(MinioFileRecord(file_name="p1.jpg", file_type="mel_image", aircraft_type=aircraft,
                                   bucket_name=bucket,
                                   object_name=f"mel_image/{aircraft}/{storage}/page-0001.jpg"))
            await db.commit()
            return rows[0].id

    return H.run(seed())


def test_delete_intent_202():
    from api import airbus_amm_api, mel_api, task_card_api, toolbox_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport, AirbusAmmTranslationItem
    from models.mel_model import MelMenu, MelVersionMapping
    from models.task_card_model import MinioFileRecord

    # ---- MEL DELETE: 202, intent committed, no inline MinIO/ES work ----
    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="l2-intent-mel.db")

    async def seed_mel():
        async with factory() as db:
            db.add_all([
                MelMenu(management_id="del-1", aircraft_type="737-NG", version="m123",
                        revision="R1", version_name="Target", menu={"roots": [{"title": "x"}]},
                        process_status="处理成功", process_progress=100, publish_status=0,
                        bucket_name="taskcard", page_count=1),
                MelMenu(management_id="keep-1", aircraft_type="737-NG", version="m456",
                        revision="R2", version_name="Other", menu={},
                        process_status="处理成功", process_progress=100, publish_status=1,
                        bucket_name="taskcard"),
            ])
            await db.commit()

    H.run(seed_mel())
    started = []
    old_start = getattr(mel_api, "start_mel_delete", None)
    mel_api.start_mel_delete = lambda key: started.append(key) or True
    storage = DeleteStorage()
    H.install_storage(storage)
    if hasattr(mel_api, "minio_client"):
        mel_api.minio_client = storage
    app = H.make_app(mel_api, db_factory=factory)

    async def mel_scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            response = await client.delete("/mel/manual_versions/del-1")
            listed = await client.get("/mel/manual_versions")
            again = await client.delete("/mel/manual_versions/del-1")
            return response, listed, again

    try:
        response, listed, again = H.run(mel_scenario())
    finally:
        if old_start is not None:
            mel_api.start_mel_delete = old_start
    assert response.status_code == 202, response.text
    assert response.json()["data"]["process_status"] == "删除中"
    assert [item["id"] for item in listed.json()["data"]["list"]] == ["keep-1"]
    assert again.status_code in (200, 202), again.text
    assert started and "del-1" in started
    assert not storage.batches, "MEL DELETE performed object deletion inline"

    # ---- Airbus DELETE: 202 + deleting intent + scheduled background cleanup ----
    engine_a, factory_a = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport, AirbusAmmTranslationItem],
        name="l2-intent-airbus.db",
    )

    async def seed_airbus():
        async with factory_a() as db:
            db.add(AmmManualVersion(
                id="del-airbus", manual_code="amm-a320-a321", aircraft_type="A320/A321",
                version_name="R90", process_status="全部翻译成功", publish_status=0,
            ))
            db.add(AirbusAmmImport(version_id="del-airbus", source_size=10, queued_at=datetime.now()))
            db.add(AirbusAmmTranslationItem(
                version_id="del-airbus", kind="task", item_key="T1", ordinal=1, state="queued",
            ))
            await db.commit()

    H.run(seed_airbus())
    started_airbus = []
    old_airbus_start = getattr(airbus_amm_api, "start_airbus_delete", None)
    if old_airbus_start is not None:
        airbus_amm_api.start_airbus_delete = lambda vid: started_airbus.append(vid) or True
    old_cancel = getattr(airbus_amm_api, "cancel_amm_runs", None)
    if old_cancel is not None:
        airbus_amm_api.cancel_amm_runs = lambda *a, **k: None
    storage_a = DeleteStorage()
    H.install_storage(storage_a)
    if hasattr(airbus_amm_api, "minio_client"):
        airbus_amm_api.minio_client = storage_a
    app_a = H.make_app(airbus_amm_api, db_factory=factory_a)

    async def airbus_scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app_a), base_url="http://test") as client:
            start = time.monotonic()
            resp = await client.delete("/api/amm/a320-a321/versions/del-airbus")
            elapsed = time.monotonic() - start
            listed_resp = await client.get("/api/amm/a320-a321/versions")
            return resp, elapsed, listed_resp

    try:
        resp, elapsed, listed_resp = H.run(airbus_scenario())
    finally:
        if old_airbus_start is not None:
            airbus_amm_api.start_airbus_delete = old_airbus_start
        if old_cancel is not None:
            airbus_amm_api.cancel_amm_runs = old_cancel
    assert resp.status_code == 202, f"Airbus DELETE must return 202 immediately: {resp.status_code} {resp.text}"
    assert elapsed < 0.5, f"Airbus DELETE took too long: {elapsed:.3f}s"
    assert all(item["id"] != "del-airbus" for item in listed_resp.json()["items"]), (
        "deleting Airbus version must disappear from default list"
    )
    assert not storage_a.batches, "Airbus DELETE performed object deletion inline"
    if old_airbus_start is not None:
        assert started_airbus == ["del-airbus"], f"Airbus background cleanup was not scheduled: {started_airbus}"

    async def check_airbus():
        async with factory_a() as db:
            version = await db.get(AmmManualVersion, "del-airbus")
            job = await db.get(AirbusAmmImport, "del-airbus")
            item = (await db.execute(select(AirbusAmmTranslationItem))).scalars().first()
            return version.process_status, job.deleted_at, item.state

    status, deleted_at, item_state = H.run(check_airbus())
    assert status == "删除中", f"Airbus delete intent must persist 删除中, got {status}"
    assert deleted_at is not None
    assert item_state == "cancelled", f"queued translation item was not cancelled: {item_state}"

    # ---- Boeing AMM DELETE keeps 202 ----
    engine_b, factory_b = H.sqlite_factory([AmmManualVersion, MinioFileRecord], name="l2-intent-boeing.db")

    async def seed_boeing():
        async with factory_b() as db:
            db.add(AmmManualVersion(
                id="del-boeing", manual_code="amm-b737", aircraft_type="737NG",
                version_name="R1", process_status="处理成功", publish_status=0,
            ))
            await db.commit()

    H.run(seed_boeing())
    old_boeing_start = getattr(task_card_api, "start_delete", None)
    if old_boeing_start is not None:
        task_card_api.start_delete = lambda vid: True

    async def boeing_scenario():
        async with factory_b() as db:
            resp_b = await task_card_api.delete_amm_manual_version(
                "del-boeing", db=db, _current_user={"role": "admin"},
            )
            row = await db.get(AmmManualVersion, "del-boeing")
            return resp_b, row.process_status

    try:
        resp_b, status_b = H.run(boeing_scenario())
    finally:
        if old_boeing_start is not None:
            task_card_api.start_delete = old_boeing_start
    assert resp_b.status_code == 202, resp_b.body[:300]
    assert status_b == "删除中"

    # ---- ToolBox soft-delete route contract (service owns soft delete + job cancellation) ----
    fake_service = SimpleNamespace(
        delete_version=AsyncMock(return_value={"version_id": str(uuid.UUID("a" * 32)), "deleted": True}),
    )
    old_service = toolbox_api.service
    old_actor = getattr(toolbox_api, "_actor", None)
    toolbox_api.service = fake_service
    toolbox_api._actor = AsyncMock(return_value=1)
    try:
        async def toolbox_delete():
            return await toolbox_api.delete_manual_version(
                version_id=str(uuid.UUID("a" * 32)),
                current_user={"role": "admin"},
                db=SimpleNamespace(),
            )
        tb_resp = H.run(toolbox_delete())
    finally:
        toolbox_api.service = old_service
        if old_actor is not None:
            toolbox_api._actor = old_actor
    assert tb_resp.status_code == 200
    fake_service.delete_version.assert_awaited_once()
    registry = H.find_module_with_class("ToolboxRegistryService")
    delete_src = __import__("inspect").getsource(registry.ToolboxRegistryService.delete_version)
    assert "deleted_at" in delete_src and "toolbox_parse_job" in delete_src, (
        "ToolBox soft delete must hide data immediately and cancel queued parse jobs"
    )


def test_mel_delete_product_rules():
    from api import mel_api
    from models.mel_model import MelMenu, MelVersionMapping

    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="l2-rules.db")

    async def seed():
        async with factory() as db:
            db.add_all([
                MelMenu(management_id="pub", aircraft_type="737-NG", version="m1", revision="R1",
                        menu={}, process_status="处理成功", process_progress=100, publish_status=1),
                MelMenu(management_id="queued", aircraft_type="737-NG", version="m2", revision="R2",
                        menu={}, process_status="排队中", process_progress=0, publish_status=0),
                MelMenu(management_id="proc", aircraft_type="737-NG", version="m3", revision="R3",
                        menu={}, process_status="处理中", process_progress=10, publish_status=0),
                MelMenu(management_id="del", aircraft_type="737-NG", version="m4", revision="R4",
                        menu={}, process_status="处理成功", process_progress=100, publish_status=0,
                        bucket_name="taskcard", content_object_name="mel_content/737-NG/m4/content.json"),
                MelMenu(management_id="keep", aircraft_type="737-NG", version="m5", revision="R5",
                        menu={}, process_status="处理成功", process_progress=100, publish_status=1),
            ])
            await db.commit()

    H.run(seed())
    old_start = getattr(mel_api, "start_mel_delete", None)
    mel_api.start_mel_delete = lambda key: True
    app = H.make_app(mel_api, db_factory=factory)

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            out = {}
            out["pub"] = await client.delete("/mel/manual_versions/pub")
            out["queued"] = await client.delete("/mel/manual_versions/queued")
            out["proc"] = await client.delete("/mel/manual_versions/proc")
            out["del"] = await client.delete("/mel/manual_versions/del")
            out["default_list"] = await client.get("/mel/manual_versions")
            out["deleting_list"] = await client.get("/mel/manual_versions", params={"process_status": "删除中"})
            out["detail"] = await client.get("/mel/manual_versions/del")
            out["menu"] = await client.get("/mel/manual_versions/del/menu")
            out["pages"] = await client.get("/mel/manual_versions/del/pages")
            out["content"] = await client.get("/mel/manual_versions/del/content")
            out["entries"] = await client.get("/mel/manual_versions/del/entries")
            out["page_text"] = await client.get("/mel/manual_versions/del/pages/1/text")
            out["search"] = await client.get("/mel/manual_versions/del/search", params={"q": "x"})
            out["publish"] = await client.post("/mel/manual_versions/del/publish")
            out["again"] = await client.delete("/mel/manual_versions/del")
            return out

    try:
        out = H.run(scenario())
    finally:
        if old_start is not None:
            mel_api.start_mel_delete = old_start
    assert out["pub"].status_code == 409, "published version must be offlined before delete"
    assert out["queued"].status_code == 409, "queued version must not be deletable"
    assert out["proc"].status_code == 409, "processing version must not be deletable"
    assert out["del"].status_code == 202, out["del"].text
    default_ids = [item["id"] for item in out["default_list"].json()["data"]["list"]]
    assert "del" not in default_ids, f"deleting version leaked into default list: {default_ids}"
    deleting_ids = [item["id"] for item in out["deleting_list"].json()["data"]["list"]]
    assert "del" in deleting_ids, f"explicit 删除中 filter must show deleting version: {deleting_ids}"
    assert out["detail"].status_code == 200 and out["detail"].json()["data"]["process_status"] == "删除中"
    for key in ("menu", "pages", "content", "entries", "page_text", "search"):
        assert out[key].status_code == 404, f"deleting version read endpoint {key} must return 404, got {out[key].status_code}"
    assert out["publish"].status_code == 409, "deleting version must not be publishable"
    assert out["again"].status_code in (200, 202) and out["again"].json()["code"] == 0, (
        "repeated DELETE must be idempotent success"
    )


def test_background_batch_cleanup():
    from models.mel_model import (
        MelEntryPageRelation, MelMenu, MelPageImageRelation, MelVersionMapping,
    )
    from models.task_card_model import MinioFileRecord

    # ---- MEL: batches <= 1000, child rows before parent rows, NoSuchBucket tolerated ----
    module = _mel_delete_module()
    engine, factory = H.sqlite_factory(_mel_models(), name="l2-batch-mel.db")
    row_id = _seed_mel_deleting(factory)
    names = [f"mel_image/737-NG/mstore1/page-{i:04d}.jpg" for i in range(2301)]
    storage = DeleteStorage(names=names)
    module.AsyncSessionLocal = factory
    module.import_lease = _acquired
    module._delete_mel_entries = AsyncMock(return_value=0)
    module.minio_client = storage
    H.install_storage(storage)

    async def run_cleanup():
        with H.capture_sql(engine) as statements:
            deleted = await module.delete_version(row_id)
        return deleted, list(statements)

    deleted, statements = H.run(run_cleanup())
    assert deleted >= 2301, f"expected all objects deleted, got {deleted}"
    assert all(len(batch) <= 1000 for batch in storage.batches), (
        f"S3 remove_objects batches must be <=1000: {[len(batch) for batch in storage.batches]}"
    )
    assert sum(len(batch) for batch in storage.batches) == 2303, (
        f"expected 2301 listed + 2 explicit objects deleted, got {sum(len(b) for b in storage.batches)}"
    )
    deletes = [sql for sql in statements if sql.lstrip().upper().startswith("DELETE")]
    child_index = next((i for i, sql in enumerate(deletes) if "mel_page_image_relation" in sql.lower()), None)
    parent_index = next((i for i, sql in enumerate(deletes) if "mel_menu" in sql.lower()), None)
    assert child_index is not None and parent_index is not None and child_index < parent_index, (
        "database child rows must be deleted before parent mel_menu rows"
    )

    async def rows_gone():
        async with factory() as db:
            return (
                (await db.execute(select(MelMenu))).scalars().all(),
                (await db.execute(select(MelVersionMapping))).scalars().all(),
                (await db.execute(select(MelPageImageRelation))).scalars().all(),
                (await db.execute(select(MelEntryPageRelation))).scalars().all(),
                (await db.execute(select(MinioFileRecord))).scalars().all(),
            )

    assert all(not rows for rows in H.run(rows_gone())), "MEL cleanup left database rows behind"

    # Missing bucket must be treated as already empty and still remove DB rows.
    engine2, factory2 = H.sqlite_factory(_mel_models(), name="l2-bucket-mel.db")
    row_id2 = _seed_mel_deleting(factory2, management_id="v2", storage="mstore2")
    storage2 = DeleteStorage(no_such_bucket=True)
    module.AsyncSessionLocal = factory2
    module.minio_client = storage2
    H.install_storage(storage2)

    async def run_missing_bucket():
        await module.delete_version(row_id2)
        async with factory2() as db:
            return (await db.execute(select(MelMenu))).scalars().all()

    leftover = H.run(run_missing_bucket())
    assert leftover == [], "NoSuchBucket cleanup must still remove database rows"

    # ---- Airbus: background cleanup purges payload but keeps light audit tombstone ----
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import (
        AirbusAmmAircraft, AirbusAmmImport, AirbusAmmNode, AirbusAmmTranslationItem,
    )

    amm_module = _amm_delete_module()
    cleanup_fn = getattr(amm_module, "cleanup_airbus_version", None)
    assert cleanup_fn is not None, "Airbus background cleanup implementation not found"
    engine_a, factory_a = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport, AirbusAmmAircraft, AirbusAmmNode,
         AirbusAmmTranslationItem, MinioFileRecord],
        name="l2-airbus-cleanup.db",
    )

    async def seed_airbus_cleanup():
        async with factory_a() as db:
            db.add(AmmManualVersion(
                id="air-purge", manual_code="amm-a320-a321", aircraft_type="A320/A321",
                version_name="R90", process_status="删除中", publish_status=0,
                bucket_name="taskcard",
            ))
            db.add(AirbusAmmImport(
                version_id="air-purge", source_size=10, queued_at=datetime.now(),
                deleted_at=datetime.now(),
            ))
            db.add(AirbusAmmAircraft(version_id="air-purge", fsn="001", msn="100", model="320"))
            db.add(AirbusAmmNode(version_id="air-purge", key="T1", kind="task", ordinal=1, deleted=0))
            db.add(AirbusAmmTranslationItem(
                version_id="air-purge", kind="task", item_key="T1", ordinal=1, state="cancelled",
            ))
            db.add(MinioFileRecord(
                file_name="a.json", file_type="amm_sgm_task_json", bucket_name="taskcard",
                object_name="manuals/amm-a320-a321/versions/air-purge/source/a.json",
                manual_version_id="air-purge",
            ))
            await db.commit()

    H.run(seed_airbus_cleanup())
    storage_a = DeleteStorage(names=[
        "manuals/amm-a320-a321/versions/air-purge/source/a.json",
        "manuals/amm-a320-a321/versions/air-purge/svg/G1.svg",
    ])
    amm_module.AsyncSessionLocal = factory_a
    amm_module.import_lease = _acquired
    amm_module.minio_client = storage_a
    H.install_storage(storage_a)

    async def run_airbus_cleanup():
        removed = await cleanup_fn("air-purge")
        async with factory_a() as db:
            version = await db.get(AmmManualVersion, "air-purge")
            job = await db.get(AirbusAmmImport, "air-purge")
            nodes = (await db.execute(select(AirbusAmmNode))).scalars().all()
            items = (await db.execute(select(AirbusAmmTranslationItem))).scalars().all()
            aircraft = (await db.execute(select(AirbusAmmAircraft))).scalars().all()
            files = (await db.execute(select(MinioFileRecord))).scalars().all()
            return removed, version, job, nodes, items, aircraft, files

    removed, version, job, nodes, items, aircraft, files = H.run(run_airbus_cleanup())
    assert removed >= 2, f"Airbus cleanup did not delete objects: {removed}"
    assert version is not None and version.process_status == "已删除", (
        "Airbus cleanup must keep a light tombstone with 已删除 status"
    )
    assert job is not None and job.deleted_at is not None, "Airbus audit tombstone must be retained"
    assert not nodes and not items and not aircraft and not files, (
        "Airbus cleanup must purge payload/child rows and MinIO records"
    )


def test_restart_resume_and_lease():
    from models.mel_model import MelMenu, MelVersionMapping

    # MEL resume discovers deleting rows.
    module = _mel_delete_module()
    engine, factory = H.sqlite_factory(_mel_models(), name="l2-resume-mel.db")
    _seed_mel_deleting(factory, management_id="delete-me", storage="mstore1")
    _seed_mel_deleting(factory, management_id="keep-me", storage="mstore2", status="处理成功", revision="R2")
    module.AsyncSessionLocal = factory
    started = []
    old_start = module.start_delete
    module.start_delete = started.append
    try:
        H.run(module.resume_pending_deletes())
    finally:
        module.start_delete = old_start
    assert len(started) == 1 and "delete-me" in str(started[0]), (
        f"restart resume must pick up 删除中 rows only: {started}"
    )

    # Lease prevents duplicate cleanup.
    engine2, factory2 = H.sqlite_factory(_mel_models(), name="l2-lease-mel.db")
    row_id = _seed_mel_deleting(factory2)
    module.AsyncSessionLocal = factory2
    storage = DeleteStorage(names=["mel_image/737-NG/mstore1/page-0001.jpg"])
    module.minio_client = storage
    H.install_storage(storage)

    @contextlib.asynccontextmanager
    async def not_acquired(*_args, **_kwargs):
        yield False

    module.import_lease = not_acquired
    H.run(module.delete_version(row_id))
    assert not storage.batches, "cleanup ran without holding the cleanup lease"

    # Failure keeps 删除中 with a reason for retry.
    module.import_lease = _acquired
    storage_fail = DeleteStorage()
    storage_fail._remove_objects = Mock(side_effect=RuntimeError("storage down"))
    storage_fail.client = SimpleNamespace(
        remove_objects=storage_fail._remove_objects,
        bucket_exists=lambda bucket: False,
    )
    module.minio_client = storage_fail
    H.install_storage(storage_fail)
    try:
        H.run(module.delete_version(row_id))
    except Exception:
        pass

    async def check_failed():
        async with factory2() as db:
            row = await db.get(MelMenu, row_id)
            return row.process_status, row.failure_reason

    status, reason = H.run(check_failed())
    assert status == "删除中" and reason, f"failed cleanup must stay 删除中 with a reason: {status} {reason}"

    # AMM restart resume starts Airbus tombstone cleanup for deleted_at rows.
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport
    amm_module = _amm_delete_module()
    engine_a, factory_a = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="l2-resume-amm.db",
    )

    async def seed_amm():
        async with factory_a() as db:
            db.add(AmmManualVersion(
                id="air-resume", manual_code="amm-a320-a321", aircraft_type="A320/A321",
                version_name="R90", process_status="删除中", publish_status=0,
            ))
            db.add(AirbusAmmImport(
                version_id="air-resume", source_size=10, queued_at=datetime.now(),
                deleted_at=datetime.now(),
            ))
            await db.commit()

    H.run(seed_amm())
    amm_module.AsyncSessionLocal = factory_a
    started_airbus = []
    has_airbus_starter = hasattr(amm_module, "start_airbus_delete")
    old_airbus_starter = getattr(amm_module, "start_airbus_delete", None)
    if has_airbus_starter:
        amm_module.start_airbus_delete = started_airbus.append
    old_amm_starter = getattr(amm_module, "start_delete", None)
    if old_amm_starter is not None:
        amm_module.start_delete = lambda *a, **k: None
    try:
        H.run(amm_module.resume_pending_deletes())
    finally:
        if has_airbus_starter:
            amm_module.start_airbus_delete = old_airbus_starter
        if old_amm_starter is not None:
            amm_module.start_delete = old_amm_starter
    assert has_airbus_starter, "AMM restart recovery must schedule Airbus tombstone cleanup"
    assert "air-resume" in started_airbus, f"Airbus deleting row not resumed after restart: {started_airbus}"


def test_query_not_blocked_during_cleanup():
    from api import mel_api
    from models.mel_model import MelMenu, MelVersionMapping

    module = _mel_delete_module()
    engine, factory = H.sqlite_factory(_mel_models(), name="l2-query.db")
    row_id = _seed_mel_deleting(factory, management_id="slow-del", storage="mstore1")

    async def seed_keep():
        async with factory() as db:
            db.add(MelMenu(
                management_id="keep-visible", aircraft_type="737-NG", version="mkeep",
                revision="R9", menu={}, process_status="处理成功",
                process_progress=100, publish_status=1, bucket_name="taskcard",
            ))
            await db.commit()

    H.run(seed_keep())
    started = asyncio.Event()
    release = asyncio.Event()
    storage = DeleteStorage(
        names=["mel_image/737-NG/mstore1/page-0001.jpg"],
        block=(started, release),
    )
    module.AsyncSessionLocal = factory
    module.import_lease = _acquired
    module._delete_mel_entries = AsyncMock(return_value=0)
    module.minio_client = storage
    H.install_storage(storage)
    app = H.make_app(mel_api, db_factory=factory)

    async def scenario():
        cleanup = asyncio.create_task(module.delete_version(row_id))
        await asyncio.wait_for(started.wait(), timeout=5)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            begin = time.monotonic()
            listed = await client.get("/mel/manual_versions")
            elapsed = time.monotonic() - begin
        release.set()
        await asyncio.wait_for(cleanup, timeout=10)
        return listed, elapsed

    listed, elapsed = H.run(scenario())
    assert listed.status_code == 200, listed.text
    assert elapsed < 1.0, f"queries were blocked during cleanup: {elapsed:.3f}s"
    assert any(item["id"] == "keep-visible" for item in listed.json()["data"]["list"])
