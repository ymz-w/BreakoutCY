#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Isolated browser test for the internal download/Cookie pages.

The pages are served by the B-side Playwright route in production; this test
serves the same static files plus a small mock API so the page JavaScript
(rendering, grouping, buttons, fetch calls) can be checked without driving the
rounding-trip canvas.
"""
from __future__ import annotations

import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INTERNAL = ROOT / "ab" / "server-B" / "internal"

TASKS = [
    {"id": "t1", "name": "movie.mp4", "state": "downloading", "size": 1000,
     "loaded": 250, "localAssigned": True, "destination": "/本机文件/视频",
     "destName": "movie.mp4", "available": False, "canRetry": True,
     "source": "browser", "url": "http://example.test/movie.mp4",
     "mime": "video/mp4", "createdAt": time.time(), "transferActive": False,
     "transferLoaded": 0, "savedAt": 0, "error": ""},
    {"id": "t2", "name": "report.pdf", "state": "completed", "size": 500,
     "loaded": 500, "localAssigned": True, "destination": "/本机文件/文档",
     "destName": "report.pdf", "available": True, "canRetry": True,
     "source": "resource", "url": "http://example.test/report.pdf",
     "mime": "application/pdf", "createdAt": time.time() - 1,
     "transferActive": False, "transferLoaded": 0, "savedAt": 0, "error": ""},
    {"id": "t3", "name": "broken.zip", "state": "failed", "size": 0,
     "loaded": 0, "localAssigned": False, "destination": "", "destName": "",
     "available": False, "canRetry": True, "source": "current",
     "url": "http://example.test/broken.zip", "mime": "application/zip",
     "createdAt": time.time() - 2, "transferActive": False,
     "transferLoaded": 0, "savedAt": 0, "error": "HTTP 404"},
    {"id": "t4", "name": "saved.txt", "state": "saved", "size": 10, "loaded": 10,
     "localAssigned": True, "destination": "/本机文件/download",
     "destName": "saved.txt", "available": False, "canRetry": True,
     "source": "browser", "url": "http://example.test/saved.txt",
     "mime": "text/plain", "createdAt": time.time() - 3,
     "transferActive": False, "transferLoaded": 0, "savedAt": time.time(), "error": ""},
]
COOKIES = [
    {"name": "sid", "domain": ".example.com", "site": "example.com", "path": "/",
     "valuePreview": "abc", "valueLength": 10, "secure": True, "httpOnly": True,
     "sameSite": "Lax", "session": False, "expires": time.time() + 3600},
    {"name": "prefs", "domain": "www.example.com", "site": "example.com", "path": "/",
     "valuePreview": "x", "valueLength": 5, "secure": False, "httpOnly": False,
     "sameSite": "Lax", "session": True, "expires": -1},
    {"name": "api", "domain": "api.example.com", "site": "example.com", "path": "/api",
     "valuePreview": "y", "valueLength": 3, "secure": True, "httpOnly": True,
     "sameSite": "Strict", "session": False, "expires": time.time() + 900},
    {"name": "other", "domain": "other.org", "site": "other.org", "path": "/",
     "valuePreview": "z", "valueLength": 4, "secure": False, "httpOnly": False,
     "sameSite": "Lax", "session": True, "expires": -1},
]
RESOURCES = [
    {"id": "r1", "name": "clip.mp4", "url": "http://example.test/clip.mp4",
     "kind": "video", "mime": "video/mp4", "size": 123456, "page": "http://example.test/page"},
    {"id": "r2", "name": "poster.png", "url": "http://example.test/poster.png",
     "kind": "image", "mime": "image/png", "size": 8000, "page": "http://example.test/page"},
]
calls = []


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a):
        pass

    def _send(self, status, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/downloads", "/cookies"):
            name = "downloads.html" if path == "/downloads" else "cookies.html"
            self._send(200, (INTERNAL / name).read_text(encoding="utf-8"), "text/html; charset=utf-8")
            return
        if path in ("/internal.css", "/downloads.js", "/cookies.js"):
            ctype = "text/css; charset=utf-8" if path.endswith(".css") else "application/javascript; charset=utf-8"
            self._send(200, (INTERNAL / path.lstrip("/")).read_text(encoding="utf-8"), ctype)
            return
        if path == "/api/downloads":
            self._send(200, {"ok": True, "version": 1, "items": TASKS})
            return
        if path == "/api/resources":
            self._send(200, {"ok": True, "items": RESOURCES})
            return
        if path == "/api/cookies":
            self._send(200, {"ok": True, "cookies": COOKIES, "total": len(COOKIES),
                             "mode": "preserve"})
            return
        self._send(404, {"ok": False, "message": "not found"})

    def do_POST(self):
        path = urlparse(self.path).path
        body = self._json_body()
        calls.append((path, body))
        parts = path.strip("/").split("/")
        if path.startswith("/api/downloads/") and len(parts) == 4:
            action = parts[3]
            tid = parts[2]
            task = next((t for t in TASKS if t["id"] == tid), None)
            if action == "cancel" and task:
                task["state"] = "canceled"
                self._send(200, {"ok": True})
            elif action == "retry":
                new_id = "new-retry"
                TASKS.append(dict(task, id=new_id, state="queued", localAssigned=False,
                                  destination="", destName="", available=False,
                                  createdAt=time.time() + 10, error=""))
                self._send(200, {"ok": True, "id": new_id})
            elif action == "remove" and task:
                TASKS.remove(task)
                self._send(200, {"ok": True})
            elif action == "prompt":
                self._send(200, {"ok": True})
            else:
                self._send(409, {"ok": False, "message": "bad action"})
            return
        if path.startswith("/api/resources/") and path.endswith("/download"):
            self._send(200, {"ok": True, "id": "new-resource-task"})
            return
        if path == "/api/cookies/site-delete":
            site = body.get("site")
            COOKIES[:] = [c for c in COOKIES if c["site"] != site]
            self._send(200, {"ok": True, "cookies": COOKIES, "total": len(COOKIES),
                             "mode": "preserve"})
            return
        if path == "/api/cookies/delete":
            targets = {
                (c.get("name"), c.get("domain"), c.get("path", "/"))
                for c in body.get("cookies", [])
            }
            COOKIES[:] = [c for c in COOKIES if (c["name"], c["domain"], c["path"]) not in targets]
            self._send(200, {"ok": True, "cookies": COOKIES, "total": len(COOKIES),
                             "mode": "preserve"})
            return
        if path == "/api/cookies/clear":
            COOKIES.clear()
            self._send(200, {"ok": True, "cookies": [], "total": 0, "mode": "preserve"})
            return
        self._send(404, {"ok": False, "message": "not found"})


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = "http://127.0.0.1:%d" % server.server_address[1]

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), str(detail)))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)[:300]) if detail else ""))


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True, args=["--disable-gpu"])
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(base + "/downloads", wait_until="load")
        page.wait_for_function("() => document.querySelectorAll('#taskList .task-card').length === 4")
        text = page.locator("#taskList").inner_text()
        check("download list renders tasks and actions",
              "movie.mp4" in text and "取消下载" in text and "重新下载" in text and "删除记录" in text, text[:150])
        check("download progress bar renders", page.locator("#taskList .progress i").count() >= 1)

        task1 = page.locator("#taskList .task-card", has_text="movie.mp4")
        task1.locator("[data-action='cancel']").click()
        page.wait_for_function("() => [...document.querySelectorAll('#taskList .task-card')]"
                               ".some(n => n.textContent.includes('已取消'))", timeout=5000)
        check("cancel button calls API and updates task", any(c[0].endswith("/t1/cancel") for c in calls))

        task3 = page.locator("#taskList .task-card", has_text="broken.zip")
        task3.locator("[data-action='retry']").click()
        page.wait_for_function("() => document.querySelectorAll('#taskList .task-card').length === 5",
                               timeout=5000)
        check("retry button calls API and adds new record", any(c[0].endswith("/t3/retry") for c in calls))

        task4 = page.locator("#taskList .task-card", has_text="saved.txt")
        task4.locator("[data-action='remove']").click()
        page.wait_for_timeout(100)
        task4 = page.locator("#taskList .task-card", has_text="saved.txt")
        label = task4.locator("[data-action='remove']").inner_text()
        check("delete record asks for second tap", "再点一次" in label, label)
        task4.locator("[data-action='remove']").click()
        page.wait_for_function("() => ![...document.querySelectorAll('#taskList .task-card')]"
                               ".some(n => n.textContent.includes('saved.txt'))", timeout=5000)
        check("delete record calls API without deleting file", any(c[0].endswith("/t4/remove") for c in calls))

        page.click("[data-tab='resources']")
        page.wait_for_function("() => document.querySelectorAll('#resourceList .resource-card').length === 2")
        page.locator("#resourceList [data-resource='r1']").click()
        page.wait_for_timeout(300)
        check("resource tab lists and requests download",
              any(c[0].endswith("/r1/download") for c in calls))

        page.goto(base + "/cookies", wait_until="load")
        page.wait_for_function("() => document.querySelectorAll('#siteList .site-card').length === 2")
        sites = page.locator("#siteList").inner_text()
        check("cookies grouped by site", "example.com" in sites and "other.org" in sites and
              "3 个 Cookie" in sites, sites[:200])
        example = page.locator("#siteList .site-card", has_text="example.com")
        example.locator("[data-site-action='open']").click()
        page.wait_for_function("() => document.querySelectorAll('#detailList .cookie-row').length === 3")
        check("site detail shows individual cookies", True)
        page.locator("#detailList input[type='checkbox']").first.check()
        page.click("#deleteSelectedBtn")
        page.wait_for_function("() => document.querySelectorAll('#detailList .cookie-row').length === 2",
                               timeout=5000)
        check("selected Cookie delete calls API", any(c[0] == "/api/cookies/delete" for c in calls))
        page.click("#backBtn")
        page.wait_for_function("() => document.querySelectorAll('#siteList .site-card').length === 2")
        other = page.locator("#siteList .site-card", has_text="other.org")
        other.locator("[data-site-action='delete']").click()
        page.wait_for_function("() => document.querySelectorAll('#siteList .site-card').length === 1",
                               timeout=5000)
        check("one-tap site delete removes site", any(c[0] == "/api/cookies/site-delete" and c[1].get("site") == "other.org" for c in calls))

        page.wait_for_timeout(300)
        check("no page errors", not errors, " | ".join(errors[:3]))
        browser.close()

    server.shutdown()
    server.server_close()
    passed = sum(1 for _, ok, _ in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
