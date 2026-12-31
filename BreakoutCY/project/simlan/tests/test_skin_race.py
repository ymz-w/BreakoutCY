#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Is the note skin applied reliably, or only sometimes?

The tablet reports the skin appearing "sometimes on, mostly off". That smells
like a race between the simulator creating its AudioContext and the skin
loader, so this loads the page N times and reports how often the skin actually
took effect - plus what the console said each time.

Usage:  python test_skin_race.py [runs]
"""
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()
RUNS = int(sys.argv[1]) if len(sys.argv) > 1 else 6


def _safe(s):
    return str(s).encode("gbk", "replace").decode("gbk", "replace")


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


applied_count = 0
detail_lines = []

with sync_playwright() as pw:
    browser = launch(pw)
    for run in range(1, RUNS + 1):
        ctx = browser.new_context(viewport={"width": 412, "height": 915},
                                  device_scale_factor=2, is_mobile=True,
                                  has_touch=True)
        page = ctx.new_page()
        logs = []
        page.on("console", lambda m: logs.append(m.type + ": " + m.text))
        page.goto(PAGE)

        applied = False
        waited = 0
        # The bundle retries for 30s; sample for up to 20s.
        while waited < 20000:
            page.wait_for_timeout(500)
            waited += 500
            if page.evaluate("() => window.__phiraSkinApplied === true"):
                applied = True
                break

        state = page.evaluate("""() => ({
            hook: !!window.hook,
            noteRender: !!(window.hook && window.hook.noteRender),
            actx: !!(window.hook && window.hook.audio && window.hook.audio.actx),
            song0: !!(window.hook && window.hook.res && window.hook.res.HitSong0),
            song1: !!(window.hook && window.hook.res && window.hook.res.HitSong1),
            song2: !!(window.hook && window.hook.res && window.hook.res.HitSong2),
        })""")
        skin_logs = [m for m in logs if "skin" in m.lower()]
        fails = [m for m in skin_logs if "fail" in m.lower()]

        if applied:
            applied_count += 1
        line = (f"run {run}: applied={applied} after {waited}ms "
                f"hook={state['hook']} noteRender={state['noteRender']} "
                f"actx={state['actx']} sounds={state['song0']},{state['song1']},{state['song2']}")
        print(_safe(line))
        if fails:
            print(_safe("        " + fails[0][:150]))
        detail_lines.append(line)
        for m in skin_logs[:3]:
            if "fail" in m.lower() or "skip" in m.lower():
                print(_safe("        " + m[:150]))

        ctx.close()

    browser.close()

print()
print(f"皮肤生效: {applied_count}/{RUNS}")
if applied_count < RUNS:
    print("=> 不稳定：存在竞态，需要修复")
    sys.exit(1)
print("=> 每次都生效")
sys.exit(0)
