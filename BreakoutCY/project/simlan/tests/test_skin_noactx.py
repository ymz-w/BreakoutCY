#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""The skin must apply even when the AudioContext never becomes available.

This reproduces the tablet's situation: the player's start-up loads
/lib/oggmented-bundle.js and /lib/webp-bundle.js, and when those stall on a
file:// page hook.audio.actx never appears. The skin used to sit waiting for
exactly that, which is why the notes "sometimes" looked right.

Here audio.actx is blocked outright and the note skin still has to appear.
"""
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
    logs, errors = [], []
    page.on("console", lambda m: logs.append(m.type + ": " + m.text))
    page.on("pageerror", lambda e: errors.append(str(e)))

    # Make the AudioContext genuinely unavailable BEFORE any page script runs,
    # which is what a stalled /lib/*.js load looks like to the skin loader.
    page.add_init_script("""
        (() => {
            const kill = (name) => {
                try {
                    Object.defineProperty(window, name, {
                        configurable: true,
                        get() { return undefined; },
                        set() { /* swallow: no AudioContext for this run */ },
                    });
                } catch (e) { /* ignore */ }
            };
            kill('AudioContext');
            kill('webkitAudioContext');
        })();
    """)

    page.goto(PAGE)
    page.wait_for_timeout(2500)

    actx = page.evaluate("() => !!(window.hook && window.hook.audio && window.hook.audio.actx)")
    check("AudioContext is indeed unavailable in this run", actx is False, f"actx={actx}")

    applied = False
    for _ in range(30):
        if page.evaluate("() => window.__phiraSkinApplied === true"):
            applied = True
            break
        page.wait_for_timeout(500)
    check("skin applied WITHOUT an AudioContext", applied)

    # The note images must really be in place, not just the flag.
    imgs = page.evaluate("""() => {
        const h = window.hook;
        if (!h || !h.noteRender) return { noteRender: false };
        const n = h.noteRender;
        const names = ['Tap','TapHL','Drag','DragHL','Flick','FlickHL',
                       'Hold','HoldHead','HoldEnd','HoldHL'];
        const out = {};
        for (const k of names) {
            const v = n[k] || (n.note && n.note[k]);
            out[k] = v ? (v.width || (v.image && v.image.width) || 'present') : null;
        }
        return { noteRender: true, keys: Object.keys(n), out };
    }""")
    check("noteRender reachable", imgs.get("noteRender"), imgs.get("keys"))
    placed = [k for k, v in (imgs.get("out") or {}).items() if v]
    check("note images actually registered", len(placed) >= 4,
          f"{len(placed)} placed: {placed}")

    # Skin audio is optional and must not block the note images. With the
    # AudioContext deliberately removed the engine's own audio bootstrap can
    # still reject, so judge this test only by skin errors/logs - not by the
    # unrelated engine audio bootstrap.
    skin_errors = [e for e in errors if "skin" in e.lower()]
    skin_failures = [m for m in logs if "skin failed" in m.lower()]
    check("no skin-related page errors", not skin_errors and not skin_failures,
          "; ".join((skin_errors + skin_failures)[:2]))

    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
