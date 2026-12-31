#!/usr/bin/env python3
"""Real-browser checks for the AnoVNC mouse-mode bar and the new touch rules.

Covers:
  * the floating mouse-mode bar: position, cycling, persistence, drag;
  * "never overlap" between the custom floating widgets;
  * single-finger tap coordinates (a nearby second tap is a new click);
  * press-and-hold, drag, right mode and move-only mode, using a real RFB
    object with its network send replaced by a recorder;
  * the mode bar drives rfb.mouseMode.

Run:  python AnoVNC/test_mouse_ui.py
"""
from __future__ import annotations

import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PAGE = (ROOT / "ab" / "client-A" / "index.html").resolve().as_uri()
SHOTS = ROOT / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

checks = 0
fails: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    global checks
    checks += 1
    if not cond:
        fails.append(f"{name}" + (f" :: {detail}" if detail else ""))
        print(f"FAIL {name}" + (f" :: {detail}" if detail else ""))
    else:
        print(f"ok   {name}")


def close_native_dialog(page) -> None:
    page.evaluate(
        """() => {
            const d = document.getElementById('noVNC_connect_dlg');
            if (d) d.classList.remove('noVNC_open');
            document.documentElement.classList.add('noVNC_connected');
        }"""
    )
    page.wait_for_timeout(500)


def rect(page, selector: str):
    return page.evaluate(
        """(sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {left: r.left, top: r.top, right: r.right, bottom: r.bottom,
                    width: r.width, height: r.height};
        }""",
        selector,
    )


def intersects(a, b) -> bool:
    if not a or not b:
        return False
    return (a["left"] < b["right"] and a["right"] > b["left"]
            and a["top"] < b["bottom"] and a["bottom"] > b["top"])


def label(page) -> str:
    glyph = page.locator("#anomodeBtn").inner_text().strip()
    return {"左": "左键", "右": "右键", "移": "移动"}.get(glyph, glyph)


def install_gesture_harness(page) -> None:
    page.evaluate(
        """() => {
            const host = document.createElement('div');
            host.id = 'anogesture';
            host.style.cssText =
                'position:fixed;left:0;top:0;width:600px;height:400px;' +
                'z-index:99999;background:#122;touch-action:none';
            document.body.appendChild(host);
            window.__mouse = [];
            // A websocket that never opens and never errors: it keeps RFB in
            // its "connecting" state so the gesture handlers stay attached.
            const RealWS = window.WebSocket;
            function FakeWS(url) {
                this.url = url;
                this.readyState = 0;
                this.binaryType = 'arraybuffer';
                this.bufferedAmount = 0;
                this.protocol = '';
                this.onopen = null;
                this.onerror = null;
                this.onclose = null;
                this.onmessage = null;
            }
            FakeWS.prototype.send = function () {};
            FakeWS.prototype.close = function () {};
            FakeWS.prototype.addEventListener = function () {};
            FakeWS.prototype.removeEventListener = function () {};
            window.WebSocket = FakeWS;
            const rfb = new window.AnoRFB(host, 'ws://anovasc.test/');
            window.WebSocket = RealWS;
            rfb._viewOnly = false;
            rfb._rfbConnectionState = 'connected';
            rfb._sendMouse = function (x, y, mask) {
                window.__mouse.push([Math.round(x), Math.round(y), mask]);
            };
            // Keep Display from shrinking our fixed-size canvas back to the
            // (empty) framebuffer size.
            rfb._updateScale = function () {};
            window.__rfb = rfb;
            // RFB creates its own canvas inside the target element.
            const c = rfb._canvas;
            c.width = 600; c.height = 400;
            c.style.setProperty('width', '600px', 'important');
            c.style.setProperty('height', '400px', 'important');
            c.style.margin = '0';
            window.__gestureCanvas = c;
            window.__touch = function (type, x, y, id) {
                const ev = new Event(type, { bubbles: true, cancelable: true });
                Object.defineProperty(ev, 'changedTouches', {
                    value: [{ identifier: id || 1, clientX: x, clientY: y }]
                });
                c.dispatchEvent(ev);
            };
            window.__reset = function () { window.__mouse = []; };
        }"""
    )
    page.wait_for_timeout(400)
    # The deliberately unreachable socket may have switched the state; the
    # recorder only needs "connected" so that RFB._sendMouse would send.
    page.evaluate(
        """() => {
            window.__rfb._rfbConnectionState = 'connected';
            window.__rfb._viewOnly = false;
        }"""
    )


def mouse_events(page) -> list:
    return page.evaluate("window.__mouse || []")


def downs(events) -> list:
    return [e for e in events if e[2] & 0x7]


def presses(events) -> list:
    """Only the 0 -> button transitions; moves with a held button do not count."""
    out = []
    prev = 0
    for e in events:
        cur = e[2] & 0x7
        if cur and not prev:
            out.append(e)
        prev = cur
    return out


def masks(events) -> list:
    return [e[2] for e in events]


def main() -> int:
    global checks
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(
            viewport={"width": 430, "height": 900},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
        )
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        page.goto(PAGE, wait_until="load")
        page.wait_for_timeout(2000)
        close_native_dialog(page)

        # ================= mouse-mode bar UI =================
        check("[bar] exists", page.locator("#anomode").count() == 1)
        check("[bar] visible", page.locator("#anomode").is_visible())
        r = rect(page, "#anomode")
        check("[bar] starts on the right edge",
              bool(r) and r["right"] > 430 - 12, str(r))
        check("[bar] default mode is left", label(page) == "左键", label(page))
        toggle = rect(page, "#anoskToggle")
        check("[bar] same size as the keyboard edge tab",
              bool(r and toggle)
              and abs(r["width"] - toggle["width"]) <= 1
              and abs(r["height"] - toggle["height"]) <= 1,
              f"bar={r} keyboard={toggle}")

        page.click("#anomode")
        page.wait_for_timeout(120)
        check("[bar] click cycles to right", label(page) == "右键", label(page))
        page.click("#anomode")
        page.wait_for_timeout(120)
        check("[bar] click cycles to move", label(page) == "移动", label(page))
        page.click("#anomode")
        page.wait_for_timeout(120)
        check("[bar] click cycles back to left", label(page) == "左键", label(page))

        # leave it on 右键 to test persistence across a reload
        page.click("#anomode")
        page.wait_for_timeout(120)
        page.reload(wait_until="load")
        page.wait_for_timeout(2000)
        close_native_dialog(page)
        check("[bar] mode survives reload", label(page) == "右键", label(page))
        page.wait_for_function(
            "!document.getElementById('anomode').classList.contains('anomode--hidden')"
        )

        # drag vertically, then reload: the vertical position must persist.
        # Horizontal movement is intentionally ignored (right-docked tab).
        before = rect(page, "#anomode")
        if before:
            cx = before["left"] + before["width"] / 2
            cy = before["top"] + before["height"] / 2
            page.mouse.move(cx, cy)
            page.mouse.down()
            page.mouse.move(cx - 120, cy - 80, steps=6)
            page.mouse.up()
            page.wait_for_timeout(150)
        moved = rect(page, "#anomode")
        check("[bar] drags to a new vertical position",
              bool(before and moved) and abs(moved["top"] - before["top"]) > 60,
              f"{before} -> {moved}")
        check("[bar] stays glued to the right edge while dragging",
              bool(moved) and abs(moved["right"] - 430) <= 1,
              str(moved))
        page.wait_for_timeout(250)
        page.reload(wait_until="load")
        page.wait_for_timeout(2000)
        close_native_dialog(page)
        page.wait_for_function(
            "!document.getElementById('anomode').classList.contains('anomode--hidden')"
        )
        restored = rect(page, "#anomode")
        check("[bar] position survives reload",
              bool(restored and moved)
              and abs(restored["right"] - 430) <= 1
              and abs(restored["top"] - moved["top"]) < 4,
              f"{moved} -> {restored}")

        page.screenshot(path=str(SHOTS / "anomode-bar.png"))

        # ================= never overlap =================
        pad = rect(page, "#anosp")
        check("[layout] default bar does not cover the scroll pad",
              not intersects(rect(page, "#anomode"), pad), f"pad={pad}")

        page.evaluate(
            """() => {
                const pad = document.getElementById('anosp');
                const r = pad.getBoundingClientRect();
                AnoMouseMode.setPosition(r.left, r.top);
                AnoFloaters.resolve();
            }"""
        )
        page.wait_for_timeout(200)
        page.evaluate("() => AnoFloaters.resolve()")
        page.wait_for_timeout(200)
        page.wait_for_function(
            "!document.getElementById('anosp').classList.contains('anosp--hidden')"
        )
        page.wait_for_timeout(300)  # let the opacity transition finish
        check("[layout] resolver pushes the bar off the scroll pad",
              not intersects(rect(page, "#anomode"), rect(page, "#anosp")),
              f"bar={rect(page, '#anomode')} pad={rect(page, '#anosp')}")

        # keyboard open: the other custom widgets step aside
        page.click("#anoskToggle")
        page.wait_for_timeout(400)
        check("[layout] bar hides while keyboard is open",
              "anomode--hidden" in (page.locator("#anomode").get_attribute("class") or ""))
        check("[layout] scroll pad hides while keyboard is open",
              "anosp--hidden" in (page.locator("#anosp").get_attribute("class") or ""))
        page.click('#anosk [data-act="close"]')
        page.wait_for_timeout(500)
        check("[layout] bar comes back after keyboard closes",
              "anomode--hidden" not in (page.locator("#anomode").get_attribute("class") or ""))
        check("[layout] scroll pad comes back after keyboard closes",
              "anosp--hidden" not in (page.locator("#anosp").get_attribute("class") or ""))

        # the keyboard edge tab is movable as well (vertical drag)
        tb = rect(page, "#anoskToggle")
        if tb:
            tx = tb["left"] + tb["width"] / 2
            ty = tb["top"] + tb["height"] / 2
            page.mouse.move(tx, ty)
            page.mouse.down()
            page.mouse.move(tx, ty - 110, steps=6)
            page.mouse.up()
            page.wait_for_timeout(500)
        ta = rect(page, "#anoskToggle")
        check("[layout] keyboard tab can be moved",
              bool(tb and ta) and abs(ta["top"] - tb["top"]) > 60,
              f"{tb} -> {ta}")
        # and a plain click still opens the keyboard after a drag
        page.click("#anoskToggle")
        page.wait_for_timeout(350)
        check("[layout] keyboard still opens after moving its tab",
              page.locator("#anosk").is_visible())
        page.click('#anosk [data-act="close"]')
        page.wait_for_timeout(400)

        # the collapsed scroll-pad restore tab is movable as well
        page.click("#anospCollapse")
        page.wait_for_timeout(350)
        rb = rect(page, "#anospRestore")
        check("[layout] restore tab appears when the pad collapses", bool(rb))
        if rb:
            rx = rb["left"] + rb["width"] / 2
            ry = rb["top"] + rb["height"] / 2
            page.mouse.move(rx, ry)
            page.mouse.down()
            page.mouse.move(rx, ry - 90, steps=6)
            page.mouse.up()
            page.wait_for_timeout(500)
        ra = rect(page, "#anospRestore")
        check("[layout] restore tab can be moved",
              bool(rb and ra) and abs(ra["top"] - rb["top"]) > 50,
              f"{rb} -> {ra}")
        page.click("#anospRestore")
        page.wait_for_timeout(400)
        check("[layout] restore tab still expands the pad after a drag",
              "anosp--collapsed" not in (page.locator("#anosp").get_attribute("class") or ""))

        # ================= touch -> mouse =================
        install_gesture_harness(page)

        def touch(type_, x, y, ident=1):
            page.evaluate("([t,x,y,i]) => window.__touch(t,x,y,i)",
                          [type_, x, y, ident])

        def tap(x, y, hold_ms=200):
            touch("touchstart", x, y)
            page.wait_for_timeout(hold_ms)
            touch("touchend", x, y)
            page.wait_for_timeout(120)

        def reset():
            page.evaluate(
                """() => {
                    window.__reset();
                    window.__rfb._gestureLastTapTime = null;
                    window.__rfb._touchLastTap = null;
                    window.__rfb._touchTapCandidate = null;
                }"""
            )

        reset()
        tap(100, 100)
        ev = mouse_events(page)
        d = presses(ev)
        check("[tap] left mode presses once", len(d) == 1 and d[0][2] == 1, str(ev))
        check("[tap] click uses the touch position",
              bool(d) and d[0][0] == 100 and d[0][1] == 100, str(ev))
        check("[tap] releases with mask 0", masks(ev)[-1] == 0, str(ev))

        # A nearby second tap must be a brand new click (old code snapped it
        # back to the first tap's coordinates).
        reset()
        tap(100, 100)
        tap(120, 100)
        d = presses(mouse_events(page))
        check("[tap] nearby second tap is a new click",
              len(d) == 2 and d[0][0] == 100 and d[1][0] == 120,
              str(mouse_events(page)))

        # Two taps a few pixels apart are kept on the same spot so the remote
        # OS can still recognize a double-click.
        reset()
        tap(100, 100)
        tap(104, 100)
        d = presses(mouse_events(page))
        check("[tap] 4px apart keeps the double-click spot",
              len(d) == 2 and d[1][0] == 100, str(mouse_events(page)))

        # A shaky tap (a few pixels of movement) must stay a click at the
        # original spot, not become a tiny drag.
        reset()
        touch("touchstart", 150, 150)
        page.wait_for_timeout(200)
        touch("touchmove", 155, 150)
        page.wait_for_timeout(20)
        touch("touchend", 155, 150)
        page.wait_for_timeout(120)
        ev = mouse_events(page)
        check("[tap] small jitter stays a clean click",
              bool(presses(ev)) and presses(ev)[0][0] == 150
              and ev[-1][0] == 150 and ev[-1][2] == 0, str(ev))

        # drag: button down at the start, moves follow, release at the end
        reset()
        touch("touchstart", 100, 100)
        page.wait_for_timeout(30)
        touch("touchmove", 160, 140)
        page.wait_for_timeout(30)
        touch("touchend", 160, 140)
        page.wait_for_timeout(120)
        ev = mouse_events(page)
        d = presses(ev)
        check("[drag] presses once at the start",
              bool(d) and d[0][0] == 100 and d[0][1] == 100 and d[0][2] == 1, str(ev))
        check("[drag] follows the finger with the button held",
              any(e[0] >= 150 and e[2] == 1 for e in ev), str(ev))
        check("[drag] releases at the end",
              ev[-1][2] == 0 and ev[-1][0] >= 150, str(ev))

        # hold still: press must happen before the finger goes up
        reset()
        touch("touchstart", 200, 200)
        page.wait_for_timeout(260)
        mid = mouse_events(page)
        check("[hold] presses while still touching",
              len(presses(mid)) == 1 and presses(mid)[0][2] == 1, str(mid))
        touch("touchend", 200, 200)
        page.wait_for_timeout(100)
        check("[hold] releases on touchend",
              masks(mouse_events(page))[-1] == 0, str(mouse_events(page)))

        # a long stationary hold must stay a left hold, not turn into the
        # old 1-second long-press right click
        reset()
        touch("touchstart", 250, 250)
        page.wait_for_timeout(1300)
        long_hold = mouse_events(page)
        check("[hold] 1.3s hold is still the left button",
              bool(presses(long_hold)) and all((m & 0x7) in (0, 1)
                                               for m in masks(long_hold)),
              str(long_hold))
        touch("touchend", 250, 250)
        page.wait_for_timeout(100)

        # right mode
        page.evaluate("() => { window.__rfb.mouseMode = 'right'; }")
        reset()
        tap(260, 180)
        d = presses(mouse_events(page))
        check("[mode] right click uses mask 4", bool(d) and d[0][2] == 4,
              str(mouse_events(page)))

        reset()
        touch("touchstart", 400, 200)
        page.wait_for_timeout(30)
        touch("touchmove", 450, 240)
        page.wait_for_timeout(30)
        touch("touchend", 450, 240)
        page.wait_for_timeout(120)
        ev = mouse_events(page)
        check("[mode] right drag holds mask 4 and releases",
              bool(presses(ev)) and presses(ev)[0][2] == 4
              and any(e[2] == 4 and e[0] >= 440 for e in ev)
              and ev[-1][2] == 0, str(ev))

        # move-only mode
        page.evaluate("() => { window.__rfb.mouseMode = 'move'; }")
        reset()
        touch("touchstart", 300, 250)
        page.wait_for_timeout(30)
        touch("touchmove", 350, 280)
        page.wait_for_timeout(30)
        touch("touchend", 350, 280)
        page.wait_for_timeout(120)
        ev = mouse_events(page)
        check("[mode] move-only never presses",
              bool(ev) and all((m & 0x7) == 0 for m in masks(ev)), str(ev))
        check("[mode] move-only still moves the pointer",
              any(e[0] >= 340 for e in ev), str(ev))

        # the bar drives the real rfb object
        # (the gesture harness is an overlay covering the top-left corner;
        #  its pointer-events surface is no longer needed for the last click)
        page.evaluate(
            "() => { const h = document.getElementById('anogesture'); if (h) h.remove(); }"
        )
        page.evaluate("() => { UI.rfb = window.__rfb; window.__rfb.mouseMode = 'left'; }")
        page.wait_for_timeout(900)
        page.click("#anomode")
        page.wait_for_timeout(900)
        got = page.evaluate("() => window.__rfb.mouseMode")
        want = label(page)
        table = {"左键": "left", "右键": "right", "移动": "move"}
        check("[bar] click applies the mode to RFB",
              got == table.get(want), f"label={want} rfb={got}")

        if errors:
            print("page errors:")
            for e in errors:
                print("  ", e)

        context.close()
        browser.close()

    print()
    if fails:
        print(f"{len(fails)}/{checks} checks failed")
        for f in fails:
            print("  -", f)
        return 1
    print(f"{checks}/{checks} checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
