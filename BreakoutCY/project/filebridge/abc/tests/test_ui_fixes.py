#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verify the FileBridge A-side UI in a real browser.

The interaction model was reworked after device A kept failing on popup
dialogs, so this covers the CURRENT contract:

  * tapping a row selects it and reveals an INLINE action bar
  * rename happens in that bar (an embedded input), not in a modal
  * delete confirms in that bar, not in a modal
  * create is inline too
  * double-click still opens the preview
  * no modal dialogs are used for these operations at all

Runs against the real file:// page. Screenshots land in ./test-artifacts.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent
PAGE = (BASE.parent / "client-A" / "index.html").as_uri()
SHOTS = BASE / "test-artifacts"
SHOTS.mkdir(exist_ok=True)

results = []


def launch_chromium(pw):
    """Launch whatever Chromium is installed (the bundled shell may be absent)."""
    last = None
    try:
        return pw.chromium.launch()
    except Exception as exc:
        last = exc

    import glob

    for root in [
        os.path.expandvars(r"%LOCALAPPDATA%\ms-playwright"),
        os.path.expandvars(r"%USERPROFILE%\AppData\Local\ms-playwright"),
    ]:
        for exe in sorted(glob.glob(os.path.join(root, "chromium-*", "chrome-win*", "chrome.exe"))):
            if os.path.isfile(exe):
                print("using browser: " + exe)
                return pw.chromium.launch(executable_path=exe)

    for exe in [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ]:
        if os.path.isfile(exe):
            print("using browser: " + exe)
            return pw.chromium.launch(
                executable_path=exe,
                args=["--no-first-run", "--no-default-browser-check",
                      "--disable-features=msEdgeFirstRunExperience"])
    raise last


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  -- " + str(detail)) if detail else ""))


def main():
    with sync_playwright() as pw:
        browser = launch_chromium(pw)
        page = browser.new_page(viewport={"width": 412, "height": 915})
        page.set_default_timeout(9000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(PAGE)
        page.wait_for_timeout(900)

        page.click("#segLocal")
        page.wait_for_timeout(500)

        # Seed a folder + files directly through the page's own DB layer.
        page.evaluate("""async () => {
            await WH.DB.init();
            const f = await WH.DB.createFolder('root', 'demo');
            await WH.DB.addFile(f.id, 'note.txt',
                new Blob(['hello world'], {type:'text/plain'}), 'text/plain');
            await WH.DB.addFile('root', 'root.txt',
                new Blob(['root file'], {type:'text/plain'}), 'text/plain');
        }""")
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(700)

        rows = page.locator("#list .row")
        check("files listed", rows.count() >= 2, "rows=%d" % rows.count())
        page.screenshot(path=str(SHOTS / "fx-local-list.png"))

        # ------------------------------------------------ tap selects a row
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('#list .row')]
                .find(r => r.textContent.includes('root.txt'));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
        }""")
        page.wait_for_timeout(600)
        check("tapping selects the row",
              page.locator("#list .row.selected").count() > 0)
        check("inline action bar appears",
              page.locator("#list .row-ops").count() > 0,
              "bars=%d" % page.locator("#list .row-ops").count())
        check("NO modal dialog used",
              page.locator(".modal.open").count() == 0,
              "modals=%d" % page.locator(".modal.open").count())
        page.screenshot(path=str(SHOTS / "fx-inline-actions.png"))

        # ------------------------------------------------- inline rename
        page.locator("#list .row-ops button:has-text('重命名')").first.click()
        page.wait_for_timeout(500)
        check("rename input is inline",
              page.locator("#list .row-ops input.ops-input").count() > 0)
        check("rename used no modal",
              page.locator(".modal.open").count() == 0)
        check("rename input focused", page.evaluate(
            "() => { const i = document.querySelector('#list .row-ops input.ops-input');"
            " return !!i && document.activeElement === i; }"))
        page.screenshot(path=str(SHOTS / "fx-inline-rename.png"))

        inp = page.locator("#list .row-ops input.ops-input").first
        inp.fill("renamed.txt")
        page.locator("#list .row-ops button:has-text('确定')").first.click()
        page.wait_for_timeout(1200)
        names = page.evaluate(
            "async () => (await WH.DB.list('root')).map(n => n.name)")
        check("rename persisted", "renamed.txt" in names, str(names))

        # ------------------------------------------------- inline delete
        page.evaluate("""() => {
            const row = [...document.querySelectorAll('#list .row')]
                .find(r => r.textContent.includes('renamed.txt'));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
        }""")
        page.wait_for_timeout(600)
        page.locator("#list .row-ops button:has-text('删除')").first.click()
        page.wait_for_timeout(500)
        check("delete asks in place",
              page.locator("#list .row-ops .ops-confirm").count() > 0)
        check("delete used no modal",
              page.locator(".modal.open").count() == 0)
        page.screenshot(path=str(SHOTS / "fx-inline-delete.png"))

        page.locator("#list .row-ops .ops-confirm").first.click()
        page.wait_for_timeout(1300)
        names2 = page.evaluate(
            "async () => (await WH.DB.list('root')).map(n => n.name)")
        check("delete persisted", "renamed.txt" not in names2, str(names2))

        # ------------------------------------------------- inline create
        page.evaluate("() => WH.UI.startCreate('file')")
        page.wait_for_timeout(600)
        check("create bar is inline",
              page.locator("#list .row-ops.create").count() > 0)
        check("create used no modal",
              page.locator(".modal.open").count() == 0)
        page.locator("#list .row-ops.create input.ops-input").fill("made.txt")
        page.locator("#list .row-ops.create button:has-text('创建')").first.click()
        page.wait_for_timeout(1300)
        names3 = page.evaluate(
            "async () => (await WH.DB.list('root')).map(n => n.name)")
        check("create persisted", "made.txt" in names3, str(names3))

        # -------------------------------------------------- double click
        page.evaluate("""() => {
            window.__opened = [];
            const orig = WH.UI.openEntry.bind(WH.UI);
            WH.UI.openEntry = function (e) { window.__opened.push(e.name); return orig(e); };
        }""")
        page.evaluate("() => WH.UI.loadLocal('root')")
        page.wait_for_timeout(600)
        page.evaluate("""() => {
            const row = document.querySelector('#list .row');
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1}));
            row.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:2}));
        }""")
        page.wait_for_timeout(700)
        opened = page.evaluate("() => window.__opened")
        check("double-click opens entry", len(opened) >= 1, str(opened))

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()

    failed = [r for r in results if not r[1]]
    print("\n%d/%d checks passed" % (len(results) - len(failed), len(results)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
