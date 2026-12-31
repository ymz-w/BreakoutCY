#!/usr/bin/env python3
"""Headless smoke test for the file:// AnoVNC phone client."""
from __future__ import annotations

import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
ART = ROOT / "test-artifacts"
ART.mkdir(exist_ok=True)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    console: list[tuple[str, str]] = []
    errors: list[str] = []
    requests_failed: list[str] = []
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="msedge",
            headless=True,
            args=["--allow-file-access-from-files", "--disable-web-security"],
        )
        page = browser.new_page(
            viewport={"width": 412, "height": 915},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
        )
        page.on("console", lambda m: console.append((m.type, m.text)))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("requestfailed", lambda r: requests_failed.append(r.url))
        page.goto(INDEX.as_uri(), wait_until="load")
        page.wait_for_timeout(1800)

        info = page.evaluate(
            """() => {
                const imgs = [...document.querySelectorAll('img, input[type=image]')];
                const broken = imgs.filter(i => i.complete && i.naturalWidth === 0)
                                    .map(i => i.getAttribute('src'));
                return {
                    title: document.title,
                    rootClass: document.documentElement.className,
                    version: (document.querySelector('.noVNC_version')||{}).textContent,
                    settingsHeading: (document.querySelector('#noVNC_settings .noVNC_heading')||{}).textContent,
                    connectText: (document.querySelector('#noVNC_connect_button')||{}).textContent,
                    scrollpad: !!document.getElementById('anosp'),
                    scrollpadVisible: getComputedStyle(document.getElementById('anosp')).display,
                    imageCount: imgs.length,
                    brokenImages: broken,
                    settingsOpen: document.getElementById('noVNC_settings').classList.contains('noVNC_open'),
                    bodyText: document.body.innerText.slice(0, 300)
                };
            }"""
        )
        page.screenshot(path=str(ART / "phone-firstrun.png"), full_page=False)

        # First-run config button opens noVNC's own settings sheet.
        page.click(".anosp-config-btn")
        page.wait_for_timeout(700)
        settings = page.evaluate(
            """() => ({
                open: document.getElementById('noVNC_settings').classList.contains('noVNC_open'),
                hostVisible: (() => {
                    const h = document.getElementById('noVNC_setting_host');
                    if (!h) return false;
                    const r = h.getBoundingClientRect();
                    return r.width > 40 && r.left >= 0 && r.right <= innerWidth + 1;
                })(),
                rect: (() => {
                    const r = document.getElementById('noVNC_settings').getBoundingClientRect();
                    return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)];
                })(),
                closeButton: !!document.querySelector('.anosp-panel-close'),
                padHidden: document.getElementById('anosp').classList.contains('anosp--hidden')
            })"""
        )
        page.screenshot(path=str(ART / "phone-settings.png"), full_page=False)

        page.click(".anosp-panel-close")
        page.wait_for_timeout(300)

        # Close the connect dialog too so we can inspect the plain desktop.
        page.evaluate(
            """() => {
                const d = document.getElementById('noVNC_connect_dlg');
                if (d) d.classList.remove('noVNC_open');
                const t = document.querySelector('.anosp-firstrun');
                if (t) t.remove();
            }"""
        )
        page.wait_for_timeout(500)
        page.screenshot(path=str(ART / "phone-idle.png"), full_page=False)

        # Instrument the canvas for wheel events and drag the scroll thumb.
        wheel_count = page.evaluate(
            """() => {
                window.__wheelCount = 0;
                const c = document.querySelector('#noVNC_container canvas') ||
                          document.createElement('canvas');
                if (!c.parentNode) {
                    c.id = 'novnc-test-canvas';
                    c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;opacity:.01';
                    document.getElementById('noVNC_container').appendChild(c);
                }
                c.addEventListener('wheel', () => { window.__wheelCount++; });
                const t = document.getElementById('anospThumb').getBoundingClientRect();
                return {x: t.left + t.width/2, y: t.top + t.height/2};
            }"""
        )
        page.mouse.move(wheel_count["x"], wheel_count["y"])
        page.mouse.down()
        for i in range(1, 9):
            page.mouse.move(wheel_count["x"], wheel_count["y"] + i * 12)
            page.wait_for_timeout(20)
        page.mouse.up()
        page.wait_for_timeout(700)
        wheels = page.evaluate("window.__wheelCount")

        # Collapse / expand
        page.click("#anospCollapse")
        page.wait_for_timeout(250)
        collapsed = page.evaluate(
            "getComputedStyle(document.getElementById('anosp')).display + '|' + getComputedStyle(document.getElementById('anospRestore')).display"
        )
        page.click("#anospRestore")
        page.wait_for_timeout(250)
        expanded = page.evaluate(
            "getComputedStyle(document.getElementById('anosp')).display"
        )
        page.screenshot(path=str(ART / "phone-after-scroll.png"), full_page=False)
        browser.close()

    print(json.dumps(info, ensure_ascii=False, indent=2))
    print("settings:", settings)
    print("wheel events:", wheels)
    print("collapsed:", collapsed, "expanded:", expanded)
    print("page errors:", errors)
    print("failed requests:", requests_failed)
    print("console:")
    for kind, text in console:
        print(f"  [{kind}] {text}")

    bad_console = [
        (k, t) for k, t in console
        if k == "error" and "favicon" not in t.lower()
    ]
    ok = (
        not info["brokenImages"]
        and info["scrollpad"]
        and settings["open"]
        and settings["hostVisible"]
        and settings["closeButton"]
        and settings["padHidden"]
        and wheels > 0
        and collapsed.startswith("none|block")
        and expanded == "flex"
        and not errors
        and not bad_console
        and not requests_failed
    )
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
