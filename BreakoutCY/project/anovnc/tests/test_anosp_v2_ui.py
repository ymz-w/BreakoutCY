#!/usr/bin/env python3
"""Headless checks for the second-round AnoVNC UI requirements.

Covers:
  * the native noVNC fullscreen button is removed from the built page;
  * the three custom floating widgets (scroll pad, mouse-mode tab, keyboard)
    only appear while the remote desktop is connected and not view-only;
  * the mouse-mode tab is right-docked, can only move vertically and never
    saves / restores a left coordinate;
  * automatic collision avoidance never persists a nudge and prefers a
    vertical move (does not push the scroll pad to the left on restart).

Run:  python AnoVNC/test_anosp_v2_ui.py
"""
from __future__ import annotations

import json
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


def connect_fake(page, view_only: bool = False) -> None:
    """Simulate the state noVNC exposes after a successful connection."""
    page.evaluate(
        """(viewOnly) => {
            const d = document.getElementById('noVNC_connect_dlg');
            if (d) d.classList.remove('noVNC_open');
            window.__keys = [];
            UI.rfb = {
                viewOnly: viewOnly,
                mouseMode: 'left',
                sendKey: function (ks, code, down) {
                    window.__keys.push([ks, code, down]);
                }
            };
            document.documentElement.classList.add('noVNC_connected');
        }""",
        view_only,
    )
    page.wait_for_timeout(1100)


def set_view_only(page, value: bool) -> None:
    page.evaluate(
        """(v) => {
            if (UI.rfb) { UI.rfb.viewOnly = v; }
            const cb = document.getElementById('noVNC_setting_view_only');
            if (cb) { cb.checked = v; }
        }""",
        value,
    )
    page.wait_for_timeout(1100)


def widget_states(page):
    return page.evaluate(
        """() => {
            const ids = ['anosp', 'anomode', 'anoskToggle', 'anosk', 'anospRestore'];
            const out = {};
            for (const id of ids) {
                const el = document.getElementById(id);
                if (!el) { out[id] = null; continue; }
                const cs = getComputedStyle(el);
                out[id] = {
                    cls: el.className,
                    opacity: cs.opacity,
                    display: cs.display,
                    visibility: cs.visibility,
                    pe: cs.pointerEvents,
                    hiddenClass: el.classList.contains('anosp--hidden') ||
                                 el.classList.contains('anomode--hidden') ||
                                 el.classList.contains('anosk--hidden') ||
                                 el.classList.contains('anosk-toggle--hidden')
                };
            }
            return out;
        }"""
    )


def all_hidden(states) -> bool:
    return all(states[k] is not None and states[k]["hiddenClass"]
               for k in ("anosp", "anomode", "anoskToggle", "anosk"))


def all_shown(states) -> bool:
    # The keyboard *panel* stays closed until its toggle is tapped; only the
    # three floating controls (pad, mouse tab, keyboard toggle) are checked.
    if not all(states[k] is not None and not states[k]["hiddenClass"]
               for k in ("anosp", "anomode", "anoskToggle")):
        return False
    return (float(states["anosp"]["opacity"]) > 0.1
            and float(states["anomode"]["opacity"]) > 0.1
            and states["anosp"]["pe"] != "none"
            and states["anomode"]["pe"] != "none")


def main() -> int:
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
        page.wait_for_timeout(1900)

        # ================= native fullscreen button removed =================
        check("native fullscreen button removed from DOM",
              page.locator("#noVNC_fullscreen_button").count() == 0)
        check("no fullscreen input inside native toolbar",
              page.locator('#noVNC_control_bar input[src*="fullscreen"]').count() == 0)
        check("native toolbar still exists",
              page.locator("#noVNC_control_bar").count() == 1)
        check("controls hidden before connecting", all_hidden(widget_states(page)),
              json.dumps(widget_states(page), ensure_ascii=False))

        # ================= connected + controllable => all shown ============
        connect_fake(page, view_only=False)
        st = widget_states(page)
        check("connected & controllable: scroll pad shown", not st["anosp"]["hiddenClass"]
              and float(st["anosp"]["opacity"]) > 0.1, str(st["anosp"]))
        check("connected & controllable: mouse tab shown", not st["anomode"]["hiddenClass"]
              and float(st["anomode"]["opacity"]) > 0.1, str(st["anomode"]))
        check("connected & controllable: keyboard toggle shown",
              not st["anoskToggle"]["hiddenClass"] and st["anoskToggle"]["pe"] != "none",
              str(st["anoskToggle"]))

        r = rect(page, "#anomode")
        toggle = rect(page, "#anoskToggle")
        check("mouse tab docked to the right edge",
              bool(r) and abs(r["right"] - 430) <= 1 and abs(r["left"] - (430 - r["width"])) <= 1,
              str(r))
        check("mouse tab same size as keyboard toggle",
              bool(r and toggle) and abs(r["width"] - toggle["width"]) <= 1
              and abs(r["height"] - toggle["height"]) <= 1,
              f"mode={r} toggle={toggle}")

        # ================= horizontal / vertical drag behaviour ============
        before = rect(page, "#anomode")
        cx = before["left"] + before["width"] / 2
        cy = before["top"] + before["height"] / 2
        page.mouse.move(cx, cy)
        page.mouse.down()
        page.mouse.move(cx - 150, cy, steps=8)
        page.mouse.up()
        page.wait_for_timeout(400)
        after_h = rect(page, "#anomode")
        check("left-drag cannot move the tab off the right edge",
              abs(after_h["left"] - before["left"]) <= 1 and abs(after_h["right"] - 430) <= 1,
              f"{before} -> {after_h}")

        before = after_h
        cy = before["top"] + before["height"] / 2
        page.mouse.move(cx, cy)
        page.mouse.down()
        page.mouse.move(cx - 150, cy - 80, steps=8)
        page.mouse.up()
        page.wait_for_timeout(700)
        after_v = rect(page, "#anomode")
        check("vertical drag moves the tab",
              abs((after_v["top"] - before["top"]) + 80) <= 6,
              f"{before} -> {after_v}")
        check("vertical drag keeps it on the right edge",
              abs(after_v["right"] - 430) <= 1 and abs(after_v["left"] - before["left"]) <= 1,
              str(after_v))
        moved_top = after_v["top"]

        # reload: vertical coordinate and mode persist, still right-docked
        page.reload(wait_until="load")
        page.wait_for_timeout(1900)
        connect_fake(page, view_only=False)
        restored = rect(page, "#anomode")
        check("mouse tab vertical position survives reload",
              abs(restored["top"] - moved_top) <= 4 and abs(restored["right"] - 430) <= 1,
              f"{moved_top} -> {restored}")

        # A legacy saved `left` coordinate must be ignored.
        page.evaluate(
            """() => localStorage.setItem('anomode.state.v2',
                 JSON.stringify({mode: 'right', left: 5, top: 300}))"""
        )
        page.reload(wait_until="load")
        page.wait_for_timeout(1900)
        connect_fake(page, view_only=False)
        legacy = rect(page, "#anomode")
        check("legacy saved left coordinate is ignored",
              abs(legacy["right"] - 430) <= 1 and legacy["left"] > 380,
              str(legacy))
        check("mode survives with legacy state",
              page.locator("#anomodeBtn").inner_text().strip() == "右")

        # ================= view-only hides all three =======================
        page.evaluate("() => localStorage.setItem('anomode.state.v2', JSON.stringify({mode:'left', top:400}))")
        page.reload(wait_until="load")
        page.wait_for_timeout(1900)
        connect_fake(page, view_only=False)

        # open the keyboard and latch Ctrl to verify view-only also closes it
        page.click("#anoskToggle")
        page.wait_for_timeout(400)
        check("keyboard opens while controllable", page.locator("#anosk").is_visible())
        page.locator('#anosk [data-key="ControlLeft"]').click()
        page.wait_for_timeout(120)
        keys_before = page.evaluate("window.__keys")
        check("ctrl latch sent", any(k[1] == "ControlLeft" and k[2] is True
                                      for k in keys_before), str(keys_before))

        set_view_only(page, True)
        st = widget_states(page)
        check("view-only: scroll pad hidden", st["anosp"]["hiddenClass"]
              and st["anosp"]["pe"] == "none", str(st["anosp"]))
        check("view-only: mouse tab hidden", st["anomode"]["hiddenClass"]
              and st["anomode"]["pe"] == "none", str(st["anomode"]))
        check("view-only: keyboard toggle hidden", st["anoskToggle"]["hiddenClass"],
              str(st["anoskToggle"]))
        check("view-only: keyboard panel hidden", st["anosk"]["hiddenClass"]
              or st["anosk"]["display"] == "none", str(st["anosk"]))
        check("view-only: keyboard state closed",
              page.evaluate("AnoKeyboard.isOpen()") is False)
        keys_after = page.evaluate("window.__keys")
        check("view-only transition releases latched Ctrl",
              any(k[1] == "ControlLeft" and k[2] is False for k in keys_after),
              str(keys_after))
        page.screenshot(path=str(SHOTS / "v2-view-only.png"))

        # click should not reach the hidden controls (pointer-events none)
        vis = page.evaluate(
            """() => {
                const r = document.getElementById('anomode').getBoundingClientRect();
                const el = document.elementFromPoint(r.left + r.width / 2,
                                                     r.top + r.height / 2);
                return el ? (el.id || el.tagName) : null;
            }"""
        )
        check("hidden mouse tab does not intercept touches", vis != "anomode", str(vis))

        # ================= back to controllable => shown again =============
        set_view_only(page, False)
        st = widget_states(page)
        check("leaving view-only shows the custom controls again", all_shown(st),
              json.dumps({k: v for k, v in st.items() if k in
                          ("anosp", "anomode", "anoskToggle")}, ensure_ascii=False))

        # ================= disconnected hides them =========================
        page.evaluate("() => document.documentElement.classList.remove('noVNC_connected')")
        page.wait_for_timeout(1100)
        check("disconnected: all custom controls hidden", all_hidden(widget_states(page)),
              json.dumps(widget_states(page), ensure_ascii=False))
        page.evaluate("() => document.documentElement.classList.add('noVNC_connected')")
        page.wait_for_timeout(1100)
        check("reconnected: custom controls shown again",
              all_shown(widget_states(page)))

        # ================= position persistence regression =================
        # Saved pad position overlaps the keyboard toggle at the bottom-right.
        # After restart the pad must step aside VERTICALLY (still right-aligned)
        # and the saved localStorage value must not be overwritten by the nudge.
        page.evaluate(
            """() => {
                localStorage.setItem('anosp.state.v1', JSON.stringify({
                    left: 376, top: 700, collapsed: false, restoreTop: null
                }));
                localStorage.removeItem('anotoggle.top.v1');
                localStorage.setItem('anomode.state.v2', JSON.stringify({mode: 'left', top: 300}));
            }"""
        )
        page.reload(wait_until="load")
        page.wait_for_timeout(1900)
        connect_fake(page, view_only=False)
        page.wait_for_timeout(800)
        pad = rect(page, "#anosp")
        mode = rect(page, "#anomode")
        toggle = rect(page, "#anoskToggle")
        check("restart: scroll pad stays right-aligned (not pushed left)",
              bool(pad) and abs(pad["left"] - 376) <= 1,
              f"pad={pad}")
        check("restart: scroll pad steps aside vertically",
              bool(pad) and pad["top"] < 700 - 20,
              f"pad={pad}")
        check("restart: scroll pad does not cover toggle",
              not intersects(pad, toggle), f"pad={pad} toggle={toggle}")
        check("restart: mouse tab kept right-docked and avoids the pad",
              bool(mode) and abs(mode["right"] - 430) <= 1 and not intersects(mode, pad),
              f"mode={mode} pad={pad}")
        check("restart: mouse tab does not cover toggle",
              not intersects(mode, toggle), f"mode={mode} toggle={toggle}")
        saved_pad = json.loads(page.evaluate("localStorage.getItem('anosp.state.v1')"))
        saved_mode = json.loads(page.evaluate("localStorage.getItem('anomode.state.v2')"))
        check("automatic nudge did not rewrite saved pad state",
              saved_pad.get("left") == 376 and saved_pad.get("top") == 700,
              str(saved_pad))
        check("automatic nudge did not rewrite saved mouse-tab state",
              saved_mode.get("top") == 300 and "left" not in saved_mode,
              str(saved_mode))
        page.screenshot(path=str(SHOTS / "v2-restart-layout.png"))

        if errors:
            print("page errors:")
            for e in errors:
                print("  ", e)
            check("no page errors", False, "; ".join(errors))
        else:
            check("no page errors", True)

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
