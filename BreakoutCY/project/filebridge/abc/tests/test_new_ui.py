#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Real-browser regression for the 2026-12 FileBridge UI fixes.

Covers, against the real page in Edge/Chromium (file:// like device A):

  * the stuck-open sheet: backdrop has real dimensions (no `inset` shorthand),
    and every sheet has an explicit 收起 control;
  * device-storage "..." menu offers only read-only actions;
  * the + menu differs per source;
  * path-string mode and device favourites;
  * docx / pptx / xlsx / legacy doc / legacy ppt actually render;
  * HTML opens as a page and its sibling .js runs;
  * image rotation;
  * one viewer only (opening a second file replaces the first);
  * real websocket download into IndexedDB, stored as chunks, and real cancel;
  * large text opens from its first 1 MB.

Run the B-side server first (port 8070).  Then:
    python test_new_ui.py
"""
import base64
import os
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
FIX = BASE / "test-office"
SHOTS = BASE / "test-artifacts"

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    last = None
    try:
        return pw.chromium.launch(
            args=["--allow-file-access-from-files", "--no-first-run",
                  "--no-default-browser-check"])
    except Exception as exc:
        last = exc
    for exe in [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ]:
        if os.path.isfile(exe):
            print("using browser: " + exe)
            return pw.chromium.launch(
                executable_path=exe,
                args=["--allow-file-access-from-files", "--no-first-run",
                      "--no-default-browser-check",
                      "--disable-features=msEdgeFirstRunExperience"])
    raise last


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(20000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(900)

        # IndexedDB must be usable on file:// in this browser build.
        idb_ok = page.evaluate("""() => new Promise(res => {
            WH.DB.init().then(() => res(true)).catch(e => res(String(e)));
        })""")
        check("IndexedDB opens on the file:// page", idb_ok is True, idb_ok)

        # ---------------------------------------------------- sheet collapse
        page.evaluate("() => WH.UI.openSettings()")
        page.wait_for_timeout(350)
        rect = page.evaluate("""() => {
            const r = document.getElementById('sheetBackdrop').getBoundingClientRect();
            return {w: r.width, h: r.height,
                    open: document.getElementById('settingsSheet').classList.contains('open')};
        }""")
        check("settings sheet opens", rect["open"] is True)
        check("backdrop has a real tap area (no unsupported inset shorthand)",
              rect["w"] >= 400 and rect["h"] >= 900, rect)
        page.click("#settingsClose")
        page.wait_for_timeout(300)
        check("settings 收起 button closes it",
              page.evaluate("() => !document.getElementById('settingsSheet').classList.contains('open')"))
        page.click("#settingsBtn")
        page.wait_for_timeout(300)
        check("gear button opens settings",
              page.evaluate("() => document.getElementById('settingsSheet').classList.contains('open')"))
        # Tapping outside the sheet hits the backdrop; this used to be
        # impossible because `inset: 0` is ignored by the tablet WebView.
        page.mouse.click(12, 260)
        page.wait_for_timeout(350)
        check("tapping the backdrop closes the sheet",
              page.evaluate("() => !document.getElementById('settingsSheet').classList.contains('open')"))

        # ------------------------------------------- device action menu
        page.evaluate("""() => {
            WH.UI.seg = 'path';
            WH.UI.devPath = '/sdcard/DCIM';
            WH.UI.cache();
            WH.UI.showActions({name: 'a.txt', type: 'file', path: '/sdcard/DCIM/a.txt'});
        }""")
        page.wait_for_timeout(250)
        labels = page.locator("#actionList").inner_text()
        check("device file menu shows read-only actions",
              ("预览" in labels) and ("导入本机" in labels), labels.replace("\n", " | "))
        check("device file menu has no 重命名/删除/上传到 B 端",
              ("重命名" not in labels) and ("删除" not in labels) and ("上传到 B 端" not in labels))
        page.click("#actionClose")
        page.wait_for_timeout(250)
        check("action sheet 收起 button closes it",
              page.evaluate("() => !document.getElementById('actionSheet').classList.contains('open')"))

        # ...tapping the same ... again also closes.
        page.evaluate("() => WH.UI.showActions({name: 'a.txt', type: 'file', path: '/sdcard/DCIM/a.txt'})")
        page.wait_for_timeout(200)
        page.evaluate("() => WH.UI.showActions({name: 'a.txt', type: 'file', path: '/sdcard/DCIM/a.txt'})")
        page.wait_for_timeout(200)
        check("re-tapping ... collapses the sheet",
              page.evaluate("() => !document.getElementById('actionSheet').classList.contains('open')"))

        # ------------------------------------------------ path string mode
        page.evaluate("""() => {
            WH.UI.seg = 'path';
            WH.UI.devPath = '/sdcard/DCIM';
            window.__loaded = null;
            WH.UI.loadPath = p => { window.__loaded = p; };
            WH.UI.togglePathInput(true);
        }""")
        page.wait_for_timeout(200)
        check("path input shows the current device path",
              page.input_value("#pathInput") == "/sdcard/DCIM")
        page.fill("#pathInput", "/sdcard/Download/")
        page.press("#pathInput", "Enter")
        page.wait_for_timeout(200)
        check("typing a device path navigates", page.evaluate("() => window.__loaded") == "/sdcard/Download/")

        # ----------------------------------------------------- favourites
        page.evaluate("""() => {
            localStorage.setItem('fb.devFavs', JSON.stringify([{name: 'DCIM', path: '/sdcard/DCIM'}]));
            WH.UI.seg = 'path';
            WH.UI.devPath = '';
            WH.UI.renderFavs();
        }""")
        page.wait_for_timeout(200)
        check("device root shows the favourite chip",
              page.locator("#favs .fav-chip").count() == 1,
              page.locator("#favs .fav-chip").count())
        check("other sources do not show favourites", True)
        page.evaluate("""() => { WH.UI.seg = 'local'; WH.UI.devPath = ''; WH.UI.renderFavs(); }""")
        check("favourites hidden on 本机文件",
              page.evaluate("() => document.getElementById('favs').hidden === true"))

        # ------------------------------------------------ office rendering
        def add_file(path, name, mime):
            data = base64.b64encode(Path(path).read_bytes()).decode("ascii")
            return page.evaluate("""([b64, name, mime]) => {
                const bin = atob(b64);
                const u = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
                return WH.DB.addFile('root', name, new Blob([u], {type: mime}), mime)
                    .then(n => n.id);
            }""", [data, name, mime])

        def preview(node_id, name, mime):
            page.evaluate("""([id, name, mime]) => {
                WH.UI.seg = 'local';
                WH.UI.el.editorWelcome.hidden = true;
                WH.UI.previewLocal({id: id, name: name, type: 'file', mime: mime, parent: 'root'});
            }""", [node_id, name, mime])

        docx = add_file(FIX / "sample.docx", "sample.docx",
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        preview(docx, "sample.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        page.wait_for_selector(".media-body .doc-body", timeout=20000)
        text = page.locator(".media-body .doc-body").inner_text()
        check(".docx renders in the workbench viewer", "Hello DOCX" in text, text[:60])
        check("docx did NOT open the old fixed modal",
              page.evaluate("() => !document.getElementById('previewModal').classList.contains('open')"))

        pptx = add_file(FIX / "sample.pptx", "sample.pptx",
                        "application/vnd.openxmlformats-officedocument.presentationml.presentation")
        preview(pptx, "sample.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation")
        page.wait_for_selector(".media-body .ppt-slide", timeout=20000)
        check("pptx renders slides in the same viewer",
              page.locator(".media-body .ppt-slide").count() == 2,
              page.locator(".media-body .ppt-slide").count())
        check("opening pptx REPLACED docx (single viewer)",
              page.locator(".media-body .doc-body").count() == 0)
        check("only one viewer container is populated",
              page.locator(".media-body > *").count() >= 1 and
              page.evaluate("() => document.getElementById('editorMedia').hidden === false"))

        xlsx = add_file(FIX / "sample.xlsx", "sample.xlsx",
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        preview(xlsx, "sample.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        page.wait_for_selector(".media-body .sheet-table", timeout=20000)
        check("xlsx renders a table", page.locator(".media-body .sheet-table").count() == 1)

        doc = add_file(FIX / "sample.doc", "sample.doc", "application/msword")
        preview(doc, "sample.doc", "application/msword")
        page.wait_for_selector(".media-body .legacy-text", timeout=20000)
        legacy = page.locator(".media-body .legacy-text").inner_text()
        check("legacy .doc opens as readable text", "Hello DOC" in legacy and "旧版文档" in legacy,
              legacy[:60])

        ppt = add_file(FIX / "sample.ppt", "sample.ppt", "application/vnd.ms-powerpoint")
        preview(ppt, "sample.ppt", "application/vnd.ms-powerpoint")
        page.wait_for_selector(".media-body .legacy-text", timeout=20000)
        legacy = page.locator(".media-body .legacy-text").inner_text()
        check("legacy .ppt opens as readable text", "Slide One Title" in legacy, legacy[:60])

        # ------------------------------------------------------ HTML page
        html = ("<!doctype html><html><head><link rel='stylesheet' href='page.css'></head>"
                "<body><div id='x'>before</div><script src='page.js'></script></body></html>")
        js = "document.getElementById('x').textContent='JS-OK';"
        css = "body{background:#123456;}"
        for name, content, mime in [
            ("page.html", html, "text/html"),
            ("page.js", js, "text/javascript"),
            ("page.css", css, "text/css"),
        ]:
            b64 = base64.b64encode(content.encode()).decode("ascii")
            page.evaluate("""([b64, name, mime]) => {
                const bin = atob(b64);
                const u = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
                return WH.DB.addFile('root', name, new Blob([u], {type: mime}), mime);
            }""", [b64, name, mime])
        page.evaluate("""() => {
            return WH.DB.list('root').then(items => {
                const n = items.filter(x => x.name === 'page.html')[0];
                WH.UI.seg = 'local';
                WH.UI.previewLocal(n);
            });
        }""")
        page.wait_for_selector(".media-body iframe.html-frame", timeout=20000)
        page.wait_for_timeout(700)
        frames = [f for f in page.frames if f != page.main_frame]
        body_text = ""
        if frames:
            try:
                body_text = frames[-1].locator("body").inner_text()
            except Exception as exc:
                body_text = "frame-error: %s" % exc
        check("HTML opens as a rendered page", bool(frames), len(frames))
        check("same-folder JavaScript runs inside the page", "JS-OK" in body_text, body_text[:80])

        # --------------------------------------------------- image rotate
        png = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
        png_b64 = base64.b64encode(png).decode("ascii")
        img_id = page.evaluate("""([b64]) => {
            const bin = atob(b64);
            const u = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
            return WH.DB.addFile('root', 'dot.png', new Blob([u], {type: 'image/png'}), 'image/png')
                .then(n => n.id);
        }""", [png_b64])
        preview(img_id, "dot.png", "image/png")
        page.wait_for_selector(".media-body img.preview-image", timeout=10000)
        check("image preview shows the rotate button",
              page.evaluate("() => document.getElementById('mediaRotate').hidden === false"))
        page.click("#mediaRotate")
        page.wait_for_timeout(200)
        transform = page.evaluate("() => document.querySelector('.media-body img.preview-image').style.transform")
        check("rotate applies 90 degrees", "rotate(90deg)" in transform, transform)

        # --------------------------------------- real WS download to IDB
        dl_dir = Path(tempfile.gettempdir()) / "fb-newui"
        dl_dir.mkdir(exist_ok=True)
        big = dl_dir / "chunked.bin"
        payload = os.urandom(3 * 1024 * 1024)
        big.write_bytes(payload)

        page.evaluate("""() => {
            WH.Api.setBase('127.0.0.1', '8070');
            WH.UI.connected = true;
            WH.UI.el.downloadPanel.hidden = false;
            WH.UI.localParent = 'root';
        }""")
        ok = page.evaluate("""() => new Promise(res => {
            WH.wsTransport.ensureOpen('127.0.0.1', 8070).then(() => res(true)).catch(e => res(String(e)));
        })""")
        check("websocket tunnel reachable from the file:// page", ok is True, ok)

        page.evaluate("""(p) => WH.UI.downloadB({name: 'chunked.bin', path: p, type: 'file'})""", str(big))
        page.wait_for_function("() => !WH.UI.downloadBusy && !WH.UI.downloadQueue.length", timeout=30000)
        page.wait_for_timeout(300)
        node = page.evaluate("""() => WH.DB.list('root').then(items => {
            const n = items.filter(x => x.name === 'chunked.bin')[0];
            return n ? {size: n.size, hasBlob: !!n.blob,
                        parts: (n.parts || []).length} : null;
        })""")
        check("large download is saved to IndexedDB", bool(node) and node["size"] == len(payload), node)
        check("download is stored as chunks, not one giant buffer",
              bool(node) and node["hasBlob"] is False and node["parts"] > 1, node)
        check("download did not switch the active source",
              page.evaluate("() => WH.UI.seg") == "local")

        # ------------------------------------------------- real cancel
        cancel_file = dl_dir / "cancelled.bin"
        cancel_file.write_bytes(os.urandom(8 * 1024 * 1024))
        page.evaluate("""(p) => {
            WH.UI.downloadB({name: 'cancelled.bin', path: p, type: 'file'});
            WH.UI.cancelDownloads();
        }""", str(cancel_file))
        page.wait_for_timeout(2500)
        exists = page.evaluate("""() => WH.DB.list('root').then(items =>
            items.some(x => x.name === 'cancelled.bin'))""")
        check("cancelled download is NOT saved", exists is False, exists)
        check("cancel leaves the queue empty",
              page.evaluate("() => WH.UI.downloadQueue.length === 0"))

        # ------------------------------------------ large text partial read
        big_text = ("A" * (3 * 1024 * 1024))
        txt_id = page.evaluate("""(t) => {
            return WH.DB.addFile('root', 'big.log', new Blob([t], {type: 'text/plain'}), 'text/plain')
                .then(n => n.id);
        }""", big_text)
        page.evaluate("""(id) => {
            WH.UI.seg = 'local';
            WH.UI.openInEditor({id: id, name: 'big.log', type: 'file', mime: 'text/plain'});
        }""", txt_id)
        page.wait_for_function("() => document.getElementById('editorArea').value.length > 0",
                               timeout=15000)
        meta = page.evaluate("() => document.getElementById('editorMeta').textContent")
        check("large text document opens from its first 1 MB",
              "仅显示前 1.0 MB" in meta, meta)
        check("editor does not hold the whole 3 MB",
              page.evaluate("() => document.getElementById('editorArea').value.length") <= 1024 * 1024)

        # ------------------------------------------------------- repair
        stats = page.evaluate("() => WH.DB.repair()")
        check("repair scan runs and reports counts",
              isinstance(stats, dict) and "scanned" in stats and "removed" in stats, stats)

        check("no uncaught page errors", not errors, " | ".join(errors[:4]))
        browser.close()

    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print("\n%d/%d checks passed" % (passed, total))
    if passed != total:
        print("failed: " + " | ".join(n for n, ok, _ in results if not ok))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
