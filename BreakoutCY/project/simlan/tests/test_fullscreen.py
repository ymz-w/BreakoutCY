#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify the sim-phi-phira-lan fullscreen layout fix.

The engine fullscreens by writing position:fixed onto #stage. Device A showed
the stage cut off because the old CSS sized it with 100vh, which is taller than
the visible area once Android's URL bar is accounted for.  This checks that the
stage ends up covering the whole viewport and that the app shell gets out of
the way.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()
SHOTS = BASE / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

results = []


def shot(page, name):
    """Screenshots are illustrative; a stuck font load must not fail the run."""
    try:
        page.screenshot(path=str(SHOTS / name), timeout=6000, animations="disabled")
    except Exception as exc:
        print("note: screenshot %s skipped (%s)" % (name, type(exc).__name__))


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
        page.wait_for_timeout(1200)

        check("page loaded", "sim-phi" in page.title())
        check("stage exists", page.evaluate("() => !!document.getElementById('stage')"))

        # The LAN gate covers the Phira tab, not the player, so the stage is
        # visible immediately. Hide the LAN overlays for a clean screenshot.
        page.evaluate("""() => {
            document.querySelectorAll('.lan-gate').forEach(n => { n.style.display = 'none'; });
            return null;
        }""")
        page.wait_for_timeout(300)
        shot(page, "lan-fs-normal.png")

        # Simulate exactly what the engine does when the user taps fullscreen.
        page.evaluate("""() => {
            const s = document.getElementById('stage');
            s.style.position = 'fixed';
            s.style.top = '0'; s.style.left = '0';
            s.style.width = '100%'; s.style.height = '100%';
            return null;
        }""")
        page.wait_for_timeout(1400)  # watchFullscreen polls at 700ms

        check("body marked fullscreen",
              page.evaluate("() => document.body.classList.contains('stage-fullscreen')"))
        shot(page, "lan-fs-immersive.png")

        box = page.evaluate("""() => {
            const r = document.getElementById('stage').getBoundingClientRect();
            return {x: Math.round(r.x), y: Math.round(r.y),
                    w: Math.round(r.width), h: Math.round(r.height)};
        }""")
        check("stage covers viewport",
              box["w"] >= 412 and box["h"] >= 900 and box["x"] == 0 and box["y"] == 0,
              str(box))

        hidden = page.evaluate("""() => {
            const sel = ['.topbar', '.side', '.stage-foot', '.statusbar', '.footer'];
            const out = {};
            sel.forEach(s => {
                const n = document.querySelector(s);
                out[s] = n ? getComputedStyle(n).display : 'absent';
            });
            return out;
        }""")
        check("app shell hidden", all(v == "none" or v == "absent" for v in hidden.values()),
              str(hidden))

        # Ancestors must not trap the fixed stage.
        trapped = page.evaluate("""() => {
            const sel = ['.app', '.content', '.page.active', '.playgrid', '.stagecol', '.stagecard', '.stage-wrap'];
            const bad = [];
            sel.forEach(s => {
                const n = document.querySelector(s);
                if (n && getComputedStyle(n).position === 'relative') { bad.push(s); }
            });
            return bad;
        }""")
        check("no ancestor traps fixed stage", not trapped, str(trapped))

        # Exit fullscreen again.
        page.evaluate("""() => {
            const s = document.getElementById('stage');
            s.style.position = ''; s.style.top = ''; s.style.left = '';
            s.style.width = ''; s.style.height = '';
            return null;
        }""")
        page.wait_for_timeout(1400)
        check("body marker cleared",
              not page.evaluate("() => document.body.classList.contains('stage-fullscreen')"))

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
