#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end A->B connectivity check for the Phira LAN fork.

Loads the real file:// page in a browser and drives the same connect path the
tablet uses, asserting that the multi-transport probe succeeds against the
running PhiraHub.  This is the check that would have caught the device-A
"404" report, because a plain fetch() is not the only transport tried.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
PAGE = (BASE / "ab" / "client-A" / "index.html").as_uri()

HOST = os.environ.get("PHIRA_HOST", "192.168.40.90")
PORT = os.environ.get("PHIRA_PORT", "8765")

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def launch(pw):
    try:
        return pw.chromium.launch()
    except Exception as last:
        for exe in [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ]:
            if os.path.isfile(exe):
                print("using browser: " + exe)
                return pw.chromium.launch(executable_path=exe, args=["--no-first-run"])
        raise last


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(20000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(1200)

        check("page loaded", "sim-phi" in page.title())
        check("LAN mode active", page.evaluate("() => APP.config.mode === 'lan'"))

        # Drive the real connect() used by the LAN gate.
        outcome = page.evaluate("""async ([host, port]) => {
            try {
                const info = await APP.phira.connect(host, port);
                return {ok: true, info: info};
            } catch (e) {
                return {ok: false, message: String(e && e.message || e)};
            }
        }""", [HOST, PORT])

        check("A->B connect succeeds", outcome.get("ok"), outcome.get("message", ""))
        if outcome.get("ok"):
            info = outcome.get("info") or {}
            check("health payload ok", info.get("ok") is True, str(info)[:160])
            check("endpoint persisted", page.evaluate(
                "() => !!localStorage.getItem('spp.endpoint')"))

            # The whole point of the LAN fork: list data flows through B.
            listing = page.evaluate("""async () => {
                try {
                    const data = await APP.phira.list({page: 1, pageNum: 4});
                    return {ok: true, count: data.results.length, total: data.count};
                } catch (e) {
                    return {ok: false, message: String(e && e.message || e)};
                }
            }""")
            check("chart list via B", listing.get("ok"), listing.get("message", ""))
            if listing.get("ok"):
                check("list has results", listing.get("count", 0) > 0,
                      "count=%s total=%s" % (listing.get("count"), listing.get("total")))

                chart_id = page.evaluate("""async () => {
                    const d = await APP.phira.list({page:1, pageNum:1});
                    return d.results[0].id;
                }""")
                detail = page.evaluate(
                    "async id => { try { return {ok:true, name:(await APP.phira.detail(id)).name}; }"
                    " catch(e){ return {ok:false, message:String(e.message||e)}; } }", chart_id)
                check("chart detail via B", detail.get("ok"), detail.get("message", ""))
                if detail.get("ok"):
                    check("detail has name", bool(detail.get("name")), detail.get("name"))

                img = page.evaluate("""async () => {
                    const d = await APP.phira.list({page:1, pageNum:1});
                    const url = APP.phira.imageUrl(d.results[0].illustration, true);
                    const res = await fetch(url);
                    return {ok: res.ok, status: res.status, url: url.slice(0, 80)};
                }""")
                check("cover image via B", img.get("ok"), "status=%s" % img.get("status"))

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
