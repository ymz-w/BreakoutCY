#!/usr/bin/env python3
"""FileBridge clipboard + upload UI test."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import requests
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
INDEX = (ROOT.parent / "client-A" / "index.html").resolve()
ART = ROOT / "test-artifacts"
BASE = "http://127.0.0.1:8070"
UPLOAD = ROOT / "_upload_test.txt"


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    console: list[tuple[str, str]] = []
    errors: list[str] = []
    original_clip = requests.get(BASE + "/api/clipboard", timeout=5).json().get("text", "")
    UPLOAD.write_text("从手机上传到 Windows 的中文内容 ✅\n", encoding="utf-8")
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                channel="msedge", headless=True,
                args=["--allow-file-access-from-files", "--disable-gpu"],
            )
            context = browser.new_context(
                viewport={"width": 412, "height": 915},
                device_scale_factor=2,
                is_mobile=True,
                has_touch=True,
                permissions=["clipboard-read", "clipboard-write"],
            )
            page = context.new_page()
            page.on("console", lambda m: console.append((m.type, m.text)))
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(INDEX.as_uri(), wait_until="load")
            page.wait_for_timeout(600)
            page.click("#settingsBtn")
            page.fill("#setHost", "127.0.0.1")
            page.fill("#setPort", "8070")
            page.click("#saveConnectBtn")
            page.wait_for_function("() => document.querySelectorAll('.row').length >= 3", timeout=15000)

            # Clipboard: A -> B
            page.click("#clipboardBtn")
            page.wait_for_timeout(400)
            page.fill("#clipText", "A→B 中文剪贴板 ✅")
            page.click("#clipSend")
            page.wait_for_timeout(800)
            b_text = requests.get(BASE + "/api/clipboard", timeout=5).json().get("text", "")

            # Clipboard: B -> A
            requests.post(BASE + "/api/clipboard", json={"text": "B→A 内容\n第二行"}, timeout=5)
            page.click("#clipRead")
            page.wait_for_timeout(900)
            a_text = page.input_value("#clipText")
            page.click("#clipCopy")
            page.wait_for_timeout(400)
            try:
                a_clip = page.evaluate("() => navigator.clipboard.readText()")
            except Exception as exc:
                a_clip = "ERR " + str(exc)[:80]
            page.screenshot(path=str(ART / "fb-clipboard.png"))
            page.click("#sheetBackdrop")
            page.wait_for_timeout(300)

            # Upload a phone file to B through the hidden file input.
            def open_row(name: str):
                page.locator(".row", has_text=name).first.click()
                page.wait_for_timeout(450)
            open_row("D:")
            open_row("dshworkdir")
            open_row("_fbtest")
            page.set_input_files("#fileInput", str(UPLOAD))
            page.wait_for_function(
                "() => document.getElementById('progressOverlay').hidden",
                timeout=20000,
            )
            page.wait_for_timeout(900)
            uploaded = (Path(r"D:\dshworkdir\_fbtest") / UPLOAD.name).exists()
            rows = page.evaluate(
                "() => [...document.querySelectorAll('.row .row-name')].map(e=>e.textContent)"
            )

            # Import the same file into the offline IndexedDB.
            page.click("#segLocal")
            page.wait_for_timeout(500)
            page.set_input_files("#fileInput", str(UPLOAD))
            page.wait_for_timeout(1000)
            local_names = page.evaluate(
                "async () => (await WH.DB.list('root')).map(n=>n.name)"
            )
            page.screenshot(path=str(ART / "fb-local-import.png"))
            browser.close()
    finally:
        requests.post(BASE + "/api/clipboard", json={"text": original_clip}, timeout=5)
        try:
            UPLOAD.unlink()
        except OSError:
            pass
        try:
            (Path(r"D:\dshworkdir\_fbtest") / UPLOAD.name).unlink()
        except OSError:
            pass

    print("B clipboard:", repr(b_text))
    print("A textarea:", repr(a_text))
    print("A clipboard:", repr(a_clip))
    print("B uploaded:", uploaded)
    print("B rows contain upload:", UPLOAD.name in rows)
    print("local names:", json.dumps(local_names, ensure_ascii=False))
    print("page errors:", errors)
    print("console:")
    for k, t in console:
        print(f"  [{k}] {t}")

    ok = (
        b_text == "A→B 中文剪贴板 ✅"
        and "B→A 内容" in a_text
        and UPLOAD.name in rows
        and uploaded
        and UPLOAD.name in local_names
        and not errors
    )
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
