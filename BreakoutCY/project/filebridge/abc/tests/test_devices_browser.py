#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Real-browser check of the new B/C device UI.

Starts a B and a C server on local ports, opens the real file:// A page in
Edge/Chromium, then drives the actual DOM:

  settings -> connect B -> device sheet -> add C -> switch to C
  -> clipboard target strip -> open on C (dry-run) -> switch back to B
  -> transfer a file to C and watch the progress text.

Run: python test_devices_browser.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
PC_B = HERE.parent / "server-B"
PAGE = (HERE.parent / "client-A" / "index.html").as_uri()
SHOTS = HERE / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

BPORT, CPORT = 18090, 18091
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name +
          (("  -- " + str(detail)) if detail else ""))


def wait_info(port, timeout=20.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen("http://127.0.0.1:%d/api/info" % port,
                                        timeout=2) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception:
            time.sleep(0.15)
    raise RuntimeError("server %d did not start" % port)


def start(role, port, name, tmp):
    cfg = tmp / (role + ".json")
    cfg.write_text(json.dumps({
        "listen_host": "127.0.0.1", "listen_port": port,
        "allow_delete": True, "allow_open": True,
        "device_name": name, "role": role, "open_dry_run": True,
    }, ensure_ascii=False), encoding="utf-8")
    env = dict(os.environ)
    env.update({
        "FB_CONFIG": str(cfg),
        "FB_PORT": str(port),
        "FB_LOG": str(tmp / (role + ".log")),
        "FB_STATUS": str(tmp / (role + ".status.json")),
        "FB_DEVICES": str(tmp / (role + "-devices.json")),
    })
    proc = subprocess.Popen([sys.executable, "FileBridge-Server.pyw"],
                            cwd=str(PC_B), env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    wait_info(port)
    return proc


def launch(pw):
    try:
        return pw.chromium.launch()
    except Exception:
        for exe in [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ]:
            if os.path.isfile(exe):
                return pw.chromium.launch(executable_path=exe, args=["--no-first-run"])
        raise


def main():
    tmp = Path(tempfile.mkdtemp(prefix="fb-browser-"))
    bdir = tmp / "b-dir"
    cdir = tmp / "c-dir"
    bdir.mkdir()
    cdir.mkdir()
    (cdir / "hello-c.txt").write_text("hello from C", encoding="utf-8")
    (bdir / "to-c.txt").write_text("browser transfer", encoding="utf-8")
    (bdir / "batch-a.txt").write_text("batch a", encoding="utf-8")
    (bdir / "batch-b.txt").write_text("batch b", encoding="utf-8")

    bp = cp = None
    browser = None
    try:
        cp = start("c", CPORT, "浏览器C", tmp)
        bp = start("b", BPORT, "浏览器B", tmp)

        with sync_playwright() as pw:
            browser = launch(pw)
            page = browser.new_page(viewport={"width": 430, "height": 932})
            page.set_default_timeout(20000)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(PAGE, wait_until="domcontentloaded")
            page.wait_for_timeout(800)
            check("A page loads", page.title() == "FileBridge")
            check("device switch is visible", page.locator("#deviceBtn").is_visible())

            # ---- connect B through the real settings sheet
            page.click("#settingsBtn")
            page.fill("#setHost", "127.0.0.1")
            page.fill("#setPort", str(BPORT))
            page.click("#saveConnectBtn")
            page.wait_for_function(
                "() => document.getElementById('banner').hidden === true",
                timeout=15000)
            page.wait_for_timeout(600)
            check("connected to B uses the B 端 label",
                  "B 端" in page.locator("#connSub").inner_text() and
                  "浏览器B" not in page.locator("#connSub").inner_text(),
                  page.locator("#connSub").inner_text())

            # ---- open device sheet and add C by IP
            page.click("#deviceBtn")
            page.wait_for_selector("#deviceSheet.open", timeout=5000)
            check("device sheet opens", page.locator("#deviceSheet").is_visible())
            page.wait_for_timeout(400)  # let the slide-up transition settle
            page.screenshot(path=str(SHOTS / "device-sheet.png"), full_page=False)
            page.fill("#devHost", "127.0.0.1")
            page.fill("#devPort", str(CPORT))
            page.fill("#devName", "浏览器C")
            page.click("#devAddBtn")
            page.wait_for_function(
                "() => document.getElementById('deviceName').textContent === 'C 端'",
                timeout=20000)
            check("adding C switches the badge to C",
                  page.locator("#deviceBadge").inner_text() == "C" and
                  page.locator("#deviceName").inner_text() == "C 端")

            # Reload: the remembered C must be restored through B (this is the
            # path where probing B with the C device id would have broken it).
            page.reload(wait_until="domcontentloaded")
            page.wait_for_function(
                "() => WH.UI && WH.UI.connected === true && WH.UI.devId() !== ''",
                timeout=20000)
            check("reload reconnects through B with C selected",
                  page.locator("#deviceBadge").inner_text() == "C" and
                  page.locator("#deviceName").inner_text() == "C 端")

            # ---- browse C directly through the app
            page.evaluate("(p) => WH.UI.loadB(p)", str(cdir))
            page.wait_for_timeout(1200)
            check("C folder is listed", page.locator(".row-name", has_text="hello-c.txt").count() > 0)

            # ---- clipboard target strip
            page.click("#clipboardBtn")
            page.wait_for_selector("#clipboardSheet.open", timeout=5000)
            check("clipboard has B and C target chips",
                  page.locator("#clipTargets .clip-chip").count() == 2,
                  page.locator("#clipTargets .clip-chip").count())
            page.locator("#clipTargets .clip-chip", has_text="B 端").click()
            page.wait_for_timeout(400)
            check("clipboard target can switch to B",
                  "B 端" in page.locator("#clipSendText").inner_text(),
                  page.locator("#clipSendText").inner_text())
            page.locator("#clipTargets .clip-chip", has_text="C 端").click()
            page.wait_for_timeout(400)
            check("clipboard target switches back to C",
                  "C 端" in page.locator("#clipSendText").inner_text(),
                  page.locator("#clipSendText").inner_text())
            page.click("#clipboardClose")
            page.wait_for_timeout(400)

            # ---- open a file on C (dry-run server, so no window)
            page.evaluate("(p) => WH.UI.openOnPc({ path: p, name: 'hello-c.txt' })",
                          str(cdir / "hello-c.txt"))
            page.wait_for_timeout(700)
            check("open-on-C reaches the C server",
                  "已在 C 端上打开" in page.locator("#toast").inner_text(),
                  page.locator("#toast").inner_text())

            # ---- switch back to B by clicking anywhere on the B card
            page.click("#deviceBtn")
            page.wait_for_selector("#deviceSheet.open", timeout=5000)
            page.locator(".device-row", has_text="B 端").click()
            page.wait_for_timeout(800)
            check("clicking the whole B card switches back to B",
                  page.locator("#deviceBadge").inner_text() == "B",
                  page.locator("#deviceBadge").inner_text())

            # Clicking the current card must do nothing (the sheet stays open).
            page.click("#deviceBtn")
            page.wait_for_selector("#deviceSheet.open", timeout=5000)
            page.locator(".device-row", has_text="B 端").click()
            page.wait_for_timeout(350)
            check("clicking the current card is a no-op",
                  page.locator("#deviceSheet").get_attribute("class").find("open") != -1 and
                  page.locator("#deviceBadge").inner_text() == "B")
            page.evaluate("() => WH.UI.closeSheets()")
            page.wait_for_timeout(300)

            page.evaluate("(p) => WH.UI.transferEntry({ path: p, name: 'to-c.txt' })",
                          str(bdir / "to-c.txt"))
            page.wait_for_selector("#transferSheet.open", timeout=5000)
            check("transfer sheet opens", page.locator("#transferSheet").is_visible())
            page.fill("#xfDir", str(cdir))
            page.click("#xfStart")
            page.wait_for_function(
                "() => /已传输|失败/.test(document.getElementById('xfText').textContent)",
                timeout=30000)
            txt = page.locator("#xfText").inner_text()
            check("B->C transfer reports success", "已传输" in txt, txt)
            check("B->C transfer wrote the file on C",
                  (cdir / "to-c.txt").read_text(encoding="utf-8") == "browser transfer")

            # ---- batch import from B into the local IndexedDB store
            page.evaluate("() => WH.UI.closeSheets()")
            page.evaluate("(p) => WH.UI.loadB(p)", str(bdir))
            page.wait_for_timeout(600)
            page.click("#selectBtn")
            page.wait_for_timeout(200)
            page.evaluate("""() => {
                for (const name of ['batch-a.txt', 'batch-b.txt']) {
                    const row = [...document.querySelectorAll('.row')].find(r =>
                        r.querySelector('.row-name').textContent === name);
                    if (row) { row.click(); }
                }
            }""")
            page.wait_for_timeout(150)
            check("B batch bar reports selected files",
                  page.locator("#selectCount").inner_text() == "已选 2 项",
                  page.locator("#selectCount").inner_text())
            page.locator("#selectActions button", has_text="导入本机").click()
            batch_ok = False
            for _ in range(150):
                batch_ok = page.evaluate("""async () => {
                    const kids = await WH.DB.list('root');
                    const names = kids.map(n => n.name);
                    return names.includes('batch-a.txt') && names.includes('batch-b.txt');
                }""")
                if batch_ok:
                    break
                page.wait_for_timeout(200)
            check("batch import from B downloads all selected files to local storage", batch_ok)

            check("no uncaught page errors", not errors, " | ".join(errors[:3]))
            page.screenshot(path=str(SHOTS / "devices-ui.png"), full_page=False)
            browser.close()
            browser = None
    finally:
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        for proc in (bp, cp):
            if proc is not None:
                try:
                    proc.terminate()
                    proc.wait(timeout=5)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
        shutil.rmtree(tmp, ignore_errors=True)

    passed = sum(1 for _, ok, _ in results if ok)
    print("\n%d/%d checks passed" % (passed, len(results)))
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
