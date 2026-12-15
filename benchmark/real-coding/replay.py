#!/usr/bin/env python3
"""Freeze and independently score a local historical Python project replay.

冻结本地 Python 项目的历史回放，并对候选源码独立评分。
"""

import argparse
from collections import Counter
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def sha256(path):
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def relative_file(name):
    path = Path(name)
    if not path.parts or path.is_absolute() or any(part in {"..", ".git"} for part in path.parts):
        raise ValueError(f"invalid project-relative path {name!r}")
    if name != path.as_posix():
        raise ValueError(f"use a normalized project-relative path for {name!r}")
    return path


def files_at(directory):
    files = {}
    for parent, directories, names in os.walk(directory, followlinks=False):
        directories.sort()
        for name in sorted((*directories, *names)):
            path = Path(parent) / name
            if path.is_symlink():
                files[path.relative_to(directory).as_posix()] = "symlink"
            elif path.is_file():
                files[path.relative_to(directory).as_posix()] = sha256(path)
            elif not path.is_dir():
                files[path.relative_to(directory).as_posix()] = "special"
    return files


def qualified_count(record):
    if record["exit"] != 0:
        raise ValueError("the frozen reference solution must pass")
    count = re.search(r"\b([1-9]\d*) passed\b", record["summary"])
    if count is None:
        raise ValueError("the reference solution has no passing-test count")
    return int(count[1])


def case_spec(case):
    spec = load(case / "spec.json")
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", spec["id"]) or spec["id"] != case.name:
        raise ValueError(f"case ID does not match directory {case.name!r}")
    for name in [spec["test"], *spec["editable"]]:
        relative_file(name)
    parent = load(case / "before.grade.json")
    known = load(case / "known.grade.json")
    if parent["exit"] != 1 or not parent["failedTests"] or parent["id"] != spec["id"] or known["id"] != spec["id"]:
        raise ValueError(f"unqualified red control for {spec['id']}")
    if not (case / "oracle.py").is_file() or (case / "oracle.py").is_symlink():
        raise ValueError(f"missing oracle for {spec['id']}")
    return spec, qualified_count(known)


def cases_at(root):
    cases = sorted(path for path in root.iterdir() if path.is_dir() and (path / "spec.json").is_file())
    if not cases:
        raise ValueError("no cases found")
    if any(path.is_symlink() for path in cases):
        raise ValueError("case directories must be inside the local dataset")
    return cases


def freeze(root, output):
    rows = []
    for case in cases_at(root):
        spec, expected = case_spec(case)
        visible = load(case / "parent-files.json")
        if not visible or not (case / "before").is_dir() or (case / "before").is_symlink():
            raise ValueError(f"missing parent fixture for {case.name}")
        parent_files = files_at(case / "before")
        if any(value in {"symlink", "special"} for value in parent_files.values()):
            raise ValueError(f"parent fixture includes a non-regular entry: {case.name}")
        for name, value in visible.items():
            relative_file(name)
            if parent_files.get(name) != value:
                raise ValueError(f"model-visible source differs from parent: {case.name}/{name}")
        rows.append({"id": case.name, "specSha256": sha256(case / "spec.json"),
                     "visibleFilesSha256": sha256(case / "parent-files.json"),
                     "oracleSha256": sha256(case / "oracle.py"),
                     "beforeGradeSha256": sha256(case / "before.grade.json"),
                     "knownGradeSha256": sha256(case / "known.grade.json"), "qualifiedTests": expected,
                     "parent": spec["parent"], "known": spec["known"], "parentFiles": parent_files})
    document = {"format": 1, "kind": "local-historical-python-replay", "cases": rows}
    with output.open("x", encoding="utf-8") as file:
        json.dump(document, file, ensure_ascii=False, indent=2)
        file.write("\n")
    for case in rows:
        print(f"{case['id']} {case['parent'][:7]} -> {case['known'][:7]} ({case['qualifiedTests']} qualified checks)")
    print(f"Frozen manifest {sha256(output)}")


def verify_case(case, frozen):
    for name, field in [("spec.json", "specSha256"), ("parent-files.json", "visibleFilesSha256"),
                        ("oracle.py", "oracleSha256"), ("before.grade.json", "beforeGradeSha256"),
                        ("known.grade.json", "knownGradeSha256")]:
        if sha256(case / name) != frozen[field]:
            raise ValueError(f"frozen input changed: {case.name}/{name}")
    spec, count = case_spec(case)
    if count != frozen["qualifiedTests"] or spec["parent"] != frozen["parent"] or spec["known"] != frozen["known"]:
        raise ValueError(f"frozen metadata changed: {case.name}")
    if (case / "before").is_symlink() or files_at(case / "before") != frozen["parentFiles"]:
        raise ValueError(f"parent fixture changed: {case.name}")
    return spec, count


def sandbox_path(path):
    return "(subpath " + json.dumps(str(path)) + ")"


def grade(workspace, scratch, dataset, deps, python, test, selector, timeout, collect_only=False):
    boundaries = " ".join(map(sandbox_path, [workspace, scratch, deps]))
    ancestors = {path for location in (workspace, scratch, deps) for path in location.parents}
    metadata = " ".join(f"(literal {json.dumps(str(path))})" for path in sorted(ancestors))
    private = " ".join(map(sandbox_path, [Path.home().resolve(), dataset, workspace.parent.parent]))
    profile = " ".join([
        "(version 1)", "(allow default)", "(deny network*)", "(deny file-write*)",
        f"(deny file-read* {private})", f"(allow file-read* {boundaries})",
        f"(allow file-read-metadata {metadata})",
        f'(allow file-write* {sandbox_path(scratch)} {sandbox_path(workspace / "logs")} (literal "/dev/null"))',
    ])
    environment = {"PATH": "/usr/bin:/bin", "HOME": str(scratch), "TMPDIR": str(scratch), "ENV": "local",
                   "PYTHONDONTWRITEBYTECODE": "1", "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "PYTHONNOUSERSITE": "1",
                   "PYTHONPATH": os.pathsep.join((str(workspace), str(deps))), "LC_CTYPE": "UTF-8"}
    command = [str(python), "-m", "pytest", "-q", "--tb=short", "--rootdir=.", "-p", "no:cacheprovider", test]
    if collect_only:
        command.insert(-1, "--collect-only")
    if selector:
        command.extend(["-k", selector])
    started = time.monotonic()
    try:
        result = subprocess.run(["/usr/bin/sandbox-exec", "-p", profile, *command], cwd=workspace, env=environment,
                                capture_output=True, text=True, errors="replace", timeout=timeout)
        status, log = result.returncode, result.stdout + result.stderr
    except subprocess.TimeoutExpired as error:
        status = 124
        log = b"\n".join(value for value in (error.stdout, error.stderr) if value).decode(errors="replace")
    summary_pattern = re.compile(r"(?:=+\s*)?(?:\d+ (?:passed|failed|errors?|skipped|warnings?|deselected|xfailed|xpassed)(?:, )?)+ in \d.*")
    summary = next((line.strip() for line in reversed(log.splitlines()) if summary_pattern.fullmatch(line.strip())), "")
    counts = {name: int(size) for size, name in re.findall(r"\b(\d+) (passed|failed|skipped|errors?|xfailed|xpassed)\b", summary)}
    passed = counts.get("passed", 0)
    return {"exit": status, "command": command, "summary": summary, "passedTests": passed,
            "nonPassingTests": sum(size for name, size in counts.items() if name != "passed"),
            "failedTestIds": [line.removeprefix("FAILED ").split(" - ", 1)[0]
                              for line in log.splitlines() if line.startswith("FAILED ")],
            "elapsedMs": round((time.monotonic() - started) * 1_000)}, log


def grade_case(case, frozen, output, deps, python, timeout, control):
    spec, expected = verify_case(case, frozen)
    baseline = load(case / "parent-files.json") if control is None else frozen["parentFiles"]
    candidate = case / ("candidate" if control is None else control)
    if not candidate.is_dir() or candidate.is_symlink():
        raise ValueError(f"candidate must be a real directory: {case.name}")
    allowed = set(spec["editable"]).difference({spec["test"]})
    actual = files_at(candidate)
    compared = (baseline.keys() | actual.keys()) if control is None else allowed
    changed = sorted(name for name in compared if baseline.get(name) != actual.get(name))
    invalid = [name for name in changed if actual.get(name) in {None, "symlink", "special"}
               or (name not in allowed and not name.startswith("tests/"))]
    production = [name for name in changed if name in allowed and name.endswith(".py") and name not in invalid]
    workspace = output / "workspace"
    scratch = output / "tmp"
    scratch.mkdir(parents=True)
    shutil.copytree(case / "before", workspace, symlinks=True)
    if any(value in {"symlink", "special"} for value in files_at(workspace).values()):
        raise ValueError(f"parent fixture includes a non-regular entry: {case.name}")
    for name in changed:
        if name in allowed and name not in invalid:
            target = workspace / relative_file(name)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(candidate / name, target)
    shutil.copyfile(case / "oracle.py", workspace / relative_file(spec["test"]))
    (workspace / "logs").mkdir(exist_ok=True)
    verdict, log = grade(workspace, scratch, case.parent, deps, python, spec["test"], spec["selector"], timeout)
    (output / "pytest.txt").write_text(log, encoding="utf-8")
    collection_control = None
    if verdict["exit"] == 124:
        status = "grading-timeout"
    elif control is None and production and verdict["exit"] == 2 and "ERROR collecting " in log:
        parent = output / "collection-control"
        shutil.copytree(case / "before", parent)
        shutil.copyfile(case / "oracle.py", parent / relative_file(spec["test"]))
        (parent / "logs").mkdir(exist_ok=True)
        collection_control, parent_log = grade(parent, scratch, case.parent, deps, python, spec["test"], spec["selector"], timeout, collect_only=True)
        (output / "pytest-parent-collection.txt").write_text(parent_log, encoding="utf-8")
        status = "unresolved" if collection_control["exit"] == 0 else "grading-error"
    elif verdict["exit"] not in {0, 1} or not verdict["summary"]:
        status = "grading-error"
    else:
        all_passed = verdict["exit"] == 0 and verdict["passedTests"] == expected and verdict["nonPassingTests"] == 0
        status = "resolved" if all_passed and production and not invalid else "unresolved"
    row = {"id": case.name, "status": status, "changed": changed, "outOfScope": invalid, "productionEdits": production,
           "qualifiedTests": expected, "grader": verdict, "oracleSha256": frozen["oracleSha256"]}
    if collection_control is not None:
        row["parentCollection"] = collection_control
    write(output / "grade.json", row)
    print(f"{case.name} {status} {verdict['passedTests']}/{expected}", flush=True)
    return row


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="action", required=True)
    freeze_command = commands.add_parser("freeze", help="lock local case specs, controls and oracle hashes")
    freeze_command.add_argument("--dataset", type=Path, required=True)
    freeze_command.add_argument("--manifest", type=Path, required=True)
    score = commands.add_parser("grade", help="grade candidate trees in fresh offline copies of the frozen parents")
    score.add_argument("--dataset", type=Path, required=True)
    score.add_argument("--manifest", type=Path, required=True)
    score.add_argument("--out", type=Path, required=True)
    score.add_argument("--python", type=Path, default=Path(sys.executable))
    score.add_argument("--timeout", type=int, default=100)
    score.add_argument("--only", action="append", default=[])
    score.add_argument("--control", choices=["before", "known"], help="score empty or known fixes with the same oracle")
    args = parser.parse_args()
    os.umask(0o077)
    root = args.dataset.resolve(strict=True)
    if args.action == "freeze":
        freeze(root, args.manifest)
        return 0
    if sys.platform != "darwin" or not Path("/usr/bin/sandbox-exec").is_file():
        parser.error("grading needs macOS Seatbelt")
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    manifest = load(args.manifest)
    if manifest.get("format") != 1 or manifest.get("kind") != "local-historical-python-replay":
        parser.error("invalid frozen replay manifest")
    frozen = {entry["id"]: entry for entry in manifest["cases"]}
    cases = {case.name: case for case in cases_at(root)}
    if len(frozen) != len(manifest["cases"]) or frozen.keys() != cases.keys() or set(args.only) - cases.keys():
        parser.error("the selected dataset does not match the frozen cases")
    python = args.python.resolve(strict=True)
    deps = root / "python-deps"
    if not deps.is_dir() or deps.is_symlink():
        parser.error("python-deps must be a real directory in the dataset")
    out = args.out.resolve()
    if out.is_relative_to(root):
        parser.error("the results directory must be outside the frozen dataset")
    out.mkdir(parents=True, exist_ok=False)
    rows = [grade_case(case, frozen[name], out / name, deps, python, args.timeout, args.control)
            for name, case in cases.items() if not args.only or name in args.only]
    results = Counter(row["status"] for row in rows)
    evaluated = results["resolved"] + results["unresolved"]
    report = {"manifestSha256": sha256(args.manifest), "control": args.control, "tasks": rows, "resolved": results["resolved"],
              "evaluated": evaluated, "results": dict(results), "passAt1": results["resolved"] / evaluated if evaluated else None}
    write(out / "report.json", report)
    print(f"Report {out / 'report.json'}")
    return 2 if evaluated != len(rows) else int(results["resolved"] != evaluated)


if __name__ == "__main__":
    raise SystemExit(main())
