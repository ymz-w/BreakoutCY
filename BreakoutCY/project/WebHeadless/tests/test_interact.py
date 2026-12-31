#!/usr/bin/env python3
"""Interaction test: navigation, click, touch scroll, keyboard, tabs."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
ART = ROOT / "tests" / "test-artifacts"
PORT = os.environ.get("WH_PORT", "8090")

PAGE_HTML = """<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;font-family:sans-serif;background:#101827;color:#fff">
<button id="btn" style="display:block;width:100%;height:110px;font-size:30px">TAP ME</button>
<input id="inp" placeholder="type here" style="display:block;width:100%;height:70px;font-size:24px;margin-top:20px">
<div style="height:4000px;background:linear-gradient(#1b2b4a,#5b2a55,#0b3a3a)"></div>
<script>
let clicks=0, typed='';
document.getElementById('btn').onclick=()=>{document.title='CLICK'+(++clicks)};
document.getElementById('inp').addEventListener('input',e=>{typed=e.target.value;document.title='T'+typed});
addEventListener('scroll',()=>{document.title='Y'+Math.round(scrollY)});
</script></body>"""
TEST_URL = "data:text/html;charset=utf-8," + quote(PAGE_HTML, safe="")


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    console: list[tuple[str, str]] = []
    errors: list[str] = []
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="msedge", headless=True,
            args=["--allow-file-access-from-files", "--disable-gpu"],
        )
        page = browser.new_page(
            viewport={"width": 412, "height": 915},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
        )
        page.on("console", lambda m: console.append((m.type, m.text)))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(INDEX.as_uri(), wait_until="load")
        page.wait_for_timeout(600)
        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
        page.wait_for_function(
            "() => document.getElementById('loading').classList.contains('hidden')"
            " && getComputedStyle(document.getElementById('screen')).visibility === 'visible'",
            timeout=45000,
        )

        # Navigate to the deterministic test page through the address bar.
        page.fill("#addr", TEST_URL)
        page.press("#addr", "Enter")
        page.wait_for_function(
            "() => document.getElementById('addr').value.startsWith('data:text/html')",
            timeout=30000,
        )
        page.wait_for_timeout(700)
        page.screenshot(path=str(ART / "wh-test-page.png"))

        box = page.evaluate(
            """() => {
                const r = document.getElementById('screen').getBoundingClientRect();
                return {x:r.x, y:r.y, w:r.width, h:r.height};
            }"""
        )

        def tap(nx: float, ny: float):
            page.mouse.click(box["x"] + box["w"] * nx, box["y"] + box["h"] * ny)
            page.wait_for_timeout(900)

        def title() -> str:
            return page.evaluate(
                "() => (document.querySelector('#tabstrip .tab.active .t-title')||{}).textContent || ''"
            )

        tap(0.5, 0.06)
        page.wait_for_timeout(2200)
        after_click = title()

        # Focus the remote input, then type through the hidden input.
        tap(0.5, 0.20)
        page.evaluate("document.getElementById('kbd').focus()")
        page.keyboard.type("hello", delay=60)
        page.wait_for_timeout(2300)
        after_type = title()

        # Touch-style drag up => remote page scrolls down.
        cx = box["x"] + box["w"] * 0.5
        cy = box["y"] + box["h"] * 0.65
        page.mouse.move(cx, cy)
        page.mouse.down()
        for i in range(1, 13):
            page.mouse.move(cx, cy - i * 18, steps=1)
            page.wait_for_timeout(18)
        page.mouse.up()
        page.wait_for_timeout(2600)
        after_scroll = title()
        page.screenshot(path=str(ART / "wh-scrolled.png"))

        # New tab + tabs sheet.
        page.click("#newTabBtn")
        page.wait_for_function(
            "() => document.querySelectorAll('#tabstrip .tab').length >= 2",
            timeout=25000,
        )
        page.wait_for_timeout(600)
        tab_count = page.evaluate("document.querySelectorAll('#tabstrip .tab').length")
        page.click("[data-act=tabs]")
        page.wait_for_timeout(400)
        page.screenshot(path=str(ART / "wh-tabs2.png"))
        # Activate the first tab again.
        page.evaluate(
            "() => document.querySelectorAll('#tabsList .list-item')[0]?.click()"
        )
        try:
            page.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title')||{}).textContent?.startsWith('Y')",
                timeout=25000,
            )
        except Exception:
            pass
        active_title = title()
        page.evaluate("document.getElementById('backdrop').click()")
        page.wait_for_timeout(300)

        # Menu sheet screenshot
        page.click("#menuBtn")
        page.wait_for_timeout(400)
        page.screenshot(path=str(ART / "wh-menu.png"))
        page.mouse.click(8, 80)

        browser.close()

    print("click title:", after_click)
    print("type title:", after_type)
    print("scroll title:", after_scroll)
    print("tab count:", tab_count, "active after switch:", active_title)
    print("page errors:", errors)
    print("console:")
    for k, t in console:
        print(f"  [{k}] {t}")

    ok = (
        after_click.startswith("CLICK")
        and after_type.upper().startswith("T")
        and "HELLO" in after_type.upper()
        and after_scroll.startswith("Y")
        and after_scroll[1:].isdigit() and int(after_scroll[1:]) > 50
        and tab_count >= 2
        and active_title.startswith("Y")
        and not errors
    )
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
