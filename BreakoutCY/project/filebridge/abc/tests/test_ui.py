#!/usr/bin/env python3
"""FileBridge UI smoke test: connect, browse, download, offline preview."""
from __future__ import annotations

import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
INDEX = (ROOT.parent / "client-A" / "index.html").resolve()
ART = ROOT / "test-artifacts"
ART.mkdir(exist_ok=True)


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    console: list[tuple[str, str]] = []
    errors: list[str] = []
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="msedge", headless=True,
            args=["--allow-file-access-from-files", "--disable-gpu"],
        )
        page = browser.new_page(
            viewport={"width": 412, "height": 915},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
        )
        page.on("console", lambda m: console.append((m.type, m.text)))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(INDEX.as_uri(), wait_until="load")
        page.wait_for_timeout(800)
        page.screenshot(path=str(ART / "fb-start.png"))

        initial = page.evaluate(
            """() => ({
                banner: !document.getElementById('banner').hidden,
                empty: !document.getElementById('empty').hidden,
                subtitle: document.getElementById('connSub').textContent,
                rows: document.querySelectorAll('.row').length
            })"""
        )

        # Connect through the settings sheet.
        page.click("#settingsBtn")
        page.wait_for_timeout(300)
        page.fill("#setHost", "127.0.0.1")
        page.fill("#setPort", "8070")
        page.click("#saveConnectBtn")
        page.wait_for_function(
            "() => document.querySelectorAll('.row').length >= 3",
            timeout=15000,
        )
        page.wait_for_timeout(500)
        connected = page.evaluate(
            """() => ({
                subtitle: document.getElementById('connSub').textContent,
                banner: !document.getElementById('banner').hidden,
                rows: [...document.querySelectorAll('.row .row-name')].map(e=>e.textContent).slice(0,10)
            })"""
        )
        page.screenshot(path=str(ART / "fb-browse.png"))

        # Navigate D: -> dshworkdir -> _fbtest by clicking rows.
        def open_row(name: str):
            page.locator(".row", has_text=name).first.click()
            page.wait_for_timeout(550)

        open_row("D:")
        open_row("dshworkdir")
        open_row("_fbtest")
        page.wait_for_timeout(500)
        files = page.evaluate(
            "() => [...document.querySelectorAll('.row .row-name')].map(e=>e.textContent)"
        )
        page.screenshot(path=str(ART / "fb-files.png"))

        # Download hello.txt to IndexedDB.
        row = page.locator(".row", has_text="hello.txt").first
        row.locator(".row-btn").first.click()
        page.wait_for_function(
            "() => document.getElementById('progressOverlay').hidden",
            timeout=15000,
        )
        page.wait_for_timeout(600)
        downloaded = page.evaluate(
            """async () => {
                const list = await WH.DB.list('root');
                return list.map(n => ({name:n.name, size:n.size, type:n.type}));
            }"""
        )

        # Switch to local tab and open the text file.
        page.click("#segLocal")
        page.wait_for_timeout(600)
        page.screenshot(path=str(ART / "fb-local.png"))
        page.locator(".row", has_text="hello.txt").first.click()
        page.wait_for_timeout(700)
        preview_text = page.evaluate(
            "() => (document.querySelector('.text-view')||{}).textContent || ''"
        )
        page.screenshot(path=str(ART / "fb-text.png"))

        # Edit + save
        page.click("#previewEdit")
        page.wait_for_timeout(300)
        page.fill(".text-editor", "你好，FileBridge！\n已离线编辑并保存。\n")
        page.click("#previewSave")
        page.wait_for_timeout(900)
        saved_text = page.evaluate(
            """async () => {
                const list = await WH.DB.list('root');
                const n = list.find(x => x.name === 'hello.txt');
                return n ? await n.blob.text() : '';
            }"""
        )
        page.click("#previewClose")
        page.wait_for_timeout(300)

        # Preview each downloaded type: download from B, then open offline.
        for name, selector in [
            ("sample.png", ".preview-image"),
            ("sample.docx", ".doc-body"),
            ("sample.xlsx", ".sheet-table"),
            ("sample.pptx", ".ppt-slide"),
            ("sample.pdf", ".pdf-page"),
        ]:
            page.click("#segB")
            page.wait_for_timeout(500)
            row = page.locator(".row", has_text=name).first
            row.locator(".row-btn").first.click()
            page.wait_for_function(
                "() => document.getElementById('progressOverlay').hidden",
                timeout=20000,
            )
            page.wait_for_timeout(500)
            page.click("#segLocal")
            page.wait_for_timeout(500)
            page.locator(".row", has_text=name).first.click()
            try:
                page.wait_for_selector(selector, timeout=25000)
            except Exception:
                page.wait_for_timeout(1200)
            page.screenshot(path=str(ART / ("fb-preview-" + name.replace(".", "-") + ".png")))
            page.click("#previewClose")
            page.wait_for_timeout(400)

        offline = page.evaluate(
            """async () => {
                const list = await WH.DB.list('root');
                return list.map(n => ({name:n.name, size:n.size, type:n.type}));
            }"""
        )
        browser.close()

    print("initial:", json.dumps(initial, ensure_ascii=False))
    print("connected:", json.dumps(connected, ensure_ascii=False))
    print("files:", json.dumps(files, ensure_ascii=False))
    print("downloaded:", json.dumps(downloaded, ensure_ascii=False))
    print("preview text:", repr(preview_text[:80]))
    print("saved text:", repr(saved_text[:80]))
    print("offline:", json.dumps(offline, ensure_ascii=False))
    print("page errors:", errors)
    print("console:")
    for k, t in console:
        print(f"  [{k}] {t}")

    names = {x["name"] for x in offline}
    expected = {"hello.txt", "sample.png", "sample.docx", "sample.xlsx", "sample.pptx", "sample.pdf"}
    ok = (
        initial["banner"]
        and initial["empty"]
        and connected["subtitle"].startswith("已连接")
        and not connected["banner"]
        and "hello.txt" in files
        and "sample.pdf" in files
        and "hello.txt" in names
        and expected.issubset(names)
        and "已离线编辑并保存" in saved_text
        and not errors
    )
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
