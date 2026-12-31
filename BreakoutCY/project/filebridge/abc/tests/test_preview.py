#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Can images and video actually be viewed from the tablet?

Drives the real file:// page against the live B end and checks the whole path:
the blob downloads with a usable MIME type, the browser can decode it, and the
row gesture opens it in the media viewer pane.

MEDIA NOTE
  Media used to open in the floating preview overlay. That overlay is
  position:fixed, which the tablet's WebView does not lay out correctly, so
  images and video appeared to do nothing. They now open in the in-flow viewer
  pane inside the workbench - the same column text already used - so these
  checks assert the pane, not the overlay.

Usage:
  set FB_MEDIA_DIR to a folder on the B end holding images/video.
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

IMAGE_EXT = ("png", "jpg", "jpeg", "webp", "gif", "bmp")
VIDEO_EXT = ("mp4", "webm", "mov", "mkv", "m4v", "avi")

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

    page.goto(PAGE)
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

    listing = page.evaluate("""async (dir) => {
        try {
            const d = await window.WH.Api.list(dir);
            return (d.entries||[]).map(e => ({name:e.name, type:e.type, mime:e.mime}));
        } catch (e) { return []; }
    }""", MEDIA_DIR)

    imgs = [e for e in listing if e["type"] == "file" and
            str(e["name"]).lower().rsplit(".", 1)[-1] in IMAGE_EXT]
    vids = [e for e in listing if e["type"] == "file" and
            str(e["name"]).lower().rsplit(".", 1)[-1] in VIDEO_EXT]
    print(f"       found {len(imgs)} image(s), {len(vids)} video(s) in {MEDIA_DIR}")

    def exercise(kind, entry):
        """Download the way previewB does and confirm the bytes are usable."""
        info = page.evaluate("""async (arg) => {
            const out = {steps: []};
            try {
                const blob = await window.WH.Api.download(arg.path);
                out.steps.push('download ok');
                out.size = blob.size;
                out.type = blob.type || '(empty)';
                const url = URL.createObjectURL(blob);
                out.decodable = await new Promise((res) => {
                    let el;
                    if (arg.kind === 'video') {
                        el = document.createElement('video');
                        el.preload = 'metadata';
                        el.onloadedmetadata = () => res('ok');
                    } else {
                        el = new Image();
                        el.onload = () => res('ok');
                    }
                    el.onerror = () => res('error');
                    el.src = url;
                    setTimeout(() => res('timeout'), 8000);
                });
                URL.revokeObjectURL(url);
                return out;
            } catch (e) {
                out.steps.push('FAILED: ' + String((e && e.message) || e));
                return out;
            }
        }""", {"path": os.path.join(MEDIA_DIR, entry["name"]),
                "name": entry["name"], "kind": kind})

        check(f"{kind} blob downloads ({entry['name']})",
              "download ok" in info.get("steps", []), info.get("steps"))
        check(f"{kind} blob keeps a MIME type",
              bool(info.get("type")) and info.get("type") != "(empty)",
              f"type={info.get('type')!r} size={info.get('size')}")
        check(f"browser can decode the {kind}",
              info.get("decodable") == "ok", info.get("decodable"))

    if imgs:
        exercise("image", imgs[0])
    else:
        check("image sample available", False, f"none in {MEDIA_DIR}")

    if vids:
        exercise("video", vids[0])
    else:
        check("video sample available", False,
              f"none in {MEDIA_DIR} (set FB_MEDIA_DIR to a folder holding a video)")

    # ---- and through the real gesture -----------------------------------
    page.evaluate("""(dir) => {
        const app = window.WH && window.WH.UI;
        if (app && app.loadB) { app.loadB(dir); }
    }""", MEDIA_DIR)
    page.wait_for_timeout(2500)

    rows = page.locator("#list .row")
    check("media rows rendered", rows.count() > 0, f"count={rows.count()}")

    if rows.count() > 0 and imgs:
        target = page.evaluate("""(want) => {
            const rows = [...document.querySelectorAll('#list .row')];
            const r = rows.find(x => (x.textContent || '').includes(want));
            if (!r) { return false; }
            // The row listens for `click` with detail>=2 (or two taps),
            // so send that rather than a synthetic dblclick.
            r.dispatchEvent(new MouseEvent('click', {bubbles: true, detail: 2}));
            return true;
        }""", imgs[0]["name"])
        page.wait_for_timeout(3500)

        opened = page.evaluate("() => !document.getElementById('editorMedia').hidden")
        check("row gesture opens the media viewer pane", opened, f"targeted={target}")

        if opened:
            body = page.evaluate("""() => {
                const b = document.getElementById('mediaBody');
                return {
                    hasImg: !!b.querySelector('img'),
                    hasVideo: !!b.querySelector('video'),
                    text: (b.textContent || '').trim().slice(0, 120),
                    overlayOpen: document.getElementById('previewModal')
                        .classList.contains('open'),
                };
            }""")
            check("viewer rendered real content (no error box)",
                  (body["hasImg"] or body["hasVideo"]) and "无法" not in body["text"],
                  body)
            check("it did NOT use the fixed overlay", body["overlayOpen"] is False, body)
            page.evaluate("() => window.WH.UI.closeViewer()")
            page.wait_for_timeout(400)

    check("no page errors", not errors, "; ".join(errors[:3]))
    for e in errors[:4]:
        print("       err:", _safe(e[:170]))

    ctx.close()
    browser.close()

print()
ok = sum(1 for _, v in results if v)
print(f"{ok}/{len(results)} checks passed")
sys.exit(0 if ok == len(results) else 1)
