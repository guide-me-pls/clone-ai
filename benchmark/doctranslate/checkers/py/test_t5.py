"""T5 (AC-6): SVG/image translation off, graphic gateway extension point, CGM conversion."""
from __future__ import annotations

import asyncio
import inspect
import os
import re
import uuid
from struct import pack
from types import SimpleNamespace
from unittest.mock import AsyncMock

import _harness as H
import _airbus_store as AS


def _gateway_module():
    module = H.find_module_with_class("GraphicTranslationGateway")
    assert module is not None, "GraphicTranslationGateway interface not found"
    return module


def _default_gateway(module):
    base = getattr(module, "GraphicTranslationGateway")
    candidates = [getattr(module, name) for name in dir(module)
                  if inspect.isclass(getattr(module, name))
                  and issubclass(getattr(module, name), base)
                  and getattr(module, name) is not base]
    assert candidates, "no default GraphicTranslationGateway implementation found"
    for cls in candidates:
        try:
            return cls()
        except TypeError:
            continue
    return candidates[0]()


def test_graphic_gateway_passthrough():
    module = _gateway_module()
    gateway = _default_gateway(module)
    raw = b'<svg xmlns="http://www.w3.org/2000/svg"><text>Hello</text></svg>'
    called = []

    async def handler(request):
        called.append(str(request.url))
        raise AssertionError("graphic gateway must not make network calls")

    async def scenario():
        with H.intercept_http_transport(handler):
            return await gateway.translate_svg_bytes(raw, filename="a.svg")

    out = H.run(scenario())
    assert out == raw, "default graphic gateway must return original SVG bytes unchanged"
    assert not called, f"default graphic gateway made network calls: {called}"


def test_custom_graphic_injection():
    module = _gateway_module()
    setter_name = next((name for name in dir(module)
                        if re.search(r"(set|register|install).*graphic.*gateway", name, re.I)
                        and callable(getattr(module, name))), None)
    getter_name = next((name for name in dir(module)
                        if re.search(r"(get|current|active).*graphic.*gateway", name, re.I)
                        and callable(getattr(module, name))), None)
    assert setter_name is not None, "no injectable graphic gateway setter found"
    assert getter_name is not None, "no graphic gateway getter found"
    setter = getattr(module, setter_name)
    getter = getattr(module, getter_name)
    reset = next((getattr(module, name) for name in dir(module)
                  if re.search(r"reset.*gateway", name, re.I) and callable(getattr(module, name))), None)

    class CustomGateway:
        async def translate_svg_bytes(self, data: bytes, *, filename: str = "") -> bytes:
            return data + b"<!--custom-->"

    async def scenario():
        try:
            setter(CustomGateway())
            active = getter()
            raw = b"<svg></svg>"
            out = await active.translate_svg_bytes(raw, filename="a.svg")
            assert out.endswith(b"<!--custom-->"), "custom graphic gateway was not used"
            assert out.startswith(raw)
        finally:
            if reset is not None:
                reset()
            else:
                setter(None)

    H.run(scenario())


def test_toolbox_svg_off():
    module = H.find_module_with_function("translation_progress")
    assert module is not None, "ToolBox translation_progress implementation not found"

    class Cursor:
        def __init__(self):
            self.queries = []

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def execute(self, sql, params=None):
            self.queries.append(sql)

        async def fetchall(self):
            sql = self.queries[-1] if self.queries else ""
            if "'svg'" in sql:
                return [
                    {"kind": "unit", "total": 10, "succeeded": 10, "partial": 0, "failed": 0},
                    {"kind": "svg", "total": 20, "succeeded": 0, "partial": 0, "failed": 0},
                    {"kind": "toc", "total": 5, "succeeded": 5, "partial": 0, "failed": 0},
                ]
            return []

    class Conn:
        def cursor(self, **kwargs):
            return Cursor()

    old_env = os.environ.pop("MANUAL_GRAPHIC_TRANSLATION_ENABLED", None)
    H.reset_translation_state()
    try:
        progress = H.run(module.translation_progress(Conn(), "toolbox", uuid.UUID(int=1)))
    finally:
        if old_env is not None:
            os.environ["MANUAL_GRAPHIC_TRANSLATION_ENABLED"] = old_env
        H.reset_translation_state()
    assert progress["total"] == 15, (
        f"untranslated SVG artwork must not count as unfinished work: {progress}"
    )
    assert progress["unfinished"] == 0, f"SVG must not keep translation unfinished: {progress}"


def test_airbus_svg_queue_off():
    result = AS.run_store_english_index(translation_enabled=True)
    assert result["status"] == "翻译中", f"translation enabled should still queue text work: {result}"
    assert result["items"] > 0, f"expected text translation items: {result}"
    assert "svg" not in result["kinds"], f"Airbus must not enqueue svg translation items: {result['kinds']}"


def test_boeing_no_translate_svg():
    module = H.find_module_with_function("translate_svgs")
    assert module is not None, "translate_svgs implementation not found"
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><text>Hello</text></svg>'
    path = H.write_scratch("boeing-no-svg.svg", svg)
    client = SimpleNamespace(post=AsyncMock(side_effect=AssertionError("must not call /translate/svg")))

    async def scenario():
        return await module.translate_svgs(client, [path])

    try:
        result = H.run(scenario())
    except Exception as exc:
        raise AssertionError(f"Boeing SVG passthrough failed without /translate/svg: {exc}") from exc
    client.post.assert_not_awaited()
    assert len(result) == 1, result
    name, data = result[0]
    assert data == svg, f"Boeing must serve original SVG bytes: name={name}"

    # Production code must not call the SVG text-translation endpoint at all.
    for py_path in H.find_py_files():
        if "scripts" in py_path.parts:
            continue
        text = py_path.read_text(encoding="utf-8", errors="replace")
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if "/translate/svg" in line and not stripped.startswith(('"""', "'''")):
                # Allow docstrings/comments that explicitly say the endpoint is not called.
                if "without calling" in line or "不调用" in line or "not call" in line:
                    continue
                raise AssertionError(f"{py_path.relative_to(H.WORKTREE)} still references /translate/svg: {line.strip()}")


def _element(element_class, element_id, params=b""):
    length = len(params)
    header = pack(">H", element_class << 12 | element_id << 5 | min(length, 31))
    if length >= 31:
        header += pack(">H", length)
    return header + params + b"\0" * (length % 2)


def _diagram(*primitives):
    return b"".join((
        _element(0, 1, b"\x01G"), _element(0, 3, b"\x01P"),
        _element(2, 6, pack(">4h", 0, 0, 100, 100)), _element(0, 4),
        *primitives, _element(0, 5), _element(0, 2),
    ))


def test_cgm_conversion_preserved():
    module = H.find_module_with_function("convert_cgm")
    assert module is not None, "CGM to SVG conversion implementation not found"
    diagram = _diagram(
        _element(4, 1, pack(">4h", 10, 10, 30, 30)),
        _element(4, 4, pack(">3h", 15, 60, 1) + b"\x0cFigure title"),
    )
    path = H.write_scratch("preserved.cgm", diagram)
    svg = module.convert_cgm(path)
    assert isinstance(svg, (bytes, bytearray)) and len(svg) > 0, "convert_cgm returned no SVG bytes"
    text = bytes(svg).decode("utf-8", errors="replace")
    assert "<svg" in text.lower(), f"convert_cgm output is not SVG: {text[:200]}"
