#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Create small but REAL .docx / .pptx / .xlsx fixtures for preview testing.

These are genuine OOXML packages (zip + the parts the renderers read), not
stand-ins, so preview.js exercises its real code paths against them.
"""
import os
import zipfile

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test-office")

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
S_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"

CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    "</Types>"
)

RELS = (
    '<?xml version="1.0" encoding="UTF-8"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'
)


def make_docx(path):
    doc = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<w:document xmlns:w="%s"><w:body>'
        "<w:p><w:r><w:t>Hello DOCX 你好</w:t></w:r></w:p>"
        "<w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p>"
        "</w:body></w:document>"
    ) % W_NS
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", RELS)
        z.writestr("word/document.xml", doc)


def make_pptx(path):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", RELS)
        for n, text in ((1, "Slide One Title 第一页"), (2, "Slide Two Title 第二页")):
            z.writestr(
                "ppt/slides/slide%d.xml" % n,
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                'xmlns:a="%s"><a:t>%s</a:t></p:sld>' % (A_NS, text),
            )


def make_xlsx(path):
    sheet = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<worksheet xmlns="%s"><sheetData>'
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c>'
        '<c r="B1" t="inlineStr"><is><t>Value</t></is></c></row>'
        '<row r="2"><c r="A2" t="inlineStr"><is><t>alpha</t></is></c>'
        '<c r="B2"><v>42</v></c></row>'
        "</sheetData></worksheet>"
    ) % S_NS
    wb = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<workbook xmlns="%s" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'
    ) % S_NS
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", RELS)
        z.writestr("xl/workbook.xml", wb)
        z.writestr("xl/worksheets/sheet1.xml", sheet)


def main():
    os.makedirs(BASE, exist_ok=True)
    for name, fn in (("sample.docx", make_docx),
                     ("sample.pptx", make_pptx),
                     ("sample.xlsx", make_xlsx)):
        p = os.path.join(BASE, name)
        fn(p)
        print("%-14s %d bytes" % (name, os.path.getsize(p)))


if __name__ == "__main__":
    main()
