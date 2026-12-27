"""L1 (AC-7): light publish/offline transactions, atomic swap, lock scope, delete guard."""
from __future__ import annotations

import contextlib
import sys
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

from sqlalchemy import event, select
from sqlalchemy.orm import Session

import _harness as H

OLD = "a" * 32
TARGET = "b" * 32
HIST = [f"{i}" * 32 for i in range(1, 6)]


@contextlib.contextmanager
def forbid_side_effects():
    import es_client
    import utils.minio_util as minio_util

    original_storage = minio_util.minio_client

    class ForbiddenStorage:
        def __getattr__(self, name):
            def boom(*args, **kwargs):
                raise AssertionError(f"publish performed forbidden object-storage call: {name}")
            return boom

    forbidden = ForbiddenStorage()
    minio_util.minio_client = forbidden
    for module in list(sys.modules.values()):
        if module is not None and getattr(module, "minio_client", None) is original_storage:
            try:
                setattr(module, "minio_client", forbidden)
            except Exception:
                pass

    original_es = getattr(es_client, "get_es_client", None)

    async def forbidden_es(*args, **kwargs):
        raise AssertionError("publish accessed Elasticsearch")

    if original_es is not None:
        es_client.get_es_client = forbidden_es
        for module in list(sys.modules.values()):
            if module is not None and getattr(module, "get_es_client", None) is original_es:
                try:
                    setattr(module, "get_es_client", forbidden_es)
                except Exception:
                    pass

    forbidden_names = {
        "start_catalog_backfill", "start_ingest", "start_amm_run", "start_delete",
        "start_airbus_delete", "start_mel_delete", "apply_catalog_translations",
    }
    saved = []
    for module in list(sys.modules.values()):
        if module is None:
            continue
        for name in forbidden_names:
            fn = getattr(module, name, None)
            if callable(fn):
                saved.append((module, name, fn))

                def boom(*args, _name=name, **kwargs):
                    raise AssertionError(f"publish performed forbidden background/catalog call: {_name}")

                try:
                    setattr(module, name, boom)
                except Exception:
                    pass

    def forbidden_http(request):
        raise AssertionError(f"publish performed translation HTTP call: {request.url}")

    try:
        with H.intercept_http_transport(forbidden_http):
            yield
    finally:
        minio_util.minio_client = original_storage
        for module in list(sys.modules.values()):
            if module is not None and getattr(module, "minio_client", None) is forbidden:
                try:
                    setattr(module, "minio_client", original_storage)
                except Exception:
                    pass
            if original_es is not None and getattr(module, "get_es_client", None) is forbidden_es:
                try:
                    setattr(module, "get_es_client", original_es)
                except Exception:
                    pass
        for module, name, fn in saved:
            try:
                setattr(module, name, fn)
            except Exception:
                pass


@contextlib.contextmanager
def capture_for_update(engine):
    statements = []

    def listener(state):
        stmt = state.statement
        if getattr(stmt, "_for_update_arg", None) is not None:
            statements.append(str(stmt))

    event.listen(Session, "do_orm_execute", listener)
    try:
        yield statements
    finally:
        event.remove(Session, "do_orm_execute", listener)


def _seed_airbus(factory, *, target_status="翻译中"):
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport

    async def seed():
        async with factory() as db:
            db.add(AmmManualVersion(
                id=OLD, manual_code="amm-a320-a321", aircraft_type="A320/A321",
                version_name="R1", process_status="全部翻译成功", publish_status=1,
                bucket_name="taskcard",
            ))
            db.add(AirbusAmmImport(
                version_id=OLD, source_size=1, queued_at=datetime.now(),
                english_ready_at=datetime.now(), translation_total=1, translation_succeeded=1,
            ))
            db.add(AmmManualVersion(
                id=TARGET, manual_code="amm-a320-a321", aircraft_type="A320/A321",
                version_name="R2", process_status=target_status, publish_status=0,
                bucket_name="taskcard",
            ))
            db.add(AirbusAmmImport(
                version_id=TARGET, source_size=1, queued_at=datetime.now(),
                english_ready_at=datetime.now(), translation_total=10,
                translation_succeeded=0, translation_failed=0,
            ))
            for index, ident in enumerate(HIST):
                db.add(AmmManualVersion(
                    id=ident, manual_code="amm-a320-a321", aircraft_type="A320/A321",
                    version_name=f"RH{index}", process_status="全部翻译成功",
                    publish_status=0, bucket_name="taskcard",
                ))
                db.add(AirbusAmmImport(
                    version_id=ident, source_size=1, queued_at=datetime.now(),
                    english_ready_at=datetime.now(), translation_total=1,
                    translation_succeeded=1,
                ))
            await db.commit()

    H.run(seed())


def test_publish_short_txn_no_io():
    from api import airbus_amm_api, mel_api, task_card_api, toolbox_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport
    from models.mel_model import MelMenu, MelVersionMapping
    from models.task_card_model import MinioFileRecord
    from schemas.toolbox_schema import PublishRequest as ToolboxPublishRequest

    # ---- MEL publish/offline ----
    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="l1-mel.db")

    async def seed_mel():
        async with factory() as db:
            db.add(MelMenu(management_id="mel-old", aircraft_type="737-NG", version="m1",
                           revision="R1", menu={}, process_status="处理成功",
                           process_progress=100, publish_status=1))
            db.add(MelMenu(management_id="mel-new", aircraft_type="737-NG", version="m2",
                           revision="R2", menu={}, process_status="处理成功",
                           process_progress=100, publish_status=0))
            await db.commit()

    H.run(seed_mel())

    async def mel_publish():
        async with factory() as db:
            with forbid_side_effects():
                published = await mel_api.publish_mel_manual_version(
                    "mel-new", db=db, current_user={"role": "admin"},
                )
                offline = await mel_api.offline_mel_manual_version(
                    "mel-new", db=db, current_user={"role": "admin"},
                )
            return published, offline

    published, offline = H.run(mel_publish())
    assert published.status_code == 200, published.body[:300]
    assert offline.status_code == 200, offline.body[:300]

    # ---- Airbus publish/offline ----
    engine_a, factory_a = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="l1-airbus.db",
    )
    _seed_airbus(factory_a)

    async def airbus_publish():
        async with factory_a() as db:
            with forbid_side_effects():
                resp = await airbus_amm_api.publish(
                    TARGET,
                    airbus_amm_api.PublishRequest(expected_published_version_id=OLD),
                    db=db, _user={"role": "admin"},
                )
                off = await airbus_amm_api.offline(TARGET, db=db, _user={"role": "admin"})
            return resp, off

    resp, off = H.run(airbus_publish())
    assert getattr(resp, "status_code", 200) == 200, resp
    assert getattr(off, "status_code", 200) == 200, off

    # ---- Boeing AMM publish/offline ----
    engine_b, factory_b = H.sqlite_factory(
        [AmmManualVersion, MinioFileRecord], name="l1-boeing.db",
    )

    async def seed_boeing():
        async with factory_b() as db:
            db.add(AmmManualVersion(
                id=OLD, manual_code="amm-b737", aircraft_type="737NG", version_name="R1",
                process_status="处理成功", publish_status=1, bucket_name="taskcard",
            ))
            db.add(AmmManualVersion(
                id=TARGET, manual_code="amm-b737", aircraft_type="737NG", version_name="R2",
                process_status="处理成功", publish_status=0, bucket_name="taskcard",
                catalog_object_name=f"manuals/amm-b737/versions/{TARGET}/catalog/index.json",
            ))
            db.add(MinioFileRecord(
                file_name="index.json", file_type="amm_sgm_index_json",
                aircraft_type="737NG", bucket_name="taskcard",
                object_name=f"manuals/amm-b737/versions/{TARGET}/catalog/index.json",
                manual_version_id=TARGET,
            ))
            await db.commit()

    H.run(seed_boeing())

    async def boeing_publish():
        async with factory_b() as db:
            with forbid_side_effects():
                resp_b = await task_card_api.publish_amm_manual_version(
                    TARGET, db=db, _current_user={"role": "admin"},
                )
                off_b = await task_card_api.offline_amm_manual_version(
                    TARGET, db=db, _current_user={"role": "admin"},
                )
            return resp_b, off_b

    resp_b, off_b = H.run(boeing_publish())
    assert resp_b.status_code == 200, resp_b.body[:300]
    assert off_b.status_code == 200, off_b.body[:300]

    # ---- ToolBox publish/unpublish routes delegate to the service without side effects ----
    fake_service = SimpleNamespace(
        publish_version=AsyncMock(return_value={"id": str(TARGET), "publish_status": "published"}),
        unpublish_version=AsyncMock(return_value={"id": str(TARGET), "publish_status": "unpublished"}),
    )
    old_service = toolbox_api.service
    old_actor = getattr(toolbox_api, "_actor", None)
    toolbox_api.service = fake_service
    toolbox_api._actor = AsyncMock(return_value=1)
    try:
        import uuid
        async def toolbox_routes():
            with forbid_side_effects():
                pub = await toolbox_api.publish_manual_version(
                    version_id=str(uuid.UUID(TARGET)),
                    payload=ToolboxPublishRequest(expected_current_version_id=None),
                    current_user={"role": "admin"},
                    db=SimpleNamespace(),
                )
                unpub = await toolbox_api.unpublish_manual_version(
                    version_id=str(uuid.UUID(TARGET)),
                    current_user={"role": "admin"},
                    db=SimpleNamespace(),
                )
            return pub, unpub

        pub, unpub = H.run(toolbox_routes())
    finally:
        toolbox_api.service = old_service
        if old_actor is not None:
            toolbox_api._actor = old_actor
    assert pub.status_code == 200 and unpub.status_code == 200
    fake_service.publish_version.assert_awaited_once()
    fake_service.unpublish_version.assert_awaited_once()


def test_atomic_published_swap():
    from api import airbus_amm_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport

    engine, factory = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="l1-swap.db",
    )
    _seed_airbus(factory)

    async def scenario():
        async with factory() as db:
            resp = await airbus_amm_api.publish(
                TARGET,
                airbus_amm_api.PublishRequest(expected_published_version_id=OLD),
                db=db, _user={"role": "admin"},
            )
            assert getattr(resp, "status_code", 200) == 200, resp
            target = await db.get(AmmManualVersion, TARGET)
            old = await db.get(AmmManualVersion, OLD)
            old_job = await db.get(AirbusAmmImport, OLD)
            assert target.publish_status == 1 and old.publish_status == 0, "publish did not atomically replace old version"
            assert old_job.offline_at is not None, "previous published job was not marked offline"
            # Idempotent republish of the current version.
            again = await airbus_amm_api.publish(
                TARGET,
                airbus_amm_api.PublishRequest(expected_published_version_id=TARGET),
                db=db, _user={"role": "admin"},
            )
            assert getattr(again, "status_code", 200) == 200, again
            # Stale expected id must conflict without changing state.
            try:
                stale = await airbus_amm_api.publish(
                    HIST[0],
                    airbus_amm_api.PublishRequest(expected_published_version_id=OLD),
                    db=db, _user={"role": "admin"},
                )
                status = getattr(stale, "status_code", 200)
            except Exception as exc:
                status = getattr(exc, "status_code", 500)
            assert status == 409, f"stale expected_published_version_id must return 409, got {status}"
            await db.refresh(target)
            assert target.publish_status == 1, "stale publish changed the published version"

    H.run(scenario())


def test_airbus_english_publish():
    from api import airbus_amm_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport

    engine, factory = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="l1-english.db",
    )
    _seed_airbus(factory, target_status="翻译中")

    async def scenario():
        async with factory() as db:
            resp = await airbus_amm_api.publish(
                TARGET,
                airbus_amm_api.PublishRequest(expected_published_version_id=OLD),
                db=db, _user={"role": "admin"},
            )
            assert getattr(resp, "status_code", 200) == 200, resp
            target = await db.get(AmmManualVersion, TARGET)
            job = await db.get(AirbusAmmImport, TARGET)
            assert target.publish_status == 1, "English-ready Airbus version must be publishable before translations finish"
            assert job.translation_succeeded == 0 and job.translation_total == 10

    H.run(scenario())


def test_airbus_lock_scope():
    from api import airbus_amm_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport

    engine, factory = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="l1-lock.db",
    )
    _seed_airbus(factory)

    async def scenario():
        async with factory() as db:
            with capture_for_update(engine) as statements:
                resp = await airbus_amm_api.publish(
                    TARGET,
                    airbus_amm_api.PublishRequest(expected_published_version_id=OLD),
                    db=db, _user={"role": "admin"},
                )
            assert getattr(resp, "status_code", 200) == 200, resp
            return list(statements)

    statements = H.run(scenario())
    assert statements, "publish took no row locks"
    assert len(statements) <= 3, f"publish issued too many FOR UPDATE queries: {len(statements)}"
    for sql in statements:
        upper = sql.upper()
        # A broad manual_code-only FOR UPDATE sweep locks every historical version.
        assert ("ID =" in upper) or ("PUBLISH_STATUS =" in upper), (
            "Airbus publish locked every historical version instead of target/published rows:\n" + sql
        )


def test_published_delete_guard():
    from api import airbus_amm_api, mel_api, task_card_api
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport
    from models.mel_model import MelMenu, MelVersionMapping

    # MEL: published version must be offlined before deletion.
    engine, factory = H.sqlite_factory([MelMenu, MelVersionMapping], name="l1-del-mel.db")

    async def seed_mel():
        async with factory() as db:
            db.add(MelMenu(management_id="mel-pub", aircraft_type="737-NG", version="m1",
                           revision="R1", menu={}, process_status="处理成功",
                           process_progress=100, publish_status=1))
            await db.commit()

    H.run(seed_mel())
    old_start = getattr(mel_api, "start_mel_delete", None)
    if old_start is not None:
        mel_api.start_mel_delete = lambda *a, **k: None
    try:
        async def mel_delete():
            async with factory() as db:
                resp = await mel_api.delete_mel_manual_version(
                    "mel-pub", db=db, current_user={"role": "admin"},
                )
                row = await db.get(MelMenu, 1)
                return resp, row

        resp, row = H.run(mel_delete())
    finally:
        if old_start is not None:
            mel_api.start_mel_delete = old_start
    assert resp.status_code == 409, f"published MEL version deletion must be rejected: {resp.status_code}"
    assert row.publish_status == 1 and row.process_status == "处理成功"

    # Airbus: published version must be offlined before deletion.
    engine_a, factory_a = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="l1-del-airbus.db",
    )
    _seed_airbus(factory_a)

    async def airbus_delete():
        async with factory_a() as db:
            try:
                await airbus_amm_api.remove(OLD, db=db, _user={"role": "admin"})
                status = 200
            except Exception as exc:
                status = getattr(exc, "status_code", 500)
            row = await db.get(AmmManualVersion, OLD)
            job = await db.get(AirbusAmmImport, OLD)
            return status, row, job

    status, row, job = H.run(airbus_delete())
    assert status == 409, f"published Airbus deletion must be rejected, got {status}"
    assert row.publish_status == 1 and job.deleted_at is None

    # Boeing AMM: published version must be offlined before deletion.
    from models.task_card_model import MinioFileRecord
    engine_b, factory_b = H.sqlite_factory(
        [AmmManualVersion, MinioFileRecord], name="l1-del-boeing.db",
    )

    async def seed_boeing():
        async with factory_b() as db:
            db.add(AmmManualVersion(
                id=OLD, manual_code="amm-b737", aircraft_type="737NG", version_name="R1",
                process_status="处理成功", publish_status=1, bucket_name="taskcard",
            ))
            await db.commit()

    H.run(seed_boeing())

    async def boeing_delete():
        async with factory_b() as db:
            resp_b = await task_card_api.delete_amm_manual_version(
                OLD, db=db, _current_user={"role": "admin"},
            )
            row_b = await db.get(AmmManualVersion, OLD)
            return resp_b, row_b

    resp_b, row_b = H.run(boeing_delete())
    assert resp_b.status_code == 409, f"published AMM deletion must be rejected: {resp_b.status_code}"
    assert row_b.publish_status == 1
