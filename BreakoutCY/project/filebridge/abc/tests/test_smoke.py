#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Minimal smoke test: can we drive the FileBridge page at all?

Prints a marker after every step so a hang can be localised.  Uses system Edge
because the Playwright chromium bundle is not installed on this machine.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()

EDGE = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_edge():
    for p in EDGE:
        if os.path.isfile(p):
            return p
    return None


def main():
    exe = find_edge()
    print("edge:", exe, flush=True)
    if not exe:
        print("no edge found")
        return 2

    with sync_playwright() as pw:
        print("step: launch", flush=True)
        browser = pw.chromium.launch(executable_path=exe, args=["--no-first-run"])
        print("step: launched", flush=True)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        print("step: page", flush=True)
        page.goto(PAGE, wait_until="domcontentloaded")
        print("step: goto done", flush=True)
        page.wait_for_timeout(1000)
        print("title:", page.title(), flush=True)
        print("has WH.UI:", page.evaluate("() => !!(window.WH && window.WH.UI)"), flush=True)
        print("step: closing", flush=True)
        browser.close()
        print("done", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
