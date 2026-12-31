#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Multi-touch recovery test.

Reported on device A: after one two-finger touch, the canvas stopped
responding to ANY later touch.  Root cause: the second pointer was never
added to (and never removed from) the active-pointer map, so `pointers`
stayed non-empty forever and every later `pointerdown` was treated as
"still multi-touch".

This drives the real page and dispatches real PointerEvents at the canvas.
"""
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="msedge", headless=True, args=["--allow-file-access-from-files"]
        )
        page = browser.new_page(viewport={"width": 412, "height": 915})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(INDEX.as_uri(), wait_until="domcontentloaded")
        page.wait_for_timeout(800)
        page.evaluate("""() => {
            const c = document.getElementById('connect');
            if (c) { c.classList.add('hidden'); c.style.display = 'none'; }
            window.__sent = [];
            WH.app.net.send = function (o) { window.__sent.push(o); return true; };
            WH.app.view.setMode('scroll');
        }""")
        page.wait_for_timeout(200)

        def dispatch(kind, pid, nx, ny):
            page.evaluate("""([kind, pid, nx, ny]) => {
                const c = document.getElementById('screen');
                const r = c.getBoundingClientRect();
                const ev = new PointerEvent(kind, {
                    pointerId: pid, pointerType: 'touch', isPrimary: pid === 1,
                    clientX: r.left + r.width * nx, clientY: r.top + r.height * ny,
                    bubbles: true, cancelable: true, buttons: kind === 'pointerup' ? 0 : 1,
                });
                c.dispatchEvent(ev);
            }""", [kind, pid, nx, ny])

        # One two-finger gesture.
        dispatch("pointerdown", 1, 0.5, 0.5)
        dispatch("pointerdown", 2, 0.62, 0.55)
        dispatch("pointermove", 2, 0.65, 0.6)
        dispatch("pointerup", 2, 0.65, 0.6)
        dispatch("pointerup", 1, 0.5, 0.5)
        page.wait_for_timeout(80)

        state = page.evaluate("""() => ({
            pointers: WH.app.view.pointers.size,
            gesture: !!WH.app.view.gesture,
            multi: WH.app.view.multi,
        })""")
        check("all pointers released after a two-finger gesture",
              state["pointers"] == 0 and state["gesture"] is False and state["multi"] is False,
              state)

        # A normal single tap MUST work immediately afterwards.
        page.evaluate("() => { window.__sent = []; }")
        dispatch("pointerdown", 3, 0.4, 0.4)
        dispatch("pointerup", 3, 0.4, 0.4)
        page.wait_for_timeout(120)
        sent = page.evaluate("() => window.__sent.slice()")
        clicks = [m for m in sent if m.get("t") == "mouse" and m.get("a") == "click"]
        check("a single tap after multi-touch still sends a click", len(clicks) == 1, sent)

        # pointercancel must also release everything.
        dispatch("pointerdown", 4, 0.3, 0.3)
        dispatch("pointercancel", 4, 0.3, 0.3)
        page.wait_for_timeout(60)
        check("pointercancel releases the pointer",
              page.evaluate("() => WH.app.view.pointers.size === 0 && !WH.app.view.gesture"))

        # Mouse mode: a second finger must not leave the left button down.
        page.evaluate("() => { window.__sent = []; WH.app.view.setMode('mouse'); }")
        dispatch("pointerdown", 11, 0.5, 0.5)
        dispatch("pointerdown", 12, 0.6, 0.6)
        dispatch("pointerup", 12, 0.6, 0.6)
        dispatch("pointerup", 11, 0.5, 0.5)
        page.wait_for_timeout(80)
        sent = page.evaluate("() => window.__sent.slice()")
        mouse_up = [m for m in sent if m.get("t") == "mouse" and m.get("a") == "up"]
        downs = [m for m in sent if m.get("t") == "mouse" and m.get("a") == "down"]
        check("multi-touch in mouse mode still releases the button",
              len(downs) >= 1 and len(mouse_up) >= 1, sent)
        check("no pointers remain after mouse-mode multi-touch",
              page.evaluate("() => WH.app.view.pointers.size === 0"))

        check("no page errors", not errors, " | ".join(errors[:3]))
        browser.close()

    passed = sum(1 for _, ok, _ in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
