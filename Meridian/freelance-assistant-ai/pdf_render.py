"""
Plain-text to PDF, for the application kit's attachments (REQ-11.4).

WHY HERE, AND WHY NOT A PDF LIBRARY

REQ-11.4 sends a cover letter and a tailored resume as PDF attachments. Those
PDFs have to be built server-side: the browser's print dialog produces a file
on the user's disk, which an email assembled on the server cannot attach.

PyMuPDF is already a dependency — it is what reads uploaded resumes — and it
can write PDFs as well as read them. So this costs no new package in either
service. Adding reportlab or pdfkit to render left-aligned plain text would be
weight for nothing.

ATS-READABLE BY CONSTRUCTION

The same rules as the browser export apply, for the same reason: a recruiter
feeds this file to an applicant tracking system.

  * Real text, not an image. insert_text() embeds glyphs with their character
    codes, so extraction returns the words. A rendered bitmap would make the
    resume invisible to every parser.
  * Helvetica, a PDF base-14 font. No embedding, no subsetting, no font
    substitution surprises, and every extractor handles it.
  * One column, left aligned, no tables or text boxes. Multi-column layouts
    are the classic way a resume parses into scrambled order.
  * No header or footer furniture. Nothing is added that the user did not
    write — the first line of the file is the first line of their text, which
    for a resume is their name.
"""

from __future__ import annotations

import io

import fitz  # PyMuPDF

# A4 in points. Margins are generous enough to survive a recruiter printing it.
PAGE_WIDTH = 595.0
PAGE_HEIGHT = 842.0
MARGIN_X = 54.0  # ~19mm
MARGIN_TOP = 56.0
MARGIN_BOTTOM = 56.0

FONT_NAME = "helv"  # base-14 Helvetica
FONT_SIZE = 10.5
LINE_HEIGHT = 14.2

# Heading lines in our generated documents are short, all-caps labels
# (SUMMARY, SKILLS, EXPERIENCE, EDUCATION). Rendering them bold costs nothing
# and makes the file readable by a human without affecting extraction.
BOLD_FONT = "hebo"
MAX_HEADING_LEN = 30


def _is_heading(line: str) -> bool:
    stripped = line.strip()
    return (
        0 < len(stripped) <= MAX_HEADING_LEN
        and stripped == stripped.upper()
        and any(c.isalpha() for c in stripped)
        and not stripped.startswith("-")
    )


def _wrap(text: str, font: fitz.Font, size: float, max_width: float) -> list[str]:
    """
    Greedy wrap by measured width.

    Measured rather than counted: a character count overflows the margin on
    wide text and wastes a third of the line on narrow text, and a resume full
    of ragged or clipped lines looks careless.
    """
    out: list[str] = []

    for raw_line in text.split("\n"):
        if not raw_line.strip():
            out.append("")
            continue

        words = raw_line.split(" ")
        current = ""

        for word in words:
            candidate = word if not current else f"{current} {word}"
            if font.text_length(candidate, fontsize=size) <= max_width:
                current = candidate
                continue

            if current:
                out.append(current)
                current = word
            else:
                # A single word wider than the line (a long URL). Break it by
                # measured width rather than letting it run off the page.
                piece = ""
                for ch in word:
                    if font.text_length(piece + ch, fontsize=size) <= max_width:
                        piece += ch
                    else:
                        out.append(piece)
                        piece = ch
                current = piece

        out.append(current)

    return out


def text_to_pdf_bytes(text: str, *, font_size: float = FONT_SIZE) -> bytes:
    """
    Render plain text to a single-column PDF and return its bytes.

    The text is used exactly as given — no title, no watermark, no footer.
    """
    body = (text or "").replace("\r\n", "\n").replace("\r", "\n")

    regular = fitz.Font(FONT_NAME)
    bold = fitz.Font(BOLD_FONT)
    usable_width = PAGE_WIDTH - (2 * MARGIN_X)

    doc = fitz.open()
    page = doc.new_page(width=PAGE_WIDTH, height=PAGE_HEIGHT)
    y = MARGIN_TOP

    for source_line in body.split("\n"):
        heading = _is_heading(source_line)
        font = bold if heading else regular
        font_file = BOLD_FONT if heading else FONT_NAME

        # A heading gets a little air above it, but never at the top of a page.
        if heading and y > MARGIN_TOP:
            y += LINE_HEIGHT * 0.45

        for wrapped in _wrap(source_line, font, font_size, usable_width):
            if y + LINE_HEIGHT > PAGE_HEIGHT - MARGIN_BOTTOM:
                page = doc.new_page(width=PAGE_WIDTH, height=PAGE_HEIGHT)
                y = MARGIN_TOP

            if wrapped:
                page.insert_text(
                    fitz.Point(MARGIN_X, y),
                    wrapped,
                    fontname=font_file,
                    fontsize=font_size,
                    color=(0, 0, 0),
                )
            y += LINE_HEIGHT

    buffer = io.BytesIO()
    doc.save(buffer, deflate=True, garbage=3)
    doc.close()
    return buffer.getvalue()


def extractable_text(pdf_bytes: bytes) -> str:
    """
    Read the text back out of a generated PDF.

    Used by the tests to prove the output is machine-readable: a PDF that an
    ATS cannot parse is the one failure mode that matters here, and the only
    honest way to check it is to extract and compare.
    """
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        return "\n".join(page.get_text() for page in doc)
    finally:
        doc.close()
