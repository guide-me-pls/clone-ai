"""R4 (AC-9): unified restart recovery requeues/resumes interrupted manual jobs."""
from __future__ import annotations

import ast
import importlib
import inspect
import re
from datetime import datetime, timedelta
from unittest.mock import AsyncMock

from sqlalchemy import select

import _harness as H


def _find_recovery():
    for path in H.find_py_files():
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        coordinator = None
        for node in tree.body:
            if isinstance(node, ast.ClassDef) and re.search(r"(Coordinator|Facade)", node.name):
                methods = {item.name for item in node.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))}
                if "reconcile_once" in methods or "reconcile" in methods:
                    coordinator = node.name
                    break
        if coordinator is None:
            continue
        rel = path.relative_to(H.WORKTREE).with_suffix("")
        module = importlib.import_module(".".join(rel.parts))
        coordinator_cls = getattr(module, coordinator)
        strategies = {}
        for name in dir(module):
            obj = getattr(module, name)
            if not inspect.isclass(obj):
                continue
            if obj is coordinator_cls:
                continue
            if not re.search(r"(Restart|Recovery).*Strategy|Strategy.*(Restart|Recovery)", name):
                continue
            if not any("recover_item" in dir(obj) or "reconcile" in dir(obj) for _ in [0]):
                continue
            lowered = name.lower()
            if "mel" in lowered:
                kind = "mel"
            elif "boeing" in lowered:
                kind = "boeing_amm"
            elif "airbus" in lowered:
                kind = "airbus_amm"
            elif "fcom" in lowered:
                kind = "fcom"
            elif "toolbox" in lowered:
                kind = "toolbox"
            else:
                kind = getattr(obj, "name", lowered)
            strategies[kind] = obj
        if strategies:
            return module, coordinator_cls, strategies
    return None


def _instantiate(strategy_cls, **kwargs):
    try:
        return strategy_cls(**kwargs)
    except TypeError:
        pass
    try:
        return strategy_cls()
    except TypeError:
        pass
    return strategy_cls(kwargs.get("session_factory"))


def _baseline_reconcile():
    return H.find_module_with_function("reconcile_orphaned_mel_tasks")


def _method_source(module, class_name, method_name):
    source = inspect.getsource(module)
    tree = ast.parse(source)
    lines = source.splitlines()
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == class_name:
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == method_name:
                    return "\n".join(lines[item.lineno - 1:item.end_lineno])
    return None


def _find_toolbox_parse_module():
    for path in H.find_py_files():
        try:
            text = path.read_text(encoding="utf-8")
        except Exception:
            continue
        if "def _expire_stale_jobs" in text and "def _recover_interrupted_jobs" in text:
            rel = path.relative_to(H.WORKTREE).with_suffix("")
            return importlib.import_module(".".join(rel.parts))
    return None


def test_mel_requeue_not_fail():
    from models.mel_model import MelMenu

    old_ts = datetime.now() - timedelta(minutes=15)
    engine, factory = H.sqlite_factory([MelMenu], name="r4-mel.db")

    async def seed():
        async with factory() as db:
            db.add_all([
                MelMenu(management_id="orphan-1", aircraft_type="A320", version="m1", menu={},
                        process_status="处理中", process_step="渲染页图",
                        failure_reason="旧失败原因", updated_at=old_ts),
                MelMenu(management_id="live-1", aircraft_type="A320", version="m2", menu={},
                        process_status="处理中", process_step="渲染页图", updated_at=old_ts),
                MelMenu(management_id="queued-1", aircraft_type="A320", version="m3", menu={},
                        process_status="排队中", updated_at=old_ts),
                MelMenu(management_id="deleting-1", aircraft_type="A320", version="m4", menu={},
                        process_status="删除中", updated_at=old_ts),
            ])
            await db.commit()

    H.run(seed())
    recovery = _find_recovery()
    if recovery is not None:
        _module, coordinator_cls, strategies = recovery
        assert "mel" in strategies, f"no MEL restart strategy registered: {sorted(strategies)}"

        async def is_free(db, lock_key):
            return "live-1" not in lock_key

        strategy = _instantiate(
            strategies["mel"], session_factory=factory, grace_seconds=60, is_lock_free_fn=is_free,
        )
        counts = H.run(coordinator_cls([strategy]).reconcile_once())
        assert counts.get("mel") == 1, f"MEL restart recovery counts wrong: {counts}"
    else:
        legacy = _baseline_reconcile()
        assert legacy is not None, "restart recovery implementation not found"
        legacy.reconcile_orphaned_mel_tasks(
            session_factory=factory,
            try_lock_fn=AsyncMock(return_value=True),
            grace_seconds=60,
        )

    async def verify():
        async with factory() as db:
            rows = {row.management_id: row for row in (await db.execute(select(MelMenu))).scalars().all()}
            return rows

    rows = H.run(verify())
    orphan = rows["orphan-1"]
    assert orphan.process_status == "排队中", (
        f"orphaned MEL processing task must be requeued, not failed: {orphan.process_status}"
    )
    assert orphan.process_step == "重启后重新排队", f"missing restart requeue step marker: {orphan.process_step}"
    assert not orphan.failure_reason, f"failure_reason must be cleared on requeue: {orphan.failure_reason}"
    assert rows["live-1"].process_status == "处理中", "live worker task must not be disturbed"
    assert rows["queued-1"].process_status == "排队中", "queued task must stay queued"
    assert rows["deleting-1"].process_status == "删除中", "deleting task must be untouched"


def test_boeing_resume_with_lease():
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport

    recovery = _find_recovery()
    assert recovery is not None, "restart recovery coordinator not found"
    _module, coordinator_cls, strategies = recovery
    assert "boeing_amm" in strategies, f"no Boeing AMM restart strategy registered: {sorted(strategies)}"

    ingest = H.find_module_with_function("start_ingest")
    resume = H.find_module_with_function("_start_resume")
    assert ingest is not None and resume is not None, "Boeing ingest/resume entrypoints not found"
    started_ingest, started_resume = [], []
    old_ingest, old_resume = ingest.start_ingest, resume._start_resume
    ingest.start_ingest = lambda vid: started_ingest.append(vid)
    resume._start_resume = lambda vid: started_resume.append(vid)

    old_ts = datetime.now() - timedelta(minutes=15)
    engine, factory = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport], name="r4-boeing.db",
    )

    async def seed():
        async with factory() as db:
            db.add_all([
                AmmManualVersion(id="boeing-no-cgm", manual_code="amm-b737", version_name="R1",
                                 process_status="处理中", publish_status=0, bucket_name="taskcard",
                                 import_progress={"archive_stored": True}, updated_at=old_ts),
                AmmManualVersion(id="boeing-with-cgm", manual_code="amm-b737", version_name="R2",
                                 process_status="处理中", publish_status=0, bucket_name="taskcard",
                                 cgm_task_id="cgm-1", import_progress={"archive_stored": True},
                                 updated_at=old_ts),
                AmmManualVersion(id="boeing-live", manual_code="amm-b737", version_name="R3",
                                 process_status="处理中", publish_status=0, bucket_name="taskcard",
                                 import_progress={"archive_stored": True}, updated_at=old_ts),
            ])
            await db.commit()

    H.run(seed())

    async def is_free(db, lock_key):
        return "boeing-live" not in lock_key

    try:
        strategy = _instantiate(
            strategies["boeing_amm"], session_factory=factory, grace_seconds=60, is_lock_free_fn=is_free,
        )
        counts = H.run(coordinator_cls([strategy]).reconcile_once())
    finally:
        ingest.start_ingest = old_ingest
        resume._start_resume = old_resume
    assert counts.get("boeing_amm") == 2, f"expected 2 resumed Boeing tasks, got {counts}"
    assert started_ingest == ["boeing-no-cgm"], f"no-CGM task must restart ingest: {started_ingest}"
    assert started_resume == ["boeing-with-cgm"], f"CGM task must resume checkpoint work: {started_resume}"

    async def verify():
        async with factory() as db:
            return {vid: (await db.get(AmmManualVersion, vid)).process_status
                    for vid in ("boeing-no-cgm", "boeing-with-cgm", "boeing-live")}

    statuses = H.run(verify())
    assert all(status == "处理中" for status in statuses.values()), (
        f"interrupted Boeing tasks must stay resumable, never auto-failed: {statuses}"
    )


def test_airbus_fcom_recover():
    from models.amm_model import AmmManualVersion
    from models.airbus_amm_model import AirbusAmmImport
    from models.fcom_model import FcomRecord

    recovery = _find_recovery()
    assert recovery is not None, "restart recovery coordinator not found"
    _module, coordinator_cls, strategies = recovery
    assert "airbus_amm" in strategies, f"no Airbus AMM restart strategy registered: {sorted(strategies)}"
    assert "fcom" in strategies, f"no FCOM restart strategy registered: {sorted(strategies)}"

    old_ts = datetime.now() - timedelta(minutes=15)
    engine, factory = H.sqlite_factory(
        [AmmManualVersion, AirbusAmmImport, FcomRecord], name="r4-airbus-fcom.db",
    )

    async def seed():
        async with factory() as db:
            db.add_all([
                AmmManualVersion(id="air-orphan", manual_code="amm-a320-a321", version_name="R1",
                                 process_status="解析中", publish_status=0, bucket_name="taskcard",
                                 updated_at=old_ts),
                AirbusAmmImport(version_id="air-orphan", source_size=10, queued_at=old_ts),
                AmmManualVersion(id="air-live", manual_code="amm-a320-a321", version_name="R2",
                                 process_status="解析中", publish_status=0, bucket_name="taskcard",
                                 updated_at=old_ts),
                AirbusAmmImport(version_id="air-live", source_size=10, queued_at=old_ts),
                FcomRecord(id=1, job_id="fcom-1", status="processing", stage="converting_html",
                           zip_file_name="a.zip", en_pdf_file_name="a.pdf", source_bucket="b",
                           zip_object_name="z", en_pdf_object_name="p", is_deleted=0, updated_at=old_ts),
                FcomRecord(id=2, job_id="fcom-live", status="processing", stage="converting_html",
                           zip_file_name="a.zip", en_pdf_file_name="a.pdf", source_bucket="b",
                           zip_object_name="z", en_pdf_object_name="p", is_deleted=0, updated_at=old_ts),
                FcomRecord(id=3, job_id="fcom-done", status="completed", stage="completed",
                           zip_file_name="a.zip", en_pdf_file_name="a.pdf", source_bucket="b",
                           zip_object_name="z", en_pdf_object_name="p", is_deleted=0, updated_at=old_ts),
            ])
            await db.commit()

    H.run(seed())
    fcom_module = H.find_module_with_class("FcomService")
    assert fcom_module is not None, "FcomService not found"
    resumed = []
    old_schedule = getattr(fcom_module.FcomService, "schedule_resume_after_restart", None)
    if old_schedule is not None:
        fcom_module.FcomService.schedule_resume_after_restart = classmethod(
            lambda cls, jid: resumed.append(jid)
        )

    async def is_free(db, lock_key):
        return "air-live" not in lock_key and "fcom-live" not in lock_key

    try:
        strategies_inst = [
            _instantiate(strategies["airbus_amm"], session_factory=factory, grace_seconds=60, is_lock_free_fn=is_free),
            _instantiate(strategies["fcom"], session_factory=factory, grace_seconds=60, is_lock_free_fn=is_free),
        ]
        counts = H.run(coordinator_cls(strategies_inst).reconcile_once())
    finally:
        if old_schedule is not None:
            fcom_module.FcomService.schedule_resume_after_restart = old_schedule
    assert counts.get("airbus_amm") == 1, f"Airbus restart recovery counts wrong: {counts}"
    assert counts.get("fcom") == 1, f"FCOM restart recovery counts wrong: {counts}"
    assert resumed == ["fcom-1"], f"FCOM interrupted job was not resumed: {resumed}"

    async def verify():
        async with factory() as db:
            air_orphan = await db.get(AmmManualVersion, "air-orphan")
            air_live = await db.get(AmmManualVersion, "air-live")
            fcom_1 = (await db.execute(select(FcomRecord).where(FcomRecord.job_id == "fcom-1"))).scalar_one()
            fcom_done = (await db.execute(select(FcomRecord).where(FcomRecord.job_id == "fcom-done"))).scalar_one()
            return air_orphan.process_status, air_live.process_status, fcom_1.status, fcom_done.status

    air_orphan, air_live, fcom_1, fcom_done = H.run(verify())
    assert air_orphan == "解析中" and air_live == "解析中", (
        f"Airbus parsing tasks must stay parseable for worker pickup: orphan={air_orphan} live={air_live}"
    )
    assert fcom_1 == "pending", f"FCOM interrupted job must be re-queued as pending, got {fcom_1}"
    assert fcom_done == "completed", "completed FCOM job must be untouched"


def test_toolbox_requeue_no_jsonb_scan():
    module = _find_toolbox_parse_module()
    assert module is not None, "ToolBox parse recovery implementation not found"
    expire_src = _method_source(module, "ToolboxParseService", "_expire_stale_jobs")
    assert expire_src, "cannot locate ToolBox _expire_stale_jobs"
    assert "counts ? '_attempt'" not in expire_src, (
        "ToolBox stale-job sweep still uses the full-table JSONB _attempt scan:\n" + expire_src
    )
    assert "state IN ('queued', 'running')" in expire_src or "state = 'running'" in expire_src, (
        "stale-job sweep must use an indexable state predicate:\n" + expire_src
    )
    recover_src = _method_source(module, "ToolboxParseService", "_recover_interrupted_jobs")
    assert recover_src, "cannot locate ToolBox _recover_interrupted_jobs"
    assert "execution_token" in recover_src and "queued" in recover_src, (
        "ToolBox recovery must requeue jobs without an execution token"
    )
    assert "_MAX_INTERRUPTED_RETRIES" in inspect.getsource(module) or "attempt <=" in recover_src, (
        "ToolBox recovery must enforce the interrupted-job retry ceiling"
    )


def test_live_lock_and_retry_ceiling():
    from models.mel_model import MelMenu

    old_ts = datetime.now() - timedelta(minutes=15)
    engine, factory = H.sqlite_factory([MelMenu], name="r4-live.db")

    async def seed():
        async with factory() as db:
            db.add_all([
                MelMenu(management_id="live-1", aircraft_type="A320", version="m1", menu={},
                        process_status="处理中", process_step="渲染页图", updated_at=old_ts),
                MelMenu(management_id="orphan-1", aircraft_type="A320", version="m2", menu={},
                        process_status="处理中", process_step="渲染页图", updated_at=old_ts),
            ])
            await db.commit()

    H.run(seed())
    recovery = _find_recovery()
    if recovery is not None:
        _module, coordinator_cls, strategies = recovery
        assert "mel" in strategies

        async def is_free(db, lock_key):
            return "live-1" not in lock_key

        strategy = _instantiate(
            strategies["mel"], session_factory=factory, grace_seconds=60, is_lock_free_fn=is_free,
        )
        counts = H.run(coordinator_cls([strategy]).reconcile_once())
        assert counts.get("mel") == 1, f"live lock must block recovery of that row: {counts}"
    else:
        legacy = _baseline_reconcile()
        assert legacy is not None, "restart recovery implementation not found"
        counts = H.run(legacy.reconcile_orphaned_mel_tasks(
            session_factory=factory,
            try_lock_fn=AsyncMock(return_value=False),
            grace_seconds=60,
        ))
        assert counts.get("mel") == 0, f"live lock must block recovery: {counts}"

    async def verify():
        async with factory() as db:
            live = (await db.execute(select(MelMenu).where(MelMenu.management_id == "live-1"))).scalar_one()
            return live.process_status

    assert H.run(verify()) == "处理中", "live worker task must never be disturbed"
    # ToolBox retry ceiling: third interruption fails instead of requeueing forever.
    module = _find_toolbox_parse_module()
    assert module is not None
    source = inspect.getsource(module)
    assert "_MAX_INTERRUPTED_RETRIES" in source, "ToolBox interrupted-job retry ceiling missing"
    assert re.search(r"attempt\s*<=\s*_MAX_INTERRUPTED_RETRIES", source), (
        "ToolBox retry ceiling must cap requeues"
    )
