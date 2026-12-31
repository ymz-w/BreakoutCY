#!/usr/bin/env python3
"""Headless UI test for the WebHeadless phone client."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
ART = ROOT / "tests" / "test-artifacts"
ART.mkdir(exist_ok=True)
PORT = os.environ.get("WH_PORT", "8090")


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
        page.wait_for_timeout(900)
        page.screenshot(path=str(ART / "wh-connect.png"))

        info0 = page.evaluate(
            """() => ({
                title: document.title,
                connectVisible: !document.getElementById('connect').classList.contains('hidden'),
                canvasVisible: getComputedStyle(document.getElementById('screen')).visibility,
                tabs: document.querySelectorAll('#tabstrip .tab').length
            })"""
        )

        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
        page.wait_for_function(
            "() => document.getElementById('loading').classList.contains('hidden')"
            " && getComputedStyle(document.getElementById('screen')).visibility === 'visible'"
            " && document.getElementById('addr').value.length > 0",
            timeout=45000,
        )
        page.wait_for_timeout(800)

        info1 = page.evaluate(
            """() => {
                const c = document.getElementById('screen');
                let sample = null;
                try {
                    const ctx = c.getContext('2d');
                    const d = ctx.getImageData(0, 0, Math.max(1,c.width>>2), Math.max(1,c.height>>2)).data;
                    let sum=0,n=0;
                    for (let i=0;i<d.length;i+=4*17) { sum += d[i]+d[i+1]+d[i+2]; n++; }
                    sample = {w:c.width,h:c.height,mean:Math.round(sum/(n*3))};
                } catch(e) { sample = String(e); }
                return {
                    connectHidden: document.getElementById('connect').classList.contains('hidden'),
                    loading: document.getElementById('loading').className,
                    address: document.getElementById('addr').value,
                    tabs: [...document.querySelectorAll('#tabstrip .tab .t-title')].map(e=>e.textContent),
                    tabCount: document.getElementById('tabCount').textContent,
                    canvas: sample,
                    badge: document.getElementById('connBadge').textContent
                };
            }"""
        )
        page.screenshot(path=str(ART / "wh-connected.png"))

        # Open tabs sheet, then close it.
        page.click("[data-act=tabs]")
        page.wait_for_timeout(400)
        tabs_sheet = page.evaluate(
            "document.getElementById('tabsSheet').classList.contains('open')"
        )
        page.screenshot(path=str(ART / "wh-tabs.png"))
        page.mouse.click(8, 80)
        page.wait_for_timeout(300)

        # Favorite the current page.
        page.click("#starBtn")
        page.wait_for_timeout(300)
        fav = page.evaluate(
            "JSON.parse(localStorage.getItem('wh.favs.v1')||'[]')"
        )

        browser.close()

    print("initial:", json.dumps(info0, ensure_ascii=False))
    print("connected:", json.dumps(info1, ensure_ascii=False))
    print("tabs sheet:", tabs_sheet)
    print("favorites:", json.dumps(fav, ensure_ascii=False)[:300])
    print("page errors:", errors)
    print("console:")
    for k, t in console:
        print(f"  [{k}] {t}")
    ok = (
        info0["connectVisible"]
        and info1["connectHidden"]
        and info1["canvas"] and isinstance(info1["canvas"], dict)
        and info1["canvas"]["w"] > 100
        and len(info1["tabs"]) >= 1
        and tabs_sheet
        and len(fav) == 1
        and not errors
    )
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
