#!/usr/bin/env python3
"""Generate deterministic document-parsing eval fixtures and manifest.

The fixture generator runs with the Codex primary runtime Python because it
uses reportlab, python-docx, openpyxl, python-pptx and Pillow. Generated files
are intentionally small and contain known facts used by run.mjs.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from docx import Document
from docx.shared import Inches
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches as PptInches
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import inch
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle


def write_pdf_report(path: Path) -> None:
    styles = getSampleStyleSheet()
    doc = SimpleDocTemplate(str(path), pagesize=letter)
    story = [
        Paragraph("Quarterly Field Report", styles["Title"]),
        Spacer(1, 12),
        Paragraph("Alpha region revenue 1,240.", styles["Normal"]),
        Spacer(1, 12),
        Table(
            [["Region", "Sales"], ["North", "420"], ["South", "820"]],
            colWidths=[2.2 * inch, 1.5 * inch],
            style=TableStyle([
                ("GRID", (0, 0), (-1, -1), 0.5, colors.grey),
                ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey),
            ]),
        ),
        Spacer(1, 12),
        Paragraph("Source: internal ledger", styles["Normal"]),
        PageBreak(),
        Paragraph("Operations", styles["Heading1"]),
        Paragraph("Warehouse opened 2026-03-14.", styles["Normal"]),
        Paragraph("- Cold chain", styles["Normal"]),
        Paragraph("- Returns", styles["Normal"]),
        PageBreak(),
        Paragraph("Appendix", styles["Heading1"]),
        Paragraph("Final approval by Mei Chen.", styles["Normal"]),
        Paragraph("TOTAL 1,240", styles["Normal"]),
    ]
    doc.build(story)


def write_pdf_columns(path: Path) -> None:
    pdf = canvas.Canvas(str(path), pagesize=letter)
    pdf.setFont("Helvetica", 12)
    pdf.drawString(50, 720, "LEFT_ONE alpha")
    pdf.drawString(50, 690, "LEFT_TWO beta")
    pdf.drawString(330, 720, "RIGHT_ONE gamma")
    pdf.drawString(330, 690, "RIGHT_TWO delta")
    pdf.save()


def make_scan_image(path: Path) -> None:
    image = Image.new("RGB", (1200, 300), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 54)
    draw.text((40, 60), "SCANNED INVOICE 2026", fill="black", font=font)
    draw.text((40, 150), "TOTAL 1842", fill="black", font=font)
    image.save(path)


def make_scan_image_zh(path: Path) -> None:
    image = Image.new("RGB", (1200, 300), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", 58)
    draw.text((40, 55), "深圳航空 报销单", fill="black", font=font)
    draw.text((40, 150), "总金额 1842 元", fill="black", font=font)
    image.save(path)


def write_pdf_chinese(path: Path) -> None:
    pdfmetrics.registerFont(TTFont("EvalArialUnicode", "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"))
    pdf = canvas.Canvas(str(path), pagesize=letter)
    pdf.setFont("EvalArialUnicode", 20)
    pdf.drawString(50, 720, "深圳航空 报销单")
    pdf.drawString(50, 680, "总金额 1842 元")
    pdf.save()


def write_scanned_pdf(path: Path, image_path: Path) -> None:
    pdf = canvas.Canvas(str(path), pagesize=letter)
    pdf.drawImage(str(image_path), 0.75 * inch, 6.0 * inch, width=6.5 * inch, height=1.625 * inch)
    pdf.save()


def write_docx(path: Path) -> None:
    document = Document()
    document.add_heading("Quarterly Field Report", level=1)
    document.add_paragraph("Alpha region revenue 1,240.")
    table = document.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text = "Region"
    table.rows[0].cells[1].text = "Sales"
    row = table.add_row().cells
    row[0].text = "North"
    row[1].text = "420"
    row = table.add_row().cells
    row[0].text = "South"
    row[1].text = "820"
    document.add_paragraph("Warehouse opened 2026-03-14.", style="List Bullet")
    approval = document.add_paragraph("Final approval by Mei Chen.")
    document.add_comment(approval.runs[0], text="Check numbers", author="Ana")
    document.save(str(path))


def write_xlsx(path: Path) -> None:
    workbook = Workbook()
    summary = workbook.active
    summary.title = "Summary"
    summary.append(["Date", "Region", "Sales"])
    summary.append([dt.date(2024, 1, 1), "North", 420])
    summary.append([dt.date(2024, 1, 2), "South", 820])
    summary.append(["Total", "", "=SUM(C2:C3)"])
    notes = workbook.create_sheet("Notes")
    notes.append(["Forecast approved"])
    notes.append(["Owner Mei Chen"])
    workbook.save(str(path))


def write_pptx(path: Path) -> None:
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[5])
    slide.shapes.title.text = "Q4 Plan"
    box = slide.shapes.add_textbox(PptInches(1), PptInches(1.5), PptInches(5), PptInches(1.2))
    frame = box.text_frame
    frame.text = "Margin 18%"
    paragraph = frame.add_paragraph()
    paragraph.text = "Launch 2026-04-01"
    table = slide.shapes.add_table(2, 2, PptInches(1), PptInches(3), PptInches(5), PptInches(1.2)).table
    table.cell(0, 0).text = "Metric"
    table.cell(0, 1).text = "Value"
    table.cell(1, 0).text = "Margin"
    table.cell(1, 1).text = "18%"
    slide.notes_slide.notes_text_frame.text = "Remember to mention margin"

    second = presentation.slides.add_slide(presentation.slide_layouts[1])
    second.shapes.title.text = "Next Steps"
    body = second.placeholders[1].text_frame
    body.text = "Owner Mei Chen"
    presentation.save(str(path))


def write_zip(path: Path, entries: dict[str, str]) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries.items():
            archive.writestr(name, content)


def write_odt(path: Path) -> None:
    content = """<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:text>
<text:h text:outline-level="1">Project Brief</text:h><text:p>Owner Mei Chen</text:p>
<table:table><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Cost</text:p></table:table-cell></table:table-row>
<table:table-row><table:table-cell><text:p>Travel</text:p></table:table-cell><table:table-cell><text:p>120</text:p></table:table-cell></table:table-row></table:table>
</office:text></office:body></office:document-content>"""
    write_zip(path, {
        "mimetype": "application/vnd.oasis.opendocument.text",
        "content.xml": content,
    })


def write_ods(path: Path) -> None:
    content = """<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet>
<table:table table:name="Budget"><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Cost</text:p></table:table-cell></table:table-row>
<table:table-row><table:table-cell><text:p>Travel</text:p></table:table-cell><table:table-cell><text:p>120</text:p></table:table-cell></table:table-row>
<table:table-row><table:table-cell><text:p>2026-03-14</text:p></table:table-cell><table:table-cell><text:p>Approved</text:p></table:table-cell></table:table-row></table:table>
</office:spreadsheet></office:body></office:document-content>"""
    write_zip(path, {
        "mimetype": "application/vnd.oasis.opendocument.spreadsheet",
        "content.xml": content,
    })


def write_odp(path: Path) -> None:
    content = """<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:presentation>
<draw:page draw:name="Slide 1"><draw:frame><draw:text-box><text:p>Roadmap</text:p></draw:text-box></draw:frame></draw:page>
<draw:page draw:name="Slide 2"><draw:frame><draw:text-box><text:p>Owner Mei Chen</text:p></draw:text-box></draw:frame></draw:page>
</office:presentation></office:body></office:document-content>"""
    write_zip(path, {
        "mimetype": "application/vnd.oasis.opendocument.presentation",
        "content.xml": content,
    })


def write_epub(path: Path) -> None:
    write_zip(path, {
        "mimetype": "application/epub+zip",
        "META-INF/container.xml": """<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>""",
        "OEBPS/content.opf": """<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Field Notes</dc:title><dc:creator>Ada</dc:creator></metadata><manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>""",
        "OEBPS/chapter1.xhtml": """<html><body><h1>Arrival</h1><p>The camp was quiet.</p></body></html>""",
        "OEBPS/chapter2.xhtml": """<html><body><h1>Departure</h1><p>Owner Mei Chen signed the log.</p></body></html>""",
    })


def write_rtf(path: Path) -> None:
    path.write_text(
        r"{\rtf1\ansi\ansicpg1252{\fonttbl{\f0 Arial;}}\b Field Note\b0\par Owner Mei Chen\par TOTAL 1842}",
        encoding="latin1",
    )


def write_eml(path: Path) -> None:
    message = "\r\n".join([
        "From: Ana <ana@example.com>",
        "To: Team <team@example.com>",
        "Subject: =?UTF-8?B?V2Vla2x5IFJlcG9ydA==?=",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="mix"',
        "",
        "--mix",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "Budget =E6=89=B9=E5=87=86",
        "--mix",
        "Content-Type: application/pdf; name=report.pdf",
        'Content-Disposition: attachment; filename="report.pdf"',
        "",
        "PDFBYTES",
        "--mix--",
    ])
    path.write_text(message, encoding="utf-8")


def convert_with_soffice(source: Path, target_ext: str, out_dir: Path) -> Path | None:
    binary = os.environ.get("CLONE_AI_SOFFICE_BIN") or shutil.which("soffice")
    if not binary:
        return None
    with tempfile.TemporaryDirectory(prefix="doc-eval-soffice-") as profile:
        try:
            result = subprocess.run(
                [
                    binary, "--headless", "--norestore", "--nolockcheck",
                    "--nodefault", "--nofirststartwizard",
                    f"-env:UserInstallation=file://{profile}",
                    "--convert-to", target_ext,
                    "--outdir", str(out_dir), str(source),
                ],
                capture_output=True,
                timeout=60,
                env={**os.environ, "HOME": profile, "TMPDIR": profile},
            )
        except Exception:
            return None
    if result.returncode != 0:
        return None
    candidate = out_dir / f"{source.stem}.{target_ext}"
    return candidate if candidate.exists() else None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(Path(__file__).parent / "fixtures"))
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    write_pdf_report(out / "pdf_report.pdf")
    write_pdf_columns(out / "pdf_columns.pdf")
    write_pdf_chinese(out / "pdf_chinese.pdf")
    make_scan_image(out / "scan_invoice.png")
    make_scan_image_zh(out / "scan_invoice_zh.png")
    write_scanned_pdf(out / "pdf_scanned.pdf", out / "scan_invoice.png")
    write_docx(out / "docx_report.docx")
    write_xlsx(out / "xlsx_finance.xlsx")
    write_pptx(out / "pptx_deck.pptx")
    odt = convert_with_soffice(out / "docx_report.docx", "odt", out)
    if odt is not None:
        odt.replace(out / "odt_brief.odt")
    else:
        write_odt(out / "odt_brief.odt")
    ods = convert_with_soffice(out / "xlsx_finance.xlsx", "ods", out)
    if ods is not None:
        ods.replace(out / "ods_budget.ods")
    else:
        write_ods(out / "ods_budget.ods")
    odp = convert_with_soffice(out / "pptx_deck.pptx", "odp", out)
    if odp is not None:
        odp.replace(out / "odp_roadmap.odp")
    else:
        write_odp(out / "odp_roadmap.odp")
    write_epub(out / "epub_book.epub")
    write_rtf(out / "rtf_note.rtf")
    write_eml(out / "eml_mail.eml")

    xls_source = out / "xlsx_finance.xlsx"
    xls = convert_with_soffice(xls_source, "xls", out)
    cases = [
        {
            "id": "pdf_report",
            "file": "pdf_report.pdf",
            "mimeType": "application/pdf",
            "category": "PDF",
            "checks": [
                {"id": "title", "kind": "content", "pattern": "Quarterly Field Report"},
                {"id": "revenue", "kind": "content", "pattern": "Alpha region revenue 1,240"},
                {"id": "table_header", "kind": "structure", "pattern": "Region[\\s\\S]{0,80}Sales"},
                {"id": "north_row", "kind": "structure", "pattern": "North[\\s\\S]{0,80}420"},
                {"id": "south_row", "kind": "structure", "pattern": "South[\\s\\S]{0,80}820"},
                {"id": "date", "kind": "content", "pattern": "2026-03-14"},
                {"id": "approval", "kind": "content", "pattern": "Final approval by Mei Chen"},
                {"id": "total", "kind": "content", "pattern": "TOTAL 1,240"},
            ],
        },
        {
            "id": "pdf_columns",
            "file": "pdf_columns.pdf",
            "mimeType": "application/pdf",
            "category": "PDF",
            "checks": [
                {"id": "left1", "kind": "content", "pattern": "LEFT_ONE alpha"},
                {"id": "left2", "kind": "content", "pattern": "LEFT_TWO beta"},
                {"id": "right1", "kind": "content", "pattern": "RIGHT_ONE gamma"},
                {"id": "right2", "kind": "content", "pattern": "RIGHT_TWO delta"},
            ],
        },
        {
            "id": "pdf_chinese",
            "file": "pdf_chinese.pdf",
            "mimeType": "application/pdf",
            "category": "PDF · CJK",
            "checks": [
                {"id": "title", "kind": "content", "pattern": "深圳航空\\s*报销单"},
                {"id": "total", "kind": "content", "pattern": "总金额\\s*1842\\s*元"},
            ],
        },
        {
            "id": "pdf_scanned",
            "file": "pdf_scanned.pdf",
            "mimeType": "application/pdf",
            "category": "Scanned PDF",
            "needsVisual": True,
            "checks": [
                {"id": "invoice", "kind": "content", "pattern": "SCANNED INVOICE 2026"},
                {"id": "total", "kind": "content", "pattern": "TOTAL 1842"},
            ],
        },
        {
            "id": "docx_report",
            "file": "docx_report.docx",
            "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "category": "DOCX",
            "checks": [
                {"id": "title", "kind": "content", "pattern": "Quarterly Field Report"},
                {"id": "revenue", "kind": "content", "pattern": "Alpha region revenue 1,240"},
                {"id": "table_header", "kind": "structure", "pattern": "Region[\\s\\S]{0,80}Sales"},
                {"id": "north_row", "kind": "structure", "pattern": "North[\\s\\S]{0,80}420"},
                {"id": "date", "kind": "content", "pattern": "2026-03-14"},
                {"id": "approval", "kind": "content", "pattern": "Final approval by Mei Chen"},
                {"id": "comment", "kind": "content", "pattern": "Check numbers"},
            ],
        },
        {
            "id": "xlsx_finance",
            "file": "xlsx_finance.xlsx",
            "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "category": "XLSX",
            "checks": [
                {"id": "sheet_summary", "kind": "structure", "pattern": "Summary"},
                {"id": "sheet_notes", "kind": "structure", "pattern": "Notes"},
                {"id": "date1", "kind": "content", "pattern": "2024-01-01"},
                {"id": "date2", "kind": "content", "pattern": "2024-01-02"},
                {"id": "north", "kind": "content", "pattern": "North[\\s\\S]{0,80}420"},
                {"id": "south", "kind": "content", "pattern": "South[\\s\\S]{0,80}820"},
                {"id": "formula", "kind": "content", "pattern": "SUM\\(C2:C3\\)"},
                {"id": "note_owner", "kind": "content", "pattern": "Owner Mei Chen"},
            ],
        },
        {
            "id": "pptx_deck",
            "file": "pptx_deck.pptx",
            "mimeType": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "category": "PPTX",
            "checks": [
                {"id": "title1", "kind": "content", "pattern": "Q4 Plan"},
                {"id": "bullet", "kind": "content", "pattern": "Margin 18%"},
                {"id": "date", "kind": "content", "pattern": "Launch 2026-04-01"},
                {"id": "table", "kind": "structure", "pattern": "Metric[\\s\\S]{0,80}Value"},
                {"id": "table_row", "kind": "structure", "pattern": "Margin[\\s\\S]{0,80}18%"},
                {"id": "notes", "kind": "content", "pattern": "Remember to mention margin"},
                {"id": "title2", "kind": "content", "pattern": "Next Steps"},
                {"id": "owner", "kind": "content", "pattern": "Owner Mei Chen"},
            ],
        },
        {
            "id": "odt_brief",
            "file": "odt_brief.odt",
            "mimeType": "application/vnd.oasis.opendocument.text",
            "category": "ODF",
            "checks": [
                {"id": "title", "kind": "content", "pattern": "Quarterly Field Report"},
                {"id": "revenue", "kind": "content", "pattern": "Alpha region revenue 1,240"},
                {"id": "table_header", "kind": "structure", "pattern": "Region[\\s\\S]{0,80}Sales"},
                {"id": "table_row", "kind": "structure", "pattern": "North[\\s\\S]{0,80}420"},
                {"id": "date", "kind": "content", "pattern": "2026-03-14"},
                {"id": "approval", "kind": "content", "pattern": "Final approval by Mei Chen"},
            ],
        },
        {
            "id": "ods_budget",
            "file": "ods_budget.ods",
            "mimeType": "application/vnd.oasis.opendocument.spreadsheet",
            "category": "ODF",
            "checks": [
                {"id": "sheet_summary", "kind": "structure", "pattern": "Summary"},
                {"id": "sheet_notes", "kind": "structure", "pattern": "Notes"},
                {"id": "date1", "kind": "content", "pattern": "2024-01-01"},
                {"id": "north", "kind": "content", "pattern": "North[\\s\\S]{0,80}420"},
                {"id": "south", "kind": "content", "pattern": "South[\\s\\S]{0,80}820"},
                {"id": "owner", "kind": "content", "pattern": "Owner Mei Chen"},
            ],
        },
        {
            "id": "odp_roadmap",
            "file": "odp_roadmap.odp",
            "mimeType": "application/vnd.oasis.opendocument.presentation",
            "category": "ODF",
            "checks": [
                {"id": "slide1", "kind": "content", "pattern": "Q4 Plan"},
                {"id": "margin", "kind": "content", "pattern": "Margin 18%"},
                {"id": "launch", "kind": "content", "pattern": "Launch 2026-04-01"},
                {"id": "table", "kind": "structure", "pattern": "Metric[\\s\\S]{0,80}Value"},
                {"id": "notes", "kind": "content", "pattern": "Remember to mention margin"},
                {"id": "slide2", "kind": "content", "pattern": "Next Steps"},
                {"id": "owner", "kind": "content", "pattern": "Owner Mei Chen"},
            ],
        },
        {
            "id": "epub_book",
            "file": "epub_book.epub",
            "mimeType": "application/epub+zip",
            "category": "EPUB",
            "checks": [
                {"id": "title", "kind": "content", "pattern": "Field Notes"},
                {"id": "author", "kind": "content", "pattern": "Ada"},
                {"id": "chapter1", "kind": "content", "pattern": "Arrival"},
                {"id": "chapter1_text", "kind": "content", "pattern": "The camp was quiet"},
                {"id": "chapter2", "kind": "content", "pattern": "Departure"},
                {"id": "chapter2_text", "kind": "content", "pattern": "Owner Mei Chen signed the log"},
            ],
        },
        {
            "id": "rtf_note",
            "file": "rtf_note.rtf",
            "mimeType": "application/rtf",
            "category": "RTF",
            "checks": [
                {"id": "title", "kind": "content", "pattern": "Field Note"},
                {"id": "owner", "kind": "content", "pattern": "Owner Mei Chen"},
                {"id": "total", "kind": "content", "pattern": "TOTAL 1842"},
            ],
        },
        {
            "id": "eml_mail",
            "file": "eml_mail.eml",
            "mimeType": "message/rfc822",
            "category": "EML",
            "checks": [
                {"id": "subject", "kind": "content", "pattern": "Weekly Report"},
                {"id": "body", "kind": "content", "pattern": "Budget 批准"},
                {"id": "attachment", "kind": "content", "pattern": "report\\.pdf"},
            ],
        },
        {
            "id": "image_invoice",
            "file": "scan_invoice.png",
            "mimeType": "image/png",
            "category": "Image OCR",
            "needsVisual": True,
            "checks": [
                {"id": "invoice", "kind": "content", "pattern": "SCANNED INVOICE 2026"},
                {"id": "total", "kind": "content", "pattern": "TOTAL 1842"},
            ],
        },
        {
            "id": "image_invoice_zh",
            "file": "scan_invoice_zh.png",
            "mimeType": "image/png",
            "category": "Image OCR · CJK",
            "needsVisual": True,
            "checks": [
                {"id": "title", "kind": "content", "pattern": "深圳航空\\s*报销单"},
                {"id": "total", "kind": "content", "pattern": "总金额\\s*1842\\s*元"},
            ],
        },
    ]
    if xls is not None:
        cases.append({
            "id": "xls_legacy",
            "file": xls.name,
            "mimeType": "application/vnd.ms-excel",
            "category": "Legacy XLS",
            "checks": [
                {"id": "sheet", "kind": "structure", "pattern": "Summary"},
                {"id": "north", "kind": "content", "pattern": "North[\\s\\S]{0,80}420"},
                {"id": "owner", "kind": "content", "pattern": "Owner Mei Chen"},
            ],
        })
    manifest = {
        "name": "document-parsing-quality-v1",
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "cases": cases,
    }
    (out / "fixture-cases.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {len(cases)} cases to {out}")


if __name__ == "__main__":
    main()
