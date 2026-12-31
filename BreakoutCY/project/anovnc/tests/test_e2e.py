#!/usr/bin/env python3
"""End-to-end test: file:// phone client -> websockify -> TightVNC."""
from __future__ import annotations

import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
INDEX = (ROOT / "ab" / "client-A" / "index.html").resolve()
ART = ROOT / "test-artifacts"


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
            channel="msedge",
            headless=True,
            args=["--allow-file-access-from-files"],
        )
        page = browser.new_page(
            viewport={"width": 1100, "height": 800},
            device_scale_factor=1,
        )
        page.on("console", lambda m: console.append((m.type, m.text)))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(INDEX.as_uri(), wait_until="load")
        page.wait_for_timeout(800)
        page.evaluate(
            """() => {
                localStorage.setItem('host', '127.0.0.1');
                localStorage.setItem('port', '6080');
                localStorage.setItem('path', 'websockify');
                localStorage.removeItem('encrypt');
                localStorage.setItem('resize', 'scale');
            }"""
        )
        page.reload(wait_until="load")
        page.wait_for_timeout(1200)
        page.click("#noVNC_connect_button")
        page.wait_for_timeout(5000)

        state = page.evaluate(
            """() => {
                const canvas = document.querySelector('#noVNC_container canvas');
                let sample = null;
                if (canvas && canvas.width > 1) {
                    try {
                        const ctx = canvas.getContext('2d');
                        const w = canvas.width, h = canvas.height;
                        const d = ctx.getImageData(0, 0, w, h).data;
                        let sum = 0, sum2 = 0, n = 0;
                        for (let i = 0; i < d.length; i += 4 * 97) {
                            const v = (d[i] + d[i+1] + d[i+2]) / 3;
                            sum += v; sum2 += v * v; n++;
                        }
                        const mean = sum / n;
                        sample = {w, h, mean: Math.round(mean),
                                  std: Math.round(Math.sqrt(sum2/n - mean*mean))};
                    } catch (e) { sample = String(e); }
                }
                return {
                    rootClass: document.documentElement.className,
                    status: (document.getElementById('noVNC_status')||{}).textContent,
                    credentialsOpen: document.getElementById('noVNC_credentials_dlg')
                        ?.classList.contains('noVNC_open'),
                    connectPanelOpen: document.getElementById('noVNC_connect_dlg')
                        ?.classList.contains('noVNC_open'),
                    canvas: sample,
                    desktopName: document.title
                };
            }"""
        )
        page.screenshot(path=str(ART / "phone-connected.png"))
        browser.close()

    print("state:", state)
    print("errors:", errors)
    print("console:")
    for k, t in console:
        print(f"  [{k}] {t}")
    ok = (
        "noVNC_connected" in state["rootClass"]
        or state["credentialsOpen"]
    ) and not errors
    print("RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
