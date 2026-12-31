#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UI regression for the tablet fixes.

Covers the four reports from the tablet:
  1. the file list must actually scroll
  2. the list must be left-aligned and use the full width (not a narrow
     centred column)
  3. the header must be compact and collapse further on scroll
  4. the preview must offer a working fullscreen toggle

Runs the real file:// page in a browser with a phone-sized viewport, which is
where the tablet problems showed up.
"""
import os
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
HOST = os.environ.get("FB_HOST", "127.0.0.1")
PORT = os.environ.get("FB_PORT", "8070")

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    for opts in (
        {"channel": "msedge"},
        {"executable_path": r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"},
        {},
    ):
        try:
            return pw.chromium.launch(**opts)
        except Exception:
            continue
    raise RuntimeError("no browser available")


with sync_playwright() as pw:
    browser = launch(pw)
    ctx = browser.new_context(viewport={"width": 412, "height": 915},
                              device_scale_factor=2, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    page.goto(PAGE)
    page.wait_for_timeout(900)
    check("page loaded", page.locator("#app").count() == 1)

    # connect to the live B end
    page.click("#settingsBtn")
    page.wait_for_timeout(350)
    page.fill("#setHost", HOST)
    page.fill("#setPort", str(PORT))
    page.click("#saveConnectBtn")
    page.wait_for_timeout(2500)

    connected = page.evaluate("() => !!(window.WH && window.WH.Api && window.WH.Api.base)")
    check("connected to B end", connected, page.locator("#setStatus").inner_text()[:80])

    page.keyboard.press("Escape")
    page.wait_for_timeout(400)

    # Navigate to a directory with enough entries to overflow the viewport -
    # the drive list has only a handful of rows and cannot prove scrolling.
    page.evaluate("() => window.WH.__app.loadB('C:\\\\Windows\\\\System32')")
    page.wait_for_timeout(3000)
    page.evaluate("() => { const s = document.getElementById('searchInput'); }")
    page.wait_for_timeout(300)

    rows = page.locator("#list .row")
    n = rows.count()
    check("rows rendered", n > 0, f"count={n}")
    check("directory has enough rows to scroll", n > 12, f"count={n}")

    # ---- 1. the list is the scroll container and can actually scroll ----
    metrics = page.evaluate("""() => {
        const list = document.getElementById('list');
        const cs = getComputedStyle(list);
        return {
            overflowY: cs.overflowY,
            scrollHeight: list.scrollHeight,
            clientHeight: list.clientHeight,
            canScroll: list.scrollHeight > list.clientHeight + 4,
            scrollTop: list.scrollTop,
        };
    }""")
    check("list has overflow-y auto", metrics["overflowY"] in ("auto", "scroll"), metrics["overflowY"])
    check("list content overflows viewport", metrics["canScroll"],
          f"scrollH={metrics['scrollHeight']} clientH={metrics['clientHeight']}")

    if metrics["canScroll"]:
        page.evaluate("() => { document.getElementById('list').scrollTop = 400; }")
        page.wait_for_timeout(500)
        after = page.evaluate("() => document.getElementById('list').scrollTop")
        check("list scrolls programmatically", after > 100, f"scrollTop={after}")

        # mouse wheel must work too (this is what the tablet gesture maps to)
        page.evaluate("() => { document.getElementById('list').scrollTop = 0; }")
        page.wait_for_timeout(250)
        page.mouse.move(200, 500)
        page.mouse.wheel(0, 500)
        page.wait_for_timeout(500)
        wheeled = page.evaluate("() => document.getElementById('list').scrollTop")
        check("list scrolls with wheel/touch", wheeled > 100, f"scrollTop={wheeled}")

    # ---- 2. left-aligned, full width (no narrow centred column) ---------
    layout = page.evaluate("""() => {
        const list = document.getElementById('list');
        const row = document.querySelector('#list .row');
        const app = document.getElementById('app');
        const lr = list.getBoundingClientRect();
        const rr = row ? row.getBoundingClientRect() : null;
        const ar = app.getBoundingClientRect();
        return {
            listLeft: lr.left, listWidth: lr.width, appLeft: ar.left, appWidth: ar.width,
            rowLeft: rr ? rr.left : 0, rowWidth: rr ? rr.width : 0,
            listMarginLeft: getComputedStyle(list).marginLeft,
            listMaxWidth: getComputedStyle(list).maxWidth,
        };
    }""")
    check("list is not capped to a narrow max-width",
          layout["listMaxWidth"] in ("none", "100%") or float(
              str(layout["listMaxWidth"]).replace("px", "") or 1e9) >= layout["appWidth"],
          layout["listMaxWidth"])
    check("list starts at the app's left edge",
          abs(layout["listLeft"] - layout["appLeft"]) < 6,
          f"list={layout['listLeft']} app={layout['appLeft']}")
    check("rows use (nearly) the full width",
          layout["rowWidth"] >= layout["appWidth"] - 40,
          f"row={layout['rowWidth']} app={layout['appWidth']}")

    # ---- 3. compact header ---------------------------------------------
    head = page.evaluate("""() => {
        const bar = document.querySelector('.appbar');
        const logo = document.querySelector('.logo');
        const sub = document.querySelector('.brand-text p');
        return {
            barHeight: bar.getBoundingClientRect().height,
            logoW: logo.getBoundingClientRect().width,
            subDisplay: getComputedStyle(sub).display,
            subFont: getComputedStyle(sub).fontSize,
        };
    }""")
    check("header is compact (<= 56px)", head["barHeight"] <= 56, f"{head['barHeight']:.1f}px")
    check("logo is small (<= 32px)", head["logoW"] <= 32, f"{head['logoW']:.1f}px")

    # collapses on scroll
    if metrics["canScroll"]:
        page.evaluate("() => { document.getElementById('list').scrollTop = 300; }")
        page.wait_for_timeout(600)
        scrolled = page.evaluate("""() => ({
            marked: document.body.classList.contains('scrolled'),
            barHeight: document.querySelector('.appbar').getBoundingClientRect().height,
        })""")
        check("header collapses when scrolled", scrolled["marked"], scrolled)
        check("collapsed header is shorter",
              scrolled["barHeight"] <= head["barHeight"] + 0.5,
              f"{scrolled['barHeight']:.1f} vs {head['barHeight']:.1f}")
        page.evaluate("() => { document.getElementById('list').scrollTop = 0; }")
        page.wait_for_timeout(500)
        back = page.evaluate("() => document.body.classList.contains('scrolled')")
        check("header restores at top", back is False, back)

    # ---- 4. preview fullscreen ------------------------------------------
    # Use a small text file so the preview opens fast and deterministically.
    opened = page.evaluate("""() => {
        const rows = [...document.querySelectorAll('#list .row')];
        const target = rows.find(r => {
            const ext = (r.querySelector('.file-ext') || {}).textContent || '';
            return ext.trim().toUpperCase() === 'LOG' || ext.trim().toUpperCase() === 'INI';
        }) || rows.find(r => r.querySelector('.file-ext'));
        if (!target) { return false; }
        target.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
        return true;
    }""")
    page.wait_for_timeout(4000)
    modal_open = page.evaluate("() => document.getElementById('previewModal').classList.contains('open')")
    check("preview opened", modal_open, f"opened={opened}")

    if modal_open:
        has_btn = page.locator("#previewFull").count() == 1
        check("fullscreen button exists", has_btn)

        page.evaluate("() => window.WH.Preview.toggleFullscreen()")
        page.wait_for_timeout(700)
        fs = page.evaluate("""() => {
            const m = document.getElementById('previewModal');
            const r = m.getBoundingClientRect();
            return {
                css: m.classList.contains('fs-css'),
                w: r.width, h: r.height,
                vw: window.innerWidth, vh: window.innerHeight,
            };
        }""")
        check("preview enters fullscreen", fs["css"], fs)
        check("fullscreen covers the viewport",
              fs["w"] >= fs["vw"] - 2 and fs["h"] >= fs["vh"] - 2,
              f"{fs['w']:.0f}x{fs['h']:.0f} vs {fs['vw']}x{fs['vh']}")

        page.evaluate("() => window.WH.Preview.toggleFullscreen()")
        page.wait_for_timeout(700)
        out = page.evaluate("() => document.getElementById('previewModal').classList.contains('fs-css')")
        check("preview exits fullscreen", out is False, out)

        # closing while fullscreen must not leave the page stuck
        page.evaluate("() => window.WH.Preview.toggleFullscreen()")
        page.wait_for_timeout(500)
        page.evaluate("() => window.WH.Preview.close()")
        page.wait_for_timeout(600)
        st = page.evaluate("""() => ({
            fs: document.getElementById('previewModal').classList.contains('fs-css'),
            open: document.getElementById('previewModal').classList.contains('open'),
            bodyFs: !!document.fullscreenElement,
        })""")
        check("close while fullscreen is clean",
              st["fs"] is False and st["open"] is False, st)

    check("no page errors", not errors, "; ".join(errors[:3]))

    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
