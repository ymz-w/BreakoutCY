#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Does the rebuilt engine bundle interfere with connecting to the B end?

The A-side app scripts are unchanged since the tunnel work, but the engine
bundle (js/vendor/sim-phi.bundle.js) was rebuilt when the skin loader stopped
waiting on the AudioContext. The skin code now runs THREE concurrent
loadAudio() calls, each polling for up to 30s and each calling
hook.audio.decode() - on a tablet that is a lot of main-thread work starting at
page load, exactly when the user taps 连接.

This measures the connect path with the real bundle in place, and reports how
much audio work is pending while it runs.
"""
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()

results = []


def _safe(s):
    return str(s).encode("gbk", "replace").decode("gbk", "replace")


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + _safe(detail)) if detail else ""))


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
    logs, errors = [], []
    page.on("console", lambda m: logs.append(m.type + ": " + m.text))
    page.on("pageerror", lambda e: errors.append(str(e)))

    page.goto(PAGE)
    # Connect IMMEDIATELY, the way a user does on a cold page load - this is
    # when the skin's audio work is at its heaviest.
    page.wait_for_timeout(400)

    t0 = page.evaluate("() => performance.now()")
    page.evaluate("""() => {
        const h = document.getElementById('lan-host');
        const p = document.getElementById('lan-port');
        if (h) h.value = '192.168.40.90';
        if (p) p.value = '8765';
        const b = document.getElementById('lan-connect');
        if (b) b.click();
    }""")

    connected = False
    waited = 0
    while waited < 30000:
        page.wait_for_timeout(500)
        waited += 500
        if page.evaluate("() => !!(window.APP.phira.state && window.APP.phira.state.connected)"):
            connected = True
            break

    check("connects when tapped immediately at page load", connected,
          f"waited {waited}ms")

    status = page.evaluate("() => (document.getElementById('lan-status')||{}).textContent || ''")
    check("status reports success", "成功" in status, status)

    # How much skin audio work is still outstanding?
    audio = page.evaluate("""() => ({
        skinApplied: window.__phiraSkinApplied === true,
        actx: !!(window.hook && window.hook.audio && window.hook.audio.actx),
        s0: !!(window.hook && window.hook.res && window.hook.res.HitSong0),
        s1: !!(window.hook && window.hook.res && window.hook.res.HitSong1),
        s2: !!(window.hook && window.hook.res && window.hook.res.HitSong2),
    })""")
    print("       audio state:", audio)

    skips = [m for m in logs if "sound skipped" in m.lower()]
    readies = [m for m in logs if "sound ready" in m.lower()]
    print(f"       sounds ready={len(readies)} skipped={len(skips)}")
    for m in skips[:3]:
        print("       skip:", _safe(m[:170]))

    check("no page errors", not errors, "; ".join(errors[:2]))

    # A second connect after everything settled must also work.
    page.evaluate("() => window.APP.phira.disconnect()")
    page.wait_for_timeout(600)
    again = page.evaluate("""async () => {
        try {
            await window.APP.phira.connect('192.168.40.90', 8765);
            return true;
        } catch (e) { return String((e && e.message) || e); }
    }""")
    check("reconnects after disconnect", again is True, again)

    for e in errors[:4]:
        print("       err:", _safe(e[:180]))
    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
