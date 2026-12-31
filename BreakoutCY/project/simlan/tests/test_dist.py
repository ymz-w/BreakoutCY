#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Does the SHIPPING artifact (a/dist/index.html) still connect to the B end?

The tablet only ever runs dist/index.html, while the other tests run the loose
a/index.html. A regression that only shows up in the built single file (a
missing script, a broken inline order) would therefore pass every other test
and still fail on the device - which is exactly the "new version cannot
connect but the old one could" report.

This loads dist/index.html over file:// and drives the real connect path.
"""
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
DIST = BASE / "ab" / "client-A" / "dist" / "index.html"
SRC = BASE / "ab" / "client-A" / "index.html"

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


def probe(page, label):
    """Drive the same connect path the tablet uses."""
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)))

    page.goto(DIST.as_uri() if label == "dist" else SRC.as_uri())
    page.wait_for_timeout(1500)

    check(f"[{label}] page loaded", page.locator("#lan-gate, #app, body").count() > 0)

    # Scripts that must exist for the LAN path to work at all.
    have = page.evaluate("""() => ({
        wsTransport: !!(window.APP && window.APP.wsTransport),
        phira: !!(window.APP && window.APP.phira),
        lan: !!(window.APP && window.APP.lan),
        mode: window.APP && window.APP.config ? window.APP.config.mode : null,
    })""")
    check(f"[{label}] wsTransport present", have["wsTransport"], have)
    check(f"[{label}] phira present", have["phira"], have)
    check(f"[{label}] mode is lan", have["mode"] == "lan", have)

    # Connect through the app's own API, exactly as the gate button does.
    conn = page.evaluate("""async () => {
        try {
            const info = await window.APP.phira.connect('192.168.40.90', 8765);
            return {ok: true, name: info && info.name, transport: 'ok'};
        } catch (e) {
            return {ok: false, error: String((e && e.message) || e)};
        }
    }""")
    check(f"[{label}] phira.connect() succeeds", conn.get("ok"), conn)

    # And through the UI button, which is what the user actually presses.
    page.evaluate("""() => {
        const h = document.getElementById('lan-host');
        const p = document.getElementById('lan-port');
        if (h) h.value = '192.168.40.90';
        if (p) p.value = '8765';
        const b = document.getElementById('lan-connect');
        if (b) b.click();
    }""")
    page.wait_for_timeout(4000)
    ui = page.evaluate("""() => ({
        status: (document.getElementById('lan-status') || {}).textContent || '',
        connected: !!(window.APP.phira.state && window.APP.phira.state.connected),
        gateHidden: !!(document.getElementById('lan-gate') || {}).hidden,
    })""")
    check(f"[{label}] UI connect marks state connected", ui["connected"], ui)
    check(f"[{label}] status shows success, not an error",
          "成功" in ui["status"] or ui["gateHidden"],
          ui["status"])

    if errs:
        for e in errs[:4]:
            print(f"       [{label}] err:", _safe(e[:180]))
    check(f"[{label}] no page errors", not errs, f"{len(errs)} error(s)")


with sync_playwright() as pw:
    browser = launch(pw)
    for label in ("dist", "src"):
        ctx = browser.new_context(viewport={"width": 412, "height": 915},
                                  device_scale_factor=2, is_mobile=True, has_touch=True)
        page = ctx.new_page()
        probe(page, label)
        ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
