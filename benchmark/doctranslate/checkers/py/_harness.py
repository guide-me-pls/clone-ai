"""Shared helpers for deterministic doc_translate checkpoint checkers."""
from __future__ import annotations

import ast
import asyncio
import contextlib
import importlib
import inspect
import json
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

WORKTREE = Path(os.environ.get("DOCTRANSLATE_WORKTREE") or os.getcwd()).resolve()
SCRATCH = Path(os.environ.get("DOCTRANSLATE_CHECK_SCRATCH") or tempfile.mkdtemp(prefix="dt-check-"))

if str(WORKTREE) not in sys.path:
    sys.path.insert(0, str(WORKTREE))
os.environ.setdefault("ENV", "test")
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"


def run(coro):
    return asyncio.run(coro)


def read_text(rel_path: str) -> str:
    return (WORKTREE / rel_path).read_text(encoding="utf-8")


def exists(rel_path: str) -> bool:
    return (WORKTREE / rel_path).exists()


def parse_ast(rel_path: str):
    return ast.parse(read_text(rel_path))


def find_py_files():
    skip = {".git", "__pycache__", "node_modules", ".venv", "tests", "docs", "benchmark"}
    for path in WORKTREE.rglob("*.py"):
        if any(part in skip for part in path.parts):
            continue
        yield path


def find_module_with_function(function_name: str, *, exclude_tests: bool = True):
    """Locate a module defining a top-level function by name (layout-agnostic)."""
    for path in find_py_files():
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == function_name:
                rel = path.relative_to(WORKTREE).with_suffix("")
                module_name = ".".join(rel.parts)
                try:
                    return importlib.import_module(module_name)
                except Exception:
                    continue
    return None


def find_module_with_class(class_name: str):
    for path in find_py_files():
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        for node in tree.body:
            if isinstance(node, ast.ClassDef) and node.name == class_name:
                rel = path.relative_to(WORKTREE).with_suffix("")
                try:
                    return importlib.import_module(".".join(rel.parts))
                except Exception:
                    continue
    return None


def sqlite_factory(models, *, name: str = "check.db"):
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    db_file = SCRATCH / name
    if db_file.exists():
        db_file.unlink()
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file}")

    async def _create():
        async with engine.begin() as conn:
            for model in models:
                await conn.run_sync(lambda c, m=model: m.__table__.create(c, checkfirst=True))

    run(_create())
    factory = async_sessionmaker(engine, expire_on_commit=False)
    return engine, factory


def make_app(router_module, *, db_factory=None, user=None):
    from fastapi import FastAPI

    app = FastAPI()
    app.include_router(router_module.router)
    if db_factory is not None:
        async def override_db():
            async with db_factory() as db:
                yield db
        app.dependency_overrides[router_module.get_db] = override_db
    identity = user or {"role": "admin", "user_id": 1, "username": "checker"}
    for name in ("get_current_user", "require_admin_or_above"):
        dep = getattr(router_module, name, None)
        if dep is not None:
            app.dependency_overrides[dep] = lambda: identity
    return app


@contextlib.contextmanager
def intercept_httpx(handler, *, passthrough=None):
    """Patch httpx.AsyncClient.send so every request is handled in-process."""
    import httpx

    original = httpx.AsyncClient.send

    async def fake_send(self, request, *, stream=False, auth=httpx.USE_CLIENT_DEFAULT,
                        follow_redirects=httpx.USE_CLIENT_DEFAULT):
        if passthrough is not None and passthrough(request):
            return await original(self, request, stream=stream, auth=auth, follow_redirects=follow_redirects)
        result = handler(request)
        if inspect.isawaitable(result):
            result = await result
        if isinstance(result, BaseException):
            raise result
        result.request = request
        return result

    httpx.AsyncClient.send = fake_send
    try:
        yield
    finally:
        httpx.AsyncClient.send = original


@contextlib.contextmanager
def intercept_http_transport(handler):
    """Patch the real httpx network transport so gateway wrappers still run."""
    import httpx

    original = httpx.AsyncHTTPTransport.handle_async_request

    async def fake_handle(self, request):
        result = handler(request)
        if inspect.isawaitable(result):
            result = await result
        if isinstance(result, BaseException):
            raise result
        result.request = request
        return result

    httpx.AsyncHTTPTransport.handle_async_request = fake_handle
    try:
        yield
    finally:
        httpx.AsyncHTTPTransport.handle_async_request = original


@contextlib.contextmanager
def intercept_urllib(handler):
    """Patch urllib.request.urlopen used by legacy synchronous translators."""
    import io
    import urllib.request

    original = urllib.request.urlopen

    class _Response(io.BytesIO):
        def __init__(self, body: bytes, status: int = 200):
            super().__init__(body)
            self.status = status
            self.headers = {"Content-Type": "application/json"}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.close()
            return False

    def fake_urlopen(request, *args, **kwargs):
        result = handler(request)
        if isinstance(result, BaseException):
            raise result
        if isinstance(result, (bytes, str)):
            body = result.encode("utf-8") if isinstance(result, str) else result
            return _Response(body)
        return result

    urllib.request.urlopen = fake_urlopen
    try:
        yield
    finally:
        urllib.request.urlopen = original


class MemoryStorage:
    """In-memory MinIO double covering both async and sync helpers."""

    def __init__(self, files=None):
        self.files = dict(files or {})
        self.downloads = []
        self.uploads = []
        self.deletes = []
        self.lists = []

    async def download_file_to_bytes_async(self, object_name=None, bucket_name=None, **kwargs):
        if object_name is None:
            object_name = kwargs.get("key")
        self.downloads.append((bucket_name, object_name))
        return self.files.get((bucket_name, object_name))

    def download_file_to_bytes(self, object_name=None, bucket_name=None, **kwargs):
        if object_name is None:
            object_name = kwargs.get("key")
        self.downloads.append((bucket_name, object_name))
        return self.files.get((bucket_name, object_name))

    async def upload_file_from_bytes_async(self, data=None, *, object_name=None, bucket_name=None,
                                           content_type=None, length=None, **kwargs):
        if data is None:
            data = kwargs.get("data")
        if object_name is None:
            object_name = kwargs.get("key")
        self.files[(bucket_name, object_name)] = data
        self.uploads.append((bucket_name, object_name))
        return {"public_url": f"http://fake/{object_name}", "expire_url": f"http://fake/{object_name}"}

    async def upload_file_async(self, path=None, *, bucket_name=None, object_name=None, content_type=None, **kwargs):
        data = Path(path).read_bytes() if path is not None else b""
        self.files[(bucket_name, object_name)] = data
        self.uploads.append((bucket_name, object_name))
        return {"public_url": f"http://fake/{object_name}", "expire_url": f"http://fake/{object_name}"}

    async def delete_file_async(self, object_name=None, bucket_name=None, **kwargs):
        self.deletes.append((bucket_name, object_name))
        self.files.pop((bucket_name, object_name), None)
        return True

    async def list_files_async(self, *, bucket_name=None, prefix="", recursive=True, **kwargs):
        self.lists.append((bucket_name, prefix))
        return [name for (bucket, name) in self.files if bucket == bucket_name and name.startswith(prefix)]

    def get_preview_url(self, object_name, bucket_name, filename=None):
        return f"http://fake/preview/{object_name}"

    async def get_file_url_async(self, object_name=None, bucket_name=None, **kwargs):
        if object_name is None:
            object_name = kwargs.get("key")
        return f"http://fake/file/{bucket_name}/{object_name}"

    def get_file_url(self, object_name=None, bucket_name=None, **kwargs):
        if object_name is None:
            object_name = kwargs.get("key")
        return f"http://fake/file/{bucket_name}/{object_name}"

    async def get_public_url_async(self, object_name=None, bucket_name=None, **kwargs):
        if object_name is None:
            object_name = kwargs.get("key")
        return f"http://fake/public/{bucket_name}/{object_name}"

    def get_public_url(self, object_name=None, bucket_name=None, **kwargs):
        if object_name is None:
            object_name = kwargs.get("key")
        return f"http://fake/public/{bucket_name}/{object_name}"

    def stat_file(self, object_name, bucket_name):
        data = self.files.get((bucket_name, object_name))
        return SimpleNamespace(size=len(data)) if data is not None else None


def install_storage(storage):
    """Replace every module-level minio_client reference with a fake object."""
    import utils.minio_util as minio_util
    original = getattr(minio_util, "minio_client", None)
    minio_util.minio_client = storage
    for module in list(sys.modules.values()):
        if module is None:
            continue
        try:
            current = getattr(module, "minio_client", None)
        except Exception:
            continue
        if current is original or (current is not None and type(current).__name__ in {"MinioClient", "MinioUtil"}):
            try:
                setattr(module, "minio_client", storage)
            except Exception:
                pass
    return storage


@contextlib.contextmanager
def capture_sql(engine):
    from sqlalchemy import event

    statements = []

    def listener(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", listener)
    try:
        yield statements
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", listener)


def reset_translation_state():
    """Best-effort reset of process-wide translation gateway state between tests."""
    for name, module in list(sys.modules.items()):
        if module is None:
            continue
        reset = getattr(module, "reset_manual_translation_gateways", None)
        if callable(reset):
            try:
                reset()
            except Exception:
                pass
        if hasattr(module, "_GATEWAY") and name.endswith("gateway"):
            try:
                setattr(module, "_GATEWAY", None)
            except Exception:
                pass
        cache = getattr(module, "_api_cache", None)
        if isinstance(cache, dict):
            cache.clear()
        cache = getattr(module, "translation_cache_dict", None)
        if isinstance(cache, dict):
            cache.clear()


def json_response(payload, status: int = 200):
    import httpx
    return httpx.Response(status, json=payload)


def body_json(response):
    if hasattr(response, "json"):
        try:
            return response.json()
        except Exception:
            pass
    return json.loads(response.body.decode("utf-8"))


def write_scratch(name: str, data: bytes | str) -> Path:
    path = SCRATCH / name
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        path.write_text(data, encoding="utf-8")
    else:
        path.write_bytes(data)
    return path
