#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end download/upload test through the real WebHeadless server.

Drives the real file:// phone page in Edge, connects to the running B-side
server (port 8090), then on a remote data: page:

  * clicks a download link -> phone save dialog -> IndexedDB (filebridge)
    under 本机文件/download, verifies the content;
  * clicks a file-input button -> phone IndexedDB picker -> remote page gets
    the file, verifies via the page title.

Requires the server:  pythonw WebHeadless-Server.pyw  (port 8090).
"""
import base64
import os
import sys
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
PORT = os.environ.get("WH_PORT", "8090")

PAGE_HTML = """<!doctype html><head><title>DLPage</title></head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;font-family:sans-serif;background:#101827;color:#fff">
<a id="dl" href="data:text/plain;base64,aGVsbG8gZG93bmxvYWQ=" download="hello.txt"
   style="display:flex;align-items:center;justify-content:center;height:90px;background:#274b7a;color:#fff;text-decoration:none;font-size:24px">DOWNLOAD hello.txt</a>
<button id="up" style="display:block;width:100%;height:110px;margin-top:24px;font-size:24px"
        onclick="document.title='TAPUP';document.getElementById('f').click()">UPLOAD FILE</button>
<input id="f" type="file" style="display:none"
       onchange="const f=this.files[0];document.title='FILE:'+f.name+':'+f.size">
</body>"""

TEST_URL = "data:text/html;charset=utf-8," + quote(PAGE_HTML, safe="")

UPLOAD_HTML = """<!doctype html><head><title>UploadPage</title></head>
<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;font-family:sans-serif;background:#101827;color:#fff">
<button id="up" style="position:fixed;top:0;left:0;width:100vw;height:100vh;font-size:24px"
        onclick="document.title='TAPUP';document.getElementById('f').click()">UPLOAD FILE</button>
<input id="f" type="file" style="display:none"
       onchange="const f=this.files[0];document.title='FILE:'+f.name+':'+f.size">
</body>"""
UPLOAD_URL = "data:text/html;charset=utf-8," + quote(UPLOAD_HTML, safe="")


results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="msedge", headless=True,
            args=["--allow-file-access-from-files", "--disable-gpu"],
        )
        page = browser.new_page(viewport={"width": 412, "height": 915},
                                device_scale_factor=2, is_mobile=True, has_touch=True)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(INDEX.as_uri(), wait_until="load")
        page.wait_for_timeout(700)
        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
        page.wait_for_function(
            "() => document.getElementById('loading').classList.contains('hidden')"
            " && getComputedStyle(document.getElementById('screen')).visibility === 'visible'",
            timeout=60000,
        )
        page.wait_for_timeout(800)

        # IndexedDB (the same DB FileBridge uses) must open on file://.
        db_ok = page.evaluate("""() => WH.DB.init().then(()=>true).catch(e=>String(e))""")
        check("phone IndexedDB opens", db_ok is True, db_ok)

        page.fill("#addr", TEST_URL)
        page.press("#addr", "Enter")
        page.wait_for_function(
            "() => (document.querySelector('#tabstrip .tab.active .t-title')||{}).textContent === 'DLPage'",
            timeout=30000,
        )
        page.wait_for_timeout(700)

        box = page.evaluate("""() => {
            const r = document.getElementById('screen').getBoundingClientRect();
            return {x:r.x, y:r.y, w:r.width, h:r.height};
        }""")

        def tap(nx, ny):
            page.mouse.click(box["x"] + box["w"] * nx, box["y"] + box["h"] * ny)
            page.wait_for_timeout(500)

        # ------------------------------------------------------- download
        tap(0.5, 0.06)      # download link
        page.wait_for_selector("#fileSheet.open", timeout=30000)
        check("download opens the phone save dialog", True)
        title = page.locator("#fileTitle").inner_text()
        check("dialog is the save-one-file dialog", "保存到本机" in title, title)
        name = page.input_value("#fileBody input[type=text]")
        check("default filename comes from the download", name == "hello.txt", name)
        path = page.locator("#fileBody .file-folderbar .path").inner_text()
        check("default folder is 本机文件/download", path.endswith("/download"), path)
        try:
            page.screenshot(path=str(ROOT / "test-artifacts" / "wh-download-dialog.png"))
        except Exception:
            pass
        page.click("#fileOk")
        page.wait_for_function(
            "() => !document.getElementById('fileSheet').classList.contains('open')",
            timeout=30000,
        )
        page.wait_for_timeout(1200)

        saved = page.evaluate("""async () => {
            const root = await WH.DB.list('root');
            const dl = root.filter(n => n.type === 'folder' && n.name === 'download')[0];
            if (!dl) { return {error: 'download folder missing'}; }
            const items = await WH.DB.list(dl.id);
            const f = items.filter(n => n.name === 'hello.txt')[0];
            if (!f) { return {error: 'file missing', items: items.map(n=>n.name)}; }
            const hasBlob = !!f.blob;
            const parts = (f.parts || []).length;
            const blob = WH.DB.blobOf(f);
            return {name: f.name, size: f.size, text: await blob.text(),
                    parts: parts, hasBlob: hasBlob};
        }""")
        check("download saved into IndexedDB", bool(saved) and saved.get("name") == "hello.txt", saved)
        check("downloaded bytes are intact", saved.get("text") == "hello download",
              saved.get("text"))
        check("download used the chunked parts format (no giant buffer)",
              saved.get("hasBlob") is False and saved.get("parts", 0) >= 1, saved)

        # --------------------------------------------------------- upload
        page.evaluate("""() => {
            return WH.DB.addFile('root', 'upload-me.txt',
                new Blob(['uploaded content'], {type: 'text/plain'}), 'text/plain');
        }""")
        # A fresh page for the upload half: clicking a download link can leave
        # the remote page on the downloaded resource in some builds.
        page.fill("#addr", UPLOAD_URL)
        page.press("#addr", "Enter")
        page.wait_for_function(
            "() => (document.querySelector('#tabstrip .tab.active .t-title')||{}).textContent === 'UploadPage'",
            timeout=30000,
        )
        page.wait_for_timeout(600)
        box = page.evaluate("""() => {
            const r = document.getElementById('screen').getBoundingClientRect();
            return {x:r.x, y:r.y, w:r.width, h:r.height};
        }""")
        tap(0.5, 0.5)       # upload button (full-screen)
        page.wait_for_selector("#fileSheet.open", timeout=30000)
        check("upload opens the phone file picker", True)
        title = page.locator("#fileTitle").inner_text()
        check("dialog is the pick-file dialog", "选择要上传的文件" in title, title)

        row = page.locator("#fileBody .file-row", has_text="upload-me.txt").first
        check("IndexedDB file is listed in the picker", row.count() == 1)
        row.locator("input[type=checkbox]").check()
        try:
            page.screenshot(path=str(ROOT / "test-artifacts" / "wh-upload-dialog.png"))
        except Exception:
            pass
        page.click("#fileOk")
        page.wait_for_function(
            "() => (document.querySelector('#tabstrip .tab.active .t-title')||{}).textContent"
            "      && document.querySelector('#tabstrip .tab.active .t-title').textContent.indexOf('FILE:upload-me.txt') === 0",
            timeout=45000,
        )
        remote_title = page.evaluate(
            "() => document.querySelector('#tabstrip .tab.active .t-title').textContent")
        check("remote page received the uploaded file", remote_title == "FILE:upload-me.txt:16",
              remote_title)

        check("no phone-side page errors", not errors, " | ".join(errors[:3]))
        browser.close()

    passed = sum(1 for _, ok, _ in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
