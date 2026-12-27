"""Q5 (AC-13): schema-change notes and ensure_manual_indexes CLI."""
from __future__ import annotations

import ast
import os
import re
import subprocess
import sys
from pathlib import Path

import _harness as H

NOTES_PATH = "docs/changes/manual-runtime-refactor/schema-change-notes.md"
SCRIPT_PATH = "scripts/ensure_manual_indexes.py"

REQUIRED_TABLES = [
    "minio_file_records",
    "amm_manual_versions",
    "mel_menu",
    "mel_page_image_relation",
    "mel_entry_page_relation",
    "airbus_amm_nodes",
    "airbus_amm_imports",
    "toolbox_reader_toc",
    "toolbox_parse_job",
    "manual_revision",
]


def _run_script(args, *, timeout=40, extra_env=None):
    env = dict(os.environ)
    env.update({
        "ENV": "test",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(H.WORKTREE),
    })
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [sys.executable, "-m", "scripts.ensure_manual_indexes", *args],
        cwd=str(H.SCRATCH),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def test_schema_notes_complete():
    assert H.exists(NOTES_PATH), f"missing required document: {NOTES_PATH}"
    text = H.read_text(NOTES_PATH)
    lower = text.lower()
    missing_tables = [table for table in REQUIRED_TABLES if table not in text]
    assert not missing_tables, f"schema notes omit tables: {missing_tables}"
    assert re.search(r"create\s+index\s+concurrently", lower), "notes must show online CREATE INDEX CONCURRENTLY DDL"
    assert re.search(r"drop\s+index", lower), "notes must include rollback DROP INDEX statements"
    assert any(token in text for token in ("锁表", "不锁表", "锁", "lock")), "notes must describe lock impact"
    assert any(token in text for token in ("INCLUDE", "覆盖索引", "covering")), "notes must explain ToolBox covering indexes"
    assert any(token in text for token in ("不加列", "不新增列", "不改约束", "不加约束", "no column", "add no column")), (
        "notes must explain why ToolBox covering indexes add no columns or constraints"
    )
    zero_table = any(token in text for token in ("零新增业务表", "零新增表", "不新增任何业务表", "0 new tables", "zero new tables"))
    zero_col = any(token in text for token in ("零新增/修改/删除业务列", "零新增列", "不新增列", "不修改列", "zero added", "no added"))
    zero_fk = any(token in text for token in ("零外键", "外键/约束变更", "外键与 CHECK", "foreign-key", "foreign key", "constraint"))
    assert zero_table, "notes must state zero new business tables"
    assert zero_col, "notes must state zero added/modified/dropped business columns"
    assert zero_fk, "notes must state zero foreign-key/constraint changes"
    index_names = set(re.findall(r"\bix_[a-z0-9_]+\b", text))
    assert len(index_names) >= 8, f"notes must list the new indexes per table, found {sorted(index_names)}"


def test_index_script_flags():
    assert H.exists(SCRIPT_PATH), f"missing required script: {SCRIPT_PATH}"
    help_result = _run_script(["--help"])
    assert help_result.returncode == 0, f"--help failed: {help_result.stderr[-800:]}"
    help_text = help_result.stdout + help_result.stderr
    for flag in ("--schema", "--only", "--check", "--apply", "--drop-invalid"):
        assert flag in help_text, f"CLI help does not advertise {flag}"
    tree = ast.parse(H.read_text(SCRIPT_PATH))
    source = H.read_text(SCRIPT_PATH)
    assert "--schema" in source and "--only" in source and "--drop-invalid" in source
    assert "public" in source, "--schema must default to public"
    # Unsafe schema names must be rejected before any DB mutation.
    bad = _run_script(["--check", "--schema", "public; DROP TABLE amm_manual_versions"])
    assert bad.returncode != 0, "unsafe schema name was accepted"
    combined = (bad.stdout + bad.stderr).lower()
    assert any(token in combined for token in ("schema", "非法", "invalid", "whitelist", "白名单")), (
        f"unsafe schema rejection did not explain schema validation: {combined[-600:]}"
    )


def test_toolbox_schema_whitelist():
    assert H.exists(SCRIPT_PATH), f"missing required script: {SCRIPT_PATH}"
    corpus = []
    for path in H.find_py_files():
        if path.name == "ensure_manual_indexes.py" or "index" in path.name:
            corpus.append((path, path.read_text(encoding="utf-8", errors="replace")))
    # Also include any module referenced by the script that defines index specs.
    for path in H.find_py_files():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        if "CREATE INDEX CONCURRENTLY" in text or "INDEX_SPECS" in text:
            corpus.append((path, text))
    assert corpus, "no index implementation source found"
    combined = "\n".join(text for _, text in corpus)
    assert re.search(r"ToolboxSettings\.load\(\)\.schema", combined), (
        "index implementation must resolve the live ToolBox schema via ToolboxSettings.load().schema"
    )
    assert any(token in combined for token in ("validate_pg_schema_name", "pg_schema", "_IDENTIFIER_RE", "isidentifier")), (
        "index implementation must whitelist-validate schema names"
    )
    # Unsafe names must fail without touching the database.
    bad = _run_script(["--check", "--schema", "Bad-Schema;DROP"])
    assert bad.returncode != 0, "unsafe schema name was accepted by the CLI"
    assert "CREATE INDEX" not in (bad.stdout + bad.stderr), "CLI emitted DDL for an unsafe schema"


def test_online_ddl_only():
    assert H.exists(SCRIPT_PATH), f"missing required script: {SCRIPT_PATH}"
    sources = []
    for path in H.find_py_files():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        if "CREATE INDEX" in text.upper() and ("INDEX_SPECS" in text or "ensure_manual_indexes" in text or "check_manual_indexes" in text):
            sources.append((path, text))
    sql_path = H.WORKTREE / "scripts/sql/manual_indexes_postgres.sql"
    if sql_path.exists():
        sources.append((sql_path, sql_path.read_text(encoding="utf-8")))
    assert sources, "no index DDL source found"
    combined = "\n".join(text for _, text in sources)
    upper = combined.upper()
    assert "CREATE INDEX CONCURRENTLY" in upper, "PostgreSQL index DDL must use CREATE INDEX CONCURRENTLY"
    assert "IF NOT EXISTS" in upper, "index DDL must be idempotent (IF NOT EXISTS)"
    for forbidden in ("ALTER TABLE", "ADD COLUMN", "DROP COLUMN", "CREATE TABLE"):
        assert forbidden not in upper, f"index DDL must not contain {forbidden}"
    create_lines = [line for line in combined.splitlines() if "CREATE INDEX" in line.upper()]
    assert create_lines, "no CREATE INDEX statements found"
    assert all("amm_task_no" not in line for line in create_lines), (
        "must not index unbounded minio_file_records.amm_task_no"
    )


def test_index_script_idempotent_pg():
    assert H.exists(SCRIPT_PATH), f"missing required script: {SCRIPT_PATH}"
    module = H.find_module_with_function("ensure_manual_indexes")
    if module is None:
        # Fallback: static idempotency/whitelist checks when the implementation is not discoverable.
        corpus = "\n".join(
            p.read_text(encoding="utf-8", errors="replace")
            for p in H.find_py_files()
            if "CREATE INDEX" in p.read_text(encoding="utf-8", errors="replace").upper()
        )
        assert "CREATE INDEX CONCURRENTLY" in corpus.upper(), "missing online concurrent DDL"
        assert "IF NOT EXISTS" in corpus.upper(), "missing IF NOT EXISTS idempotency"
        assert any(token in corpus for token in ("未知索引", "whitelist", "白名单", "allowed")), (
            "missing --only whitelist validation"
        )
        return

    ensure = getattr(module, "ensure_manual_indexes")
    specs = getattr(module, "INDEX_SPECS", None)
    assert specs, "index implementation must expose its index specification list"
    spec_names = [spec["name"] for spec in specs]
    assert len(spec_names) >= 10, f"expected the required index set, got {spec_names}"
    tables = sorted({spec["table"] for spec in specs})

    class _Result:
        def __init__(self, rows):
            self._rows = rows

        def all(self):
            return list(self._rows)

        def first(self):
            return self._rows[0] if self._rows else None

        def scalar(self):
            return self._rows[0][0] if self._rows else None

    class _Conn:
        def __init__(self, state):
            self.state = state
            self.dialect = type("D", (), {"name": "sqlite"})()

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def execution_options(self, **kwargs):
            return self

        async def exec_driver_sql(self, sql, *args, **kwargs):
            text = str(sql).strip()
            upper = text.upper()
            if "SQLITE_MASTER" in upper and "TYPE='INDEX'" in upper.replace(" ", ""):
                return _Result([(name,) for name in sorted(self.state["indexes"])])
            if "SQLITE_MASTER" in upper and "TYPE='TABLE'" in upper.replace(" ", ""):
                return _Result([(name,) for name in sorted(self.state["tables"])])
            if upper.startswith("CREATE INDEX"):
                match = re.search(r"CREATE\s+INDEX(?:\s+CONCURRENTLY)?\s+IF\s+NOT\s+EXISTS\s+(\S+)", text, re.I)
                if match:
                    self.state["indexes"].add(match.group(1))
                    self.state["ddl"].append(text)
                return _Result([])
            self.state["other"].append(text)
            return _Result([])

        async def execute(self, *args, **kwargs):
            return _Result([])

        async def scalar(self, *args, **kwargs):
            return None

    class _Engine:
        def __init__(self, state):
            self.state = state

        def connect(self):
            return _Conn(self.state)

    state = {"indexes": set(), "tables": set(tables), "ddl": [], "other": []}
    engine = _Engine(state)
    first = H.run(ensure(engine, schema="public", toolbox_schema="public"))
    assert all(first.get(name) in ("created", "present") for name in spec_names), f"first apply failed: {first}"
    assert len(state["indexes"]) == len(spec_names), f"not all indexes created: {len(state['indexes'])}/{len(spec_names)}"
    assert all("IF NOT EXISTS" in ddl.upper() for ddl in state["ddl"]), "DDL must be idempotent"
    second = H.run(ensure(engine, schema="public", toolbox_schema="public"))
    assert all(second.get(name) == "present" for name in spec_names), f"second apply was not idempotent: {second}"
    # --only restricts work to the whitelisted subset.
    state2 = {"indexes": set(), "tables": set(tables), "ddl": [], "other": []}
    only_name = spec_names[0]
    only_result = H.run(ensure(_Engine(state2), schema="public", toolbox_schema="public", only={only_name}))
    assert set(only_result) == {only_name}, f"--only applied unexpected indexes: {sorted(only_result)}"
    try:
        H.run(ensure(_Engine(state2), schema="public", toolbox_schema="public", only={"not_a_real_index"}))
    except ValueError:
        pass
    else:
        raise AssertionError("unknown --only index name must be rejected by the whitelist")

    spec_ddl = getattr(module, "spec_ddl", None)
    if callable(spec_ddl):
        toolbox_spec = next((spec for spec in specs if spec.get("schema_kind") == "toolbox"), None)
        if toolbox_spec is not None:
            _, ddl = spec_ddl(toolbox_spec, "postgresql", schema="public", toolbox_schema="toolbox_live")
            assert "CREATE INDEX CONCURRENTLY" in ddl.upper(), ddl
            assert "ON toolbox_live." in ddl, f"ToolBox schema not applied to DDL: {ddl}"
            assert "ALTER TABLE" not in ddl.upper(), ddl
