"""R1 (AC-1): shared parse budget, spawn child isolation, responsive event loop."""
from __future__ import annotations

import ast
import asyncio
import inspect
import os
import re
import subprocess
import sys
import time

import _harness as H


def _pid_sleep_job(delay: float) -> int:
    import os as _os
    import time as _time
    _time.sleep(delay)
    return _os.getpid()


def _spin_job(seconds: float) -> float:
    import time as _time
    end = _time.monotonic() + seconds
    value = 0.0
    while _time.monotonic() < end:
        value += 1
    return value


def _discover_executor():
    for path in H.find_py_files():
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        for node in tree.body:
            if isinstance(node, ast.ClassDef):
                methods = {item.name for item in node.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))}
                if "run_cpu" in methods:
                    rel = path.relative_to(H.WORKTREE).with_suffix("")
                    module = __import__("importlib").import_module(".".join(rel.parts))
                    return "class", module, getattr(module, node.name)
    module = H.find_module_with_function("run_cpu_task")
    if module is not None:
        return "func", module, module.run_cpu_task
    return None


def _run_cpu(executor, func, *args):
    kind, module, obj = executor
    if kind == "class":
        return obj.run_cpu(func, *args)
    return obj(func, *args)


def _assert_family_wiring():
    # ToolBox structured extract must run in a child process via the shared executor.
    toolbox_sources = []
    for path in H.find_py_files():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        if "def extract_structured" in text:
            toolbox_sources.append((path, text))
    assert toolbox_sources, "ToolBox structured extract implementation not found"
    for path, text in toolbox_sources:
        assert "await asyncio.to_thread(run)" not in text, (
            f"ToolBox structured extract still runs CPU work in the web process thread: {path}"
        )
        assert any(token in text for token in (
            "run_cpu", "toolbox_extract_structured_task", "get_parse_executor",
        )), f"ToolBox structured extract does not use the shared parse executor/spawn pool: {path}"

    # Boeing AMM SGML export must run in a child process, not to_thread in the web process.
    sgm_module = H.find_module_with_class("AmmSgmService")
    assert sgm_module is not None, "AmmSgmService not found"
    sgm_source = inspect.getsource(sgm_module)
    export_src = None
    tree = ast.parse(sgm_source)
    lines = sgm_source.splitlines()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "export_manual_async":
            export_src = "\n".join(lines[node.lineno - 1:node.end_lineno])
            break
    assert export_src, "AmmSgmService.export_manual_async not found"
    assert "asyncio.to_thread(AmmSgmService.export_manual" not in export_src, (
        "Boeing AMM SGML export still runs in a to_thread worker in the web process"
    )
    assert any(token in sgm_source for token in (
        "create_subprocess_exec", "_export_manual_subprocess", "boeing-sgm-stream",
    )), "Boeing AMM SGML export does not run in a spawn child process"


def test_shared_parse_budget():
    executor = _discover_executor()
    assert executor is not None, "shared parse executor implementation not found"
    kind, module, obj = executor
    if kind == "class":
        instance = obj(max_concurrent=2, process_workers=2)
        assert getattr(instance, "max_concurrent", None) == 2

        async def scenario():
            try:
                start = time.monotonic()
                results = await asyncio.gather(*(instance.run_cpu(_pid_sleep_job, 0.15) for _ in range(6)))
                elapsed = time.monotonic() - start
                return results, elapsed
            finally:
                await instance.shutdown()

        pids, elapsed = H.run(scenario())
        pids = set(pids)
        assert os.getpid() not in pids, "CPU job ran in the parent process"
        assert 1 <= len(pids) <= 2, f"expected <=2 spawn workers, saw pids={pids}"
        assert elapsed >= 0.35, f"parse concurrency was not bounded to 2: elapsed={elapsed:.3f}s"
        assert elapsed < 4.0, f"parse executor too slow: {elapsed:.3f}s"
    else:
        # Baseline-style global pool: still verify jobs run in spawn children.
        async def scenario_func():
            return await asyncio.gather(*(obj(_pid_sleep_job, 0.05) for _ in range(3)))

        pids = H.run(scenario_func())
        assert all(pid != os.getpid() for pid in pids), "CPU job ran in the parent process"
    _assert_family_wiring()


def test_spawn_subprocess_isolation():
    executor = _discover_executor()
    assert executor is not None, "shared parse executor implementation not found"
    kind, module, obj = executor
    if kind == "class":
        instance = obj(max_concurrent=1, process_workers=1)

        async def scenario():
            try:
                return await instance.run_cpu(_pid_sleep_job, 0.05)
            finally:
                await instance.shutdown()

        pid = H.run(scenario())
    else:
        pid = H.run(obj(_pid_sleep_job, 0.05))
    assert pid != os.getpid(), "CPU parse job executed in the parent process"
    source = inspect.getsource(module)
    assert "spawn" in source, "parse process pool must use the multiprocessing spawn context"
    _assert_family_wiring()


def test_no_db_minio_in_child():
    isolation_task = H.find_module_with_function("child_module_isolation_check_task")
    assert isolation_task is not None, "child module isolation self-check task not found"
    executor = _discover_executor()
    assert executor is not None, "shared parse executor implementation not found"
    kind, module, obj = executor
    if kind == "class":
        instance = obj(max_concurrent=1, process_workers=1)

        async def scenario():
            try:
                return await instance.run_cpu(isolation_task.child_module_isolation_check_task)
            finally:
                await instance.shutdown()

        check = H.run(scenario())
    else:
        check = H.run(obj(isolation_task.child_module_isolation_check_task))
    assert check == {"database_loaded": False, "minio_client_loaded": False}, (
        f"parse child process imported database/minio_client: {check}"
    )

    # A pure ToolBox extraction task must exist and stay importable in a clean child.
    task_module = H.find_module_with_function("toolbox_extract_structured_task")
    assert task_module is not None, "ToolBox structured extraction child task not found"
    module_name = task_module.__name__
    env = dict(os.environ)
    env["PYTHONPATH"] = str(H.WORKTREE) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    probe = subprocess.run(
        [sys.executable, "-c",
         f"import importlib, sys; importlib.import_module({module_name!r}); "
         "print('database' in sys.modules, 'utils.minio_util' in sys.modules)"],
        cwd=str(H.SCRATCH), env=env, capture_output=True, text=True, timeout=30,
    )
    assert probe.returncode == 0, f"ToolBox child task module failed to import in a clean child: {probe.stderr[-500:]}"
    assert probe.stdout.strip() == "False False", (
        f"ToolBox child task module imports database/minio_client: {probe.stdout.strip()}"
    )


def test_event_loop_responsive():
    executor = _discover_executor()
    assert executor is not None, "shared parse executor implementation not found"
    kind, module, obj = executor
    if kind == "class":
        instance = obj(max_concurrent=2, process_workers=2)

        async def scenario():
            try:
                jobs = asyncio.ensure_future(asyncio.gather(*(instance.run_cpu(_spin_job, 0.3) for _ in range(4))))
                gaps = []
                last = time.monotonic()
                while not jobs.done():
                    await asyncio.sleep(0.01)
                    now = time.monotonic()
                    gaps.append(now - last)
                    last = now
                await jobs
                return max(gaps)
            finally:
                await instance.shutdown()

        max_gap = H.run(scenario())
    else:
        async def scenario_func():
            jobs = asyncio.ensure_future(asyncio.gather(*(obj(_spin_job, 0.25) for _ in range(4))))
            gaps = []
            last = time.monotonic()
            while not jobs.done():
                await asyncio.sleep(0.01)
                now = time.monotonic()
                gaps.append(now - last)
                last = now
            await jobs
            return max(gaps)

        max_gap = H.run(scenario_func())
    assert max_gap < 0.2, f"event loop stalled for {max_gap:.3f}s during CPU parse work"
