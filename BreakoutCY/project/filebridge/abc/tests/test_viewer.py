#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Images/video must open in the workbench media pane (not the fixed overlay).

The tablet showed nothing for images and video, while text was fine - text
already opened in the in-flow editor pane. So the media viewer now lives in the
same column, and must:
  * become visible with real dimensions
  * hold a decoded <img>/<video> element
  * support fullscreen, entered and exited cleanly
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
HOST = os.environ.get("FB_HOST", "127.0.0.1")
PORT = os.environ.get("FB_PORT", "8070")
MEDIA_DIR = os.environ.get("FB_MEDIA_DIR", r"C:\Users\iflytek\Downloads")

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
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    # A file:// page keeps its stylesheet in the HTTP cache across contexts, so
    # an edited CSS file can silently serve the previous version. Bypass it.
    page.route("**/*.css", lambda route: route.continue_(
        headers={**route.request.headers, "cache-control": "no-cache"}))
    page.goto(PAGE)
    page.reload()
    page.wait_for_timeout(900)
    page.click("#settingsBtn")
    page.wait_for_timeout(350)
    page.fill("#setHost", HOST)
    page.fill("#setPort", str(PORT))
    page.click("#saveConnectBtn")
    page.wait_for_timeout(2500)
    page.keyboard.press("Escape")
    page.wait_for_timeout(400)

    check("connected", page.evaluate("() => !!(window.WH && window.WH.Api && window.WH.Api.base)"))

    # Find a real image and a real video on the B end.
    listing = page.evaluate("""async (dir) => {
        try {
            const d = await window.WH.Api.list(dir);
            return (d.entries||[]).map(e => ({name:e.name, type:e.type, mime:e.mime}));
        } catch (e) { return []; }
    }""", MEDIA_DIR)
    imgs = [e for e in listing if e["type"] == "file" and
            str(e["name"]).lower().rsplit(".", 1)[-1] in ("png", "jpg", "jpeg", "webp", "gif", "bmp")]
    vids = [e for e in listing if e["type"] == "file" and
            str(e["name"]).lower().rsplit(".", 1)[-1] in ("mp4", "webm", "mov", "mkv", "m4v")]
    print(f"       {len(imgs)} image(s), {len(vids)} video(s) in {MEDIA_DIR}")

    def open_and_check(kind, name):
        page.evaluate("""async (arg) => {
            const blob = await window.WH.Api.download(arg.path);
            window.WH.UI.openInViewer({name: arg.name, mime: arg.mime, blob: blob});
        }""", {"path": os.path.join(MEDIA_DIR, name), "name": name,
                "mime": ([e for e in listing if e["name"] == name] or [{}])[0].get("mime", "")})
        page.wait_for_timeout(2500)

        st = page.evaluate("""() => {
            const pane = document.getElementById('editorMedia');
            const body = document.getElementById('mediaBody');
            const r = pane.getBoundingClientRect();
            const img = body.querySelector('img');
            const vid = body.querySelector('video');
            return {
                hidden: pane.hidden,
                w: r.width, h: r.height,
                hasImg: !!img, hasVideo: !!vid,
                imgW: img ? img.naturalWidth || img.width : 0,
                videoW: vid ? vid.videoWidth || vid.width : 0,
                text: (body.textContent||'').trim().slice(0, 80),
                meta: (document.getElementById('mediaMeta').textContent||'').trim(),
            };
        }""")
        check(f"{kind}: viewer pane visible", st["hidden"] is False, st["hidden"])
        check(f"{kind}: pane has real dimensions", st["w"] > 100 and st["h"] > 100,
              f"{st['w']:.0f}x{st['h']:.0f}")
        if kind == "image":
            check("image element present", st["hasImg"], st)
            check("image has decoded pixels", st["imgW"] > 0, f"naturalWidth={st['imgW']}")
        else:
            check("video element present", st["hasVideo"], st)
            check("video has a real size", st["videoW"] > 0, f"videoWidth={st['videoW']}")
        check(f"{kind}: no error text shown", "无法" not in st["text"], st["text"])

        # The viewer must be usable, which means neither it nor the list has
        # been squeezed into an unreadable column.
        layout = page.evaluate("""() => {
            const pane = document.getElementById('editorMedia');
            const expl = document.getElementById('explorer');
            const name = document.querySelector('#list .row-name');
            const pr = pane.getBoundingClientRect();
            const er = expl.getBoundingClientRect();
            const nr = name ? name.getBoundingClientRect() : null;
            return {
                paneW: pr.width,
                explorerW: er.width,
                explorerVisible: getComputedStyle(expl).display !== 'none',
                vw: window.innerWidth,
                nameW: nr ? nr.width : 0,
                nameH: nr ? nr.height : 0,
                nameText: name ? (name.textContent || '') : '',
            };
        }""")
        check(f"{kind}: viewer has usable width",
              layout["paneW"] >= 300, f"paneW={layout['paneW']:.0f} of {layout['vw']}")
        if layout["explorerVisible"]:
            check(f"{kind}: explorer column is wide enough to read",
                  layout["explorerW"] >= 220,
                  f"explorerW={layout['explorerW']:.0f}")
            # A wrapped name must not become a vertical stack of characters.
            if layout["nameText"]:
                chars = len(layout["nameText"].strip())
                lines = max(1, round(layout["nameH"] / 19))
                per_line = chars / lines if lines else chars
                check(f"{kind}: file names are not shredded one char per line",
                      per_line >= 3,
                      f"'{layout['nameText']}' -> ~{per_line:.1f} chars/line")

        # ---- fullscreen ----
        page.evaluate("() => window.WH.UI.toggleViewerFullscreen()")
        page.wait_for_timeout(700)
        fs = page.evaluate("""() => {
            const pane = document.getElementById('editorMedia');
            const r = pane.getBoundingClientRect();
            return {
                on: pane.classList.contains('media-fs'),
                w: r.width, h: r.height,
                vw: window.innerWidth, vh: window.innerHeight,
                btn: (document.getElementById('mediaFull').textContent||'').trim(),
            };
        }""")
        check(f"{kind}: enters fullscreen", fs["on"], fs)
        check(f"{kind}: fullscreen fills the viewport",
              fs["w"] >= fs["vw"] - 2 and fs["h"] >= fs["vh"] - 2,
              f"{fs['w']:.0f}x{fs['h']:.0f} vs {fs['vw']}x{fs['vh']}")
        check(f"{kind}: button label flips", fs["btn"] == "退出全屏", fs["btn"])

        page.evaluate("() => window.WH.UI.toggleViewerFullscreen()")
        page.wait_for_timeout(700)
        out = page.evaluate("""() => ({
            on: document.getElementById('editorMedia').classList.contains('media-fs'),
            btn: (document.getElementById('mediaFull').textContent||'').trim(),
            w: document.getElementById('editorMedia').getBoundingClientRect().width,
        })""")
        check(f"{kind}: exits fullscreen", out["on"] is False, out)
        check(f"{kind}: back to pane width (not full viewport)",
              out["w"] <= 412, f"w={out['w']:.0f}")

        # ---- close ----
        page.evaluate("() => window.WH.UI.closeViewer()")
        page.wait_for_timeout(500)
        closed = page.evaluate("""() => ({
            hidden: document.getElementById('editorMedia').hidden,
            fs: document.getElementById('editorMedia').classList.contains('media-fs'),
            bodyEmpty: document.getElementById('mediaBody').innerHTML.trim() === '',
            anyFs: !!document.fullscreenElement,
        })""")
        check(f"{kind}: closes cleanly",
              closed["hidden"] and not closed["fs"] and closed["bodyEmpty"],
              closed)

    if imgs:
        open_and_check("image", imgs[0]["name"])
    else:
        check("image sample available", False, f"none in {MEDIA_DIR}")

    if vids:
        open_and_check("video", vids[0]["name"])
    else:
        check("video sample available", False, f"none in {MEDIA_DIR}")

    check("no page errors", not errors, "; ".join(errors[:3]))

    page.screenshot(path=str(BASE / "test-artifacts" / "viewer-pane.png"), full_page=False)

    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
