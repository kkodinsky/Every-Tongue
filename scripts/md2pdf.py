#!/usr/bin/env python3
"""Render a Markdown doc as a PDF, for documents that get handed to people.

Built for the listener-testing instructions, which go to volunteers who will
read them on a phone or print and carry them around a church. Markdown is the
source of truth in git; this only produces the copy you send.

    python3 -m venv .venv && .venv/bin/pip install reportlab
    .venv/bin/python scripts/md2pdf.py docs/LISTENER-TESTING.md out.pdf \
        "Instructions for testers"

Handles a deliberately small Markdown subset, because that is all these
documents use: headings (#, ##, ###), bullets, numbered steps, **bold**,
*italic*, `code`, and blockquotes. Anything else passes through as plain text
rather than failing — a doc that renders slightly plainly beats one that
doesn't render.

Estonian diacritics (õ ä ö ü š ž, upper and lower) round-trip correctly through
the base-14 Helvetica encoding; verified, since half these documents are
translated.
"""

import html
import re
import sys

from reportlab.lib.colors import HexColor
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import (
    BaseDocTemplate,
    Frame,
    ListFlowable,
    ListItem,
    PageTemplate,
    Paragraph,
)

INK = HexColor("#1a1d21")
MUTED = HexColor("#5f6b75")
RULE = HexColor("#d4dae0")
ACCENT = HexColor("#1f7a4d")
CODE_BG = "#eef1f4"

BODY = ParagraphStyle(
    "body", fontName="Helvetica", fontSize=10.5, leading=15.5, textColor=INK,
    spaceAfter=7, alignment=TA_LEFT,
)
H1 = ParagraphStyle(
    "h1", parent=BODY, fontName="Helvetica-Bold", fontSize=19, leading=23, spaceAfter=3,
)
SUBTITLE = ParagraphStyle("subtitle", parent=BODY, fontSize=10, textColor=MUTED, spaceAfter=14)
H2 = ParagraphStyle(
    "h2", parent=BODY, fontName="Helvetica-Bold", fontSize=13, leading=17,
    textColor=ACCENT, spaceBefore=15, spaceAfter=5,
)
H3 = ParagraphStyle(
    "h3", parent=BODY, fontName="Helvetica-Bold", fontSize=11, leading=15,
    spaceBefore=11, spaceAfter=4,
)
ITEM = ParagraphStyle("item", parent=BODY, spaceAfter=3)
QUOTE = ParagraphStyle(
    "quote", parent=BODY, leftIndent=9, fontSize=10, textColor=MUTED,
    spaceBefore=8, spaceAfter=8,
)


def inline(text: str) -> str:
    """Emphasis and code spans into ReportLab's mini-markup."""
    text = html.escape(text)
    # Code first: its contents must not then be read as emphasis.
    text = re.sub(
        r"`([^`]+)`",
        lambda m: f'<font face="Courier" size="9.5" backColor="{CODE_BG}"> {m.group(1)} </font>',
        text,
    )
    text = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<i>\1</i>", text)
    return text


def parse(md: str) -> list[tuple[str, object]]:
    """Markdown lines to a flat list of (kind, payload)."""
    out: list[tuple[str, object]] = []
    para: list[str] = []
    items: list[tuple[str, str]] = []  # (marker kind, text)

    def flush_para() -> None:
        nonlocal para
        if para:
            out.append(("p", " ".join(para).strip()))
            para = []

    def flush_items() -> None:
        nonlocal items
        if items:
            out.append(("ol" if items[0][0] == "n" else "ul", [t for _, t in items]))
            items = []

    for raw in md.split("\n"):
        line = raw.strip()
        if not line:
            flush_para()
            flush_items()
            continue

        heading = re.match(r"^(#{1,3})\s+(.*)$", line)
        if heading:
            flush_para()
            flush_items()
            out.append((f"h{len(heading.group(1))}", heading.group(2)))
            continue

        if line.startswith("> "):
            flush_para()
            flush_items()
            out.append(("quote", line[2:]))
            continue

        bullet = re.match(r"^[-*]\s+(.*)$", line)
        number = re.match(r"^\d+\.\s+(.*)$", line)
        if bullet or number:
            flush_para()
            marker = "n" if number else "b"
            if items and items[0][0] != marker:
                flush_items()  # switching list type starts a new list
            items.append((marker, (number or bullet).group(1)))
            continue

        # A wrapped line continues whatever is open.
        if items:
            kind, text = items[-1]
            items[-1] = (kind, f"{text} {line}")
        else:
            para.append(line)

    flush_para()
    flush_items()
    return out


def build(md_path: str, pdf_path: str, subtitle: str = "", footer: str = "Church Live Translate") -> None:
    blocks = parse(open(md_path, encoding="utf-8").read())
    title = next((str(p) for k, p in blocks if k == "h1"), "Document")

    def decorate(canvas, doc) -> None:
        canvas.saveState()
        canvas.setStrokeColor(RULE)
        canvas.setLineWidth(0.5)
        canvas.line(20 * mm, 16 * mm, A4[0] - 20 * mm, 16 * mm)
        canvas.setFont("Helvetica", 8)
        canvas.setFillColor(MUTED)
        canvas.drawString(20 * mm, 11 * mm, footer)
        canvas.drawRightString(A4[0] - 20 * mm, 11 * mm, f"Page {doc.page}")
        canvas.restoreState()

    doc = BaseDocTemplate(
        pdf_path, pagesize=A4,
        leftMargin=20 * mm, rightMargin=20 * mm, topMargin=18 * mm, bottomMargin=22 * mm,
        title=title, author=footer,
    )
    doc.addPageTemplates([
        PageTemplate(
            id="main",
            frames=[Frame(
                doc.leftMargin, doc.bottomMargin, doc.width, doc.height, id="body",
                leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0,
            )],
            onPage=decorate,
        )
    ])

    story = []
    for kind, payload in blocks:
        if kind == "h1":
            story.append(Paragraph(inline(str(payload)), H1))
            if subtitle:
                story.append(Paragraph(html.escape(subtitle), SUBTITLE))
        elif kind in ("h2", "h3"):
            story.append(Paragraph(inline(str(payload)), H2 if kind == "h2" else H3))
        elif kind == "p":
            story.append(Paragraph(inline(str(payload)), BODY))
        elif kind == "quote":
            story.append(Paragraph(inline(str(payload)), QUOTE))
        elif kind in ("ul", "ol"):
            assert isinstance(payload, list)
            story.append(ListFlowable(
                [ListItem(Paragraph(inline(t), ITEM), leftIndent=14) for t in payload],
                bulletType="1" if kind == "ol" else "bullet",
                bulletFontSize=9,
                bulletFontName="Helvetica-Bold" if kind == "ol" else "Helvetica",
                bulletColor=ACCENT if kind == "ol" else MUTED,
                leftIndent=14,
                spaceAfter=8,
            ))
    doc.build(story)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(f"usage: {sys.argv[0]} <input.md> <output.pdf> [subtitle]")
    build(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "")
    print(f"wrote {sys.argv[2]}")
