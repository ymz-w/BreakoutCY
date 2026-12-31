#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""The delete-confirm dialog must be visible and tappable on a phone viewport.

The tablet reported "删除曲谱异常" (delete did nothing). The dialog used the CSS
`inset: 0` shorthand, which the tablet's WebView does not support, leaving it
unsized so the confirm button was never reachable.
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
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(PAGE)
    page.wait_for_timeout(1600)

    # The stylesheet must not use the unsupported shorthand anywhere.
    insets = page.evaluate("""() => {
        const found = [];
        for (const sheet of document.styleSheets) {
            let rules;
            try { rules = sheet.cssRules; } catch (e) { continue; }
            const walk = (list) => {
                for (const r of list) {
                    if (r.cssRules) { walk(r.cssRules); continue; }
                    if (r.style && r.style.getPropertyValue('inset')) {
                        found.push((r.selectorText || '?') + ' { inset: ' +
                                   r.style.getPropertyValue('inset') + ' }');
                    }
                }
            };
            walk(rules);
        }
        return found;
    }""")
    check("stylesheet uses no `inset` shorthand", not insets, "; ".join(insets[:3]))

    # Now open the confirm dialog the way the delete button does. Only open it
    # ONCE: util.modal() keeps a single shared DOM node, so a second call
    # without the first resolving would stack listeners on the same buttons.
    page.evaluate("""() => {
        window.__confirmResult = 'pending';
        window.APP.util.confirm('删除曲谱', '确定删除吗？', '删除')
            .then(v => { window.__confirmResult = v; });
    }""")
    page.wait_for_timeout(600)

    geom = page.evaluate("""() => {
        const root = document.getElementById('app-modal');
        const card = root.querySelector('.app-modal-card');
        const ok = document.getElementById('app-modal-ok');
        const rr = root.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        const or_ = ok.getBoundingClientRect();
        return {
            hidden: root.hidden,
            root: {w: rr.width, h: rr.height, top: rr.top, left: rr.left},
            card: {w: cr.width, h: cr.height, top: cr.top, left: cr.left},
            ok: {w: or_.width, h: or_.height, top: or_.top, left: or_.left},
            vw: window.innerWidth, vh: window.innerHeight,
        };
    }""")
    check("dialog is shown", geom["hidden"] is False, geom["hidden"])
    check("backdrop covers the viewport",
          geom["root"]["w"] >= geom["vw"] - 2 and geom["root"]["h"] >= geom["vh"] - 2,
          f"{geom['root']} vs {geom['vw']}x{geom['vh']}")
    check("card has a real size", geom["card"]["w"] > 100 and geom["card"]["h"] > 60,
          geom["card"])
    check("card is centred horizontally",
          abs((geom["card"]["left"] + geom["card"]["w"] / 2) - geom["vw"] / 2) < 6,
          f"centre={geom['card']['left'] + geom['card']['w']/2:.0f} vw/2={geom['vw']/2:.0f}")
    check("card is on screen vertically",
          0 < geom["card"]["top"] < geom["vh"] - 40, geom["card"]["top"])
    check("confirm button has a real size",
          geom["ok"]["w"] > 40 and geom["ok"]["h"] > 20, geom["ok"])
    check("confirm button is inside the viewport",
          geom["ok"]["top"] > 0 and geom["ok"]["top"] + geom["ok"]["h"] < geom["vh"] + 1,
          geom["ok"])

    # It must be the topmost element at its own centre - i.e. actually tappable.
    topmost = page.evaluate("""() => {
        const ok = document.getElementById('app-modal-ok');
        const r = ok.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
        return { tag: el ? el.tagName : null, id: el ? el.id : null,
                 isOk: el === ok || (el && ok.contains(el)) };
    }""")
    check("confirm button is tappable (topmost at its centre)", topmost["isOk"], topmost)

    # A real click must resolve the promise with true.
    page.click("#app-modal-ok")
    page.wait_for_timeout(500)
    result = page.evaluate("() => window.__confirmResult")
    check("clicking confirm resolves true", result is True, result)
    hidden_after = page.evaluate("() => document.getElementById('app-modal').hidden")
    check("dialog closes after confirm", hidden_after is True, hidden_after)

    check("no page errors", not errors, "; ".join(errors[:2]))

    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
