"""T1 (AC-4): unified text translation endpoint, shared concurrency cap, response shapes."""
from __future__ import annotations

import asyncio
import json

import httpx

import _harness as H
import _boeing_translation as BT


def _handler_recorder(seen, *, shape="data_answer"):
    async def handler(request):
        body = BT.recorded_body(request)
        seen.append((str(request.url), body))
        query = body.get("query", "")
        answer = BT.answer_for(query)
        if shape == "mixed":
            if query == "Inspect fan":
                return H.json_response({"data": {"answer": f"<target>{answer}</target>"}})
            return H.json_response({"answer_rag": answer})
        if shape == "answer_rag":
            return H.json_response({"answer_rag": answer})
        return H.json_response({"data": {"answer": f"<target>{answer}</target>"}})

    return handler


def _run_once(*, api_url=None, api_text=None, amm_api_url=None, env=None, shape="data_answer"):
    module, storage, records = BT.build_world()
    seen = []

    async def scenario():
        with BT.config_env(api_url=api_url, api_text=api_text, amm_api_url=amm_api_url, env=env):
            with H.intercept_http_transport(_handler_recorder(seen, shape=shape)):
                await module.ensure_amm_task_translation(
                    BT.fake_db(), records["v1"], aircraft_type="737NG",
                )

    H.run(scenario())
    return seen, storage


def test_endpoint_priority_normalization():
    seen, _ = _run_once(
        api_url="http://10.224.148.105:5000",
        api_text="http://text.test:8080",
        amm_api_url="http://10.236.167.96:9090/api/translate",
    )
    urls = {url for url, _ in seen}
    assert urls == {"http://10.224.148.105:5000/api/translate"}, f"api_url priority/normalization wrong: {urls}"

    seen, _ = _run_once(api_url="http://unified.test:5000/api/translate/")
    urls = {url for url, _ in seen}
    assert urls == {"http://unified.test:5000/api/translate"}, f"endpoint trailing slash not normalized: {urls}"

    seen, _ = _run_once(
        api_url="", api_text="http://text.test:8080/base",
        amm_api_url="http://10.236.167.96:9090/api/translate",
    )
    urls = {url for url, _ in seen}
    assert urls == {"http://text.test:8080/base/api/translate"}, f"api_text fallback wrong: {urls}"

    seen, _ = _run_once(api_url="", api_text="", amm_api_url="http://amm.test:9090")
    urls = {url for url, _ in seen}
    assert urls == {"http://amm.test:9090/api/translate"}, f"amm_api_url fallback wrong: {urls}"
    assert all("10.236.167.96" not in url for url in urls), f"hardcoded legacy host used: {urls}"

    seen, _ = _run_once(
        api_url="http://config.test:8080",
        env={"MANUAL_TRANSLATION_API_URL": "http://override.local:9000"},
    )
    urls = {url for url, _ in seen}
    assert urls == {"http://override.local:9000/api/translate"}, f"env override wrong: {urls}"


def test_shared_global_semaphore():
    versions = tuple(f"v{i}" for i in range(4))
    module, storage, records = BT.build_world(versions=versions)
    state = {"active": 0, "peak": 0}

    async def handler(request):
        body = BT.recorded_body(request)
        state["active"] += 1
        state["peak"] = max(state["peak"], state["active"])
        await asyncio.sleep(0.15)
        state["active"] -= 1
        return H.json_response({"answer_rag": BT.answer_for(body.get("query", ""))})

    async def scenario():
        with BT.config_env(
            api_url="http://unified.test:8080",
            env={"TOOLBOX_TRANSLATION_MAX_CONCURRENT": "2"},
        ):
            with H.intercept_http_transport(handler):
                await asyncio.gather(*(
                    module.ensure_amm_task_translation(BT.fake_db(), records[vid], aircraft_type="737NG")
                    for vid in versions
                ))

    H.run(scenario())
    assert state["peak"] <= 2, f"in-flight translation requests exceeded shared limit 2: peak={state['peak']}"
    assert state["peak"] >= 1


def test_response_shape_compat():
    seen, storage = _run_once(shape="mixed")
    assert seen, "no translation request issued"
    saved = json.loads(storage.files[("taskcard", BT.object_name())].decode("utf-8"))
    metadata = saved.get("_amm_bilingual")
    assert isinstance(metadata, dict) and metadata.get("status") == "complete", (
        f"mixed data.answer / answer_rag responses were not accepted: {metadata}"
    )
    reader = metadata.get("task") or {}
    zh_title = "".join(seg.get("s", "") for seg in (reader.get("title") or {}).get("zh", []))
    assert "检查风扇" in zh_title, f"data.answer translation missing: {zh_title}"

    _, storage2 = _run_once(shape="answer_rag")
    saved2 = json.loads(storage2.files[("taskcard", BT.object_name())].decode("utf-8"))
    assert (saved2.get("_amm_bilingual") or {}).get("status") == "complete", (
        "top-level answer_rag response was not accepted"
    )


def test_legacy_host_rewrite():
    seen, _ = _run_once(
        api_url="http://unified.test:8080",
        api_text="http://10.236.167.96:9090",
        amm_api_url="http://10.236.167.96:9090/api/translate",
    )
    urls = [url for url, _ in seen]
    assert urls, "no translation request issued"
    assert all("10.236.167.96" not in url for url in urls), f"legacy hardcoded host was contacted: {urls}"
    assert set(urls) == {"http://unified.test:8080/api/translate"}, urls


def test_existing_translation_regression():
    seen, storage = _run_once(
        api_url="http://translate.test:8080",
        amm_api_url="http://translate.test:8080/api/translate",
        shape="data_answer",
    )
    assert seen, "existing translation path issued no request"
    saved = json.loads(storage.files[("taskcard", BT.object_name())].decode("utf-8"))
    assert (saved.get("_amm_bilingual") or {}).get("status") == "complete"
