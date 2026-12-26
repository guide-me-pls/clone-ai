# Document parsing eval

Deterministic document-parsing quality eval comparing Clone AI's unified parser
with the Codex primary-runtime skill stack (pdfplumber/pypdf, python-docx,
openpyxl, python-pptx, LibreOffice, textutil and Python stdlib helpers).

Run outside the sandbox on macOS so LibreOffice and the native Vision helper can
execute:

```bash
node --experimental-strip-types benchmark/document-parsing/run.mjs \
  --out benchmark/results/document-parsing-2026-12-25-final.json \
  --html /private/tmp/document-parsing-report.html
```

Use `--regenerate` to rebuild fixtures from `generate_fixtures.py` (requires the
Codex primary runtime Python with reportlab/python-docx/openpyxl/python-pptx/Pillow
and, for legacy XLS/ODF fixtures, LibreOffice). `fixture-cases.json` contains
known content and structure checks; the runner scores both extractors without
a model judge.

# 文档解析评测

确定性的文档解析质量评测，对比 Clone AI 统一解析管线与 Codex primary-runtime
技能栈（pdfplumber/pypdf、python-docx、openpyxl、python-pptx、LibreOffice、textutil
与 Python 标准库）。

在 macOS 上请于沙箱外运行，以便 LibreOffice 与原生 Vision 助手执行：

```bash
node --experimental-strip-types benchmark/document-parsing/run.mjs \
  --out benchmark/results/document-parsing-2026-12-25-final.json \
  --html /private/tmp/document-parsing-report.html
```

加 `--regenerate` 会用 `generate_fixtures.py` 重建夹具（需要带
reportlab/python-docx/openpyxl/python-pptx/Pillow 的 Codex primary runtime Python；
旧式 XLS/ODF 夹具还需要 LibreOffice）。`fixture-cases.json` 内置已知内容与结构断言，
runner 不使用模型裁判，直接对两套解析器评分。
