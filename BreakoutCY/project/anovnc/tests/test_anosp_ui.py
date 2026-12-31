#!/usr/bin/env python3
"""Real-browser checks for the AnoVNC floating scroll pad and keyboard.

The page is loaded from its built file:// output in headless Edge.  noVNC
itself is not connected; a fake canvas records wheel events and a fake
UI.rfb records sendKey() calls, so the interactive code is exercised exactly
as it runs on the tablet.

Run:  python AnoVNC/test_anosp_ui.py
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


def wheel(page) -> list[int]:
    return page.evaluate("window.__wheel || []")


def main() -> int:
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(
            viewport={"width": 1280, "height": 800},
            device_scale_factor=1,
        )
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="load")
        page.wait_for_timeout(1800)  # UI.start + the 1s connection poll

        check("page title", "AnoVNC" in page.title(), page.title())
        check("scroll pad exists", page.locator("#anosp").count() == 1)
        check("keyboard toggle exists", page.locator("#anoskToggle").count() == 1)
        check("no old toast element", page.locator("#anospToast").count() == 0)

        # Close the native connect dialog and give the pad a canvas to send
        # WheelEvents to.  Mark the document as connected for styling only.
        page.evaluate(
            """() => {
                const dlg = document.getElementById('noVNC_connect_dlg');
                if (dlg) dlg.classList.remove('noVNC_open');
                document.documentElement.classList.add('noVNC_connected');
                const cont = document.getElementById('noVNC_container');
                const c = document.createElement('canvas');
                c.width = 800; c.height = 600;
                c.style.width = '800px'; c.style.height = '600px';
                cont.appendChild(c);
                window.__wheel = [];
                c.addEventListener('wheel', (e) => window.__wheel.push(e.deltaY));
            }"""
        )
        page.wait_for_timeout(1200)

        check("scroll pad visible", page.locator("#anosp").is_visible())
        check("pad not marked hidden",
              "anosp--hidden" not in (page.locator("#anosp").get_attribute("class") or ""))

        # --- one tap on the up arrow = exactly one wheel click -------------
        page.locator("#anospUp").click()
        page.wait_for_timeout(80)
        w = wheel(page)
        check("up tap sends one wheel event", len(w) == 1, str(w))
        check("up tap direction", w[:1] == [-50], str(w))
        page.wait_for_timeout(1300)
        check("up tap does not repeat", len(wheel(page)) == 1, str(wheel(page)))

        # --- down arrow ----------------------------------------------------
        page.locator("#anospDown").click()
        page.wait_for_timeout(80)
        w = wheel(page)
        check("down tap sends one more event", len(w) == 2, str(w))
        check("down tap direction", w[1:2] == [50], str(w))
        page.wait_for_timeout(900)
        check("down tap does not repeat", len(wheel(page)) == 2, str(wheel(page)))

        # --- tapping the track sends one step, holding it does not repeat ---
        page.locator("#anospTrack").click(position={"x": 14, "y": 10})
        page.wait_for_timeout(80)
        w = wheel(page)
        check("track tap sends one event", len(w) == 3, str(w))
        check("track tap scrolls up", w[2:3] == [-50], str(w))
        page.wait_for_timeout(900)
        check("track tap does not auto-repeat", len(wheel(page)) == 3, str(wheel(page)))

        # --- thumb drag = steps while dragging, nothing after release ------
        box = page.locator("#anospThumb").bounding_box()
        check("thumb has a box", bool(box), str(box))
        if box:
            x = box["x"] + box["width"] / 2
            y = box["y"] + box["height"] / 2
            page.mouse.move(x, y)
            page.mouse.down()
            page.wait_for_timeout(20)
            page.mouse.move(x, y + 60, steps=6)
            page.wait_for_timeout(20)
            page.mouse.up()
            page.wait_for_timeout(120)
            w = wheel(page)
            check("thumb drag sends events", len(w) >= 4, str(w))
            check("thumb drag scrolls down", all(d == 50 for d in w[3:]), str(w))
            after = len(w)
            page.wait_for_timeout(1000)
            check("thumb has no momentum after release",
                  len(wheel(page)) == after, f"{after} -> {len(wheel(page))}")

        # --- silent collapse / expand --------------------------------------
        page.locator("#anospCollapse").click()
        page.wait_for_timeout(120)
        check("pad collapses",
              "anosp--collapsed" in (page.locator("#anosp").get_attribute("class") or ""))
        page.wait_for_timeout(300)
        check("collapse shows no toast", page.locator("#anospToast").count() == 0)
        check("collapse text absent", "滚动条已收起" not in page.locator("body").inner_text())

        page.locator("#anospRestore").click()
        page.wait_for_timeout(300)
        check("pad expands",
              "anosp--collapsed" not in (page.locator("#anosp").get_attribute("class") or ""))
        check("expand shows no toast", page.locator("#anospToast").count() == 0)
        check("expand text absent", "滚动条已展开" not in page.locator("body").inner_text())
        page.screenshot(path=str(SHOTS / "anosp-scrollpad.png"))

        # ================= keyboard =================
        page.evaluate(
            """() => {
                window.__keys = [];
                UI.rfb = {
                    sendKey: function (ks, code, down) {
                        window.__keys.push([ks, code, down]);
                    }
                };
                document.documentElement.classList.add('noVNC_connected');
            }"""
        )
        page.locator("#anoskToggle").click()
        page.wait_for_timeout(250)
        check("keyboard opens", page.locator("#anosk").is_visible())

        kb = page.locator("#anosk").bounding_box()
        check("keyboard occupies a large area",
              bool(kb) and kb["width"] >= 900 and kb["height"] >= 250,
              str(kb))
        check("keyboard has all 6 rows", page.locator("#anosk .anosk-row").count() == 6)
        check("Fn exists", page.locator('#anosk [data-key="Fn"]').count() == 1)
        check("no F1 key while Fn is off",
              page.locator('#anosk [data-key="F1"]').count() == 0)

        def keys() -> list:
            return page.evaluate("window.__keys")

        def tap(key: str) -> None:
            page.locator(f'#anosk [data-key="{key}"]').click()
            page.wait_for_timeout(60)

        # plain key
        page.evaluate("window.__keys = []")
        tap("KeyA")
        got = keys()
        check("plain key sends down+up",
              got == [[97, "KeyA", True], [97, "KeyA", False]], str(got))

        # sticky shift + key
        page.evaluate("window.__keys = []")
        tap("ShiftLeft")
        got = keys()
        check("shift latch sends one keydown",
              got == [[0xFFE1, "ShiftLeft", True]], str(got))
        tap("KeyA")
        got = keys()
        check("shift+letter sends uppercase and releases shift",
              got == [[0xFFE1, "ShiftLeft", True],
                      [65, "KeyA", True],
                      [65, "KeyA", False],
                      [0xFFE1, "ShiftLeft", False]], str(got))

        # sticky ctrl + key
        page.evaluate("window.__keys = []")
        tap("ControlLeft")
        tap("KeyC")
        got = keys()
        check("ctrl+c sequence",
              got == [[0xFFE3, "ControlLeft", True],
                      [99, "KeyC", True],
                      [99, "KeyC", False],
                      [0xFFE3, "ControlLeft", False]], str(got))

        # Fn swaps 1..0/-/= to F1..F12
        page.evaluate("window.__keys = []")
        tap("Fn")
        check("Fn relabels Digit1 to F1",
              page.locator('#anosk [data-key="Digit1"]').inner_text() == "F1")
        check("Fn relabels Equal to F12",
              page.locator('#anosk [data-key="Equal"]').inner_text() == "F12")
        check("Fn itself sends nothing", keys() == [], str(keys()))
        tap("Digit5")
        got = keys()
        check("Fn+5 sends F5",
              got == [[0xFFC2, "F5", True], [0xFFC2, "F5", False]], str(got))
        check("Fn auto-releases after F5",
              page.locator('#anosk [data-key="Digit1"]').inner_text() == "1")

        # tap Fn twice = on then off, no key events
        page.evaluate("window.__keys = []")
        tap("Fn")
        tap("Fn")
        check("Fn double tap sends nothing", keys() == [], str(keys()))
        check("Fn double tap restores digits",
              page.locator('#anosk [data-key="Digit1"]').inner_text() == "1")

        # closing releases a latched Ctrl (no stuck modifier on the remote)
        page.evaluate("window.__keys = []")
        tap("ControlLeft")
        page.locator('#anosk [data-act="close"]').click()
        page.wait_for_timeout(120)
        got = keys()
        check("close releases latched ctrl",
              got == [[0xFFE3, "ControlLeft", True],
                      [0xFFE3, "ControlLeft", False]], str(got))
        check("keyboard closes", not page.locator("#anosk").is_visible())

        # zoom in / out and screenshot
        page.locator("#anoskToggle").click()
        page.wait_for_timeout(150)
        page.locator('#anosk [data-act="zoom-in"]').click()
        page.locator('#anosk [data-act="zoom-in"]').click()
        page.wait_for_timeout(120)
        scale = page.evaluate(
            "getComputedStyle(document.getElementById('anosk')).getPropertyValue('--anosk-scale')"
        ).strip()
        check("zoom-in changes scale", float(scale) > 1.0, scale)
        page.screenshot(path=str(SHOTS / "anosp-keyboard.png"))

        # A final guard against any old toast text anywhere.
        body = page.locator("body").inner_text()
        check("no state-switch hint text", "点右侧" not in body and "已收起" not in body)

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
