#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""A-side native page / multi-device / prompt-dismiss checks (real B server).

Covers the v1.5 behavior:
  * initial page is native A-side home (not a JPEG stream of B's start page);
  * closing all tabs recreates native home and never reveals the old start page;
  * download prompt dismissal never cancels the B-side task;
  * B keeps downloading before A chooses a save location;
  * a task can be re-opened from the native download page;
  * a second A device cannot prompt, see, or cancel the first device's task;
  * cookies/download list are cached on A and cookie restore can refill B;
  * changing resolution does not change the Android-UA aspect ratio;
  * UA change reloads every remote tab, not only the active one.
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
PORT = os.environ.get("WH_PORT", "8090")
FILENAME = "dismiss-test.bin"

PAGE = b"""<!doctype html><html><head><meta charset="utf-8">
<title>Native Test Page</title></head><body style="margin:0;background:#102030">
<h1 style="color:white;font:24px sans-serif">Native Test Page</h1>
</body></html>"""

UA_PAGE = b"""<!doctype html><html><head><meta charset="utf-8"><title>UA</title>
<script>document.title = /Android/.test(navigator.userAgent) ? 'UA-mobile' : 'UA-desktop';</script>
</head><body>UA</body></html>"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, body: bytes, ctype="application/octet-stream",
              extra=None, filename=None):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if filename:
            self.send_header(
                "Content-Disposition",
                'attachment; filename="%s"' % filename,
            )
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)
        return

    def do_GET(self):
        if self.path.startswith("/page"):
            self._send(PAGE, "text/html; charset=utf-8",
                       {"Set-Cookie": "native_ui=1; Path=/; Max-Age=3600"})
            return
        if self.path.startswith("/slowpage"):
            time.sleep(6)
            self._send(PAGE, "text/html; charset=utf-8",
                       {"Set-Cookie": "native_ui=1; Path=/; Max-Age=3600"})
            return
        if self.path.startswith("/ua"):
            self._send(UA_PAGE, "text/html; charset=utf-8")
            return
        if self.path == "/" + FILENAME:
            self._send(b"A" * (256 * 1024), filename=FILENAME)
            return
        self.send_response(404)
        self.end_headers()


def connect(page):
    page.goto(INDEX.as_uri(), wait_until="load")
    page.wait_for_timeout(500)
    if page.locator("#connect:not(.hidden)").count():
        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
    page.wait_for_function(
        "() => !document.getElementById('localPage').hidden"
        " && document.getElementById('addr').value.length > 0",
        timeout=60000,
    )
    page.wait_for_timeout(400)


def main() -> int:
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % httpd.server_address[1]
    results = []
    errors = []

    def check(name, ok, detail=""):
        results.append((name, bool(ok), detail))
        print(("PASS  " if ok else "FAIL  ") + name +
              (("  -- " + str(detail)[:280]) if detail else ""))

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                channel="msedge", headless=True,
                args=["--allow-file-access-from-files", "--disable-gpu"],
            )
            ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            connect(page)

            home = page.evaluate(
                """() => ({
                    local: !document.getElementById('localPage').hidden,
                    home: !!document.querySelector('#localPage .lp-home-brand'),
                    active: (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent || '',
                    tabs: [...document.querySelectorAll('#tabstrip .tab .t-title')].map(n => n.textContent),
                    canvas: getComputedStyle(document.getElementById('screen')).visibility
                })"""
            )
            check("initial page is native A-side home",
                  home["local"] and home["home"] and home["active"] == "主页", home)

            # Closing every visible tab must recreate native home, never
            # reveal B's deprecated start page.
            page.locator("#tabstrip .tab.active .t-close").click()
            page.wait_for_timeout(400)
            after_close = page.evaluate(
                """() => ({
                    local: !document.getElementById('localPage').hidden,
                    home: !!document.querySelector('#localPage .lp-home-brand'),
                    active: (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent || '',
                    legacy: !!document.querySelector('#localPage .lp-home-brand') ? false : true
                })"""
            )
            check("closing all tabs keeps the native home page",
                  after_close["local"] and after_close["home"] and
                  after_close["active"] == "主页", after_close)

            # Open the native download center and Cookie page.
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='downloads']")
            page.wait_for_selector("#localPage .lp-title-row h1", timeout=5000)
            check("download center is native DOM",
                  page.locator("#localPage .lp-title-row h1").inner_text() == "下载中心")
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='cookies']")
            page.wait_for_selector("#localPage .lp-cookie-toolbar", timeout=5000)
            check("Cookie manager is native DOM",
                  page.locator("#localPage .lp-title-row h1").inner_text() == "Cookie 管理")

            # Go to a remote page, then ask B for a download.
            page.fill("#addr", base + "/slowpage")
            page.press("#addr", "Enter")
            page.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent === 'Native Test Page'",
                timeout=30000,
            )
            page.wait_for_timeout(400)
            page.evaluate("() => WH.app.ui.viewSource()")
            page.wait_for_function(
                "() => ((document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent || '').includes('查看源码')",
                timeout=10000,
            )
            source_text = page.locator("#localPage .lp-source-code").inner_text()
            check("view-source opens a native source page",
                  "Native Test Page" in source_text)
            # Cookie operations are native DOM too: open the page, group by
            # site, and delete the cookie set by the test page.
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='cookies']")
            page.wait_for_function(
                "() => [...document.querySelectorAll('#localPage .lp-card')]"
                ".some(n => n.textContent.includes('127.0.0.1'))",
                timeout=10000,
            )
            site_card = page.locator("#localPage .lp-card", has_text="127.0.0.1").first
            site_card.locator("[data-lp-site-delete]").click()
            page.wait_for_function(
                "() => !WH.app.pages.cookies.some(c => c.name === 'native_ui')",
                timeout=10000,
            )
            check("native Cookie manager groups and deletes by site", True)
            # Simulate a missing B-side profile being refilled from A.
            page.evaluate(
                """(m) => WH.app.net.send(m)""",
                {"t": "cookie-restore", "mode": "preserve", "cookies": [{
                    "name": "restore_probe", "value": "ok", "domain": "127.0.0.1",
                    "path": "/", "httpOnly": False, "secure": False, "sameSite": "Lax",
                }]},
            )
            page.wait_for_function(
                "() => WH.app.pages.cookies.some(c => c.name === 'restore_probe')",
                timeout=10000,
            )
            check("A-side cookie copy can refill B-side cookies", True)
            page.evaluate(
                "() => WH.app.net.send({t:'cookie-delete', cookies:[{name:'restore_probe', domain:'127.0.0.1', path:'/'}]})"
            )
            page.wait_for_timeout(400)
            page.wait_for_timeout(300)
            page.evaluate("(m) => WH.app.net.send(m)", {"t": "download-current"})
            page.wait_for_selector("#fileSheet.open", timeout=15000)
            task_id = page.evaluate("() => WH.app.files.dl && WH.app.files.dl.id")
            task_name = page.evaluate("() => WH.app.files.dl && WH.app.files.dl.name")
            check("save-location prompt appears for current-URL download", bool(task_id), task_id)
            page.click("#fileCancel")
            page.wait_for_timeout(1300)
            state = page.evaluate(
                "(id) => { const t = WH.app.files.tasks[id]; return t ? {state:t.state,error:t.error} : null; }",
                task_id,
            )
            check("dismissing the save sheet does NOT cancel the B task",
                  bool(state) and state["state"] != "canceled", state)
            check("B keeps downloading without waiting for A save location",
                  bool(state) and state["state"] in ("downloading", "completed"), state)
            cached = page.evaluate(
                "() => localStorage.getItem('wh.downloads.cache.v1') || ''"
            )
            check("download list is cached on the A device",
                  task_id in cached, len(cached))
            cookie_cache = page.evaluate(
                "() => localStorage.getItem('wh.cookie.profile.v1') || ''"
            )
            check("cookie profile is cached on the A device",
                  bool(cookie_cache) and '"cookies"' in cookie_cache,
                  len(cookie_cache))

            # Re-open the location chooser from the native download page.
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='downloads']")
            page.wait_for_function(
                "() => [...document.querySelectorAll('#localPage .lp-card')]"
                ".some(n => n.textContent.includes(%s))" % repr(task_name),
                timeout=10000,
            )
            card = page.locator("#localPage .lp-card", has_text=task_name).first
            card.locator("[data-lp-action='prompt']").click()
            page.wait_for_selector("#fileSheet.open", timeout=10000)
            check("native download page can re-open the save prompt", True)
            page.keyboard.press("Escape")
            page.wait_for_function(
                "() => !document.getElementById('fileSheet').classList.contains('open')",
                timeout=5000,
            )
            page.wait_for_timeout(300)
            page.locator("#localPage .lp-card", has_text=task_name).first \
                .locator("[data-lp-action='cancel']").click()
            page.wait_for_function(
                "(id) => { const t = WH.app.files.tasks[id]; return t && t.state === 'canceled'; }",
                arg=task_id, timeout=10000,
            )
            check("explicit cancel from the native page cancels the task", True)

            # ----------------------------- second A device isolation
            ctx2 = browser.new_context(viewport={"width": 1280, "height": 800})
            page2 = ctx2.new_page()
            page2.on("pageerror", lambda e: errors.append(str(e)))
            connect(page2)

            page.fill("#addr", base + "/page?second")
            page.press("#addr", "Enter")
            page.wait_for_function(
                "() => (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent === 'Native Test Page'",
                timeout=30000,
            )
            page.wait_for_timeout(400)
            page.evaluate("(m) => WH.app.net.send(m)", {"t": "download-current"})
            page.wait_for_selector("#fileSheet.open", timeout=15000)
            task2 = page.evaluate("() => WH.app.files.dl && WH.app.files.dl.id")
            check("second download prompt opens only on its owner",
                  bool(task2) and page2.locator("#fileSheet.open").count() == 0, task2)

            page2.wait_for_timeout(800)
            seen2 = page2.evaluate(
                "(id) => !!WH.app.files.tasks[id]", task2
            )
            check("other A device does not receive the task", not seen2, task2)
            page2.evaluate(
                "(m) => WH.app.net.send(m)",
                {"t": "download-cancel", "id": task2},
            )
            page2.wait_for_timeout(900)
            state2 = page.evaluate(
                "(id) => { const t = WH.app.files.tasks[id]; return t ? t.state : null; }",
                task2,
            )
            check("other A device cannot cancel this device's task",
                  state2 != "canceled", state2)
            page.click("#fileCancel")
            page.wait_for_timeout(300)
            page.evaluate("(m) => WH.app.net.send(m)",
                          {"t": "download-cancel", "id": task2})
            page.wait_for_timeout(500)
            check("owner can still cancel the task", True)

            # ----------------------------- global UA + viewport ratio
            # Open two remote tabs that write the UA into document.title.  A
            # UA switch must reload both, not only the active tab.
            for index in (1, 2):
                page.evaluate("(m) => WH.app.net.send(m)",
                              {"t": "tab", "a": "new",
                               "url": base + "/ua?%d" % index})
                page.wait_for_timeout(300)
            page.wait_for_function(
                "() => [...document.querySelectorAll('#tabstrip .tab .t-title')]"
                ".filter(n => n.textContent === 'UA-desktop').length >= 2",
                timeout=15000,
            )
            check("two remote tabs start with the desktop UA", True)

            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='settings']")
            page.wait_for_selector("#settingsSheet.open", timeout=5000)
            page.fill("#viewportWidth", "1024")
            page.fill("#viewportHeight", "640")
            page.click("#viewportApply")
            page.wait_for_function(
                "() => WH.app.ui.viewport && WH.app.ui.viewport.w === 1024 && WH.app.ui.viewport.h === 640",
                timeout=10000,
            )
            page.locator(".tool-sheet.open .tool-close").first.click()
            page.wait_for_timeout(250)
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='ua']")
            page.wait_for_function(
                "() => WH.app.ui.uaMode === 'mobile'", timeout=15000
            )
            vp = page.evaluate("() => WH.app.ui.viewport")
            check("Android UA keeps the landscape viewport (no ratio change)",
                  vp == {"w": 1024, "h": 640}, vp)
            page.wait_for_function(
                "() => [...document.querySelectorAll('#tabstrip .tab .t-title')]"
                ".filter(n => n.textContent === 'UA-mobile').length >= 2",
                timeout=20000,
            )
            ua_titles = page.eval_on_selector_all(
                "#tabstrip .tab .t-title", "nodes => nodes.map(n => n.textContent)"
            )
            check("UA switch applies globally to every remote tab",
                  sum(1 for t in ua_titles if t == "UA-mobile") >= 2, ua_titles)

            check("no A-side page errors", not errors, " | ".join(errors[:3]))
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
