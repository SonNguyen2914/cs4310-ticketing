#!/usr/bin/env python3
"""Render the report to report/analysis.pdf (US Letter, 1-inch margins):
the two-page analysis (report/analysis.md), then Appendix A, captured failures
(report/appendix.md), then Appendix B, the measurement tables
(report/tables.md), each part starting on a new page.

Converts the small subset of Markdown these files use (headings, paragraphs,
**bold**, *italic*, `code`, fenced code blocks, pipe tables) to HTML, then renders it with WeasyPrint if it is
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
PARTS = [HERE / "analysis.md", HERE / "appendix.md", HERE / "tables.md"]
OUT = HERE / "analysis.pdf"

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
pre { font: 7.5pt/1.25 Menlo, Consolas, "Liberation Mono", monospace; background: #f3f3f3;
      padding: 4pt 6pt; margin: 0 0 6pt; white-space: pre-wrap; word-break: break-all;
      break-inside: avoid; }
pre code { font: inherit; }
table { border-collapse: collapse; font-size: 8pt; margin: 0 0 8pt; width: 100%; }
th, td { border: 0.5pt solid #999; padding: 1.5pt 4pt; }
th { background: #eee; }
td.r, th.r { text-align: right; }
td.r { white-space: nowrap; }
section + section { break-before: page; }
"""


def inline(text):
    text = html.escape(text, quote=False)
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text, flags=re.S)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<em>\1</em>", text, flags=re.S)
    return text


def table(lines):
    rows = [[c.strip() for c in l.strip().strip("|").split("|")] for l in lines]
    align = ["r" if c.endswith(":") else "" for c in rows[1]]
    out = ["<table><tr>"]
    out += [f"<th class='{a}'>{inline(c)}</th>" for c, a in zip(rows[0], align)]
    out.append("</tr>")
    for r in rows[2:]:
        out.append("<tr>" + "".join(f"<td class='{a}'>{inline(c)}</td>"
                                    for c, a in zip(r, align)) + "</tr>")
    return "".join(out) + "</table>"


def part_html(md):
    body = []
    # fenced code blocks first, so their blank lines do not split them
    chunks = re.split(r"^```[^\n]*\n(.*?)^```\s*$", md.strip(), flags=re.M | re.S)
    for i, chunk in enumerate(chunks):
        if i % 2:
            body.append(f"<pre><code>{html.escape(chunk.rstrip())}</code></pre>")
            continue
        for block in re.split(r"\n\s*\n", chunk.strip()):
            if not block.strip():
                continue
            lines = block.split("\n")
            if lines[0].lstrip().startswith("|"):
                body.append(table(lines))
                continue
            line = " ".join(lines)
            m = re.match(r"(#{1,6})\s+(.*)", line)
            if m:
                n = len(m.group(1))
                body.append(f"<h{n}>{inline(m.group(2))}</h{n}>")
            else:
                body.append(f"<p>{inline(line)}</p>")
    return "<section>" + "".join(body) + "</section>"


def to_html():
    md = [p.read_text() for p in PARTS]
    # tables.md is Appendix B in the PDF
    md[2] = md[2].replace("# Measurement tables", "# Appendix B: measurement tables", 1)
    return (f"<!doctype html><html><head><meta charset='utf-8'><style>{CSS}</style>"
            f"</head><body>{''.join(part_html(m) for m in md)}</body></html>")


def walk(box):
    yield box
    for child in getattr(box, "children", []):
        yield from walk(child)


def browser():
    if len(sys.argv) > 1:
        return sys.argv[1]
    for c in CANDIDATES:
        if Path(c).exists() or shutil.which(c):
            return c
    sys.exit("no Chromium-based browser found; pass its path as an argument")


try:
    from weasyprint import HTML
    doc = HTML(string=to_html()).render()
    doc.write_pdf(OUT)
    pages = len(doc.pages)
    # the analysis itself must fit on two pages: find where Appendix A starts
    for i, pg in enumerate(doc.pages):
        if any(str(getattr(b, "text", "")).startswith("Appendix A: captured") for b in walk(pg._page_box)):
            print(f"analysis: {i} pages; Appendix A starts on page {i + 1}")
            break
except ImportError:
    with tempfile.TemporaryDirectory() as tmp:
        page = Path(tmp) / "analysis.html"
        page.write_text(to_html())
        subprocess.run([browser(), "--headless", "--disable-gpu", "--no-pdf-header-footer",
                        f"--user-data-dir={tmp}/profile", f"--print-to-pdf={OUT}",
                        page.as_uri()], check=True, capture_output=True, timeout=60)
    pages = len(re.findall(rb"/Type\s*/Page(?!s)", OUT.read_bytes())) or "?"
print(f"wrote {OUT} ({pages} pages)")
