"""Shared fixture for service-level Boeing AMM translation checks (T1/T3)."""
from __future__ import annotations

import contextlib
import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import _harness as H

TASK_NO = "71-00-00-400-801-A"


def raw_task():
    return {
        "id": TASK_NO, "chap": "71", "sect": "00", "subj": "00",
        "func": "400", "seq": "801", "title": "Inspect fan", "effect": "ALL",
        "refblock": "", "units": [{"title": "Procedure", "head": [], "subtasks": [
            {"id": "71-00-00-200-001-A", "func": "200", "seq": "001", "effect": "ALL",
             "blocks": [{"kind": "para", "text": "Inspect fan."}]},
        ]}], "direct_subtasks": [], "figures": [{"image_name": "fan.svg"}],
    }


def object_name(version_id: str = "v1", manual_code: str = "amm-b737") -> str:
    return f"manuals/{manual_code}/versions/{version_id}/json/{TASK_NO}.json"


def service_module():
    module = H.find_module_with_function("ensure_amm_task_translation")
    assert module is not None, "ensure_amm_task_translation implementation not found"
    return module


def build_world(*, versions=("v1",), task=None):
    module = service_module()
    task = task or raw_task()
    data = json.dumps(task).encode()
    storage = H.MemoryStorage()
    for version_id in versions:
        storage.files[("taskcard", object_name(version_id))] = data
    H.install_storage(storage)
    if hasattr(module, "minio_client"):
        module.minio_client = storage
    records = {
        version_id: SimpleNamespace(
            object_name=object_name(version_id), bucket_name="taskcard",
            manual_version_id=version_id, aircraft_type="737NG",
            file_size=0, file_hash=None, public_url=None, expire_url=None,
        )
        for version_id in versions
    }
    return module, storage, records


def fake_db():
    return SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock(), scalar=AsyncMock(return_value="处理成功"))


@contextlib.contextmanager
def config_env(*, api_url=None, api_text=None, amm_api_url=None, env=None):
    from config import config
    translation = config.translation
    saved = {
        "api_url": translation.api_url,
        "api_text": translation.api_text,
        "amm_api_url": translation.amm_api_url,
    }
    if api_url is not None:
        translation.api_url = api_url
    if api_text is not None:
        translation.api_text = api_text
    if amm_api_url is not None:
        translation.amm_api_url = amm_api_url
    keys = {
        "MANUAL_TRANSLATION_API_URL", "TOOLBOX_TRANSLATION_MAX_CONCURRENT",
        "TOOLBOX_TRANSLATION_ENABLED", "MANUAL_TRANSLATION_BREAKER_THRESHOLD",
        "MANUAL_TRANSLATION_BREAKER_COOLDOWN", "MANUAL_TRANSLATION_MAX_CONCURRENT",
    } | set((env or {}).keys())
    saved_env = {key: os.environ.get(key) for key in keys}
    try:
        for key in keys:
            os.environ.pop(key, None)
        for key, value in (env or {}).items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = str(value)
        H.reset_translation_state()
        yield
    finally:
        for key, value in saved.items():
            setattr(translation, key, value)
        for key, value in saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        H.reset_translation_state()


def answer_for(query: str) -> str:
    mapping = {
        "Inspect fan": "检查风扇",
        "Procedure": "步骤",
        "Inspect fan.": "检查风扇。",
    }
    return mapping.get(query, "译文")


def recorded_body(request) -> dict:
    try:
        raw = request.content
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        return json.loads(raw or "{}")
    except Exception:
        return {}
