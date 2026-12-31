#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end feature tests for WebHeadless 1.3.

Covers: settings, menu actions, current-URL download with a chosen IndexedDB
folder, resource-sniff page entry, page -> device clipboard bridge including
the bottom-bar quick action, non-blocking navigation/tab handling, and
preserve vs no-cookie mode plus Cookie deletion.  Download-list rendering and
the background large-download path live in test_internal_pages.py and
test_downloads.py.

A local HTTP server provides deterministic test pages and downloadable assets.
Run against a running WebHeadless server (default port 8090):

    python test_features.py
    WH_PORT=8091 python test_features.py
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import struct
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
ART = ROOT / "tests" / "test-artifacts"
ART.mkdir(exist_ok=True)
PORT = os.environ.get("WH_PORT", "8090")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".png": "image/png",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
}


def make_png() -> bytes:
    rows = []
    for y in range(32):
        row = bytearray([0])
        for x in range(32):
            row.extend((x * 7 % 256, y * 7 % 256, 140))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(kind: bytes, data: bytes) -> bytes:
        return (struct.pack("!I", len(data)) + kind + data +
                struct.pack("!I", zlib.crc32(kind + data) & 0xFFFFFFFF))

    ihdr = struct.pack("!IIBBBBB", 32, 32, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) +
            chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


PNG_BYTES = make_png()
PDF_BYTES = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"

PAGE_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>Feature Page</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:#111827;color:#fff;font-family:sans-serif}
button{display:block;width:100%;height:84px;font-size:22px}</style></head>
<body>
<h1>PAGE-DOWNLOAD-MARKER</h1>
<img src="/asset.png" width="96" height="96" alt="asset">
<p>Resource sniffing should see asset.png and doc.pdf.</p>
<button id="fetchdoc" type="button">FETCH DOC</button>
<script>
fetch('/doc.pdf').then(r => r.arrayBuffer()).then(() => {});
</script>
</body></html>"""

ACTIVE_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>Clipboard Page</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:#0f172a;color:#e5e7eb;font-family:sans-serif}
#copy{position:fixed;left:0;top:0;width:100vw;height:70vh;font-size:28px;z-index:2}
#sel{display:block;margin-top:72vh;padding:20px;font-size:30px;background:#274b7a}</style>
</head><body>
<button id="copy" type="button">COPY FROM PAGE</button>
<span id="sel">SELECTED-MARKER</span>
<div style="padding:20px">PAGE-BODY-MARKER-9f</div>
<script>
addEventListener('load', function () {
  var r = document.createRange();
  r.selectNodeContents(document.getElementById('sel'));
  var s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
});
document.getElementById('copy').addEventListener('click', function () {
  var ta = document.createElement('textarea');
  ta.value = 'REMOTE-COPY-123';
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  var ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) { document.title = 'COPY-FAILED'; }
});
</script>
</body></html>"""

COOKIE_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>Cookie Page</title></head><body>
<h1>COOKIE-PAGE</h1>
<script>document.cookie = 'wh_js=world; path=/; max-age=3600';</script>
</body></html>"""

COOKIE_CHECK_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>Cookie Check</title></head><body>
<script>
document.title = 'CK:' + document.cookie;
</script>
</body></html>"""

SLOW_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>Slow Page</title></head><body><h1>SLOW-PAGE-READY</h1></body></html>"""

CLIP_READ_HTML = """<!doctype html><html><head><meta charset="utf-8">
<title>Clipboard Reader</title></head><body>
<script>
navigator.clipboard.readText().then(function (t) {
  document.title = 'CLIP:' + t;
}).catch(function (e) {
  document.title = 'ERR:' + (e && e.name || e);
});
</script>
</body></html>"""


class Handler(BaseHTTPRequestHandler):
    server_version = "WHTest/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, body: bytes, ctype: str, extra: dict | None = None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/page.html":
            self._send(PAGE_HTML, "text/html; charset=utf-8")
        elif path == "/active.html":
            self._send(ACTIVE_HTML, "text/html; charset=utf-8")
        elif path == "/asset.png":
            self._send(PNG_BYTES, "image/png")
        elif path == "/doc.pdf":
            self._send(PDF_BYTES, "application/pdf")
        elif path == "/cookie.html":
            self._send(
                COOKIE_HTML, "text/html; charset=utf-8",
                {"Set-Cookie": "wh_http=server; Path=/; HttpOnly; Max-Age=3600"},
            )
        elif path == "/cookie-check.html":
            self._send(COOKIE_CHECK_HTML, "text/html; charset=utf-8")
        elif path == "/slow":
            time.sleep(2.6)
            self._send(SLOW_HTML, "text/html; charset=utf-8")
        elif path == "/clipboard-read.html":
            self._send(CLIP_READ_HTML, "text/html; charset=utf-8")
        elif path == "/favicon.ico":
            self._send(b"", "image/x-icon")
        else:
            self._send("not found", "text/plain; charset=utf-8")


def start_http() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, "http://127.0.0.1:%d" % server.server_address[1]


results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail=""):
    results.append((name, bool(ok), str(detail)[:500]))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)[:300]) if detail else ""))


def wait_connected(page):
    page.wait_for_function(
        "() => document.getElementById('loading').classList.contains('hidden')"
        " && getComputedStyle(document.getElementById('screen')).visibility === 'visible'"
        " && document.getElementById('addr').value.length > 0",
        timeout=60000,
    )
    page.wait_for_timeout(500)


def connect(page):
    page.goto(INDEX.as_uri(), wait_until="load")
    page.wait_for_timeout(600)
    page.fill("#connHost", "127.0.0.1")
    page.fill("#connPort", PORT)
    page.click("#connectBtn")
    wait_connected(page)
    install_capture(page)


def reconnect(page):
    page.reload(wait_until="load")
    page.wait_for_timeout(500)
    if page.locator("#connect:not(.hidden)").count():
        page.fill("#connHost", "127.0.0.1")
        page.fill("#connPort", PORT)
        page.click("#connectBtn")
    wait_connected(page)
    install_capture(page)


def install_capture(page):
    page.evaluate("""() => {
        if (!window.__whTestHooked) {
            window.__whTestMsgs = [];
            window.__whTestHooked = true;
            WH.app.net.on('json', function (m) { window.__whTestMsgs.push(m); });
        }
    }""")


def ws_request(page, msg, predicate, timeout=15):
    install_capture(page)
    page.evaluate("""(m) => {
        window.__whTestMsgs = [];
        WH.app.net.send(m);
    }""", msg)
    deadline = time.time() + timeout
    while time.time() < deadline:
        messages = page.evaluate("() => window.__whTestMsgs || []")
        for item in messages:
            if predicate(item):
                return item
        page.wait_for_timeout(120)
    raise TimeoutError("no matching WebSocket response for " + str(msg))


def menu_action(page, name):
    page.click("#menuBtn")
    page.wait_for_selector("#menuSheet.open", timeout=5000)
    page.click("#menuSheet [data-menu='%s']" % name)


def active_title(page):
    return page.evaluate(
        "() => (document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent || ''"
    )


def wait_title(page, text, timeout=30000):
    page.wait_for_function(
        "(t) => ((document.querySelector('#tabstrip .tab.active .t-title') || {}).textContent || '').includes(t)",
        arg=text, timeout=timeout,
    )


def goto(page, url, title=None, timeout=30000):
    page.fill("#addr", url)
    page.press("#addr", "Enter")
    if title is not None:
        wait_title(page, title, timeout=timeout)
    page.wait_for_timeout(400)


def open_settings(page):
    page.click("#menuBtn")
    page.wait_for_selector("#menuSheet.open", timeout=5000)
    page.click("#menuSheet [data-menu='settings']")
    page.wait_for_selector("#settingsSheet.open", timeout=5000)


def close_tool(page):
    if page.locator(".tool-sheet.open").count():
        page.locator(".tool-sheet.open .tool-close").first.click()
        page.wait_for_timeout(320)


def close_extra_tabs(page):
    page.evaluate("""() => {
        const close = [...document.querySelectorAll('#tabstrip .tab .t-close')];
        for (const c of close.slice(1)) { c.click(); }
    }""")
    page.wait_for_function(
        "() => document.querySelectorAll('#tabstrip .tab').length === 1",
        timeout=15000,
    )


def ensure_preserve_and_clear_cookies(page):
    open_settings(page)
    preserve = page.locator(".mode-opt[data-cookie-mode='preserve']")
    if "active" not in (preserve.get_attribute("class") or ""):
        preserve.click()
        page.wait_for_function(
            "() => document.querySelector(\".mode-opt[data-cookie-mode='preserve']\").classList.contains('active')",
            timeout=15000,
        )
        page.wait_for_timeout(700)
    close_tool(page)
    ws_request(page, {"t": "cookie-clear"},
               lambda m: m.get("t") == "cookies" and m.get("total") == 0)


def folder_click_and_wait(page, name):
    row = page.locator("#fileBody .file-browser .file-row", has_text=name).first
    row.click()
    page.wait_for_function(
        "(n) => { const p = document.querySelector('#fileBody .file-folderbar .path'); "
        "return p && p.textContent.endsWith('/' + n); }",
        arg=name, timeout=5000,
    )


def save_dialog_to_folder(page, folder_name, expect_name=None):
    page.wait_for_selector("#fileSheet.open", timeout=30000)
    name = page.input_value("#fileBody input[type=text]")
    initial_path = page.locator("#fileBody .file-folderbar .path").inner_text()
    # The chooser starts in /download.  Go up to the local-files root so the
    # test also verifies that switching folders changes the actual target.
    crumb = page.locator("#fileBody .file-crumbs button", has_text="本机文件").first
    crumb.click()
    page.wait_for_function(
        "() => { const p = document.querySelector('#fileBody .file-folderbar .path'); "
        "return p && p.textContent === '/本机文件'; }",
        timeout=5000,
    )
    folder_click_and_wait(page, folder_name)
    if expect_name is not None:
        check("download dialog proposes expected filename", name == expect_name, name)
    page.click("#fileOk")
    page.wait_for_function(
        "() => !document.getElementById('fileSheet').classList.contains('open')",
        timeout=30000,
    )
    page.wait_for_timeout(900)
    return name, initial_path


def folder_file(page, folder: str, filename: str):
    return page.evaluate(
        """async ({folder, filename}) => {
            const root = await WH.DB.list('root');
            const dir = root.filter(n => n.type === 'folder' && n.name === folder)[0];
            if (!dir) return {error: 'folder missing'};
            const items = await WH.DB.list(dir.id);
            const file = items.filter(n => n.name === filename)[0];
            if (!file) return {error: 'file missing', items: items.map(n => n.name)};
            const blob = WH.DB.blobOf(file);
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = '';
            for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
            return {name: file.name, size: file.size, base64: btoa(bin)};
        }""",
        {"folder": folder, "filename": filename},
    )


def wait_folder_file(page, folder, filename, timeout=30):
    deadline = time.time() + timeout
    saved = {"error": "not saved yet"}
    while time.time() < deadline:
        saved = folder_file(page, folder, filename)
        if "error" not in saved:
            return saved
        page.wait_for_timeout(350)
    return saved


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    httpd, base = start_http()
    context = None
    page = None
    errors: list[str] = []
    console_errors: list[str] = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                channel="msedge", headless=True,
                args=["--allow-file-access-from-files", "--disable-gpu"],
            )
            context = browser.new_context(
                viewport={"width": 412, "height": 915},
                device_scale_factor=2, is_mobile=True, has_touch=True,
            )
            context.grant_permissions(
                ["clipboard-read", "clipboard-write"], origin=base
            )
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            connect(page)
            check("phone connected to B", page.locator("#connect").get_attribute("class").find("hidden") >= 0)

            # Create a destination folder in A-side IndexedDB.
            page.evaluate("""async () => {
                await WH.DB.init();
                const root = await WH.DB.list('root');
                if (!root.some(n => n.type === 'folder' && n.name === 'target')) {
                    await WH.DB.createFolder('root', 'target');
                }
            }""")

            # ---------------------------------------------------- 1a current URL
            goto(page, base + "/page.html", "Feature Page")
            open_settings(page)
            check("settings panel opens", page.locator("#settingsSheet.open").count() == 1)
            check("settings has Cookie switch and management entry",
                  page.locator("#setCookies").count() == 1 and
                  page.locator("[data-cookie-mode]").count() == 2)
            page.screenshot(path=str(ART / "wh-settings.png"))
            close_tool(page)
            menu_action(page, "download-current")
            name, default_path = save_dialog_to_folder(page, "target")
            check("manual download opens phone save dialog", bool(name), name)
            check("download defaults to /download", default_path.endswith("/download"), default_path)
            check("download proposes the URL filename", name == "page.html", name)
            saved = wait_folder_file(page, "target", "page.html")
            check("current-URL download saved into chosen folder (not /download)",
                  "error" not in saved, saved)
            if "error" not in saved:
                text = base64.b64decode(saved["base64"]).decode("utf-8", "replace")
                check("current-URL download contains page HTML", "PAGE-DOWNLOAD-MARKER" in text,
                      text[:100])

            # ------------------------------------------- 1b resource sniffer page
            menu_action(page, "resources")
            wait_title(page, "资源嗅探", timeout=20000)
            page.wait_for_timeout(700)
            check("resource sniffing is a real tab page", "资源嗅探" in active_title(page))
            rid = "r" + hashlib.sha1(
                (base + "/asset.png").encode("utf-8")
            ).hexdigest()[:12]
            page.evaluate("(m) => WH.app.net.send(m)", {"t": "resource-download", "id": rid})
            page.wait_for_selector("#fileSheet.open", timeout=15000)
            save_dialog_to_folder(page, "target", "asset.png")
            saved_img = wait_folder_file(page, "target", "asset.png")
            ok_img = "error" not in saved_img and base64.b64decode(saved_img["base64"]) == PNG_BYTES
            check("sniffed resource download saves exact bytes to chosen folder", ok_img,
                  saved_img.get("error", saved_img.get("size")))
            close_extra_tabs(page)

            # ---------------------------------------------------- 2 clipboard
            goto(page, base + "/active.html", "Clipboard Page")
            page.wait_for_timeout(300)
            open_settings(page)
            page.click("#setClipboard")
            page.wait_for_selector("#clipboardSheet.open", timeout=5000)
            page.click("#clipboardReadSel")
            page.wait_for_function(
                "() => document.getElementById('clipboardText').value.includes('SELECTED-MARKER')",
                timeout=10000,
            )
            check("selected remote text reaches A clipboard panel", True)
            page.click("#clipboardCopyLocal")
            page.wait_for_timeout(400)
            reader = context.new_page()
            reader.goto(base + "/clipboard-read.html", wait_until="load")
            try:
                reader.wait_for_function(
                    "() => document.title.startsWith('CLIP:')", timeout=10000
                )
            except Exception:
                pass
            local_title = reader.title()
            reader.close()
            check("copy button writes A device clipboard", local_title == "CLIP:SELECTED-MARKER",
                  local_title)
            close_tool(page)
            # The bottom-bar quick action: read the remote selection and copy it
            # to the device clipboard in one tap when the browser allows it.
            page.evaluate("""() => {
                WH.app.tools.clipboard = '';
                WH.app.tools._updateClipboardButtons();
            }""")
            page.click("#bottom [data-act='copySelection']")
            page.wait_for_function(
                "() => (window.WH.app.tools.clipboard || '').indexOf('SELECTED-MARKER') !== -1",
                timeout=10000,
            )
            check("bottom-bar copy-selection action reaches A clipboard", True)
            close_tool(page)

            # Automatic copy event: site script copies text, A receives it.
            box = page.evaluate("""() => {
                const r = document.getElementById('screen').getBoundingClientRect();
                return {x: r.x, y: r.y, w: r.width, h: r.height};
            }""")
            page.mouse.click(box["x"] + box["w"] * 0.5, box["y"] + box["h"] * 0.3)
            page.wait_for_function(
                "() => (window.WH.app.tools.clipboard || '').indexOf('REMOTE-COPY-123') !== -1",
                timeout=15000,
            )
            check("page copy event syncs to A", True)
            page.click("#menuBtn")
            page.wait_for_selector("#menuSheet.open", timeout=5000)
            page.click("#menuSheet [data-menu='clipboard']")
            page.wait_for_selector("#clipboardSheet.open", timeout=5000)
            clip_val = page.input_value("#clipboardText")
            check("A clipboard panel shows auto-synced text", clip_val == "REMOTE-COPY-123", clip_val)
            page.screenshot(path=str(ART / "wh-clipboard.png"))
            close_tool(page)

            # ------------------------------------------- 4 non-blocking navigation
            # Go to a page that deliberately takes 2.6s to answer, then create a
            # new tab immediately.  The old server awaited goto() inside the
            # receive loop, so this command was stalled until the page returned.
            page.fill("#addr", base + "/slow")
            page.press("#addr", "Enter")
            t0 = time.time()
            page.wait_for_timeout(120)
            page.click("#newTabBtn")
            try:
                page.wait_for_function(
                    "() => document.querySelectorAll('#tabstrip .tab').length >= 2",
                    timeout=1800,
                )
                fast_tab = True
            except Exception:
                fast_tab = False
            elapsed = time.time() - t0
            check("tab command is handled while another navigation is pending", fast_tab,
                  "elapsed=%.2fs" % elapsed)
            page.wait_for_function(
                "() => [...document.querySelectorAll('#tabstrip .tab .t-title')]"
                ".some(n => n.textContent === 'Slow Page')",
                timeout=15000,
            )
            page.wait_for_function(
                "() => document.getElementById('loading').classList.contains('hidden')",
                timeout=10000,
            )
            check("slow page eventually loads and loading overlay clears", True)
            page.click("#newTabBtn")
            page.wait_for_timeout(120)
            page.click("#newTabBtn")
            page.wait_for_timeout(800)
            check("rapid double-tap does not create duplicate tabs by mistake",
                  page.locator("#tabstrip .tab").count() == 3,
                  page.locator("#tabstrip .tab").count())

            # --------------------------------------------------------- 3 cookies
            close_extra_tabs(page)
            ensure_preserve_and_clear_cookies(page)
            goto(page, base + "/cookie.html", "Cookie Page")
            page.wait_for_timeout(2600)   # let periodic profile save run
            msg = ws_request(page, {"t": "cookie-list"},
                             lambda m: m.get("t") == "cookies")
            names = [c.get("name") for c in msg.get("cookies", [])]
            check("cookie manager lists HttpOnly server cookie", "wh_http" in names, names)
            check("cookie manager lists JS cookie", "wh_js" in names, names)

            # Delete the HttpOnly cookie through the cookie-management command
            # (the page buttons and real HTTP route are covered separately).
            target = next((c for c in msg.get("cookies", []) if c.get("name") == "wh_http"), None)
            check("cookie targets include exact domain/path",
                  bool(target and target.get("domain") and target.get("path")))
            if not target:
                raise AssertionError("wh_http cookie missing")
            delete_reply = ws_request(
                page,
                {"t": "cookie-delete", "cookies": [{
                    "name": target["name"], "domain": target["domain"], "path": target["path"],
                }]},
                lambda m: m.get("t") == "cookies",
            )
            names = [c.get("name") for c in delete_reply.get("cookies", [])]
            check("filtered Cookie can be deleted", True)
            check("deleted Cookie is gone, other Cookie remains",
                  "wh_http" not in names and "wh_js" in names, names)

            # Reconnect (fresh BrowserContext) while in preserve mode.
            reconnect(page)
            msg = ws_request(page, {"t": "cookie-list"},
                             lambda m: m.get("t") == "cookies")
            names = [c.get("name") for c in msg.get("cookies", [])]
            check("preserve mode restores Cookie after reconnect", "wh_js" in names, names)
            check("deleted Cookie stays deleted after reconnect", "wh_http" not in names, names)
            goto(page, base + "/cookie-check.html")
            wait_title(page, "CK:")
            title = active_title(page)
            check("restored Cookie is sent to the remote site", "wh_js=world" in title, title)

            # Switch to no-cookie mode, reconnect, confirm the profile is not loaded.
            open_settings(page)
            page.click(".mode-opt[data-cookie-mode='nocookie']")
            page.wait_for_function(
                "() => document.querySelector(\".mode-opt[data-cookie-mode='nocookie']\").classList.contains('active')",
                timeout=10000,
            )
            page.wait_for_timeout(800)
            close_tool(page)
            reconnect(page)
            msg = ws_request(page, {"t": "cookie-list"},
                             lambda m: m.get("t") == "cookies")
            names = [c.get("name") for c in msg.get("cookies", [])]
            check("no-cookie mode starts a fresh session without saved Cookies", "wh_js" not in names, names)
            open_settings(page)
            check("no-cookie mode stays selected after reconnect",
                  "active" in (page.locator(".mode-opt[data-cookie-mode='nocookie']").get_attribute("class") or ""))
            page.click("#setCookies")
            wait_title(page, "Cookie 管理", timeout=20000)
            check("settings Cookie-management entry opens a tab", "Cookie 管理" in active_title(page))
            close_tool(page)

            check("no A-side page errors", not errors, " | ".join(errors[:3]))
            bad_console = [c for c in console_errors if "favicon" not in c.lower()]
            check("no A-side console errors", not bad_console, " | ".join(bad_console[:3]))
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
