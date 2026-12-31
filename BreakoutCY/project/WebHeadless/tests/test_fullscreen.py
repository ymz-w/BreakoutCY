#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify the WebHeadless A-side fullscreen fallback.

Device A often has no working Fullscreen API, so the UI must fall back to the
CSS immersive class (`body.fs-css`).  This drives the real file:// page and
asserts that toggling actually changes the layout either way.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()
SHOTS = BASE / "tests" / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    try:
        return pw.chromium.launch()
    except Exception as last:
        for exe in [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ]:
            if os.path.isfile(exe):
                print("using browser: " + exe)
                return pw.chromium.launch(executable_path=exe, args=["--no-first-run"])
        raise last


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(8000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(900)

        check("page loaded", page.title() != "")
        check("UI instance exposed", page.evaluate(
            "() => !!(window.WH && window.WH.app && window.WH.app.ui)"))

        # The connect gate covers the screen; dismiss it so the stage is shown.
        page.evaluate("""() => {
            const c = document.getElementById('connect');
            if (c) { c.classList.add('hidden'); c.style.display = 'none'; }
            return null;
        }""")
        page.wait_for_timeout(300)
        try:
            page.screenshot(path=str(SHOTS / "fs-normal.png"))
        except Exception:
            pass

        chrome_before = page.evaluate(
            "() => getComputedStyle(document.getElementById('chrome')).display")

        # Toggle fullscreen through the UI's own method.
        page.evaluate("() => { WH.app.ui.toggleFullscreen(); return null; }")
        page.wait_for_timeout(600)

        fs_css = page.evaluate("() => document.body.classList.contains('fs-css')")
        check("immersive class applied", fs_css)
        try:
            page.screenshot(path=str(SHOTS / "fs-immersive.png"))
        except Exception:
            pass

        chrome_after = page.evaluate(
            "() => getComputedStyle(document.getElementById('chrome')).display")
        check("chrome hidden in fullscreen", chrome_after == "none",
              "before=%s after=%s" % (chrome_before, chrome_after))

        fab_visible = page.evaluate("""() => {
            const b = document.getElementById('fsFab');
            if (!b) { return false; }
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        }""")
        check("fullscreen floating button reachable", fab_visible)

        page.click("#fsFab")
        page.wait_for_timeout(250)
        bar_visible = page.evaluate("""() => {
            const b = document.getElementById('fsBar');
            if (!b || b.hidden) { return false; }
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        }""")
        check("floating toolbar opens from the FAB", bar_visible)
        page.click("#fsBar [data-fs=keyboard]")
        page.wait_for_timeout(250)
        check("floating keyboard button focuses the tablet IME input",
              page.evaluate("() => document.activeElement === document.getElementById('kbd')"))

        stage_box = page.evaluate("""() => {
            const s = document.getElementById('stage');
            if (!s) { return null; }
            const r = s.getBoundingClientRect();
            return {w: Math.round(r.width), h: Math.round(r.height)};
        }""")
        check("stage fills viewport", stage_box and stage_box["w"] >= 400 and stage_box["h"] >= 800,
              str(stage_box))

        # Toggle back off through the floating toolbar's exit button.
        page.click("#fsFab")
        page.wait_for_timeout(200)
        page.click("#fsBar [data-fs=exit]")
        page.wait_for_timeout(500)
        check("immersive class cleared",
              not page.evaluate("() => document.body.classList.contains('fs-css')"))
        chrome_restored = page.evaluate(
            "() => getComputedStyle(document.getElementById('chrome')).display")
        check("chrome restored", chrome_restored != "none", chrome_restored)

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
