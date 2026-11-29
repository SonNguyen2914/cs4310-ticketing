#!/usr/bin/env python3
"""Render report/analysis.md to report/analysis.pdf (US Letter, 1-inch margins).

Converts the small subset of Markdown the analysis uses (headings, paragraphs,
**bold**, *italic*, `code`) to HTML, then renders it with WeasyPrint if it is
installed, otherwise with a headless Chromium-based browser.

usage: python3 report/make_pdf.py [browser-binary]

Without either on the Mac, use a throwaway Ubuntu container:
    docker run --rm -v "$PWD":/work -w /work ubuntu:24.04 sh -c \
      'apt-get update -qq && apt-get install -y -qq weasyprint fonts-liberation >/dev/null \
       && python3 report/make_pdf.py'
"""
import html
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC, OUT = HERE / "analysis.md", HERE / "analysis.pdf"

CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "google-chrome", "chromium", "chromium-browser",
]

CSS = """
@page { size: Letter; margin: 1in; }
body { font: 10.5pt/1.35 "Times New Roman", "Liberation Serif", Times, serif; color: #000; }
h1 { font-size: 15pt; margin: 0 0 4pt; }
h2 { font-size: 12pt; margin: 10pt 0 3pt; }
p { margin: 0 0 6pt; text-align: justify; }
code { font: 9pt Menlo, Consolas, "Liberation Mono", monospace; }
"""


def inline(text):
    text = html.escape(text, quote=False)
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text, flags=re.S)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<em>\1</em>", text, flags=re.S)
    return text


def to_html(md):
    body = []
    for block in re.split(r"\n\s*\n", md.strip()):
        line = " ".join(block.split("\n"))
        m = re.match(r"(#{1,6})\s+(.*)", line)
        if m:
            n = len(m.group(1))
            body.append(f"<h{n}>{inline(m.group(2))}</h{n}>")
        else:
            body.append(f"<p>{inline(line)}</p>")
    return (f"<!doctype html><html><head><meta charset='utf-8'><style>{CSS}</style>"
            f"</head><body>{''.join(body)}</body></html>")


def browser():
    if len(sys.argv) > 1:
        return sys.argv[1]
    for c in CANDIDATES:
        if Path(c).exists() or shutil.which(c):
            return c
    sys.exit("no Chromium-based browser found; pass its path as an argument")


try:
    from weasyprint import HTML
    doc = HTML(string=to_html(SRC.read_text())).render()
    doc.write_pdf(OUT)
    pages = len(doc.pages)
except ImportError:
    with tempfile.TemporaryDirectory() as tmp:
        page = Path(tmp) / "analysis.html"
        page.write_text(to_html(SRC.read_text()))
        subprocess.run([browser(), "--headless", "--disable-gpu", "--no-pdf-header-footer",
                        f"--user-data-dir={tmp}/profile", f"--print-to-pdf={OUT}",
                        page.as_uri()], check=True, capture_output=True, timeout=60)
    pages = len(re.findall(rb"/Type\s*/Page(?!s)", OUT.read_bytes())) or "?"
print(f"wrote {OUT} ({pages} pages)")
