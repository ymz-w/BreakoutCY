#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end large-download test (real WebHeadless server needed).

Checks:
  * the A-side save-location prompt appears while the B-side download is still
    running (the old implementation waited for the whole file first);
  * progress is reported to A while B downloads;
  * after A closes the page and reconnects, B kept downloading and A resumes
    saving the finished file into FileBridge IndexedDB automatically.
  * if A exits while the save prompt is unresolved, B still finishes and the
    next A connection auto-saves the file to /download.
"""
from __future__ import annotations

import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
ART = ROOT / "test-artifacts"
ART.mkdir(exist_ok=True)
PORT = os.environ.get("WH_PORT", "8090")
FILENAME = "bg-test.bin"
FILE_SIZE = 3 * 1024 * 1024
CHUNK = 64 * 1024
CHUNKS = FILE_SIZE // CHUNK

PAGE = b"""<!doctype html><html><head><meta charset="utf-8"><title>Background DL</title>
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#102030"><a id="dl" href="/bg-test.bin" download="bg-test.bin"
style="display:flex;align-items:center;justify-content:center;width:100vw;height:35vh;background:#2860a0;color:white;font:28px sans-serif;text-decoration:none">DOWNLOAD BIG FILE</a>
<div style="height:900px"></div></body></html>"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/page":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(PAGE)))
            self.end_headers()
            self.wfile.write(PAGE)
            return
        if self.path == "/bg-test.bin":
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="bg-test.bin"')
            self.send_header("Content-Length", str(FILE_SIZE))
            self.end_headers()
            chunk = b"Z" * CHUNK
            try:
                for _ in range(CHUNKS):
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    time.sleep(0.08)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass
            return
        self.send_response(404)
        self.end_headers()


def wait_connected(page):
    page.wait_for_function(
        "() => document.getElementById('loading').classList.contains('hidden')"
        " && getComputedStyle(document.getElementById('screen')).visibility === 'visible'"
        " && document.getElementById('addr').value.length > 0",
        timeout=60000,
    )
    page.wait_for_timeout(400)


def connect(page):
    page.goto(INDEX.as_uri(), wait_until="load")
    page.wait_for_timeout(500)
    if page.locator("#connect:not(.hidden)").count():
        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
    wait_connected(page)


def main() -> int:
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % httpd.server_address[1]
    results = []
    errors = []

    def check(name, ok, detail=""):
        results.append((name, bool(ok), detail))
        print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)[:250]) if detail else ""))

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                channel="msedge", headless=True,
                args=["--allow-file-access-from-files", "--disable-gpu"],
            )
            ctx = browser.new_context(
                viewport={"width": 412, "height": 915}, device_scale_factor=2,
                is_mobile=True, has_touch=True,
            )
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            connect(page)
            page.fill("#addr", base + "/page")
            page.press("#addr", "Enter")
            page.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title')||{}).textContent === 'Background DL'",
                timeout=30000,
            )
            page.wait_for_timeout(400)
            box = page.evaluate("""() => {
                const r = document.getElementById('screen').getBoundingClientRect();
                return {x: r.x, y: r.y, w: r.width, h: r.height};
            }""")
            t0 = time.time()
            page.mouse.click(box["x"] + box["w"] * 0.5, box["y"] + box["h"] * 0.15)
            page.wait_for_selector("#fileSheet.open", timeout=15000)
            prompt_ms = int((time.time() - t0) * 1000)
            check("save-location prompt appears before the big file finishes", prompt_ms < 2500,
                  "prompt after %d ms" % prompt_ms)
            check("prompt proposes the download filename",
                  page.input_value("#fileBody input[type=text]") == FILENAME)
            page.click("#fileOk")
            page.wait_for_function(
                "() => !document.getElementById('fileSheet').classList.contains('open')",
                timeout=5000,
            )
            page.wait_for_timeout(1300)
            progress = page.evaluate("""() => Object.values(WH.app.files.tasks).map(t => ({
                name: t.name, state: t.state, loaded: t.loaded, size: t.size }))""")
            mine = next((t for t in progress if t["name"] == FILENAME), None)
            check("A receives progress while B is still downloading",
                  mine is not None and mine["loaded"] > 0 and mine["state"] == "downloading",
                  mine)

            # A goes away while B is still downloading.  The old session must
            # keep the BrowserContext alive until Playwright's download is done.
            page.close()
            time.sleep(5.2)
            page2 = ctx.new_page()
            page2.on("pageerror", lambda e: errors.append(str(e)))
            connect(page2)

            found = None
            deadline = time.time() + 25
            while time.time() < deadline:
                found = page2.evaluate("""async (fileName) => {
                    await WH.DB.init();
                    const root = await WH.DB.list('root');
                    const dl = root.filter(n => n.type === 'folder' && n.name === 'download')[0];
                    if (!dl) return null;
                    const f = (await WH.DB.list(dl.id)).filter(n => n.type === 'file' && n.name === fileName)[0];
                    return f ? {name: f.name, size: f.size, wh: f.whDownloadId || ''} : null;
                }""", FILENAME)
                if found:
                    break
                page2.wait_for_timeout(400)
            check("B keeps downloading after A exits and A auto-saves on reconnect",
                  bool(found) and found["size"] == FILE_SIZE, found)
            assignment = page2.evaluate("() => localStorage.getItem('wh.downloads.assign.v1')")
            check("local assignment is cleared after the IndexedDB commit",
                  assignment in (None, "{}", ""), assignment)
            check("no A-side page errors after reconnect", not errors, " | ".join(errors[:3]))

            # The download list and Cookie manager must open as normal tabs.
            page2.click("#menuBtn")
            page2.wait_for_selector("#menuSheet.open", timeout=5000)
            page2.click("#menuSheet [data-menu='downloads']")
            page2.wait_for_function(
                "() => [...document.querySelectorAll('#tabstrip .tab .t-title')]"
                ".some(n => n.textContent.includes('下载列表'))",
                timeout=20000,
            )
            check("download list opens as a browser tab", True)
            page2.wait_for_timeout(800)
            page2.screenshot(path=str(ART / "wh-1.5-download-list-final.png"))

            # A closes the page while the save prompt is still unresolved.
            # B finishes the task, and the next A page auto-saves it to the
            # default /download folder through the local auto-pending record.
            page2.fill("#addr", base + "/page")
            page2.press("#addr", "Enter")
            page2.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent === 'Background DL'",
                timeout=30000,
            )
            page2.wait_for_timeout(400)
            page2.evaluate("(m) => WH.app.net.send(m)", {"t": "download-current"})
            page2.wait_for_selector("#fileSheet.open", timeout=15000)
            auto_task = page2.evaluate("() => WH.app.files.dl && WH.app.files.dl.id")
            check("save prompt unresolved before A exits", bool(auto_task), auto_task)
            page2.close()
            time.sleep(1.2)

            page3 = ctx.new_page()
            page3.on("pageerror", lambda e: errors.append(str(e)))
            connect(page3)
            found = None
            deadline = time.time() + 20
            while time.time() < deadline:
                found = page3.evaluate(
                    """async (id) => {
                        await WH.DB.init();
                        const root = await WH.DB.list('root');
                        const dl = root.filter(n => n.type === 'folder' && n.name === 'download')[0];
                        if (!dl) return null;
                        const items = await WH.DB.list(dl.id);
                        const f = items.filter(n => n.whDownloadId === id)[0];
                        return f ? {name: f.name, size: f.size} : null;
                    }""",
                    auto_task,
                )
                if found:
                    break
                page3.wait_for_timeout(350)
            check("finished task auto-saves on the next A connection",
                  bool(found) and found["size"] > 0, found)
            browser.close()
    finally:
        httpd.shutdown()
        httpd.server_close()

    passed = sum(1 for _, ok, _ in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    for name, ok, detail in results:
        if not ok:
            print("  FAILED:", name, "--", detail)
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
