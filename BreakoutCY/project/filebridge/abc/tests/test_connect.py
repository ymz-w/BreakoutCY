#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""End-to-end A->B connectivity check for FileBridge.

Drives the real file:// page against the running FileBridge server and asserts
that the connection probe, directory listing, clipboard and a download all
work.  Also verifies the server advertises the private-network permission that
device A requires.
"""
import os
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()

HOST = os.environ.get("FB_HOST", "127.0.0.1")
PORT = os.environ.get("FB_PORT", "8070")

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


def preflight_headers(url):
    """Ask the server what it allows; this is what blocks device A."""
    req = urllib.request.Request(url, method="OPTIONS")
    req.add_header("Origin", "null")
    req.add_header("Access-Control-Request-Method", "GET")
    req.add_header("Access-Control-Request-Private-Network", "true")
    with urllib.request.urlopen(req, timeout=8) as resp:
        return resp.status, {k.lower(): v for k, v in resp.headers.items()}


def main():
    base = "http://%s:%s" % (HOST, PORT)

    # ------------------------------------------------ server-side preflight
    try:
        status, headers = preflight_headers(base + "/api/info")
        check("preflight answered", status in (200, 204), "status=%s" % status)
        check("allows null origin",
              headers.get("access-control-allow-origin") in ("*", "null"),
              headers.get("access-control-allow-origin"))
        check("allows private network",
              headers.get("access-control-allow-private-network") == "true",
              headers.get("access-control-allow-private-network"))
    except Exception as exc:
        check("preflight answered", False, repr(exc))

    # ------------------------------------------------------------ page side
    with sync_playwright() as pw:
        browser = launch(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(25000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE, wait_until="domcontentloaded")
        page.wait_for_timeout(900)

        check("page loaded", page.title() == "FileBridge")

        outcome = page.evaluate("""async ([host, port]) => {
            try {
                WH.Api.setBase(host, port);
                const probe = await WH.Api.probe(9000);
                return {ok: true, via: probe.via,
                        hostname: probe.info && probe.info.hostname};
            } catch (e) {
                return {ok: false, message: String(e && e.message || e)};
            }
        }""", [HOST, PORT])

        check("A->B probe succeeds", outcome.get("ok"), outcome.get("message", ""))
        check("probe reports transport", bool(outcome.get("via")),
              "via=%s host=%s" % (outcome.get("via"), outcome.get("hostname")))

        if outcome.get("ok"):
            listing = page.evaluate("""async () => {
                try {
                    const d = await WH.Api.list('');
                    return {ok: true, drives: (d.entries||[]).filter(e => e.type === 'drive').length};
                } catch (e) { return {ok:false, message:String(e.message||e)}; }
            }""")
            check("drive listing via B", listing.get("ok"), listing.get("message", ""))
            check("drives enumerated", listing.get("drives", 0) > 0,
                  "drives=%s" % listing.get("drives"))

            clip = page.evaluate("""async () => {
                try { const d = await WH.Api.clipboardGet(); return {ok:true, has:'text' in d}; }
                catch (e) { return {ok:false, message:String(e.message||e)}; }
            }""")
            check("clipboard read via B", clip.get("ok"), clip.get("message", ""))

            dl = page.evaluate("""async () => {
                try {
                    const d = await WH.Api.list('D:\\\\');
                    const f = (d.entries||[]).find(e => e.type === 'file');
                    if (!f) { return {ok:true, skipped:true}; }
                    const blob = await WH.Api.download(f.path);
                    return {ok:true, size: blob.size, name: f.name};
                } catch (e) { return {ok:false, message:String(e.message||e)}; }
            }""")
            check("file download via B", dl.get("ok"), dl.get("message", ""))
            if dl.get("size"):
                check("download has bytes", dl["size"] > 0,
                      "%s (%s bytes)" % (dl.get("name"), dl.get("size")))

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
