#!/usr/bin/env python3
"""Codex-skill-stack baseline for the document-parsing eval.

This is not the Codex model itself. It approximates what Codex's bundled
primary-runtime skills do for a local file: pdfplumber/pypdf for PDF,
python-docx for DOCX, openpyxl for XLSX, python-pptx for PPTX, LibreOffice for
legacy/ODF conversion, plus standard Python/OS helpers for EPUB/RTF/EML.
Visual-only scanned pages and images are marked as needing a vision model.
"""

from __future__ import annotations

import argparse
import datetime as dt
import email
import email.policy
import html
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET


def strip_html(source: str) -> str:
    source = re.sub(r"<!--[\s\S]*?-->", "", source)
    source = re.sub(r"<(script|style|head)\b[^>]*>[\s\S]*?</\1\s*>", "", source, flags=re.I)
    source = re.sub(r"<br\s*/?>", "\n", source, flags=re.I)
    source = re.sub(r"</(?:p|div|h[1-6]|li|tr|table)\s*>", "\n", source, flags=re.I)
    source = re.sub(r"<[^>]+>", "", source)
    return html.unescape(source).strip()


def extract_pdf(path: Path) -> tuple[str, str]:
    try:
        import pdfplumber

        parts: list[str] = []
        with pdfplumber.open(str(path)) as pdf:
            for index, page in enumerate(pdf.pages, 1):
                text = (page.extract_text(layout=True) or "").strip()
                tables = page.extract_tables() or []
                table_text = []
                for table in tables:
                    rows = [
                        " | ".join((cell or "").replace("\n", " ").strip() for cell in row)
                        for row in table
                    ]
                    if rows:
                        table_text.append("\n".join(rows))
                block = "\n".join([f"[Page {index}]", text, *table_text]).strip()
                if text or table_text:
                    parts.append(block)
        return "\n\n".join(parts), "pdfplumber(layout+tables)"
    except Exception:
        try:
            from pypdf import PdfReader

            reader = PdfReader(str(path))
            pages = []
            for index, page in enumerate(reader.pages, 1):
                text = (page.extract_text() or "").strip()
                if text:
                    pages.append(f"[Page {index}]\n{text}")
            return "\n\n".join(pages), "pypdf"
        except Exception as error:
            return "", f"pdfplumber/pypdf failed: {type(error).__name__}"


def extract_docx(path: Path) -> tuple[str, str]:
    from docx import Document
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    document = Document(str(path))
    lines: list[str] = []
    for child in document.element.body.iterchildren():
        tag = str(child.tag)
        if tag.endswith("}p"):
            paragraph = Paragraph(child, document)
            text = paragraph.text.strip()
            if not text:
                continue
            style = paragraph.style.name if paragraph.style is not None else ""
            heading = re.match(r"Heading\s*(\d+)", style, flags=re.I)
            if heading:
                lines.append(f"{'#' * int(heading.group(1))} {text}")
            elif "List" in style:
                lines.append(f"- {text}")
            else:
                lines.append(text)
        elif tag.endswith("}tbl"):
            table = Table(child, document)
            rows = [[cell.text.replace("\n", " ").strip() for cell in row.cells] for row in table.rows]
            if rows:
                lines.append(" | ".join(rows[0]))
                lines.append(" | ".join("---" for _ in rows[0]))
                lines.extend(" | ".join(row) for row in rows[1:])
    try:
        comments = list(document.comments)
        comment_lines = []
        for comment in comments:
            text = getattr(comment, "text", "") or ""
            if text.strip():
                author = getattr(comment, "author", "") or ""
                comment_lines.append(f"- {author}: {text.strip()}".strip())
        if comment_lines:
            lines.append("[Comments]")
            lines.extend(comment_lines)
    except Exception:
        pass
    return "\n".join(lines), "python-docx"


def format_date(value: dt.datetime | dt.date) -> str:
    if isinstance(value, dt.datetime):
        if value.time() == dt.time(0, 0):
            return value.strftime("%Y-%m-%d")
        return value.strftime("%Y-%m-%d %H:%M:%S")
    return value.strftime("%Y-%m-%d")


def extract_xlsx(path: Path) -> tuple[str, str]:
    from openpyxl import load_workbook

    formulas = load_workbook(str(path), data_only=False)
    values = load_workbook(str(path), data_only=True)
    sheets: list[str] = []
    for name in formulas.sheetnames:
        ws_f = formulas[name]
        ws_v = values[name]
        rows: list[str] = []
        for row_index in range(1, ws_f.max_row + 1):
            cells: list[str] = []
            for column_index in range(1, ws_f.max_column + 1):
                value = ws_v.cell(row=row_index, column=column_index).value
                formula = ws_f.cell(row=row_index, column=column_index).value
                if isinstance(value, (dt.datetime, dt.date)):
                    text = format_date(value)
                elif value is not None:
                    text = str(value)
                elif isinstance(formula, str) and formula.startswith("="):
                    text = f"[formula: {formula}]"
                else:
                    text = ""
                cells.append(text)
            while cells and cells[-1] == "":
                cells.pop()
            rows.append("\t".join(cells))
        sheets.append("\n".join([f"Sheet: {name} ({len(rows)} rows)", *rows]))
    return "\n\n".join(sheets), "openpyxl"


def extract_pptx(path: Path) -> tuple[str, str]:
    from pptx import Presentation

    presentation = Presentation(str(path))
    slides: list[str] = []
    for index, slide in enumerate(presentation.slides, 1):
        lines: list[str] = []
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                for paragraph in shape.text_frame.paragraphs:
                    text = paragraph.text.strip()
                    if text:
                        lines.append(text)
            if getattr(shape, "has_table", False):
                rows = [[cell.text.replace("\n", " ").strip() for cell in row.cells] for row in shape.table.rows]
                if rows:
                    lines.append(" | ".join(rows[0]))
                    lines.append(" | ".join("---" for _ in rows[0]))
                    lines.extend(" | ".join(row) for row in rows[1:])
        try:
            notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:
            notes = ""
        if notes:
            lines.append("Notes:")
            lines.append(notes)
        slides.append("\n".join([f"Slide {index}", *lines]))
    return "\n\n".join(slides), "python-pptx"


def convert_with_soffice(path: Path, target_ext: str) -> Path | None:
    binary = os.environ.get("CLONE_AI_SOFFICE_BIN") or shutil.which("soffice")
    if not binary:
        return None
    out = Path(tempfile.mkdtemp(prefix="doc-eval-baseline-"))
    profile = out / "profile"
    profile.mkdir()
    try:
        result = subprocess.run(
            [
                binary, "--headless", "--norestore", "--nolockcheck",
                "--nodefault", "--nofirststartwizard",
                f"-env:UserInstallation=file://{profile}",
                "--convert-to", target_ext,
                "--outdir", str(out), str(path),
            ],
            capture_output=True,
            timeout=60,
            env={**os.environ, "HOME": str(out), "TMPDIR": str(out)},
        )
    except Exception:
        shutil.rmtree(out, ignore_errors=True)
        return None
    candidate = out / f"{path.stem}.{target_ext}"
    return candidate if result.returncode == 0 and candidate.exists() else None


def extract_epub(path: Path) -> tuple[str, str]:
    with zipfile.ZipFile(path) as archive:
        container = ET.fromstring(archive.read("META-INF/container.xml"))
        rootfile = next((node for node in container.iter() if node.tag.endswith("rootfile")), None)
        if rootfile is None:
            return "", "epub: missing rootfile"
        opf_path = rootfile.attrib.get("full-path", "")
        opf = ET.fromstring(archive.read(opf_path))
        title = ""
        creator = ""
        for node in opf.iter():
            if node.tag.endswith("}title") or node.tag == "title":
                title = (node.text or "").strip()
            if node.tag.endswith("}creator") or node.tag == "creator":
                creator = (node.text or "").strip()
        base = str(Path(opf_path).parent).replace("\\", "/")
        manifest = {}
        for node in opf.iter():
            if node.tag.endswith("}item") or node.tag == "item":
                item_id = node.attrib.get("id")
                href = node.attrib.get("href")
                if item_id and href:
                    manifest[item_id] = f"{base}/{href}" if base not in ("", ".") else href
        chapters: list[str] = []
        for node in opf.iter():
            if node.tag.endswith("}itemref") or node.tag == "itemref":
                href = manifest.get(node.attrib.get("idref", ""))
                if href and href in archive.namelist():
                    text = strip_html(archive.read(href).decode("utf-8", errors="replace"))
                    if text:
                        chapters.append(f"[Chapter {len(chapters) + 1}]\n{text}")
        header = [part for part in [f"Title: {title}" if title else "", f"Author: {creator}" if creator else ""] if part]
        return "\n\n".join([*header, *chapters]), "python zipfile+ElementTree"


def extract_rtf(path: Path) -> tuple[str, str]:
    textutil = shutil.which("textutil")
    if textutil:
        result = subprocess.run([textutil, "-convert", "txt", "-stdout", str(path)], capture_output=True, timeout=30)
        if result.returncode == 0:
            return result.stdout.decode("utf-8", errors="replace").strip(), "textutil"
    converted = convert_with_soffice(path, "txt")
    if converted is not None:
        return converted.read_text(encoding="utf-8", errors="replace").strip(), "libreoffice txt"
    return "", "no RTF converter"


def extract_eml(path: Path) -> tuple[str, str]:
    message = email.message_from_bytes(path.read_bytes(), policy=email.policy.default)
    lines = []
    for header in ("Subject", "From", "To", "Cc", "Date"):
        value = message.get(header)
        if value:
            lines.append(f"{header}: {value}")
    body = message.get_body(preferencelist=("plain", "html"))
    if body is not None:
        content = body.get_content()
        if body.get_content_type() == "text/html":
            content = strip_html(str(content))
        lines.append(str(content).strip())
    attachments = []
    for part in message.walk():
        filename = part.get_filename()
        if filename:
            attachments.append(f"- {filename} ({part.get_content_type()}, {len(part.get_payload(decode=True) or b'')} bytes)")
    if attachments:
        lines.extend(["[Attachments]", *attachments])
    return "\n".join(lines), "python email"


def extract_case(case: dict, fixtures: Path) -> dict:
    path = fixtures / case["file"]
    started = time.perf_counter()
    try:
        mime = case.get("mimeType", "")
        if mime == "application/pdf":
            text, engine = extract_pdf(path)
        elif mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
            text, engine = extract_docx(path)
        elif mime in (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "application/vnd.ms-excel",
        ):
            target = path
            if mime == "application/vnd.ms-excel":
                converted = convert_with_soffice(path, "xlsx")
                target = converted if converted is not None else path
            text, engine = extract_xlsx(target)
        elif mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation":
            text, engine = extract_pptx(path)
        elif mime == "application/vnd.oasis.opendocument.text":
            converted = convert_with_soffice(path, "docx")
            if converted is None:
                text, engine = "", "libreoffice conversion failed"
            else:
                text, engine = extract_docx(converted)
        elif mime == "application/vnd.oasis.opendocument.spreadsheet":
            converted = convert_with_soffice(path, "xlsx")
            if converted is None:
                text, engine = "", "libreoffice conversion failed"
            else:
                text, engine = extract_xlsx(converted)
        elif mime == "application/vnd.oasis.opendocument.presentation":
            converted = convert_with_soffice(path, "pptx")
            if converted is None:
                text, engine = "", "libreoffice conversion failed"
            else:
                text, engine = extract_pptx(converted)
        elif mime == "application/epub+zip":
            text, engine = extract_epub(path)
        elif mime == "application/rtf":
            text, engine = extract_rtf(path)
        elif mime == "message/rfc822":
            text, engine = extract_eml(path)
        elif mime.startswith("image/"):
            text, engine = "", "needs vision model"
        else:
            text, engine = "", f"unsupported mime {mime}"
        note = ""
        if case.get("needsVisual") and not text.strip():
            note = "empty text layer; Codex would render and inspect visually with a vision model"
        return {
            "id": case["id"],
            "ok": True,
            "text": text,
            "chars": len(text),
            "durationMs": round((time.perf_counter() - started) * 1000, 2),
            "engine": engine,
            "note": note,
        }
    except Exception as error:
        return {
            "id": case["id"],
            "ok": False,
            "text": "",
            "chars": 0,
            "durationMs": round((time.perf_counter() - started) * 1000, 2),
            "engine": "error",
            "note": f"{type(error).__name__}: {error}",
        }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--fixtures", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    fixtures = Path(args.fixtures)
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    results = [extract_case(case, fixtures) for case in manifest["cases"]]
    Path(args.out).write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {len(results)} baseline results to {args.out}")


if __name__ == "__main__":
    main()
