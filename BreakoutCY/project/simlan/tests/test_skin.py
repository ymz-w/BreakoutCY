#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Does the embedded note skin actually get applied on the A-side page?

The bundle ships a full Phigros skin as data: URIs and calls
hook.noteRender.update(...) for every note type. When this silently fails the
simulator still *plays*, so it is easy to miss - which is exactly the report
from the tablet ("皮肤未加载").

This drives the real file:// page and reports each stage, so a failure points
at the specific step instead of "skin broken".
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()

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
    errors, logs = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: logs.append(m.type + ": " + m.text))

    page.goto(PAGE)
    page.wait_for_timeout(1500)

    # The bundle defines EMBEDDED_SKIN in module scope, so probe what is
    # observable from the page instead.
    has_script = page.evaluate(
        "() => Array.from(document.scripts).some(s => (s.src||'').includes('sim-phi.bundle'))"
    )
    check("bundle script present", has_script)

    # Wait for the hook + skin application (the bundle retries for up to 30s).
    applied = False
    for _ in range(40):
        applied = page.evaluate("() => window.__phiraSkinApplied === true")
        if applied:
            break
        page.wait_for_timeout(500)
    check("skin applied (window.__phiraSkinApplied)", applied)

    # What did the console say?
    skin_msgs = [m for m in logs if "skin" in m.lower() or "phiraSkin" in m]
    failed = [m for m in skin_msgs if "failed" in m.lower()]
    check("no skin failure logged", not failed, "; ".join(failed[:2]))
    skipped = [m for m in skin_msgs if "skipped" in m.lower()]
    if skipped:
        print("       note:", "; ".join(skipped[:3]))

    # Is the hook present at all, and does noteRender hold real bitmaps?
    hookinfo = page.evaluate("""() => {
        const h = window.hook;
        if (!h) return { hook: false };
        return {
            hook: true,
            hasNoteRender: !!h.noteRender,
            hasAudio: !!h.audio,
            hasActx: !!(h.audio && h.audio.actx),
            keys: h.noteRender ? Object.keys(h.noteRender).slice(0, 12) : [],
            res: h.res ? {
                HitSong0: !!h.res.HitSong0,
                HitSong1: !!h.res.HitSong1,
                HitSong2: !!h.res.HitSong2,
            } : null,
        };
    }""")
    check("hook object exists", hookinfo.get("hook"), hookinfo)
    check("hook.noteRender exists", hookinfo.get("hasNoteRender"), hookinfo)
    check("hook.audio.actx exists", hookinfo.get("hasActx"), hookinfo)

    check("no page errors", not errors, "; ".join(errors[:3]))

    if errors:
        for e in errors[:5]:
            print("       err:", e[:160])
    for m in skin_msgs[:6]:
        print("       log:", m[:180])

    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
