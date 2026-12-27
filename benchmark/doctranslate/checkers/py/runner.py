"""Run one checker pytest module and emit per-test JSON results."""
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import traceback


def main() -> None:
    if len(sys.argv) != 2:
        print("__CHECK_RESULT__" + json.dumps({"error": "usage: runner.py <test_file>"}))
        return
    test_file = os.path.abspath(sys.argv[1])
    py_dir = os.path.dirname(os.path.abspath(__file__))
    worktree = os.environ.get("DOCTRANSLATE_WORKTREE", "")
    if worktree and worktree not in sys.path:
        sys.path.insert(0, worktree)
    if py_dir not in sys.path:
        sys.path.insert(0, py_dir)
    os.environ.setdefault("ENV", "test")
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    scratch = os.environ.get("DOCTRANSLATE_CHECK_SCRATCH") or ""
    if scratch and os.path.isdir(scratch):
        # Run from the disposable scratch directory so runtime logs/temp files
        # never land inside the read-only candidate worktree.
        os.chdir(scratch)

    # api/__init__ imports api.doc_translate, which creates <repo>/translate/input
    # at import time. Suppress that mkdir so checkers do not mutate the worktree.
    import pathlib
    _original_mkdir = pathlib.Path.mkdir
    worktree_prefix = os.path.abspath(worktree) if worktree else ""

    def _checked_mkdir(self, *args, **kwargs):
        try:
            resolved = os.path.abspath(str(self))
        except Exception:
            resolved = str(self)
        if worktree_prefix and resolved.startswith(worktree_prefix) and resolved.endswith(os.path.join("translate", "input")):
            return None
        return _original_mkdir(self, *args, **kwargs)

    pathlib.Path.mkdir = _checked_mkdir

    results: dict[str, dict] = {}

    try:
        import pytest
    except Exception as exc:  # pragma: no cover
        print("__CHECK_RESULT__" + json.dumps({"error": f"pytest unavailable: {exc}"}))
        return

    class Collector:
        def pytest_runtest_logreport(self, report):
            name = report.nodeid.split("::")[-1]
            if report.when == "setup" and report.failed:
                results[name] = {"passed": False, "detail": _short(report.longrepr)}
            elif report.when == "call":
                if report.passed:
                    results[name] = {"passed": True, "detail": "ok"}
                elif report.failed:
                    results[name] = {"passed": False, "detail": _short(report.longrepr)}
                elif report.skipped:
                    results[name] = {"passed": False, "detail": _short(report.longrepr)}

        def pytest_collectreport(self, report):
            if report.failed:
                results.setdefault("__collection__", {"passed": False, "detail": _short(report.longrepr)})

    def _short(value) -> str:
        text = str(value)
        lines = [line for line in text.splitlines() if line.strip()]
        tail = "\n".join(lines[-12:])
        return tail[-2500:]

    ini = os.path.join(py_dir, "pytest.ini")
    args = [test_file, "-c", ini, "--rootdir", py_dir, "-p", "no:cacheprovider", "-q", "--tb=short"]
    buffer = io.StringIO()
    exit_code = 1
    try:
        with contextlib.redirect_stdout(buffer), contextlib.redirect_stderr(buffer):
            exit_code = int(pytest.main(args, plugins=[Collector()]))
    except BaseException:
        results["__collection__"] = {"passed": False, "detail": traceback.format_exc()[-2500:]}

    payload = {"results": results, "exit_code": exit_code, "output_tail": buffer.getvalue()[-3000:]}
    if "__collection__" in results and not any(k.startswith("test_") for k in results):
        payload["error"] = results["__collection__"]["detail"]
    print("__CHECK_RESULT__" + json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    main()
