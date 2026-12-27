"""T3 (AC-5): translation master switch, circuit breaker cooldown and log throttling."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from types import SimpleNamespace
from unittest.mock import patch

import httpx

import _harness as H
import _boeing_translation as BT
import _airbus_store as AS


def test_disabled_no_http_or_claim():
    module, storage, records = BT.build_world()
    seen = []

    async def handler(request):
        seen.append(str(request.url))
        return H.json_response({"data": {"answer": "检查风扇"}})

    async def scenario():
        with BT.config_env(api_url="http://translate.test:8080", env={"TOOLBOX_TRANSLATION_ENABLED": "false"}):
            with H.intercept_http_transport(handler):
                try:
                    await module.ensure_amm_task_translation(BT.fake_db(), records["v1"], aircraft_type="737NG")
                except Exception:
                    pass

    H.run(scenario())
    assert not seen, f"translation disabled but HTTP requests were made: {seen}"
    saved = json.loads(storage.files[("taskcard", BT.object_name())].decode("utf-8"))
    assert "_amm_bilingual" not in saved, "translation disabled but a translation was persisted"

    # Airbus translation worker must not claim queue items when disabled.
    worker = H.find_module_with_function("run_translation_once")
    assert worker is not None, "Airbus translation worker not found"
    import inspect
    worker_src = inspect.getsource(worker.run_translation_once)
    assert "translation_enabled" in worker_src or "translation_enabled" in inspect.getsource(worker), (
        "Airbus translation worker does not honor the translation master switch:\n" + worker_src
    )


def test_english_ready_when_disabled():
    result = AS.run_store_english_index(translation_enabled=False)
    assert result["status"] == "英文就绪", f"Airbus must reach English-ready when translation is disabled: {result}"
    assert result["english_ready_at"] is not None, "english_ready_at must be set"
    assert result["translation_total"] == 0, f"no translation work should be queued: {result}"
    assert result["items"] == 0, f"no translation queue items should be created: {result}"


def _failing_world():
    module, storage, records = BT.build_world()
    attempts = []

    async def handler(request):
        attempts.append(str(request.url))
        raise httpx.ConnectTimeout("simulated connect timeout")

    return module, storage, records, attempts, handler


def test_breaker_cooldown_no_attempts():
    module, storage, records, attempts, handler = _failing_world()

    async def fast_sleep(_delay, result=None):
        return result

    async def scenario():
        with BT.config_env(
            api_url="http://down.test:8080",
            env={
                "TOOLBOX_TRANSLATION_MAX_CONCURRENT": "4",
                "MANUAL_TRANSLATION_BREAKER_THRESHOLD": "5",
                "MANUAL_TRANSLATION_BREAKER_COOLDOWN": "60",
            },
        ):
            with patch("asyncio.sleep", new=fast_sleep):
                with H.intercept_http_transport(handler):
                    counts = []
                    for _ in range(8):
                        try:
                            await module.ensure_amm_task_translation(
                                BT.fake_db(), records["v1"], aircraft_type="737NG",
                            )
                        except Exception:
                            pass
                        counts.append(len(attempts))
                    return counts

    counts = H.run(scenario())
    # After the breaker trips, cooldown must reject work with zero extra connection attempts.
    assert counts[-1] == counts[1], (
        f"requests kept firing during breaker cooldown: attempts per call={counts}"
    )
    assert counts[-1] <= 12, f"too many connection attempts before/after breaker: {counts}"


def test_log_throttle_no_scan_flood():
    module, storage, records, attempts, handler = _failing_world()
    records_log = []

    class Capture(logging.Handler):
        def emit(self, record):
            if record.levelno >= logging.WARNING:
                records_log.append(record.getMessage())

    handler_obj = Capture()
    root = logging.getLogger()
    old_level = root.level
    root.setLevel(logging.WARNING)
    root.addHandler(handler_obj)

    async def fast_sleep(_delay, result=None):
        return result

    async def scenario():
        with BT.config_env(
            api_url="http://down.test:8080",
            env={
                "TOOLBOX_TRANSLATION_MAX_CONCURRENT": "4",
                "MANUAL_TRANSLATION_BREAKER_THRESHOLD": "5",
                "MANUAL_TRANSLATION_BREAKER_COOLDOWN": "60",
            },
        ):
            with patch("asyncio.sleep", new=fast_sleep):
                with H.intercept_http_transport(handler):
                    for _ in range(5):
                        try:
                            await module.ensure_amm_task_translation(
                                BT.fake_db(), records["v1"], aircraft_type="737NG",
                            )
                        except Exception:
                            pass

    try:
        H.run(scenario())
    finally:
        root.removeHandler(handler_obj)
        root.setLevel(old_level)
    assert len(records_log) <= 12, (
        f"warning log flood during translation outage: {len(records_log)} warnings: {records_log[:6]}"
    )


def test_existing_translations_readable():
    task = BT.raw_task()
    reader = {
        "id": task["id"],
        "title": {"en": [{"t": "text", "s": "Inspect fan"}], "zh": [{"t": "text", "s": "检查风扇"}]},
        "units": [{"title": {"en": [{"t": "text", "s": "Procedure"}], "zh": [{"t": "text", "s": "步骤"}]},
                   "head": [],
                   "subtasks": [{"id": "71-00-00-200-001-A", "blocks": [
                       {"kind": "para", "text": {"en": [{"t": "text", "s": "Inspect fan."}],
                                                  "zh": [{"t": "text", "s": "检查风扇。"}]}}
                   ]}]}],
        "direct_subtasks": [], "figures": [{"image_name": "fan.svg"}],
    }
    digest = hashlib.sha256(json.dumps(task, ensure_ascii=False, sort_keys=True,
                                       separators=(",", ":")).encode()).hexdigest()
    stored = dict(task)
    stored["_amm_bilingual"] = {
        "schema_version": 1, "status": "complete", "source_sha256": digest, "task": reader,
    }
    module, storage, records = BT.build_world(task=stored)
    original = storage.files[("taskcard", BT.object_name())]
    seen = []

    async def handler(request):
        seen.append(str(request.url))
        return H.json_response({"data": {"answer": "不应调用"}})

    async def scenario():
        with BT.config_env(
            api_url="http://translate.test:8080",
            env={"TOOLBOX_TRANSLATION_ENABLED": "false"},
        ):
            with H.intercept_http_transport(handler):
                await module.ensure_amm_task_translation(BT.fake_db(), records["v1"], aircraft_type="737NG")

    H.run(scenario())
    assert not seen, f"saved translations triggered translation HTTP calls: {seen}"
    assert storage.files[("taskcard", BT.object_name())] == original, "saved translation was rewritten"
